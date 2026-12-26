# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [3.1.0] - 2026-12-26

Release v3.1.0 introduces the **Incremental-Forever Backup & Smart Restore Engine** across SQLite, PostgreSQL, and Microsoft SQL Server—replacing the legacy SQLite-only Snapshots subsystem—with streaming Zstd archives, transaction-safe incremental deltas, S3 offload, off-DB synthetic compaction, GFS/count/age retention, GDPR Art. 17 compliance erasure, a background worker queue, a chronological topology visualizer in the Admin UI, and full CLI/SDK/OpenAPI support. It also exports all SQL database drivers from the server SDK, adds distributed `ICacheStore` backing for OAuth2 PKCE sessions, and introduces Turborepo build caching.

### Added

#### 1. Incremental-Forever Backup & Smart Restore Engine (`2bfce8a`, `350713a`, `d5725de`, `9174880`)
* **Streaming Base Engine & Storage Backends (`src/modules/backups/`)**:
  * Added `BackupService`, `BaseEngine`, `TupleZstdCodec` (`.nsb.zst` streaming wire format), `TableCatalog`, `BlobPoolManager` (content-addressed file deduplication), `LocalBackupStorage`, and zero-SDK SigV4 `S3BackupStorage` (with `NODESTACK_S3_ALLOWED_INTERNAL_HOSTS` SSRF guard support for MinIO/VPC endpoints).
  * Added streaming request support to `SsrfGuard` (`GuardedStreamRequestOptions`, `GuardedStreamResponse`) and transaction/streaming enhancements across `NodeSqliteDriver`, `PostgresDriver`, and `MssqlDriver`.
  * Added `BackupModule` (`src/bootstrap/modules/BackupModule.ts`) and `BackupMigrationContributor` for system/tenant backup metadata and journals.
* **Transaction-Safe Incremental Deltas (`350713a`)**:
  * Added `BackupJournalManager` and `DeltaEngine` to capture row-level incremental changes atomically across SQLite, PostgreSQL, and MSSQL without locking or full database dumps.
* **Synthetic Compaction, Tiered Retention & GDPR Compliance Erasure (`d5725de`)**:
  * Added `SyntheticCompactor` to fold incremental delta chains into standalone base archives off-DB.
  * Added `RetentionEngine` supporting count (`keepLast`), age (`maxAgeDays`), and GFS (`keepDaily`, `keepWeekly`, `keepMonthly`) retention policies with compact-before-prune safety and snapshot pinning.
  * Added `ComplianceErasureService` implementing Tier 1 live erasure + cryptographic erasure certificates and Tier 2 deep archive scrubbing (`scrub`) and full tenant offboarding (`purge-tenant`).
* **Worker Queue, 3-Tier Config, Cron Schedules, HTTP APIs, SDK & CLI (`9174880`, `f28ec7c`, `9cfce19`, `b0df1f6`, `7f86885`)**:
  * Added `BackupQueueWorker`, `BackupScheduler`, `BackupConfigService` (3-tier `.env` / encrypted vault / DB config), and `BackupCronTargetExecutor` (migrating legacy `snapshot` cron schedules to `backup`).
  * Added Control Plane (`/api/v1/control/backups/*`) and Data Plane (`/api/v1/tenants/:tenantId/datastore/backups/*`) routes via `BackupController`, `ControlPlaneBackupRouteRegistrar`, `DataPlaneBackupRouteRegistrar`, and `BackupOpenApiContributor`, including the chronological `/topology` endpoint (`f28ec7c`).
  * Added `nodestack-client` `BackupService` (`client.backups`, `client.datastore.backups`, `client.controlPlane.backups`).
  * Added full `nodestack backups` CLI suite (`create`, `list`, `inspect`, `restore`, `compact`, `gc`, `scrub`, `purge-tenant`, `test-s3`) with Cold Host DR restore support.
  * Added the Admin UI **Backups** workbench (`src/gateway/admin/ui/js/backups.js`) with global Config host backups, chronological chain topology visualizer, live backup progress indicators, and 1-click "Copy CLI restore command".

