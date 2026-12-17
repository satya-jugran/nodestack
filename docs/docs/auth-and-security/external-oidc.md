---
sidebar_position: 2
id: external-oidc
title: External OIDC & Identity Federation
description: Per-app External OIDC / JWKS authentication, Hybrid mode, DPoP, Token Introspection, and unified _users / _identities provisioning
---

# External OIDC & Identity Federation

Starting in **v2.11.0**, each NodeStack application can verify bearer access tokens issued by an external OpenID Connect (OIDC) / OAuth 2.0 Identity Provider (such as WitsAuth, Auth0, Keycloak, Okta, or Entra ID) using stateless JWKS verification—without requiring local password storage or user synchronization.

---

## Per-Application Auth Modes

Every application configures an `authMode` independently:

| Mode | Behavior |
| :--- | :--- |
| **`local`** *(default)* | Built-in NodeStack authentication using the unified `_users` IAM directory, bcrypt passwords, and HS256 JWTs. |
| **`external_oidc`** | Verifies external OIDC access tokens via JWKS and JIT-provisions callers into `_users` + `_identities`. Local login, registration, OAuth2 exchange, and verification flows are blocked with `403 Forbidden` (`code: "EXTERNAL_AUTH_ENFORCED"`). |
| **`hybrid`** | Accepts both external OIDC JWTs and local NodeStack JWTs into the same `_users` principal directory. Incoming tokens are routed by inspecting `iss` (matching the configured OIDC issuer) or asymmetric `alg` headers. |

> Host **Super-Admin** JWTs can still administer `external_oidc` apps by default (`allowSuperAdminBypass: true`, configurable per app).

---

## Configuring External OIDC

### Via Web Admin UI

1. Open the Admin UI (`/_/`) and select the target application in the top **App Switcher**.
2. Navigate to **IAM** in the left sidebar (which unifies **Identity**, **Users**, **Access**, **Roles**, and **API Keys**) or open **App Settings**.
3. Choose **External OIDC** or **Hybrid**, enter the **Issuer** and **Audience**, and optionally expand advanced settings (JWKS URI, Allowed Client IDs, DPoP, Token Introspection, Auto-Linking, and Super-Admin Bypass).
4. Save changes—NodeStack hot-reloads the app's verifier immediately and JIT-provisions incoming OIDC callers into `_users` and `_identities`.

### Via REST API

Configure `authMode` and `authConfig` when creating (`POST /api/apps`) or updating (`PATCH /api/apps/:appId`) an application as a super-admin:

```bash
curl -X PATCH http://localhost:8090/api/apps/default \
  -H "Authorization: Bearer <SUPERADMIN_JWT>" \
  -H "Content-Type: application/json" \
  -d '{
    "authMode": "external_oidc",
    "authConfig": {
      "allowSuperAdminBypass": true,
      "oidc": {
        "issuer": "https://auth.example.com",
        "audience": ["https://api.example.com"],
        "allowedClientIds": ["web-spa-client"],
        "adminRoles": ["tenant_admin"],
        "adminScopes": ["admin:*"],
        "requireDpop": false,
        "introspection": {
          "enabled": true,
          "endpoint": "https://auth.example.com/oauth/introspect",
          "clientId": "nodestack-api",
          "clientSecret": "super-secret-value",
          "cacheTtlSec": 15
        }
      }
    }
  }'
```

### Configuration Reference (`authConfig.oidc`)

| Field | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `issuer` | Yes | — | Exact expected JWT `iss` claim (and base URL for `.well-known/openid-configuration` discovery). |
| `audience` | Yes | — | Expected `aud` string or array of strings (prevents cross-app token replay). |
| `jwksUri` | No | Discovered | Explicit JWKS endpoint URL. If omitted, discovered from `${issuer}/.well-known/openid-configuration`. |
| `allowedClientIds` | No | Any | Optional allowlist of `azp` / `client_id` values. |
| `acceptedTokenTypes` | No | `["at+jwt", "application/at+jwt", "JWT"]` | Accepted JWT `typ` header values. |
| `algorithms` | No | `RS*`, `ES*`, `PS*`, `EdDSA`, `ML-DSA-44/65/87` | Allowed asymmetric JWS algorithms (classical + Post-Quantum `kty: "AKP"`). `none` and `HS*` are always rejected. |
| `claims` | No | Standard claims | Claim mapping overrides for `subject`, `email`, `scopes`, `roles`, and `actor`. |
| `adminRoles` | No | `[]` | Token roles that grant tenant-level `isAdmin: true` inside the app (never grants host `isSuperAdmin`). |
| `adminScopes` | No | `[]` | Token scopes that grant tenant-level `isAdmin: true` inside the app (never grants host `isSuperAdmin`). |
| `clockToleranceSec` | No | `30` (max `300`) | Clock skew tolerance in seconds for `exp` / `nbf`. |
| `jwksCacheTtlSec` | No | `3600` | JWKS cache TTL in seconds (`10`–`86400`), with forced refresh cooldown on unknown `kid`. |
| `requireDpop` | No | `false` | Enforce RFC 9449 DPoP proof verification (`DPoP` header, `cnf.jkt` binding, `htm`/`htu`, and `jti` replay protection). |
| `introspection` | No | Disabled | Optional RFC 7662 token introspection (`enabled`, `endpoint`, `clientId`, `clientSecret`, `cacheTtlSec`). |

:::tip Secret Protection at Rest
`introspection.clientSecret` is encrypted at rest using **AES-256-GCM** (key derived from `NODESTACK_JWT_SECRET`) and is always returned as `"[REDACTED]"` in `GET /api/apps` and `PATCH /api/apps/:appId` responses.
:::

