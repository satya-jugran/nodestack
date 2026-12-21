---
sidebar_position: 1
id: overview
title: Overview & Architecture
description: Introduction to NodeStack — The Self-Hosted Cloud Platform for TypeScript
---

Overview & Architecture

> **The Self-Hosted Cloud Platform for TypeScript**  
> Database, IAM, storage, serverless compute, workflows, and queues — starting from one Node.js process.

NodeStack provides an instant, production-grade backend engine with embedded SQLite, automatic REST CRUD APIs, JWT authentication, real-time Server-Sent Events (SSE), multipart file storage, SQLite FTS5 full-text search, outbound webhooks, immutable audit logs, and an embedded Web Admin dashboard.

---

Why NodeStack?

:::tip Architectural Comparison
Looking for an objective comparison of **NodeStack vs. PocketBase vs. Supabase**? Check out our comprehensive [**NodeStack vs. Alternatives**](./comparison.md) guide.
:::

Building modern web and mobile apps often requires juggling separate database engines, Redis caches, authentication servers, cloud storage buckets, and boilerplate CRUD route handlers.

NodeStack packages this entire backend architecture into a **single Node.js process**:

- **7-Layer Modular Architecture & Runtime Roles (v3.0.0)**: Strict layered core (`contracts`, `kernel`, `modules`, `control-plane`, `gateway`, `bootstrap`, `cli`) with DAG-booted hierarchical DI containers, pure async persistence (`await NodeStack.create()`), shared `@nodestackapp/contracts`, and deployable roles (`all-in-one`, `control-plane`, `api-gateway`, `worker`, `scheduler`).
- **Plane-Separated v3 HTTP Gateway (`/api/v1/*`) (v3.0.0)**: Dedicated Control Plane (`/api/v1/control/*`) and Data Plane (`/api/v1/tenants/:tenantId/*`) route registrars, `Idempotency-Key` protection, standardized `CloudErrorResponse` envelopes, and transitional `/api/*` compatibility.
- **Pluggable Storage, Messaging & Secret Adapters (v3.0.0)**: Interchangeable `LocalFsStorageDriver`, `MemoryStorageDriver`, and SigV4 `S3StorageDriver` object storage backends, pluggable `PubSubRealtimeBroker` and queue factories, and AES-GCM `ISecretVault` encryption.
- **Unified IAM Users (`_users`), Central PoLP Policy Engine & External OIDC (v3.0.0)**: Built-in IAM principal directory (`_users` + `_identities`, `usr_<ULID>` IDs), central Principle-of-Least-Privilege policy evaluator, canonical singular scopes, Local email/password, OAuth2 PKCE, and per-application External OIDC / JWKS authentication (RS/ES/PS/EdDSA + Post-Quantum `ML-DSA-*`), optional DPoP (RFC 9449) & RFC 7662 token introspection, native `relation -> _users` + safe `?expand=`, guarded SQL View joins, and a unified Admin UI **IAM** console.
- **Zero-Config Global Default & Unified `.nodestack/` (v2.10.0)**: Run `npx @nodestackapp/server` out of the box using `~/.nodestack/data`, or isolate any project under `./.nodestack/` (`config.json`, `.gitignore`, and `data/`) with `nodestack init`.
- **Observability Logging Platform (v2.9.0)**: Structured multi-category logging (`http`, `auth`, `functions`, `flows`, `queue`, `cron`, `webhooks`, `database`, `plugins`, `system`, `sdk`) with cross-request trace context propagation, hot/archive retention policies, duration comparison filters, batch ingestion, live SSE tailing, `client.logs` SDK support, and a dedicated Admin UI **Logs Explorer**.
- **Project Configuration & Modular CLI (v2.9.0)**: Declarative `.nodestack/config.json` project setup via `nodestack init` and `nodestack config` (`show`, `get`, `set`, `unset`, `path`) backed by a modularized CLI command architecture.
- **SQL View Collections & View Designer (v2.8.0)**: Declarative read-only SQL views (`type: 'view'`) across SQLite, PostgreSQL, and MSSQL with AST query validation, auth privacy enforcement, automatic schema inference & wildcard drift sync, rollback-isolated dry-run previews, and dependency-safe `force`/`cascade` operations.
- **Unified Asynchronous Database Drivers (v2.8.0)**: Standardized async `IDatabaseDriver` contract across SQLite, PostgreSQL, and MSSQL with serialized schema mutations and atomic system migrations.
- **Built-in Job Scheduler & Cron Engine (v2.7.0)**: App-scoped recurring task execution with 5-field cron syntax, standard macros, priority timer wheel, missed-run catchup policies (`skip`, `catch_up_once`, `catch_up_all`), and native multi-target dispatching to Functions, Flows, and Snapshots.
- **Fail-Closed Multi-Database Resilience (v2.7.0)**: Strict fail-closed partition protection preventing split-brain corruption during network unreachability, dynamic external driver resolution (`DriverPackageLoader`), and safe migration target validation.
- **Unified RBAC Engine & Permissions Tester (v2.6.0)**: Granular role-based and scope-based authorization across collections, records, flows, and serverless functions with automatic wildcard stripping on role downgrades, atomic quota enforcement, and built-in interactive permission testing tools in the Admin UI, CLI, and client SDK.
- **Hardened Plugin Sandboxing (PoLP) (v2.6.0)**: Principle of Least Privilege plugin DI containers, safe service token allowlists, tenant configuration isolation, and fault-tolerant EventBus error boundaries.
- **Multi-Database Support**: Native engine support for **PostgreSQL**, **Microsoft SQL Server**, and embedded **SQLite**, with zero-downtime live migrations, dynamic driver switching, per-schema storage tracking, and dual sync/async queue execution.
- **Embedded SQLite with Zero Native Compilation**: Powered directly by Node.js (`node:sqlite`). No Python, C++ compilers, or external database daemon installations required.
- **Multi-Application Platform**: Host multiple completely isolated application tenants within a single process—with separate database schemas, file storage directories, IAM user directories, and realtime SSE buses.
- **Instant REST CRUD & Server-Sent Events (SSE)**: Immediately exposes JSON endpoints and realtime change event streams for every collection.
- **Embedded Web Admin Dashboard**: A responsive dashboard served directly from `http://localhost:8090/_/` without needing an external web server.
- **Application Snapshots & Checkpoints**: Atomic transactional state checkpoints, non-destructive rollbacks, and live schema drift detection.
- **Themed Admin Portal**: Instant runtime switching between System, Light, and Dark modes with zero-flicker loading.
- **Native Full-Text Search (FTS)**: Multi-engine BM25 relevance ranking and snippet highlights supporting SQLite FTS5, PostgreSQL `to_tsvector`, and MSSQL `CONTAINSTABLE`.
- **Embedded Serverless Functions**: Run isolated JavaScript/TypeScript lambdas in WebAssembly with sub-millisecond cold starts, Anti-SSRF network firewalls, direct HTTP routes, database lifecycle hooks, and a dedicated CodeMirror IDE workbench.
- **Serverless Function Flows**: In-engine visual state machine workflow orchestration with drag-and-drop designer, declarative Code DSL, 9 state types, database lifecycle triggers, flow concurrency throttling, and referential integrity protection.
- **NodeStack Queues Subsystem**: Transactional message queuing with atomic claiming, configurable retries, Dead-Letter Queues (DLQ), strict partition FIFO ordering, serverless function binding, and dual Sync/Async queue engines.
- **Outbound Webhooks Subsystem**: Trigger-based HTTP dispatch with HMAC-SHA256 signature verification and automated retries.
- **Immutable Audit Logging**: Field-level `{ old, new }` diff computation, actor attribution, sensitive field masking, and visual record timeline.
- **Built-in Authentication & File Storage**: JWT tokens, bcrypt password hashing, unified IAM users (`_users`), and multipart file uploads with MIME validation.
- **End-to-End TypeScript Type Safety**: One-command type generation (`nodestack typegen`) and live HTTP type exports (`GET /_/types.d.ts`).
- **Interactive OpenAPI 3.0 Documentation**: Live Scalar and Swagger UI API documentation and dynamic spec generation at `/_/docs`.
- **First-Party Client SDK (`nodestack-client`)**: Lightweight (`< 10KB`), zero-dependency TypeScript/JavaScript client for web, mobile, React, Next.js, Bun, and Node.js.
- **Clean Inversion of Control (IoC)**: Built with Clean Architecture, Inversion of Control container, and SOLID principles.

