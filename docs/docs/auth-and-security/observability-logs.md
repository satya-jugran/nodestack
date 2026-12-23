---
sidebar_position: 7
id: observability-logs
title: Observability & Logs
description: Structured multi-category logging, trace propagation, hot/archive retention, and live SSE tailing
---

# Observability & Logs

NodeStack v2.9.0 introduces a built-in **Observability Logging Platform** across the core runtime, REST API, Admin UI, and `nodestack-client` SDK.

---

## Log Levels & Categories

Every log entry carries a severity level and category:

* **Levels**: `debug`, `info`, `warn`, `error`, `fatal`
* **Categories**: `http`, `auth`, `functions`, `flows`, `queue`, `cron`, `webhooks`, `database`, `plugins`, `system`, `sdk` (plus custom category strings)

---

## Trace Context & Filtering

NodeStack propagates `traceId` and `requestId` across incoming requests and subsystem executions (`HttpGateway`, `AuthService`, `FunctionService`, `FlowService`, `QueueService`, `CronService`, `WebhookService`).

When querying `GET /api/v1/tenants/:tenantId/observability/logs`, you can filter by:

* `category`, `stream`, `level`, `traceId`, `actorId`, `search`
* `from`, `to` (ISO timestamps)
* `source`: `hot`, `archive`, or `both`
* `statusMin`, `statusMax`
* `durationOp` (`gt`, `gte`, `lt`, `lte`, `eq`, `neq`) and `durationMs`

---

## Hot / Archive Retention Policies

Per-category retention policies control how long logs stay in hot storage and whether they move to archive storage:

* `enabled` and `minLevel`
* `hotRetentionDays` and `maxHotRows`
* `archiveEnabled`, `archiveRetentionDays`, and `maxArchiveRows`
* `sampleRate` and `coldExportEnabled`

Policies are managed via `GET /api/v1/tenants/:tenantId/observability/logs/policies`, `PUT /api/v1/tenants/:tenantId/observability/logs/policies`, and `POST /api/v1/tenants/:tenantId/observability/logs/archive` (or the Admin UI **Logs** explorer).

---

## Live SSE Tailing & Batch Ingestion

* **Live Tail (`GET /api/v1/tenants/:tenantId/observability/logs/tail`)**: Streams matching log entries in real time over Server-Sent Events (SSE) using the same filter parameters (`category`, `stream`, `level`, `traceId`, `search`, `durationOp`, `durationMs`).
* **Batch Ingest (`POST /api/v1/tenants/:tenantId/observability/logs/ingest`)**: Accepts a single entry or `{ entries: [...] }` (up to 100 entries per batch) authenticated via superuser/user token or an API key with the `logs:write` scope.

---

## Client SDK Usage (`client.logs`)

```typescript
import { NodeStackClient } from 'nodestack-client';

const client = new NodeStackClient('http://localhost:8090');

// Query slow HTTP errors
const slowErrors = await client.logs.getList({
  category: 'http',
  level: 'error',
  durationOp: 'gte',
  durationMs: 500,
});

// Ingest a structured client log
await client.logs.ingest({
  category: 'sdk',
  level: 'info',
  message: 'Checkout completed',
  metadata: { orderId: 'ord_123' },
});
```
