---
sidebar_position: 4
id: migrating-to-v3
title: Migrating from v2 to v3
description: Breaking changes, upgrade checklist, and migration steps for NodeStack v3.0.0
---

# Migrating from v2 to v3

NodeStack **v3.0.0** is a major architectural release introducing a modular cloud runtime, pure async persistence, plane-separated `/api/v1/*` APIs, unified `_users` IAM, and pluggable cloud adapters.

---

## Summary of Breaking Changes

| Area | v2.x | v3.0.0 |
| :--- | :--- | :--- |
| **Node.js Runtime** | Node `>= 22.5` | Node **`>= 24.0.0`** |
| **Programmatic Startup** | `const app = new NodeStack(...)` (sync init) | `const app = await NodeStack.create(...)` (or `new NodeStack(...)` + `await app.init()`) |
| **HTTP Routes** | Unversioned `/api/*` and `/api/apps/:appId/*` | Plane-separated `/api/v1/control/*` and `/api/v1/tenants/:tenantId/<service>/*` exclusively by default |
| **Error Responses** | `{ statusCode, message }` | Canonical `CloudErrorResponse`: `{ error: { code, message, statusCode, requestId, traceId, details? } }` |
| **HTTP Gateway Export** | `HttpServer` | `HttpGateway` (and `TOKENS.HttpGateway`) |
| **Server Plugins Export** | `@nodestackapp/server/plugins` -> `dist/plugins/...` | `@nodestackapp/server/plugins` -> `dist/control-plane/plugins/official/index.js` |
| **CLI Binary Aliases** | `nodestack`, `server`, `nodebase` | `nodestack`, `server` (`nodebase` alias removed) |
| **End-User Auth Directory** | Custom `auth` collections | Unified built-in `_users` directory (`usr_<ULID>`) + `_identities` |
| **Super-Admin Storage** | Per-app admin tables | Host-wide `system.db` control-plane super-admins (`/api/v1/control/admins/*`) |
| **OpenAPI Spec** | Included `/api/*` paths by default | Emits `/api/v1/*` exclusively by default (`includeLegacyPaths: false`) |

---

## Step-by-Step Upgrade Guide

### 1. Upgrade Node.js to 24+

Verify your runtime version before upgrading packages:

```bash
node -v # v24.0.0 or higher
```

Update packages across your server and client workspaces:

```bash
npm install @nodestackapp/server@^3.1.0
npm install nodestack-client@^3.1.0
```

### 2. Switch Embedded Server Boot to Pure Async

Database drivers, migrations, and tenant initialization are now 100% asynchronous. Replace synchronous constructor usage with `NodeStack.create(...)`:

```typescript
// Before (v2)
const app = new NodeStack({ dataDir: './.nodestack/data' });

// After (v3)
const app = await NodeStack.create({ dataDir: './.nodestack/data' });
await app.start();
```

If you need to register custom modules or host/tenant DI overrides before sealing core tokens, construct first, configure, then call `init()` / `start()`:

```typescript
import { NodeStack, TOKENS } from '@nodestackapp/server';

const app = new NodeStack({ dataDir: './.nodestack/data' });
app.configureHost((root) => {
  root.bindInstance(TOKENS.CacheStore, myCacheStore);
});
await app.init();
await app.start();
```

### 3. Migrate Direct HTTP Callers to `/api/v1/*`

In v3.0.0, `HttpGateway` serves `/api/v1/*` exclusively by default:

* **Liveness probe (all HTTP roles):** `GET /api/v1/health`
* **Control Plane:** `/api/v1/control/health`, `/api/v1/control/admins/*`, `/api/v1/control/tenants/*`, `/api/v1/control/tenants/:tenantId/extensions/*` (super-admin plugin & Admin UI extension management), `/api/v1/control/database/*`
* **Data Plane:** `/api/v1/tenants/:tenantId/<service>/*` (`iam`, `datastore`, `storage`, `compute`, `workflows`, `messaging`, `scheduler`, `observability`)

