import * as crypto from 'crypto';
import type { FastifyRequest } from 'fastify';
import type * as JoseModule from 'jose';
import { AppModel, ExternalOidcConfig } from '../../../control-plane/tenants/models/App';
import { ConfigService } from '../../../kernel/config/ConfigService';
import { UnauthorizedError } from '../../../kernel/errors/AppError';
import { SsrfGuard } from '../../../kernel/security/SsrfGuard';
import { AuthClaims } from './AuthService';

export const DEFAULT_ALLOWED_OIDC_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
  'PS256',
  'PS384',
  'PS512',
  'EdDSA',
  'ML-DSA-44',
  'ML-DSA-65',
  'ML-DSA-87',
] as const;

const DEFAULT_ACCEPTED_TOKEN_TYPES = ['at+jwt', 'application/at+jwt', 'jwt'];
const PRIVATE_JWK_FIELDS = new Set(['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k', 'priv']);

let josePromise: Promise<typeof JoseModule> | undefined;

export async function loadJose(): Promise<typeof JoseModule> {
  if (!josePromise) {
    josePromise = import('jose');
  }
  return josePromise;
}

/**
 * Decodes a compact JWS header and payload without verifying the signature.
 * Used exclusively to inspect `iss` / `alg` for routing in `'hybrid'` mode.
 */
export function peekUnverifiedJwt(token: string): {
  header?: Record<string, any>;
  payload?: Record<string, any>;
} | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const headerJson = Buffer.from(parts[0], 'base64url').toString('utf8');
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const header = JSON.parse(headerJson);
    const payload = JSON.parse(payloadJson);
    if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
      return null;
    }
    return { header, payload };
  } catch {
    return null;
  }
}

export interface ExternalOidcVerifierOptions {
  config: ConfigService;
  customFetch?: typeof fetch;
}

interface CachedJwks {
  verifier: ReturnType<typeof JoseModule.createLocalJWKSet>;
  expiresAt: number;
}

interface CachedIntrospectionEntry {
  active: boolean;
  expiresAt: number;
}

/**
 * Stateless RFC 9068 External OIDC / JWKS Access Token Verifier.
 * Supports classical asymmetric algorithms (RS*, ES*, PS*, EdDSA) and Post-Quantum
 * ML-DSA-* (`kty: 'AKP'`) keys, plus optional DPoP (RFC 9449) and RFC 7662 Introspection.
 */
export class ExternalOidcVerifier {
  private readonly allowedAlgorithms: string[];
  private readonly acceptedTokenTypes: Set<string>;
  private readonly clockToleranceSec: number;
  private readonly jwksCacheTtlMs: number;
  private readonly jwksRefreshCooldownMs = 10_000;
  private readonly introspectionCacheTtlMs: number;
  private readonly maxCacheEntries = 5000;

  private resolvedJwksUri?: string;
  private jwksCache?: CachedJwks;
  private jwksFetchInFlight?: Promise<CachedJwks>;
  private lastForcedJwksRefreshAt = 0;

  private introspectionCache = new Map<string, CachedIntrospectionEntry>();
  private dpopJtiCache = new Map<string, number>();

  constructor(
    private readonly app: AppModel,
    private readonly oidcConfig: ExternalOidcConfig,
    private readonly options: ExternalOidcVerifierOptions
  ) {
    const configuredAlgs =
      Array.isArray(oidcConfig.algorithms) && oidcConfig.algorithms.length > 0
        ? oidcConfig.algorithms
        : [...DEFAULT_ALLOWED_OIDC_ALGORITHMS];

    this.allowedAlgorithms = configuredAlgs.filter((alg) => {
      const upper = String(alg || '').trim().toUpperCase();
      return Boolean(upper && upper !== 'NONE' && !upper.startsWith('HS'));
    });
    if (this.allowedAlgorithms.length === 0) {
      throw new Error('ExternalOidcVerifier requires at least one asymmetric signing algorithm');
    }

    const rawTyps =
      Array.isArray(oidcConfig.acceptedTokenTypes) && oidcConfig.acceptedTokenTypes.length > 0
        ? oidcConfig.acceptedTokenTypes
        : DEFAULT_ACCEPTED_TOKEN_TYPES;
    this.acceptedTokenTypes = new Set(rawTyps.map((t) => String(t).trim().toLowerCase()).filter(Boolean));

    const rawSkew = oidcConfig.clockToleranceSec ?? 30;
    this.clockToleranceSec = Math.max(0, Math.min(300, Math.floor(Number(rawSkew) || 0)));

    const rawJwksTtl = oidcConfig.jwksCacheTtlSec ?? 3600;
    this.jwksCacheTtlMs = Math.max(10, Math.min(86400, Math.floor(Number(rawJwksTtl) || 3600))) * 1000;

    const rawIntroTtl = oidcConfig.introspection?.cacheTtlSec ?? 15;
    this.introspectionCacheTtlMs = Math.max(0, Math.min(3600, Math.floor(Number(rawIntroTtl) || 0))) * 1000;

    if (oidcConfig.jwksUri && oidcConfig.jwksUri.trim()) {
      this.resolvedJwksUri = oidcConfig.jwksUri.trim();
    }
  }

