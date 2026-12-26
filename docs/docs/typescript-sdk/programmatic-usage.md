---
sidebar_position: 1
id: programmatic-usage
title: Programmatic Usage
description: Using NodeStack as an embedded framework inside your Node.js app
---

Programmatic Usage

In addition to running as a standalone CLI server, NodeStack is an importable TypeScript framework.

---

## Installation

```bash
npm install @nodestackapp/server
```

---

## Basic Server Setup

Create an `index.ts` file:

```typescript
import { NodeStack } from '@nodestackapp/server';

const app = await NodeStack.create({
  dataDir: './.nodestack/data',
  port: 8090,
  host: '127.0.0.1',
  role: 'all-in-one', // 'all-in-one' | 'control-plane' | 'api-gateway' | 'worker' | 'scheduler'
});

// Start the server
await app.start();

console.log('NodeStack backend running at http://127.0.0.1:8090');
console.log('Admin UI available at http://127.0.0.1:8090/_/');
```

---

## Inversion of Control, Hierarchical DI & Modules (v3.0.0)

NodeStack v3 uses a hierarchical Dependency Injection `Container` with typed `TOKENS`, DAG-ordered `IServiceModule` lifecycles, and pure async persistence:

```typescript
import { NodeStack, TOKENS } from '@nodestackapp/server';

const app = await NodeStack.create({
  dataDir: './.nodestack/data',
  // Register custom DAG-ordered service modules
  modules: [],
  // Customize platform-level bindings before startup
  configureHost: (rootContainer) => {
    // rootContainer.bindInstance(TOKENS.CacheStore, myCustomCacheStore);
  },
  // Customize per-tenant adapters (storage, pubsub, secrets, policy decorators, etc.)
  configureTenant: (tenantContainer, tenantApp) => {
    // Override or decorate tenant-scoped bindings for tenantApp.name
  },
});

// Resolve typed host services from the root container
const config = app.container.get(TOKENS.ConfigService);
const db = app.db;

// Execute pure async SQL queries against the active driver (SQLite / PostgreSQL / MSSQL)
const row = await db.get<{ count: number }>('SELECT COUNT(*) as count FROM _users');
console.log('Total registered IAM users:', row?.count ?? 0);
```

---

## Direct SQL Driver & Dialect Exports (v3.1.0)

`@nodestackapp/server` directly exports its async database drivers, SQL dialects, and driver registry for custom tooling, plugins, or embedded database workflows:

```typescript
import {
  NodeSqliteDriver,
  PostgresDriver,
  PostgresDialect,
  MssqlDriver,
  MssqlDialect,
  DriverRegistry,
  type IDatabaseDriver,
  type TransactionOptions,
} from '@nodestackapp/server';
```

---

## Graceful Shutdown

NodeStack handles termination signals (`SIGINT`, `SIGTERM`) automatically, flushing SQLite WAL logs and closing open SSE connections cleanly:

```typescript
// Manual shutdown if needed
await app.stop();
```
