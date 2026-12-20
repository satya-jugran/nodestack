export type AppAuthMode = 'local' | 'external_oidc' | 'hybrid';
export type AppEnvironment = 'development' | 'staging' | 'production';
export type TenantStatus = 'active' | 'suspended' | 'provisioning' | 'deleting';

export interface ExternalOidcClaimsConfig {
  subject?: string;
  email?: string;
  emailVerified?: string;
  name?: string;
  picture?: string;
  scopes?: string;
  actor?: string;
}

export interface ExternalOidcIntrospectionConfig {
  enabled: boolean;
  endpoint: string;
  clientId: string;
  /** Encrypted at rest; NEVER returned in plaintext by HTTP API responses */
  clientSecret?: string | null;
  cacheTtlSec?: number;
}

export interface ExternalOidcConfig {
  /** Exact expected `iss` claim */
  issuer: string;
  /** JWKS endpoint URL; if omitted, resolved via `${issuer}/.well-known/openid-configuration` */
  jwksUri?: string;
  /** Required `aud` claim value(s) — prevents cross-app token replay */
  audience: string | string[];
  /** Optional allowlist of `azp` / `client_id` values */
  allowedClientIds?: string[];
  /** Accepted JWT `typ` headers (default: ['at+jwt', 'application/at+jwt', 'JWT']) */
  acceptedTokenTypes?: string[];
  /** Accepted JWS algorithms (default includes RS/ES/PS/EdDSA and ML-DSA; NEVER 'none' or HS*) */
  algorithms?: string[];
  /** Claim mapping overrides */
  claims?: ExternalOidcClaimsConfig;
  /** Clock skew tolerance in seconds (default: 30, max: 300) */
  clockToleranceSec?: number;
  /** JWKS cache TTL in seconds (default: 3600) */
  jwksCacheTtlSec?: number;
  /** Optional DPoP enforcement (RFC 9449) */
  requireDpop?: boolean;
  /** Optional RFC 7662 Token Introspection for strict revocation checks */
  introspection?: ExternalOidcIntrospectionConfig;
  /** Optional shadow profile collection name (e.g. 'profiles') */
  profileCollection?: string;
}

export interface AppAuthConfig {
  oidc?: ExternalOidcConfig;
  /** In 'external_oidc' mode, whether host super-admin JWTs can still administer this app (default: true) */
  allowSuperAdminBypass?: boolean;
  /** Whether end users can self-register via POST /api/auth/register in local/hybrid mode (default: true) */
  allowSelfRegistration?: boolean;
  /** Auto-link verified external OIDC/OAuth2 emails to verified _users accounts (default: true) */
  autoLinkVerifiedEmail?: boolean;
  /** Minimum password length for local users (default: 8, range: 8..128) */
  minPasswordLength?: number;
  /** Require verified email before local password login (default: false) */
  requireVerifiedEmail?: boolean;
  /** Optional local role IDs automatically assigned upon self-registration */
  defaultRoleIds?: string[];
}

export interface PublicAppAuthConfig {
  authMode: AppAuthMode;
  allowSelfRegistration: boolean;
  minPasswordLength: number;
  requireVerifiedEmail: boolean;
  oidc?: {
    issuer: string;
    audience: string | string[];
    profileCollection?: string;
  };
}

export interface AdminAppAuthConfig extends PublicAppAuthConfig {
  autoLinkVerifiedEmail: boolean;
  defaultRoleIds: string[];
  allowSuperAdminBypass: boolean;
}

export const REDACTED_SECRET = '[REDACTED]';

export function redactAppModel(app: AppModel): AppModel {
  if (!app.authConfig?.oidc?.introspection?.clientSecret) {
    return app;
  }
  return {
    ...app,
    authConfig: {
      ...app.authConfig,
      oidc: {
        ...app.authConfig.oidc,
        introspection: {
          ...app.authConfig.oidc.introspection,
          clientSecret: REDACTED_SECRET,
        },
      },
    },
  };
}

export function getPublicAppAuthConfig(app: Pick<AppModel, 'authMode' | 'authConfig'>): PublicAppAuthConfig {
  const authMode: AppAuthMode = app.authMode || 'local';
  const cfg = app.authConfig || {};
  const allowSelfRegistration =
    authMode === 'external_oidc' ? false : cfg.allowSelfRegistration !== false;
  const minPasswordLength =
    typeof cfg.minPasswordLength === 'number' && Number.isFinite(cfg.minPasswordLength)
      ? Math.max(8, Math.min(128, Math.floor(cfg.minPasswordLength)))
      : 8;
  const requireVerifiedEmail = Boolean(cfg.requireVerifiedEmail);
  const oidc = cfg.oidc;
  const base: PublicAppAuthConfig = {
    authMode,
    allowSelfRegistration,
    minPasswordLength,
    requireVerifiedEmail,
  };
  if (!oidc) {
    return base;
  }
  return {
    ...base,
    oidc: {
      issuer: oidc.issuer,
      audience: oidc.audience,
      ...(oidc.profileCollection ? { profileCollection: oidc.profileCollection } : {}),
    },
  };
}

export function getAdminAppAuthConfig(app: Pick<AppModel, 'authMode' | 'authConfig'>): AdminAppAuthConfig {
  const pub = getPublicAppAuthConfig(app);
  const cfg = app.authConfig || {};
  return {
    ...pub,
    autoLinkVerifiedEmail: cfg.autoLinkVerifiedEmail !== false,
    defaultRoleIds: Array.isArray(cfg.defaultRoleIds) ? [...cfg.defaultRoleIds] : [],
    allowSuperAdminBypass: cfg.allowSuperAdminBypass !== false,
  };
}

export interface AppModel {
  id: string;
  /** Canonical URL, scope, and resourceId identifier (immutable after create) */
  name: string;
  /** Human-readable display label (always editable) */
  displayName: string;
  /** Owning organization identifier (default: 'org_default') */
  orgId: string;
  /** Deployment region identifier (default: 'local') */
  region: string;
  /** Tenant operational status */
  status: TenantStatus;
  /** Deployment environment mode controlling production safeguards (Super-Admin only) */
  environment: AppEnvironment;
  /** Canonical 6-segment NodeStack Resource Name (NRN) */
  nrn?: string;
  resourceId?: string;
  description: string;
  icon: string;
  isDefault: boolean;
  authMode: AppAuthMode;
  authConfig?: AppAuthConfig | null;
  created: string;
  updated: string;
  stats?: {
    collectionsCount: number;
    recordsCount: number;
    storageSizeBytes: number;
    dbSizeBytes: number;
  };
}

/** v3 cloud-oriented alias for AppModel */
export type TenantModel = AppModel;

export interface CreateAppDto {
  name?: string;
  displayName?: string;
  orgId?: string;
  region?: string;
  status?: TenantStatus;
  environment?: AppEnvironment;
  description?: string;
  icon?: string;
  template?: 'ecommerce' | 'blog' | 'crm' | string;
  authMode?: AppAuthMode;
  authConfig?: AppAuthConfig | null;
}

export interface UpdateAppDto {
  displayName?: string;
  orgId?: string;
  region?: string;
  status?: TenantStatus;
  environment?: AppEnvironment;
  description?: string;
  icon?: string;
  authMode?: AppAuthMode;
  authConfig?: AppAuthConfig | null;
}
