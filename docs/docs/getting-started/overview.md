---
sidebar_position: 1
id: overview
title: Overview & Architecture
description: Introduction to NodeStack — The Self-Hosted Cloud Platform for TypeScript
---

# Overview & Architecture

> **The Self-Hosted Cloud Platform for TypeScript**  
> Database, IAM, storage, serverless compute, workflows, and queues — starting from one Node.js process.

NodeStack unifies a complete cloud backend into a single TypeScript runtime with embedded SQLite (plus PostgreSQL and SQL Server), plane-separated `/api/v1` APIs, unified IAM and External OIDC, real-time SSE, pluggable object storage, serverless functions, visual state machine workflows, background queues, cron scheduling, structured observability logs, and an embedded Web Admin console.

---

## Platform Capabilities

* **Cloud Runtime**
  * **Modular Async Core**: Decoupled domain modules with hierarchical DI containers, pluggable adapters, and pure async persistence.
  * **Split Runtime Roles**: Start as a single `all-in-one` process or scale into specialized `control-plane`, `api-gateway`, `worker`, and `scheduler` nodes.
  * **Plane-Separated HTTP Gateway**: Versioned Control Plane (`/api/v1/control/*`) and Data Plane (`/api/v1/tenants/:tenantId/*`) routes with `Idempotency-Key` support and `CloudErrorResponse` envelopes.
  * **Multi-Application Tenancy**: Host isolated application tenants in one runtime with separate databases/schemas, storage prefixes, IAM user directories, and realtime buses.
  * **Zero-Config Workspace Layout**: Runs out of the box using `~/.nodestack/data`, or isolates per-project data and config under `./.nodestack/` via `nodestack init`.

* **Database**
  * **Multi-Database Engine**: Zero-compilation embedded SQLite (`node:sqlite` WAL) plus first-class async drivers for PostgreSQL and Microsoft SQL Server with live migrations and fail-closed resilience.
  * **Collections & SQL Views**: Instant REST CRUD alongside AST-validated read-only SQL views with schema inference, auth privacy enforcement, dry-run previews, and cascade dependency handling.
  * **Full-Text Search**: Multi-engine BM25 relevance ranking and snippet highlights across SQLite FTS5, PostgreSQL `to_tsvector`, and MSSQL `CONTAINSTABLE`.
  * **Pluggable Object Storage**: Interchangeable `LocalFs`, `Memory`, and zero-SDK SigV4 `S3` (AWS S3, Cloudflare R2, MinIO) storage drivers with multipart upload and MIME validation.
  * **Incremental-Forever Backups & Smart Restore**: Streaming Zstd base & transaction-safe incremental delta backups across SQLite, PostgreSQL, and MSSQL with S3 offload, off-DB synthetic compaction, GFS retention, GDPR compliance erasure, topology visualization, and Cold Host DR restore.

* **IAM**
  * **Unified IAM Users (`_users`)**: Built-in principal directory (`usr_<ULID>` IDs) unifying local email/password, OAuth2 PKCE, and `_identities` with safe relational expansions.
  * **External OIDC & JWKS**: Per-tenant `local`, `external_oidc`, or `hybrid` auth supporting RS/ES/PS/EdDSA, Post-Quantum `ML-DSA-*`, DPoP (RFC 9449), and RFC 7662 token introspection.
  * **Central PoLP Policy Engine**: Canonical singular scopes, Local Roles, row-level access rules, scoped M2M API keys with permission simulator, and a live policy evaluation endpoint.
  * **AES-GCM Secret Vault**: Pluggable encrypted secret storage for credentials and database configurations.

* **Compute**
  * **Serverless Functions**: Sandboxed QuickJS-Wasm lambdas with sub-millisecond cold starts, Anti-SSRF network firewalls, HTTP routes, and database lifecycle hooks.
  * **State Machine Flows**: Visual 9-state workflow orchestration with declarative DSL, lifecycle triggers, concurrency throttling, and retries.
  * **Durable Message Queues**: Transactional queues with pluggable async drivers, atomic claiming, worker leases, strict FIFO partitions, retries, and dead-letter queues.
  * **Native Cron Scheduler**: 5-field cron syntax, macros, missed-run catchup policies, and direct triggers for Functions, Flows, and Backups.
  * **Realtime SSE & Outbound Webhooks**: Pluggable `PubSubRealtimeBroker` SSE change streams with row-level filtering, plus HMAC-SHA256 signed webhook delivery.

* **Observability**
  * **Observability & Audit Logs**: Structured multi-category logging with trace propagation, hot/archive retention, live SSE tailing, and immutable field-level `{ old, new }` audit diffs.

* **Developer Tools**
  * **Admin Console, SDK & Plugins**: Bundled themed dashboard at `/_/`, interactive Scalar/Swagger OpenAPI docs at `/_/docs`, modular `nodestack-client` + `@nodestackapp/contracts`, live `typegen`, and hardened PoLP plugins and custom `IServiceModule`s.

---

## Architecture Overview

<p align="center">
  <img width="850" alt="NodeStack Cloud Architecture & Solution Map" src="/img/nodestack-infographic.png" />
</p>

NodeStack is structured as a decoupled modular runtime separating the gateway, control plane, isolated domain modules, and kernel:

```mermaid
graph TD
    Client["Client Apps (Web / React / Mobile / Node)"]
    Admin["Web Admin Dashboard (/_/)"]

    subgraph NodeStack Runtime
        Gateway["HttpGateway (/api/v1/control/* & /api/v1/tenants/:tenantId/*)"]
        Middleware["ExecutionContext · TenantScope · Auth · Idempotency · RateLimit"]
        ControlPlane["Control Plane (Tenants · Plugins · Quotas · Templates)"]

        subgraph DomainModules["Domain Modules (Per-Tenant Hierarchical DI)"]
            Datastore["Datastore (Collections · SQL Views · Records · FTS · Backups)"]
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

For production backups across SQLite, PostgreSQL, and MSSQL, use the built-in [Backups & Smart Restore](../core-concepts/backups.md) engine (`nodestack backups`).
