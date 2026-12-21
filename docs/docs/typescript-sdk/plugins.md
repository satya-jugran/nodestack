---
sidebar_position: 4
id: plugins
title: Plugin System
description: Extending NodeStack with modular plugins
---

Plugin System

NodeStack includes a modular plugin architecture that allows packaging collections, hooks, custom routes, and admin UI widgets into reusable packages.

---

## Official Plugins

All official plugins are available both as standalone `@nodestackapp/plugin-*` packages and via `@nodestackapp/server/plugins`:

* **`@nodestackapp/plugin-stripe`**: Webhook listeners, customer sync, and checkout session helpers.
* **`@nodestackapp/plugin-s3`**: Offloads uploaded files to AWS S3, Cloudflare R2, or MinIO via NodeStack's built-in SigV4 `S3StorageDriver`.
* **`@nodestackapp/plugin-resend`**: Transactional email delivery via Resend.
* **`@nodestackapp/plugin-algolia`**: Background synchronization to Algolia search indexes.
* **`@nodestackapp/plugin-chat-notifications`**: Outbound Slack, Discord, and chat webhook alerts.
* **`@nodestackapp/plugin-webhooks`**: Enhanced outbound webhook integration helpers.

---

## Using a Plugin

```typescript
import { NodeStack } from '@nodestackapp/server';
import { s3StoragePlugin } from '@nodestackapp/plugin-s3';

const app = await NodeStack.create();

app.use(s3StoragePlugin({
  bucket: 'my-media-bucket',
  region: 'us-east-1',
  accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
}));

await app.start();
```

---

## Authoring a Custom Plugin

A plugin is simply a function that receives the `NodeStack` instance:

```typescript
import { NodeStackPlugin } from '@nodestackapp/server';

export const analyticsPlugin: NodeStackPlugin = (app, options) => {
  // 1. Hook into record creation
  app.onRecordAfterCreate('*', async (event) => {
    console.log(`[Analytics] Record created in ${event.collection}:`, event.record.id);
  });

  // 2. Add custom routes
  app.router.get('/api/analytics/summary', async () => {
    return { status: 'healthy', trackedEvents: 1024 };
  });
};
```

---

## Plugin Security & Principle of Least Privilege (PoLP) (v2.6.0)

NodeStack enforces strict security isolation boundaries for third-party plugins:

1. **DI Container Token Locking**: Container tokens are sealed prior to plugin initialization. Plugins cannot overwrite or tamper with core framework services.
2. **Safe Service Allowlisting**: Plugins access an isolated application facade. Direct access to internal database connection pools or tenant-scoped private bindings is blocked unless explicitly allowlisted.
3. **Tenant-Scoped Configuration Isolation**: Plugin settings and configuration state are partitioned strictly per tenant app scope, preventing cross-tenant leakage.
4. **EventBus Error Isolation**: Unhandled exceptions thrown by plugin event listeners are safely trapped and logged, ensuring rogue plugin callbacks cannot abort the core event dispatch loop or disrupt in-flight queue operations.

---

## Modular Service Extension Points (v3.0.0)

Beyond high-level plugins, v3.0.0 exposes first-class extension interfaces via `MULTI_TOKENS` and `NodeStackOptions.modules`:
* **`IServiceModule`**: Register custom DAG-ordered modules with `register`, `init`, `start`, and `stop` lifecycle hooks.
* **`IRouteRegistrar`**: Mount custom routes directly onto the Control Plane or Data Plane in `HttpGateway`.
* **`IMigrationContributor`**: Contribute module-owned database tables and migrations into the decentralized `MigrationRunner`.
* **`IOpenApiContributor`** & **`IPermissionContributor`**: Automatically expose new endpoints in `/_/docs` and register custom scopes in the central IAM `PermissionCatalogRegistry`.
