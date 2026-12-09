---
type: "Reference"
title: "Quickstart & Repository Overview"
openwiki_generated: true
verified:
  - by: openwiki/0.9.0
    at: 2026-11-30T08:06:46.481Z
sources:
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-12bfee6a9502bbf40408cc73
    resource: repo://src/cli/cli.ts
  - id: openwiki-source-fe3a0494484969183d43cce8
    resource: repo://src/cli/sea-entry.ts
  - id: openwiki-source-c942457dceafcb8999d7c078
    resource: repo://src/core/config/ConfigService.ts
  - id: openwiki-source-7e1b43beadfd69a26784c63e
    resource: repo://src/core/config/EnvLoader.ts
  - id: openwiki-source-d1fbef09192ffbab6eff0bc2
    resource: repo://src/index.ts
  - id: openwiki-source-b4b029988cbb0f1f8db7496e
    resource: repo://src/NodeStack.ts
  - id: openwiki-source-6ef2b73e0eabdb84d8cc7283
    resource: repo://tests/nodestack.test.ts
generated: { by: "doc-gen", at: "2026-11-30T08:06:46.481Z" }
---

# Quickstart & Repository Overview

NodeStack (`@nodestackapp/server` v2.10.0) is a TypeScript-native embedded backend stack built on `node:sqlite` (with PostgreSQL and MSSQL support) and Fastify. It combines dynamic collections and SQL views, JWT authentication, collection access rules, serverless functions, recurring cron schedules, workflow automation flows, durable background queues, realtime SSE, outbound webhooks, point-in-time snapshots, structured observability logging, and a bundled single-file Admin UI into a single package and CLI.

---

## Documentation Index

- **[Core Architecture & Multi-App Isolation](./architecture-and-multi-app.md)**: `NodeStack` facade, `AppContext` service container, `AppManager` multi-tenant lifecycle, `MaintenanceGate`, and `ConfigService`/`EnvLoader`.
- **[Database, Collections & Record Engine](./database-and-records.md)**: `DatabaseService` (unified async drivers across SQLite/PostgreSQL/MSSQL), `SchemaService` (`base`/`auth`/`view` collections, `ViewQueryValidator`, `ViewSchemaInferrer`, dependency resolution), `RecordService` CRUD/hooks, `QueryFilterParser` filters, `TypeGenerator`, and `SchemaInferenceService`.
- **[Authentication, Security & Access Rules](./auth-and-rules.md)**: `AuthService` (admins, auth collections, OAuth2, OTP/MFA), `RuleEngine` access expressions, `CryptoService` (`scrypt`, HS256 JWTs, AES-256-GCM), `RateLimiter`, and `SsrfGuard`.
- **[Serverless Functions, Automation Flows & Queues](./functions-flows-and-queues.md)**: `FunctionService` VM sandbox (`ctx`), `CronService`, `FlowService` state machines, and unified async `QueueService` jobs and dead-letter queue.
- **[HTTP Server, REST API & Admin Dashboard](./http-and-admin-ui.md)**: `HttpServer`, Fastify controllers (`/api/...` and `/api/apps/:appSlug/...`), OpenAPI 3.0 generation, and the bundled Admin UI (`src/admin/ui/`).
- **[Plugins, Starter Templates & Client SDK](./plugins-templates-and-client-sdk.md)**: `PluginManager` and `PluginSdkContext`, built-in plugins (`s3-storage`, `resend`, `stripe`, `chat-notifications`, `algolia`), starter templates (`ecommerce`, `blog`, `crm`), `MockDataService`, and `nodestack-client`.
- **[Files, Realtime, Webhooks, Snapshots & Observability](./storage-and-operations.md)**: `FileStorageService`, `RealtimeService` (SSE), `WebhookService`, `SnapshotService`, `AuditLogService`, `AnalyticsService`, and `LogService`.

---

## Workspace & Repository Layout

