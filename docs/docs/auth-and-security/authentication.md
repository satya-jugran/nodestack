---
sidebar_position: 1
id: authentication
title: Authentication & Unified IAM Users
description: Unified IAM user directory (_users), password hashing, self-service auth endpoints, and token issuance
---

# Authentication & Unified IAM Users

NodeStack provides a built-in **Unified IAM Principal Model** with zero external dependencies, alongside per-application **External OIDC / JWKS** and **Hybrid** authentication modes.

Every end user—whether registered via local email/password, OAuth2 social login, or External OIDC JIT provisioning—lives in a single protected system table (`_users`) with a stable `usr_<ULID>` ID (`@request.auth.id`) and linked external credentials in `_identities`.

:::tip Using an External Identity Provider?
Each application can be configured in `local`, `external_oidc`, or `hybrid` mode with stateless JWKS verification (including Post-Quantum `ML-DSA-*`), optional DPoP and Token Introspection, and JIT provisioning into the unified `_users` directory. See the [**External OIDC & Identity Federation Guide**](./external-oidc.md).
:::

:::info Tenant IAM Users vs. Host Super-Admins
The `_users` directory is **tenant-scoped** (isolated per application). Host-level platform operators (**Super-Admins**) are stored separately and exclusively in `system.db` (`_admins`) and managed via `/api/v1/control/admins/*`, the `superuser` CLI, or the top-right Account menu in the Admin UI. See [**Super-Admins & Session Revocation**](./session-revocation.md).
:::

---

## Built-in IAM Users (`_users`)

Instead of creating separate `type: 'auth'` collections, NodeStack manages all end users in the built-in `_users` system table with:
* Normalized, nullable-unique email addresses (supporting email-less OIDC/OAuth subjects).
* Password hashing with `bcryptjs` and configurable password policies (`minPasswordLength`, `allowSelfRegistration`, `requireVerifiedEmail`, `autoLinkVerifiedEmail`, `defaultRoleIds`).
* Signed JWT session issuance bound to per-user `tokenKey` for instant session revocation and SSE disconnect.
* Safe `relation -> _users` foreign keys and `?expand=` projections (`id`, `displayName`, `avatar`, `verified`, `created`, plus `email` only for Admins or the user themselves).
* Guarded SQL View `JOIN _users` support (credential columns and `SELECT *` are blocked; `_users.email` is masked unless Admin or self).

---

## Registration & Login

### Register via REST API

```bash
curl -X POST http://localhost:8090/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "email": "user@example.com",
    "password": "UserSecretPassword123!",
    "displayName": "Alex Vance"
  }'
```

### Login via REST API

```bash
curl -X POST http://localhost:8090/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "user@example.com",
    "password": "UserSecretPassword123!"
  }'
```

Response:
```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "user": {
    "id": "usr_01j9x8172ab...",
    "email": "user@example.com",
    "displayName": "Alex Vance",
    "avatar": null,
    "verified": false,
    "authSource": "local",
    "created": "2026-10-15T08:00:00.000Z",
    "updated": "2026-10-15T08:00:00.000Z"
  }
}
```

### Passing the Token in Subsequent Requests

Add the `Authorization` header to protected requests:

```
Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
```

### Canonical Auth & IAM Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/auth/register` | Register a new local IAM user (subject to `allowSelfRegistration`). |
| `POST` | `/api/auth/login` | Authenticate with email & password and receive a JWT. |
| `POST` | `/api/auth/refresh` | Refresh the current authenticated user's session JWT. |
| `POST` | `/api/auth/logout` | Rotate `tokenKey` to revoke active sessions immediately. |
| `GET` / `PATCH` | `/api/auth/me` | Fetch or update the current user's profile (`displayName`, `avatar`, password). |
| `GET` / `DELETE` | `/api/auth/me/identities[/:id]` | List or unlink external OAuth2/OIDC identities (guards against self-lockout). |
| `GET` | `/api/auth/methods` | Discover enabled password/OAuth2/OIDC authentication methods. |
| `POST` | `/api/auth/oauth2` | Exchange OAuth2 PKCE authorization code for a unified IAM session. |
| `POST` | `/api/auth/request-verification` | Request an email verification token. |
| `POST` | `/api/auth/confirm-verification` | Confirm email verification using a verification token. |
| `GET` / `PUT` | `/api/auth/config` | Read public auth config or update auth policies (Admin / App Admin). |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/auth/users[/:userId]` | Admin IAM user directory CRUD, disable/enable, and session revocation. |

All endpoints are also mounted under `/api/apps/:appId/auth/*` for multi-app deployments.

---

## Using `nodestack-client`

The TypeScript client handles token storage and auto-header injection automatically:

```typescript
import NodeStackClient from 'nodestack-client';

const client = new NodeStackClient('http://localhost:8090');

// Register
const reg = await client.auth.register({
  email: 'user@example.com',
  password: 'UserSecretPassword123!',
  displayName: 'Alex Vance',
});

// Login
const authData = await client.auth.login(
  'user@example.com',
  'UserSecretPassword123!'
);

console.log('Logged in user ID:', authData.user.id);
console.log('Valid token:', client.authStore.isValid);

// Self profile & logout
const me = await client.auth.me();
await client.auth.logout();
```

---

## Registration & Email Verification Security

* **Cryptographic Token Binding**: Verification tokens are bound directly to the recipient's email address and tenant scope, preventing cross-tenant token replay attacks.
* **Token Redaction in API Responses**: Verification tokens are strictly redacted from HTTP response payloads to prevent leakage across client logs and proxies.
* **Self-Service Field Guard**: Self-service updates (`PATCH /api/auth/me`) cannot mutate `verified`, `disabled`, `authSource`, or `metadata`; those transitions require verified tokens or admin authorization via `/api/auth/users/:userId`.
* **Instant Revocation**: Disabling a user or calling `POST /api/auth/users/:userId/revoke-sessions` rotates `tokenKey` immediately, invalidating all JWTs and disconnecting active Realtime SSE streams.
