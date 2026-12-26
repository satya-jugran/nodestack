---
sidebar_position: 1
id: overview
title: Client SDK Overview
description: Zero-dependency, lightweight TypeScript client for NodeStack
---

Client SDK Overview

The `nodestack-client` is a zero-dependency, isomorphic TypeScript & JavaScript client for NodeStack. It runs seamlessly in web browsers, React, Next.js, React Native, Node.js, Bun, and Deno.

---

## Highlights
**Versioned v3 API & Cloud-Plane Namespaces (v3.0.0)**: Targets `/api/v1/*` with modular namespaces (`controlPlane`, `iam`, `datastore`, `storage`, `compute`, `workflows`, `messaging`, `scheduler`, `observability`) plus ergonomic top-level shortcuts (`client.auth`, `client.access`, `client.collection(...)`).
**Shared Contracts (`@nodestackapp/contracts`) (v3.0.0)**: Typed `ErrorCode`, `ResourceName` (NRN), `IamPolicy`, and `EventEnvelope` models shared between server and client.
**Ultra-lightweight**: `< 10 KB` minified + gzipped.
**Multi-Application Scoping**: Fluent `client.app(slug)` scoping, automatic `x-nodestack-app` header injection, and `client.apps` management service.
**Reactive Auth**: `LocalAuthStore` (browser `localStorage`), `MemoryAuthStore` (Node/SSR/testing), with `onChange` subscriptions.
**Fluent CRUD Operations**: `getList`, `getFullList`, `getFirstListItem`, `create`, `update`, `delete`.
**Incremental-Forever Backups & Smart Restore (v3.1.0)**: Programmatic tenant and host backup management with `client.backups` (`client.datastore.backups` / `client.controlPlane.backups`) — incremental Zstd backups, S3 offload, compaction, GFS GC, GDPR erasure, and smart restore.
**FTS5 Full-Text Search**: Built-in support for BM25 ranking, prefix queries, and highlighted snippet excerpts.
**Observability Logs (v2.9.0)**: Query structured logs, inspect category/stream groups and histograms, manage retention policies, ingest client log batches, and tail live logs via SSE (`client.logs`).
**SQL View Collections (v2.8.0)**: Query read-only SQL view collections with standard record endpoints and manage view dependencies via `client.collections.update(..., { force, cascade })` and `delete(..., { force, cascade })`.
**API Keys & Permissions Simulator (v2.6.0)**: Manage API keys and simulate permission authorization (`client.apiKeys.simulate(...)`).
**Scheduler & Recurring Jobs (v2.7.0)**: Programmatic cron schedules, dry-run previews, on-demand triggers, and execution history (`client.cron`).
**Webhooks Client Service**: Webhook registration, delivery logs, test dispatch, and HMAC verification.
**Multiplexed SSE Realtime**: Persistent connection with auto-handshake and auto-reconnect.
**100% Type-Safe**: Works with `nodestack typegen` for complete end-to-end typing.

---

## Installation

```bash
npm install nodestack-client
```

---

## Initializing the Client

### In the Browser (React / Vue / Svelte / Plain JS)

```typescript
import NodeStackClient from 'nodestack-client';

// Connects to your backend and persists auth in localStorage
const client = new NodeStackClient('http://localhost:8090');
```

### In Node.js / Server-Side Rendering (Next.js / Remix / SSR)

In server environments without `window.localStorage`, pass a `MemoryAuthStore`:

```typescript
import NodeStackClient, { MemoryAuthStore } from 'nodestack-client';

const client = new NodeStackClient('http://localhost:8090', {
  authStore: new MemoryAuthStore(),
});
```

---

## Reactive Auth State Listener

Listen to login and logout events across your entire application:

```typescript
client.authStore.onChange((token, record) => {
  console.log('User auth state changed:');
  console.log('Token exists:', !!token);
  console.log('Active user ID:', record?.id);
});
```

---

## Modular v3 Cloud-Plane Namespaces

In v3.0.0, `NodeStackClient` targets `/api/v1/*` and exposes both domain-grouped namespaces and top-level accessors:

