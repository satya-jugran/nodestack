---
sidebar_position: 8
id: sql-views
title: SQL View Collections
description: Read-only virtual collections backed by validated SELECT/WITH SQL views across SQLite, PostgreSQL, and MSSQL
---

# SQL View Collections

NodeStack supports **SQL View Collections** (`type: 'view'`), allowing you to expose read-only computed tables, joins, and aggregations over the standard REST API, Client SDK, OpenAPI 3.0 specification, and TypeScript `typegen`—with automatic schema inference, AST-level security validation, and dependency protection.

---

## Key Capabilities

* **Cross-Dialect Queries (`options.viewQueries`)**: Define dialect-specific `SELECT` or `WITH` (CTE) queries under `options.viewQueries.sqlite`, `options.viewQueries.postgres`, and `options.viewQueries.mssql`.
* **Automatic Schema Inference & Drift Sync**: `ViewSchemaInferrer` infers field names and types from your SQL query and automatically keeps `SELECT *` wildcard view schemas synchronized when underlying base collections change.
* **AST Security & Auth Privacy**: `ViewQueryValidator` and the `src/schema/view/` analyzer pipeline validate queries before execution:
  * Allows only single-statement `SELECT` or `WITH` queries.
  * Blocks mutating/DDL keywords (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `ATTACH`, `PRAGMA`, `EXEC`, etc.).
  * Blocks restricted system/catalog tables (`_`-prefixed internal tables, `sqlite_*`, `pg_catalog`, `information_schema`, `sys`, etc.) and dangerous functions (`load_extension`, `pg_read_file`, `dblink`, `openrowset`, etc.).
  * Blocks restricted auth columns (`passwordHash`, `tokenKey`, `totpSecret`, `resetToken`, `verificationToken`, etc.), auth wildcard projections (`users.*`), and unmasked auth email exposure.
* **Read-Only Enforcement & Deterministic Pagination**: View collections reject `POST`, `PATCH`, and `DELETE` record mutations while supporting filtering, sorting, and deterministic pagination (including aggregate views without an `id` column).
* **Dry-Run Preview with Rollback Isolation**: Preview SQL queries, inferred columns, schema diffs, and sample rows via the Admin UI **View Designer** or `POST /api/collections/preview-view` inside a rolled-back transaction.
* **Dependency Protection (`force` & `cascade`)**: Renaming or deleting a collection referenced by one or more SQL views is blocked by default unless explicitly confirmed with `force` (and optionally `cascade` to clean up or rewrite dependent views atomically).

---

## Creating a SQL View Collection

### Via REST API

```bash
POST /api/collections
Authorization: Bearer <admin-jwt>
Content-Type: application/json

{
  "name": "product_social_proof",
  "type": "view",
  "listRule": "",
  "viewRule": "",
  "options": {
    "viewQueries": {
      "sqlite": "SELECT p.id, p.name, COUNT(r.id) AS reviewCount, COALESCE(AVG(r.rating), 0) AS avgRating FROM products p LEFT JOIN reviews r ON r.product = p.id GROUP BY p.id, p.name"
    }
  }
}
```

### Previewing a View Before Saving

Use `POST /api/collections/preview-view` (or `/api/apps/:appId/collections/preview-view` for tenant apps) to validate SQL syntax, inspect the inferred `schema` and `schemaDiff`, check `ruleWarnings`, and preview sample `rows`:

```bash
POST /api/collections/preview-view
Authorization: Bearer <admin-jwt>
Content-Type: application/json

{
  "name": "product_social_proof",
  "dialect": "sqlite",
  "limit": 10,
  "viewQueries": {
    "sqlite": "SELECT id, name, price FROM products WHERE price > 0"
  }
}
```

---

## Querying View Records

Once created, a view collection is queried identically to a base collection:

```bash
GET /api/collections/product_social_proof/records?sort=-avgRating&perPage=20
```

In `nodestack-client`:

```typescript
const stats = await client.collection('product_social_proof').getList(1, 20, {
  sort: '-avgRating',
});
```

---

## Dependency Resolution (`force` & `cascade`)

When updating, renaming, or deleting a base collection that is referenced by SQL views, NodeStack checks downstream view dependencies:

* **Default**: Rejects the operation and lists the dependent views.
* **`force=true`**: Proceeds with updating/deleting the target collection while leaving dependent views untouched.
* **`force=true&cascade=true`**: Atomically cascades cleanup (or rewrites view references on rename) across dependent views inside a serialized transaction.

### HTTP / Client SDK

```typescript
// Update or delete with force & cascade via nodestack-client
await client.collections.update('products', { name: 'catalog_items' }, {
  force: true,
  cascade: true,
});

await client.collections.delete('legacy_logs', {
  force: true,
  cascade: true,
});
```

### CLI

```bash
# Rename a collection and cascade-update dependent views
npx @nodestackapp/server collection rename products catalog_items --force --cascade

# Delete a collection and cascade-delete dependent views
npx @nodestackapp/server collection delete legacy_logs --force --cascade
```