| Path | Description |
| :--- | :--- |
| `src/index.ts` | Public library entrypoint exporting `NodeStack`, core services, error classes, and types |
| `src/NodeStack.ts` | Top-level `NodeStack` class orchestrating `AppManager`, `HttpServer`, lifecycle hooks, and multi-app routing |
| `src/cli/cli.ts` & `src/cli/commands/` | Commander-based CLI (`nodestack`) modularized into `src/cli/commands/*` implementing `init`, `config`, `start`, `superuser`, `typegen`, `openapi`, `mock`, `import-json`, `template`, `collection`, `snapshots`, `api-keys`, and `db` |
| `src/cli/sea-entry.ts` | Entrypoint for the bundled Node.js Single Executable Application (`nodestack.exe` / binary) |
| `src/core/` | Core infrastructure: `AppContext`, `AppManager`, `MaintenanceGate`, `EventBus`, `ConfigService`, `EnvLoader`, `CryptoService`, `RateLimiter`, `SsrfGuard` |
| `src/db/`, `src/schema/`, `src/records/`, `src/query/` | SQLite connection layer (`DatabaseService`), collection DDL (`SchemaService`), record CRUD (`RecordService`), and filter parser (`QueryParser`) |
| `src/auth/`, `src/rules/` | Authentication (`AuthService`, `OAuthService`) and rule evaluation (`RuleEngine`) |
| `src/functions/`, `src/flows/`, `src/queues/` | Sandboxed functions (`FunctionService`, `CronScheduler`), automation DAGs (`FlowService`), and durable queues (`QueueService`) |
| `src/files/`, `src/realtime/`, `src/webhooks/`, `src/snapshots/` | Local file storage, SSE subscriptions, outbound webhooks, and point-in-time snapshots |
| `src/audit/`, `src/analytics/`, `src/logger/` | Audit logs (`AuditLogService`), system/traffic analytics (`AnalyticsService`), and structured observability logging & retention (`LogService`, `LogRetentionService`, `LogContext`, `ScopedLogger`) |
| `src/plugins/`, `src/templates/`, `src/mock/`, `src/typegen/`, `src/docs/` | Plugin catalog & SDK, starter templates, Faker mock generator, TypeScript generator, and OpenAPI 3.0 generator |
| `src/admin/ui/` | Modular HTML/CSS/JS Admin UI (`/_/`), bundled by `AdminUIBundler` into `dist/admin/ui/index.html` |
| `packages/client/` | Official isomorphic TypeScript/JavaScript SDK (`nodestack-client`) |
| `examples/ecommerce-react/` | Reference React e-commerce storefront & Store Manager showcase powered by NodeStack and the `ecommerce` template |
| `tests/` | Vitest end-to-end and unit test suites |

---

## CLI Quickstart (`npx nodestack`)

The CLI entrypoint (`src/cli/cli.ts`, exposed as the `nodestack` binary in `package.json`) starts the server or runs database management tasks, resolving `dataDir` in order: `--dir <path>`, `NODESTACK_DATA_DIR`, local `.nodestack/config.json`, or global default `~/.nodestack/data`.

### Starting the Server

```bash
# Start server on 0.0.0.0:8090 (uses local .nodestack/config.json if present, or global ~/.nodestack/data)
npx nodestack start

# Start on a custom host/port with a pre-seeded starter template (ecommerce, blog, crm)
npx nodestack start --http 127.0.0.1:8090 --dir ./my_data --template ecommerce

# Enable development mode and chaos/latency simulation
npx nodestack start --dev --mock-delay 500 --mock-fail-rate 0.1 --mock-error 503
```

Once running:
- **REST API**: `http://localhost:8090/api`
- **Admin UI Dashboard**: `http://localhost:8090/_/`
- **Interactive Swagger Docs**: `http://localhost:8090/api/docs/ui`

### CLI Commands Reference

| Command | Aliases | Description |
| :--- | :--- | :--- |
| `nodestack init` | `config init` | Initializes `.nodestack/config.json` (default `dataDir: "./.nodestack/data"`) and `.nodestack/.gitignore` (`data/`) |
| `nodestack config [action]` | `config show/ls` | Manages `.nodestack/config.json` project configuration (`show`, `init`, `get`, `set`, `unset`, `path`) |
| `nodestack start` | `serve` (default) | Starts the HTTP server and Admin UI (`-d, --dir`, `-h, --http`, `--dev`, `-t, --template`, `--overwrite`, `--mock-delay`, `--mock-fail-rate`, `--mock-error`, `--mock-jitter`) |
| `nodestack superuser create [email] [password]` | `admin create` | Creates a superuser/admin account (prompts interactively if arguments are omitted) |
| `nodestack superuser reset-password [email] [newPassword]` | `admin passwd` | Resets an existing superuser's password |
| `nodestack typegen` | `types` | Generates TypeScript interface definitions from the SQLite collection schemas (`-o, --out <path>`) |
| `nodestack openapi` | `docs`, `swagger` | Generates an OpenAPI 3.0 JSON specification from the SQLite collection schemas (`-o, --out <path>`, `--compact`) |
| `nodestack mock <collection> [count]` | `seed` | Seeds realistic mock records (`default: 25`) using `MockDataService` (`--no-files`, `--no-relations`) |
| `nodestack import-json <collection> <source>` | `import` | Infers a collection schema from a JSON file or inline JSON string and imports its records |
| `nodestack template [name]` | `recipe` | Lists (`-l, --list`) or applies (`ecommerce`, `blog`, `crm`) starter templates (`--overwrite`) |
| `nodestack collection [action] [name] [target]` | `collections` | Lists collections and record counts, renames (`rename <old> <new>`), or deletes a collection (`delete` / `rm` / `drop`), supporting `-f, --force` and `-c, --cascade` for SQL view dependencies |
| `nodestack snapshots [action] [target]` | — | Lists, creates (`create` / `take`), restores (`restore` / `reset`), deletes (`delete`), or clears (`clear`) point-in-time snapshots |
| `nodestack api-keys [action]` | `apikey` | Lists, creates, rotates, revokes, restores, deletes, or simulates/tests scoped M2M API keys (`list`, `create`, `rotate`, `revoke`, `restore`, `delete`, `test`) |
| `nodestack db [action] [provider] [uri]` | — | Manages database engine status, tests connectivity, saves configuration, and performs live migration across SQLite, PostgreSQL, and MSSQL (`status`, `test`, `configure`, `switch`) |