---

## 🏛️ Architecture Overview

<p align="center">
  <img width="850" alt="NodeStack Single-Process Architecture & Solution Map" src="/img/nodestack-infographic.png" />
</p>

NodeStack v3 is structured into **7 strict architectural layers** (`contracts`, `kernel`, `modules`, `control-plane`, `gateway`, `bootstrap`, and `cli`) enforced by automated architecture fitness tests:

```mermaid
graph TD
    Client["Client Apps (Web / React / Mobile / Node)"]
    Admin["Web Admin Dashboard (/_/)"]

    subgraph NodeStack v3 Runtime
        Gateway["HttpGateway (/api/v1/control/* & /api/v1/tenants/:tenantId/*)"]
        Middleware["ExecutionContext · TenantScope · Auth · Idempotency · RateLimit"]
        ControlPlane["Control Plane (Tenants · Plugins · Quotas · Templates)"]

        subgraph DomainModules["Domain Modules (Per-Tenant Hierarchical DI)"]
            Datastore["Datastore (Collections · SQL Views · Records · FTS · Snapshots)"]
            IAM["IAM (Users · Identities · PoLP Policy Engine · OIDC · API Keys)"]
            Storage["Storage (ObjectStorageService: LocalFs / Memory / S3 SigV4)"]
            Compute["Compute & Workflows (QuickJS-Wasm Functions · State Machine Flows)"]
            Messaging["Messaging & Scheduler (Queues · PubSub Realtime SSE · Webhooks · Cron)"]
            Observability["Observability (Structured Logs · Audit Diffs · Analytics)"]
        end

        Kernel["Kernel (DI Container · DAG Modules · AES-GCM Vault · EventRouter)"]
        DbDriver["Async Database Drivers (SQLite / PostgreSQL / MSSQL)"]
    end

    Client -->|HTTP / SSE| Gateway
    Admin -->|Static UI / API| Gateway
    Gateway --> Middleware
    Middleware --> ControlPlane
    Middleware --> DomainModules
    ControlPlane --> Kernel
    DomainModules --> Kernel
    Datastore --> DbDriver
    IAM --> DbDriver
    Messaging --> DbDriver
    Observability --> DbDriver
```

### Storage on Disk

NodeStack stores all state inside a single `dataDir` (`~/.nodestack/data` globally by default, or `./.nodestack/data` per project via `nodestack init`):

```
.nodestack/
├── config.json          # Project config (optional, safe to commit)
├── .gitignore           # Auto-created ignoring data/
└── data/
    ├── data.db          # Primary SQLite database file (WAL mode enabled)
    ├── data.db-shm      # SQLite shared-memory file
    ├── data.db-wal      # SQLite write-ahead log file
    └── storage/         # Uploaded multipart binary files
```

Moving, snapshotting, or backing up your backend is as simple as copying this folder.
