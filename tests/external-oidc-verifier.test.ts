import { describe, it, expect, vi, afterAll } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExternalOidcVerifier, loadJose } from '../src/auth/ExternalOidcVerifier';
import { ConfigService } from '../src/core/config/ConfigService';
import { AppModel } from '../src/apps/models/App';
import { SsrfGuard } from '../src/functions/security/SsrfGuard';

const tempCfgDir = path.join(os.tmpdir(), `nodestack-test-oidc-verifier-cfg-${process.pid}`);

function makeApp(overrides: Partial<AppModel> = {}): AppModel {
  const now = new Date().toISOString();
  return {
    id: 'app_test_1',
    name: 'test-app',
    displayName: 'Test App',
    environment: 'development',
    description: '',
    icon: 'cube',
    isDefault: false,
    authMode: 'external_oidc',
    authConfig: null,
    created: now,
    updated: now,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<ConstructorParameters<typeof ConfigService>[0]> = {}): ConfigService {
  return new ConfigService({
    dataDir: tempCfgDir,
    dev: false,
    ...overrides,
  });
}

afterAll(() => {
  if (fs.existsSync(tempCfgDir)) {
    try {
      fs.rmSync(tempCfgDir, { recursive: true, force: true });
    } catch {}
  }
});

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ExternalOidcVerifier (RFC 9068, ML-DSA-65, DPoP, Introspection)', () => {
  const issuer = 'https://auth.example.com/proj_1';
  const audience = 'urn:app:test-app';

  it('verifies RS256 and ES256 at+jwt tokens, resolves OIDC discovery, and maps AuthClaims', async () => {
    const jose = await loadJose();
    const rsKeys = await jose.generateKeyPair('RS256');
    const esKeys = await jose.generateKeyPair('ES256');
    const rsJwk = { ...(await jose.exportJWK(rsKeys.publicKey)), kid: 'rs_1', use: 'sig', alg: 'RS256' };
    const esJwk = { ...(await jose.exportJWK(esKeys.publicKey)), kid: 'es_1', use: 'sig', alg: 'ES256' };

    const customFetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === `${issuer}/.well-known/openid-configuration`) {
        return jsonResponse({ issuer, jwks_uri: `${issuer}/.well-known/jwks.json` });
      }
      if (u === `${issuer}/.well-known/jwks.json`) {
        return jsonResponse({ keys: [rsJwk, esJwk] });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const verifier = new ExternalOidcVerifier(
      makeApp(),
      {
        issuer,
        audience,
        adminRoles: ['app_admin'],
        adminScopes: ['app:admin'],
        profileCollection: 'profiles',
      },
      { config: makeConfig(), customFetch: customFetch as any }
    );

    const rsToken = await new jose.SignJWT({
      sub: 'usr_rs_1',
      email: 'alice@example.com',
      scope: 'orders:read orders:write',
      roles: ['member', 'app_admin'],
      azp: 'spa_client_1',
      amr: ['pwd', 'mfa'],
      act: { sub: 'admin_impersonator_1', ticket_ref: 'T-42' },
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' })
      .setIssuer(issuer)
      .setAudience([audience, `${issuer}/userinfo`])
      .setJti('jti_rs_1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rsKeys.privateKey);

    const claims = await verifier.verify(rsToken);
    expect(claims.id).toBe('usr_rs_1');
    expect(claims.subject).toBe('usr_rs_1');
    expect(claims.email).toBe('alice@example.com');
    expect(claims.collection).toBe('profiles');
    expect(claims.authProvider).toBe('external_oidc');
    expect(claims.issuer).toBe(issuer);
    expect(claims.clientId).toBe('spa_client_1');
    expect(claims.jti).toBe('jti_rs_1');
    expect(claims.scopes).toEqual(['orders:read', 'orders:write']);
    // External JWT roles[] are strictly ignored (scope-only OAuth 2.0 authorization)
    expect((claims as any).roles).toBeUndefined();
    expect(claims.amr).toEqual(['pwd', 'mfa']);
    expect(claims.actor).toEqual({ sub: 'admin_impersonator_1', ticket_ref: 'T-42' });
    // App-level admin elevation is evaluated centrally via _resource_access (app:admin)
    expect(claims.isAdmin).toBe(false);
    expect(claims.isSuperAdmin).toBe(false);
    expect(claims.isTenantScoped).toBe(true);

    // ES256 non-admin token should reuse cached JWKS (fetch count remains 2: discovery + jwks)
    const esToken = await new jose.SignJWT({
      sub: 'usr_es_1',
      scope: 'orders:read',
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: 'es_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setJti('jti_es_1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(esKeys.privateKey);

    const esClaims = await verifier.verify(esToken);
    expect(esClaims.id).toBe('usr_es_1');
    expect(esClaims.isAdmin).toBe(false);
    expect(esClaims.isSuperAdmin).toBe(false);
    expect(customFetch).toHaveBeenCalledTimes(2);
    verifier.dispose();
  });

  it('verifies Post-Quantum ML-DSA-65 (kty: AKP) at+jwt tokens and ML-DSA-65 DPoP proofs', async () => {
    const jose = await loadJose();
    const mldsaKeys = await jose.generateKeyPair('ML-DSA-65');
    const rawPubJwk = await jose.exportJWK(mldsaKeys.publicKey);
    expect(rawPubJwk.kty).toBe('AKP');
    const akpJwk = {
      kty: 'AKP',
      use: 'sig',
      alg: 'ML-DSA-65',
      kid: 'mldsa_1',
      pub: (rawPubJwk as any).pub,
    };

    // DPoP proof keypair (also ML-DSA-65, matching WitsAuth)
    const dpopKeys = await jose.generateKeyPair('ML-DSA-65');
    const dpopPubJwk = await jose.exportJWK(dpopKeys.publicKey);
    const dpopThumbprint = await jose.calculateJwkThumbprint(dpopPubJwk, 'sha256');

    const customFetch = vi.fn(async () => jsonResponse({ keys: [akpJwk] }));

    const verifier = new ExternalOidcVerifier(
      makeApp(),
      {
        issuer,
        jwksUri: `${issuer}/.well-known/jwks.json`,
        audience,
        requireDpop: true,
      },
      { config: makeConfig(), customFetch: customFetch as any }
    );

    const accessToken = await new jose.SignJWT({
      sub: 'usr_pq_1',
      scope: 'orders:write app:admin',
      azp: 'witsauth_client',
      token_use: 'access',
      cnf: { jkt: dpopThumbprint },
    })
      .setProtectedHeader({ alg: 'ML-DSA-65', typ: 'at+jwt', kid: 'mldsa_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setJti('jti_pq_1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(mldsaKeys.privateKey);

    const ath = crypto.createHash('sha256').update(accessToken, 'utf8').digest('base64url');
    const dpopProof = await new jose.SignJWT({
      htm: 'POST',
      htu: 'https://api.example.com/api/collections/orders/records',
      ath,
      jti: 'dpop_jti_1',
    })
      .setProtectedHeader({
        alg: 'ML-DSA-65',
        typ: 'dpop+jwt',
        jwk: dpopPubJwk,
      })
      .setIssuedAt()
      .sign(dpopKeys.privateKey);

    const fakeReq: any = {
      method: 'POST',
      protocol: 'https',
      url: '/api/collections/orders/records?fields=id',
      headers: {
        host: 'api.example.com',
        dpop: dpopProof,
      },
    };

    const claims = await verifier.verify(accessToken, fakeReq);
    expect(claims.id).toBe('usr_pq_1');
    expect(claims.isAdmin).toBe(false);
    expect(claims.isSuperAdmin).toBe(false);
    expect(claims.scopes).toEqual(['orders:write', 'app:admin']);

    // Replay of the exact same DPoP jti must be rejected
    await expect(verifier.verify(accessToken, fakeReq)).rejects.toThrow(/replay/i);

    // Missing DPoP header when requireDpop=true must be rejected
    await expect(
      verifier.verify(accessToken, { ...fakeReq, headers: { host: 'api.example.com' } })
    ).rejects.toThrow(/DPoP/i);

    // Mismatched HTTP method in DPoP proof must be rejected
    const dpopProof2 = await new jose.SignJWT({
      htm: 'GET',
      htu: 'https://api.example.com/api/collections/orders/records',
      ath,
      jti: 'dpop_jti_2',
    })
      .setProtectedHeader({ alg: 'ML-DSA-65', typ: 'dpop+jwt', jwk: dpopPubJwk })
      .setIssuedAt()
      .sign(dpopKeys.privateKey);
    await expect(
      verifier.verify(accessToken, { ...fakeReq, headers: { host: 'api.example.com', dpop: dpopProof2 } })
    ).rejects.toThrow(/htm/i);

    verifier.dispose();
  });

  it('rejects expired, wrong iss/aud, id+jwt, token_use=id, alg=none, HS256, tampered sig, and disallowed azp', async () => {
    const jose = await loadJose();
    const rsKeys = await jose.generateKeyPair('RS256');
    const otherKeys = await jose.generateKeyPair('RS256');
    const rsJwk = { ...(await jose.exportJWK(rsKeys.publicKey)), kid: 'rs_1', use: 'sig', alg: 'RS256' };

    const customFetch = vi.fn(async () => jsonResponse({ keys: [rsJwk] }));
    const verifier = new ExternalOidcVerifier(
      makeApp(),
      {
        issuer,
        jwksUri: `${issuer}/.well-known/jwks.json`,
        audience,
        allowedClientIds: ['allowed_client'],
        clockToleranceSec: 0,
      },
      { config: makeConfig(), customFetch: customFetch as any }
    );

    const signWith = (claims: any, header: any, key: any = rsKeys.privateKey) =>
      new jose.SignJWT(claims).setProtectedHeader(header).sign(key);

    // 1. Expired
    const expired = await signWith(
      { sub: 'u1', iss: issuer, aud: audience, azp: 'allowed_client', exp: Math.floor(Date.now() / 1000) - 60 },
      { alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' }
    );
    await expect(verifier.verify(expired)).rejects.toThrow();

    // 2. Wrong issuer
    const wrongIss = await signWith(
      { sub: 'u1', iss: 'https://evil.example.com', aud: audience, azp: 'allowed_client', exp: Math.floor(Date.now() / 1000) + 300 },
      { alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' }
    );
    await expect(verifier.verify(wrongIss)).rejects.toThrow();

    // 3. Wrong audience (cross-app replay)
    const wrongAud = await signWith(
      { sub: 'u1', iss: issuer, aud: 'urn:app:other-app', azp: 'allowed_client', exp: Math.floor(Date.now() / 1000) + 300 },
      { alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' }
    );
    await expect(verifier.verify(wrongAud)).rejects.toThrow();

    // 4. ID token confusion via token_use: 'id'
    const idTokenUse = await signWith(
      { sub: 'u1', iss: issuer, aud: audience, azp: 'allowed_client', token_use: 'id', exp: Math.floor(Date.now() / 1000) + 300 },
      { alg: 'RS256', typ: 'JWT', kid: 'rs_1' }
    );
    await expect(verifier.verify(idTokenUse)).rejects.toThrow(/ID tokens/i);

    // 5. ID token confusion via typ: 'id+jwt'
    const idTokenTyp = await signWith(
      { sub: 'u1', iss: issuer, aud: audience, azp: 'allowed_client', exp: Math.floor(Date.now() / 1000) + 300 },
      { alg: 'RS256', typ: 'id+jwt', kid: 'rs_1' }
    );
    await expect(verifier.verify(idTokenTyp)).rejects.toThrow(/token type/i);

    // 6. alg: none
    const algNoneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt' })).toString('base64url');
    const algNonePayload = Buffer.from(JSON.stringify({ sub: 'u1', iss: issuer, aud: audience })).toString('base64url');
    await expect(verifier.verify(`${algNoneHeader}.${algNonePayload}.`)).rejects.toThrow(/algorithm/i);

    // 7. HS256 symmetric confusion
    const hsToken = await new jose.SignJWT({ sub: 'u1', iss: issuer, aud: audience, azp: 'allowed_client' })
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('super-secret-hmac-key-32-chars!!'));
    await expect(verifier.verify(hsToken)).rejects.toThrow(/algorithm/i);

    // 8. Tampered signature (signed by wrong key with matching kid)
    const wrongSig = await signWith(
      { sub: 'u1', iss: issuer, aud: audience, azp: 'allowed_client', exp: Math.floor(Date.now() / 1000) + 300 },
      { alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' },
      otherKeys.privateKey
    );
    await expect(verifier.verify(wrongSig)).rejects.toThrow();

    // 9. Disallowed azp
    const badAzp = await signWith(
      { sub: 'u1', iss: issuer, aud: audience, azp: 'rogue_client', exp: Math.floor(Date.now() / 1000) + 300 },
      { alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' }
    );
    await expect(verifier.verify(badAzp)).rejects.toThrow(/azp/i);

    verifier.dispose();
  });

  it('refreshes JWKS on unknown kid (key rotation) with rate-limit cooldown', async () => {
    const jose = await loadJose();
    const k1 = await jose.generateKeyPair('ES256');
    const k2 = await jose.generateKeyPair('ES256');
    const jwk1 = { ...(await jose.exportJWK(k1.publicKey)), kid: 'kid_1', use: 'sig', alg: 'ES256' };
    const jwk2 = { ...(await jose.exportJWK(k2.publicKey)), kid: 'kid_2', use: 'sig', alg: 'ES256' };

    let phase = 1;
    const customFetch = vi.fn(async () => jsonResponse({ keys: phase === 1 ? [jwk1] : [jwk1, jwk2] }));

    const verifier = new ExternalOidcVerifier(
      makeApp(),
      { issuer, jwksUri: `${issuer}/.well-known/jwks.json`, audience },
      { config: makeConfig(), customFetch: customFetch as any }
    );

    const t1 = await new jose.SignJWT({ sub: 'u1' })
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'kid_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime('5m')
      .sign(k1.privateKey);
    expect((await verifier.verify(t1)).id).toBe('u1');
    expect(customFetch).toHaveBeenCalledTimes(1);

    // Rotate signing key in IdP
    phase = 2;
    const t2 = await new jose.SignJWT({ sub: 'u2' })
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'kid_2' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime('5m')
      .sign(k2.privateKey);
    expect((await verifier.verify(t2)).id).toBe('u2');
    expect(customFetch).toHaveBeenCalledTimes(2);

    // Unknown kid within 10s cooldown should NOT spam JWKS fetch
    const t3 = await new jose.SignJWT({ sub: 'u3' })
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'kid_missing' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime('5m')
      .sign(k2.privateKey);
    await expect(verifier.verify(t3)).rejects.toThrow();
    expect(customFetch).toHaveBeenCalledTimes(2);

    verifier.dispose();
  });

  it('enforces RFC 7662 introspection active/revoked/cache/fail-closed behavior', async () => {
    const jose = await loadJose();
    const rsKeys = await jose.generateKeyPair('RS256');
    const rsJwk = { ...(await jose.exportJWK(rsKeys.publicKey)), kid: 'rs_1', use: 'sig', alg: 'RS256' };

    let introspectMode: 'active' | 'revoked' | 'error' = 'active';
    let introspectCalls = 0;

    const customFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u === `${issuer}/.well-known/jwks.json`) {
        return jsonResponse({ keys: [rsJwk] });
      }
      if (u === `${issuer}/oauth/introspect`) {
        introspectCalls++;
        expect(init?.method).toBe('POST');
        expect((init?.headers as any)?.Authorization).toMatch(/^Basic /);
        if (introspectMode === 'error') {
          return jsonResponse({ error: 'server_error' }, 500);
        }
        return jsonResponse({ active: introspectMode === 'active' });
      }
      return jsonResponse({}, 404);
    });

    const verifier = new ExternalOidcVerifier(
      makeApp(),
      {
        issuer,
        jwksUri: `${issuer}/.well-known/jwks.json`,
        audience,
        introspection: {
          enabled: true,
          endpoint: `${issuer}/oauth/introspect`,
          clientId: 'ns_rs',
          clientSecret: 'super-secret',
          cacheTtlSec: 60,
        },
      },
      { config: makeConfig(), customFetch: customFetch as any }
    );

    const tActive = await new jose.SignJWT({ sub: 'u1' })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setJti('jti_active')
      .setExpirationTime('5m')
      .sign(rsKeys.privateKey);

    const claims = await verifier.verify(tActive);
    expect(claims.id).toBe('u1');
    expect(introspectCalls).toBe(1);

    // Second verify uses introspection cache
    await verifier.verify(tActive);
    expect(introspectCalls).toBe(1);

    // Revoked token -> rejected
    introspectMode = 'revoked';
    const tRevoked = await new jose.SignJWT({ sub: 'u2' })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setJti('jti_revoked')
      .setExpirationTime('5m')
      .sign(rsKeys.privateKey);
    await expect(verifier.verify(tRevoked)).rejects.toThrow(/revoked/i);

    // Outage -> fail closed
    introspectMode = 'error';
    const tOutage = await new jose.SignJWT({ sub: 'u3' })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setJti('jti_outage')
      .setExpirationTime('5m')
      .sign(rsKeys.privateKey);
    await expect(verifier.verify(tOutage)).rejects.toThrow(/revoked/i);

    verifier.dispose();
  });

  it('blocks cloud metadata and private IPs in SsrfGuard unless explicitly allowlisted', async () => {
    await expect(
      SsrfGuard.validateUrl('http://169.254.169.254/latest/meta-data/', ['169.254.169.254'], {
        allowLoopback: true,
        allowPrivateForAllowedDomains: true,
      })
    ).rejects.toThrow(/prohibited/i);

    await expect(
      SsrfGuard.validateUrl('https://10.0.0.5/.well-known/jwks.json', undefined, {
        allowLoopback: true,
        allowPrivateForAllowedDomains: false,
      })
    ).rejects.toThrow(/prohibited/i);

    const allowed = await SsrfGuard.validateUrl('http://10.42.0.15/.well-known/jwks.json', ['10.42.0.15'], {
      isCustomFetch: true,
      allowPrivateForAllowedDomains: true,
    });
    expect(allowed.hostname).toBe('10.42.0.15');

    // IPv4-mapped IPv6 cloud metadata & link-local bypass checks
    expect(SsrfGuard.isCloudMetadata('::ffff:a9fe:a9fe')).toBe(true);
    expect(SsrfGuard.isLinkLocalIp('::ffff:a9fe:a9fe')).toBe(true);
    await expect(
      SsrfGuard.validateUrl('http://[::ffff:169.254.169.254]/latest/meta-data/', ['[::ffff:a9fe:a9fe]', '::ffff:a9fe:a9fe'], {
        isCustomFetch: true,
        allowPrivateForAllowedDomains: true,
      })
    ).rejects.toThrow(/prohibited/i);
  });

  it('enforces RFC 9449 §7.1 DPoP binding even when requireDpop=false, requires exp, gates x-forwarded-*, and fails closed in revalidateClaims', async () => {
    const jose = await loadJose();
    const rsKeys = await jose.generateKeyPair('RS256');
    const rsJwk = { ...(await jose.exportJWK(rsKeys.publicKey)), kid: 'rs_1', use: 'sig', alg: 'RS256' };
    const dpopKeys = await jose.generateKeyPair('ES256');
    const dpopPubJwk = await jose.exportJWK(dpopKeys.publicKey);
    const jkt = await jose.calculateJwkThumbprint(dpopPubJwk, 'sha256');

    const customFetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === `${issuer}/.well-known/jwks.json`) {
        return jsonResponse({ keys: [rsJwk] });
      }
      if (u === `${issuer}/oauth/introspect`) {
        return jsonResponse({ active: true });
      }
      return jsonResponse({}, 404);
    });

    const verifierDefault = new ExternalOidcVerifier(
      makeApp(),
      {
        issuer,
        jwksUri: `${issuer}/.well-known/jwks.json`,
        audience,
        requireDpop: false,
        introspection: {
          enabled: true,
          endpoint: `${issuer}/oauth/introspect`,
          clientId: 'ns_rs',
          cacheTtlSec: 0,
        },
      },
      { config: makeConfig({ trustProxy: false }), customFetch: customFetch as any }
    );

    // 1. Token missing exp claim must be rejected (RFC 9068 §2.2)
    const noExpToken = await new jose.SignJWT({ sub: 'u_no_exp' })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .sign(rsKeys.privateKey);
    await expect(verifierDefault.verify(noExpToken)).rejects.toThrow(/exp/i);

    // 2. DPoP-bound token (cnf.jkt) with Authorization: Bearer must be rejected even when requireDpop=false
    const boundToken = await new jose.SignJWT({ sub: 'u_dpop', cnf: { jkt } })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setJti('jti_bound_1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rsKeys.privateKey);
    await expect(
      verifierDefault.verify(boundToken, {
        method: 'GET',
        protocol: 'https',
        url: '/api/collections/orders/records',
        headers: { host: 'api.example.com', authorization: `Bearer ${boundToken}` },
      } as any)
    ).rejects.toThrow(/DPoP/i);

    // 3. Unbound token with Authorization: DPoP + garbage DPoP header must be rejected
    const unboundToken = await new jose.SignJWT({ sub: 'u_unbound' })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'rs_1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setJti('jti_unbound_1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rsKeys.privateKey);
    await expect(
      verifierDefault.verify(unboundToken, {
        method: 'GET',
        protocol: 'https',
        url: '/api/collections/orders/records',
        headers: { host: 'api.example.com', authorization: `DPoP ${unboundToken}`, dpop: 'garbage' },
      } as any)
    ).rejects.toThrow(/cnf\.jkt/i);

    // 4. trustProxy=false ignores spoofed x-forwarded-host / x-forwarded-proto in DPoP htu check
    const ath = crypto.createHash('sha256').update(boundToken, 'utf8').digest('base64url');
    const spoofedProof = await new jose.SignJWT({
      htm: 'GET',
      htu: 'https://spoofed.attacker.com/api/collections/orders/records',
      ath,
      jti: 'dpop_spoof_1',
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: dpopPubJwk })
      .setIssuedAt()
      .sign(dpopKeys.privateKey);

    await expect(
      verifierDefault.verify(boundToken, {
        method: 'GET',
        protocol: 'http',
        url: '/api/collections/orders/records',
        headers: {
          host: 'internal.example.local',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'spoofed.attacker.com',
          authorization: `DPoP ${boundToken}`,
          dpop: spoofedProof,
        },
      } as any)
    ).rejects.toThrow(/htu/i);

    // trustProxy=true honors x-forwarded-proto and x-forwarded-host
    const verifierTrustedProxy = new ExternalOidcVerifier(
      makeApp(),
      { issuer, jwksUri: `${issuer}/.well-known/jwks.json`, audience },
      { config: makeConfig({ trustProxy: true }), customFetch: customFetch as any }
    );
    const trustedProof = await new jose.SignJWT({
      htm: 'GET',
      htu: 'https://edge.example.com/api/collections/orders/records',
      ath,
      jti: 'dpop_proxy_1',
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: dpopPubJwk })
      .setIssuedAt()
      .sign(dpopKeys.privateKey);
    const proxyClaims = await verifierTrustedProxy.verify(boundToken, {
      method: 'GET',
      protocol: 'http',
      url: '/api/collections/orders/records',
      headers: {
        host: '127.0.0.1:8090',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'edge.example.com',
        authorization: `DPoP ${boundToken}`,
        dpop: trustedProof,
      },
    } as any);
    expect(proxyClaims.id).toBe('u_dpop');

    // 5. revalidateClaims without rawToken fails closed when introspection is enabled and cache is cold/TTL=0
    expect(await verifierDefault.revalidateClaims(proxyClaims)).toBe(false);
    expect(await verifierDefault.revalidateClaims(proxyClaims, boundToken)).toBe(true);

    verifierDefault.dispose();
    verifierTrustedProxy.dispose();
  });
});
