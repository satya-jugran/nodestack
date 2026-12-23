import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { JSDOM } from 'jsdom';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { runCli } from '../src/cli/cli';
import { ConfigService } from '../src/kernel/config/ConfigService';
import { AppError } from '../src/kernel/errors/AppError';
import { DatabaseService } from '../src/modules/datastore/database/DatabaseService';
import { SchemaService } from '../src/modules/datastore/schema/SchemaService';
import { FtsService } from '../src/modules/datastore/records/FtsService';
import { RecordService } from '../src/modules/datastore/records/RecordService';
import { RuleEngine } from '../src/modules/datastore/rules/RuleEngine';
import { EventBus } from '../src/kernel/events/EventBus';
import { RealtimeService } from '../src/modules/messaging/realtime/RealtimeService';
import { ViewQueryValidator } from '../src/modules/datastore/schema/ViewQueryValidator';
import { ViewSchemaInferrer } from '../src/modules/datastore/schema/ViewSchemaInferrer';
import { OpenApiGenerator } from '../src/modules/datastore/schema/OpenApiGenerator';
import { NodeSqliteDriver } from '../src/modules/datastore/database/drivers/NodeSqliteDriver';
import { PostgresDriver } from '../src/modules/datastore/database/drivers/PostgresDriver';
import { PostgresDialect } from '../src/modules/datastore/database/dialects/PostgresDialect';
import { DatabaseMigrationService } from '../src/modules/datastore/database/migration/DatabaseMigrationService';
import { SystemMigrations } from '../src/modules/datastore/database/migrations/SystemMigrations';
import { LogicalSnapshotDriver } from '../src/modules/datastore/snapshots/drivers/LogicalSnapshotDriver';
import { AdminUIBundler } from '../src/gateway/admin/AdminUIBundler';
import { NodeStackClient, ClientResponseError, MemoryAuthStore } from '../packages/client/src';