#### 2. Public SQL Driver Exports & Distributed OAuth2 PKCE Caching (`17a876a`)
* Exported `PostgresDriver`, `PostgresDialect`, `MssqlDriver`, `MssqlDialect`, `DriverRegistry`, and `TransactionOptions` from `@nodestackapp/server` (`src/index.ts`).
* Added `ICacheStore`-backed PKCE session persistence to `OAuthProviderRegistry` and `BaseOAuthProvider` for multi-node / split-role OAuth2 flows, with test coverage in `tests/oauth-cache-store.test.ts`.

#### 3. Build Pipeline & Developer Tooling (`db7ac0c`)
* Added Turborepo (`turbo.json`) task caching to `npm run build`, added `build:ui` and `build:fast` scripts, optimized `scripts/build-plugins.js`, and upgraded `@types/node` to `^24.0.0`.

### Changed

* **Replaced Legacy Snapshots with Incremental-Forever Backups (`9174880`)**:
  * Removed the legacy SQLite-only Snapshots subsystem (`SnapshotService`, `ISnapshotDriver`, `LogicalSnapshotDriver`, `SqliteSnapshotDriver`, `SqliteToRemoteSnapshotDriver`, `SnapshotController`, `SnapshotCronTargetExecutor`, `nodestack snapshots` CLI, `client.snapshots`, and Admin UI `snapshots.js`).
  * Existing `snapshot` cron schedules are automatically migrated to `backup` targets via `SchedulerMigrationContributor`.
* **Host Backups Navigation & Global Retention (`9cfce19`, `f0e2da8`)**:
  * Moved host-level backup management into the global **Config** navigation section and Command Palette, and enforced global Tier 3 retention policies on host backup schedules.

### Fixed

* **Host-Linked Backup Safety & Size Accounting (`415445f`, `741f98b`, `9cfce19`, `7f86885`)**:
  * Guarded deletion of host-linked tenant backups, hid internal host child snapshots from tenant lists, implemented cascade deletion for host backups, fixed reported backup sizes, and added a quick-copy CLI restore command button.
* **Documentation & Assets (`14dab26`, `8266446`)**:
  * Updated ecosystem infographic assets and v3 documentation references.

---

## [3.0.0] - 2026-12-23

Release v3.0.0 is a major architectural milestone that consolidates NodeStack into a **modular cloud runtime**, introduces a **plane-separated v3 HTTP Gateway (`/api/v1/*`)**, unifies **IAM Users (`_users`) and Central Principle-of-Least-Privilege (PoLP) Policy Evaluation**, adds **pluggable Storage, Messaging, and Secret Adapters**, transitions persistence and service lifecycles to **pure async**, and upgrades **`nodestack-client`** and the **Admin UI** to v3 APIs.

### Added

#### 1. Modular Core, Kernel, Hierarchical DI & Runtime Roles (`b761d50`, `a88d609`, `527edb8`, `6968997`)
* **Shared Contracts Workspace (`packages/contracts` — `@nodestackapp/contracts`)**:
  * Added shared cross-package contracts for `ResourceName` (NRN), `IamPolicy`, `EventEnvelope`, `ErrorCodes`, and `RuntimeRole`.
* **Kernel & Hierarchical Dependency Injection (`src/kernel/`, `src/bootstrap/`)**:
  * Added typed DI `Container`, `TOKENS` / `MULTI_TOKENS`, DAG-ordered `IServiceModule` boot & shutdown via `ModuleRegistry`, and hierarchical host-vs-tenant container isolation (`TenantContainerBuilder`).
  * Added `RuntimeRole` deployment modes (`all-in-one`, `control-plane`, `api-gateway`, `worker`, `scheduler`) selectable via `--role`, `NODESTACK_ROLE`, or programmatic `NodeStackOptions.role`.
  * Added `ExecutionContext`, `AesGcmCryptoService` / `ISecretVault`, `InMemoryEventRouter`, `PipelineInterceptorChain`, and in-memory distributed primitives (`InMemoryCacheStore`, `InMemoryIdempotencyStore`, `InMemoryLeaseManager`, `InMemoryPubSubBus`).
  * Added programmatic extensibility hooks on `NodeStackOptions`: `modules`, `configureHost`, `configureTenant`, and `quotaLimits`.