---

## Configuration & Environment Variables

On startup, `NodeStack` calls `EnvLoader.load()` (`src/core/config/EnvLoader.ts`), which loads `.env` from the current working directory and `<dataDir>/.env` without overwriting existing `process.env` variables.

| Environment Variable | Constructor Option | Default | Description |
| :--- | :--- | :--- | :--- |
| `NODESTACK_DATA_DIR` | `dataDir` | `~/.nodestack/data` (or `./.nodestack/data` via `init`) | Root directory for `data.db`, `storage/`, `.snapshots/`, `.jwt_secret`, `.master_key`, and multi-tenant `apps/` |
| `NODESTACK_HOST` or `HOST` | `host` | `0.0.0.0` | HTTP bind host |
| `NODESTACK_PORT` or `PORT` | `port` | `8090` | HTTP bind port |
| `JWT_SECRET` | `jwtSecret` | `<dataDir>/.jwt_secret` | Secret for signing HS256 JWTs (auto-generated and persisted with `0600` permissions if unset) |
| `NODESTACK_MASTER_KEY` | — | `<dataDir>/.master_key` | Secret used by `CryptoService` to derive AES-256-GCM encryption keys for `_secrets` and `_plugins` |

Runtime settings stored in the `_settings` table (managed via `ConfigService` in `src/core/config/ConfigService.ts` or `/api/settings`) support dot-notation keys (`app.name`, `app.url`, `rateLimit.enabled`, `rateLimit.maxRequests`, `rateLimit.windowMs`, `cors.allowedOrigins`, `auth.tokenExpiry`) and merge `NODESTACK_*` environment variable overrides.

---

## Programmatic Usage (Embedding NodeStack)

Import `NodeStack` from `nodestack` (or `src/index.ts`) to embed the backend directly inside a TypeScript/Node.js application:

```typescript
import { NodeStack } from 'nodestack';

async function main() {
  const app = new NodeStack({
    dataDir: './.nodestack/data',
    port: 8090,
    dev: true,
  });

  // 1. Define a collection schema if it doesn't exist
  if (!(await app.schema.getCollection('posts'))) {
    await app.schema.createCollection({
      name: 'posts',
      type: 'base',
      schema: [
        { id: 'f_title', name: 'title', type: 'text', required: true },
        { id: 'f_views', name: 'views', type: 'number', defaultValue: 0 },
        { id: 'f_published', name: 'published', type: 'bool', defaultValue: false },
      ],
      listRule: '',   // Public read access
      viewRule: '',   // Public view access
      createRule: '@request.auth.id != ""', // Authenticated users only
    });
  }

  // 2. Register TypeScript record lifecycle hooks
  app.onRecordBeforeCreate('posts', async ({ record }) => {
    record.views = record.views ?? 0;
  });

  // 3. Register custom HTTP routes
  app.router.get('/api/custom-ping', async () => {
    return { message: 'pong', timestamp: Date.now() };
  });

  // 4. Start listening
  await app.start();
}

main();
```

---

## Building, Running & Testing from Source

Defined in `package.json`:

| Script | Command | Purpose |
| :--- | :--- | :--- |
| `npm run dev` | `tsx src/cli/cli.ts start` | Runs the backend server directly from TypeScript source |
| `npm run build` | `npm run build:server && npm run build:client && npm run build:plugins && npm run docs:build` | Builds server + Admin UI (`dist/`), `nodestack-client`, official plugins, and Docusaurus docs |
| `npm run build:server` | `tsc` + `AdminUIBundler.bundle('dist/admin/ui')` | Compiles backend TypeScript and bundles the single-file Admin UI into `dist/admin/ui/index.html` |
| `npm run build:client` | `npm --workspace=packages/client run build` | Builds `nodestack-client` ESM/CJS bundles and TypeScript declarations |
| `npm run build:plugins` | `node scripts/build-plugins.js` | Builds all official `@nodestackapp/plugin-*` packages |
| `npm test` | `vitest run` | Runs the full Vitest test suite (`tests/*.test.ts`) |
| `npm run demo:backend` | `node bin/nodestack.js start --template ecommerce` | Starts the backend pre-seeded with the `ecommerce` template |
| `npm run demo:frontend` | `npm --prefix examples/ecommerce-react run dev` | Starts the Vite React e-commerce storefront dev server |
| `npm run build:sea` | `node scripts/build-sea.js` | Bundles the server, Admin UI, and assets into a standalone Node.js Single Executable Application (`src/cli/sea-entry.ts`) |