```typescript
// IAM & Access Control
await client.iam.auth.login('user@example.com', 'secret');
const users = await client.iam.users.list();
const roles = await client.iam.access.listRoles();

// Datastore & Storage
const posts = await client.datastore.collection('posts').getList(1, 20);
const fileUrl = client.storage.getUrl(posts.items[0], posts.items[0].cover);

// Compute, Workflows, Messaging, Scheduler & Observability
await client.compute.functions.invoke('resize-image', { id: posts.items[0].id });
await client.workflows.flows.execute('order-pipeline', { orderId: 'ord_123' });
await client.messaging.queue('emails').send({ to: 'user@example.com' });
const schedules = await client.scheduler.cron.listSchedules();
const logs = await client.observability.logs.list({ level: 'error' });

// Control Plane (Super-Admin)
const health = await client.controlPlane.health();
const tenants = await client.controlPlane.tenants.getList(1, 50);
const admins = await client.controlPlane.admins.list();
await client.controlPlane.admins.create({
  email: 'ops@nodestack.io',
  password: 'OpsPassword123!',
  displayName: 'Ops Engineer',
});
```

---

## Multi-Application Scoping

When connecting to a NodeStack server with multiple hosted applications, use `client.app(slug)` to scope all queries, file URLs, and realtime streams to a specific application:

```typescript
// Create an app-scoped instance
const shopClient = client.app('shop');

// Automatically sends `x-nodestack-app: shop` header on all requests
const products = await shopClient.collection('products').getList(1, 10);

// File URLs automatically include the app prefix:
// /api/apps/shop/files/products/rec_123/image.png
const url = shopClient.files.getUrl(products.items[0], products.items[0].image);

// Realtime SSE automatically subscribes with ?app=shop
shopClient.collection('orders').subscribe('*', (e) => {
  console.log('Shop order mutation:', e.record);
});
```

For more details on managing applications and architecture, see the [Multi-Application Platform Guide](../core-concepts/multi-application.md).

---

## Backups & Smart Restore (v3.1.0)

Manage incremental-forever backups, S3 offload, compaction, retention GC, GDPR erasures, and smart restore via `client.backups` (or `client.datastore.backups` / `client.controlPlane.backups`):

```typescript
// 1. Create a tenant backup (incremental by default; pass wait: true to await job completion)
const job = await client.backups.create({
  label: 'Before Product Migration',
  targets: ['local', 's3'],
  pin: true,
  wait: true,
});

// 2. List available backups across Local & S3 targets
const list = await client.backups.list({ source: 'all' });
console.log('Available backups:', list.items);

// 3. Compact delta chains or enforce GFS retention GC
await client.backups.compact({ wait: true });
await client.backups.gc({ policy: { keepLast: 7, maxAgeDays: 30 }, wait: true });

// 4. Smart restore a tenant backup (Super-Admin)
await client.backups.restore(list.items[0].id, {
  source: 'local',
  includeFiles: true,
  confirm: true,
});
```

For full details—including host-level Control Plane backups, 3-tier config, and CLI Cold Host DR—see the [Backups & Smart Restore Guide](../core-concepts/backups.md).

---

## Background Queues & Workers

Produce and consume durable background queue messages with `client.queue(name)`:

```typescript
// Access a named queue
const emailQueue = client.queue('transactional-emails');

// 1. Enqueue a message with priority and partition group key
const message = await emailQueue.send({
  to: 'alice@example.com',
  subject: 'Order Confirmation',
  orderId: 'ord_123'
}, {
  groupKey: 'customer:cust_456', // Strict FIFO partition
  priority: 10,
  delaySeconds: 0
});

// 2. Claim and process messages in a worker loop
const jobs = await emailQueue.claim(5);
for (const job of jobs) {
  try {
    // Extend lease heartbeat if needed
    await emailQueue.touch(job.id, job.claimToken);

    // Complete job
    await emailQueue.complete(job.id, { sent: true }, job.claimToken);
  } catch (err: any) {
    // Fail job and trigger automatic backoff retry or DLQ
    await emailQueue.fail(job.id, err.message, job.claimToken);
  }
}
```

For more details, see the [Queues Overview](../queues/overview.md) and [Workers & Functions](../queues/workers-and-functions.md) guides.

---

## Scheduled Jobs & Cron

Manage recurring tasks and on-demand triggers via `client.cron`:

```typescript
// 1. Preview upcoming execution windows
const preview = await client.cron.preview('0 9 * * 1-5', 'America/New_York', 5);

// 2. Create a recurring schedule
const schedule = await client.cron.createSchedule({
  name: 'Daily Lead Sync',
  targetType: 'function',
  targetId: 'sync-leads',
  cronExpression: '0 2 * * *',
  timezone: 'UTC',
  missedRunPolicy: 'catch_up_once',
  payload: { batchSize: 250 },
});

// 3. Trigger manual execution
const run = await client.cron.triggerSchedule(schedule.id);

// 4. Query execution logs
const runs = await client.cron.getRuns({ scheduleId: schedule.id });
```

For more details, see the [Scheduler Overview](../cron/overview.md) and [Managing Scheduled Jobs](../cron/scheduled-jobs.md) guides.