describe('SQL View Dependency Validation, Force & Cascade', () => {
  describe('ViewQueryValidator dependency & SQL rewrite helpers', () => {
    it('extracts referenced collections across JOINs/subqueries while ignoring CTEs, strings, and comments', () => {
      const known = ['orders', 'customers', 'products', 'cte_temp', 'other_view'];
      const sql = `
        -- FROM other_view inside comment should be ignored
        WITH cte_temp AS (
          SELECT c.id, c.name FROM "customers" c
        )
        SELECT o.id, ct.name, 'FROM products' AS literal_text
        FROM orders o
        LEFT JOIN cte_temp ct ON ct.id = o.customerId
      `;

      const refs = ViewQueryValidator.extractReferencedCollections(sql, known);
      expect(refs).toEqual(expect.arrayContaining(['customers', 'orders']));
      expect(refs).not.toContain('cte_temp');
      expect(refs).not.toContain('products');
      expect(refs).not.toContain('other_view');

      // Case-insensitive normalization must apply to Set inputs just like arrays
      const mixedCaseSetRefs = ViewQueryValidator.extractReferencedCollections(
        sql,
        new Set(['Orders', 'Customers', 'Products'])
      );
      expect(mixedCaseSetRefs).toEqual(expect.arrayContaining(['customers', 'orders']));
      expect(mixedCaseSetRefs).not.toContain('products');
    });

    it('rewrites collection references across SQL dialects while preserving aliases, CTEs, and strings', () => {
      const sqliteSql = `SELECT id, 'orders' AS src FROM "orders" WHERE status = 'paid'`;
      expect(ViewQueryValidator.rewriteCollectionReference(sqliteSql, 'orders', 'sales_orders')).toBe(
        `SELECT id, 'orders' AS src FROM "sales_orders" WHERE status = 'paid'`
      );

      const mssqlSql = `SELECT o.id FROM [orders] o JOIN [items] i ON i.orderId = o.id`;
      expect(ViewQueryValidator.rewriteCollectionReference(mssqlSql, 'orders', 'sales_orders')).toBe(
        `SELECT o.id FROM [sales_orders] o JOIN [items] i ON i.orderId = o.id`
      );

      const mysqlOrPgSql = 'SELECT orders.id FROM `orders` -- keep orders in comment';
      const rewritten = ViewQueryValidator.rewriteCollectionReference(mysqlOrPgSql, 'orders', 'sales_orders');
      expect(rewritten).toContain('FROM `sales_orders`');
      expect(rewritten).toContain('-- keep orders in comment');

      const cteSql = `WITH orders AS (SELECT id FROM items) SELECT id FROM orders`;
      expect(ViewQueryValidator.rewriteCollectionReference(cteSql, 'orders', 'sales_orders')).toBe(cteSql);
    });

    it('blocks backtick-quoted wildcards on auth collections while allowing explicit backtick-quoted columns', () => {
      const authCols = new Set(['users']);

      expect(() =>
        ViewQueryValidator.validate('SELECT `u`.* FROM `users` AS `u`', 'sqlite', 'v_users', authCols)
      ).toThrow(/cannot use wildcard 'u\.\*' on auth collection 'users'/i);

      expect(() =>
        ViewQueryValidator.validate('SELECT `users`.* FROM `users`', 'sqlite', 'v_users', authCols)
      ).toThrow(/cannot use wildcard 'users\.\*' on auth collection 'users'/i);

      expect(() =>
        ViewQueryValidator.validate('SELECT * FROM `users`', 'sqlite', 'v_users', authCols)
      ).toThrow(/cannot use wildcard SELECT \*/i);

      expect(() =>
        ViewQueryValidator.validate(
          'SELECT `u`.`id`, `u`.`email` FROM `users` AS `u`',
          'sqlite',
          'v_users',
          authCols
        )
      ).not.toThrow();
    });

    it('detects and rewrites collection references after derived-table/TVF comma-joins and APPLY while preserving $$...$$ literals', () => {
      const known = ['orders', 'customers', 'items'];

      const derivedCommaSql = 'SELECT o.id FROM (SELECT 1 AS x) t, orders o';
      expect(ViewQueryValidator.extractReferencedCollections(derivedCommaSql, known)).toEqual(['orders']);
      expect(ViewQueryValidator.rewriteCollectionReference(derivedCommaSql, 'orders', 'sales_orders')).toBe(
        'SELECT o.id FROM (SELECT 1 AS x) t, sales_orders o'
      );

      const tvfCommaSql = "SELECT o.id, j.value FROM json_each('[]') j, orders o";
      expect(ViewQueryValidator.extractReferencedCollections(tvfCommaSql, known)).toEqual(['orders']);
      expect(ViewQueryValidator.rewriteCollectionReference(tvfCommaSql, 'orders', 'sales_orders')).toBe(
        "SELECT o.id, j.value FROM json_each('[]') j, sales_orders o"
      );

      const applySql = 'SELECT c.id, o.id AS order_id FROM customers c CROSS APPLY orders o OUTER APPLY items i';
      expect(ViewQueryValidator.extractReferencedCollections(applySql, known)).toEqual(
        expect.arrayContaining(['customers', 'orders', 'items'])
      );
      expect(ViewQueryValidator.rewriteCollectionReference(applySql, 'orders', 'sales_orders')).toBe(
        'SELECT c.id, o.id AS order_id FROM customers c CROSS APPLY sales_orders o OUTER APPLY items i'
      );

      const dollarSql = "SELECT $$it's FROM orders$$ AS note, orders.id FROM orders";
      expect(ViewQueryValidator.extractReferencedCollections(dollarSql, known)).toEqual(['orders']);
      expect(ViewQueryValidator.rewriteCollectionReference(dollarSql, 'orders', 'sales_orders')).toBe(
        "SELECT $$it's FROM orders$$ AS note, sales_orders.id FROM sales_orders"
      );
    });

    it('rejects unsafe target collection names in rewriteCollectionReference and quotes leading-digit identifiers', () => {
      const sql = 'SELECT orders.id FROM orders JOIN items ON items.order_id = orders.id';
      for (const unsafeName of [
        'orders v2',
        'orders; DROP TABLE users--',
        'orders_v2 WHERE 1=1',
        'orders-v2',
        'orders" OR "1"="1',
      ]) {
        expect(() => ViewQueryValidator.rewriteCollectionReference(sql, 'orders', unsafeName)).toThrow(
          /alphanumeric characters and underscores/i
        );
      }

      expect(ViewQueryValidator.rewriteCollectionReference(sql, 'orders', '2026_orders')).toBe(
        'SELECT "2026_orders".id FROM "2026_orders" JOIN items ON items.order_id = "2026_orders".id'
      );
      expect(ViewQueryValidator.rewriteCollectionReference('SELECT id FROM "orders"', 'orders', '2026_orders')).toBe(
        'SELECT id FROM "2026_orders"'
      );
    });

    it('extracts PostgreSQL MATERIALIZED / NOT MATERIALIZED CTEs and rewrites comma-joined tables after subqueries and JOINs', () => {
      const matCteSql = `
        WITH RECURSIVE
          orders AS MATERIALIZED (SELECT id FROM items),
          "customers" (id) AS NOT MATERIALIZED (SELECT id FROM users)
        SELECT orders.id, customers.id AS cid
        FROM orders, customers
      `;
      const noString = matCteSql;
      const ctes = ViewQueryValidator.extractCteNames(noString);
      expect(ctes.has('orders')).toBe(true);
      expect(ctes.has('customers')).toBe(true);

      // CTE names must not be treated as physical collections or rewritten
      expect(ViewQueryValidator.extractReferencedCollections(matCteSql, ['orders', 'customers', 'items', 'users'])).toEqual(
        expect.arrayContaining(['items', 'users'])
      );
      expect(ViewQueryValidator.extractReferencedCollections(matCteSql, ['orders', 'customers', 'items', 'users'])).not.toContain('orders');
      expect(ViewQueryValidator.rewriteCollectionReference(matCteSql, 'orders', 'sales_orders')).toBe(matCteSql);

      // Comma-joined tables after subqueries (without alias on old_name) and after JOINs
      expect(
        ViewQueryValidator.rewriteCollectionReference('SELECT * FROM (SELECT 1) sub, old_name', 'old_name', 'new_name')
      ).toBe('SELECT * FROM (SELECT 1) sub, new_name');

      expect(
        ViewQueryValidator.rewriteCollectionReference('SELECT * FROM (SELECT 1) AS sub(a), old_name', 'old_name', 'new_name')
      ).toBe('SELECT * FROM (SELECT 1) AS sub(a), new_name');

      expect(
        ViewQueryValidator.rewriteCollectionReference(
          'SELECT * FROM (SELECT 1) sub JOIN items i ON i.id = sub.id, old_name',
          'old_name',
          'new_name'
        )
      ).toBe('SELECT * FROM (SELECT 1) sub JOIN items i ON i.id = sub.id, new_name');
    });
  });

  describe('SchemaService direct dependency guard & cascade behavior (SQLite)', () => {
    const testDir = path.resolve(__dirname, `../.test_view_deps_schema_${Date.now()}`);
    let db: DatabaseService;
    let fts: FtsService;
    let schema: SchemaService;
    let records: RecordService;

    beforeEach(async () => {
      if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
      fs.mkdirSync(testDir, { recursive: true });

      const config = new ConfigService({ dataDir: testDir });
      db = new DatabaseService(config, new NodeSqliteDriver(':memory:'));
      await db.init();
      fts = new FtsService(db);
      schema = new SchemaService(db, fts);
      const ruleEngine = new RuleEngine();
      const eventBus = new EventBus();
      const realtime = new RealtimeService(ruleEngine, schema);
      records = new RecordService(db, schema, ruleEngine, eventBus, realtime, undefined, fts);

      await schema.createCollection({
        name: 'orders',
        type: 'base',
        schema: [
          { id: 'f1', name: 'customer', type: 'text', required: true },
          { id: 'f2', name: 'total', type: 'number', required: true },
        ],
        listRule: '',
        viewRule: '',
        createRule: '',
        updateRule: '',
        deleteRule: '',
      });

      await records.create('orders', { customer: 'Alice', total: 120 }, { isAdmin: true });
      await records.create('orders', { customer: 'Bob', total: 80 }, { isAdmin: true });

      await schema.createCollection({
        name: 'order_summary',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, customer, total FROM orders',
          },
        },
        listRule: '',
        viewRule: '',
      });

      await schema.createCollection({
        name: 'vip_orders',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, customer, total FROM order_summary WHERE total >= 100',
          },
        },
        listRule: '',
        viewRule: '',
      });
    });

    afterEach(async () => {
      await db.close();
      if (fs.existsSync(testDir)) {
        try {
          fs.rmSync(testDir, { recursive: true, force: true });
        } catch {}
      }
    });

    it('rejects cascade=true without force=true with 400 BadRequestError', async () => {
      await expect(schema.deleteCollection('orders', { force: false, cascade: true })).rejects.toThrow(/requires 'force=true'/);

      await expect(schema.updateCollection('orders', { name: 'orders_v2' }, { force: false, cascade: true })).rejects.toThrow(/requires 'force=true'/);
    });

    it('rejects non-boolean force/cascade strings (e.g. "false") rather than coercing to true', async () => {
      await expect(schema.updateCollection('orders', {
          name: 'orders_v2',
          force: 'false' as any,
          cascade: 'false' as any,
        })).rejects.toThrow(/expected a boolean/);

      await expect(schema.deleteCollection('orders', { force: 'false' as any })).rejects.toThrow(/expected a boolean/);

      expect(await schema.getCollection('orders')).toBeDefined();
      expect(await schema.getCollection('order_summary')).toBeDefined();
    });

    it('blocks delete with ConflictError (409) listing direct and transitive dependents', async () => {
      let caught: any;
      try {
        await schema.deleteCollection('orders');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect(caught.statusCode).toBe(409);
      expect(caught.data).toMatchObject({
        code: 'VIEW_DEPENDENCY_CONFLICT',
        operation: 'delete',
        target: 'orders',
        requiresForce: true,
        supportsCascade: true,
      });
      expect(caught.data.dependentViews).toEqual(['order_summary', 'vip_orders']);
      expect(await schema.getCollection('orders')).toBeDefined();
    });

    it('supports force=true without cascade (deletes target only) and force=true&cascade=true (cleans up all dependents)', async () => {
      // Case A: force=true, cascade=false -> leaves order_summary & vip_orders
      await schema.deleteCollection('orders', { force: true, cascade: false });
      expect(await schema.getCollection('orders')).toBeUndefined();
      expect(await schema.getCollection('order_summary')).toBeDefined();
      expect(await schema.getCollection('vip_orders')).toBeDefined();

      // Rebuild base & dependents for Case B: force=true, cascade=true
      await schema.deleteCollection('vip_orders', { force: true });
      await schema.deleteCollection('order_summary', { force: true });
      await schema.createCollection({
        name: 'orders',
        type: 'base',
        schema: [{ id: 'f1', name: 'customer', type: 'text' }],
      });
      await schema.createCollection({
        name: 'order_summary',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, customer FROM orders' } },
      });
      await schema.createCollection({
        name: 'vip_orders',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, customer FROM order_summary' } },
      });

      await schema.deleteCollection('orders', { force: true, cascade: true });
      expect(await schema.getCollection('orders')).toBeUndefined();
      expect(await schema.getCollection('order_summary')).toBeUndefined();
      expect(await schema.getCollection('vip_orders')).toBeUndefined();

      const remainingSqlViews = await db.all<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'view' AND name IN ('order_summary', 'vip_orders')`
      );
      expect(remainingSqlViews).toHaveLength(0);
    });

    it('blocks rename without force, and with force+cascade renames target, rewrites dependent SQL, and keeps views queryable', async () => {
      // Without force -> 409
      let err409: any;
      try {
        await schema.updateCollection('orders', { name: 'customer_orders' });
      } catch (err) {
        err409 = err;
      }
      expect(err409?.statusCode).toBe(409);
      expect(err409?.data?.operation).toBe('rename');
      expect(err409?.data?.dependentViews).toEqual(['order_summary', 'vip_orders']);

      // With force=true & cascade=true -> rewrites order_summary SQL & keeps vip_orders working
      const renamed = await schema.updateCollection(
        'orders',
        { name: 'customer_orders' },
        { force: true, cascade: true }
      );
      expect(renamed.name).toBe('customer_orders');

      const summary = (await schema.getCollection('order_summary'))!;
      expect(summary.options?.viewQueries?.sqlite).toContain('FROM customer_orders');

      const vipRows = await records.getList('vip_orders', { page: 1, perPage: 10 }, { isAdmin: true });
      expect(vipRows.items).toHaveLength(1);
      expect(vipRows.items[0].customer).toBe('Alice');
    });

    it('blocks any viewQueries modification on a parent view, allows rule-only edits, and refreshes/cleans up dependents on cascade', async () => {
      // Metadata-only (rlsEnabled) update must succeed without force
      const ruleUpdated = await schema.updateCollection('order_summary', { rlsEnabled: true });
      expect(ruleUpdated.rlsEnabled).toBe(true);

      // Modifying SQL (even non-breaking extra column) must trigger 409 without force
      let errModify: any;
      try {
        await schema.updateCollection('order_summary', {
          options: {
            viewQueries: {
              sqlite: 'SELECT id, customer, total, total * 2 AS doubled FROM orders',
            },
          },
        });
      } catch (err) {
        errModify = err;
      }
      expect(errModify?.statusCode).toBe(409);
      expect(errModify?.data?.operation).toBe('modify');
      expect(errModify?.data?.dependentViews).toEqual(['vip_orders']);

      // Now add another dependent view that relies specifically on `total`, and remove `total` from `order_summary`
      // Compatible views should survive; incompatible ones (`vip_orders`) should be cleanly deleted
      await schema.createCollection({
        name: 'customer_directory',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, customer FROM order_summary',
          },
        },
        listRule: '',
        viewRule: '',
      });

      await schema.updateCollection(
        'order_summary',
        {
          options: {
            viewQueries: {
              sqlite: 'SELECT id, customer FROM orders',
            },
          },
        },
        { force: true, cascade: true }
      );

      // Compatible view remains and works
      expect(await schema.getCollection('customer_directory')).toBeDefined();
      const dirRows = await records.getList('customer_directory', { page: 1, perPage: 10 }, { isAdmin: true });
      expect(dirRows.items).toHaveLength(2);

      // Incompatible view (`vip_orders` referenced removed `total`) is completely cleaned up (no stale metadata or SQL view)
      expect(await schema.getCollection('vip_orders')).toBeUndefined();
      const staleSqlViews = await db.all<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'vip_orders'`
      );
      expect(staleSqlViews).toHaveLength(0);
    });

    it('rethrows operational/unexpected errors during cascade replay and rolls back without deleting dependent views', async () => {
      const origInfer = ViewSchemaInferrer.infer.bind(ViewSchemaInferrer);
      const inferSpy = vi.spyOn(ViewSchemaInferrer, 'infer').mockImplementation((params: any) => {
        if (params.viewName === 'vip_orders') {
          const busyErr: any = new Error('SQLITE_BUSY: database is locked');
          busyErr.code = 'ERR_SQLITE_BUSY';
          busyErr.errcode = 5;
          throw busyErr;
        }
        return origInfer(params);
      });

      try {
        await expect(schema.updateCollection(
            'order_summary',
            {
              options: {
                viewQueries: {
                  sqlite: 'SELECT id, customer, total FROM orders WHERE total > 0',
                },
              },
            },
            { force: true, cascade: true }
          )).rejects.toThrow(/SQLITE_BUSY/);

        // Both parent view edit and dependent view must be rolled back intact
        expect((await schema.getCollection('order_summary'))?.options?.viewQueries?.sqlite).toBe(
          'SELECT id, customer, total FROM orders'
        );
        expect(await schema.getCollection('vip_orders')).toBeDefined();
        const vipRows = await records.getList('vip_orders', { page: 1, perPage: 10 }, { isAdmin: true });
        expect(vipRows.items).toHaveLength(1);
      } finally {
        inferSpy.mockRestore();
      }
    });

    it('uses transaction-local driver and carries updated dependent metadata forward in multi-level async cascades', async () => {
      const innerDriver = new NodeSqliteDriver(':memory:');
      const innerDialect = innerDriver.dialect;
      let inTx = false;

      const wrapPrepared = (sql: string) => {
        const stmt = innerDriver.prepare(sql);
        return {
          all: async (...p: any[]) => stmt.all(...p),
          get: async (...p: any[]) => stmt.get(...p),
          run: async (...p: any[]) => stmt.run(...p),
        };
      };

      const asyncTxAwareDriver: any = {
        // Non-sqlite name triggers SchemaService async transaction path while reusing SQLite DDL/queries
        dialect: Object.assign(Object.create(Object.getPrototypeOf(innerDialect)), innerDialect, {
          name: 'mssql',
          getViewColumnsSql: () => ({
            sql: 'SELECT name, type FROM pragma_table_info(?)',
            mapRow: (r: any) => ({ name: r.name, dataType: r.type || '' }),
          }),
        }),
        isOpen: () => innerDriver.isOpen(),
        close: () => innerDriver.close(),
        exec: async (sql: string) => {
          if (inTx) throw new Error('Leaked exec to rootDriver inside active transaction');
          return innerDriver.rawDb.exec(sql);
        },
        prepare: (sql: string) => {
          if (inTx) throw new Error('Leaked prepare to rootDriver inside active transaction');
          return wrapPrepared(sql);
        },
        transaction: async (fn: (tx: any) => Promise<any>) => {
          inTx = true;
          const txDriver = {
            dialect: asyncTxAwareDriver.dialect,
            isOpen: () => innerDriver.isOpen(),
            close: () => innerDriver.close(),
            exec: async (sql: string) => innerDriver.rawDb.exec(sql),
            prepare: (sql: string) => wrapPrepared(sql),
            transaction: async (nested: any) => nested(txDriver),
          };
          try {
            return await innerDriver.transaction(async () => await fn(txDriver));
          } finally {
            inTx = false;
          }
        },
      };

      const asyncConfig = new ConfigService({ dataDir: testDir });
      const asyncDb = new DatabaseService(asyncConfig, asyncTxAwareDriver);
      await asyncDb.init();
      const asyncSchema = new SchemaService(asyncDb);

      await asyncSchema.createCollection({
        name: 'base_items',
        type: 'base',
        schema: [
          { id: 'f1', name: 'label', type: 'text', required: true },
          { id: 'f2', name: 'amount', type: 'number', required: true },
        ],
      });
      await asyncSchema.createCollection({
        name: 'lvl1_items',
        type: 'view',
        options: {
          viewQueries: {
            mssql: 'SELECT id, label, amount FROM base_items',
          },
        },
      });
      await asyncSchema.createCollection({
        name: 'lvl2_items',
        type: 'view',
        options: {
          viewQueries: {
            mssql: 'SELECT id, label, amount FROM lvl1_items WHERE amount > 0',
          },
        },
      });

      const inferSpy = vi.spyOn(ViewSchemaInferrer, 'infer');
      try {
        const renamed = await asyncSchema.updateCollection(
          'base_items',
          { name: 'renamed_items' },
          { force: true, cascade: true }
        );
        expect(renamed.name).toBe('renamed_items');

        const lvl2Call = inferSpy.mock.calls.find(([arg]) => arg?.viewName === 'lvl2_items');
        expect(lvl2Call).toBeDefined();
        const lvl1SeenByLvl2 = lvl2Call![0].existingCollections.find(
          (c: any) => c.name === 'lvl1_items'
        );
        expect(lvl1SeenByLvl2?.options?.viewQueries?.mssql).toContain('renamed_items');
        expect(await asyncSchema.getCollection('lvl2_items')).toBeDefined();
      } finally {
        inferSpy.mockRestore();
        await asyncDb.close();
      }
    });

    it('rejects invalid, underscore-prefixed, and SQL-token names on rename in both sync and async updateCollection', async () => {
      // Sync path (SQLite): base collection & view collection
      await expect(schema.updateCollection('orders', { name: '_orders' })).rejects.toThrow(/cannot start with underscore/i);
      await expect(schema.updateCollection('order_summary', { name: '_summary' })).rejects.toThrow(/cannot start with underscore/i);

      for (const badName of ['orders v2', 'orders; DROP TABLE users--', 'orders-v2', '', '   ']) {
        await expect(schema.updateCollection('orders', { name: badName }, { force: true, cascade: true })).rejects.toThrow(/letters, numbers, and underscores/i);
      }

      // Dependent views remain untouched after rejected rename attempts
      expect(await schema.getCollection('orders')).toBeDefined();
      expect((await schema.getCollection('order_summary'))?.options?.viewQueries?.sqlite).toBe(
        'SELECT id, customer, total FROM orders'
      );

      // System collection update with unchanged name succeeds; renaming or mutating system schema/metadata fails
      const sysCol = await schema.registerSystemCollection({
        name: '_sys_audit',
        type: 'base',
        schema: [{ id: 'f_msg', name: 'msg', type: 'text' }],
      });
      await expect(schema.updateCollection(sysCol.id, { ...sysCol, name: ' _SYS_AUDIT ' })).resolves.toBeDefined();
      await expect(schema.updateCollection(sysCol.id, { name: 'accounts' })).rejects.toThrow(/Cannot rename system collections/i);
      await expect(
        schema.updateCollection(sysCol.id, {
          schema: [
            { id: 'f_msg', name: 'msg', type: 'text' },
            { id: 'f_extra', name: 'extra', type: 'text' },
          ],
        })
      ).rejects.toThrow(/Cannot modify schema of system collection/i);
      await expect(
        schema.updateCollection(sysCol.id, { displayName: 'Modified Audit' })
      ).rejects.toThrow(/Cannot modify display name of system collection/i);
      // Internal plugin/system upgrades via registerSystemCollection can still append new system fields
      const upgradedSysCol = await schema.registerSystemCollection({
        name: '_sys_audit',
        type: 'base',
        schema: [
          { id: 'f_msg', name: 'msg', type: 'text' },
          { id: 'f_level', name: 'level', type: 'text' },
        ],
      });
      expect(upgradedSysCol.schema.map((f) => f.name)).toEqual(['msg', 'level']);

      // Async path (non-sqlite dialect)
      const innerDriver = new NodeSqliteDriver(':memory:');
      const innerDialect = innerDriver.dialect;
      const wrapPrepared = (sql: string) => {
        const stmt = innerDriver.prepare(sql);
        return {
          all: async (...p: any[]) => stmt.all(...p),
          get: async (...p: any[]) => stmt.get(...p),
          run: async (...p: any[]) => stmt.run(...p),
        };
      };
      const asyncDriver: any = {
        dialect: Object.assign(Object.create(Object.getPrototypeOf(innerDialect)), innerDialect, {
          name: 'mssql',
          getViewColumnsSql: () => ({
            sql: 'SELECT name, type FROM pragma_table_info(?)',
            mapRow: (r: any) => ({ name: r.name, dataType: r.type || '' }),
          }),
        }),
        isOpen: () => innerDriver.isOpen(),
        close: () => innerDriver.close(),
        exec: async (sql: string) => innerDriver.rawDb.exec(sql),
        prepare: (sql: string) => wrapPrepared(sql),
        transaction: async (fn: (tx: any) => Promise<any>) => innerDriver.transaction(async () => await fn(asyncDriver)),
      };
      const asyncDb = new DatabaseService(new ConfigService({ dataDir: testDir }), asyncDriver);
      await asyncDb.init();
      const asyncSchema = new SchemaService(asyncDb);
      try {
        await asyncSchema.createCollection({
          name: 'async_orders',
          type: 'base',
          schema: [{ id: 'f1', name: 'title', type: 'text' }],
        });
        await asyncSchema.createCollection({
          name: 'async_orders_view',
          type: 'view',
          options: { viewQueries: { mssql: 'SELECT id, title FROM async_orders' } },
        });

        await expect(asyncSchema.updateCollection('async_orders', { name: '_async_orders' })).rejects.toThrow(
          /cannot start with underscore/i
        );
        await expect(asyncSchema.updateCollection('async_orders_view', { name: '_async_view' })).rejects.toThrow(
          /cannot start with underscore/i
        );
        await expect(
          asyncSchema.updateCollection(
            'async_orders',
            { name: 'async_orders UNION SELECT 1' },
            { force: true, cascade: true }
          )
        ).rejects.toThrow(/letters, numbers, and underscores/i);
        await expect(asyncSchema.updateCollection('async_orders', { name: '   ' })).rejects.toThrow(
          /letters, numbers, and underscores/i
        );

        const unchangedView = await asyncSchema.getCollection('async_orders_view');
        expect(unchangedView?.options?.viewQueries?.mssql).toBe('SELECT id, title FROM async_orders');
      } finally {
        await asyncDb.close();
      }
    });

    it('preserves dependent view schema overrides and custom options across sync and async cascade replays', async () => {
      // 1. Sync cascade replay (SQLite)
      await schema.createCollection({
        name: 'events',
        type: 'base',
        schema: [
          { id: 'f_meta', name: 'meta', type: 'text' },
          { id: 'f_kind', name: 'kind', type: 'text' },
          { id: 'f_url', name: 'source_url', type: 'text' },
          { id: 'f_note', name: 'secret_note', type: 'text' },
        ],
      });
      await schema.createCollection({
        name: 'events_view',
        type: 'view',
        options: {
          customSyncOpt: 'keep-sync',
          viewQueries: {
            sqlite: 'SELECT id, meta, kind, source_url, secret_note FROM events',
          },
        },
        schema: [
          { id: 'dep_meta', name: 'meta', type: 'json' },
          { id: 'dep_kind', name: 'kind', type: 'select', options: { values: ['click', 'view'] } },
          { id: 'dep_url', name: 'source_url', type: 'url' },
          { id: 'dep_note', name: 'secret_note', type: 'text', options: { hidden: true } },
        ],
      });
      await schema.createCollection({
        name: 'events_wildcard_view',
        type: 'view',
        options: {
          viewQueries: { sqlite: 'SELECT * FROM events_view' },
        },
        schema: [
          { id: 'wild_meta', name: 'meta', type: 'json', options: { hidden: true } },
        ],
      });

      await schema.updateCollection(
        'events',
        { name: 'tracked_events' },
        { force: true, cascade: true }
      );

      const replayedSync = (await schema.getCollection('events_view'))!;
      expect(replayedSync.options?.customSyncOpt).toBe('keep-sync');
      expect(replayedSync.options?.viewQueries?.sqlite).toContain('FROM tracked_events');
      expect(replayedSync.schema.find((f) => f.name === 'meta')).toMatchObject({
        id: 'dep_meta',
        type: 'json',
      });
      expect(replayedSync.schema.find((f) => f.name === 'kind')).toMatchObject({
        id: 'dep_kind',
        type: 'select',
        options: { values: ['click', 'view'] },
      });
      expect(replayedSync.schema.find((f) => f.name === 'source_url')).toMatchObject({
        id: 'dep_url',
        type: 'url',
      });
      expect(replayedSync.schema.find((f) => f.name === 'secret_note')).toMatchObject({
        id: 'dep_note',
        options: { hidden: true },
      });

      // Dropping secret_note from events_view with force+cascade keeps events_wildcard_view alive and preserves meta override
      await schema.updateCollection(
        'events_view',
        {
          options: {
            ...replayedSync.options,
            viewQueries: { sqlite: 'SELECT id, meta, kind, source_url FROM tracked_events' },
          },
        },
        { force: true, cascade: true }
      );
      const wildcardAfterDrop = (await schema.getCollection('events_wildcard_view'))!;
      expect(wildcardAfterDrop).toBeDefined();
      expect(wildcardAfterDrop.schema.map((f) => f.name)).toEqual(['id', 'meta', 'kind', 'source_url']);
      expect(wildcardAfterDrop.schema.find((f) => f.name === 'meta')).toMatchObject({
        id: 'wild_meta',
        type: 'json',
        options: { hidden: true },
      });

      // 2. Async cascade replay
      const innerDriver = new NodeSqliteDriver(':memory:');
      const innerDialect = innerDriver.dialect;
      const wrapPrepared = (sql: string) => {
        const stmt = innerDriver.prepare(sql);
        return {
          all: async (...p: any[]) => stmt.all(...p),
          get: async (...p: any[]) => stmt.get(...p),
          run: async (...p: any[]) => stmt.run(...p),
        };
      };
      const asyncDriver: any = {
        dialect: Object.assign(Object.create(Object.getPrototypeOf(innerDialect)), innerDialect, {
          name: 'mssql',
          getViewColumnsSql: () => ({
            sql: 'SELECT name, type FROM pragma_table_info(?)',
            mapRow: (r: any) => ({ name: r.name, dataType: r.type || '' }),
          }),
        }),
        isOpen: () => innerDriver.isOpen(),
        close: () => innerDriver.close(),
        exec: async (sql: string) => innerDriver.rawDb.exec(sql),
        prepare: (sql: string) => wrapPrepared(sql),
        transaction: async (fn: (tx: any) => Promise<any>) =>
          innerDriver.transaction(async () => await fn(asyncDriver)),
      };
      const asyncDb = new DatabaseService(new ConfigService({ dataDir: testDir }), asyncDriver);
      await asyncDb.init();
      const asyncSchema = new SchemaService(asyncDb);

      try {
        await asyncSchema.createCollection({
          name: 'async_src',
          type: 'base',
          schema: [
            { id: 'a1', name: 'payload', type: 'text' },
            { id: 'a2', name: 'tier', type: 'text' },
            { id: 'a3', name: 'docs_url', type: 'text' },
          ],
        });
        await asyncSchema.createCollection({
          name: 'async_dep',
          type: 'view',
          options: {
            customAsyncOpt: { badge: 'beta' },
            viewQueries: { mssql: 'SELECT id, payload, tier, docs_url FROM async_src' },
          },
          schema: [
            { id: 'ad_payload', name: 'payload', type: 'json', options: { hidden: true } },
            { id: 'ad_tier', name: 'tier', type: 'select', options: { values: ['free', 'pro'] } },
            { id: 'ad_url', name: 'docs_url', type: 'url' },
          ],
        });

        await asyncSchema.updateCollection(
          'async_src',
          { name: 'async_src_v2' },
          { force: true, cascade: true }
        );

        const replayedAsync = (await asyncSchema.getCollection('async_dep'))!;
        expect(replayedAsync.options?.customAsyncOpt).toEqual({ badge: 'beta' });
        expect(replayedAsync.options?.viewQueries?.mssql).toContain('FROM async_src_v2');
        expect(replayedAsync.schema.find((f) => f.name === 'payload')).toMatchObject({
          id: 'ad_payload',
          type: 'json',
          options: { hidden: true },
        });
        expect(replayedAsync.schema.find((f) => f.name === 'tier')).toMatchObject({
          id: 'ad_tier',
          type: 'select',
          options: { values: ['free', 'pro'] },
        });
        expect(replayedAsync.schema.find((f) => f.name === 'docs_url')).toMatchObject({
          id: 'ad_url',
          type: 'url',
        });
      } finally {
        await asyncDb.close();
      }
    });
  });

  describe('HTTP API, OpenAPI & Client SDK integration', () => {
    const testDir = path.resolve(__dirname, `../.test_view_deps_http_${Date.now()}`);
    const port = 8288;
    let server: NodeStack;
    let client: NodeStackClient;

    beforeAll(async () => {
      if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
      server = await NodeStack.create({ dataDir: testDir, port, appName: 'View Dep Test', enableTransitionalLegacyRoutes: true });
      await server.start(port);

      client = new NodeStackClient(`http://127.0.0.1:${port}`, {
        authStore: new MemoryAuthStore(),
      });
      await client.admins.createInitial('admin@nodestack.test', 'password1234');

      await client.collections.create({
        name: 'items',
        type: 'base',
        schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
        listRule: '',
        viewRule: '',
      });
      await client.collections.create({
        name: 'item_titles',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, title FROM items' } },
        listRule: '',
        viewRule: '',
      });
    }, 30000);

    afterAll(async () => {
      await server.stop();
      if (fs.existsSync(testDir)) {
        try {
          fs.rmSync(testDir, { recursive: true, force: true });
        } catch {}
      }
    });

    it('exposes force, cascade, 400, and 409 in OpenAPI spec', async () => {
      const spec = OpenApiGenerator.generateFromCollections(await server.schema.getAllCollections(), { title: 'Test', includeLegacyPaths: true });
      const colPath = spec.paths['/api/collections/{collection}'];
      expect(colPath.patch.parameters.map((p: any) => p.name)).toEqual(
        expect.arrayContaining(['force', 'cascade'])
      );
      expect(colPath.delete.parameters.map((p: any) => p.name)).toEqual(
        expect.arrayContaining(['force', 'cascade'])
      );
      expect(colPath.patch.responses['400']).toBeDefined();
      expect(colPath.patch.responses['409']).toBeDefined();
      expect(colPath.delete.responses['400']).toBeDefined();
      expect(colPath.delete.responses['409']).toBeDefined();
    });

    it('rejects cascade=true without force=true with 400 via SDK', async () => {
      await expect(
        client.collections.delete('items', { cascade: true })
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        client.collections.update('items', { name: 'items_v2' }, { cascade: true })
      ).rejects.toMatchObject({ status: 400 });
    });

    it('returns 409 without deleting collection files, then cascades rename & delete via SDK', async () => {
      // Create a dummy asset directory for `items` to verify 409 does not wipe storage files!
      const itemsCol = (await server.schema.getCollection('items'))!;
      const colStorageDir = path.join(testDir, 'storage', itemsCol.id);
      fs.mkdirSync(colStorageDir, { recursive: true });
      fs.writeFileSync(path.join(colStorageDir, 'keep.txt'), 'still here');

      // 1. Delete without force -> 409 and file preserved
      let delErr: any;
      try {
        await client.collections.delete('items');
      } catch (err) {
        delErr = err;
      }
      expect(delErr).toBeInstanceOf(ClientResponseError);
      expect(delErr.status).toBe(409);
      const conflictDetails = (delErr.details ?? delErr.data?.data) as any;
      expect(conflictDetails?.code).toBe('VIEW_DEPENDENCY_CONFLICT');
      expect(conflictDetails?.dependentViews).toEqual(['item_titles']);
      expect(fs.existsSync(path.join(colStorageDir, 'keep.txt'))).toBe(true);

      // 2. Reject non-boolean body/query force & cascade values (e.g. "false" string) rather than coercing to true
      await expect(
        client.collections.update('items', {
          name: 'catalog_items',
          force: 'false' as any,
          cascade: 'false' as any,
        })
      ).rejects.toMatchObject({ status: 400 });

      const badQueryRes = await fetch(`http://127.0.0.1:${port}/api/collections/items?force=notabool`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${client.authStore.token}`,
        },
        body: JSON.stringify({ name: 'catalog_items' }),
      });
      expect(badQueryRes.status).toBe(400);

      const falseQueryRes = await fetch(`http://127.0.0.1:${port}/api/collections/items?force=false&cascade=false`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${client.authStore.token}`,
        },
        body: JSON.stringify({ name: 'catalog_items' }),
      });
      expect(falseQueryRes.status).toBe(409);

      // 3. Rename without force -> 409
      await expect(
        client.collections.update('items', { name: 'catalog_items' })
      ).rejects.toMatchObject({ status: 409 });

      // 3. Rename with force + cascade -> rewrites view SQL
      const renamed = await client.collections.update(
        'items',
        { name: 'catalog_items' },
        { force: true, cascade: true }
      );
      expect(renamed.name).toBe('catalog_items');
      const viewCol = await client.collections.getOne('item_titles');
      expect(viewCol.options?.viewQueries?.sqlite).toContain('FROM catalog_items');

      // 4. Delete with force + cascade -> deletes both target and view
      await client.collections.delete('catalog_items', { force: true, cascade: true });
      const cols = await client.collections.getList();
      expect(cols.some((c) => c.name === 'catalog_items')).toBe(false);
      expect(cols.some((c) => c.name === 'item_titles')).toBe(false);
    });

    it('rejects underscore-prefixed and SQL-token collection renames over HTTP PATCH with 400', async () => {
      await client.collections.create({
        name: 'http_orders',
        type: 'base',
        schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
      });
      await client.collections.create({
        name: 'http_orders_view',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, title FROM http_orders' } },
      });

      await expect(client.collections.update('http_orders', { name: '_http_orders' })).rejects.toMatchObject({
        status: 400,
      });
      await expect(client.collections.update('http_orders_view', { name: '_http_view' })).rejects.toMatchObject({
        status: 400,
      });
      await expect(
        client.collections.update(
          'http_orders',
          { name: 'http_orders; DROP TABLE users--' },
          { force: true, cascade: true }
        )
      ).rejects.toMatchObject({ status: 400 });

      // Ensure collection remains intact and deletable
      await client.collections.delete('http_orders', { force: true, cascade: true });
    });

    it('serializes dependency check, file cleanup, and schema drop against concurrent view creation', async () => {
      await client.collections.create({
        name: 'concurrent_base',
        type: 'base',
        schema: [{ id: 'f_name', name: 'name', type: 'text', required: true }],
      });
      const col = (await server.schema.getCollection('concurrent_base'))!;
      const colStorageDir = path.join(testDir, 'storage', col.id);
      fs.mkdirSync(colStorageDir, { recursive: true });
      fs.writeFileSync(path.join(colStorageDir, 'asset.txt'), 'payload');

      const origDeleteFiles = server.files.deleteCollectionFiles.bind(server.files);
      let notifyBeforeDropEntered!: () => void;
      const beforeDropEntered = new Promise<void>((r) => {
        notifyBeforeDropEntered = r;
      });
      let releaseBeforeDrop!: () => void;
      const beforeDropGate = new Promise<void>((r) => {
        releaseBeforeDrop = r;
      });

      (server.files as any).deleteCollectionFiles = async (colId: string) => {
        if (colId === col.id) {
          notifyBeforeDropEntered();
          await beforeDropGate;
        }
        return origDeleteFiles(colId);
      };

      try {
        // Start DELETE while no dependent views exist
        const deletePromise = client.collections.delete('concurrent_base');
        await beforeDropEntered;

        // Launch a concurrent POST trying to create a dependent SQL view while file deletion is in flight
        const createViewPromise = client.collections
          .create({
            name: 'late_view',
            type: 'view',
            options: { viewQueries: { sqlite: 'SELECT id, name FROM concurrent_base' } },
          })
          .then(
            () => ({ ok: true as const }),
            (err) => ({ ok: false as const, status: err?.status })
          );

        // Give the event loop a tick, then allow file cleanup + schema drop to finish
        await new Promise((r) => setTimeout(r, 20));
        releaseBeforeDrop();

        await expect(deletePromise).resolves.toBe(true);
        const viewCreateResult = await createViewPromise;
        // Concurrent view creation must run AFTER deletion finishes and therefore fail validation cleanly
        expect(viewCreateResult.ok).toBe(false);
        expect(await server.schema.getCollection('concurrent_base')).toBeUndefined();
      } finally {
        (server.files as any).deleteCollectionFiles = origDeleteFiles;
      }
    });
  });

  describe('CLI collection rename & delete dependency flags', () => {
    const cliDir = path.resolve(__dirname, `../.test_view_deps_cli_${Date.now()}`);

    beforeEach(async () => {
      if (fs.existsSync(cliDir)) fs.rmSync(cliDir, { recursive: true, force: true });
      const app = await NodeStack.create({ dataDir: cliDir });
      await app.schema.createCollection({
        name: 'tasks',
        type: 'base',
        schema: [{ id: 'f1', name: 'title', type: 'text', required: true }],
      });
      await app.schema.createCollection({
        name: 'open_tasks',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, title FROM tasks' } },
      });
      app.close();
    });

    afterEach(() => {
      if (fs.existsSync(cliDir)) {
        try {
          fs.rmSync(cliDir, { recursive: true, force: true });
        } catch {}
      }
    });

    it('blocks collection rename without --force, fails on --cascade alone, and succeeds with --force --cascade', async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      const origLog = console.log;
      const origError = console.error;
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as any);
      console.log = (...args: any[]) => logs.push(args.join(' '));
      console.error = (...args: any[]) => errors.push(args.join(' '));

      try {
        // Rename blocked without --force
        await expect(
          runCli(['node', 'nodestack', 'collection', 'rename', 'tasks', 'work_items', '-d', cliDir])
        ).rejects.toThrow('process.exit(1)');
        expect(errors.join('\n')).toContain("Cannot rename 'tasks'");

        // --cascade without --force rejected
        errors.length = 0;
        await expect(
          runCli(['node', 'nodestack', 'collection', 'rename', 'tasks', 'work_items', '--cascade', '-d', cliDir])
        ).rejects.toThrow('process.exit(1)');
        expect(errors.join('\n')).toContain("Option '--cascade' requires '--force'");

        // --force --cascade renames table and rewrites view SQL
        await runCli([
          'node',
          'nodestack',
          'collection',
          'rename',
          'tasks',
          'work_items',
          '--force',
          '--cascade',
          '-d',
          cliDir,
        ]);
        expect(logs.join('\n')).toContain("Collection 'tasks' renamed to 'work_items'!");

        const appCheck = await NodeStack.create({ dataDir: cliDir });
        expect(await appCheck.schema.getCollection('tasks')).toBeUndefined();
        expect(await appCheck.schema.getCollection('work_items')).toBeDefined();
        expect((await appCheck.schema.getCollection('open_tasks'))?.options?.viewQueries?.sqlite).toContain(
          'FROM work_items'
        );
        await appCheck.close();
      } finally {
        console.log = origLog;
        console.error = origError;
        exitSpy.mockRestore();
      }
    }, 20000);
  });

  describe('Admin UI dependency confirmation popups & cascade checkbox (JSDOM)', () => {
    const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');

    async function createUiDom(fetchMock: any) {
      const bundledHtml = AdminUIBundler.bundle(uiDir);
      const dom = new JSDOM(bundledHtml, {
        runScripts: 'dangerously',
        url: 'http://127.0.0.1:8090/_/',
      });
      const win = dom.window as any;
      win.state.token = 'test-token';
      win.fetch = async (url: string, init?: any) => {
        if (typeof url === 'string' && url.includes('/api/admins/has-admins')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ hasAdmins: true }),
            text: async () => '{"hasAdmins":true}',
          };
        }
        if (typeof url === 'string' && url.includes('/api/admins/me')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ id: 'admin1', email: 'admin@test.io' }),
            text: async () => '{"id":"admin1","email":"admin@test.io"}',
          };
        }
        if (typeof url === 'string' && url === '/api/apps') {
          return {
            ok: true,
            status: 200,
            json: async () => [],
            text: async () => '[]',
          };
        }
        return fetchMock(url, init);
      };
      // Wait for DOMContentLoaded init() bootstrap to settle so it never races with modal tests
      await new Promise((r) => setTimeout(r, 25));
      return { win, doc: win.document as Document };
    }

    it('renders inline dependency warning and cascade checkbox in Delete Collection modal on 409 and retries with force/cascade', async () => {
      const calls: Array<{ url: string; method: string }> = [];
      const fetchMock = vi.fn(async (url: string, init?: any) => {
        const method = init?.method || 'GET';
        calls.push({ url, method });

        if (url.endsWith('/collections') && method === 'GET') {
          return { ok: true, status: 200, json: async () => [], text: async () => '[]' };
        }
        if (url.endsWith('/collections/orders') && method === 'DELETE') {
          const payload = {
            error: {
              statusCode: 409,
              code: 'CONFLICT',
              message: "Cannot delete 'orders' because views depend on it.",
              details: {
                code: 'VIEW_DEPENDENCY_CONFLICT',
                operation: 'delete',
                target: 'orders',
                dependentViews: ['order_summary', 'vip_orders'],
                requiresForce: true,
                supportsCascade: true,
              },
            },
          };
          return { ok: false, status: 409, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.endsWith('/collections/orders?force=true&cascade=true') && method === 'DELETE') {
          return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
      });

      const { win, doc } = await createUiDom(fetchMock);
      win.state.collections = [{ name: 'orders', type: 'base', schema: [] }];
      win.openDeleteCollectionModal('orders');

      const input = doc.getElementById('confirm-delete-col-input') as HTMLInputElement;
      const btn = doc.getElementById('btn-confirm-delete-col') as HTMLButtonElement;
      input.value = 'orders';
      input.dispatchEvent(new win.Event('input'));
      expect(btn.disabled).toBe(false);

      // First delete attempt -> triggers 409 and renders dependency warning + unchecked checkbox
      await win.submitDeleteCollection('orders');

      const warning = doc.getElementById('delete-col-dep-warning');
      expect(warning).toBeTruthy();
      expect(warning?.textContent).toContain('order_summary');
      expect(warning?.textContent).toContain('vip_orders');

      const checkbox = doc.getElementById('confirm-delete-cascade-views') as HTMLInputElement;
      expect(checkbox).toBeTruthy();
      expect(checkbox.checked).toBe(false);

      const forceBtn = doc.getElementById('btn-confirm-delete-col') as HTMLButtonElement;
      expect(forceBtn.textContent?.trim()).toBe('Force Delete');
      expect(forceBtn.disabled).toBe(false);

      // Check cascade and click Force Delete
      checkbox.checked = true;
      forceBtn.click();
      await new Promise((r) => setTimeout(r, 20));

      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/collections/orders?force=true&cascade=true'))).toBe(
        true
      );
    });

    it('opens dependency confirmation modal from saveSchemaChanges on 409 and retries PATCH with force=true (&cascade=true)', async () => {
      const calls: Array<{ url: string; method: string }> = [];
      const fetchMock = vi.fn(async (url: string, init?: any) => {
        const method = init?.method || 'GET';
        calls.push({ url, method });

        if (url.endsWith('/collections') && method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => [{ name: 'orders_renamed', type: 'base', schema: [] }],
            text: async () => '[]',
          };
        }
        if (url.endsWith('/collections/orders') && method === 'PATCH') {
          const payload = {
            error: {
              statusCode: 409,
              code: 'CONFLICT',
              message: 'Dependent views exist',
              details: {
                code: 'VIEW_DEPENDENCY_CONFLICT',
                operation: 'rename',
                target: 'orders',
                dependentViews: ['order_summary'],
                requiresForce: true,
                supportsCascade: true,
              },
            },
          };
          return { ok: false, status: 409, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.endsWith('/collections/orders?force=true&cascade=true') && method === 'PATCH') {
          const updated = { name: 'orders_renamed', type: 'base', schema: [] };
          return { ok: true, status: 200, json: async () => updated, text: async () => JSON.stringify(updated) };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
      });

      const { win, doc } = await createUiDom(fetchMock);
      win.state.activeCollection = {
        name: 'orders',
        type: 'base',
        schema: [],
        listRule: '',
        viewRule: '',
        createRule: '',
        updateRule: '',
        deleteRule: '',
      };
      // Render schema view elements so saveSchemaChanges can read inputs
      const mainEl = doc.getElementById('main-view') || doc.body;
      const nameInput = doc.createElement('input');
      nameInput.id = 'schema-col-name';
      nameInput.value = 'orders_renamed';
      mainEl.appendChild(nameInput);

      // Mock rule helper if needed or ensure defaults return ''
      win.getRuleValueToSave = () => '';
      win.selectCollection = vi.fn();

      await win.saveSchemaChanges();

      const cascadeCb = doc.getElementById('confirm-patch-cascade-views') as HTMLInputElement;
      const proceedBtn = doc.getElementById('btn-confirm-view-dep-proceed') as HTMLButtonElement;
      expect(cascadeCb).toBeTruthy();
      expect(cascadeCb.checked).toBe(false);
      expect(doc.getElementById('modal-root')?.textContent).toContain('order_summary');

      cascadeCb.checked = true;
      proceedBtn.click();
      await new Promise((r) => setTimeout(r, 20));

      expect(
        calls.some(
          (c) => c.method === 'PATCH' && c.url.endsWith('/collections/orders?force=true&cascade=true')
        )
      ).toBe(true);
    });

    it('opens dependency confirmation modal from saveViewDesigner edit on 409 and supports force-without-cascade', async () => {
      const calls: Array<{ url: string; method: string }> = [];
      const fetchMock = vi.fn(async (url: string, init?: any) => {
        const method = init?.method || 'GET';
        calls.push({ url, method });

        if (url.endsWith('/collections') && method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => [{ name: 'parent_view', type: 'view', schema: [] }],
            text: async () => '[]',
          };
        }
        if (url.endsWith('/collections/parent_view') && method === 'PATCH') {
          const payload = {
            error: {
              statusCode: 409,
              code: 'CONFLICT',
              message: 'Dependent views exist',
              details: {
                code: 'VIEW_DEPENDENCY_CONFLICT',
                operation: 'modify',
                target: 'parent_view',
                dependentViews: ['child_view'],
                requiresForce: true,
                supportsCascade: true,
              },
            },
          };
          return { ok: false, status: 409, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        if (url.endsWith('/collections/parent_view?force=true') && method === 'PATCH') {
          const saved = { name: 'parent_view', type: 'view', schema: [] };
          return { ok: true, status: 200, json: async () => saved, text: async () => JSON.stringify(saved) };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
      });

      const { win, doc } = await createUiDom(fetchMock);
      win.selectCollection = vi.fn();
      win.viewDesignerState.mode = 'edit';
      win.viewDesignerState.originalName = 'parent_view';
      win.viewDesignerState.name = 'parent_view';
      win.viewDesignerState.activeDialect = 'sqlite';
      win.viewDesignerState.viewQueries = {
        sqlite: 'SELECT id, title FROM items',
        postgres: '',
        mssql: '',
      };

      const nameInput = doc.createElement('input');
      nameInput.id = 'vd-view-name';
      nameInput.value = 'parent_view';
      doc.body.appendChild(nameInput);

      await win.saveViewDesigner();

      const cascadeCb = doc.getElementById('confirm-patch-cascade-views') as HTMLInputElement;
      const proceedBtn = doc.getElementById('btn-confirm-view-dep-proceed') as HTMLButtonElement;
      expect(cascadeCb).toBeTruthy();
      expect(cascadeCb.checked).toBe(false);

      // Leave cascade unchecked -> sends ?force=true without cascade=true
      proceedBtn.click();
      await new Promise((r) => setTimeout(r, 20));

      expect(
        calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/collections/parent_view?force=true'))
      ).toBe(true);
    });

    it('preserves existing col.options keys when saving an edited view in View Designer without leaking to create mode', async () => {
      const sentBodies: Array<{ url: string; method: string; body: any }> = [];
      const existingCol = {
        id: 'v_custom',
        name: 'custom_opts_view',
        type: 'view',
        schema: [{ id: 'id', name: 'id', type: 'text', required: true }],
        options: {
          customKey: 'preserve-me',
          nestedMeta: { owner: 'bi', refreshSec: 60 },
          viewQueries: {
            sqlite: 'SELECT id FROM items',
            postgres: 'SELECT id FROM items',
          },
        },
      };

      const fetchMock = vi.fn(async (url: string, init?: any) => {
        const method = init?.method || 'GET';
        if (init?.body) {
          sentBodies.push({ url, method, body: JSON.parse(init.body) });
        }
        if (url.endsWith('/collections') && method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => [existingCol],
            text: async () => JSON.stringify([existingCol]),
          };
        }
        if (url.endsWith('/collections/custom_opts_view') && method === 'PATCH') {
          const parsed = JSON.parse(init.body);
          const saved = { ...existingCol, name: parsed.name, options: parsed.options };
          return { ok: true, status: 200, json: async () => saved, text: async () => JSON.stringify(saved) };
        }
        if (url.endsWith('/collections') && method === 'POST') {
          const parsed = JSON.parse(init.body);
          const saved = { id: 'v_new', name: parsed.name, type: 'view', schema: [], options: parsed.options };
          return { ok: true, status: 201, json: async () => saved, text: async () => JSON.stringify(saved) };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
      });

      const { win, doc } = await createUiDom(fetchMock);
      win.selectCollection = vi.fn();
      win.state.collections = [existingCol];

      win.openViewDesigner({ existingCol });
      if (win.viewDesignerState.cmEditor) {
        win.viewDesignerState.cmEditor.setValue('SELECT id, title FROM items');
      } else {
        win.viewDesignerState.viewQueries.sqlite = 'SELECT id, title FROM items';
        const sqlTextarea = doc.getElementById('vd-sql-editor') as HTMLTextAreaElement;
        if (sqlTextarea) sqlTextarea.value = 'SELECT id, title FROM items';
      }
      await win.saveViewDesigner();

      const patchReq = sentBodies.find((b) => b.method === 'PATCH' && b.url.endsWith('/collections/custom_opts_view'));
      expect(patchReq).toBeDefined();
      expect(patchReq!.body.options).toEqual({
        customKey: 'preserve-me',
        nestedMeta: { owner: 'bi', refreshSec: 60 },
        viewQueries: {
          sqlite: 'SELECT id, title FROM items',
          postgres: 'SELECT id FROM items',
        },
      });
      expect(patchReq!.body.schema).toBeUndefined();

      // Subsequent create mode must not inherit customKey/nestedMeta from previous edit session
      win.openViewDesigner();
      const nameInput = doc.getElementById('vd-view-name') as HTMLInputElement;
      nameInput.value = 'brand_new_view';
      win.viewDesignerState.name = 'brand_new_view';
      if (win.viewDesignerState.cmEditor) {
        win.viewDesignerState.cmEditor.setValue('SELECT id FROM items');
      } else {
        win.viewDesignerState.viewQueries.sqlite = 'SELECT id FROM items';
        const newTextarea = doc.getElementById('vd-sql-editor') as HTMLTextAreaElement;
        if (newTextarea) newTextarea.value = 'SELECT id FROM items';
      }
      await win.saveViewDesigner();

      const postReq = sentBodies.find((b) => b.method === 'POST' && b.url.endsWith('/collections'));
      expect(postReq).toBeDefined();
      expect(postReq!.body.options).toEqual({
        viewQueries: {
          sqlite: 'SELECT id FROM items',
        },
      });
    });
  });

  describe('Snapshot Restore & Cross-Engine Migration View Dependency Chains (25P02 Prevention)', () => {
    function createStatefulPgMock(options?: {
      initialViews?: string[];
      initialCollections?: any[];
      viewDependencies?: Record<string, string[]>;
      dropViewDependencies?: Record<string, string[]>;
      viewColumns?: Record<string, Array<{ column_name: string; data_type: string; is_nullable: string }>>;
      existingCollectionNames?: string[];
    }) {
      const executedSql: string[] = [];
      let inTx = false;
      let aborted = false;
      const createdViews = new Set<string>(options?.initialViews || []);
      let preTxViews = new Set<string>(createdViews);
      const replaceCreatedViews = (next: Set<string>) => {
        createdViews.clear();
        for (const v of next) createdViews.add(v);
      };
      const existingCols = new Set<string>(options?.existingCollectionNames || []);
      const tableRowCounts = new Map<string, number>();
      const storedCollections: any[] = [...(options?.initialCollections || [])];
      const savepointStack: Array<{ name: string; views: Set<string>; cols: Set<string> }> = [];
      const viewDependencies = options?.viewDependencies || {};
      const dropViewDependencies = options?.dropViewDependencies || viewDependencies;
      const viewColumns = options?.viewColumns || {};

      const makePgErr = (message: string, code: string) => {
        const err: any = new Error(message);
        err.code = code;
        return err;
      };

      const mockClient = {
        query: async (sql: string, params?: any[]) => {
          const trimmed = sql.trim();
          executedSql.push(trimmed);

          if (/^BEGIN;?$/i.test(trimmed)) {
            inTx = true;
            aborted = false;
            preTxViews = new Set(createdViews);
            savepointStack.length = 0;
            return { rows: [] };
          }
          if (/^COMMIT;?$/i.test(trimmed)) {
            const wasAborted = aborted;
            inTx = false;
            aborted = false;
            savepointStack.length = 0;
            if (wasAborted) {
              replaceCreatedViews(preTxViews);
            }
            return { rows: [] };
          }
          if (/^ROLLBACK;?$/i.test(trimmed)) {
            inTx = false;
            aborted = false;
            replaceCreatedViews(preTxViews);
            savepointStack.length = 0;
            return { rows: [] };
          }

          const spMatch = trimmed.match(/^SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (spMatch) {
            if (inTx && aborted) {
              throw makePgErr('current transaction is aborted, commands ignored until end of transaction block', '25P02');
            }
            savepointStack.push({
              name: spMatch[1],
              views: new Set(createdViews),
              cols: new Set(existingCols),
            });
            return { rows: [] };
          }

          const rollbackSpMatch = trimmed.match(/^ROLLBACK\s+TO\s+SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (rollbackSpMatch) {
            const idx = savepointStack.map((s) => s.name).lastIndexOf(rollbackSpMatch[1]);
            if (idx === -1) {
              throw makePgErr(`savepoint "${rollbackSpMatch[1]}" does not exist`, '3B001');
            }
            const snap = savepointStack[idx];
            replaceCreatedViews(snap.views);
            existingCols.clear();
            for (const c of snap.cols) existingCols.add(c);
            savepointStack.length = idx + 1;
            aborted = false;
            return { rows: [] };
          }

          const releaseSpMatch = trimmed.match(/^RELEASE\s+SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (releaseSpMatch) {
            if (inTx && aborted) {
              throw makePgErr('current transaction is aborted, commands ignored until end of transaction block', '25P02');
            }
            const idx = savepointStack.map((s) => s.name).lastIndexOf(releaseSpMatch[1]);
            if (idx === -1) {
              throw makePgErr(`savepoint "${releaseSpMatch[1]}" does not exist`, '3B001');
            }
            savepointStack.length = idx;
            return { rows: [] };
          }

          if (inTx && aborted) {
            throw makePgErr('current transaction is aborted, commands ignored until end of transaction block', '25P02');
          }

          const dropMatch = trimmed.match(/^DROP\s+VIEW\s+IF\s+EXISTS\s+"([^"]+)"/i);
          if (dropMatch) {
            const target = dropMatch[1];
            for (const [child, parents] of Object.entries(dropViewDependencies)) {
              if (createdViews.has(child) && parents.includes(target)) {
                if (inTx) aborted = true;
                throw makePgErr(`cannot drop view ${target} because other objects depend on it`, '2BP01');
              }
            }
            createdViews.delete(target);
            return { rows: [] };
          }

          const createMatch = trimmed.match(/^CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+"([^"]+)"\s+AS\s+([\s\S]+)$/i);
          if (createMatch) {
            const viewName = createMatch[1];
            const deps = viewDependencies[viewName] || [];
            for (const dep of deps) {
              if (!createdViews.has(dep)) {
                if (inTx) aborted = true;
                throw makePgErr(`relation "${dep}" does not exist`, '42P01');
              }
            }
            createdViews.add(viewName);
            return { rows: [] };
          }

          const selectViewCheck = trimmed.match(/^SELECT\s+\*\s+FROM\s+"([^"]+)"\s+WHERE\s+1\s*=\s*0/i);
          if (selectViewCheck) {
            const viewName = selectViewCheck[1];
            if (!createdViews.has(viewName)) {
              if (inTx) aborted = true;
              throw makePgErr(`relation "${viewName}" does not exist`, '42P01');
            }
            return { rows: [] };
          }

          if (/information_schema\.columns/i.test(trimmed)) {
            const viewName = String(params?.[0] || '');
            return { rows: viewColumns[viewName] || [] };
          }

          if (/SELECT\s+\*\s+FROM\s+_collections/i.test(trimmed)) {
            return { rows: [...storedCollections] };
          }

          if (/SELECT\s+id\s+FROM\s+_collections\s+WHERE\s+name\s*=/i.test(trimmed)) {
            const name = String(params?.[0] || '');
            return { rows: existingCols.has(name) ? [{ id: `id_${name}` }] : [] };
          }

          const insertColMatch = trimmed.match(/INSERT\s+INTO\s+_collections\s*\(([^)]+)\)/i);
          if (insertColMatch) {
            const colNames = insertColMatch[1].split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
            const rowObj: Record<string, any> = {};
            colNames.forEach((colName, idx) => {
              rowObj[colName] = params?.[idx];
            });
            if (rowObj.name) {
              existingCols.add(String(rowObj.name));
              storedCollections.push(rowObj);
            }
            return { rows: [], rowCount: 1 };
          }

          const deleteMatch = trimmed.match(/^DELETE\s+FROM\s+"([^"]+)"/i);
          if (deleteMatch) {
            const tbl = deleteMatch[1];
            tableRowCounts.set(tbl, 0);
            if (tbl === '_collections') {
              storedCollections.length = 0;
              existingCols.clear();
            }
            return { rows: [], rowCount: 0 };
          }

          const insertMatch = trimmed.match(/^INSERT\s+INTO\s+"([^"]+)"/i);
          if (insertMatch) {
            const tbl = insertMatch[1];
            tableRowCounts.set(tbl, (tableRowCounts.get(tbl) || 0) + 1);
            return { rows: [], rowCount: 1 };
          }

          const countMatch = trimmed.match(/SELECT\s+COUNT\(\*\)\s+AS\s+total\s+FROM\s+"([^"]+)"/i);
          if (countMatch) {
            return { rows: [{ total: tableRowCounts.get(countMatch[1]) || 0 }] };
          }

          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      };

      const mockPool = {
        connect: async () => mockClient,
        query: async (sql: string, params?: any[]) => mockClient.query(sql, params),
        end: async () => {},
      };

      const driver = new PostgresDriver({ pool: mockPool as any, schemaName: 'public' });
      return { driver, executedSql, createdViews };
    }

    it('sorts view collections topologically (parent-before-child) via SchemaService.sortViewsTopologically', () => {
      const views = [
        {
          id: 'v1',
          name: 'view_early',
          type: 'view',
          options: JSON.stringify({
            viewQueries: {
              sqlite: 'SELECT id, total FROM view_mid',
              postgres: 'SELECT id, total FROM view_mid',
            },
          }),
        },
        {
          id: 'v2',
          name: 'view_mid',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM view_late',
              postgres: 'SELECT id, total FROM view_late',
            },
          },
        },
        {
          id: 'v3',
          name: 'view_late',
          type: 'view',
          options: JSON.stringify({
            viewQueries: {
              sqlite: 'SELECT id, total FROM orders',
              postgres: 'SELECT id, total FROM orders',
            },
          }),
        },
      ];

      const sorted = SchemaService.sortViewsTopologically(views, 'postgres');
      expect(sorted.map((v) => v.name)).toEqual(['view_late', 'view_mid', 'view_early']);
    });

    it('restores a logical snapshot with out-of-order view dependency chain on SQLite and PostgreSQL without 25P02', async () => {
      const snapDir = path.resolve(__dirname, `../.test_view_dep_snap_${Date.now()}`);
      fs.mkdirSync(snapDir, { recursive: true });

      const sourceDriver = new NodeSqliteDriver(':memory:');
      const sourceDb = new DatabaseService(new ConfigService({ dataDir: snapDir }), sourceDriver);
      await sourceDb.init();

      try {
        const fts = new FtsService(sourceDb);
        const schema = new SchemaService(sourceDb, fts);
        const ruleEngine = new RuleEngine();
        const realtime = new RealtimeService(ruleEngine, schema);
        const records = new RecordService(sourceDb, schema, ruleEngine, new EventBus(), realtime, undefined, fts);

        await schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [{ id: 'f_total', name: 'total', type: 'number', required: true }],
          listRule: '',
        });
        await records.create('orders', { id: 'o1', total: 150 }, { isAdmin: true });

        // Created first (earlier `created` timestamp), initially pointing to orders
        await schema.createCollection({
          name: 'view_early',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM orders',
              postgres: 'SELECT id, total FROM orders',
            },
          },
          listRule: '',
        });

        // Created later
        await schema.createCollection({
          name: 'view_late',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM orders WHERE total >= 100',
              postgres: 'SELECT id, total FROM orders WHERE total >= 100',
            },
          },
          listRule: '',
        });

        // Edit view_early to depend on view_late (keeping view_early's earlier `created` timestamp)
        await schema.updateCollection('view_early', {
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM view_late',
              postgres: 'SELECT id, total FROM view_late',
            },
          },
        });

        const snapDriver = new LogicalSnapshotDriver(sourceDb);
        await snapDriver.captureSnapshot(snapDir);

        // 1. SQLite restore succeeds
        const sqliteTargetDriver = new NodeSqliteDriver(':memory:');
        const sqliteTargetDb = new DatabaseService(new ConfigService({ dataDir: snapDir }), sqliteTargetDriver);
        await sqliteTargetDb.init();
        await new LogicalSnapshotDriver(sqliteTargetDb).restoreSnapshot(snapDir);
        const sqliteRows = await sqliteTargetDriver.prepare('SELECT id, total FROM view_early').all();
        expect(sqliteRows).toEqual([{ id: 'o1', total: 150 }]);
        await sqliteTargetDb.close();

        // 2. Stateful PostgreSQL restore (even with pre-existing dependent views) succeeds without 25P02
        const pgMock = createStatefulPgMock({
          initialViews: ['view_late', 'view_early'],
          viewDependencies: { view_early: ['view_late'] },
        });
        const pgDb: any = {
          dialect: pgMock.driver.dialect,
          getRootDriver: () => pgMock.driver,
        };
        await new LogicalSnapshotDriver(pgDb).restoreSnapshot(snapDir);
        expect(pgMock.createdViews.has('view_late')).toBe(true);
        expect(pgMock.createdViews.has('view_early')).toBe(true);

        const createLateIdx = pgMock.executedSql.findIndex((s) => /CREATE OR REPLACE VIEW "view_late"/i.test(s));
        const createEarlyIdx = pgMock.executedSql.findIndex((s) => /CREATE OR REPLACE VIEW "view_early"/i.test(s));
        expect(createLateIdx).toBeGreaterThan(-1);
        expect(createEarlyIdx).toBeGreaterThan(createLateIdx);

        // 3. Even if topological sort misses an edge and Pass 1 throws 42P01, SAVEPOINT recovery prevents 25P02
        const sortSpy = vi
          .spyOn(SchemaService, 'sortViewsTopologically')
          .mockImplementationOnce((views) =>
            [...views].sort((a, b) => a.name.localeCompare(b.name)) // puts view_early before view_late
          );
        const pgRetryMock = createStatefulPgMock({
          viewDependencies: { view_early: ['view_late'] },
        });
        const pgRetryDb: any = {
          dialect: pgRetryMock.driver.dialect,
          getRootDriver: () => pgRetryMock.driver,
        };
        await new LogicalSnapshotDriver(pgRetryDb).restoreSnapshot(snapDir);
        sortSpy.mockRestore();

        expect(pgRetryMock.createdViews.has('view_late')).toBe(true);
        expect(pgRetryMock.createdViews.has('view_early')).toBe(true);
        expect(pgRetryMock.executedSql.some((s) => /SAVEPOINT nodestack_snapshot_view/i.test(s))).toBe(true);
        expect(pgRetryMock.executedSql.some((s) => /ROLLBACK TO SAVEPOINT nodestack_snapshot_view/i.test(s))).toBe(true);

        // 4. Genuine missing-relation failure rolls back outer transaction and throws original 42P01 (not 25P02)
        const pgFailMock = createStatefulPgMock({
          viewDependencies: { view_early: ['missing_relation'] },
        });
        const pgFailDb: any = {
          dialect: pgFailMock.driver.dialect,
          getRootDriver: () => pgFailMock.driver,
        };
        await expect(new LogicalSnapshotDriver(pgFailDb).restoreSnapshot(snapDir)).rejects.toThrow(
          /relation "missing_relation" does not exist/i
        );
        expect(pgFailMock.executedSql).toContain('ROLLBACK;');
      } finally {
        await sourceDb.close();
        if (fs.existsSync(snapDir)) {
          fs.rmSync(snapDir, { recursive: true, force: true });
        }
      }
    });

    it('drops post-snapshot views (including views depending on snapshot views) on SQLite and PostgreSQL without 2BP01 or orphaned ghost views', async () => {
      const baseDir = path.resolve(__dirname, `../.test_view_post_snap_${Date.now()}`);
      const viewlessSnapDir = path.join(baseDir, 'snap_viewless');
      const withViewSnapDir = path.join(baseDir, 'snap_with_view');
      fs.mkdirSync(viewlessSnapDir, { recursive: true });
      fs.mkdirSync(withViewSnapDir, { recursive: true });

      const driver = new NodeSqliteDriver(':memory:');
      const db = new DatabaseService(new ConfigService({ dataDir: baseDir }), driver);
      await db.init();

      try {
        const fts = new FtsService(db);
        const schema = new SchemaService(db, fts);
        const ruleEngine = new RuleEngine();
        const realtime = new RealtimeService(ruleEngine, schema);
        const records = new RecordService(db, schema, ruleEngine, new EventBus(), realtime, undefined, fts);

        await schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [{ id: 'f_total', name: 'total', type: 'number', required: true }],
          listRule: '',
        });
        await records.create('orders', { id: 'o1', total: 150 }, { isAdmin: true });

        const snapDriver = new LogicalSnapshotDriver(db);
        // Snapshot 0: no views yet
        await snapDriver.captureSnapshot(viewlessSnapDir);

        // Snapshot 1: includes snap_view
        await schema.createCollection({
          name: 'snap_view',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM orders',
              postgres: 'SELECT id, total FROM orders',
            },
          },
          listRule: '',
        });
        await snapDriver.captureSnapshot(withViewSnapDir);

        // Post-snapshot views created after Snapshot 1:
        // - post_view_dependent depends on snap_view
        // - post_view_independent depends directly on orders
        await schema.createCollection({
          name: 'post_view_dependent',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM snap_view WHERE total >= 100',
              postgres: 'SELECT id, total FROM snap_view WHERE total >= 100',
            },
          },
          listRule: '',
        });
        await schema.createCollection({
          name: 'post_view_independent',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM orders WHERE total >= 100',
              postgres: 'SELECT id, total FROM orders WHERE total >= 100',
            },
          },
          listRule: '',
        });

        const preRestoreLiveViews = await db
          .prepare('SELECT * FROM _collections WHERE type = ?')
          .all<any>('view');

        // 1. PostgreSQL mock restore of Snapshot 1 drops post_view_dependent before snap_view (no 2BP01)
        const pgMock = createStatefulPgMock({
          initialViews: ['snap_view', 'post_view_dependent', 'post_view_independent'],
          initialCollections: preRestoreLiveViews,
          viewDependencies: {
            post_view_dependent: ['snap_view'],
          },
        });
        const pgDb: any = {
          dialect: pgMock.driver.dialect,
          getRootDriver: () => pgMock.driver,
        };
        await new LogicalSnapshotDriver(pgDb).restoreSnapshot(withViewSnapDir);
        expect(pgMock.createdViews.has('snap_view')).toBe(true);
        expect(pgMock.createdViews.has('post_view_dependent')).toBe(false);
        expect(pgMock.createdViews.has('post_view_independent')).toBe(false);

        const dropPostDepIdx = pgMock.executedSql.findIndex((s) => /DROP VIEW IF EXISTS "post_view_dependent"/i.test(s));
        const dropSnapIdx = pgMock.executedSql.findIndex((s) => /DROP VIEW IF EXISTS "snap_view"/i.test(s));
        expect(dropPostDepIdx).toBeGreaterThan(-1);
        expect(dropSnapIdx).toBeGreaterThan(dropPostDepIdx);

        // 2. PostgreSQL mock restore when snap_view was edited post-snapshot to depend on post_view_independent
        const editedLiveViews = preRestoreLiveViews.map((v) =>
          v.name === 'snap_view'
            ? {
                ...v,
                options: JSON.stringify({
                  viewQueries: {
                    sqlite: 'SELECT id, total FROM post_view_independent',
                    postgres: 'SELECT id, total FROM post_view_independent',
                  },
                }),
              }
            : v
        );
        const pgEditedMock = createStatefulPgMock({
          initialViews: ['post_view_independent', 'snap_view', 'post_view_dependent'],
          initialCollections: editedLiveViews,
          dropViewDependencies: {
            snap_view: ['post_view_independent'],
            post_view_dependent: ['snap_view'],
          },
        });
        const pgEditedDb: any = {
          dialect: pgEditedMock.driver.dialect,
          getRootDriver: () => pgEditedMock.driver,
        };
        await new LogicalSnapshotDriver(pgEditedDb).restoreSnapshot(withViewSnapDir);
        expect(pgEditedMock.createdViews.has('snap_view')).toBe(true);
        expect(pgEditedMock.createdViews.has('post_view_independent')).toBe(false);
        expect(pgEditedMock.createdViews.has('post_view_dependent')).toBe(false);
        const dropEditedDepIdx = pgEditedMock.executedSql.findIndex((s) =>
          /DROP VIEW IF EXISTS "post_view_dependent"/i.test(s)
        );
        const dropEditedSnapIdx = pgEditedMock.executedSql.findIndex((s) =>
          /DROP VIEW IF EXISTS "snap_view"/i.test(s)
        );
        const dropEditedIndepIdx = pgEditedMock.executedSql.findIndex((s) =>
          /DROP VIEW IF EXISTS "post_view_independent"/i.test(s)
        );
        expect(dropEditedDepIdx).toBeGreaterThan(-1);
        expect(dropEditedSnapIdx).toBeGreaterThan(dropEditedDepIdx);
        expect(dropEditedIndepIdx).toBeGreaterThan(dropEditedSnapIdx);

        // 3. PostgreSQL mock restore of viewless Snapshot 0 still drops all post-snapshot views
        const pgViewlessMock = createStatefulPgMock({
          initialViews: ['snap_view', 'post_view_dependent', 'post_view_independent'],
          initialCollections: preRestoreLiveViews,
          viewDependencies: {
            post_view_dependent: ['snap_view'],
          },
        });
        const pgViewlessDb: any = {
          dialect: pgViewlessMock.driver.dialect,
          getRootDriver: () => pgViewlessMock.driver,
        };
        await new LogicalSnapshotDriver(pgViewlessDb).restoreSnapshot(viewlessSnapDir);
        expect(pgViewlessMock.createdViews.size).toBe(0);

        // 4. SQLite live restore of Snapshot 1 removes post-snapshot views from both _collections and sqlite_master
        await snapDriver.restoreSnapshot(withViewSnapDir);
        const sqliteViewsAfterSnap1 = (await driver
          .prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name ASC")
          .all<{ name: string }>())
          .map((r) => r.name);
        expect(sqliteViewsAfterSnap1).toEqual(['snap_view']);
        const trackedAfterSnap1 = (await driver
          .prepare("SELECT name FROM _collections WHERE type = 'view' ORDER BY name ASC")
          .all<{ name: string }>())
          .map((r) => r.name);
        expect(trackedAfterSnap1).toEqual(['snap_view']);

        // 5. SQLite live restore of viewless Snapshot 0 removes snap_view from both _collections and sqlite_master
        await snapDriver.restoreSnapshot(viewlessSnapDir);
        const sqliteViewsAfterSnap0 = await driver
          .prepare("SELECT name FROM sqlite_master WHERE type = 'view'")
          .all<{ name: string }>();
        expect(sqliteViewsAfterSnap0).toEqual([]);
      } finally {
        await db.close();
        if (fs.existsSync(baseDir)) {
          fs.rmSync(baseDir, { recursive: true, force: true });
        }
      }
    });

    it('migrates out-of-order view dependency chains in DatabaseMigrationService on SQLite and PostgreSQL without 25P02', async () => {
      const tempDir = path.resolve(__dirname, `../.test_view_dep_mig_${Date.now()}`);
      fs.mkdirSync(tempDir, { recursive: true });
      const sourceDriver = new NodeSqliteDriver(':memory:');
      const sourceDb = new DatabaseService(new ConfigService({ dataDir: tempDir }), sourceDriver);
      await sourceDb.init();

      try {
        const fts = new FtsService(sourceDb);
        const schema = new SchemaService(sourceDb, fts);
        const ruleEngine = new RuleEngine();
        const realtime = new RealtimeService(ruleEngine, schema);
        const records = new RecordService(sourceDb, schema, ruleEngine, new EventBus(), realtime, undefined, fts);

        await schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [{ id: 'f_total', name: 'total', type: 'number', required: true }],
          listRule: '',
        });
        await records.create('orders', { id: 'o1', total: 200 }, { isAdmin: true });

        await schema.createCollection({
          name: 'view_early',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM orders',
              postgres: 'SELECT id, total FROM orders',
            },
          },
          listRule: '',
        });

        await schema.createCollection({
          name: 'view_late',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM orders WHERE total >= 100',
              postgres: 'SELECT id, total FROM orders WHERE total >= 100',
            },
          },
          listRule: '',
        });

        // Edit view_early so it depends on view_late despite earlier `created` timestamp
        await schema.updateCollection('view_early', {
          options: {
            viewQueries: {
              sqlite: 'SELECT id, total FROM view_late',
              postgres: 'SELECT id, total FROM view_late',
            },
          },
        });

        // 1. SQLite -> SQLite cross-db migration
        const sqliteTarget = new NodeSqliteDriver(':memory:');
        const migSummary = await DatabaseMigrationService.migrateAppScope(sourceDriver, sqliteTarget);
        expect(migSummary.collectionsCount).toBe(3);
        const migRows = await sqliteTarget.prepare('SELECT id, total FROM view_early').all();
        expect(migRows).toEqual([{ id: 'o1', total: 200 }]);
        await sqliteTarget.close();

        // 2. SQLite -> Stateful PostgreSQL migration (Pass 1 ordered parent-before-child)
        const viewColsMeta = [
          { name: 'id', type: 'text', is_nullable: 'NO' },
          { name: 'total', type: 'double precision', is_nullable: 'YES' },
        ];
        const pgMock = createStatefulPgMock({
          viewDependencies: { view_early: ['view_late'] },
          viewColumns: { view_late: viewColsMeta, view_early: viewColsMeta },
        });
        const pgSummary = await DatabaseMigrationService.migrateAppScope(sourceDriver, pgMock.driver);
        expect(pgSummary.collectionsCount).toBe(3);
        expect(pgMock.createdViews.has('view_late')).toBe(true);
        expect(pgMock.createdViews.has('view_early')).toBe(true);

        // 3. Even if Pass 1 encounters 42P01 on view_early, SAVEPOINT recovery allows Pass 2 to succeed without 25P02
        const sortSpy = vi
          .spyOn(SchemaService, 'sortViewsTopologically')
          .mockImplementationOnce((views) =>
            [...views].sort((a, b) => a.name.localeCompare(b.name))
          );
        const pgRetryMock = createStatefulPgMock({
          viewDependencies: { view_early: ['view_late'] },
          viewColumns: { view_late: viewColsMeta, view_early: viewColsMeta },
        });
        const pgRetrySummary = await DatabaseMigrationService.migrateAppScope(sourceDriver, pgRetryMock.driver);
        sortSpy.mockRestore();

        expect(pgRetrySummary.collectionsCount).toBe(3);
        expect(pgRetryMock.createdViews.has('view_late')).toBe(true);
        expect(pgRetryMock.createdViews.has('view_early')).toBe(true);
        expect(pgRetryMock.executedSql.some((s) => /SAVEPOINT nodestack_migrate_view/i.test(s))).toBe(true);
        expect(pgRetryMock.executedSql.some((s) => /ROLLBACK TO SAVEPOINT nodestack_migrate_view/i.test(s))).toBe(true);
      } finally {
        await sourceDb.close();
        if (fs.existsSync(tempDir)) {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }
    });
  });

  describe('PostgreSQL force=true (without cascade=true) view dependency semantics', () => {
    function createPostgresSchemaHarness() {
      const backing = new NodeSqliteDriver(':memory:');
      // Create _collections using SQLite dialect, then operate through a PostgresDriver + PostgresDialect
      backing.rawDb.exec(`
        CREATE TABLE IF NOT EXISTS _collections (
          id TEXT PRIMARY KEY,
          name TEXT UNIQUE NOT NULL,
          displayName TEXT,
          type TEXT NOT NULL DEFAULT 'base',
          system INTEGER NOT NULL DEFAULT 0,
          schema TEXT NOT NULL,
          indexes TEXT NOT NULL DEFAULT '[]',
          rlsEnabled INTEGER NOT NULL DEFAULT 0,
          options TEXT NOT NULL DEFAULT '{}',
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);

      const pgDialect = new PostgresDialect();
      const executedSql: string[] = [];
      let inTx = false;
      let aborted = false;

      // Track Postgres view catalog state (name -> { columns: string[]; sql: string; deps: Set<string> })
      // and table names so we faithfully enforce 2BP01, 42P16, 25P02, CASCADE, and OID-bound renames.
      type ViewMeta = { columns: string[]; sql: string; deps: Set<string> };
      let tables = new Set<string>(['_collections']);
      let views = new Map<string, ViewMeta>();
      let preTxTables = new Set<string>(tables);
      let preTxViews = new Map<string, ViewMeta>();
      const savepointStack: Array<{ name: string; tables: Set<string>; views: Map<string, ViewMeta> }> = [];

      const cloneViews = (src: Map<string, ViewMeta>) => {
        const next = new Map<string, ViewMeta>();
        for (const [k, v] of src.entries()) {
          next.set(k, { columns: [...v.columns], sql: v.sql, deps: new Set(v.deps) });
        }
        return next;
      };

      const makePgErr = (message: string, code: string) => {
        const err: any = new Error(message);
        err.code = code;
        return err;
      };

      const inferColsFromSelect = (selectSql: string): string[] => {
        const match = selectSql.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\b/i);
        if (!match) return ['id'];
        return match[1]
          .split(',')
          .map((part) => {
            const p = part.trim();
            const asMatch = p.match(/\bAS\s+"?([a-zA-Z0-9_]+)"?\s*$/i);
            if (asMatch) return asMatch[1];
            const dotParts = p.split('.');
            return dotParts[dotParts.length - 1].replace(/"/g, '').trim();
          })
          .filter(Boolean);
      };

      const extractDirectDeps = (selectSql: string): Set<string> => {
        const known = [...tables, ...views.keys()];
        return new Set(ViewQueryValidator.extractReferencedCollections(selectSql, known));
      };

      const getDirectDependentViews = (target: string): string[] => {
        const out: string[] = [];
        for (const [vName, meta] of views.entries()) {
          if (meta.deps.has(target)) out.push(vName);
        }
        return out;
      };

      const dropCascadeFromCatalog = (target: string, isView: boolean) => {
        const children = getDirectDependentViews(target);
        for (const child of children) {
          dropCascadeFromCatalog(child, true);
          try {
            backing.rawDb.exec(`DROP VIEW IF EXISTS "${child}"`);
          } catch {}
        }
        if (isView) {
          views.delete(target);
          try {
            backing.rawDb.exec(`DROP VIEW IF EXISTS "${target}"`);
          } catch {}
        } else {
          tables.delete(target);
          try {
            backing.rawDb.exec(`DROP TABLE IF EXISTS "${target}"`);
          } catch {}
        }
      };

      const rewritePgPlaceholdersToQ = (sql: string): string => {
        return sql.replace(/\$(\d+)\b/g, '?');
      };

      const runBackingQuery = (rawSql: string, params?: any[]) => {
        const qSql = rewritePgPlaceholdersToQ(rawSql);
        const trimmed = qSql.trim();
        if (/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed)) {
          const rows = backing.rawDb.prepare(qSql).all(...(params || []));
          return { rows, rowCount: rows.length };
        }
        const info = backing.rawDb.prepare(qSql).run(...(params || []));
        return { rows: [], rowCount: info.changes };
      };

      const mockClient = {
        query: async (sql: string, params?: any[]) => {
          const trimmed = sql.trim();
          executedSql.push(trimmed);

          if (/^BEGIN;?$/i.test(trimmed)) {
            inTx = true;
            aborted = false;
            preTxTables = new Set(tables);
            preTxViews = cloneViews(views);
            savepointStack.length = 0;
            backing.rawDb.exec('BEGIN');
            return { rows: [] };
          }
          if (/^SET\s+(?:LOCAL\s+)?search_path/i.test(trimmed)) {
            return { rows: [] };
          }
          if (/^COMMIT;?$/i.test(trimmed)) {
            inTx = false;
            aborted = false;
            savepointStack.length = 0;
            backing.rawDb.exec('COMMIT');
            return { rows: [] };
          }
          if (/^ROLLBACK;?$/i.test(trimmed)) {
            inTx = false;
            aborted = false;
            tables = new Set(preTxTables);
            views = cloneViews(preTxViews);
            savepointStack.length = 0;
            try {
              backing.rawDb.exec('ROLLBACK');
            } catch {}
            return { rows: [] };
          }

          const spMatch = trimmed.match(/^SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (spMatch) {
            if (inTx && aborted) {
              throw makePgErr('current transaction is aborted, commands ignored until end of transaction block', '25P02');
            }
            savepointStack.push({ name: spMatch[1], tables: new Set(tables), views: cloneViews(views) });
            backing.rawDb.exec(`SAVEPOINT ${spMatch[1]}`);
            return { rows: [] };
          }

          const rollbackSpMatch = trimmed.match(/^ROLLBACK\s+TO\s+SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (rollbackSpMatch) {
            const idx = savepointStack.map((s) => s.name).lastIndexOf(rollbackSpMatch[1]);
            if (idx === -1) throw makePgErr(`savepoint "${rollbackSpMatch[1]}" does not exist`, '3B001');
            tables = new Set(savepointStack[idx].tables);
            views = cloneViews(savepointStack[idx].views);
            savepointStack.length = idx + 1;
            aborted = false;
            backing.rawDb.exec(`ROLLBACK TO SAVEPOINT ${rollbackSpMatch[1]}`);
            return { rows: [] };
          }

          const releaseSpMatch = trimmed.match(/^RELEASE\s+SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (releaseSpMatch) {
            if (inTx && aborted) {
              throw makePgErr('current transaction is aborted, commands ignored until end of transaction block', '25P02');
            }
            const idx = savepointStack.map((s) => s.name).lastIndexOf(releaseSpMatch[1]);
            if (idx === -1) throw makePgErr(`savepoint "${releaseSpMatch[1]}" does not exist`, '3B001');
            savepointStack.length = idx;
            backing.rawDb.exec(`RELEASE SAVEPOINT ${releaseSpMatch[1]}`);
            return { rows: [] };
          }

          if (inTx && aborted) {
            throw makePgErr('current transaction is aborted, commands ignored until end of transaction block', '25P02');
          }

          // CREATE TABLE IF NOT EXISTS "..." (...)
          const createTblMatch = trimmed.match(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"([^"]+)"/i);
          if (createTblMatch) {
            tables.add(createTblMatch[1]);
            backing.rawDb.exec(trimmed.replace(/\bDOUBLE\s+PRECISION\b/gi, 'REAL').replace(/\bJSONB\b/gi, 'TEXT').replace(/\bBOOLEAN\b/gi, 'INTEGER'));
            return { rows: [] };
          }

          // DROP TABLE IF EXISTS "..." [CASCADE]
          const dropTblMatch = trimmed.match(/^DROP\s+TABLE\s+IF\s+EXISTS\s+"([^"]+)"(\s+CASCADE)?/i);
          if (dropTblMatch) {
            const tbl = dropTblMatch[1];
            const isCascade = Boolean(dropTblMatch[2]);
            const deps = getDirectDependentViews(tbl);
            if (deps.length > 0 && !isCascade) {
              if (inTx) aborted = true;
              throw makePgErr(`cannot drop table ${tbl} because other objects depend on it`, '2BP01');
            }
            if (isCascade) {
              dropCascadeFromCatalog(tbl, false);
            } else {
              tables.delete(tbl);
              backing.rawDb.exec(`DROP TABLE IF EXISTS "${tbl}"`);
            }
            return { rows: [] };
          }

          // DROP VIEW IF EXISTS "..." [CASCADE]
          const dropViewMatch = trimmed.match(/^DROP\s+VIEW\s+IF\s+EXISTS\s+"([^"]+)"(\s+CASCADE)?/i);
          if (dropViewMatch) {
            const vName = dropViewMatch[1];
            const isCascade = Boolean(dropViewMatch[2]);
            const deps = getDirectDependentViews(vName);
            if (deps.length > 0 && !isCascade) {
              if (inTx) aborted = true;
              throw makePgErr(`cannot drop view ${vName} because other objects depend on it`, '2BP01');
            }
            if (isCascade) {
              dropCascadeFromCatalog(vName, true);
            } else {
              views.delete(vName);
              backing.rawDb.exec(`DROP VIEW IF EXISTS "${vName}"`);
            }
            return { rows: [] };
          }

          // ALTER TABLE "old" RENAME TO "new"
          const renameTblMatch = trimmed.match(/^ALTER\s+TABLE\s+"([^"]+)"\s+RENAME\s+TO\s+"([^"]+)"/i);
          if (renameTblMatch) {
            const [, oldName, newName] = renameTblMatch;
            tables.delete(oldName);
            tables.add(newName);
            for (const [, meta] of views.entries()) {
              if (meta.deps.has(oldName)) {
                meta.deps.delete(oldName);
                meta.deps.add(newName);
                meta.sql = ViewQueryValidator.rewriteCollectionReference(meta.sql, oldName, newName);
              }
            }
            backing.rawDb.exec(trimmed);
            return { rows: [] };
          }

          // ALTER VIEW "old" RENAME TO "new"
          const renameViewMatch = trimmed.match(/^ALTER\s+VIEW\s+"([^"]+)"\s+RENAME\s+TO\s+"([^"]+)"/i);
          if (renameViewMatch) {
            const [, oldName, newName] = renameViewMatch;
            const existingMeta = views.get(oldName);
            if (!existingMeta) {
              if (inTx) aborted = true;
              throw makePgErr(`relation "${oldName}" does not exist`, '42P01');
            }
            views.delete(oldName);
            views.set(newName, existingMeta);
            for (const [, meta] of views.entries()) {
              if (meta.deps.has(oldName)) {
                meta.deps.delete(oldName);
                meta.deps.add(newName);
                meta.sql = ViewQueryValidator.rewriteCollectionReference(meta.sql, oldName, newName);
              }
            }
            // SQLite has no ALTER VIEW RENAME, so recreate view in SQLite backing store
            backing.rawDb.exec(`DROP VIEW IF EXISTS "${oldName}"`);
            backing.rawDb.exec(`CREATE VIEW "${newName}" AS ${existingMeta.sql}`);
            // Also refresh any dependent views in SQLite backing store to match Postgres OID rewrite
            for (const [vName, meta] of views.entries()) {
              if (vName !== newName && meta.deps.has(newName)) {
                backing.rawDb.exec(`DROP VIEW IF EXISTS "${vName}"`);
                backing.rawDb.exec(`CREATE VIEW "${vName}" AS ${meta.sql}`);
              }
            }
            return { rows: [] };
          }

          // CREATE OR REPLACE VIEW "name" AS ...
          const createViewMatch = trimmed.match(/^CREATE\s+OR\s+REPLACE\s+VIEW\s+"([^"]+)"\s+AS\s+([\s\S]+)$/i);
          if (createViewMatch) {
            const [, vName, selectSql] = createViewMatch;
            const newCols = inferColsFromSelect(selectSql);
            const existing = views.get(vName);
            if (existing) {
              // Enforce Postgres 42P16 rule: existing columns must match in prefix order & name
              const prefixMismatch =
                newCols.length < existing.columns.length ||
                existing.columns.some((col, idx) => newCols[idx]?.toLowerCase() !== col.toLowerCase());
              if (prefixMismatch) {
                if (inTx) aborted = true;
                throw makePgErr(`cannot drop columns from view "${vName}"`, '42P16');
              }
            }
            const deps = extractDirectDeps(selectSql);
            for (const d of deps) {
              if (!tables.has(d) && !views.has(d)) {
                if (inTx) aborted = true;
                throw makePgErr(`relation "${d}" does not exist`, '42P01');
              }
            }
            backing.rawDb.exec(`DROP VIEW IF EXISTS "${vName}"`);
            backing.rawDb.exec(`CREATE VIEW "${vName}" AS ${selectSql}`);
            views.set(vName, { columns: newCols, sql: selectSql, deps });
            return { rows: [] };
          }

          // information_schema.columns query for getViewColumnsSql
          if (/information_schema\.columns/i.test(trimmed)) {
            const vName = String(params?.[0] || '');
            if (!views.has(vName) && !tables.has(vName)) return { rows: [] };
            const pragmaRows = backing.rawDb.prepare(`PRAGMA table_info("${vName}")`).all() as any[];
            return {
              rows: pragmaRows.map((r) => ({
                name: r.name,
                type: r.type || 'text',
                is_nullable: r.notnull ? 'NO' : 'YES',
                default_value: r.dflt_value ?? null,
              })),
            };
          }

          try {
            return runBackingQuery(trimmed, params);
          } catch (err) {
            if (inTx) aborted = true;
            throw err;
          }
        },
        release: () => {},
      };

      const mockPool = {
        connect: async () => mockClient,
        query: async (sql: string, params?: any[]) => mockClient.query(sql, params),
        end: async () => {},
      };

      const pgDriver = new PostgresDriver({ pool: mockPool as any, schemaName: 'public' });
      const db = new DatabaseService(new ConfigService({ dataDir: '.' }), pgDriver);
      const schema = new SchemaService(db);

      return {
        db,
        schema,
        pgDialect,
        executedSql,
        hasSqlTable: (name: string) => tables.has(name),
        hasSqlView: (name: string) => views.has(name),
        getSqlViewDef: (name: string) => views.get(name)?.sql,
        close: async () => {
          await pgDriver.close();
          await backing.close();
        },
      };
    }

    it('rejects force=true without cascade=true on base table & parent view delete with 409 without dropping views', async () => {
      const h = createPostgresSchemaHarness();
      try {
        await h.schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f1', name: 'customer', type: 'text', required: true },
            { id: 'f2', name: 'total', type: 'number', required: true },
          ],
          listRule: '',
        });
        await h.schema.createCollection({
          name: 'view_a',
          type: 'view',
          options: { viewQueries: { postgres: 'SELECT id, customer, total FROM orders' } },
          listRule: '',
        });
        await h.schema.createCollection({
          name: 'view_b',
          type: 'view',
          options: { viewQueries: { postgres: 'SELECT id, customer FROM view_a WHERE total >= 100' } },
          listRule: '',
        });

        let beforeDropCalled = false;
        // 1. Delete base table with force=true, cascade=false -> 409 (must NOT drop view_a / view_b via CASCADE)
        let baseErr: any;
        try {
          await h.schema.deleteCollection('orders', {
            force: true,
            cascade: false,
            beforeDrop: () => {
              beforeDropCalled = true;
            },
          });
        } catch (err) {
          baseErr = err;
        }
        expect(baseErr?.statusCode).toBe(409);
        expect(baseErr?.data?.code).toBe('VIEW_DEPENDENCY_CASCADE_REQUIRED');
        expect(beforeDropCalled).toBe(false);
        expect(h.hasSqlTable('orders')).toBe(true);
        expect(h.hasSqlView('view_a')).toBe(true);
        expect(h.hasSqlView('view_b')).toBe(true);
        expect(await h.schema.getCollection('view_a')).toBeDefined();
        expect(await h.schema.getCollection('view_b')).toBeDefined();
        expect(h.executedSql.some((s) => /DROP\s+TABLE\s+IF\s+EXISTS\s+"orders"\s+CASCADE/i.test(s))).toBe(false);

        // 2. Delete parent view with force=true, cascade=false -> 409 (not 500 2BP01)
        let viewErr: any;
        try {
          await h.schema.deleteCollection('view_a', {
            force: true,
            cascade: false,
            beforeDrop: () => {
              beforeDropCalled = true;
            },
          });
        } catch (err) {
          viewErr = err;
        }
        expect(viewErr?.statusCode).toBe(409);
        expect(viewErr?.data?.code).toBe('VIEW_DEPENDENCY_CASCADE_REQUIRED');
        expect(beforeDropCalled).toBe(false);
        expect(h.hasSqlView('view_a')).toBe(true);
        expect(h.hasSqlView('view_b')).toBe(true);
        expect(await h.schema.getCollection('view_a')).toBeDefined();
        expect(await h.schema.getCollection('view_b')).toBeDefined();

        // 3. Delete with force=true, cascade=true -> deletes view_b, view_a, and orders cleanly
        await h.schema.deleteCollection('orders', { force: true, cascade: true });
        expect(h.hasSqlTable('orders')).toBe(false);
        expect(h.hasSqlView('view_a')).toBe(false);
        expect(h.hasSqlView('view_b')).toBe(false);
        expect(await h.schema.getCollection('orders')).toBeUndefined();
        expect(await h.schema.getCollection('view_a')).toBeUndefined();
        expect(await h.schema.getCollection('view_b')).toBeUndefined();
      } finally {
        await h.close();
      }
    });

    it('renames base tables and parent views with force=true without cascade=true, keeping SQL catalog and _collections.options.viewQueries.postgres in sync', async () => {
      const h = createPostgresSchemaHarness();
      try {
        await h.schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f1', name: 'customer', type: 'text', required: true },
            { id: 'f2', name: 'total', type: 'number', required: true },
          ],
          listRule: '',
        });
        await h.schema.createCollection({
          name: 'view_a',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, customer, total FROM orders',
              postgres: 'SELECT id, customer, total FROM orders',
            },
          },
          listRule: '',
        });
        await h.schema.createCollection({
          name: 'view_b',
          type: 'view',
          options: {
            viewQueries: {
              postgres: 'SELECT id, customer FROM view_a WHERE total >= 100',
            },
          },
          listRule: '',
        });

        // 1. Rename base table with force=true, cascade=false
        const renamedOrders = await h.schema.updateCollection(
          'orders',
          { name: 'orders_v2' },
          { force: true, cascade: false }
        );
        expect(renamedOrders.name).toBe('orders_v2');
        expect(h.hasSqlTable('orders_v2')).toBe(true);
        expect(h.getSqlViewDef('view_a')).toContain('orders_v2');

        // _collections.options.viewQueries.postgres must be synced to orders_v2
        const viewACol = await h.schema.getCollection('view_a');
        expect(viewACol?.options?.viewQueries?.postgres).toContain('FROM orders_v2');
        // Non-postgres dialect entry remains untouched when cascade=false
        expect(viewACol?.options?.viewQueries?.sqlite).toContain('FROM orders');

        // Active-dialect dependency checks follow orders_v2 (not phantom orders)
        const depsOfNew = await h.schema.findDependentViews('orders_v2');
        expect(depsOfNew.map((d) => d.name)).toEqual(['view_a', 'view_b']);

        // 2. Rename parent view with force=true, cascade=false -> uses ALTER VIEW RENAME TO without 2BP01
        const renamedViewA = await h.schema.updateCollection(
          'view_a',
          { name: 'view_a_v2' },
          { force: true, cascade: false }
        );
        expect(renamedViewA.name).toBe('view_a_v2');
        expect(h.executedSql.some((s) => /ALTER\s+VIEW\s+"view_a"\s+RENAME\s+TO\s+"view_a_v2"/i.test(s))).toBe(true);
        expect(h.hasSqlView('view_a_v2')).toBe(true);
        expect(h.hasSqlView('view_b')).toBe(true);
        expect(h.getSqlViewDef('view_b')).toContain('view_a_v2');

        const viewBCol = await h.schema.getCollection('view_b');
        expect(viewBCol?.options?.viewQueries?.postgres).toContain('FROM view_a_v2');
      } finally {
        await h.close();
      }
    });

    it('edits parent views in-place via CREATE OR REPLACE VIEW when force=true without cascade=true, and rejects column-breaking 42P16 edits cleanly with 409', async () => {
      const h = createPostgresSchemaHarness();
      try {
        await h.schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f1', name: 'customer', type: 'text', required: true },
            { id: 'f2', name: 'total', type: 'number', required: true },
          ],
          listRule: '',
        });
        await h.schema.createCollection({
          name: 'view_a',
          type: 'view',
          options: { viewQueries: { postgres: 'SELECT id, customer, total FROM orders' } },
          listRule: '',
        });
        await h.schema.createCollection({
          name: 'view_b',
          type: 'view',
          options: { viewQueries: { postgres: 'SELECT id, customer FROM view_a WHERE total >= 100' } },
          listRule: '',
        });

        // 1. Metadata-only edit on parent view (no force needed) succeeds without 2BP01
        const ruleUpdated = await h.schema.updateCollection('view_a', { rlsEnabled: true });
        expect(ruleUpdated.rlsEnabled).toBe(true);

        // 2. Compatible query edit (adds filter & trailing column) with force=true, cascade=false succeeds via CREATE OR REPLACE VIEW
        const compatUpdated = await h.schema.updateCollection(
          'view_a',
          {
            options: {
              viewQueries: {
                postgres: 'SELECT id, customer, total, total * 2 AS doubled FROM orders WHERE total > 0',
              },
            },
          },
          { force: true, cascade: false }
        );
        expect(compatUpdated.schema.some((f) => f.name === 'doubled')).toBe(true);
        expect(h.hasSqlView('view_b')).toBe(true);
        expect(await h.schema.getCollection('view_b')).toBeDefined();

        // 3. Incompatible column-dropping edit (42P16) with force=true, cascade=false -> 409 (not 500 2BP01/42P16/25P02), rolls back cleanly
        let incompatErr: any;
        try {
          await h.schema.updateCollection(
            'view_a',
            {
              options: {
                viewQueries: {
                  postgres: 'SELECT id, customer FROM orders',
                },
              },
            },
            { force: true, cascade: false }
          );
        } catch (err) {
          incompatErr = err;
        }
        expect(incompatErr?.statusCode).toBe(409);
        expect(incompatErr?.data?.code).toBe('VIEW_DEPENDENCY_CASCADE_REQUIRED');
        expect(h.hasSqlView('view_a')).toBe(true);
        expect(h.hasSqlView('view_b')).toBe(true);
        const stillViewA = await h.schema.getCollection('view_a');
        expect(stillViewA?.options?.viewQueries?.postgres).toContain('doubled');

        // 4. Same column-dropping edit with force=true, cascade=true -> drops view_b, recreates view_a, cleans up incompatible view_b
        const cascaded = await h.schema.updateCollection(
          'view_a',
          {
            options: {
              viewQueries: {
                postgres: 'SELECT id, customer FROM orders',
              },
            },
          },
          { force: true, cascade: true }
        );
        expect(cascaded.schema.map((f) => f.name)).toEqual(['id', 'customer']);
        expect(h.hasSqlView('view_a')).toBe(true);
        expect(h.hasSqlView('view_b')).toBe(false);
        expect(await h.schema.getCollection('view_b')).toBeUndefined();
      } finally {
        await h.close();
      }
    });
  });

  describe('SELECT * dependent view refresh on base collection column additions', () => {
    it('refreshes SELECT * / SELECT t.* dependent view schemas & RecordService sanitization on SQLite when columns are added', async () => {
      const testDir = path.resolve(__dirname, `../.test_select_star_sqlite_${Date.now()}`);
      fs.mkdirSync(testDir, { recursive: true });
      const db = new DatabaseService(new ConfigService({ dataDir: testDir }), new NodeSqliteDriver(':memory:'));
      await db.init();
      const fts = new FtsService(db);
      const schema = new SchemaService(db, fts);
      const ruleEngine = new RuleEngine();
      const eventBus = new EventBus();
      const realtime = new RealtimeService(ruleEngine, schema);
      const records = new RecordService(db, schema, ruleEngine, eventBus, realtime, undefined, fts);

      try {
        const ordersCol = await schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f_customer', name: 'customer', type: 'text', required: true },
            { id: 'f_total', name: 'total', type: 'number', required: true },
          ],
          listRule: '',
          viewRule: '',
          createRule: '',
          updateRule: '',
          deleteRule: '',
        });

        await schema.createCollection({
          name: 'orders_alias_star',
          type: 'view',
          options: { viewQueries: { sqlite: 'SELECT o.* FROM orders o' } },
          listRule: '',
          viewRule: '',
        });

        await schema.createCollection({
          name: 'orders_bare_star',
          type: 'view',
          options: { viewQueries: { sqlite: 'SELECT * FROM orders' } },
          listRule: '',
          viewRule: '',
        });

        await schema.createCollection({
          name: 'orders_chained_star',
          type: 'view',
          options: { viewQueries: { sqlite: 'SELECT v.*, v.total * 2 AS doubled FROM orders_alias_star v' } },
          listRule: '',
          viewRule: '',
        });

        await schema.createCollection({
          name: 'orders_explicit',
          type: 'view',
          options: { viewQueries: { sqlite: 'SELECT id, customer FROM orders' } },
          listRule: '',
          viewRule: '',
        });

        // Cross-dialect-only view (no sqlite query) must not break or be deleted when orders adds columns on sqlite
        await schema.createCollection({
          name: 'orders_pg_only',
          type: 'view',
          options: { viewQueries: { sqlite: 'SELECT id FROM orders', postgres: 'SELECT o.* FROM orders o' } },
          listRule: '',
          viewRule: '',
        });
        // Simulate a view row in _collections with only a postgres query
        await db.prepare('UPDATE _collections SET options = ? WHERE name = ?').run(
          JSON.stringify({ viewQueries: { postgres: 'SELECT o.* FROM orders o' } }),
          'orders_pg_only'
        );

        // Add new columns (bool, json, hidden text, plain text) without force/cascade
        await schema.updateCollection('orders', {
          schema: [
            ...ordersCol.schema,
            { id: 'f_vip', name: 'is_vip', type: 'bool', required: true },
            { id: 'f_meta', name: 'meta', type: 'json' },
            { id: 'f_secret', name: 'secret_note', type: 'text', options: { hidden: true } },
            { id: 'f_notes', name: 'notes', type: 'text' },
          ],
        });

        const rec = await records.create(
          'orders',
          {
            customer: 'Alice',
            total: 250,
            is_vip: true,
            meta: { tier: 'gold', points: 42 },
            secret_note: 'classified',
            notes: 'priority',
          },
          { isAdmin: true }
        );

        for (const viewName of ['orders_alias_star', 'orders_bare_star', 'orders_chained_star']) {
          const viewCol = (await schema.getCollection(viewName))!;
          expect(viewCol.schema.find((f) => f.name === 'is_vip')?.type).toBe('bool');
          expect(viewCol.schema.find((f) => f.name === 'meta')?.type).toBe('json');
          expect(viewCol.schema.find((f) => f.name === 'secret_note')).toMatchObject({
            name: 'secret_note',
            type: 'text',
            options: { hidden: true },
          });
          expect(viewCol.schema.find((f) => f.name === 'notes')?.type).toBe('text');

          const listRes = await records.getList(viewName, { filter: 'notes = "priority"' }, { isAdmin: true });
          expect(listRes.items).toHaveLength(1);
          expect(listRes.items[0].is_vip).toBe(true);
          expect(typeof listRes.items[0].is_vip).toBe('boolean');
          expect(listRes.items[0].meta).toEqual({ tier: 'gold', points: 42 });
          expect(listRes.items[0].notes).toBe('priority');
          expect(listRes.items[0]).not.toHaveProperty('secret_note');

          const oneRes = await records.getOne(viewName, rec.id, undefined, { isAdmin: true });
          expect(oneRes.is_vip).toBe(true);
          expect(oneRes.meta).toEqual({ tier: 'gold', points: 42 });
          expect(oneRes).not.toHaveProperty('secret_note');
        }

        // Explicit-column view remains narrow
        expect((await schema.getCollection('orders_explicit'))?.schema.map((f) => f.name)).toEqual(['id', 'customer']);
        // Cross-dialect-only view remains intact
        expect(await schema.getCollection('orders_pg_only')).toBeDefined();

        // Updating an existing base field to hidden:true propagates to dependent views
        await schema.updateCollection('orders', {
          schema: (await schema.getCollection('orders'))!.schema.map((f) =>
            f.name === 'notes' ? { ...f, options: { ...(f.options || {}), hidden: true } } : f
          ),
        });
        expect((await schema.getCollection('orders_alias_star'))?.schema.find((f) => f.name === 'notes')?.options?.hidden).toBe(
          true
        );
        const afterHide = await records.getOne('orders_alias_star', rec.id, undefined, { isAdmin: true });
        expect(afterHide).not.toHaveProperty('notes');

        // Renaming WITH column addition still requires force=true
        await expect(schema.updateCollection('orders', {
            name: 'orders_renamed',
            schema: [
              ...(await schema.getCollection('orders'))!.schema,
              { id: 'f_tag', name: 'tag', type: 'text' },
            ],
          })).rejects.toThrow(/depend on it/);
      } finally {
        await db.close();
        if (fs.existsSync(testDir)) {
          fs.rmSync(testDir, { recursive: true, force: true });
        }
      }
    });

    it('rolls back cleanly without deleting dependent views if refreshing a view fails with an incompatibility error on column addition', async () => {
      const testDir = path.resolve(__dirname, `../.test_select_star_conflict_${Date.now()}`);
      fs.mkdirSync(testDir, { recursive: true });
      const db = new DatabaseService(new ConfigService({ dataDir: testDir }), new NodeSqliteDriver(':memory:'));
      await db.init();
      const schema = new SchemaService(db);

      try {
        const ordersCol = await schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [{ id: 'f_customer', name: 'customer', type: 'text' }],
        });
        await schema.createCollection({
          name: 'orders_star',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT o.* FROM orders o',
            },
          },
        });

        // Simulate an incompatibility error (4xx AppError, which isDependentViewIncompatibilityError treats as incompatible)
        // during automatic base-column refresh; transaction must roll back rather than deleting orders_star!
        const origInfer = ViewSchemaInferrer.infer.bind(ViewSchemaInferrer);
        const inferSpy = vi.spyOn(ViewSchemaInferrer, 'infer').mockImplementation((params: any) => {
          if (params.viewName === 'orders_star') {
            throw new AppError('Duplicate column conflict during view refresh', 400);
          }
          return origInfer(params);
        });

        try {
          await expect(schema.updateCollection('orders', {
              schema: [...ordersCol.schema, { id: 'f_notes', name: 'notes', type: 'text' }],
            })).rejects.toThrow(/Duplicate column conflict/);
        } finally {
          inferSpy.mockRestore();
        }

        expect(await schema.getCollection('orders_star')).toBeDefined();
        expect((await schema.getCollection('orders'))?.schema.map((f) => f.name)).toEqual(['customer']);
      } finally {
        await db.close();
        if (fs.existsSync(testDir)) {
          fs.rmSync(testDir, { recursive: true, force: true });
        }
      }
    });

    it('re-expands pinned PostgreSQL SELECT * / SELECT t.* views (including views with trailing columns) when columns are added', async () => {
      const backing = new NodeSqliteDriver(':memory:');
      backing.rawDb.exec(`
        CREATE TABLE "_collections" (
          id TEXT PRIMARY KEY,
          name TEXT UNIQUE NOT NULL,
          displayName TEXT,
          type TEXT NOT NULL,
          system INTEGER DEFAULT 0,
          schema TEXT DEFAULT '[]',
          indexes TEXT DEFAULT '[]',
          rlsEnabled INTEGER DEFAULT 0,
          options TEXT DEFAULT '{}',
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);

      type PgViewMeta = { columns: string[]; sql: string; expandedSql: string; deps: Set<string> };
      let tables = new Set<string>(['_collections']);
      let views = new Map<string, PgViewMeta>();
      let preTxTables = new Set<string>(tables);
      let preTxViews = new Map<string, PgViewMeta>();
      const executedSql: string[] = [];

      const cloneViews = (src: Map<string, PgViewMeta>) => {
        const next = new Map<string, PgViewMeta>();
        for (const [k, v] of src.entries()) {
          next.set(k, { columns: [...v.columns], sql: v.sql, expandedSql: v.expandedSql, deps: new Set(v.deps) });
        }
        return next;
      };

      const makePgErr = (message: string, code: string) => {
        const err: any = new Error(message);
        err.code = code;
        return err;
      };

      const getRelationCols = (relName: string): string[] => {
        if (views.has(relName)) return views.get(relName)!.columns;
        const rows = backing.rawDb.prepare(`PRAGMA table_info("${relName}")`).all() as any[];
        return rows.map((r) => r.name);
      };

      // Simulate PostgreSQL compile-time * expansion so SQLite backing stays pinned until CREATE OR REPLACE VIEW
      const expandSelectStarForPg = (selectSql: string): { expandedSql: string; columns: string[] } => {
        const m = selectSql.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\s+("?)([a-zA-Z0-9_]+)\2(?:\s+(?:AS\s+)?([a-zA-Z0-9_]+))?([\s\S]*)$/i);
        if (!m) {
          throw new Error(`Unsupported test SQL in PG mock: ${selectSql}`);
        }
        const [, selectList, , relName, alias, rest] = m;
        const relCols = getRelationCols(relName);
        if (relCols.length === 0) {
          throw makePgErr(`relation "${relName}" does not exist`, '42P01');
        }
        const qualifier = alias || relName;
        const items = selectList.split(',').map((s) => s.trim()).filter(Boolean);
        const expandedExprs: string[] = [];
        const outCols: string[] = [];

        for (const item of items) {
          if (item === '*' || item === `${qualifier}.*` || item === `${relName}.*`) {
            for (const c of relCols) {
              expandedExprs.push(`"${qualifier}"."${c}"`);
              outCols.push(c);
            }
          } else {
            expandedExprs.push(item);
            const asMatch = item.match(/\bAS\s+"?([a-zA-Z0-9_]+)"?\s*$/i);
            if (asMatch) {
              outCols.push(asMatch[1]);
            } else {
              const parts = item.split('.');
              outCols.push(parts[parts.length - 1].replace(/"/g, '').trim());
            }
          }
        }
        const aliasClause = alias ? ` "${alias}"` : '';
        return {
          expandedSql: `SELECT ${expandedExprs.join(', ')} FROM "${relName}"${aliasClause}${rest || ''}`,
          columns: outCols,
        };
      };

      const savepointStack: Array<{ name: string; tables: Set<string>; views: Map<string, PgViewMeta> }> = [];
      let inTx = false;
      let aborted = false;

      const mockClient = {
        query: async (sql: string, params?: any[]) => {
          const trimmed = sql.trim();
          executedSql.push(trimmed);
          if (/^BEGIN;?$/i.test(trimmed)) {
            inTx = true;
            aborted = false;
            preTxTables = new Set(tables);
            preTxViews = cloneViews(views);
            savepointStack.length = 0;
            backing.rawDb.exec('BEGIN');
            return { rows: [] };
          }
          if (/^SET\s+(?:LOCAL\s+)?search_path/i.test(trimmed)) return { rows: [] };
          if (/^COMMIT;?$/i.test(trimmed)) {
            inTx = false;
            aborted = false;
            savepointStack.length = 0;
            backing.rawDb.exec('COMMIT');
            return { rows: [] };
          }
          if (/^ROLLBACK;?$/i.test(trimmed)) {
            inTx = false;
            aborted = false;
            tables = new Set(preTxTables);
            views = cloneViews(preTxViews);
            savepointStack.length = 0;
            try { backing.rawDb.exec('ROLLBACK'); } catch {}
            return { rows: [] };
          }
          const spMatch = trimmed.match(/^SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (spMatch) {
            if (inTx && aborted) throw makePgErr('current transaction is aborted', '25P02');
            savepointStack.push({ name: spMatch[1], tables: new Set(tables), views: cloneViews(views) });
            backing.rawDb.exec(`SAVEPOINT ${spMatch[1]}`);
            return { rows: [] };
          }
          const rbSp = trimmed.match(/^ROLLBACK\s+TO\s+SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (rbSp) {
            const idx = savepointStack.map((s) => s.name).lastIndexOf(rbSp[1]);
            tables = new Set(savepointStack[idx].tables);
            views = cloneViews(savepointStack[idx].views);
            savepointStack.length = idx + 1;
            aborted = false;
            backing.rawDb.exec(`ROLLBACK TO SAVEPOINT ${rbSp[1]}`);
            return { rows: [] };
          }
          const relSp = trimmed.match(/^RELEASE\s+SAVEPOINT\s+([a-zA-Z0-9_]+);?$/i);
          if (relSp) {
            const idx = savepointStack.map((s) => s.name).lastIndexOf(relSp[1]);
            savepointStack.length = idx;
            backing.rawDb.exec(`RELEASE SAVEPOINT ${relSp[1]}`);
            return { rows: [] };
          }
          if (inTx && aborted) throw makePgErr('current transaction is aborted', '25P02');

          const createTblMatch = trimmed.match(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"([^"]+)"/i);
          if (createTblMatch) {
            tables.add(createTblMatch[1]);
            backing.rawDb.exec(trimmed.replace(/\bDOUBLE\s+PRECISION\b/gi, 'REAL').replace(/\bJSONB\b/gi, 'TEXT').replace(/\bBOOLEAN\b/gi, 'INTEGER'));
            return { rows: [] };
          }
          const alterAddMatch = trimmed.match(/^ALTER\s+TABLE\s+"([^"]+)"\s+ADD\s+COLUMN\s+([\s\S]+)$/i);
          if (alterAddMatch) {
            backing.rawDb.exec(
              trimmed
                .replace(/\bDOUBLE\s+PRECISION\b/gi, 'REAL')
                .replace(/\bJSONB\b/gi, 'TEXT')
                .replace(/\bBOOLEAN\b/gi, 'INTEGER')
                .replace(/\bDEFAULT\s+FALSE\b/gi, 'DEFAULT 0')
                .replace(/\bDEFAULT\s+TRUE\b/gi, 'DEFAULT 1')
            );
            return { rows: [] };
          }
          const dropViewMatch = trimmed.match(/^DROP\s+VIEW\s+IF\s+EXISTS\s+"([^"]+)"/i);
          if (dropViewMatch) {
            const vName = dropViewMatch[1];
            for (const [, meta] of views.entries()) {
              if (meta.deps.has(vName)) {
                if (inTx) aborted = true;
                throw makePgErr(`cannot drop view ${vName} because other objects depend on it`, '2BP01');
              }
            }
            views.delete(vName);
            backing.rawDb.exec(`DROP VIEW IF EXISTS "${vName}"`);
            return { rows: [] };
          }
          const createViewMatch = trimmed.match(/^CREATE\s+OR\s+REPLACE\s+VIEW\s+"([^"]+)"\s+AS\s+([\s\S]+)$/i);
          if (createViewMatch) {
            const [, vName, selectSql] = createViewMatch;
            const { expandedSql, columns } = expandSelectStarForPg(selectSql);
            const existing = views.get(vName);
            if (existing) {
              const prefixMismatch =
                columns.length < existing.columns.length ||
                existing.columns.some((col, idx) => columns[idx]?.toLowerCase() !== col.toLowerCase());
              if (prefixMismatch) {
                if (inTx) aborted = true;
                throw makePgErr(`cannot change name of view column on "${vName}"`, '42P16');
              }
            }
            const deps = new Set(ViewQueryValidator.extractReferencedCollections(selectSql, [...tables, ...views.keys()]));
            backing.rawDb.exec(`DROP VIEW IF EXISTS "${vName}"`);
            backing.rawDb.exec(`CREATE VIEW "${vName}" AS ${expandedSql}`);
            views.set(vName, { columns, sql: selectSql, expandedSql, deps });
            return { rows: [] };
          }
          if (/information_schema\.columns/i.test(trimmed)) {
            const vName = String(params?.[0] || '');
            const meta = views.get(vName);
            if (!meta) return { rows: [] };
            const pragmaRows = backing.rawDb.prepare(`PRAGMA table_info("${vName}")`).all() as any[];
            return {
              rows: pragmaRows.map((r) => ({
                name: r.name,
                type: r.type || 'text',
                is_nullable: r.notnull ? 'NO' : 'YES',
                default_value: r.dflt_value ?? null,
              })),
            };
          }
          const qSql = trimmed.replace(/\$(\d+)\b/g, '?');
          if (/^(SELECT|WITH|PRAGMA)\b/i.test(qSql)) {
            const rows = backing.rawDb.prepare(qSql).all(...(params || []));
            return { rows, rowCount: rows.length };
          }
          const info = backing.rawDb.prepare(qSql).run(...(params || []));
          return { rows: [], rowCount: info.changes };
        },
        release: () => {},
      };

      const pgDriver = new PostgresDriver({
        pool: {
          connect: async () => mockClient,
          query: async (sql: string, params?: any[]) => mockClient.query(sql, params),
          end: async () => {},
        } as any,
        schemaName: 'public',
      });
      const db = new DatabaseService(new ConfigService({ dataDir: '.' }), pgDriver);
      const schema = new SchemaService(db);
      const ruleEngine = new RuleEngine();
      const records = new RecordService(db, schema, ruleEngine, new EventBus(), new RealtimeService(ruleEngine, schema));

      try {
        const ordersCol = await schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f1', name: 'customer', type: 'text', required: true },
            { id: 'f2', name: 'total', type: 'number', required: true },
          ],
          listRule: '',
          viewRule: '',
          createRule: '',
        });

        await schema.createCollection({
          name: 'pg_orders_star',
          type: 'view',
          options: { viewQueries: { postgres: 'SELECT o.* FROM orders o' } },
          listRule: '',
          viewRule: '',
        });

        // Trailing computed column after o.* would trigger 42P16 if not dropped & recreated!
        await schema.createCollection({
          name: 'pg_orders_plus',
          type: 'view',
          options: { viewQueries: { postgres: 'SELECT o.*, o.total * 2 AS doubled FROM orders o' } },
          listRule: '',
          viewRule: '',
        });

        await schema.createCollection({
          name: 'pg_orders_chain',
          type: 'view',
          options: { viewQueries: { postgres: 'SELECT v.* FROM pg_orders_star v' } },
          listRule: '',
          viewRule: '',
        });

        // Add columns to base table without force/cascade
        await schema.updateCollection('orders', {
          schema: [
            ...ordersCol.schema,
            { id: 'f3', name: 'is_vip', type: 'bool', required: true },
            { id: 'f4', name: 'meta', type: 'json' },
          ],
        });

        await records.create(
          'orders',
          { customer: 'Alice', total: 100, is_vip: true, meta: { region: 'apac' } },
          { isAdmin: true }
        );

        expect(views.get('pg_orders_star')?.columns).toEqual(
          expect.arrayContaining(['id', 'customer', 'total', 'created', 'updated', 'is_vip', 'meta'])
        );
        expect(views.get('pg_orders_plus')?.columns).toEqual(
          expect.arrayContaining(['id', 'customer', 'total', 'created', 'updated', 'is_vip', 'meta', 'doubled'])
        );
        expect(views.get('pg_orders_chain')?.columns).toEqual(
          expect.arrayContaining(['id', 'customer', 'total', 'created', 'updated', 'is_vip', 'meta'])
        );

        for (const vName of ['pg_orders_star', 'pg_orders_plus', 'pg_orders_chain']) {
          const vCol = await schema.getCollection(vName);
          expect(vCol?.schema.find((f) => f.name === 'is_vip')?.type).toBe('bool');
          expect(vCol?.schema.find((f) => f.name === 'meta')?.type).toBe('json');

          const res = await records.getList(vName, {}, { isAdmin: true });
          expect(res.items).toHaveLength(1);
          expect(res.items[0].is_vip).toBe(true);
          expect(res.items[0].meta).toEqual({ region: 'apac' });
        }
      } finally {
        await pgDriver.close();
        await backing.close();
      }
    });

    it('recreates stale MSSQL SELECT * / SELECT t.* view column bindings and refreshes schemas when columns are added', async () => {
      const innerDriver = new NodeSqliteDriver(':memory:');
      const innerDialect = innerDriver.dialect;
      // Track MSSQL view metadata cache separately so INFORMATION_SCHEMA.COLUMNS & queries stay stale until DROP/CREATE VIEW
      const staleViewDefs = new Map<string, { sql: string; cachedCols: string[] }>();

      const expandForMssqlCache = (selectSql: string): { expandedSql: string; cols: string[] } => {
        const m = selectSql.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\s+(\[?)([a-zA-Z0-9_]+)\]?(?:\s+(?:AS\s+)?([a-zA-Z0-9_]+))?([\s\S]*)$/i);
        if (!m) return { expandedSql: selectSql, cols: ['id'] };
        const [, selectList, , relName, alias, rest] = m;
        const baseCols = staleViewDefs.has(relName)
          ? staleViewDefs.get(relName)!.cachedCols
          : (innerDriver.rawDb.prepare(`PRAGMA table_info("${relName}")`).all() as any[]).map((r) => r.name);
        const qualifier = alias || relName;
        const items = selectList.split(',').map((s) => s.trim()).filter(Boolean);
        const expandedExprs: string[] = [];
        const cols: string[] = [];
        for (const item of items) {
          if (item === '*' || item === `${qualifier}.*` || item === `${relName}.*`) {
            for (const c of baseCols) {
              expandedExprs.push(`"${qualifier}"."${c}"`);
              cols.push(c);
            }
          } else {
            expandedExprs.push(item);
            const parts = item.split('.');
            cols.push(parts[parts.length - 1].replace(/["\[\]]/g, '').trim());
          }
        }
        const aliasClause = alias ? ` "${alias}"` : '';
        return {
          expandedSql: `SELECT ${expandedExprs.join(', ')} FROM "${relName}"${aliasClause}${rest || ''}`,
          cols,
        };
      };

      const runMssqlTranslated = (sql: string) => {
        const trimmed = sql.trim();
        const dropMatch = trimmed.match(/DROP\s+VIEW\s+\[([^\]]+)\]/i);
        if (dropMatch) {
          staleViewDefs.delete(dropMatch[1]);
          innerDriver.rawDb.exec(`DROP VIEW IF EXISTS "${dropMatch[1]}"`);
          return;
        }
        const createViewMatch = trimmed.match(/^CREATE\s+VIEW\s+\[([^\]]+)\]\s+AS\s+([\s\S]+)$/i);
        if (createViewMatch) {
          const [, vName, selectSql] = createViewMatch;
          const { expandedSql, cols } = expandForMssqlCache(selectSql);
          staleViewDefs.set(vName, { sql: selectSql, cachedCols: cols });
          innerDriver.rawDb.exec(`DROP VIEW IF EXISTS "${vName}"`);
          innerDriver.rawDb.exec(`CREATE VIEW "${vName}" AS ${expandedSql}`);
          return;
        }
        const translated = trimmed
          .replace(/\[([^\]]+)\]/g, '"$1"')
          .replace(/^IF\s+NOT\s+EXISTS\s+\([\s\S]+?\)\s+(CREATE\s+TABLE\s+[\s\S]+)$/i, (_, rest) =>
            rest.replace(/^CREATE\s+TABLE\b/i, 'CREATE TABLE IF NOT EXISTS')
          )
          .replace(/\bALTER\s+TABLE\s+("[^"]+")\s+ADD\s+/gi, 'ALTER TABLE $1 ADD COLUMN ')
          .replace(/\bNVARCHAR\s*\(\s*MAX\s*\)|\bNVARCHAR\s*\(\s*\d+\s*\)/gi, 'TEXT')
          .replace(/\bFLOAT\b/gi, 'REAL')
          .replace(/\bBIT\b/gi, 'INTEGER');
        innerDriver.rawDb.exec(translated);
      };

      const wrapPrepared = (sql: string) => {
        if (/INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
          return {
            all: async (vName: string) => {
              const cached = staleViewDefs.get(vName);
              if (!cached) return [];
              const rows = innerDriver.rawDb.prepare(`PRAGMA table_info("${vName}")`).all() as any[];
              return rows
                .filter((r) => cached.cachedCols.includes(r.name))
                .map((r) => ({ name: r.name, type: r.type || 'nvarchar', IS_NULLABLE: 'YES', default_value: null }));
            },
            get: async () => undefined,
            run: async () => ({ changes: 0, lastInsertRowid: 0 }),
          };
        }
        const qSql = sql
          .replace(/\[([^\]]+)\]/g, '"$1"')
          .replace(/@p\d+/g, '?')
          .replace(/\bOFFSET\s+\?\s+ROWS\s+FETCH\s+NEXT\s+\?\s+ROWS\s+ONLY\b/i, 'LIMIT ? OFFSET ?');
        const isOffsetFirst = /\bOFFSET\s+\?\s+ROWS\s+FETCH\s+NEXT\s+\?\s+ROWS\s+ONLY\b/i.test(sql);
        const reorderParams = (p: any[]) => {
          if (!isOffsetFirst || p.length < 2) return p;
          const copy = [...p];
          const offset = copy[copy.length - 2];
          const limit = copy[copy.length - 1];
          copy[copy.length - 2] = limit;
          copy[copy.length - 1] = offset;
          return copy;
        };
        const stmt = innerDriver.prepare(qSql);
        return {
          all: async (...p: any[]) => stmt.all(...reorderParams(p)),
          get: async (...p: any[]) => stmt.get(...reorderParams(p)),
          run: async (...p: any[]) => stmt.run(...reorderParams(p)),
        };
      };

      const mssqlDialect = Object.assign(Object.create(Object.getPrototypeOf(innerDialect)), innerDialect, {
        name: 'mssql',
        placeholder: (idx: number) => `@p${idx}`,
        quoteIdentifier: (id: string) => `[${id.replace(/\]/g, ']]')}]`,
        paginationSql: (limitPh: string, offsetPh: string, hasOrderBy: boolean) => ({
          clause: `${hasOrderBy ? '' : 'ORDER BY (SELECT NULL) '}OFFSET ${offsetPh} ROWS FETCH NEXT ${limitPh} ROWS ONLY`,
          paramOrder: 'offset-first' as const,
        }),
        createTableIfNotExists: (tbl: string, colsSql: string) =>
          `IF NOT EXISTS (SELECT * FROM sys.tables) CREATE TABLE [${tbl}] (${colsSql})`,
        addColumnSql: (tbl: string, colDef: string) => `ALTER TABLE [${tbl}] ADD ${colDef}`,
        createViewSql: (vName: string, selectSql: string) => `CREATE VIEW [${vName}] AS ${selectSql}`,
        dropViewIfExists: (vName: string) => `IF OBJECT_ID('${vName}', 'V') IS NOT NULL DROP VIEW [${vName}]`,
        getViewColumnsSql: () => ({
          sql: 'SELECT COLUMN_NAME AS name, DATA_TYPE AS type, IS_NULLABLE, COLUMN_DEFAULT AS default_value FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @p1',
          mapRow: (r: any) => ({ name: r.name, type: r.type || '', notNull: r.IS_NULLABLE === 'NO', defaultValue: r.default_value, isPrimaryKey: false }),
        }),
      });

      const mssqlMockDriver: any = {
        dialect: mssqlDialect,
        isOpen: () => innerDriver.isOpen(),
        close: () => innerDriver.close(),
        exec: async (sql: string) => runMssqlTranslated(sql),
        prepare: (sql: string) => wrapPrepared(sql),
        transaction: async (fn: (tx: any) => Promise<any>) => innerDriver.transaction(async () => await fn(mssqlMockDriver)),
      };

      const db = new DatabaseService(new ConfigService({ dataDir: '.' }), mssqlMockDriver);
      await db.init();
      const schema = new SchemaService(db);
      const ruleEngine = new RuleEngine();
      const records = new RecordService(db, schema, ruleEngine, new EventBus(), new RealtimeService(ruleEngine, schema));

      try {
        const ordersCol = await schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f1', name: 'customer', type: 'text', required: true },
            { id: 'f2', name: 'total', type: 'number', required: true },
          ],
          listRule: '',
          viewRule: '',
          createRule: '',
        });

        await schema.createCollection({
          name: 'ms_orders_star',
          type: 'view',
          options: { viewQueries: { mssql: 'SELECT o.* FROM orders o' } },
          listRule: '',
          viewRule: '',
        });

        await schema.createCollection({
          name: 'ms_orders_chain',
          type: 'view',
          options: { viewQueries: { mssql: 'SELECT v.* FROM ms_orders_star v' } },
          listRule: '',
          viewRule: '',
        });

        await schema.updateCollection('orders', {
          schema: [
            ...ordersCol.schema,
            { id: 'f3', name: 'is_vip', type: 'bool', required: true },
            { id: 'f4', name: 'notes', type: 'text' },
          ],
        });

        await records.create(
          'orders',
          { customer: 'Bob', total: 300, is_vip: true, notes: 'mssql-fresh' },
          { isAdmin: true }
        );

        expect(staleViewDefs.get('ms_orders_star')?.cachedCols).toEqual(
          expect.arrayContaining(['id', 'customer', 'total', 'created', 'updated', 'is_vip', 'notes'])
        );
        expect(staleViewDefs.get('ms_orders_chain')?.cachedCols).toEqual(
          expect.arrayContaining(['id', 'customer', 'total', 'created', 'updated', 'is_vip', 'notes'])
        );

        for (const vName of ['ms_orders_star', 'ms_orders_chain']) {
          const vCol = await schema.getCollection(vName);
          expect(vCol?.schema.find((f) => f.name === 'is_vip')?.type).toBe('bool');
          expect(vCol?.schema.find((f) => f.name === 'notes')?.type).toBe('text');

          const res = await records.getList(vName, {}, { isAdmin: true });
          expect(res.items).toHaveLength(1);
          expect(res.items[0].is_vip).toBe(true);
          expect(res.items[0].notes).toBe('mssql-fresh');
        }
      } finally {
        await db.close();
      }
    });
  });
});