#### 2. Unified IAM Users (`_users`), Central PoLP Policy Engine & Resource Identity (`93d8228`, `c5a4431`, `71d79ef`, `f4f3869`, `32acaae`, `c4e13e7`)
* **Central PoLP Authorization & IAM Policy Engine (`src/modules/iam/`)**:
  * Implemented unified `AuthorizationService`, `PolicyEvaluator`, `PolicyRepository`, `RoleRepository`, `PermissionCatalogRegistry`, `SwitchboardAdapter`, and `PolicyController` with canonical singular scopes and centralized Principle-of-Least-Privilege policy mapping across all subsystems.
* **Unified IAM Users System (`UserService`, `IdentityService`, `SessionService`, `TokenService`, `IamUserController`)**:
  * Consolidated end-user identity into the built-in `_users` directory (`usr_<ULID>` IDs) paired with `_identities` for OAuth2 PKCE and External OIDC/JWKS federation, with self-service `/auth/*` endpoints, admin `/auth/users/*` CRUD, safe `relation -> _users` expansions, and guarded SQL View joins.
* **Hardened Super-Admin Lifecycle Management (`ddd0cac`)**:
  * Consolidated control-plane super-admins in `system.db` with full `/api/v1/control/admins/*` CRUD, profile/password self-service (`/admins/me`), token-key session revocation (`/admins/:id/revoke-sessions`), self-disable/last-active-admin protection guards, dedicated Admin UI management view, `nodestack superuser` CLI lifecycle commands, and `client.admins` SDK support.
* **Unified Resource Identifiers & Environments (`src/kernel/id.ts`, `src/kernel/resourceId.ts`)**:
  * Standardized prefixed ULIDs, canonical slugs, singular scopes, and environment-aware resource naming (`ResourceName` / NRN).

#### 3. Plane-Separated v3 `HttpGateway` & Modular Route Registrars (`b2a3a74`)
* **v3 HTTP Gateway (`src/gateway/HttpGateway.ts`, `src/gateway/registrars/`)**:
  * Replaced the monolithic `HttpServer` with a modular `HttpGateway` separating Control Plane (`/api/v1/control/*`) and Data Plane (`/api/v1/tenants/:tenantId/<service>/*`) routes across 9 domain registrars (`ControlPlane`, `Iam`, `Datastore`, `Storage`, `Compute`, `Workflows`, `Messaging`, `Scheduler`, `Observability`), plus a role-neutral `GET /api/v1/health` liveness probe.
  * Enforced `RuntimeRole` HTTP plane isolation: `control-plane` mounts `/api/v1/control/*` (including super-admin `/api/v1/control/tenants/:tenantId/extensions/*` for Admin UI nav items and plugin lifecycle/config), `/api/v1/health`, Admin UI (`/_/`), and interactive docs (`/_/docs` backed by `/_/openapi.json`); `api-gateway` mounts `/api/v1/tenants/:tenantId/*` and `/api/v1/health` only; `all-in-one` mounts both.
  * Added dedicated middleware configurators (`ExecutionContextMiddleware`, `CorsConfigurator`, `RateLimitConfigurator`, `ErrorHandlerConfigurator`, `TenantScopeMiddleware`, `MaintenanceMiddleware`, `HostGuardMiddleware`, `IdempotencyMiddleware`, `RequestLoggerMiddleware`) and standardized `CloudErrorSerializer` envelopes.
  * Serves `/api/v1/*` exclusively by default; deprecated unversioned `/api/*` aliases are opt-in via `--enable-legacy-routes` or `enableTransitionalLegacyRoutes: true` (emitting RFC 8594 `Deprecation: true` and `Link` successor headers, and marked `deprecated: true` in OpenAPI when enabled).

#### 4. Pluggable Storage, Messaging & Secret Adapters (`72f96de`)
* **Pluggable Object Storage (`src/modules/storage/`)**:
  * Added `ObjectStorageService`, built-in `SigV4Signer`, and interchangeable `LocalFsStorageDriver`, `MemoryStorageDriver`, and `S3StorageDriver` implementations, unifying `FileStorageService` and the official S3 plugin on a single storage contract.