  private getGuardedFetchForUrl(targetUrl: string) {
    const internalHosts = this.options.config.oidcAllowedInternalHosts;
    let allowedDomains: string[] | undefined;
    try {
      const parsed = new URL(targetUrl);
      const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (internalHosts.length > 0 && SsrfGuard.isAllowedDomain(hostname, internalHosts)) {
        allowedDomains = internalHosts;
      }
    } catch {
      // Let SsrfGuard reject invalid URLs
    }

    return SsrfGuard.createGuardedFetch(allowedDomains, 10000, this.options.customFetch, {
      allowLoopback: this.options.config.dev,
      allowPrivateForAllowedDomains: Boolean(allowedDomains && allowedDomains.length > 0),
    });
  }

  private async fetchJson(url: string, init?: RequestInit): Promise<any> {
    const guardedFetch = this.getGuardedFetchForUrl(url);
    const res = await guardedFetch(url, init);
    if (!res.ok) {
      throw new UnauthorizedError(`OIDC endpoint returned HTTP ${res.status}`);
    }
    return await res.json();
  }

  private async getJwksUri(): Promise<string> {
    if (this.resolvedJwksUri) {
      return this.resolvedJwksUri;
    }
    const discoveryUrl = `${this.oidcConfig.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const metadata = await this.fetchJson(discoveryUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!metadata || typeof metadata.jwks_uri !== 'string' || !metadata.jwks_uri.trim()) {
      throw new UnauthorizedError('OIDC discovery document missing jwks_uri');
    }
    const uri = metadata.jwks_uri.trim();
    this.resolvedJwksUri = uri;
    return uri;
  }

  private async loadJwks(forceRefresh = false): Promise<CachedJwks> {
    const now = Date.now();
    if (!forceRefresh && this.jwksCache && now < this.jwksCache.expiresAt) {
      return this.jwksCache;
    }

    if (forceRefresh) {
      if (now - this.lastForcedJwksRefreshAt < this.jwksRefreshCooldownMs && this.jwksCache) {
        return this.jwksCache;
      }
      this.lastForcedJwksRefreshAt = now;
    }

    if (this.jwksFetchInFlight) {
      return this.jwksFetchInFlight;
    }

    this.jwksFetchInFlight = (async () => {
      try {
        const jose = await loadJose();
        const jwksUri = await this.getJwksUri();
        const jwksPayload = await this.fetchJson(jwksUri, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        if (!jwksPayload || !Array.isArray(jwksPayload.keys)) {
          throw new UnauthorizedError('Invalid JWKS payload from OIDC provider');
        }
        const localSet = jose.createLocalJWKSet(jwksPayload);
        const entry: CachedJwks = {
          verifier: localSet,
          expiresAt: Date.now() + this.jwksCacheTtlMs,
        };
        this.jwksCache = entry;
        return entry;
      } finally {
        this.jwksFetchInFlight = undefined;
      }
    })();

    return this.jwksFetchInFlight;
  }

  public async verify(token: string, req?: FastifyRequest): Promise<AuthClaims> {
    if (!token || typeof token !== 'string') {
      throw new UnauthorizedError('Missing bearer token');
    }

    const jose = await loadJose();
    let header: JoseModule.ProtectedHeaderParameters;
    try {
      header = jose.decodeProtectedHeader(token);
    } catch {
      throw new UnauthorizedError('Malformed JWT header');
    }

    const alg = String(header.alg || '').trim();
    const algUpper = alg.toUpperCase();
    if (!alg || algUpper === 'NONE' || algUpper.startsWith('HS') || !this.allowedAlgorithms.includes(alg)) {
      throw new UnauthorizedError(`Disallowed or unsupported JWT algorithm '${alg || 'unknown'}'`);
    }

    if (header.typ !== undefined) {
      const typLower = String(header.typ).trim().toLowerCase();
      if (typLower === 'id+jwt' || typLower === 'application/id+jwt' || !this.acceptedTokenTypes.has(typLower)) {
        throw new UnauthorizedError(`Rejected JWT token type '${header.typ}'`);
      }
    }

    let jwks = await this.loadJwks(false);
    let verifyResult: JoseModule.JWTVerifyResult;
    try {
      verifyResult = await jose.jwtVerify(token, jwks.verifier, {
        issuer: this.oidcConfig.issuer,
        audience: this.oidcConfig.audience,
        algorithms: this.allowedAlgorithms,
        clockTolerance: this.clockToleranceSec,
        requiredClaims: ['exp'],
      });
    } catch (err: any) {
      if (err?.code === 'ERR_JWKS_NO_MATCHING_KEY') {
        jwks = await this.loadJwks(true);
        try {
          verifyResult = await jose.jwtVerify(token, jwks.verifier, {
            issuer: this.oidcConfig.issuer,
            audience: this.oidcConfig.audience,
            algorithms: this.allowedAlgorithms,
            clockTolerance: this.clockToleranceSec,
            requiredClaims: ['exp'],
          });
        } catch (retryErr: any) {
          throw new UnauthorizedError(retryErr?.message || 'Invalid or expired external OIDC token');
        }
      } else {
        throw new UnauthorizedError(err?.message || 'Invalid or expired external OIDC token');
      }
    }

    const payload = verifyResult.payload as Record<string, any>;

    // Prevent ID-token-as-access-token confusion
    if (payload.token_use === 'id') {
      throw new UnauthorizedError('ID tokens cannot be used as API access tokens');
    }

    const claimsCfg = this.oidcConfig.claims || {};
    const subKey = claimsCfg.subject || 'sub';
    const rawSub = payload[subKey];
    if (rawSub === undefined || rawSub === null || String(rawSub).trim() === '') {
      throw new UnauthorizedError(`External OIDC token missing required subject claim '${subKey}'`);
    }
    const subject = String(rawSub).trim();

    if (Array.isArray(this.oidcConfig.allowedClientIds) && this.oidcConfig.allowedClientIds.length > 0) {
      const tokenClientId = payload.azp ?? payload.client_id;
      if (!tokenClientId || !this.oidcConfig.allowedClientIds.includes(String(tokenClientId))) {
        throw new UnauthorizedError('External OIDC token client_id (azp) is not allowlisted');
      }
    }

    // DPoP enforcement (RFC 9449 §7.1 / RFC 9964)
    const rawAuthHeader = typeof req?.headers?.authorization === 'string' ? req.headers.authorization.trim() : '';
    const usedDpopScheme = /^DPoP\s+/i.test(rawAuthHeader);
    const usedBearerScheme = /^Bearer\s+/i.test(rawAuthHeader);
    const rawDpopHeader = req?.headers?.['dpop'];
    if (Array.isArray(rawDpopHeader)) {
      throw new UnauthorizedError('Multiple DPoP headers are not permitted');
    }
    const dpopProof = typeof rawDpopHeader === 'string' && rawDpopHeader.trim() ? rawDpopHeader.trim() : undefined;
    const cnfJkt = typeof payload.cnf?.jkt === 'string' && payload.cnf.jkt.trim() ? payload.cnf.jkt.trim() : undefined;

    if (cnfJkt) {
      if (usedBearerScheme) {
        throw new UnauthorizedError('DPoP-bound access token must use the DPoP authorization scheme, not Bearer');
      }
      if (!dpopProof) {
        throw new UnauthorizedError('DPoP proof header is required for DPoP-bound access token');
      }
      await this.verifyDpopProof(dpopProof, cnfJkt, token, req);
    } else if (this.oidcConfig.requireDpop || usedDpopScheme || dpopProof) {
      throw new UnauthorizedError('DPoP-bound access token (cnf.jkt) is required');
    }

    // Optional RFC 7662 Token Introspection
    if (this.oidcConfig.introspection?.enabled) {
      const isActive = await this.checkIntrospection(token, payload.jti ? String(payload.jti) : undefined);
      if (!isActive) {
        throw new UnauthorizedError('External OIDC token has been revoked or is inactive');
      }
    }

    // Normalize scopes (strict OAuth 2.0 scope-only authorization — external JWT roles[] are ignored)
    const scopesKey = claimsCfg.scopes || 'scope';
    const scopes = this.normalizeStringList(payload[scopesKey], true);

    const emailKey = claimsCfg.email || 'email';
    const email = payload[emailKey] ? String(payload[emailKey]) : '';

    const emailVerifiedKey = claimsCfg.emailVerified || 'email_verified';
    const emailVerified = payload[emailVerifiedKey] === true;

    const nameKey = claimsCfg.name || 'name';
    const displayName =
      typeof payload[nameKey] === 'string' && payload[nameKey].trim()
        ? payload[nameKey].trim()
        : undefined;

    const pictureKey = claimsCfg.picture || 'picture';
    const avatar =
      typeof payload[pictureKey] === 'string' && payload[pictureKey].trim()
        ? payload[pictureKey].trim()
        : undefined;

    const actorKey = claimsCfg.actor || 'act';
    const actor =
      payload[actorKey] && typeof payload[actorKey] === 'object' && payload[actorKey].sub
        ? payload[actorKey]
        : undefined;

    return {
      id: subject,
      subject,
      email,
      verified: emailVerified,
      emailVerified,
      displayName,
      avatar,
      principalType: 'user',
      tokenKey: payload.jti ? String(payload.jti) : '',
      isAdmin: false, // App-level admin elevation is evaluated centrally via _resource_access (app:admin)
      isSuperAdmin: false, // External tenant IdPs can NEVER escalate to host super-admin
      isTenantScoped: true,
      authProvider: 'external_oidc',
      issuer: payload.iss ? String(payload.iss) : this.oidcConfig.issuer,
      clientId: payload.azp ? String(payload.azp) : payload.client_id ? String(payload.client_id) : undefined,
      jti: payload.jti ? String(payload.jti) : undefined,
      amr: Array.isArray(payload.amr) ? payload.amr.map(String) : undefined,
      scopes,
      actor,
      appId: this.app.id,
      appName: this.app.name,
      exp: typeof payload.exp === 'number' ? payload.exp : undefined,
      iat: typeof payload.iat === 'number' ? payload.iat : undefined,
    };
  }

  private async verifyDpopProof(
    dpopProof: string,
    expectedJkt: string,
    accessToken: string,
    req?: FastifyRequest
  ): Promise<void> {
    if (!req) {
      throw new UnauthorizedError('HTTP request context is required to verify DPoP proof');
    }

    const jose = await loadJose();
    let header: JoseModule.ProtectedHeaderParameters & { jwk?: Record<string, any> };
    try {
      header = jose.decodeProtectedHeader(dpopProof) as any;
    } catch {
      throw new UnauthorizedError('Invalid DPoP proof header');
    }

    if (String(header.typ || '').toLowerCase() !== 'dpop+jwt') {
      throw new UnauthorizedError('Invalid DPoP proof typ header');
    }

    const alg = String(header.alg || '').trim();
    const algUpper = alg.toUpperCase();
    if (!alg || algUpper === 'NONE' || algUpper.startsWith('HS') || !this.allowedAlgorithms.includes(alg)) {
      throw new UnauthorizedError(`Unsupported DPoP proof algorithm '${alg}'`);
    }

    const jwk = header.jwk;
    if (!jwk || typeof jwk !== 'object') {
      throw new UnauthorizedError('DPoP proof missing embedded jwk');
    }
    for (const key of Object.keys(jwk)) {
      if (PRIVATE_JWK_FIELDS.has(key)) {
        throw new UnauthorizedError('DPoP proof jwk must not contain private key material');
      }
    }

    let proofResult: JoseModule.JWTVerifyResult;
    try {
      const proofKey = await jose.importJWK(jwk as JoseModule.JWK, alg);
      proofResult = await jose.jwtVerify(dpopProof, proofKey, {
        algorithms: [alg],
        clockTolerance: this.clockToleranceSec,
      });
    } catch (err: any) {
      throw new UnauthorizedError(err?.message || 'Invalid DPoP proof signature');
    }

    const computedJkt = await jose.calculateJwkThumbprint(jwk as JoseModule.JWK, 'sha256');
    if (computedJkt !== expectedJkt) {
      throw new UnauthorizedError('DPoP proof key thumbprint does not match token cnf.jkt');
    }

    const proofPayload = proofResult.payload as Record<string, any>;
    const reqMethod = (req.method || 'GET').toUpperCase();
    if (String(proofPayload.htm || '').toUpperCase() !== reqMethod) {
      throw new UnauthorizedError('DPoP proof htm does not match request HTTP method');
    }

    const reqUrl = this.buildNormalizedRequestUrl(req);
    let proofHtuNormalized: string;
    try {
      const parsedHtu = new URL(String(proofPayload.htu || ''));
      proofHtuNormalized = `${parsedHtu.origin}${parsedHtu.pathname}`;
    } catch {
      throw new UnauthorizedError('DPoP proof has invalid htu URL');
    }
    if (proofHtuNormalized !== reqUrl) {
      throw new UnauthorizedError('DPoP proof htu does not match request URI');
    }

    const expectedAth = crypto.createHash('sha256').update(accessToken, 'utf8').digest('base64url');
    if (proofPayload.ath !== expectedAth) {
      throw new UnauthorizedError('DPoP proof ath does not match access token hash');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      typeof proofPayload.iat !== 'number' ||
      proofPayload.iat > nowSec + this.clockToleranceSec ||
      nowSec - proofPayload.iat > 300 + this.clockToleranceSec
    ) {
      throw new UnauthorizedError('DPoP proof iat is expired or too far in the future');
    }

    if (typeof proofPayload.jti !== 'string' || !proofPayload.jti.trim()) {
      throw new UnauthorizedError('DPoP proof missing required jti');
    }

    const jtiKey = `${computedJkt}:${proofPayload.jti}`;
    const existingExp = this.dpopJtiCache.get(jtiKey);
    if (existingExp && existingExp > Date.now()) {
      throw new UnauthorizedError('DPoP proof replay detected');
    }
    this.setBoundedCache(this.dpopJtiCache, jtiKey, Date.now() + 300_000);
  }

  private buildNormalizedRequestUrl(req: FastifyRequest): string {
    const trustProxy = Boolean(this.options.config.trustProxy);
    const rawProto = trustProxy ? req.headers['x-forwarded-proto'] : undefined;
    const proto =
      (typeof rawProto === 'string' ? rawProto.split(',')[0].trim() : '') ||
      (req as any).protocol ||
      'http';
    const rawHost = trustProxy ? req.headers['x-forwarded-host'] : undefined;
    const host =
      (typeof rawHost === 'string' ? rawHost.split(',')[0].trim() : '') ||
      req.headers.host ||
      'localhost';
    const pathname = (req.raw?.url || req.url || '/').split('?')[0] || '/';
    try {
      const parsed = new URL(`${proto}://${host}${pathname}`);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return `${proto}://${host}${pathname}`;
    }
  }

  private async checkIntrospection(token: string, jti?: string): Promise<boolean> {
    const intro = this.oidcConfig.introspection;
    if (!intro || !intro.enabled) return true;

    const cacheKey = jti || crypto.createHash('sha256').update(token).digest('hex');
    if (this.introspectionCacheTtlMs > 0) {
      const cached = this.introspectionCache.get(cacheKey);
      if (cached && Date.now() < cached.expiresAt) {
        return cached.active;
      }
    }

    try {
      const guardedFetch = this.getGuardedFetchForUrl(intro.endpoint);
      const basicAuth = Buffer.from(`${intro.clientId}:${intro.clientSecret || ''}`).toString('base64');
      const body = `token=${encodeURIComponent(token)}&token_type_hint=access_token`;
      const res = await guardedFetch(intro.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          Authorization: `Basic ${basicAuth}`,
        },
        body,
      });
      if (!res.ok) {
        return false;
      }
      const data = await res.json();
      const active = Boolean(data && data.active === true);
      if (this.introspectionCacheTtlMs > 0) {
        this.setBoundedCache(this.introspectionCache, cacheKey, {
          active,
          expiresAt: Date.now() + this.introspectionCacheTtlMs,
        });
      }
      return active;
    } catch {
      // Fail closed on introspection outage
      return false;
    }
  }

  public async revalidateClaims(claims: AuthClaims, rawToken?: string): Promise<boolean> {
    if (!claims) return false;
    if (typeof claims.exp === 'number' && Math.floor(Date.now() / 1000) >= claims.exp) {
      return false;
    }
    if (this.oidcConfig.introspection?.enabled) {
      const cacheKey = claims.jti || (rawToken ? crypto.createHash('sha256').update(rawToken).digest('hex') : '');
      if (cacheKey) {
        const cached = this.introspectionCache.get(cacheKey);
        if (cached && Date.now() < cached.expiresAt) {
          return cached.active;
        }
      }
      if (rawToken) {
        return await this.checkIntrospection(rawToken, claims.jti);
      }
      // Fail closed when introspection is enabled and no cached decision or raw token is available
      return false;
    }
    return true;
  }

  private normalizeStringList(raw: unknown, splitWhitespace: boolean): string[] {
    if (Array.isArray(raw)) {
      return raw.map((item) => String(item || '').trim()).filter(Boolean);
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return [];
      return splitWhitespace ? trimmed.split(/\s+/).filter(Boolean) : [trimmed];
    }
    return [];
  }

  private setBoundedCache<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    if (map.size >= this.maxCacheEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey) map.delete(oldestKey);
    }
    map.set(key, value);
  }

  public dispose(): void {
    this.jwksCache = undefined;
    this.jwksFetchInFlight = undefined;
    this.introspectionCache.clear();
    this.dpopJtiCache.clear();
  }
}
