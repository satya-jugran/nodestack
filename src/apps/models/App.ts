export type AppAuthMode = 'local' | 'external_oidc' | 'hybrid';

export interface ExternalOidcClaimsConfig {
  subject?: string;
  email?: string;
  scopes?: string;
  roles?: string;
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
  /** Roles or scopes that grant App-level `isAdmin: true` inside this tenant (NEVER grants `isSuperAdmin`) */
  adminRoles?: string[];
  adminScopes?: string[];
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
}

export interface PublicAppAuthConfig {
  authMode: AppAuthMode;
  oidc?: {
    issuer: string;
    audience: string | string[];
    profileCollection?: string;
    adminRoles?: string[];
    adminScopes?: string[];
  };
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
  const oidc = app.authConfig?.oidc;
  if (!oidc) {
    return { authMode };
  }
  return {
    authMode,
    oidc: {
      issuer: oidc.issuer,
      audience: oidc.audience,
      ...(oidc.profileCollection ? { profileCollection: oidc.profileCollection } : {}),
      ...(oidc.adminRoles ? { adminRoles: oidc.adminRoles } : {}),
      ...(oidc.adminScopes ? { adminScopes: oidc.adminScopes } : {}),
    },
  };
}

export interface AppModel {
  id: string;
  name: string;
  slug: string;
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

export interface CreateAppDto {
  name: string;
  slug?: string;
  description?: string;
  icon?: string;
  template?: 'ecommerce' | 'blog' | 'crm' | string;
  authMode?: AppAuthMode;
  authConfig?: AppAuthConfig | null;
}

export interface UpdateAppDto {
  name?: string;
  description?: string;
  icon?: string;
  authMode?: AppAuthMode;
  authConfig?: AppAuthConfig | null;
}
