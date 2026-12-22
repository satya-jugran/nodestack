---
sidebar_position: 2
id: session-revocation
title: Super-Admins & Session Revocation
description: Control-plane super-admin lifecycle, isolation from tenant IAM users, and immediate token invalidation
---

# Super-Admins & Session Revocation

NodeStack separates **Control-Plane Super-Admins (`_admins`)** from **Tenant Data-Plane IAM Users (`_users` + `_identities`)**:

| Dimension | Control-Plane Super-Admin (`_admins`) | Tenant IAM User (`_users`) |
| :--- | :--- | :--- |
| **Storage** | Exclusively in `system.db` (`AppRegistry`) | Per-tenant database (`apps/<slug>/data.db`) |
| **Scope** | Host-wide across all tenants, database engine, and control plane | Isolated to a single tenant application |
| **API Prefix** | `/api/v1/control/admins/*` | `/api/v1/tenants/:tenantId/iam/auth/*` |
| **Elevation** | Native `isSuperAdmin: true` | Can be elevated to tenant admin via `app:admin` policy (`elevatedByPolicy: true`), never `isSuperAdmin` |

Because super-admins live exclusively in `system.db` (and `_admins` is never created in tenant databases), platform operators retain break-glass access even if a tenant switches to `external_oidc` or disables local authentication, while tenant exports and user directories remain completely isolated.

---

## Managing Super-Admins

### 1. Web Admin UI

After bootstrapping the first super-admin on first launch (`/_/`), open the top-right **Account menu**:
* **Manage Super-Admins (`/_/admins`)**: View all platform operators, add new super-admins, edit display names, reset passwords, disable/re-enable accounts, revoke active sessions, or delete operators.
* **My Account**: Update your own display name or change your password (requiring your current password, rotating your JWT automatically).

### 2. CLI Commands

```bash
# List all control-plane super-admins
npx @nodestackapp/server superuser list

# Create a super-admin (alias: `admin create`)
npx @nodestackapp/server superuser create ops@example.com MySecretPassword123! --name "Ops Engineer"

# Reset password (rotates tokenKey and revokes active sessions)
npx @nodestackapp/server superuser reset-password ops@example.com NewStrongPassword456!

# Disable or re-enable an account
npx @nodestackapp/server superuser disable ops@example.com
npx @nodestackapp/server superuser enable ops@example.com

# Revoke all active JWTs and SSE streams without changing password
npx @nodestackapp/server superuser revoke-sessions ops@example.com

# Delete a super-admin account
npx @nodestackapp/server superuser delete ops@example.com
```

### 3. Control Plane REST API

Once an initial super-admin exists, all lifecycle endpoints strictly require `isSuperAdmin: true` (IAM users elevated via `app:admin` and tenant API keys are rejected with `403`):

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/control/admins/has-admins` | Public | Check whether initial bootstrap is complete. |
| `POST` | `/api/v1/control/admins/create-initial` | Initial setup only | Atomically bootstrap the first super-admin and return `{ token, admin }`. |
| `POST` | `/api/v1/control/admins/auth-with-password` | Public | Authenticate with email & password (returns 14-day JWT). |
| `GET` | `/api/v1/control/admins/me` | Super-Admin | Fetch the authenticated super-admin's profile. |
| `PATCH` | `/api/v1/control/admins/me` | Super-Admin | Update own `displayName`/`avatar` or change password (requires `oldPassword`, returns rotated `token`). |
| `GET` | `/api/v1/control/admins` | Super-Admin | List all control-plane super-admins. |
| `POST` | `/api/v1/control/admins` | Super-Admin (or initial setup) | Create a new super-admin (`email`, `password`, optional `displayName`, `avatar`). |
| `GET` | `/api/v1/control/admins/:id` | Super-Admin | Fetch a single super-admin by ID. |
| `PATCH` | `/api/v1/control/admins/:id` | Super-Admin | Update `displayName`, `avatar`, `disabled`, or reset `password`. |
| `POST` | `/api/v1/control/admins/:id/revoke-sessions` | Super-Admin | Rotate `tokenKey` and immediately invalidate active sessions. |
| `DELETE` | `/api/v1/control/admins/:id` | Super-Admin | Permanently delete a super-admin account. |

### 4. Client SDK (`nodestack-client`)

```typescript
// Authenticate
await client.admins.authWithPassword('admin@nodestack.io', 'MySecretPassword123!');

// Lifecycle management
const { items } = await client.admins.list();
const ops = await client.admins.create({
  email: 'ops@nodestack.io',
  password: 'OpsPassword123!',
  displayName: 'Ops Engineer',
});
await client.admins.update(ops.id, { disabled: true });
await client.admins.revokeSessions(ops.id);
await client.admins.delete(ops.id);

// Self-service profile & password update (auto-saves rotated token to authStore)
await client.admins.updateMe({
  displayName: 'Platform Owner',
  oldPassword: 'MySecretPassword123!',
  password: 'NewStrongPassword456!',
});
```

---

## Security Guardrails & Instant Session Revocation

* **Self-Lockout & Last-Active-Admin Protection**: You cannot disable or delete your own account via HTTP, and atomic conditional SQL guards guarantee concurrent disable/delete calls can never leave zero active super-admins.
* **No Account-Status Enumeration**: `authenticateAdmin` verifies the password hash before checking `disabled`, so wrong passwords always return `401 Invalid admin credentials` while valid credentials for a disabled account return `403 ACCOUNT_DISABLED`.
* **Instant `tokenKey` Revocation**: Every super-admin and IAM user carries a cryptographic `tokenKey` embedded in issued JWTs. Changing a password, disabling an account, deleting an account, or calling `revoke-sessions` rotates `tokenKey`, evicts local and distributed `ICacheStore` token caches, broadcasts a pub/sub revocation event across nodes, and immediately disconnects active Realtime SSE streams.
