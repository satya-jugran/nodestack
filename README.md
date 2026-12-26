# NodeStack

> **The Self-Hosted Cloud Platform for TypeScript**  
> Database, IAM, storage, serverless compute, workflows, and queues — starting from one Node.js process.

[![TypeScript](https://img.shields.io/badge/TypeScript-7.x-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.0-green.svg)](https://nodejs.org/)
[![Version](https://img.shields.io/badge/version-3.1.0-blue.svg)](https://github.com/satya-jugran/nodestack/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Documentation](https://img.shields.io/badge/docs-online-blue.svg)](https://satya-jugran.github.io/nodestack/)

<p align="center">
  <a href="https://codespaces.new/satya-jugran/nodestack?quickstart=1">
    <img src="https://github.com/codespaces/badge.svg" alt="Open in GitHub Codespaces" height="28" />
  </a>
  &nbsp;
  <a href="https://railway.com/new/template?template=https%3A%2F%2Fgithub.com%2Fsatya-jugran%2Fnodestack">
    <img src="https://railway.com/button.svg" alt="Deploy on Railway" height="28" />
  </a>
</p>

https://github.com/user-attachments/assets/70eb11fa-9b68-4eb6-930d-ac367ebc4565

<p align="center">
  <a href="https://satya-jugran.github.io/nodestack/"><strong>Documentation</strong></a> ·
  <a href="https://satya-jugran.github.io/nodestack/getting-started/quick-start"><strong>Quick Start</strong></a> ·
  <a href="https://satya-jugran.github.io/nodestack/client-sdk/overview"><strong>Client SDK</strong></a> ·
  <a href="https://satya-jugran.github.io/nodestack/api-reference/rest-api"><strong>REST API</strong></a> ·
  <a href="./CHANGELOG.md"><strong>Changelog</strong></a>
</p>

---

## Why NodeStack?

Building modern applications typically requires stitching together separate databases, auth providers, object storage, message brokers, cron daemons, and custom API servers.

NodeStack unifies the entire cloud backend into a **single TypeScript runtime** that starts with zero configuration and scales modularly as your system grows:

<p align="center">
  <img width="850" alt="NodeStack Cloud Architecture & Solution Map" src="./assets/nodestack-infographic.png" />
</p>

### Core Capabilities

* **Cloud Runtime**
  * **Modular Async Core**: Decoupled domain modules with hierarchical DI containers, pluggable adapters, and pure async persistence.
  * **Split Runtime Roles**: Start as a single `all-in-one` process, or deploy dedicated `control-plane`, `api-gateway`, `worker`, and `scheduler` nodes from the same binary.
  * **Plane-Separated HTTP Gateway**: Versioned Control Plane (`/api/v1/control/*`) and Data Plane (`/api/v1/tenants/:tenantId/*`) APIs with `Idempotency-Key` support and standardized `CloudErrorResponse` envelopes.
  * **Isolated Multi-App Tenancy**: Host multiple isolated tenant applications in one server with separate databases, schemas, object storage, IAM directories, and realtime buses.
  * **Zero-Config Workspace Layout**: Run `npx @nodestackapp/server` anywhere with `~/.nodestack/data`, or isolate project state and CLI defaults under `./.nodestack/` via `nodestack init`.

* **Database**
  * **Multi-Database Engine**: Zero-compilation embedded SQLite (`node:sqlite` WAL) out of the box, plus first-class async drivers for PostgreSQL and Microsoft SQL Server with live migrations and fail-closed resilience.
  * **Instant REST CRUD & SQL Views**: Automatic REST APIs for collections alongside AST-validated read-only SQL Views with schema inference, auth leak protection, dry-run previews, and cascade dependency resolution.
  * **Full-Text Search**: Embedded SQLite FTS5 BM25 ranking and snippet highlighting, plus native PostgreSQL and MSSQL full-text search support.
  * **Pluggable Object Storage**: Interchangeable `LocalFs`, `Memory`, and zero-SDK SigV4 `S3` (AWS S3, Cloudflare R2, MinIO) drivers with multipart upload and MIME validation.
  * **Incremental-Forever Backups & Smart Restore**: Streaming Zstd base & transaction-safe incremental delta backups across SQLite, PostgreSQL, and MSSQL with S3 offload, off-DB synthetic compaction, GFS retention, GDPR compliance erasure, topology visualization, and Cold Host DR restore.

* **IAM**
  * **Control-Plane Super-Admins (`_admins` in `system.db`)**: Host-wide operators stored exclusively in `system.db` (isolated from tenant DBs) with full lifecycle management across `/api/v1/control/admins/*`, CLI (`superuser list|create|disable|enable|revoke-sessions|delete`), SDK (`client.admins`), and the Admin UI Account menu, guarded by atomic last-active-admin and self-lockout invariants.
  * **Unified IAM Users (`_users`)**: Built-in principal directory (`usr_<ULID>` IDs) unifying local email/password, OAuth2 PKCE social login, and linked `_identities` with safe relational expansions.
  * **External OIDC & JWKS**: Per-tenant `local`, `external_oidc`, or `hybrid` auth supporting RS/ES/PS/EdDSA, Post-Quantum `ML-DSA-*`, DPoP (RFC 9449), and RFC 7662 token introspection.
  * **Central PoLP Policy Engine**: Canonical singular scopes, Local Roles, visual row-level access rules, and a live policy evaluation API.
  * **Scoped M2M API Keys**: HMAC-SHA256 tokens with IP allowlists, automatic role-downgrade stripping, quotas, and an interactive permissions simulator.
  * **AES-GCM Secret Vault**: Pluggable encrypted secret storage for credentials and database connection configs.

* **Compute**
  * **Serverless Functions**: Sandboxed QuickJS-Wasm JavaScript/TypeScript lambdas with sub-millisecond cold starts, Anti-SSRF firewalls, HTTP routes, and database lifecycle hooks.
  * **State Machine Flows**: Visual 9-state workflow orchestration (`Task`, `Choice`, `Map`, `Parallel`, `Loop`, `Pass`, `Wait`, `Succeed`, `Fail`) with declarative DSL, event triggers, and retries.
  * **Durable Background Queues**: Transactional message queuing with pluggable async drivers, atomic claiming, leases, strict partition FIFO ordering, exponential backoff, and dead-letter queues.
  * **Native Cron Scheduler**: 5-field cron syntax, macros, catchup policies, and direct triggers for Functions, Flows, and Backups.
  * **Realtime SSE & Outbound Webhooks**: Pluggable pub/sub realtime change streams with per-client row-level filtering, plus HMAC-SHA256 signed webhook delivery with retries.

* **Observability**
  * **Observability Logs Explorer**: Multi-category structured logging with trace context propagation, hot/archive retention policies, duration filters, batch ingestion, and live SSE tailing.
  * **Immutable Audit Trail**: Field-level `{ old, new }` diff tracking, actor and provider attribution, sensitive field masking, and visual record timelines.

* **Developer Tools**
  * **Embedded Web Admin Console**: Reactive single-bundle dashboard at `/_/` with Light/Dark/System themes, visual View/Flow/Rule designers, IAM console, and interactive Scalar/Swagger OpenAPI docs at `/_/docs`.
  * **Modular Client SDK & Contracts**: Zero-dependency `nodestack-client` with cloud-plane namespaces, shared `@nodestackapp/contracts`, and live TypeScript type generation (`nodestack typegen` / `GET /_/types.d.ts`).
  * **Hardened Plugins & Modules**: Sealed DI containers, custom `IServiceModule` / route / migration / OpenAPI contributors, and official plugins for Stripe, S3, Resend, Algolia, and Chat Notifications.

---

## Quick Start

### 0. 1-Click "Try in Browser" (Zero Local Setup)

Launch NodeStack immediately without touching your terminal:

* **[Open in GitHub Codespaces](https://codespaces.new/satya-jugran/nodestack?quickstart=1)**: Boots a dedicated Node.js 24 cloud VM with VS Code in your browser, compiles the server, and opens the Admin UI (`http://localhost:8090/_/`) in an embedded preview.
* **[Deploy on Railway](https://railway.com/new/template?template=https%3A%2F%2Fgithub.com%2Fsatya-jugran%2Fnodestack)**: 1-click cloud deploy with persistent volume storage for `.nodestack/data`.

---

### 1. Launch with NPX (Instant Backend)

```bash
npx @nodestackapp/server
```

Visit **`http://localhost:8090/_/`** to complete first-time admin setup and start building. By default, data is stored globally at `~/.nodestack/data`; run `npx @nodestackapp/server init` in a project directory to isolate data and config under `./.nodestack/`.

### 2. Manage Super-Admins via CLI or Admin UI

```bash
# Create a super-admin (initial or additional)
npx @nodestackapp/server superuser create admin@example.com MySecretPassword123! --name "Platform Admin"

# List, disable/enable, revoke sessions, reset password, or delete
npx @nodestackapp/server superuser list
npx @nodestackapp/server superuser disable ops@example.com
npx @nodestackapp/server superuser revoke-sessions ops@example.com
npx @nodestackapp/server superuser delete ops@example.com
```

You can also manage super-admins and update your own account from the top-right **Account menu → Manage Super-Admins** (`/_/admins`) in the Admin UI.

---

## Programmatic TypeScript SDK

NodeStack is also an importable framework that integrates directly into your TypeScript application:

```typescript
import { NodeStack } from '@nodestackapp/server';

const app = await NodeStack.create({
  dataDir: './.nodestack/data',
  port: 8090,
});

// Intercept record creation
app.onRecordBeforeCreate('posts', async (event) => {
  const { record } = event;
  if (!record.title) {
    throw new Error('Title cannot be blank');
  }
  record.slug = record.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
});

// Custom REST API endpoint
app.router.get('/api/custom/status', async () => {
  return { status: 'healthy', uptime: process.uptime() };
});

await app.start();
```

---

## First-Party Client SDK (`nodestack-client`)

Connect frontend and backend applications to NodeStack with zero external dependencies:

```bash
npm install nodestack-client
```

```typescript
import NodeStackClient from 'nodestack-client';

const client = new NodeStackClient('http://localhost:8090');

// 1. Authenticate
await client.auth.login('user@example.com', 'secret');

// 2. Query with Full-Text Search & BM25 Scoring
const results = await client.collection('posts').getList(1, 10, {
  search: 'distributed systems',
  snippetTag: 'mark',
});

// 3. Multi-Application Tenant Scoping
const shopClient = client.app('shop');
const products = await shopClient.collection('products').getList(1, 10);

// 4. Realtime Server-Sent Events (SSE)
client.collection('posts').subscribe('*', (event) => {
  console.log('Post changed:', event.action, event.record);
});
```

---

## Example Application

### Official React E-Commerce Storefront (`examples/ecommerce-react`)

A full-featured retail storefront showcasing NodeStack's multi-tenancy, authentication, instant CRUD, SQL views, functions, flows, and realtime capabilities:

* **Authentication & Profiles**: Registration, JWT sessions with `LocalAuthStore`, and 1-click demo login (`alex.vance@nodestack.dev`).
* **Product Catalog & Media**: 20 products across 5 categories served via NodeStack object storage.
* **Faceted Search & Filters**: Live search, category pills, price range, in-stock filters, and computed star ratings.
* **Cart, Wishlist & Checkout**: Real-time wishlist sync, slide-out cart drawer, order checkout, status stepper, and verified buyer reviews.
* **Multi-Tenant Scoping**: Configure `VITE_NODESTACK_APP` in `.env.local` to target isolated tenant databases.

```bash
# 1. Start the NodeStack backend with the e-commerce template (Port 8090)
npx @nodestackapp/server --template ecommerce

# Or locally from this repo:
npm run demo:backend

# 2. Start the React storefront (Port 5173 - requires cloning repo)
npm run demo:frontend
```

---

## Documentation

Full documentation, guides, and API references are available on the [Official Documentation Portal](https://satya-jugran.github.io/nodestack/):

| Guide | Description |
| :--- | :--- |
| [**Overview & Architecture**](https://satya-jugran.github.io/nodestack/getting-started/overview) | Modular cloud architecture, runtime roles, and core design principles. |
| [**Quick Start**](https://satya-jugran.github.io/nodestack/getting-started/quick-start) | Step-by-step setup in under 60 seconds. |
| [**Collections & Schema**](https://satya-jugran.github.io/nodestack/core-concepts/collections) | Field types, validation, SQL views, and automated schema inference. |
| [**SQLite FTS5 Search**](https://satya-jugran.github.io/nodestack/core-concepts/fts5-search) | Embedded BM25 relevance scoring and snippet highlighting. |
| [**Visual Access Rules**](https://satya-jugran.github.io/nodestack/core-concepts/access-rules) | Row-level security model and the visual clause builder. |
| [**Multi-Application Platform**](https://satya-jugran.github.io/nodestack/core-concepts/multi-application) | Multi-tenancy, isolated databases, asset storage, and tenant routing. |
| [**IAM & Security**](https://satya-jugran.github.io/nodestack/auth-and-security/authentication) | Unified IAM users, OAuth2, External OIDC, PoLP policies, and session revocation. |
| [**Immutable Audit Logs**](https://satya-jugran.github.io/nodestack/auth-and-security/audit-logging) | Field-level diff computation, actor attribution, and timeline drawer. |
| [**Realtime SSE**](https://satya-jugran.github.io/nodestack/realtime/realtime-sse) | Server-Sent Events engine, pluggable pub/sub, and topic subscriptions. |
| [**Outbound Webhooks**](https://satya-jugran.github.io/nodestack/webhooks/outbound-webhooks) | Automated HTTP callbacks and HMAC-SHA256 signature verification. |
| [**Server SDK & Hooks**](https://satya-jugran.github.io/nodestack/typescript-sdk/lifecycle-hooks) | Lifecycle hooks, custom modules, plugins, and Fastify route extensions. |
| [**Client SDK**](https://satya-jugran.github.io/nodestack/client-sdk/overview) | Complete `nodestack-client` usage guide and TypeScript typegen. |
| [**REST API Reference**](https://satya-jugran.github.io/nodestack/api-reference/rest-api) | Plane-separated `/api/v1` endpoints and interactive Scalar/Swagger OpenAPI docs. |
| [**Docker & Deployment**](https://satya-jugran.github.io/nodestack/deployment/docker) | Dockerfile, Docker Compose, systemd unit, and reverse proxies. |

---

## License

MIT © [NodeStack Contributors](https://github.com/satya-jugran/nodestack)
