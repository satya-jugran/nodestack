---
sidebar_position: 1
id: overview
title: Overview & Architecture
description: Introduction to NodeStack - The TypeScript-Native Embedded Backend Stack
---

Overview & Architecture

> **The TypeScript-Native Embedded Backend Stack**  
> A self-hosted, single-process Backend Stack built natively for Node.js and TypeScript.

NodeStack provides an instant, production-grade backend engine with embedded SQLite, automatic REST CRUD APIs, JWT authentication, real-time Server-Sent Events (SSE), multipart file storage, SQLite FTS5 full-text search, outbound webhooks, immutable audit logs, and an embedded Web Admin dashboard.

---

Why NodeStack?

:::tip Architectural Comparison
Looking for an objective comparison of **NodeStack vs. PocketBase vs. Supabase**? Check out our comprehensive [**NodeStack vs. Alternatives**](./comparison.md) guide.
:::

Building modern web and mobile apps often requires juggling separate database engines, Redis caches, authentication servers, cloud storage buckets, and boilerplate CRUD route handlers.

NodeStack packages this entire backend architecture into a **single Node.js process**:

- **External OIDC / JWKS Auth & `_identities` (v2.11.0)**: Configure per-application `local`, `external_oidc`, or `hybrid` authentication with stateless RFC 9068 JWT verification (RS/ES/PS/EdDSA + Post-Quantum `ML-DSA-*`), optional DPoP (RFC 9449) and RFC 7662 token introspection, auto-provisioned `_identities` mapping (`@request.auth.identityId`) for native `relation`/`?expand=` support, exact membership rule operators (`?=` / `?!`), and a unified Admin UI **Authentication** console.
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
- **Multi-Application Platform**: Host multiple completely isolated application tenants within a single process—with separate database schemas, file storage directories, auth collections, and realtime SSE buses.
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
- **Built-in Authentication & File Storage**: JWT tokens, bcrypt password hashing, auth collections (`users`), and multipart file uploads with MIME validation.
- **End-to-End TypeScript Type Safety**: One-command type generation (`nodestack typegen`) and live HTTP type exports (`GET /_/types.d.ts`).
- **Interactive OpenAPI 3.0 Documentation**: Live Scalar and Swagger UI API documentation and dynamic spec generation at `/_/docs`.
- **First-Party Client SDK (`nodestack-client`)**: Lightweight (`< 10KB`), zero-dependency TypeScript/JavaScript client for web, mobile, React, Next.js, Bun, and Node.js.
- **Clean Inversion of Control (IoC)**: Built with Clean Architecture, Inversion of Control container, and SOLID principles.

---

## 🏛️ Architecture Overview

<p align="center">
  <img width="850" alt="NodeStack Single-Process Architecture & Solution Map" src="/img/nodestack-infographic.png" />
</p>

NodeStack is structured into clear architectural layers:

```mermaid
graph TD
    Client["Client Apps (Web / React / Mobile / Node)"]
    Admin["Web Admin Dashboard (/_/)"]
    
    subgraph NodeStack Single Process
        Fastify["Fastify HTTP / SSE Server (:8090)"]
        Router["Dynamic Route Dispatcher"]
        AuthMiddleware["JWT Auth & Session Revocation"]
        RuleEngine["Visual Access Rule Evaluator"]
        
        subgraph Core Services
            RecordService["Record Service (CRUD)"]
            FTSService["SQLite FTS5 Search Engine"]
            WebhookService["Outbound Webhooks Engine"]
            AuditService["Audit Log Service"]
            StorageService["File Storage Engine"]
            FunctionService["Serverless Functions Engine (QuickJS-Wasm)"]
            RealtimeHub["SSE Realtime Hub"]
            QueueEngine["Dual Queue Engine (Sync / Async)"]
        end

        DbDriver["Multi-Database Driver (SQLite / PostgreSQL / MSSQL)"]
    end

    Client -->|HTTP / SSE| Fastify
    Admin -->|Static UI / API| Fastify
    Fastify --> Router
    Router --> AuthMiddleware
    AuthMiddleware --> RuleEngine
    RuleEngine --> RecordService
    RecordService --> FTSService
    RecordService --> WebhookService
    RecordService --> AuditService
    RecordService --> StorageService
    Router --> FunctionService
    RecordService --> FunctionService
    RecordService --> RealtimeHub
    RecordService --> DbDriver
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