If you have legacy HTTP clients that still call unversioned `/api/*` routes during a staged rollout, opt in temporarily:

```bash
npx @nodestackapp/server start --enable-legacy-routes
```

Or programmatically:

```typescript
const app = await NodeStack.create({
  enableTransitionalLegacyRoutes: true,
});
```

When enabled, legacy `/api/*` responses include RFC 8594 `Deprecation: true` and `Link: </api/v1/control/openapi.json>; rel="successor-version"` headers, and OpenAPI marks legacy operations as `deprecated: true`.

### 4. Update `nodestack-client` Error Handling & Namespaces

`nodestack-client` v3 targets `/api/v1/*` automatically and unpacks `CloudErrorResponse` fields (`err.code`, `err.requestId`, `err.traceId`, `err.details`) onto `ClientResponseError`:

```typescript
import { NodeStackClient, ClientResponseError } from 'nodestack-client';

const client = new NodeStackClient('http://localhost:8090', { tenant: 'default' });

try {
  await client.collection('orders').create(
    { sku: 'SKU-1', total: 49 },
    { idempotencyKey: 'order-123' }
  );
} catch (err) {
  if (err instanceof ClientResponseError) {
    console.error(err.code, err.requestId, err.message);
  }
}
```

Both top-level accessors (`client.auth`, `client.users`, `client.collection(...)`, `client.files`, `client.flows`, `client.functions`, `client.queue(...)`, `client.cron`, `client.logs`) and modular cloud namespaces (`client.controlPlane`, `client.iam`, `client.datastore`, `client.storage`, `client.compute`, `client.workflows`, `client.messaging`, `client.scheduler`, `client.observability`) are available.

### 5. Split-Role Deployments (`RuntimeRole`)

If you deploy NodeStack across multiple processes using `--role` / `NODESTACK_ROLE`, v3 enforces HTTP plane isolation automatically:

* **`all-in-one`** (default): Control Plane + Data Plane + Admin UI + Workers + Scheduler.
* **`control-plane`**: Control Plane (`/api/v1/control/*`), `/api/v1/health`, and Admin UI (`/_/`).
* **`api-gateway`**: Data Plane (`/api/v1/tenants/:tenantId/*`) and `/api/v1/health` only.
* **`worker`** / **`scheduler`**: Headless background execution (no HTTP listener).

### 6. Update Server Imports & Custom Routes

* Replace any `HttpServer` import with `HttpGateway`.
* For direct Fastify plugin registration, use `app.router.raw` (or `app.server.app`) instead of passing `app.server` directly as a Fastify instance.
* Update official plugins (`@nodestackapp/plugin-*`) to `^3.0.0`.

---

## Upgrading from v3.0.0 to v3.1.0

Release **v3.1.0** replaces the legacy SQLite-only **Snapshots** subsystem with the multi-engine **Incremental-Forever Backup & Smart Restore Engine**:

* **Client SDK**: Replace `client.snapshots` calls with `client.backups` (`client.datastore.backups` for tenants and `client.controlPlane.backups` for full-host operations).
* **CLI**: Replace `nodestack snapshots ...` commands with `nodestack backups <create|list|inspect|restore|compact|gc|scrub|purge-tenant|test-s3>`.
* **REST API**: Migrate `/api/v1/tenants/:tenantId/datastore/snapshots/*` callers to `/api/v1/tenants/:tenantId/datastore/backups/*` (and `/api/v1/control/backups/*` for host-level operations).
* **Scheduled Jobs**: Existing `targetType: 'snapshot'` cron schedules are automatically migrated to `targetType: 'backup'` on startup by `SchedulerMigrationContributor`.
* **Server Exports**: `SnapshotService` and `SnapshotController` exports have been removed in favor of `BackupService`, `BackupController`, and `BackupModule`. See the [Backups & Smart Restore Guide](../core-concepts/backups.md).