---

## Public Auth Discovery Endpoints

Frontend and mobile clients can discover an app's active auth mode and safe OIDC metadata without authentication:

```http
GET /api/auth/config
GET /api/apps/:appId/auth/config
```

Example response:

```json
{
  "authMode": "external_oidc",
  "oidc": {
    "issuer": "https://auth.example.com",
    "audience": ["https://api.example.com"],
    "adminRoles": ["tenant_admin"],
    "adminScopes": ["admin:*"]
  }
}
```

When `authMode` is `'external_oidc'`, `GET /api/auth/methods` also returns `authMode: "external_oidc"`, `passwordEnabled: false`, `authProviders: []`, and the public `oidc` metadata instead of local OAuth2 providers.

With `nodestack-client`:

```typescript
const authConfig = await client.getAuthConfig();
// Or for a specific app:
const tenantCfg = await client.apps.getAuthConfig('my-app');

if (authConfig.authMode !== 'local') {
  // Store the access token issued by your external OIDC IdP
  client.authStore.save(externalOidcAccessToken);
}
```

---

## Unified `_users` & `_identities` JIT Provisioning

External Identity Providers often use `sub` formats (such as `auth0|64f...`, URNs, or opaque strings) that differ from NodeStack's internal record IDs. To keep relational schemas clean across all auth modes, NodeStack maps every external `(provider, issuer, providerUserId)` in `_identities` (`ext_<ULID>`) to a single canonical principal in **`_users`** (`usr_<ULID>`).

### `_identities` Table Schema

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | `text` | Stable identity link ID (`ext_<ULID>`). |
| `userId` | `text` | Foreign key to `_users.id` (`ON DELETE CASCADE`). |
| `provider` | `text` | Provider identifier (`'external_oidc'`, `'google'`, `'github'`, etc.). |
| `providerUserId` | `text` | Verified OIDC `sub` or OAuth2 provider user ID. |
| `issuer` | `text` | Verified OIDC `iss` claim (nullable for social OAuth2). |
| `identityKey` | `text` (unique) | Deterministic key linking `(provider, issuer, providerUserId)`. |
| `email` | `text` | Latest email claim (nullable). |
| `emailVerified` | `bool` | Whether the IdP asserted `email_verified: true`. |
| `lastSeenAt` | `date` | Last authentication timestamp (write-throttled). |

### Using `@request.auth.id` with Relations & `?expand=`

On every verified external OIDC request, NodeStack lazily resolves (or JIT-provisions / verified-email-links) the caller's `_users` row using in-flight deduplication and exposes its stable `usr_...` ID as **`@request.auth.id`**:

1. Add a `relation` field (e.g., `owner`) on your collection pointing to **`_users`**.
2. Protect the collection with an RLS condition:
   ```text
   owner = @request.auth.id
   ```
3. Expand the user directly on record queries (non-admin / non-owner callers receive safe public fields `{ id, displayName, avatar, verified, created }` without leaking `email`):
   ```http
   GET /api/collections/orders/records?expand=owner
   ```

---

## Access Rules, Scopes, Realtime & Audit Logs

### Access Rule Context & Operators

Verified external OIDC tokens populate the following fields on `@request.auth`:

* `@request.auth.id` — Unified `_users.id` (`usr_...`)
* `@request.auth.email` — Mapped email claim
* `@request.auth.verified` — Email verification flag
* `@request.auth.scopes` — Array of token scopes
* `@request.auth.actor.sub` — Delegating actor subject (RFC 8693 `act` claim)
* `@request.auth.authProvider` — `'external_oidc'` (or `'local'` / `'api_key'`)

Use the **`?=`** (contains exact element) and **`?!`** (does not contain exact element) operators to check roles or scopes safely:

```text
@request.auth.roles ?= "editor" && @request.auth.scopes ?= "articles:write"
@request.auth.actor.sub != ""
```

### Subsystem Scopes

External OIDC tokens carrying `scopes` are evaluated by the same scoped authorization helpers as M2M API keys, enabling fine-grained access to collections, queues, cron schedules, and log ingestion without granting full admin rights.

### Realtime SSE & Audit Attribution

* **Realtime SSE**: Client connections are isolated by `authProvider` and `issuer`. Refreshed OIDC access tokens (with a new `jti`) for the same `(issuer, subject, app)` continue to match existing subscriptions, while expired or revoked tokens are revalidated and disconnected.
* **Audit Logs**: `_audit_logs` records `authProvider` (`'external_oidc'`) and `actorId` (from `actor.sub`), displayed in the Admin UI Audit Log view with an `OIDC` badge and `via actor: ...` indicator.

---

## Network & Reverse Proxy Configuration

* **Internal / Private IdPs**: Outbound discovery, JWKS, and introspection requests pass through `SsrfGuard`. To allow a self-hosted IdP on a private network (for example, an internal Keycloak or WitsAuth container), allowlist its hostname via `NODESTACK_OIDC_ALLOWED_INTERNAL_HOSTS` (or `oidcAllowedInternalHosts` programmatically). Cloud metadata and link-local addresses (`169.254.0.0/16`, `fe80::/10`) remain blocked unconditionally.
* **Behind a Reverse Proxy (DPoP)**: When `requireDpop: true` is used behind Nginx, Caddy, or a load balancer, set `NODESTACK_TRUST_PROXY=true` (or `trustProxy: true`) so `htu` verification resolves the external scheme and host from forwarded headers.