* **Pluggable Messaging & Secret Vaults (`src/modules/messaging/`, `src/kernel/crypto/`)**:
  * Added `PubSubRealtimeBroker` (backing `RealtimeService` with pluggable pub/sub transport), `SqliteQueueDriverFactory` for swappable queue drivers, and `ISecretVault` integration across `ConfigService`, `DatabaseConfigService`, and `TenantContainerBuilder`.

#### 5. v3 Client SDK (`nodestack-client`) & Admin UI Migration (`9f4a56f`)
* **Modular v3 Client SDK (`packages/client`)**:
  * Upgraded `NodeStackClient` to target `/api/v1/*` with modular cloud-service namespaces (`controlPlane`, `iam`, `datastore`, `storage`, `compute`, `workflows`, `messaging`, `scheduler`, `observability`) alongside ergonomic top-level accessors (including `client.users`).
  * Added `AccessService`, `AuthService`, and `IamUsersService`, `idempotencyKey` support across mutating service methods, and structured cloud error metadata on `ClientResponseError`.
* **Admin UI, CLI & Docs (`src/gateway/admin/ui/`, `src/cli/`, `docs/`)**:
  * Migrated the bundled Admin UI API layer and views to v3 endpoints, introduced a unified header with collapsible sidebar and overview dashboard refinements (`aea7653`, `01b16d9`, `9fb1c8c`), locked system collection schemas against unsafe mutation (`963ede2`), added `--role` and `--enable-legacy-routes` to `nodestack start`, added a `Migrating from v2 to v3` guide, and added 17+ new test suites covering architecture fitness, hierarchical DI, async lifecycle, HTTP Gateway v3, IAM policy engine, super-admin lifecycle, resource identifiers, pluggable adapters, and module extensibility.

### Changed

* **Modular `src/` Consolidation & Dual-Format Contracts (`527edb8`, `6968997`)**:
  * Reorganized `src/` into strictly decoupled modules (`contracts`, `kernel`, `modules`, `control-plane`, `gateway`, `bootstrap`, `cli`) enforced by `tests/architecture-fitness.test.ts`.
  * Shipped `@nodestackapp/contracts` as a clean dual ESM/CJS package (`dist/index.mjs`, `dist/index.cjs`, `dist/index.d.ts`), removed the legacy `HttpServer` export in favor of `HttpGateway` (and `TOKENS.HttpGateway`), updated `./plugins` export in `package.json` to `./dist/control-plane/plugins/official/index.js`, added `build:contracts` to the build pipeline, and removed the legacy `nodebase` CLI binary alias.
  * Defaulted `OpenApiAggregator` to `includeLegacyPaths: false` (v1-only specs by default) and updated `DocsService` interactive viewers to load `/api/v1/tenants/:tenantId/openapi.json` and `/api/v1/tenants/:tenantId/datastore/types.d.ts`.
* **Pure Async Persistence & Decentralized Services (`1e03501`, `6f6867d`)**:
  * Converted persistence access and service startup/shutdown lifecycles to pure async (`await NodeStack.create(...)`).
  * Decentralized system migrations into 8 per-domain `MigrationContributor`s, decentralized OpenAPI spec generation into `OpenApiAggregator` + domain contributors, and decomposed large domain services into dedicated repositories, dispatchers, workers, and executors.

### Fixed

* **Access Control, Migration Sync & Terminology (`c5a4431`, `71d79ef`, `8aad6de`, `6968997`)**:
  * Aligned client SDK error handling and scopes with the unified PoLP access control engine, fixed migration synchronization and Admin UI status badges, and cleaned up layer references and terminology across the S3 plugin and Admin UI.

---

### Historical Archives
* For `v2.x` release notes, see [CHANGELOG-v2.md](docs/changelogs/CHANGELOG-v2.md).
* For legacy `v1.x` release notes, see [CHANGELOG-v1.md](docs/changelogs/CHANGELOG-v1.md).
