---
sidebar_position: 1
id: rest-api
title: REST API & OpenAPI Reference
description: Complete REST endpoints reference and OpenAPI 3.0 specification
---

# REST API & OpenAPI Reference

NodeStack dynamically generates an OpenAPI 3.0 specification and serves interactive documentation explorers.

---

## Interactive Documentation Viewers

When your NodeStack instance is running, navigate to:

```
http://localhost:8090/_/docs
```

By default, NodeStack renders **Scalar**, a modern, responsive API reference viewer with:
* Live API request playground (Try It Out).
* Code snippet generators in TypeScript, cURL, Python, Go, and PHP.
* Dark / Light mode toggle.

To view with **Swagger UI**, append `?ui=swagger`:
```
http://localhost:8090/_/docs?ui=swagger
```

---

## OpenAPI 3.0 JSON Specification

Download the complete JSON schema spec for tools like Postman, Insomnia, or custom code generators:

```
GET /api/v1/control/openapi.json
GET /api/v1/tenants/:tenantId/openapi.json
GET /_/openapi.json
```

---

## v3 Plane-Separated `/api/v1/*` Architecture (v3.0.0)

Starting in **v3.0.0**, NodeStack's `HttpGateway` serves versioned, plane-separated `/api/v1/*` REST APIs exclusively by default. Deprecated v2 `/api/*` aliases are disabled by default and can be opted into via `--enable-legacy-routes` or `enableTransitionalLegacyRoutes: true` (emitting `Deprecation: true` and `Link` successor headers).

`HttpGateway` also enforces `RuntimeRole` plane isolation:
* **`all-in-one`**: Mounts both Control Plane and Data Plane routes plus the Admin UI (`/_/`).
* **`control-plane`**: Mounts `/api/v1/control/*`, `/api/v1/health`, and the Admin UI (`/_/`).
* **`api-gateway`**: Mounts `/api/v1/tenants/:tenantId/*` and `/api/v1/health` only (no control-plane routes or Admin UI).

| Plane | Prefix | Purpose |
| :--- | :--- | :--- |
| **Liveness Probe** | `/api/v1/health` | Role-neutral health endpoint available on `all-in-one`, `control-plane`, and `api-gateway` nodes. |
| **Control Plane** | `/api/v1/control/*` | Host-scoped administration: `/health`, `/settings`, `/admins/*`, `/tenants[/:tenantId]`, `/tenants/:tenantId/extensions/*` (Admin UI nav items, plugin catalog, enable/disable, and config), `/database/*`, and `/backups/*` (host backups, 3-tier config, topology, schedules, tenant purge). |
| **Data Plane** | `/api/v1/tenants/:tenantId/<service>/*` | Fail-closed tenant-scoped APIs across `iam`, `datastore` (`collections`, `records`, `backups`), `storage` (`files`), `compute` (`functions`), `workflows` (`flows`), `messaging` (`realtime`, `webhooks`, `queues`), `scheduler` (`cron`), and `observability` (`logs`, `audit-logs`, `metrics`). |

### v3 Gateway Capabilities
* **`Idempotency-Key` Header**: Supply `Idempotency-Key` on mutating `/api/v1/*` requests to safely deduplicate retried writes.
* **Standardized `CloudErrorResponse` Envelope**: All `/api/v1/*` errors return a consistent JSON structure containing `error.code` (from `@nodestackapp/contracts`), `error.message`, `error.requestId`, and optional `error.details`.
* **Central Policy Evaluation**: Evaluate IAM authorization decisions programmatically via `POST /api/v1/tenants/:tenantId/iam/policies/evaluate` (Superuser / Admin).

---

## Core REST Endpoints Summary

### Collections & SQL Views (v2.8.0)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/collections` | List all collections (including `base` and `view` types) (Superuser). |
| `POST` | `/api/collections` | Create a new `base` or `view` collection (Superuser). |
| `GET` | `/api/collections/:collection` | Retrieve schema definition and view metadata for a collection (Superuser). |
| `PATCH` | `/api/collections/:collection` | Update schema, rules, or view query; supports `?force=true&cascade=true` for view dependencies (Superuser). |
| `DELETE` | `/api/collections/:collection` | Delete a collection; supports `?force=true&cascade=true` for dependent SQL views (Superuser). |
| `POST` | `/api/collections/preview-view` | Validate a SQL view query, infer schema/diffs, and preview rows in a rolled-back transaction (Superuser). |
| `POST` | `/api/apps/:appId/collections/preview-view` | Tenant-scoped SQL view dry-run preview (Superuser). |

### Collection Records
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/collections/:collection/records` | Query, filter, sort, and paginate records. |
| `POST` | `/api/collections/:collection/records` | Insert a new record (JSON or multipart). |
| `GET` | `/api/collections/:collection/records/:id` | Retrieve single record by ID. |
| `PATCH` | `/api/collections/:collection/records/:id` | Update record fields. |
| `DELETE` | `/api/collections/:collection/records/:id` | Delete record. |

### Control Plane Super-Admins (`/api/v1/control/admins/*`)
Host-wide operators stored exclusively in `system.db` (transitional `/api/admins/*` aliases also available):

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/v1/control/admins/has-admins` | Check whether initial super-admin bootstrap has been completed. |
| `POST` | `/api/v1/control/admins/create-initial` | Atomically create the first super-admin during initial setup and return `{ token, admin }`. |
| `POST` | `/api/v1/control/admins/auth-with-password` | Authenticate a super-admin with email & password. |
| `GET` / `PATCH` | `/api/v1/control/admins/me` | Fetch or update the authenticated super-admin's profile or password (returns rotated `token` on password change). |
| `GET` | `/api/v1/control/admins` | List all control-plane super-admins (Super-Admin only). |
| `POST` | `/api/v1/control/admins` | Create an additional super-admin (Super-Admin only after initial setup). |
| `GET` / `PATCH` / `DELETE` | `/api/v1/control/admins/:id` | Inspect, update (`displayName`, `avatar`, `password`, `disabled`), or delete a super-admin with self/last-active guards (Super-Admin only). |
| `POST` | `/api/v1/control/admins/:id/revoke-sessions` | Rotate `tokenKey` and immediately invalidate active sessions for a super-admin (Super-Admin only). |

### Authentication, IAM Users, External OIDC & OAuth2
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/auth/config` | Retrieve public auth mode (`local` \| `external_oidc` \| `hybrid`), registration policy, and safe OIDC metadata. |
| `PUT` | `/api/auth/config` | Update app authentication policy (`allowSelfRegistration`, `autoLinkVerifiedEmail`, `requireVerifiedEmail`, `minPasswordLength`, `defaultRoleIds`). |
| `POST` | `/api/auth/register` | Register a new local IAM user in `_users` and receive a session JWT. |
| `POST` | `/api/auth/login` | Authenticate an IAM user with email & password (blocked with `EXTERNAL_AUTH_ENFORCED` in `external_oidc` mode). |
| `POST` | `/api/auth/refresh` | Refresh an active IAM user JWT session. |
| `POST` | `/api/auth/logout` | Rotate the caller's `tokenKey` to revoke active sessions immediately. |
| `GET` / `PATCH` | `/api/auth/me` | Fetch or update the authenticated user's profile (`displayName`, `avatar`, password). |
| `GET` / `DELETE` | `/api/auth/me/identities[/:id]` | List or unlink external OAuth2/OIDC identities for the authenticated user. |
| `GET` | `/api/auth/methods` | List enabled auth methods and active OAuth2 providers with PKCE challenge and auth URLs. |
| `POST` | `/api/auth/oauth2` | Exchange OAuth2 code and PKCE `codeVerifier` for a unified IAM session JWT. |
| `POST` | `/api/auth/request-verification` | Request an email verification token. |
| `POST` | `/api/auth/confirm-verification` | Confirm email verification with a token. |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/auth/users[/:userId]` | Admin IAM user directory CRUD, disable/enable, session revocation, and identity management. |
| `GET` / `PUT` | `/api/auth/users/:userId/{permissions,roles}` | Inspect or update Local Roles and direct canonical scopes for an IAM user. |

All auth and IAM endpoints are also mounted under `/api/apps/:appId/auth/*` for tenant applications.

### API Keys & Machine-to-Machine (M2M) Tokens (Superuser)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/api-keys` | List all API keys with redacted tokens and usage stats. |
| `POST` | `/api/api-keys` | Generate a new scoped API key. |
| `GET` | `/api/api-keys/:id` | Retrieve metadata for a single API key. |
| `PATCH` | `/api/api-keys/:id` | Update key name, scopes, IP allowlist, or expiration. |
| `DELETE` | `/api/api-keys/:id` | Revoke and delete an API key. |
| `POST` | `/api/api-keys/:id/rotate` | Rotate secret key entropy. |

### Realtime & Files
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/realtime` | Open Server-Sent Events (SSE) stream. |
| `POST` | `/api/realtime` | Submit topic subscriptions. |
| `GET` | `/api/files/:collection/:recordId/:filename` | Stream uploaded binary file. |

### Webhooks
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/webhooks` | List registered webhooks. |
| `POST` | `/api/webhooks` | Register a new webhook endpoint. |
| `POST` | `/api/webhooks/:id/test` | Dispatch a test payload. |
| `GET` | `/api/webhooks/:id/deliveries` | Retrieve delivery logs. |
| `POST` | `/api/webhooks/deliveries/:deliveryId/retry` | Retry failed delivery. |

### Serverless Functions
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/functions` | List all registered serverless functions (Superuser). |
| `GET` | `/api/functions/stats` | Retrieve aggregate metrics: total functions, active count, executions, success rate. |
| `POST` | `/api/functions` | Create a new serverless function (`name`, `code`, `authPolicy`, `timeoutMs`, etc.) (Superuser). |
| `GET` | `/api/functions/:idOrName` | Retrieve details, configuration, and source code for a function. |
| `PATCH` | `/api/functions/:id` | Update code, metadata, lifecycle hook triggers, limits, or env secrets (Superuser). |
| `DELETE` | `/api/functions/:id` | Delete a serverless function and execution logs. Returns `409 Conflict` if referenced by active flows unless `?force=true` is passed (Superuser). |
| `ANY` | `/api/functions/:name/invoke` | Invoke a serverless function via HTTP (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`). |
| `POST` | `/api/functions/:id/test` | Live test runner: execute function isolated in sandbox and inspect output (Superuser). |
| `GET` | `/api/functions/logs` | Query paginated execution logs across all functions with status filter. |
| `GET` | `/api/functions/:id/logs` | Query execution logs for a specific function. |
| `DELETE` | `/api/functions/logs` | Clear execution history logs (Superuser). |
| `ANY` | `/api/apps/:appId/functions/:name/invoke` | Invoke a serverless function scoped to a specific tenant application. |

### Function Flows & State Machines
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/flows` | List all registered state machine flows (Superuser). |
| `POST` | `/api/flows` | Create a new flow (`name`, `triggerType`, `eventTrigger`, `definition`) (Superuser). |
| `GET` | `/api/flows/:id` | Retrieve flow details, triggers, and JSON state machine definition (Superuser). |
| `PATCH` | `/api/flows/:id` | Update flow metadata, triggers, enabled state, or definition (Superuser). |
| `DELETE` | `/api/flows/:id` | Delete a flow and its execution history (Superuser). |
| `POST` | `/api/flows/:id/execute` | Execute a flow with an input payload (`:id` can be flow ID or unique name). |
| `GET` | `/api/flows/executions` | List recent executions across all flows with optional status filter (Superuser). |
| `GET` | `/api/flows/:id/executions` | Query execution history and step-level metrics for a specific flow (Superuser). |
| `GET` | `/api/flows/executions/:executionId` | Inspect complete details and step logs for an individual execution (Superuser). |
| `DELETE` | `/api/flows/:id/executions` | Clear execution history records for a specific flow (Superuser). |
| Any | `/api/apps/:appId/flows/*` | Access flow management and execution endpoints scoped to a tenant application. |

### Queues & Background Workers
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/queues` | List all registered queues with concurrency, lease timeouts, and strict order settings (Superuser). |
| `POST` | `/api/queues` | Create or update a queue configuration (`name`, `concurrency`, `visibilityTimeoutSeconds`, `maxAttempts`, `targetFunction`, `strictOrder`) (Superuser). |
| `GET` | `/api/queues/:name` | Retrieve configuration and metadata for a specific queue (Superuser). |
| `DELETE` | `/api/queues/:name` | Delete a queue and purge its messages (Superuser). |
| `GET` | `/api/queues/stats` | Retrieve aggregate queue metrics: queued, processing, completed, failed, and dead-letter counts. |
| `GET` | `/api/queues/messages` | Query paginated messages across all queues with status and queue filters (Superuser). |
| `GET` | `/api/queues/messages/:id` | Retrieve detailed payload, status, attempts, and execution logs for a message. |
| `POST` | `/api/queues/:name/messages` | Publish / enqueue a new message (`payload`, `groupKey`, `delaySeconds`, `priority`, `maxAttempts`). |
| `GET` | `/api/queues/:name/messages` | List paginated messages for a specific queue. |
| `POST` | `/api/queues/:name/messages/:id/ack` | Acknowledge job completion (`result`, `claimToken`). |
| `POST` | `/api/queues/:name/messages/:id/nack` | Mark job failure to schedule retry or dead-letter (`error`, `claimToken`). |
| `POST` | `/api/queues/:name/messages/:id/touch` | Extend lease visibility timeout heartbeat for an active worker (`claimToken`). |
| `POST` | `/api/queues/:name/messages/:id/skip` | Force-skip a failed or blocking message in a strict FIFO partition. |
| `POST` | `/api/queues/:name/messages/:id/retry` | Manually retry a failed or dead-letter message. |
| `POST` | `/api/queues/:name/dlq/retry` | Re-drive all dead-letter messages back into the active queue. |
| `DELETE` | `/api/queues/:name/messages/:id` | Delete a specific queue message. |
| `DELETE` | `/api/queues/:name/purge` | Purge all messages from a queue (Superuser). |
| Any | `/api/apps/:appId/queues/*` | Route any queue operation to a specific application tenant. |

### Applications & Multi-Tenancy
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/apps` | List all applications (Superuser). |
| `POST` | `/api/apps` | Create a new application with optional template, `authMode`, and `authConfig` (Superuser). |
| `GET` | `/api/apps/:id` | Get details for an application by ID or slug with redacted OIDC secrets (Superuser). |
| `PATCH` | `/api/apps/:id` | Update application metadata, `authMode`, or `authConfig` with live verifier reload (Superuser). |
| `DELETE` | `/api/apps/:id` | Delete an application, its database, and files (`default` app is protected) (Superuser). |
| Any | `/api/apps/:appId/*` | Route any collection, auth, file, or search request to a specific application tenant. |

> [!TIP]
> Clients can also route requests to any application without changing URLs by passing the `x-nodestack-app: <appId-or-slug>` HTTP header. See the [Multi-Application Platform Guide](../core-concepts/multi-application.md).

### Backups & Smart Restore (v3.1.0)

#### Data Plane — Tenant Backups (`/api/v1/tenants/:tenantId/datastore/backups/*`)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/v1/tenants/:tenantId/datastore/backups` | List tenant backups across `local`, `s3`, or `all` targets (Admin). |
| `POST` | `/api/v1/tenants/:tenantId/datastore/backups` | Enqueue an incremental or full tenant backup job; supports `?wait=true` (Admin). |
| `GET` | `/api/v1/tenants/:tenantId/datastore/backups/jobs/:jobId` | Poll async backup/compaction/GC job status and progress (Admin). |
| `GET` | `/api/v1/tenants/:tenantId/datastore/backups/:id` | Inspect manifest metadata and decoded `.nsb.zst` archive frames (Admin). |
| `POST` | `/api/v1/tenants/:tenantId/datastore/backups/:id/restore` | Smart restore tenant database and files from a backup (Super-Admin). |
| `DELETE` | `/api/v1/tenants/:tenantId/datastore/backups/:id` | Delete a tenant backup (guards host-linked child snapshots) (Admin). |
| `POST` | `/api/v1/tenants/:tenantId/datastore/backups/compact` | Compact an incremental delta chain into a standalone base archive off-DB (Admin). |
| `POST` | `/api/v1/tenants/:tenantId/datastore/backups/gc` | Apply retention policy (`keepLast`, `maxAgeDays`, GFS) and sweep unreferenced archives/blobs (Admin). |
| `GET` / `POST` | `/api/v1/tenants/:tenantId/datastore/backups/erasures` | List GDPR compliance erasure certificates or initiate subject erasure + archive scrub (Admin). |

#### Control Plane — Host Backups, 3-Tier Config & Schedules (`/api/v1/control/backups/*`, Super-Admin)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` / `PUT` | `/api/v1/control/backups/config` | Read or update Tier 2/Tier 3 backup settings (`409 Conflict` if locked by `.env`). |
| `POST` | `/api/v1/control/backups/config/test` | Test S3 backup storage connectivity and SigV4 credentials. |
| `GET` / `POST` | `/api/v1/control/backups` | List full-host backups or enqueue a full-host backup job (`?wait=true`). |
| `GET` | `/api/v1/control/backups/topology` | Retrieve chronological backup chain topology across host and tenant timelines. |
| `GET` | `/api/v1/control/backups/jobs/:jobId` | Poll host backup/compaction/GC job status. |
| `POST` | `/api/v1/control/backups/compact` | Trigger host-level synthetic compaction. |
| `POST` | `/api/v1/control/backups/gc` | Trigger host-level retention policy enforcement and garbage collection. |
| `POST` | `/api/v1/control/backups/tenants/:tenantId/purge` | Permanently purge all backups, blobs, and erasure records for an offboarded tenant. |
| `DELETE` | `/api/v1/control/backups/:id` | Cascade-delete a host backup and its linked child snapshots. |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/v1/control/backups/schedules[/:id]` | Manage recurring host backup cron schedules (automatically applying global Tier 3 retention). |

### Database Engine & Management (v2.5.0)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/system/database/status` | Retrieve active database engine, connection health, and latency (Superuser). |
| `GET` | `/api/system/database/migration-progress` | Check real-time progress for active database migration and cutover (Superuser). |
| `POST` | `/api/system/database/test` | Test connectivity to a target SQLite, PostgreSQL, or MSSQL database (Superuser). |
| `POST` | `/api/system/database/switch` | Switch active database engine with optional live schema and data migration (Superuser). |

### API Key Management & Simulation (v2.6.0)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/api-keys` | List all API keys with integer pagination (`limit`, `offset`) and status filter (Superuser). |
| `POST` | `/api/api-keys` | Generate a new scoped API key with HMAC-SHA256 hashing (Superuser). |
| `GET` | `/api/api-keys/:id` | Retrieve metadata and scope allocations for a specific key (Superuser). |
| `PATCH` | `/api/api-keys/:id` | Update key name, scopes, IP allowlist, or expiration with auto role-downgrade stripping (Superuser). |
| `DELETE` | `/api/api-keys/:id` | Revoke and delete an API key (Superuser). |
| `POST` | `/api/api-keys/:id/rotate` | Atomically rotate the key secret (Superuser). |
| `POST` | `/api/api-keys/simulate` | Test/simulate permissions for a key against any subsystem, resource, or action (Superuser). |
| `POST` | `/api/api-keys/:id/simulate` | Test/simulate permissions specifically for key `:id` (Superuser). |
| Any | `/api/apps/:appId/api-keys/*` | Route API key operations or simulation to a specific application tenant. |

### Scheduled Jobs & Cron (v2.7.0)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/cron/preview` | Preview upcoming run slots and validate a cron expression (`cron:read`). |
| `GET` | `/api/cron/stats` | Retrieve aggregate scheduler metrics and counts (`cron:read`). |
| `GET` | `/api/cron/schedules` | List recurring schedules with status and target filters (`cron:read`). |
| `POST` | `/api/cron/schedules` | Create a recurring schedule bound to Function, Flow, or Backup (`cron:write`). |
| `GET` | `/api/cron/schedules/:id` | Retrieve schedule details and next execution timestamp (`cron:read`). |
| `PATCH` | `/api/cron/schedules/:id` | Update schedule properties, timing, or toggle enabled state (`cron:write`). |
| `DELETE` | `/api/cron/schedules/:id` | Delete a schedule and its execution history (`cron:write`). |
| `POST` | `/api/cron/schedules/:id/trigger` | Trigger immediate manual execution of a schedule (`cron:run`). |
| `GET` | `/api/cron/runs` | Retrieve paginated execution run logs and output diagnostics (`cron:read`). |
| `DELETE` | `/api/cron/runs` | Clear historical execution logs (`cron:write`). |
| Any | `/api/apps/:appId/cron/*` | Tenant-scoped routes for all scheduler operations. |

### Observability & Logs (v2.9.0)
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/logs` | Query structured logs with filters (`category`, `stream`, `level`, `traceId`, `actorId`, `search`, `from`, `to`, `source`, `statusMin`/`statusMax`, `durationOp`/`durationMs`) (Superuser). |
| `GET` | `/api/logs/groups` | List log categories and streams with counts, error counts, and last-seen timestamps (Superuser). |
| `GET` | `/api/logs/histogram` | Retrieve time-bucketed log counts by severity level (`debug`, `info`, `warn`, `error`, `fatal`) (Superuser). |
| `GET` | `/api/logs/stats` | Retrieve log health stats, hot/archive row counts, and retention status (Superuser). |
| `GET` | `/api/logs/policies` | List configured per-category log retention policies (Superuser). |
| `PUT` | `/api/logs/policies` | Create or update a category retention policy (`hotRetentionDays`, `archiveEnabled`, `archiveRetentionDays`, `sampleRate`, `maxHotRows`, `maxArchiveRows`) (Superuser). |
| `POST` | `/api/logs/archive` | Trigger an immediate hot-to-archive retention sweep (Superuser). |
| `GET` | `/api/logs/tail` | Stream live log entries in real time over Server-Sent Events (SSE) with filter query parameters (Superuser). |
| `POST` | `/api/logs/ingest` | Ingest a single log entry or batch (`{ entries: [...] }`, max 100) using auth token or `logs:write` API key. |
| `DELETE` | `/api/logs` | Clear stored logs (Superuser). |
| Any | `/api/apps/:appId/logs/*` | Tenant-scoped routes for all observability log operations. |
