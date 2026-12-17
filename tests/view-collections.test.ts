import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../src/core/config/ConfigService';
import { DatabaseService } from '../src/database/DatabaseService';
import { SchemaService } from '../src/schema/SchemaService';
import { FtsService } from '../src/records/FtsService';
import { RecordService } from '../src/records/RecordService';
import { RuleEngine } from '../src/rules/RuleEngine';
import { EventBus } from '../src/core/events/EventBus';
import { TypeGenerator } from '../src/schema/TypeGenerator';
import { OpenApiGenerator } from '../src/schema/OpenApiGenerator';
import { ViewQueryValidator } from '../src/schema/ViewQueryValidator';
import { ViewSchemaInferrer } from '../src/schema/ViewSchemaInferrer';
import { SqliteDialect } from '../src/database/dialects/SqliteDialect';
import { PostgresDialect } from '../src/database/dialects/PostgresDialect';
import { MssqlDialect } from '../src/database/dialects/MssqlDialect';
import { MssqlDriver } from '../src/database/drivers/MssqlDriver';
import { NodeSqliteDriver } from '../src/database/drivers/NodeSqliteDriver';
import { DatabaseMigrationService } from '../src/database/migration/DatabaseMigrationService';
import { LogicalSnapshotDriver } from '../src/snapshots/drivers/LogicalSnapshotDriver';
import { AnalyticsService } from '../src/analytics/AnalyticsService';
import { RealtimeService } from '../src/realtime/RealtimeService';
import { MockDataService } from '../src/records/MockDataService';
import { FileStorageService } from '../src/files/FileStorageService';
import { ForbiddenError } from '../src/core/errors/AppError';
import { AuthorizationService } from '../src/authz/AuthorizationService';

describe('True SQL View Collections (Read-Only Joins & Aggregations)', () => {
  const testDir = path.resolve(__dirname, `../.test_view_collections_${Date.now()}`);
  let db: DatabaseService;
  let fts: FtsService;
  let schema: SchemaService;
  let records: RecordService;
  let ruleEngine: RuleEngine;
  let eventBus: EventBus;
  let realtime: RealtimeService;
  let authz: AuthorizationService;

  beforeEach(async () => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testDir, { recursive: true });

    const config = new ConfigService({ dataDir: testDir });
    db = new DatabaseService(config, new NodeSqliteDriver(':memory:'));
    db.initSync();
    fts = new FtsService(db);
    schema = new SchemaService(db, fts);
    ruleEngine = new RuleEngine();
    eventBus = new EventBus();
    authz = new AuthorizationService(db, schema, ruleEngine);
    const origCreate = schema.createCollection.bind(schema);
    (schema as any).createCollection = (dto: any) => {
      const col = origCreate(dto);
      if (col && col.rlsEnabled) {
        const now = new Date().toISOString();
        db.runSync(
          `INSERT OR REPLACE INTO _resource_access (id, resourceType, resourceName, enabled, rules, system, created, updated) VALUES (?, 'collection', ?, 1, ?, 0, ?, ?)`,
          `ra_test_${col.name}`,
          col.name,
          JSON.stringify([{ subject: 'public', actions: ['list', 'view', 'export'], rowScope: 'all' }]),
          now,
          now
        );
        authz.clearCache();
      }
      return col;
    };
    schema.setPolicyLifecycleHooks({
      onCollectionDeletedSync: (name) => authz.deleteResourceAccessSync('collection', name),
      onCollectionDeleted: (name) => authz.deleteResourceAccess('collection', name),
      onCollectionRenamedSync: (oldName, newName) => authz.renameResourceAccessSync('collection', oldName, newName),
      onCollectionRenamed: (oldName, newName) => authz.renameResourceAccess('collection', oldName, newName),
      onCollectionRlsChangedSync: (name, enabled) => authz.syncCollectionRlsStateSync(name, enabled),
      onCollectionRlsChanged: (name, enabled) => authz.syncCollectionRlsState(name, enabled),
    });
    realtime = new RealtimeService(ruleEngine, schema, authz);
    records = new RecordService(db, schema, ruleEngine, eventBus, realtime, undefined, fts, authz);
  });

  afterEach(async () => {
    await db.close();
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
  });

  // ------------------------------------------------------------------
  // 1. ViewQueryValidator Security & Dialect Rules
  // ------------------------------------------------------------------
  describe('ViewQueryValidator', () => {
    it('accepts valid SELECT and CTE WITH queries', () => {
      expect(ViewQueryValidator.validate('SELECT id, name FROM users;', 'sqlite')).toBe('SELECT id, name FROM users');
      expect(
        ViewQueryValidator.validate(
          '/* comment */ WITH totals AS (SELECT user_id, COUNT(*) cnt FROM orders GROUP BY user_id) SELECT * FROM totals',
          'postgres'
        )
      ).toContain('WITH totals AS');
    });

    it('rejects empty, multi-statement, and mutating queries', () => {
      expect(() => ViewQueryValidator.validate('', 'sqlite')).toThrow();
      expect(() => ViewQueryValidator.validate('SELECT 1; DROP TABLE users', 'sqlite')).toThrow();
      expect(() => ViewQueryValidator.validate('DELETE FROM users', 'sqlite')).toThrow();
      expect(() => ViewQueryValidator.validate('INSERT INTO users VALUES ("1")', 'sqlite')).toThrow();
      expect(() => ViewQueryValidator.validate('PRAGMA table_info(users)', 'sqlite')).toThrow();
      expect(() => ViewQueryValidator.validate('SELECT * FROM users FOR UPDATE', 'postgres')).toThrow();
    });

    it('blocks sensitive system tables, auth secrets, wildcard auth projections, and self-references', () => {
      expect(() => ViewQueryValidator.validate('SELECT id, email FROM _admins', 'sqlite')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT id, email FROM main._admins', 'sqlite')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT id, email FROM [dbo].[_admins]', 'mssql')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT id FROM orders, main._admins', 'sqlite')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT id FROM _api_keys', 'sqlite')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT id, passwordHash FROM users', 'sqlite')).toThrow(/restricted column/i);
      expect(() => ViewQueryValidator.validate('SELECT id, "passwordHash" FROM users', 'sqlite')).toThrow(/restricted column/i);
      expect(() => ViewQueryValidator.validate('SELECT id, [passwordHash] FROM users', 'mssql')).toThrow(/restricted column/i);
      expect(() => ViewQueryValidator.validate('SELECT id, u."tokenKey" FROM users u', 'postgres')).toThrow(/restricted column/i);
      expect(() => ViewQueryValidator.validate("SELECT id, 'passwordHash' AS label FROM users", 'sqlite')).not.toThrow();
      expect(() => ViewQueryValidator.validate('SELECT id, tokenKey FROM users', 'sqlite')).toThrow(/restricted column/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM users', 'sqlite')).toThrow(/wildcard/i);
      expect(() => ViewQueryValidator.validate('SELECT u.* FROM orders o JOIN public.users u ON u.id = o.user_id', 'postgres')).toThrow(/wildcard/i);
      expect(() => ViewQueryValidator.validate('SELECT u.* FROM orders o JOIN users u ON u.id = o.user_id', 'sqlite')).toThrow(/wildcard/i);
      expect(() => ViewQueryValidator.validate('SELECT COUNT(*) AS total FROM users', 'sqlite')).not.toThrow();
      expect(() => ViewQueryValidator.validate('SELECT * FROM my_view', 'sqlite', 'my_view')).toThrow(/cannot reference itself/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM "public"."my_view"', 'postgres', 'my_view')).toThrow(/cannot reference itself/i);
    });

    it('rejects bare top-level ORDER BY on MSSQL views', () => {
      expect(() =>
        ViewQueryValidator.validate('SELECT id, total FROM orders ORDER BY total DESC', 'mssql')
      ).toThrow(/ORDER BY/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT TOP 10 id, total FROM orders ORDER BY total DESC', 'mssql')
      ).not.toThrow();
    });

    it('flags foreign-dialect syntax with clear hints and resolves per-dialect viewQueries strictly', () => {
      expect(() =>
        ViewQueryValidator.validate("SELECT CONVERT(VARCHAR(10), TRY_CAST(created AS DATETIME2), 23) AS day FROM orders", 'sqlite')
      ).toThrow(/MSSQL/i);
      expect(() =>
        ViewQueryValidator.validate("SELECT strftime('%Y-%m-%d', created) AS day FROM orders", 'postgres')
      ).toThrow(/strftime/i);

      const opts = {
        viewQueries: {
          sqlite: 'SELECT id FROM orders',
          postgres: 'SELECT id, now() AS ts FROM orders',
        },
      };
      expect(ViewQueryValidator.resolveViewQuery(opts, 'sqlite')).toBe('SELECT id FROM orders');
      expect(ViewQueryValidator.resolveViewQuery(opts, 'postgres')).toBe('SELECT id, now() AS ts FROM orders');
      expect(ViewQueryValidator.resolveViewQuery(opts, 'mssql')).toBe('');
    });

    it('blocks derived-table, TVF, parenthesized, ON-comma, and APPLY bypasses in FROM clauses', () => {
      // Derived-table comma-join reproducers
      expect(() =>
        ViewQueryValidator.validate('SELECT s.* FROM (SELECT 1 AS x) t, _db_configs s', 'sqlite')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT k.secretHash FROM (SELECT 1 AS x) t, _api_keys k', 'sqlite')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT u.* FROM (SELECT 1 AS x) t, users u', 'sqlite')
      ).toThrow(/wildcard/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT * FROM (SELECT 1 AS x) t, my_view', 'sqlite', 'my_view')
      ).toThrow(/cannot reference itself/i);

      // Table-valued function comma-join reproducers
      expect(() =>
        ViewQueryValidator.validate("SELECT * FROM json_each('[]') j, _db_configs s", 'sqlite')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate("SELECT u.* FROM json_each('[]') j, users u", 'sqlite')
      ).toThrow(/wildcard/i);
      expect(() =>
        ViewQueryValidator.validate(
          'SELECT * FROM unnest(ARRAY[1,2]) WITH ORDINALITY AS t(v, o), _api_keys k',
          'postgres'
        )
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate(
          "SELECT * FROM OPENJSON('[1,2]') WITH (v int '$') AS j, _api_keys k",
          'mssql'
        )
      ).toThrow(/restricted system table/i);

      // Parenthesized table lists, comma-joins after JOIN ... ON, table hints, LATERAL/ONLY, APPLY, DISTINCT ON, TOP (N)
      expect(() =>
        ViewQueryValidator.validate('SELECT u.* FROM (users) u', 'sqlite')
      ).toThrow(/wildcard/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT k.id FROM (orders o, _api_keys k)', 'sqlite')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT * FROM orders o JOIN customers c ON c.id = o.customer, _db_configs s', 'sqlite')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT u.* FROM orders o WITH (NOLOCK) JOIN users u WITH (NOLOCK) ON u.id = o.customer', 'mssql')
      ).toThrow(/wildcard/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT u.* FROM orders o CROSS APPLY users u', 'mssql')
      ).toThrow(/wildcard/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT k.id FROM orders o OUTER APPLY _api_keys k', 'mssql')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT * FROM orders o CROSS APPLY (SELECT TOP 1 id FROM _api_keys) k', 'mssql')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT * FROM LATERAL (SELECT 1) t, ONLY _api_keys k', 'postgres')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT DISTINCT ON (id) * FROM users', 'postgres')
      ).toThrow(/wildcard/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT TOP (10) PERCENT WITH TIES * FROM users', 'mssql')
      ).toThrow(/wildcard/i);
    });

    it('handles PostgreSQL dollar-quoted strings, E-escape strings, nested comments, and unterminated literals', () => {
      // Dollar-quote state desync reproducers
      expect(() =>
        ViewQueryValidator.validate("SELECT $$it's$$ AS x, secretHash FROM _api_keys -- '", 'postgres')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate("SELECT $tag$it's$$still$tag$ AS x, secretHash FROM _api_keys -- '", 'postgres')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate("SELECT $$it's$$ AS x; DROP TABLE users -- '", 'postgres')
      ).toThrow(/multiple statements/i);

      // Escape strings and nested block comments
      expect(() =>
        ViewQueryValidator.validate("SELECT E'\\'' AS x, secretHash FROM _api_keys -- '", 'postgres')
      ).toThrow(/restricted system table/i);
      expect(() =>
        ViewQueryValidator.validate("/* /* */ ' */ SELECT secretHash FROM _api_keys -- '", 'postgres')
      ).toThrow(/restricted system table/i);

      // Unterminated quotes/comments rejected
      expect(() =>
        ViewQueryValidator.validate('SELECT $$unterminated FROM orders', 'postgres')
      ).toThrow(/unterminated/i);
      expect(() =>
        ViewQueryValidator.validate("SELECT 'unterminated FROM orders", 'sqlite')
      ).toThrow(/unterminated/i);
      expect(() =>
        ViewQueryValidator.validate('SELECT /* unterminated FROM orders', 'sqlite')
      ).toThrow(/unterminated/i);

      // Legitimate dollar-quoted & E-escape literals with apostrophes/keywords/semicolons pass
      expect(() =>
        ViewQueryValidator.validate(
          "SELECT $$it's; DROP TABLE users;$$ AS note, E'can\\'t; DELETE' AS note2 FROM orders",
          'postgres'
        )
      ).not.toThrow();
    });

    it('blocks all underscore-prefixed tables, engine catalogs, and restricted server-side functions', () => {
      // Underscore-prefixed internal tables (known & future)
      for (const tbl of [
        '_webhooks',
        '_params',
        '_webhook_deliveries',
        '_audit_logs',
        '_functions',
        '_collections',
        '_future_internal_table',
      ]) {
        expect(() => ViewQueryValidator.validate(`SELECT * FROM ${tbl}`, 'sqlite')).toThrow(/restricted system table/i);
      }

      // SQLite catalogs & pragmas
      expect(() => ViewQueryValidator.validate('SELECT * FROM sqlite_master', 'sqlite')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM sqlite_schema', 'sqlite')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM sqlite_temp_master', 'sqlite')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate("SELECT * FROM pragma_table_info('users')", 'sqlite')).toThrow(/restricted/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM pragma_table_list', 'sqlite')).toThrow(/restricted system table/i);

      // PostgreSQL catalogs
      expect(() => ViewQueryValidator.validate('SELECT * FROM pg_catalog.pg_tables', 'postgres')).toThrow(/restricted system catalog/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM pg_catalog.pg_shadow', 'postgres')).toThrow(/restricted system catalog/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM pg_shadow', 'postgres')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM pg_roles', 'postgres')).toThrow(/restricted system table/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM information_schema.tables', 'postgres')).toThrow(/restricted system catalog/i);

      // MSSQL catalogs & legacy views
      expect(() => ViewQueryValidator.validate('SELECT * FROM sys.tables', 'mssql')).toThrow(/restricted system catalog/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM master.sys.sql_logins', 'mssql')).toThrow(/restricted system catalog/i);
      expect(() => ViewQueryValidator.validate('SELECT * FROM sysobjects', 'mssql')).toThrow(/restricted system table/i);

      // Restricted functions (unquoted, quoted, and schema-qualified)
      expect(() => ViewQueryValidator.validate("SELECT pg_read_file('/etc/passwd') AS f", 'postgres')).toThrow(/restricted function/i);
      expect(() => ViewQueryValidator.validate('SELECT "pg_read_file"(\'/etc/passwd\') AS f', 'postgres')).toThrow(/restricted function/i);
      expect(() => ViewQueryValidator.validate("SELECT pg_ls_dir('.') AS d", 'postgres')).toThrow(/restricted function/i);
      expect(() => ViewQueryValidator.validate("SELECT pg_catalog.pg_ls_dir('.') AS d", 'postgres')).toThrow(/restricted system function/i);
      expect(() => ViewQueryValidator.validate('SELECT pg_sleep(5) AS s', 'postgres')).toThrow(/restricted function/i);
      expect(() => ViewQueryValidator.validate("SELECT * FROM dblink('dbname=postgres', 'SELECT 1') AS t(x int)", 'postgres')).toThrow(/restricted function/i);
      expect(() => ViewQueryValidator.validate("SELECT lo_import('/etc/passwd') AS oid", 'postgres')).toThrow(/restricted function/i);
      expect(() => ViewQueryValidator.validate("SELECT table_to_xml('users', true, false, '') AS x", 'postgres')).toThrow(/restricted function/i);
      expect(() => ViewQueryValidator.validate("SELECT load_extension('evil.so')", 'sqlite')).toThrow(/restricted function/i);
      expect(() => ViewQueryValidator.validate("SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x;', 'SELECT 1')", 'mssql')).toThrow(/restricted function/i);
    });

    it('allows legitimate SQL FROM expressions, TVF joins with user tables, and custom pg_ collections', () => {
      expect(() =>
        ViewQueryValidator.validate(
          "SELECT EXTRACT(YEAR FROM created) AS yr, TRIM(BOTH ' ' FROM name) AS clean_name FROM orders WHERE status IS DISTINCT FROM 'cancelled'",
          'postgres'
        )
      ).not.toThrow();

      expect(() =>
        ViewQueryValidator.validate(
          "SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer AND LEFT(c.name, 3) = 'Ali'",
          'sqlite'
        )
      ).not.toThrow();

      expect(() =>
        ViewQueryValidator.validate(
          "SELECT o.id, j.value FROM orders o, json_each('[]') j",
          'sqlite'
        )
      ).not.toThrow();

      expect(() =>
        ViewQueryValidator.validate('SELECT id, total FROM pg_summary', 'postgres')
      ).not.toThrow();
    });
  });

  // ------------------------------------------------------------------
  // 2. Dialects & MssqlDriver CTE qualification
  // ------------------------------------------------------------------
  describe('Dialects & Driver View DDL', () => {
    it('generates view DDL across SQLite, Postgres, and MSSQL dialects', () => {
      const sqlite = new SqliteDialect();
      const pg = new PostgresDialect();
      const mssql = new MssqlDialect();

      expect(sqlite.createViewSql('kpi_view', 'SELECT 1 AS c')).toBe('CREATE VIEW "kpi_view" AS SELECT 1 AS c');
      expect(sqlite.dropViewIfExists('kpi_view')).toBe('DROP VIEW IF EXISTS "kpi_view"');

      expect(pg.createViewSql('kpi_view', 'SELECT 1 AS c')).toBe('CREATE OR REPLACE VIEW "kpi_view" AS SELECT 1 AS c');
      expect(pg.dropViewIfExists('kpi_view')).toBe('DROP VIEW IF EXISTS "kpi_view"');
      expect(pg.dropViewIfExists('kpi_view', true)).toBe('DROP VIEW IF EXISTS "kpi_view" CASCADE');
      expect(pg.dropTableIfExists('orders')).toBe('DROP TABLE IF EXISTS "orders"');
      expect(pg.dropTableIfExists('orders', true)).toBe('DROP TABLE IF EXISTS "orders" CASCADE');
      expect(pg.renameViewSql('old_v', 'new_v')).toBe('ALTER VIEW "old_v" RENAME TO "new_v"');

      expect(mssql.createViewSql('kpi_view', 'SELECT 1 AS c')).toBe('CREATE VIEW [kpi_view] AS SELECT 1 AS c');
      expect(mssql.dropViewIfExists('kpi_view')).toContain("OBJECT_ID('kpi_view', 'V')");
      expect(mssql.getViewColumnsSql('kpi_view').sql).toContain('INFORMATION_SCHEMA.COLUMNS');
    });

    it('does not schema-qualify CTE names in MssqlDriver.qualifySql', () => {
      const driver = new MssqlDriver({
        connectionPool: { request: () => ({}) },
        schemaName: 'app_sales',
      });
      const sql = 'WITH order_totals AS (SELECT customer_id, SUM(amount) AS total FROM orders GROUP BY customer_id) SELECT * FROM order_totals';
      const qualified = driver.qualifySql(sql);
      expect(qualified).toContain('FROM [app_sales].[orders]');
      expect(qualified).toContain('FROM order_totals');
      expect(qualified).not.toContain('[app_sales].[order_totals]');
    });
  });

  // ------------------------------------------------------------------
  // 3. End-to-End SQLite Joins, KPI Rollups, Inference & Safeguards
  // ------------------------------------------------------------------
  describe('SQLite Join & Aggregation Views + Inference + Safeguards', () => {
    beforeEach(async () => {
      await schema.createCollection({
        name: 'customers',
        type: 'base',
        schema: [
          { id: 'f_name', name: 'name', type: 'text', required: true },
          { id: 'f_email', name: 'contact_email', type: 'email' },
          { id: 'f_vip', name: 'is_vip', type: 'bool' },
          { id: 'f_tier', name: 'tier', type: 'select', options: { values: ['free', 'pro', 'enterprise'] } },
        ],
        rlsEnabled: true,
        viewRule: '',
      });

      await schema.createCollection({
        name: 'orders',
        type: 'base',
        schema: [
          { id: 'f_cust', name: 'customer', type: 'relation', options: { collectionId: 'customers' }, required: true },
          { id: 'f_amount', name: 'amount', type: 'number', required: true },
          { id: 'f_paid', name: 'paid', type: 'bool' },
          { id: 'f_meta', name: 'meta', type: 'json' },
          { id: 'f_ordered', name: 'ordered_at', type: 'date' },
        ],
        rlsEnabled: true,
        viewRule: '',
      });

      const c1 = await records.create('customers', {
        id: 'cust_1',
        name: 'Alice',
        contact_email: 'alice@example.com',
        is_vip: true,
        tier: 'pro',
      }, { isAdmin: true });
      const c2 = await records.create('customers', {
        id: 'cust_2',
        name: 'Bob',
        contact_email: 'bob@example.com',
        is_vip: false,
        tier: 'free',
      }, { isAdmin: true });

      await records.create('orders', {
        id: 'ord_1',
        customer: c1.id,
        amount: 120.5,
        paid: true,
        meta: { channel: 'web' },
        ordered_at: '2026-10-01T10:00:00.000Z',
      }, { isAdmin: true });
      await records.create('orders', {
        id: 'ord_2',
        customer: c1.id,
        amount: 79.5,
        paid: true,
        meta: { channel: 'mobile' },
        ordered_at: '2026-10-02T10:00:00.000Z',
      }, { isAdmin: true });
      await records.create('orders', {
        id: 'ord_3',
        customer: c2.id,
        amount: 40,
        paid: false,
        meta: { channel: 'web' },
        ordered_at: '2026-10-03T10:00:00.000Z',
      }, { isAdmin: true });
    });

    it('infers join column types (including relation, select, email, bool, json, date) and supports expand & rules', async () => {
      await authz.setResourceAccess('collection', 'customers', {
        enabled: true,
        rules: [{ subject: 'public', actions: ['list', 'view'], rowScope: 'all' }],
      });
      const viewCol = await schema.createCollection({
        name: 'order_details',
        type: 'view',
        rlsEnabled: true,
        options: {
          viewQueries: {
            sqlite: `
              SELECT
                o.id AS id,
                o.customer AS customer,
                o.amount AS amount,
                o.paid AS paid,
                o.meta AS meta,
                o.ordered_at AS ordered_at,
                c.name AS customer_name,
                c.contact_email AS customer_email,
                c.tier AS customer_tier,
                o.created AS created
              FROM orders o
              JOIN customers c ON c.id = o.customer
            `,
          },
        },
      });
      await authz.setResourceAccess('collection', 'order_details', {
        enabled: true,
        rules: [
          { subject: 'public', actions: ['list'], rowScope: 'filtered', condition: 'customer = @request.auth.id || paid = true' },
          { subject: 'public', actions: ['view'], rowScope: 'filtered', condition: 'paid = true' },
        ],
      });

      expect(viewCol.type).toBe('view');
      expect(viewCol.rlsEnabled).toBe(true);

      const fieldMap = new Map(viewCol.schema.map((f) => [f.name, f]));
      expect(fieldMap.get('customer')?.type).toBe('relation');
      expect(fieldMap.get('customer')?.options?.collectionId).toBe('customers');
      expect(fieldMap.get('amount')?.type).toBe('number');
      expect(fieldMap.get('paid')?.type).toBe('bool');
      expect(fieldMap.get('meta')?.type).toBe('json');
      expect(fieldMap.get('ordered_at')?.type).toBe('date');
      expect(fieldMap.get('customer_email')?.type).toBe('email');
      expect(fieldMap.get('customer_tier')?.type).toBe('select');
      expect(fieldMap.get('customer_tier')?.options?.values).toEqual(['free', 'pro', 'enterprise']);

      expect(await fts.hasFtsIndex('order_details')).toBe(false);

      const listRes = await records.getList('order_details', { expand: 'customer', sort: '-amount' });
      expect(listRes.totalItems).toBe(2);
      expect(listRes.items[0].id).toBe('ord_1');
      expect(listRes.items[0].paid).toBe(true);
      expect(listRes.items[0].meta).toEqual({ channel: 'web' });
      expect(listRes.items[0].expand?.customer?.name).toBe('Alice');

      const bobRes = await records.getList('order_details', {}, { id: 'cust_2' });
      expect(bobRes.totalItems).toBe(3);

      const searchRes = await records.getList('order_details', { search: 'Alice' });
      expect(searchRes.totalItems).toBe(2);

      await expect(records.getOne('order_details', 'ord_3')).rejects.toThrow(/denied|not allowed/i);
      const oneRes = await records.getOne('order_details', 'ord_1');
      expect(oneRes.customer_name).toBe('Alice');
    });

    it('supports id-less KPI aggregation views without created/id columns', async () => {
      const kpiCol = await schema.createCollection({
        name: 'customer_kpis',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT
                c.tier AS tier,
                COUNT(o.id) AS order_count,
                SUM(o.amount) AS total_spent
              FROM customers c
              LEFT JOIN orders o ON o.customer = c.id
              GROUP BY c.tier
            `,
          },
        },
        rlsEnabled: true,
        viewRule: '',
      });

      const fieldMap = new Map(kpiCol.schema.map((f) => [f.name, f]));
      expect(fieldMap.get('tier')?.type).toBe('select');
      expect(fieldMap.get('order_count')?.type).toBe('number');
      expect(fieldMap.get('total_spent')?.type).toBe('number');

      const listRes = await records.getList('customer_kpis', { sort: '-total_spent' });
      expect(listRes.totalItems).toBe(2);
      expect(listRes.items[0].tier).toBe('pro');
      expect(listRes.items[0].order_count).toBe(2);
      expect(listRes.items[0].total_spent).toBe(200);

      const defaultSortRes = await records.getList('customer_kpis', {});
      expect(defaultSortRes.totalItems).toBe(2);

      await expect(records.getOne('customer_kpis', 'pro')).rejects.toThrow(/does not expose an 'id' column/i);

      const csvExport = await records.exportRecords('customer_kpis', 'csv');
      const headerLine = String(csvExport.data).split(/\r?\n/)[0];
      expect(headerLine).toBe('tier,order_count,total_spent');
    });

    it('fails fast at save time (WHERE 1 = 0) if view references non-existent table or column', () => {
      expect(() =>
        schema.createCollection({
          name: 'broken_view',
          type: 'view',
          options: {
            viewQueries: { sqlite: 'SELECT nonexistent_col FROM orders' },
          },
        })
      ).toThrow(/no such column/i);
      expect(schema.getCollection('broken_view')).toBeUndefined();
    });

    it('enforces Policy Safeguard and reports Schema Diff when editing an existing view', async () => {
      await schema.createCollection({
        name: 'guarded_view',
        type: 'view',
        rlsEnabled: true,
        options: {
          viewQueries: { sqlite: 'SELECT id, amount, paid FROM orders' },
        },
      });

      // Preview removing 'paid' shows schemaDiff
      const preview = await schema.previewViewQuery({
        name: 'guarded_view',
        viewQueries: { sqlite: 'SELECT id, amount FROM orders' },
        dialect: 'sqlite',
      });
      expect(preview.valid).toBe(true);
      expect(preview.schemaDiff?.removed.map((c) => c.name)).toEqual(['paid']);
      expect(preview.schemaDiff?.hasBreakingChanges).toBe(true);

      // Inactive dialect preview runs static validation only
      const pgPreview = await schema.previewViewQuery({
        name: 'guarded_view',
        viewQueries: { postgres: 'SELECT id, amount FROM orders' },
        dialect: 'postgres',
      });
      expect(pgPreview.valid).toBe(true);
      expect(pgPreview.staticOnly).toBe(true);

      // Updating the view query succeeds
      const updated = await schema.updateCollection('guarded_view', {
        options: { viewQueries: { sqlite: 'SELECT id, amount FROM orders' } },
      });
      expect(updated.schema.map((f) => f.name)).toEqual(['id', 'amount']);

      // Creating a rule condition referencing dropped 'paid' column is rejected
      await expect(
        authz.setResourceAccess('collection', 'guarded_view', {
          enabled: true,
          rules: [{ subject: 'public', actions: ['list'], rowScope: 'filtered', condition: 'paid = true' }],
        })
      ).rejects.toThrow(/missing|unknown|not found|column|field/i);
    });

    it('rejects view policy creation when condition references a missing column', async () => {
      await schema.createCollection({
        name: 'validated_policy_view',
        type: 'view',
        rlsEnabled: true,
        options: { viewQueries: { sqlite: 'SELECT id, amount FROM orders' } },
      });

      await expect(
        authz.setResourceAccess('collection', 'validated_policy_view', {
          enabled: true,
          rules: [{ subject: 'public', actions: ['list'], rowScope: 'filtered', condition: 'missing_col = 1' }],
        })
      ).rejects.toThrow(/missing_col/i);

      await expect(
        authz.setResourceAccess('collection', 'validated_policy_view', {
          enabled: true,
          rules: [{ subject: 'public', actions: ['create'], rowScope: 'all' }],
        })
      ).rejects.toThrow(/read-only/i);
    });

    it('enforces read-only 405 on create, update, delete, importRecords, and MockDataService', async () => {
      await schema.createCollection({
        name: 'readonly_orders',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, amount FROM orders' } },
      });

      await expect(records.create('readonly_orders', { amount: 10 })).rejects.toMatchObject({ statusCode: 405 });
      await expect(records.update('readonly_orders', 'ord_1', { amount: 10 })).rejects.toMatchObject({ statusCode: 405 });
      await expect(records.delete('readonly_orders', 'ord_1')).rejects.toMatchObject({ statusCode: 405 });
      await expect(records.importRecords('readonly_orders', [{ amount: 10 }])).rejects.toMatchObject({ statusCode: 405 });

      const files = new FileStorageService(new ConfigService({ dataDir: testDir }));
      const mockData = new MockDataService(db, schema, files, eventBus, realtime);
      await expect(mockData.generate('readonly_orders', { count: 2 })).rejects.toMatchObject({ statusCode: 405 });
    });

    it('supports updating viewQueries and deleting view cleanly', async () => {
      await schema.createCollection({
        name: 'dynamic_view',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, amount FROM orders' } },
        rlsEnabled: true,
      });

      const updated = await schema.updateCollection('dynamic_view', {
        options: { viewQueries: { sqlite: 'SELECT id, amount, paid FROM orders WHERE paid = 1' } },
      });
      expect(updated.schema.map((f) => f.name)).toEqual(['id', 'amount', 'paid']);
      const list = await records.getList('dynamic_view');
      expect(list.totalItems).toBe(2);

      await schema.deleteCollection('dynamic_view');
      expect(schema.getCollection('dynamic_view')).toBeUndefined();
      const viewRow = db.prepareSync("SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'dynamic_view'").get();
      expect(viewRow).toBeUndefined();
    });

    it('previews and validates view queries cleanly without leaving temporary views behind', async () => {
      const okPreview = await schema.previewViewQuery({
        name: 'preview_orders',
        viewQueries: {
          sqlite: 'SELECT o.id, o.amount, c.tier FROM orders o JOIN customers c ON c.id = o.customer ORDER BY o.amount DESC',
        },
        dialect: 'sqlite',
        limit: 2,
      });
      expect(okPreview.valid).toBe(true);
      expect(okPreview.rows).toHaveLength(2);
      expect(okPreview.schema.map((f) => [f.name, f.type])).toEqual([
        ['id', 'text'],
        ['amount', 'number'],
        ['tier', 'select'],
      ]);

      const badPreview = await schema.previewViewQuery({
        viewQueries: { sqlite: 'SELECT * FROM nonexistent_table' },
        dialect: 'sqlite',
      });
      expect(badPreview.valid).toBe(false);
      expect(badPreview.error).toBeTruthy();

      const leftover = db.prepareSync("SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE '_nodestack_preview_%'").all();
      expect(leftover).toHaveLength(0);
    });

    it('masks auth email projections unless emailVisibility is true, caller is owner, or caller is admin, and blocks non-admin filter probing', async () => {
      await schema.createCollection({
        name: 'members',
        type: 'auth',
        schema: [{ id: 'f_nick', name: 'nickname', type: 'text' }],
        rlsEnabled: true,
        viewRule: '',
      });

      const hiddenMember = await records.create('members', {
        id: 'mem_hidden',
        email: 'secret@example.com',
        password: 'Password123!',
        emailVisibility: false,
        nickname: 'SecretUser',
      }, { isAdmin: true });

      const publicMember = await records.create('members', {
        id: 'mem_public',
        email: 'public@example.com',
        password: 'Password123!',
        emailVisibility: true,
        nickname: 'PublicUser',
      }, { isAdmin: true });

      // 1. View projecting aliased auth email + expression without emailVisibility or id
      await schema.createCollection({
        name: 'member_contacts_masked',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id AS row_id, nickname, email AS member_email, LOWER(email) AS lower_email FROM members',
          },
        },
        rlsEnabled: true,
        viewRule: '',
      });

      const anonList = await records.getList('member_contacts_masked', { sort: 'nickname' });
      expect(anonList.totalItems).toBe(2);
      expect(anonList.items[0].member_email).toBeUndefined();
      expect(anonList.items[0].lower_email).toBeUndefined();
      expect(anonList.items[1].member_email).toBeUndefined();

      // Non-admin filter/search probing on authEmail column must be rejected / not leak
      await expect(
        records.getList('member_contacts_masked', { filter: "member_email = 'secret@example.com'" })
      ).rejects.toThrow(/Invalid filter field/i);

      const anonSearch = await records.getList('member_contacts_masked', { search: 'secret@example.com' });
      expect(anonSearch.totalItems).toBe(0);

      // Admin sees projected emails
      const adminList = await records.getList('member_contacts_masked', { sort: 'nickname' }, { isAdmin: true });
      expect(adminList.items.map((r) => r.member_email)).toEqual(['public@example.com', 'secret@example.com']);

      // 2. View projecting auth id and emailVisibility preserves per-row visibility & owner access
      await schema.createCollection({
        name: 'member_contacts_with_vis',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT m.id AS uid, m.nickname, m.email AS contact_email, m.emailVisibility AS vis FROM members m',
          },
        },
        rlsEnabled: true,
      });

      const anonVisList = await records.getList('member_contacts_with_vis', { sort: 'nickname' });
      const pubRow = anonVisList.items.find((r) => r.uid === publicMember.id);
      const hidRow = anonVisList.items.find((r) => r.uid === hiddenMember.id);
      expect(pubRow?.contact_email).toBe('public@example.com');
      expect(hidRow?.contact_email).toBeUndefined();

      // Owner sees their own hidden email
      const ownerList = await records.getList('member_contacts_with_vis', {}, { id: hiddenMember.id });
      const ownerRow = ownerList.items.find((r) => r.uid === hiddenMember.id);
      expect(ownerRow?.contact_email).toBe('secret@example.com');

      // 3. Rejects wildcard projections over custom auth collections (direct, aliased, and CTE)
      expect(() =>
        schema.createCollection({
          name: 'leaky_members_1',
          type: 'view',
          options: { viewQueries: { sqlite: 'SELECT * FROM members' } },
        })
      ).toThrow(/wildcard/i);

      expect(() =>
        schema.createCollection({
          name: 'leaky_members_2',
          type: 'view',
          options: { viewQueries: { sqlite: 'SELECT m.* FROM members m' } },
        })
      ).toThrow(/wildcard/i);

      const previewLeak = await schema.previewViewQuery({
        viewQueries: { sqlite: 'SELECT m.* FROM members m' },
        dialect: 'sqlite',
      });
      expect(previewLeak.valid).toBe(false);
      expect(previewLeak.error).toMatch(/wildcard/i);
    });

    it('enforces row-level policies on authEmail view columns and auth email columns while still blocking client filter probing', async () => {
      await schema.createCollection({
        name: 'auth_customers',
        type: 'auth',
        rlsEnabled: true,
        schema: [{ id: 'f_nick', name: 'nickname', type: 'text' }],
      });
      const authColPol = await authz.setResourceAccess('collection', 'auth_customers', {
        enabled: true,
        rules: [{ subject: 'authenticated', actions: ['list', 'view', 'export'], rowScope: 'filtered', condition: 'email = @request.auth.email' }],
      });

      const alice = await records.create('auth_customers', {
        id: 'cust_alice',
        email: 'alice@example.com',
        password: 'Password123!',
        emailVisibility: false,
        nickname: 'Alice',
      }, { isAdmin: true });

      const bob = await records.create('auth_customers', {
        id: 'cust_bob',
        email: 'bob@example.com',
        password: 'Password123!',
        emailVisibility: false,
        nickname: 'Bob',
      }, { isAdmin: true });

      const banned = await records.create('auth_customers', {
        id: 'cust_banned',
        email: 'banned@example.com',
        password: 'Password123!',
        emailVisibility: false,
        nickname: 'Banned',
      }, { isAdmin: true });

      await schema.createCollection({
        name: 'auth_customer_orders_view',
        type: 'view',
        rlsEnabled: true,
        options: {
          viewQueries: {
            sqlite: 'SELECT id AS uid, nickname, email AS customer_email FROM auth_customers',
          },
        },
      });
      const viewPol = await authz.setResourceAccess('collection', 'auth_customer_orders_view', {
        enabled: true,
        rules: [{ subject: 'authenticated', actions: ['list', 'view', 'export'], rowScope: 'filtered', condition: 'customer_email = @request.auth.email' }],
      });

      const aliceAuth = { id: alice.id, email: 'alice@example.com' };

      // 1. View ownership policy: Alice gets only her row (not 403), both in getList and exportRecords
      const aliceViewList = await records.getList('auth_customer_orders_view', {}, aliceAuth);
      expect(aliceViewList.totalItems).toBe(1);
      expect(aliceViewList.items.map((r) => r.uid)).toEqual([alice.id]);

      const aliceViewExport = await records.exportRecords('auth_customer_orders_view', 'json', {}, aliceAuth);
      const aliceExportItems = JSON.parse(aliceViewExport.data);
      expect(aliceExportItems.map((r: any) => r.uid)).toEqual([alice.id]);

      // Valid client filter composes with authEmail policy
      const aliceFilteredView = await records.getList('auth_customer_orders_view', { filter: "nickname = 'Alice'" }, aliceAuth);
      expect(aliceFilteredView.totalItems).toBe(1);
      expect(aliceFilteredView.items[0].uid).toBe(alice.id);

      // Non-admin client filter probing on authEmail view column is still rejected (400)
      await expect(
        records.getList('auth_customer_orders_view', { filter: "customer_email = 'bob@example.com'" }, aliceAuth)
      ).rejects.toThrow(/Invalid filter field/i);

      // Unauthenticated guest is denied with 403 Forbidden
      await expect(records.getList('auth_customer_orders_view')).rejects.toThrow(ForbiddenError);

      // Admin sees all rows and can filter by customer_email
      const adminViewList = await records.getList(
        'auth_customer_orders_view',
        { filter: "customer_email = 'bob@example.com'" },
        { isAdmin: true }
      );
      expect(adminViewList.totalItems).toBe(1);
      expect(adminViewList.items[0].uid).toBe(bob.id);

      // 2. View negative policy on authEmail column must filter out banned row (never fail-open)
      await authz.setResourceAccess('collection', 'auth_customer_orders_view', {
        enabled: true,
        rules: [{ subject: 'authenticated', actions: ['list', 'view', 'export'], rowScope: 'filtered', condition: 'customer_email != "banned@example.com"' }],
      });

      const nonAdminNegView = await records.getList('auth_customer_orders_view', { sort: 'nickname' }, aliceAuth);
      expect(nonAdminNegView.items.map((r) => r.uid)).toEqual([alice.id, bob.id]);
      expect(nonAdminNegView.items.some((r) => r.uid === banned.id)).toBe(false);

      const negExport = await records.exportRecords('auth_customer_orders_view', 'json', { sort: 'nickname' }, aliceAuth);
      const negExportItems = JSON.parse(negExport.data);
      expect(negExportItems.map((r: any) => r.uid)).toEqual([alice.id, bob.id]);

      await expect(
        records.getList('auth_customer_orders_view', { filter: "customer_email = 'banned@example.com'" }, aliceAuth)
      ).rejects.toThrow(/Invalid filter field/i);

      // 3. Auth collection policies on 'email' (ownership + negative) work for non-admins while blocking ?filter=email
      const aliceAuthList = await records.getList('auth_customers', {}, aliceAuth);
      expect(aliceAuthList.items.map((r) => r.id)).toEqual([alice.id]);

      const aliceAuthExport = await records.exportRecords('auth_customers', 'json', {}, aliceAuth);
      expect(JSON.parse(aliceAuthExport.data).map((r: any) => r.id)).toEqual([alice.id]);

      await expect(
        records.getList('auth_customers', { filter: "email = 'bob@example.com'" }, aliceAuth)
      ).rejects.toThrow(/Invalid filter field 'email'/i);

      await authz.setResourceAccess('collection', 'auth_customers', {
        enabled: true,
        rules: [{ subject: 'authenticated', actions: ['list', 'view', 'export'], rowScope: 'filtered', condition: 'email != "banned@example.com"' }],
      });

      const nonAdminNegAuth = await records.getList('auth_customers', { sort: 'nickname' }, aliceAuth);
      expect(nonAdminNegAuth.items.map((r) => r.id)).toEqual([alice.id, bob.id]);

      const nonAdminNegAuthExport = await records.exportRecords('auth_customers', 'json', { sort: 'nickname' }, aliceAuth);
      expect(JSON.parse(nonAdminNegAuthExport.data).map((r: any) => r.id)).toEqual([alice.id, bob.id]);

      await expect(
        records.getList('auth_customers', { filter: "email = 'banned@example.com'" }, aliceAuth)
      ).rejects.toThrow(/Invalid filter field 'email'/i);
    });

    it('prevents cross-alias email leaks in self-join / multi-alias views', async () => {
      await schema.createCollection({
        name: 'market_users',
        type: 'auth',
        schema: [{ id: 'f_handle', name: 'handle', type: 'text' }],
        rlsEnabled: true,
      });
      await schema.createCollection({
        name: 'market_deals',
        type: 'base',
        schema: [
          { id: 'f_buyer', name: 'buyer_id', type: 'text', required: true },
          { id: 'f_seller', name: 'seller_id', type: 'text', required: true },
        ],
        rlsEnabled: true,
      });

      const buyer = await records.create('market_users', {
        id: 'usr_buyer',
        email: 'buyer@example.com',
        password: 'Password123!',
        emailVisibility: false,
        handle: 'buyer',
      }, { isAdmin: true });

      const seller = await records.create('market_users', {
        id: 'usr_seller',
        email: 'seller@example.com',
        password: 'Password123!',
        emailVisibility: false,
        handle: 'seller',
      }, { isAdmin: true });

      const pubBuyer = await records.create('market_users', {
        id: 'usr_pub_buyer',
        email: 'pub_buyer@example.com',
        password: 'Password123!',
        emailVisibility: true,
        handle: 'pub_buyer',
      }, { isAdmin: true });

      await records.create('market_deals', { id: 'deal_priv', buyer_id: buyer.id, seller_id: seller.id }, { isAdmin: true });
      await records.create('market_deals', { id: 'deal_mix', buyer_id: pubBuyer.id, seller_id: seller.id }, { isAdmin: true });

      // 1. Self-join projecting both buyer & seller id/email/emailVisibility
      const dealView = await schema.createCollection({
        name: 'deal_participants',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT d.id AS deal_id,
                     buyer.id AS buyer_id, buyer.email AS buyer_email, buyer.emailVisibility AS buyer_vis,
                     seller.id AS seller_id, seller.email AS seller_email, seller.emailVisibility AS seller_vis
              FROM market_deals d
              JOIN market_users buyer ON buyer.id = d.buyer_id
              JOIN market_users seller ON seller.id = d.seller_id
            `,
          },
        },
        rlsEnabled: true,
      });

      const buyerEmailField = dealView.schema.find((f) => f.name === 'buyer_email');
      const sellerEmailField = dealView.schema.find((f) => f.name === 'seller_email');
      expect(buyerEmailField?.options?.authEmail).toBe(true);
      expect(buyerEmailField?.options?.authIdField).toBe('buyer_id');
      expect(buyerEmailField?.options?.authEmailVisibilityField).toBe('buyer_vis');
      expect(sellerEmailField?.options?.authEmail).toBe(true);
      expect(sellerEmailField?.options?.authIdField).toBe('seller_id');
      expect(sellerEmailField?.options?.authEmailVisibilityField).toBe('seller_vis');

      // Buyer sees ONLY buyer_email, never private seller_email
      const buyerView = await records.getList('deal_participants', {}, { id: buyer.id, collection: 'market_users' });
      const buyerPrivRow = buyerView.items.find((r) => r.deal_id === 'deal_priv');
      expect(buyerPrivRow?.buyer_email).toBe('buyer@example.com');
      expect(buyerPrivRow?.seller_email).toBeUndefined();

      // Seller sees ONLY seller_email, never private buyer_email
      const sellerView = await records.getList('deal_participants', {}, { id: seller.id, collection: 'market_users' });
      const sellerPrivRow = sellerView.items.find((r) => r.deal_id === 'deal_priv');
      expect(sellerPrivRow?.seller_email).toBe('seller@example.com');
      expect(sellerPrivRow?.buyer_email).toBeUndefined();

      // Anonymous sees public buyer_email on deal_mix, never private seller_email
      const anonView = await records.getList('deal_participants', {});
      const anonMixRow = anonView.items.find((r) => r.deal_id === 'deal_mix');
      expect(anonMixRow?.buyer_email).toBe('pub_buyer@example.com');
      expect(anonMixRow?.seller_email).toBeUndefined();

      // Admin sees both
      const adminView = await records.getList('deal_participants', {}, { isAdmin: true });
      const adminPrivRow = adminView.items.find((r) => r.deal_id === 'deal_priv');
      expect(adminPrivRow?.buyer_email).toBe('buyer@example.com');
      expect(adminPrivRow?.seller_email).toBe('seller@example.com');

      // 2. Self-join omitting seller_id & seller_vis: seller_email must NOT link to buyer_id / buyer_vis
      const partialView = await schema.createCollection({
        name: 'deal_partial_participants',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT d.id AS deal_id,
                     buyer.id AS buyer_id, buyer.email AS buyer_email, buyer.emailVisibility AS buyer_vis,
                     seller.email AS seller_email
              FROM market_deals d
              JOIN market_users buyer ON buyer.id = d.buyer_id
              JOIN market_users seller ON seller.id = d.seller_id
            `,
          },
        },
        rlsEnabled: true,
      });
      const partialSellerField = partialView.schema.find((f) => f.name === 'seller_email');
      expect(partialSellerField?.options?.authEmail).toBe(true);
      expect(partialSellerField?.options?.authIdField).toBeUndefined();
      expect(partialSellerField?.options?.authEmailVisibilityField).toBeUndefined();

      const buyerPartial = await records.getList('deal_partial_participants', {}, { id: buyer.id, collection: 'market_users' });
      expect(buyerPartial.items.find((r) => r.deal_id === 'deal_priv')?.seller_email).toBeUndefined();
      expect(buyerPartial.items.find((r) => r.deal_id === 'deal_mix')?.seller_email).toBeUndefined();

      // 3. Cross-alias expression COALESCE(buyer.email, seller.email) fails closed (no authIdField/vis)
      const coalescedView = await schema.createCollection({
        name: 'deal_coalesced_contact',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT d.id AS deal_id,
                     buyer.id AS buyer_id, buyer.emailVisibility AS buyer_vis,
                     seller.id AS seller_id, seller.emailVisibility AS seller_vis,
                     COALESCE(buyer.email, seller.email) AS contact
              FROM market_deals d
              JOIN market_users buyer ON buyer.id = d.buyer_id
              JOIN market_users seller ON seller.id = d.seller_id
            `,
          },
        },
        rlsEnabled: true,
      });
      const coalescedField = coalescedView.schema.find((f) => f.name === 'contact');
      expect(coalescedField?.options?.authEmail).toBe(true);
      expect(coalescedField?.options?.authIdField).toBeUndefined();
      expect(coalescedField?.options?.authEmailVisibilityField).toBeUndefined();

      const buyerCoal = await records.getList('deal_coalesced_contact', {}, { id: buyer.id, collection: 'market_users' });
      expect(buyerCoal.items.find((r) => r.deal_id === 'deal_priv')?.contact).toBeUndefined();
      const adminCoal = await records.getList('deal_coalesced_contact', {}, { isAdmin: true });
      expect(adminCoal.items.find((r) => r.deal_id === 'deal_priv')?.contact).toBe('buyer@example.com');
      await expect(
        records.getList('deal_coalesced_contact', { filter: "contact = 'buyer@example.com'" })
      ).rejects.toThrow(/Invalid filter field/i);
    });

    it('tracks authEmail provenance through CTEs, derived tables, scalar subqueries, and nested views', async () => {
      await schema.createCollection({
        name: 'cte_users',
        type: 'auth',
        schema: [{ id: 'f_nick', name: 'nick', type: 'text' }],
        rlsEnabled: true,
      });
      await schema.createCollection({
        name: 'cte_orders',
        type: 'base',
        schema: [
          { id: 'f_buyer', name: 'buyer_id', type: 'text', required: true },
          { id: 'f_seller', name: 'seller_id', type: 'text', required: true },
        ],
        rlsEnabled: true,
      });

      const u1 = await records.create('cte_users', {
        id: 'cte_u1',
        email: 'cte1@example.com',
        password: 'Password123!',
        emailVisibility: false,
        nick: 'U1',
      }, { isAdmin: true });
      const u2 = await records.create('cte_users', {
        id: 'cte_u2',
        email: 'cte2@example.com',
        password: 'Password123!',
        emailVisibility: false,
        nick: 'U2',
      }, { isAdmin: true });
      await records.create('cte_orders', { id: 'co_1', buyer_id: u1.id, seller_id: u2.id }, { isAdmin: true });

      // 1. Basic CTE
      const cteBasic = await schema.createCollection({
        name: 'v_cte_basic',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'WITH u AS (SELECT id, email AS contact FROM cte_users) SELECT id, contact FROM u',
          },
        },
        rlsEnabled: true,
      });
      const cteContact = cteBasic.schema.find((f) => f.name === 'contact');
      expect(cteContact?.options?.authEmail).toBe(true);
      expect(cteContact?.options?.authIdField).toBe('id');
      expect((await records.getList('v_cte_basic', {})).items.every((r) => r.contact === undefined)).toBe(true);
      expect((await records.getList('v_cte_basic', {}, { id: u1.id, collection: 'cte_users' })).items.find((r) => r.id === u1.id)?.contact).toBe('cte1@example.com');
      expect((await records.getList('v_cte_basic', {}, { id: u1.id, collection: 'cte_users' })).items.find((r) => r.id === u2.id)?.contact).toBeUndefined();
      await expect(records.getList('v_cte_basic', { filter: "contact = 'cte1@example.com'" })).rejects.toThrow(/Invalid filter field/i);
      expect((await records.getList('v_cte_basic', { search: 'cte1@example.com' })).totalItems).toBe(0);

      // 2. CTE with explicit column aliases, chained CTE, self-joined CTE, and qualified wildcard u.*
      const cteSelfJoin = await schema.createCollection({
        name: 'v_cte_selfjoin',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              WITH u(uid, contact, vis) AS (SELECT id, email, emailVisibility FROM cte_users),
                   u2 AS (SELECT u.* FROM u)
              SELECT o.id AS oid, b.uid AS b_id, b.contact AS b_mail, s.uid AS s_id, s.contact AS s_mail
              FROM cte_orders o
              JOIN u2 b ON b.uid = o.buyer_id
              JOIN u2 s ON s.uid = o.seller_id
            `,
          },
        },
        rlsEnabled: true,
      });
      expect(cteSelfJoin.schema.find((f) => f.name === 'b_mail')?.options?.authIdField).toBe('b_id');
      expect(cteSelfJoin.schema.find((f) => f.name === 's_mail')?.options?.authIdField).toBe('s_id');
      const u1Self = await records.getList('v_cte_selfjoin', {}, { id: u1.id, collection: 'cte_users' });
      expect(u1Self.items[0].b_mail).toBe('cte1@example.com');
      expect(u1Self.items[0].s_mail).toBeUndefined();

      // 3. Derived table
      await schema.createCollection({
        name: 'v_derived_users',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT sub.id, sub.contact FROM (SELECT id, email AS contact FROM cte_users) sub',
          },
        },
        rlsEnabled: true,
      });
      expect((await records.getList('v_derived_users', {})).items.every((r) => r.contact === undefined)).toBe(true);
      await expect(records.getList('v_derived_users', { filter: "contact = 'cte1@example.com'" })).rejects.toThrow(/Invalid filter field/i);

      // 4. Scalar subquery
      const scalarView = await schema.createCollection({
        name: 'v_scalar_subquery',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT o.id, (SELECT u.email FROM cte_users u WHERE u.id = o.buyer_id) AS buyer_email FROM cte_orders o',
          },
        },
        rlsEnabled: true,
      });
      const scalarEmailField = scalarView.schema.find((f) => f.name === 'buyer_email');
      expect(scalarEmailField?.options?.authEmail).toBe(true);
      expect(scalarEmailField?.options?.authIdField).toBeUndefined();
      expect((await records.getList('v_scalar_subquery', {}, { id: u1.id, collection: 'cte_users' })).items[0].buyer_email).toBeUndefined();
      expect((await records.getList('v_scalar_subquery', {}, { isAdmin: true })).items[0].buyer_email).toBe('cte1@example.com');
      await expect(records.getList('v_scalar_subquery', { filter: "buyer_email = 'cte1@example.com'" })).rejects.toThrow(/Invalid filter field/i);

      // 5. Nested view (view-on-view): must not inherit stale authIdField pointing to another collection's id
      const nestedView = await schema.createCollection({
        name: 'v_nested_from_cte',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT o.id AS id, v.contact AS mail FROM cte_orders o JOIN v_cte_basic v ON v.id = o.seller_id',
          },
        },
        rlsEnabled: true,
      });
      const nestedMail = nestedView.schema.find((f) => f.name === 'mail');
      expect(nestedMail?.options?.authEmail).toBe(true);
      expect(nestedMail?.options?.authIdField).toBeUndefined();
      expect((await records.getList('v_nested_from_cte', {}, { id: 'co_1', collection: 'cte_users' })).items[0].mail).toBeUndefined();
    });

    it('propagates authEmail across UNION / UNION ALL branches and resists literal/override spoofing', async () => {
      await schema.createCollection({
        name: 'union_users',
        type: 'auth',
        schema: [],
        rlsEnabled: true,
      });
      await schema.createCollection({
        name: 'union_members',
        type: 'auth',
        schema: [],
        rlsEnabled: true,
      });
      await schema.createCollection({
        name: 'union_guests',
        type: 'base',
        schema: [{ id: 'f_gname', name: 'name', type: 'text', required: true }],
        rlsEnabled: true,
      });

      const uu = await records.create('union_users', {
        id: 'uu_1',
        email: 'uu_secret@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });
      const um = await records.create('union_members', {
        id: 'um_1',
        email: 'um_secret@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });
      await records.create('union_guests', { id: 'ug_1', name: 'Guest One' }, { isAdmin: true });

      // 1. Base collection UNION ALL auth collection
      const unionView = await schema.createCollection({
        name: 'v_union_contacts',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, name FROM union_guests UNION ALL SELECT id, email FROM union_users',
          },
        },
        rlsEnabled: true,
      });
      const nameField = unionView.schema.find((f) => f.name === 'name');
      expect(nameField?.options?.authEmail).toBe(true);
      expect(nameField?.options?.authCollection).toBe('union_users');

      const anonUnion = await records.getList('v_union_contacts', {});
      expect(anonUnion.items.find((r) => r.id === uu.id)?.name).toBeUndefined();
      expect((await records.getList('v_union_contacts', { search: 'uu_secret@example.com' })).totalItems).toBe(0);
      await expect(records.getList('v_union_contacts', { filter: "name = 'uu_secret@example.com'" })).rejects.toThrow(/Invalid filter field/i);
      const adminUnion = await records.getList('v_union_contacts', {}, { isAdmin: true });
      expect(adminUnion.items.find((r) => r.id === uu.id)?.name).toBe('uu_secret@example.com');

      // 2. Multi-auth-collection UNION clears authCollection & authIdField (prevents cross-collection unmasking)
      const multiAuthUnion = await schema.createCollection({
        name: 'v_union_two_auths',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, email FROM union_users UNION ALL SELECT id, email FROM union_members',
          },
        },
        rlsEnabled: true,
      });
      const multiEmailField = multiAuthUnion.schema.find((f) => f.name === 'email');
      expect(multiEmailField?.options?.authEmail).toBe(true);
      expect(multiEmailField?.options?.authCollection).toBeUndefined();
      expect(multiEmailField?.options?.authIdField).toBeUndefined();
      expect((await records.getList('v_union_two_auths', {}, { id: um.id, collection: 'union_members' })).items.every((r) => r.email === undefined)).toBe(true);

      // 3. Adversarial UNION spoofing 1 AS vis in one branch must fail closed on authEmailVisibilityField
      const spoofVisUnion = await schema.createCollection({
        name: 'v_union_spoof_vis',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, email, 1 AS vis FROM union_users UNION ALL SELECT id, email, emailVisibility AS vis FROM union_users',
          },
        },
        rlsEnabled: true,
      });
      expect(spoofVisUnion.schema.find((f) => f.name === 'email')?.options?.authEmailVisibilityField).toBeUndefined();
      expect((await records.getList('v_union_spoof_vis', {})).items.every((r) => r.email === undefined)).toBe(true);

      // 4. Literal 1 AS emailVisibility in single SELECT must NOT link as authEmailVisibilityField
      const spoofSingleVis = await schema.createCollection({
        name: 'v_literal_vis',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, 1 AS emailVisibility, email FROM union_users',
          },
        },
        rlsEnabled: true,
      });
      expect(spoofSingleVis.schema.find((f) => f.name === 'email')?.options?.authEmailVisibilityField).toBeUndefined();
      expect((await records.getList('v_literal_vis', {})).items[0].email).toBeUndefined();

      // 5. Overrides cannot strip authEmail or forge authIdField / authEmailVisibilityField
      const overrideAttempt = await schema.createCollection({
        name: 'v_override_hardened',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, 1 AS always_vis, email AS contact FROM union_users',
          },
        },
        schema: [
          {
            id: 'f_contact',
            name: 'contact',
            type: 'email',
            options: {
              authEmail: false,
              authIdField: 'always_vis',
              authEmailVisibilityField: 'always_vis',
            },
          },
        ],
        rlsEnabled: true,
      });
      const contactOverride = overrideAttempt.schema.find((f) => f.name === 'contact');
      expect(contactOverride?.options?.authEmail).toBe(true);
      expect(contactOverride?.options?.authEmailVisibilityField).toBeUndefined();
      expect(contactOverride?.options?.authIdField).toBe('id');

      // 6. Unaliased expression LOWER(email) still receives authEmail: true
      const unaliasedExpr = await schema.createCollection({
        name: 'v_unaliased_expr',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, LOWER(email) FROM union_users',
          },
        },
        rlsEnabled: true,
      });
      const exprCol = unaliasedExpr.schema.find((f) => f.name !== 'id');
      expect(exprCol?.options?.authEmail).toBe(true);
      expect((await records.getList('v_unaliased_expr', {})).items[0][exprCol!.name]).toBeUndefined();
    });
  });

  // ------------------------------------------------------------------
  // 4. Simulated Postgres & MSSQL Catalog Inference
  // ------------------------------------------------------------------
  describe('Postgres & MSSQL Catalog Type Inference', () => {
    it('maps PostgreSQL information_schema types to NodeStack FieldTypes', async () => {
      const pgDialect = new PostgresDialect();
      const fakeDb: any = {
        dialect: pgDialect,
        all: async () => [
          { name: 'id', data_type: 'text', type: 'text', is_nullable: 'NO' },
          { name: 'total_amount', data_type: 'numeric', type: 'numeric', is_nullable: 'YES' },
          { name: 'is_active', data_type: 'boolean', type: 'boolean', is_nullable: 'NO' },
          { name: 'payload', data_type: 'jsonb', type: 'jsonb', is_nullable: 'YES' },
          { name: 'created_at', data_type: 'timestamp with time zone', type: 'timestamp with time zone', is_nullable: 'NO' },
        ],
      };

      const fields = await ViewSchemaInferrer.infer({
        db: fakeDb,
        viewName: 'pg_summary',
        selectSql: 'SELECT id, SUM(amount) AS total_amount, is_active, payload, created_at FROM items',
        existingCollections: [],
      });

      expect(fields.map((f) => [f.name, f.type])).toEqual([
        ['id', 'text'],
        ['total_amount', 'number'],
        ['is_active', 'bool'],
        ['payload', 'json'],
        ['created_at', 'date'],
      ]);
    });

    it('maps MSSQL INFORMATION_SCHEMA types to NodeStack FieldTypes', async () => {
      const mssqlDialect = new MssqlDialect();
      const fakeDb: any = {
        dialect: mssqlDialect,
        all: async () => [
          { name: 'category', type: 'nvarchar', IS_NULLABLE: 'NO' },
          { name: 'order_count', type: 'int', IS_NULLABLE: 'NO' },
          { name: 'has_discount', type: 'bit', IS_NULLABLE: 'YES' },
          { name: 'last_order', type: 'datetime2', IS_NULLABLE: 'YES' },
        ],
      };

      const fields = await ViewSchemaInferrer.infer({
        db: fakeDb,
        viewName: 'mssql_summary',
        selectSql: 'SELECT category, COUNT(*) AS order_count, has_discount, MAX(created) AS last_order FROM orders GROUP BY category',
        existingCollections: [],
      });

      expect(fields.map((f) => [f.name, f.type])).toEqual([
        ['category', 'text'],
        ['order_count', 'number'],
        ['has_discount', 'bool'],
        ['last_order', 'date'],
      ]);
    });

    it('preserves authEmail masking inference when projection contains PostgreSQL dollar-quoted strings', async () => {
      const pgDialect = new PostgresDialect();
      const fakeDb: any = {
        dialect: pgDialect,
        all: async () => [
          { name: 'note', data_type: 'text', is_nullable: 'NO' },
          { name: 'mail', data_type: 'text', is_nullable: 'YES' },
        ],
      };

      const usersCol: any = {
        id: 'col_users',
        name: 'users',
        type: 'auth',
        schema: [],
      };

      const fields = await ViewSchemaInferrer.infer({
        db: fakeDb,
        viewName: 'pg_user_emails',
        selectSql: "SELECT $$it's$$ AS note, LOWER(u.email) AS mail FROM users u",
        existingCollections: [usersCol],
      });

      const mailField = fields.find((f) => f.name === 'mail');
      expect(mailField?.options?.authEmail).toBe(true);
      expect(mailField?.options?.authCollection).toBe('users');
    });

    it('preserves authEmail tagging and per-alias linkage in simulated Postgres CTE, UNION, and self-join views', async () => {
      const pgDialect = new PostgresDialect();
      const usersCol: any = { id: 'col_users', name: 'users', type: 'auth', schema: [] };
      const guestsCol: any = {
        id: 'col_guests',
        name: 'guests',
        type: 'base',
        schema: [{ id: 'f_name', name: 'name', type: 'text' }],
      };

      const unionDb: any = {
        dialect: pgDialect,
        all: async () => [
          { name: 'id', data_type: 'text', is_nullable: 'NO' },
          { name: 'contact', data_type: 'text', is_nullable: 'YES' },
        ],
      };

      const unionFields = await ViewSchemaInferrer.infer({
        db: unionDb,
        viewName: 'pg_cte_union',
        selectSql: `
          WITH u AS (SELECT "id", "email" AS "contact" FROM "users")
          SELECT id, name AS contact FROM guests
          UNION ALL
          SELECT id, contact FROM u
        `,
        existingCollections: [usersCol, guestsCol],
      });

      const contactField = unionFields.find((f) => f.name === 'contact');
      expect(contactField?.options?.authEmail).toBe(true);
      expect(contactField?.options?.authCollection).toBe('users');

      const mssqlDialect = new MssqlDialect();
      const selfJoinDb: any = {
        dialect: mssqlDialect,
        all: async () => [
          { name: 'buyer_id', type: 'nvarchar', IS_NULLABLE: 'NO' },
          { name: 'buyer_email', type: 'nvarchar', IS_NULLABLE: 'NO' },
          { name: 'seller_id', type: 'nvarchar', IS_NULLABLE: 'NO' },
          { name: 'seller_email', type: 'nvarchar', IS_NULLABLE: 'NO' },
        ],
      };

      const selfJoinFields = await ViewSchemaInferrer.infer({
        db: selfJoinDb,
        viewName: 'mssql_self_join',
        selectSql:
          'SELECT [buyer].[id] AS [buyer_id], [buyer].[email] AS [buyer_email], [seller].[id] AS [seller_id], [seller].[email] AS [seller_email] FROM [users] [buyer] JOIN [users] [seller] ON [buyer].[id] <> [seller].[id]',
        existingCollections: [usersCol],
      });

      const buyerEmailField = selfJoinFields.find((f) => f.name === 'buyer_email');
      const sellerEmailField = selfJoinFields.find((f) => f.name === 'seller_email');
      expect(buyerEmailField?.options?.authEmail).toBe(true);
      expect(buyerEmailField?.options?.authIdField).toBe('buyer_id');
      expect(sellerEmailField?.options?.authEmail).toBe(true);
      expect(sellerEmailField?.options?.authIdField).toBe('seller_id');
    });
  });

  // ------------------------------------------------------------------
  // 4b. Auth Email Lineage Privacy (Self-Joins, CTEs, Subqueries, UNIONs)
  // ------------------------------------------------------------------
  describe('Auth Email Lineage Privacy (Self-Joins, CTEs, Subqueries, UNIONs)', () => {
    it('isolates authIdField and authEmailVisibilityField per SQL alias in self-joins and multi-alias views', async () => {
      const buyer = await records.create('users', {
        id: 'usr_buyer_1',
        email: 'buyer@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });

      const seller = await records.create('users', {
        id: 'usr_seller_1',
        email: 'seller@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });

      const publicSeller = await records.create('users', {
        id: 'usr_seller_pub',
        email: 'public-seller@example.com',
        password: 'Password123!',
        emailVisibility: true,
      }, { isAdmin: true });

      await schema.createCollection({
        name: 'deals',
        type: 'base',
        schema: [
          { id: 'f_buyer', name: 'buyer_ref', type: 'text', required: true },
          { id: 'f_seller', name: 'seller_ref', type: 'text', required: true },
        ],
      });

      await records.create('deals', { id: 'deal_priv', buyer_ref: buyer.id, seller_ref: seller.id }, { isAdmin: true });
      await records.create('deals', { id: 'deal_pub_seller', buyer_ref: buyer.id, seller_ref: publicSeller.id }, { isAdmin: true });

      // 1. Full self-join with buyer + seller id and emailVisibility columns
      const dealsView = await schema.createCollection({
        name: 'deal_contacts_view',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT
                d.id AS deal_id,
                buyer.id AS buyer_id,
                buyer.email AS buyer_email,
                buyer.emailVisibility AS buyer_vis,
                seller.id AS seller_id,
                seller.email AS seller_email,
                seller.emailVisibility AS seller_vis
              FROM deals d
              JOIN users buyer ON buyer.id = d.buyer_ref
              JOIN users seller ON seller.id = d.seller_ref
            `,
          },
        },
        rlsEnabled: true,
      });

      const buyerEmailSchema = dealsView.schema.find((f) => f.name === 'buyer_email');
      const sellerEmailSchema = dealsView.schema.find((f) => f.name === 'seller_email');
      expect(buyerEmailSchema?.options?.authEmail).toBe(true);
      expect(buyerEmailSchema?.options?.authIdField).toBe('buyer_id');
      expect(buyerEmailSchema?.options?.authEmailVisibilityField).toBe('buyer_vis');
      expect(sellerEmailSchema?.options?.authEmail).toBe(true);
      expect(sellerEmailSchema?.options?.authIdField).toBe('seller_id');
      expect(sellerEmailSchema?.options?.authEmailVisibilityField).toBe('seller_vis');

      // Buyer sees only buyer_email on deal_priv, NEVER private seller_email
      const buyerRows = await records.getList('deal_contacts_view', {}, { id: buyer.id, collection: 'users' });
      const buyerPriv = buyerRows.items.find((r) => r.deal_id === 'deal_priv');
      const buyerPubSeller = buyerRows.items.find((r) => r.deal_id === 'deal_pub_seller');
      expect(buyerPriv?.buyer_email).toBe('buyer@example.com');
      expect(buyerPriv?.seller_email).toBeUndefined();
      expect(buyerPubSeller?.buyer_email).toBe('buyer@example.com');
      expect(buyerPubSeller?.seller_email).toBe('public-seller@example.com');

      // Seller sees only seller_email, NEVER private buyer_email
      const sellerRows = await records.getList('deal_contacts_view', {}, { id: seller.id, collection: 'users' });
      const sellerPriv = sellerRows.items.find((r) => r.deal_id === 'deal_priv');
      expect(sellerPriv?.seller_email).toBe('seller@example.com');
      expect(sellerPriv?.buyer_email).toBeUndefined();

      // Anonymous sees only public seller email
      const anonRows = await records.getList('deal_contacts_view', {});
      expect(anonRows.items.find((r) => r.deal_id === 'deal_priv')?.buyer_email).toBeUndefined();
      expect(anonRows.items.find((r) => r.deal_id === 'deal_priv')?.seller_email).toBeUndefined();
      expect(anonRows.items.find((r) => r.deal_id === 'deal_pub_seller')?.buyer_email).toBeUndefined();
      expect(anonRows.items.find((r) => r.deal_id === 'deal_pub_seller')?.seller_email).toBe('public-seller@example.com');

      // 2. Self-join omitting seller_id & seller_vis must fail closed on seller_email even when buyer fetches
      const partialView = await schema.createCollection({
        name: 'deal_partial_contacts_view',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT
                d.id AS deal_id,
                buyer.id AS buyer_id,
                buyer.email AS buyer_email,
                buyer.emailVisibility AS buyer_vis,
                seller.email AS seller_email,
                COALESCE(buyer.email, seller.email) AS either_email
              FROM deals d
              JOIN users buyer ON buyer.id = d.buyer_ref
              JOIN users seller ON seller.id = d.seller_ref
            `,
          },
        },
        rlsEnabled: true,
      });

      const partialSellerField = partialView.schema.find((f) => f.name === 'seller_email');
      const eitherField = partialView.schema.find((f) => f.name === 'either_email');
      expect(partialSellerField?.options?.authEmail).toBe(true);
      expect(partialSellerField?.options?.authIdField).toBeUndefined();
      expect(partialSellerField?.options?.authEmailVisibilityField).toBeUndefined();
      expect(eitherField?.options?.authEmail).toBe(true);
      expect(eitherField?.options?.authIdField).toBeUndefined();
      expect(eitherField?.options?.authEmailVisibilityField).toBeUndefined();

      const buyerPartial = await records.getList('deal_partial_contacts_view', {}, { id: buyer.id, collection: 'users' });
      const row = buyerPartial.items.find((r) => r.deal_id === 'deal_priv');
      expect(row?.buyer_email).toBe('buyer@example.com');
      expect(row?.seller_email).toBeUndefined();
      expect(row?.either_email).toBeUndefined();

      await expect(
        records.getList('deal_partial_contacts_view', { filter: "either_email = 'seller@example.com'" }, { id: buyer.id, collection: 'users' })
      ).rejects.toThrow(/Invalid filter field/i);
    });

    it('propagates authEmail masking and filter protection through CTEs, column-aliased CTEs, self-joined CTEs, and CTE wildcards', async () => {
      const u1 = await records.create('users', {
        id: 'usr_cte_1',
        email: 'cte1@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });
      const u2 = await records.create('users', {
        id: 'usr_cte_2',
        email: 'cte2@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });

      // 1. Basic CTE renaming email -> contact
      const cteView = await schema.createCollection({
        name: 'cte_contacts',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'WITH u AS (SELECT id, email AS contact FROM users) SELECT id, contact FROM u',
          },
        },
        rlsEnabled: true,
      });

      const cteField = cteView.schema.find((f) => f.name === 'contact');
      expect(cteField?.options?.authEmail).toBe(true);
      expect(cteField?.options?.authCollection).toBe('users');
      expect(cteField?.options?.authIdField).toBe('id');

      const anonCte = await records.getList('cte_contacts', {});
      expect(anonCte.items.every((r) => r.contact === undefined)).toBe(true);

      const u1Cte = await records.getList('cte_contacts', {}, { id: u1.id, collection: 'users' });
      expect(u1Cte.items.find((r) => r.id === u1.id)?.contact).toBe('cte1@example.com');
      expect(u1Cte.items.find((r) => r.id === u2.id)?.contact).toBeUndefined();

      await expect(
        records.getList('cte_contacts', { filter: "contact = 'cte2@example.com'" }, { id: u1.id, collection: 'users' })
      ).rejects.toThrow(/Invalid filter field/i);
      const searchCte = await records.getList('cte_contacts', { search: 'cte2@example.com' }, { id: u1.id, collection: 'users' });
      expect(searchCte.totalItems).toBe(0);

      // 2. Chained CTE with explicit column alias list + self-join + qualified wildcard
      const chainedView = await schema.createCollection({
        name: 'cte_self_join_and_wildcard',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              WITH base_u(uid, mail, vis) AS (SELECT id, email, emailVisibility FROM users),
                   wrapped AS (SELECT base_u.* FROM base_u)
              SELECT
                b.uid AS buyer_id,
                b.mail AS buyer_mail,
                s.uid AS seller_id,
                s.mail AS seller_mail
              FROM wrapped b
              JOIN wrapped s ON b.uid <> s.uid
            `,
          },
        },
        rlsEnabled: true,
      });

      const bMail = chainedView.schema.find((f) => f.name === 'buyer_mail');
      const sMail = chainedView.schema.find((f) => f.name === 'seller_mail');
      expect(bMail?.options?.authEmail).toBe(true);
      expect(bMail?.options?.authIdField).toBe('buyer_id');
      expect(sMail?.options?.authEmail).toBe(true);
      expect(sMail?.options?.authIdField).toBe('seller_id');

      const u1Self = await records.getList('cte_self_join_and_wildcard', {}, { id: u1.id, collection: 'users' });
      const pair = u1Self.items.find((r) => r.buyer_id === u1.id && r.seller_id === u2.id);
      expect(pair?.buyer_mail).toBe('cte1@example.com');
      expect(pair?.seller_mail).toBeUndefined();
    });

    it('propagates authEmail masking through derived tables and scalar subqueries', async () => {
      const u1 = await records.create('users', {
        id: 'usr_sub_1',
        email: 'sub1@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });

      await schema.createCollection({
        name: 'tickets',
        type: 'base',
        schema: [{ id: 'f_owner', name: 'owner_id', type: 'text', required: true }],
      });
      await records.create('tickets', { id: 't_1', owner_id: u1.id }, { isAdmin: true });

      await schema.createCollection({
        name: 'derived_and_scalar_view',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT
                sub.uid,
                sub.contact,
                (SELECT u.email FROM users u WHERE u.id = t.owner_id) AS ticket_owner_email
              FROM (SELECT id AS uid, email AS contact FROM users) sub
              JOIN tickets t ON t.owner_id = sub.uid
            `,
          },
        },
        rlsEnabled: true,
      });

      const anonRes = await records.getList('derived_and_scalar_view', {});
      expect(anonRes.totalItems).toBe(1);
      expect(anonRes.items[0].contact).toBeUndefined();
      expect(anonRes.items[0].ticket_owner_email).toBeUndefined();

      // Scalar subquery has no unambiguous authIdField so stays masked even for u1; derived sub.contact links to sub.uid
      const u1Res = await records.getList('derived_and_scalar_view', {}, { id: u1.id, collection: 'users' });
      expect(u1Res.items[0].contact).toBe('sub1@example.com');
      expect(u1Res.items[0].ticket_owner_email).toBeUndefined();

      // Admin sees both
      const adminRes = await records.getList('derived_and_scalar_view', {}, { isAdmin: true });
      expect(adminRes.items[0].contact).toBe('sub1@example.com');
      expect(adminRes.items[0].ticket_owner_email).toBe('sub1@example.com');

      await expect(
        records.getList('derived_and_scalar_view', { filter: "ticket_owner_email = 'sub1@example.com'" })
      ).rejects.toThrow(/Invalid filter field/i);
    });

    it('tags UNION / UNION ALL columns with authEmail and blocks spoofed visibility or multi-auth ID linking', async () => {
      await schema.createCollection({
        name: 'guests',
        type: 'base',
        schema: [{ id: 'f_name', name: 'name', type: 'text', required: true }],
      });
      await schema.createCollection({
        name: 'partners',
        type: 'auth',
        schema: [],
      });

      await records.create('guests', { id: 'g_1', name: 'Guest Name' }, { isAdmin: true });
      const u1 = await records.create('users', {
        id: 'usr_uni_1',
        email: 'union-user@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });
      const p1 = await records.create('partners', {
        id: 'prt_uni_1',
        email: 'union-partner@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });

      // 1. Base table UNION ALL auth users
      const unionView = await schema.createCollection({
        name: 'guests_and_users',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, name FROM guests UNION ALL SELECT id, email FROM users',
          },
        },
        rlsEnabled: true,
      });

      const nameField = unionView.schema.find((f) => f.name === 'name');
      expect(nameField?.options?.authEmail).toBe(true);
      expect(nameField?.options?.authCollection).toBe('users');

      const anonUnion = await records.getList('guests_and_users', {});
      const userRow = anonUnion.items.find((r) => r.id === u1.id);
      expect(userRow?.name).toBeUndefined();

      await expect(
        records.getList('guests_and_users', { filter: "name = 'union-user@example.com'" })
      ).rejects.toThrow(/Invalid filter field/i);
      const searchUnion = await records.getList('guests_and_users', { search: 'union-user@example.com' });
      expect(searchUnion.totalItems).toBe(0);

      // 2. Spoofed literal visibility in one UNION branch must fail closed (no authEmailVisibilityField)
      const spoofedUnion = await schema.createCollection({
        name: 'spoofed_vis_union',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT id, email, 1 AS vis FROM users
              UNION ALL
              SELECT id, email, emailVisibility AS vis FROM users
            `,
          },
        },
        rlsEnabled: true,
      });

      const spoofMail = spoofedUnion.schema.find((f) => f.name === 'email');
      expect(spoofMail?.options?.authEmail).toBe(true);
      expect(spoofMail?.options?.authEmailVisibilityField).toBeUndefined();

      const anonSpoof = await records.getList('spoofed_vis_union', {});
      expect(anonSpoof.items.every((r) => r.email === undefined)).toBe(true);

      // 3. Multi-auth-collection UNION drops authCollection & authIdField (never unmasks other auth collection)
      const multiAuthUnion = await schema.createCollection({
        name: 'multi_auth_union',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, email FROM users UNION ALL SELECT id, email FROM partners',
          },
        },
        rlsEnabled: true,
      });

      const multiMail = multiAuthUnion.schema.find((f) => f.name === 'email');
      expect(multiMail?.options?.authEmail).toBe(true);
      expect(multiMail?.options?.authCollection).toBeUndefined();
      expect(multiMail?.options?.authIdField).toBeUndefined();

      const userFetchingMulti = await records.getList('multi_auth_union', {}, { id: p1.id, collection: 'partners' });
      expect(userFetchingMulti.items.every((r) => r.email === undefined)).toBe(true);
    });

    it('blocks literal emailVisibility spoofing, override tampering, and stale nested-view authIdField inheritance', async () => {
      const victim = await records.create('users', {
        id: 'usr_spoof_v',
        email: 'spoof-victim@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });

      const attacker = await records.create('users', {
        id: 'usr_spoof_a',
        email: 'spoof-attacker@example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });

      await schema.createCollection({
        name: 'spoof_notes',
        type: 'base',
        schema: [{ id: 'f_uid', name: 'target_id', type: 'text', required: true }],
      });
      await records.create('spoof_notes', { id: 'sn_1', target_id: attacker.id }, { isAdmin: true });

      // 1. Literal 1 AS emailVisibility + override tampering attempt
      const litSpoofView = await schema.createCollection({
        name: 'literal_vis_spoof',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, email, 1 AS emailVisibility FROM users',
          },
        },
        schema: [
          {
            id: 'f_email_ov',
            name: 'email',
            type: 'email',
            options: {
              authEmail: false,
              authEmailVisibilityField: 'emailVisibility',
              authIdField: 'fake_id',
            },
          },
        ],
        rlsEnabled: true,
      });

      const litEmailField = litSpoofView.schema.find((f) => f.name === 'email');
      expect(litEmailField?.options?.authEmail).toBe(true);
      expect(litEmailField?.options?.authEmailVisibilityField).toBeUndefined();
      expect(litEmailField?.options?.authIdField).toBe('id');

      const anonLit = await records.getList('literal_vis_spoof', {});
      expect(anonLit.items.every((r) => r.email === undefined)).toBe(true);

      // 2. View-on-view: base view exposes (id, mail); outer view replaces id with attacker's target_id
      await schema.createCollection({
        name: 'inner_user_view',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, email AS mail FROM users',
          },
        },
        rlsEnabled: true,
      });

      const validOuterView = await schema.createCollection({
        name: 'outer_nested_view',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `SELECT sn.target_id AS id, iv.mail FROM inner_user_view iv JOIN spoof_notes sn ON iv.id = '${victim.id}'`,
          },
        },
        rlsEnabled: true,
      });

      const outerMailField = validOuterView.schema.find((f) => f.name === 'mail');
      expect(outerMailField?.options?.authEmail).toBe(true);
      expect(outerMailField?.options?.authIdField).toBeUndefined();

      // Attacker whose id matches sn.target_id ('id' column) MUST NOT unmask victim's mail
      const attackerOuter = await records.getList('outer_nested_view', {}, { id: attacker.id, collection: 'users' });
      expect(attackerOuter.totalItems).toBe(1);
      expect(attackerOuter.items[0].mail).toBeUndefined();
    });

    it('tags unaliased expressions like LOWER(email) with authEmail', async () => {
      await records.create('users', {
        id: 'usr_unaliased',
        email: 'UnAliased@Example.com',
        password: 'Password123!',
        emailVisibility: false,
      }, { isAdmin: true });

      const unaliasedView = await schema.createCollection({
        name: 'unaliased_expr_view',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, LOWER(email) FROM users',
          },
        },
        rlsEnabled: true,
      });

      const exprField = unaliasedView.schema.find((f) => f.name !== 'id');
      expect(exprField?.options?.authEmail).toBe(true);

      const anonRes = await records.getList('unaliased_expr_view', {});
      expect(anonRes.items[0][exprField!.name]).toBeUndefined();
    });
  });

  // ------------------------------------------------------------------
  // 5. TypeGenerator, OpenApiGenerator, Migrations, Snapshots & Analytics
  // ------------------------------------------------------------------
  describe('Codegen, OpenAPI, Migrations, Snapshots & Analytics', () => {
    it('emits accurate TypeScript types and read-only OpenAPI spec for views', async () => {
      await schema.createCollection({
        name: 'authors',
        type: 'base',
        schema: [{ id: 'f_name', name: 'name', type: 'text', required: true }],
      });
      await schema.createCollection({
        name: 'articles',
        type: 'base',
        schema: [
          { id: 'f_title', name: 'title', type: 'text', required: true },
          { id: 'f_author', name: 'author', type: 'relation', options: { collectionId: 'authors' } },
        ],
      });
      await schema.createCollection({
        name: 'author_stats',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT a.id AS author, COUNT(art.id) AS article_count FROM authors a LEFT JOIN articles art ON art.author = a.id GROUP BY a.id',
          },
        },
        rlsEnabled: true,
      });

      const ts = TypeGenerator.generateFromCollections(schema.getAllCollections());
      expect(ts).toContain('export interface AuthorStatsRecord {');
      expect(ts).not.toContain('export interface AuthorStatsRecord extends BaseSystemFields');
      expect(ts).toContain('article_count?: number;');

      const spec = OpenApiGenerator.generateFromCollections(schema.getAllCollections());
      expect(spec.components.schemas.AuthorStatsRecord).toBeDefined();
      expect(spec.components.schemas.AuthorStatsCreate).toBeUndefined();
      expect(spec.components.schemas.AuthorStatsUpdate).toBeUndefined();
      expect(spec.paths['/api/collections/author_stats/records']?.get).toBeDefined();
      expect(spec.paths['/api/collections/author_stats/records']?.post).toBeUndefined();
      expect(spec.paths['/api/collections/author_stats/records/{id}']).toBeUndefined();
    });

    it('migrates and snapshots views without copying rows and excludes views from AnalyticsService.totalRecords', async () => {
      await schema.createCollection({
        name: 'items',
        type: 'base',
        schema: [{ id: 'f_price', name: 'price', type: 'number', required: true }],
        rlsEnabled: true,
      });
      await records.create('items', { id: 'i1', price: 10 }, { isAdmin: true });
      await records.create('items', { id: 'i2', price: 20 }, { isAdmin: true });

      await schema.createCollection({
        name: 'item_totals',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT COUNT(*) AS cnt, SUM(price) AS sum_price FROM items' } },
        rlsEnabled: true,
      });

      const analytics = new AnalyticsService(db, new ConfigService({ dataDir: testDir }), schema, realtime);
      const metrics = await analytics.getDatabaseMetrics();
      expect(metrics.totalRecords).toBe(2);
      expect(metrics.collectionsBreakdown.find((c) => c.collection === 'item_totals')).toEqual({
        collection: 'item_totals',
        type: 'view',
        count: null,
      });

      const snapDir = path.join(testDir, 'snap1');
      fs.mkdirSync(snapDir, { recursive: true });
      const snapDriver = new LogicalSnapshotDriver(db);
      await snapDriver.captureSnapshot(snapDir);

      const targetDriver = new NodeSqliteDriver(':memory:');
      const targetDb = new DatabaseService(new ConfigService({ dataDir: testDir }), targetDriver);
      targetDb.initSync();
      const targetSnap = new LogicalSnapshotDriver(targetDb);
      await targetSnap.restoreSnapshot(snapDir);

      const restoredKpi = targetDriver.prepareSync('SELECT cnt, sum_price FROM item_totals').get<{ cnt: number; sum_price: number }>();
      expect(restoredKpi).toEqual({ cnt: 2, sum_price: 30 });

      const migTargetDriver = new NodeSqliteDriver(':memory:');
      await DatabaseMigrationService.migrateAppScope(db.getRootDriver(), migTargetDriver);
      const migKpi = migTargetDriver.prepareSync('SELECT cnt, sum_price FROM item_totals').get<{ cnt: number; sum_price: number }>();
      expect(migKpi).toEqual({ cnt: 2, sum_price: 30 });

      // Corrupt view SQL in snapshot and verify restore throws and rolls back _collections
      const badSnapDir = path.join(testDir, 'snap_bad_view');
      fs.mkdirSync(badSnapDir, { recursive: true });
      const snapPayload = JSON.parse(fs.readFileSync(path.join(snapDir, 'snapshot.json'), 'utf-8'));
      const viewMeta = snapPayload._collections.find((c: any) => c.name === 'item_totals');
      viewMeta.options = JSON.stringify({ viewQueries: { sqlite: 'SELECT missing_col FROM items' } });
      fs.writeFileSync(path.join(badSnapDir, 'snapshot.json'), JSON.stringify(snapPayload), 'utf-8');

      const rollbackDriver = new NodeSqliteDriver(':memory:');
      const rollbackDb = new DatabaseService(new ConfigService({ dataDir: testDir }), rollbackDriver);
      rollbackDb.initSync();
      const rollbackSnap = new LogicalSnapshotDriver(rollbackDb);
      await expect(rollbackSnap.restoreSnapshot(badSnapDir)).rejects.toThrow(/no such column/i);
      const leftoverCols = rollbackDriver.prepareSync("SELECT name FROM _collections WHERE name = 'item_totals'").all();
      expect(leftoverCols).toHaveLength(0);

      await rollbackDb.close();
      await targetDb.close();
      await migTargetDriver.close();
    });

    it('rolls back all views in a single transaction if migration detects schema drift or missing view query', async () => {
      await schema.createCollection({
        name: 'products',
        type: 'base',
        schema: [{ id: 'f_price', name: 'price', type: 'number', required: true }],
        rlsEnabled: true,
      });
      await records.create('products', { id: 'p1', price: 15 }, { isAdmin: true });

      // View 1 is valid
      await schema.createCollection({
        name: 'valid_view_1',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, price FROM products' } },
        rlsEnabled: true,
      });

      // View 2 has drifted stored schema in _collections (simulating cross-dialect drift during migration)
      await schema.createCollection({
        name: 'drifted_view_2',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, price FROM products' } },
        rlsEnabled: true,
      });
      const corruptedSchema = JSON.stringify([
        { id: 'id', name: 'id', type: 'text', required: true },
        { id: 'price', name: 'price', type: 'text', required: false }, // drifted from number -> text
      ]);
      db.prepareSync("UPDATE _collections SET schema = ? WHERE name = 'drifted_view_2'").run(corruptedSchema);

      const targetDriver = new NodeSqliteDriver(':memory:');
      await expect(
        DatabaseMigrationService.migrateAppScope(db.getRootDriver(), targetDriver)
      ).rejects.toThrow(/Schema drift detected for view 'drifted_view_2'/i);

      // Verify rollback: NEITHER valid_view_1 NOR drifted_view_2 should exist in target DB
      const targetViews = targetDriver.prepareSync("SELECT name FROM sqlite_master WHERE type = 'view'").all();
      expect(targetViews).toHaveLength(0);
      const targetViewMeta = targetDriver.prepareSync("SELECT name FROM _collections WHERE type = 'view'").all();
      expect(targetViewMeta).toHaveLength(0);

      await targetDriver.close();
    });
  });

  describe('View Schema Overrides Preservation on PATCH (Sync & Async)', () => {
    it('preserves saved view field overrides (json/select/url, hidden, custom field IDs) and options when PATCH omits schema', async () => {
      await schema.createCollection({
        name: 'override_items',
        type: 'base',
        schema: [
          { id: 'f_payload', name: 'payload', type: 'text' },
          { id: 'f_status', name: 'status', type: 'text' },
          { id: 'f_link', name: 'homepage', type: 'text' },
          { id: 'f_secret', name: 'internal_note', type: 'text' },
        ],
        rlsEnabled: true,
      });
      await records.create(
        'override_items',
        {
          id: 'item1',
          payload: '{"ok":true}',
          status: 'published',
          homepage: 'https://example.com',
          internal_note: 'top-secret',
        },
        { isAdmin: true }
      );

      const created = await schema.createCollection({
        name: 'override_view',
        type: 'view',
        options: {
          customMeta: { owner: 'analytics', pinned: true },
          viewQueries: {
            sqlite: 'SELECT id, payload, status, homepage, internal_note FROM override_items',
          },
        },
        schema: [
          { id: 'custom_id_payload', name: 'payload', type: 'json' },
          {
            id: 'custom_id_status',
            name: 'status',
            type: 'select',
            options: { values: ['draft', 'published'] },
          },
          { id: 'custom_id_link', name: 'homepage', type: 'url' },
          {
            id: 'custom_id_note',
            name: 'internal_note',
            type: 'text',
            options: { hidden: true },
          },
        ],
        rlsEnabled: true,
        viewRule: '',
      });
      expect(created.schema.find((f) => f.name === 'payload')).toMatchObject({
        id: 'custom_id_payload',
        type: 'json',
      });

      // 1. Metadata-only PATCH omitting schema & options
      const afterRulePatch = await schema.updateCollection('override_view', {
        rlsEnabled: true,
      });
      expect(afterRulePatch.options).toMatchObject({ customMeta: { owner: 'analytics', pinned: true } });
      expect(afterRulePatch.schema.find((f) => f.name === 'payload')).toMatchObject({
        id: 'custom_id_payload',
        type: 'json',
      });
      expect(afterRulePatch.schema.find((f) => f.name === 'status')).toMatchObject({
        id: 'custom_id_status',
        type: 'select',
        options: { values: ['draft', 'published'] },
      });
      expect(afterRulePatch.schema.find((f) => f.name === 'homepage')).toMatchObject({
        id: 'custom_id_link',
        type: 'url',
      });
      expect(afterRulePatch.schema.find((f) => f.name === 'internal_note')).toMatchObject({
        id: 'custom_id_note',
        type: 'text',
        options: { hidden: true },
      });

      // 2. Rename PATCH omitting schema
      const afterRename = await schema.updateCollection('override_view', {
        name: 'override_view_renamed',
      });
      expect(afterRename.schema.find((f) => f.name === 'payload')?.id).toBe('custom_id_payload');
      expect(afterRename.schema.find((f) => f.name === 'status')?.type).toBe('select');
      expect(afterRename.schema.find((f) => f.name === 'homepage')?.type).toBe('url');
      expect(afterRename.schema.find((f) => f.name === 'internal_note')?.options?.hidden).toBe(true);

      // 3. Query edit PATCH omitting schema (drops homepage, adds literal tag)
      const afterQueryEdit = await schema.updateCollection('override_view_renamed', {
        options: {
          ...afterRename.options,
          viewQueries: {
            sqlite: "SELECT id, payload, status, internal_note, 'v2' AS tag FROM override_items",
          },
        },
      });
      expect(afterQueryEdit.schema.map((f) => f.name)).toEqual([
        'id',
        'payload',
        'status',
        'internal_note',
        'tag',
      ]);
      expect(afterQueryEdit.schema.find((f) => f.name === 'payload')).toMatchObject({
        id: 'custom_id_payload',
        type: 'json',
      });
      expect(afterQueryEdit.schema.find((f) => f.name === 'status')).toMatchObject({
        id: 'custom_id_status',
        type: 'select',
        options: { values: ['draft', 'published'] },
      });
      expect(afterQueryEdit.schema.find((f) => f.name === 'internal_note')).toMatchObject({
        id: 'custom_id_note',
        options: { hidden: true },
      });
      expect(afterQueryEdit.options).toMatchObject({ customMeta: { owner: 'analytics', pinned: true } });

      // Hidden flag continues to sanitize record output
      const publicRows = await records.getList('override_view_renamed', {});
      expect(publicRows.items[0].internal_note).toBeUndefined();

      // 4. Explicit dto.schema with unknown field still rejects with 400
      expect(() =>
        schema.updateCollection('override_view_renamed', {
          schema: [{ id: 'f_bad', name: 'nonexistent_col', type: 'text' }],
        })
      ).toThrow(/View override field 'nonexistent_col' is not returned by viewQuery/i);
    });

    it('preserves saved view field overrides across async updateCollection PATCH calls omitting schema', async () => {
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
        exec: async (sql: string) => innerDriver.execSync(sql),
        prepare: (sql: string) => wrapPrepared(sql),
        transaction: async (fn: (tx: any) => Promise<any>) =>
          innerDriver.transaction(async () => await fn(asyncDriver)),
      };

      const asyncDb = new DatabaseService(new ConfigService({ dataDir: testDir }), asyncDriver);
      await asyncDb.init();
      const asyncSchema = new SchemaService(asyncDb);

      try {
        await asyncSchema.createCollection({
          name: 'async_items',
          type: 'base',
          schema: [
            { id: 'f1', name: 'payload', type: 'text' },
            { id: 'f2', name: 'state', type: 'text' },
            { id: 'f3', name: 'website', type: 'text' },
          ],
        });

        await asyncSchema.createCollection({
          name: 'async_view',
          type: 'view',
          options: {
            customTag: 'keep-me',
            viewQueries: { mssql: 'SELECT id, payload, state, website FROM async_items' },
          },
          schema: [
            { id: 'ov_payload', name: 'payload', type: 'json', options: { hidden: true } },
            { id: 'ov_state', name: 'state', type: 'select', options: { values: ['open', 'closed'] } },
            { id: 'ov_site', name: 'website', type: 'url' },
          ],
          rlsEnabled: true,
          viewRule: '',
        });

        const ruleUpdated = await asyncSchema.updateCollection('async_view', { viewRule: 'id != ""' });
        expect(ruleUpdated.options?.customTag).toBe('keep-me');
        expect(ruleUpdated.schema.find((f) => f.name === 'payload')).toMatchObject({
          id: 'ov_payload',
          type: 'json',
          options: { hidden: true },
        });
        expect(ruleUpdated.schema.find((f) => f.name === 'state')).toMatchObject({
          id: 'ov_state',
          type: 'select',
          options: { values: ['open', 'closed'] },
        });
        expect(ruleUpdated.schema.find((f) => f.name === 'website')).toMatchObject({
          id: 'ov_site',
          type: 'url',
        });

        // Query edit omitting schema that removes website and preserves payload/state overrides
        const queryUpdated = await asyncSchema.updateCollection('async_view', {
          options: {
            ...ruleUpdated.options,
            viewQueries: { mssql: 'SELECT id, payload, state FROM async_items' },
          },
        });
        expect(queryUpdated.schema.map((f) => f.name)).toEqual(['id', 'payload', 'state']);
        expect(queryUpdated.schema.find((f) => f.name === 'payload')).toMatchObject({
          id: 'ov_payload',
          type: 'json',
          options: { hidden: true },
        });
        expect(queryUpdated.schema.find((f) => f.name === 'state')).toMatchObject({
          id: 'ov_state',
          type: 'select',
          options: { values: ['open', 'closed'] },
        });

        // Explicit invalid schema override still fails with 400
        await expect(
          asyncSchema.updateCollection('async_view', {
            schema: [{ id: 'bad', name: 'missing_col', type: 'text' }],
          })
        ).rejects.toThrow(/View override field 'missing_col' is not returned by viewQuery/i);
      } finally {
        await asyncDb.close();
      }
    });

    it('rejects view creation when listRule or viewRule references a missing column (async)', async () => {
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
        exec: async (sql: string) => innerDriver.execSync(sql),
        prepare: (sql: string) => wrapPrepared(sql),
        transaction: async (fn: (tx: any) => Promise<any>) => {
          innerDriver.execSync('BEGIN');
          try {
            const res = await fn(asyncDriver);
            innerDriver.execSync('COMMIT');
            return res;
          } catch (err) {
            innerDriver.execSync('ROLLBACK');
            throw err;
          }
        },
      };

      const asyncDb = new DatabaseService(new ConfigService({ dataDir: testDir }), asyncDriver);
      await asyncDb.init();
      const asyncSchema = new SchemaService(asyncDb);

      try {
        await asyncSchema.createCollection({
          name: 'async_orders',
          type: 'base',
          schema: [{ id: 'f1', name: 'amount', type: 'number' }],
        });

        await asyncSchema.createCollection({
          name: 'async_policy_view',
          type: 'view',
          rlsEnabled: true,
          options: { viewQueries: { mssql: 'SELECT id, amount FROM async_orders' } },
        });
        const asyncAuthz = new AuthorizationService(asyncDb, asyncSchema, ruleEngine);
        await expect(
          asyncAuthz.setResourceAccess('collection', 'async_policy_view', {
            enabled: true,
            rules: [{ subject: 'public', actions: ['list'], rowScope: 'filtered', condition: 'missing_col = 1' }],
          })
        ).rejects.toThrow(/missing_col/i);
      } finally {
        await asyncDb.close();
      }
    });
  });

  describe('Cross-Dialect View Migration, Overrides & Re-Migration', () => {
    function createSimulatedTargetDriver(opts: {
      dialect: 'postgres' | 'mssql';
      viewColumns: Record<string, Array<{ name: string; type: string; nullable?: boolean }>>;
      sampleRows?: Record<string, Record<string, any>>;
    }) {
      const dialect = opts.dialect === 'postgres' ? new PostgresDialect() : new MssqlDialect();
      const collections = new Map<string, any>();
      const tableRows = new Map<string, any[]>();
      const createdViews = new Map<string, string>();

      const runSql = (sql: string, params: any[] = []) => {
        const trimmed = sql.trim();

        if (/^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT)/i.test(trimmed)) {
          return { rows: [], rowCount: 0 };
        }

        const dropViewMatch = trimmed.match(/DROP\s+VIEW\s+(?:IF\s+EXISTS\s+)?["\[]?([a-zA-Z0-9_]+)["\]]?/i);
        if (dropViewMatch) {
          createdViews.delete(dropViewMatch[1]);
          return { rows: [], rowCount: 0 };
        }

        const createViewMatch = trimmed.match(
          /CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+["\[]?([a-zA-Z0-9_]+)["\]]?\s+AS\s+([\s\S]+)$/i
        );
        if (createViewMatch) {
          createdViews.set(createViewMatch[1], createViewMatch[2].trim());
          return { rows: [], rowCount: 0 };
        }

        const whereFalseMatch = trimmed.match(
          /^SELECT\s+\*\s+FROM\s+["\[]?([a-zA-Z0-9_]+)["\]]?\s+WHERE\s+1\s*=\s*0/i
        );
        if (whereFalseMatch) {
          return { rows: [], rowCount: 0 };
        }

        if (/information_schema\.columns/i.test(trimmed)) {
          const viewName = String(params[0] || '');
          const cols = opts.viewColumns[viewName] || [];
          return {
            rows: cols.map((c) =>
              opts.dialect === 'postgres'
                ? {
                    name: c.name,
                    type: c.type,
                    udt_name: c.type,
                    is_nullable: c.nullable === false ? 'NO' : 'YES',
                    default_value: null,
                  }
                : {
                    name: c.name,
                    type: c.type,
                    IS_NULLABLE: c.nullable === false ? 'NO' : 'YES',
                    default_value: null,
                  }
            ),
            rowCount: cols.length,
          };
        }

        const sampleMatch = trimmed.match(
          /^SELECT\s+(?:TOP\s+1\s+)?\*\s+FROM\s+["\[]?([a-zA-Z0-9_]+)["\]]?(?:\s+LIMIT\s+1)?$/i
        );
        if (sampleMatch) {
          const viewName = sampleMatch[1];
          const row = opts.sampleRows?.[viewName];
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }

        if (/^SELECT\s+\*\s+FROM\s+["\[]?_collections["\]]?/i.test(trimmed)) {
          return { rows: Array.from(collections.values()), rowCount: collections.size };
        }

        if (/^SELECT\s+id\s+FROM\s+["\[]?_collections["\]]?\s+WHERE\s+["\[]?name["\]]?\s*=/i.test(trimmed)) {
          const name = String(params[0] || '');
          const existing = collections.get(name);
          return { rows: existing ? [{ id: existing.id }] : [], rowCount: existing ? 1 : 0 };
        }

        if (/^INSERT\s+INTO\s+["\[]?_collections["\]]?/i.test(trimmed)) {
          const rec = {
            id: params[0],
            name: params[1],
            type: params[2],
            system: params[3],
            schema: params[4],
            indexes: params[5],
            rlsEnabled: params[6],
            options: params[7],
            created: params[8],
            updated: params[9],
          };
          collections.set(String(rec.name), rec);
          return { rows: [], rowCount: 1 };
        }

        if (/^UPDATE\s+["\[]?_collections["\]]?\s+SET/i.test(trimmed)) {
          const targetId = params[7];
          for (const [k, existing] of collections.entries()) {
            if (existing.id === targetId) {
              collections.set(k, {
                ...existing,
                type: params[0],
                system: params[1],
                schema: params[2],
                indexes: params[3],
                rlsEnabled: params[4],
                options: params[5],
                updated: params[6],
              });
            }
          }
          return { rows: [], rowCount: 1 };
        }

        const countMatch = trimmed.match(/SELECT\s+COUNT\(\*\)\s+AS\s+total\s+FROM\s+["\[]?([a-zA-Z0-9_]+)["\]]?/i);
        if (countMatch) {
          return { rows: [{ total: (tableRows.get(countMatch[1]) || []).length }] };
        }

        const mergeMatch = trimmed.match(/MERGE\s+INTO\s+["\[]?([a-zA-Z0-9_]+)["\]]?/i);
        if (mergeMatch) {
          const tbl = mergeMatch[1];
          const arr = tableRows.get(tbl) || [];
          arr.push(params);
          tableRows.set(tbl, arr);
          return { rows: [], rowCount: 1 };
        }

        const insertMatch = trimmed.match(/INSERT\s+INTO\s+["\[]?([a-zA-Z0-9_]+)["\]]?/i);
        if (insertMatch) {
          const tbl = insertMatch[1];
          const arr = tableRows.get(tbl) || [];
          arr.push(params);
          tableRows.set(tbl, arr);
          return { rows: [], rowCount: 1 };
        }

        return { rows: [], rowCount: 0 };
      };

      const driver: any = {
        dialect,
        isOpen: () => true,
        close: async () => {},
        exec: async (sql: string) => {
          runSql(sql);
        },
        prepare: (sql: string) => ({
          all: async (...params: any[]) => runSql(sql, params).rows,
          get: async (...params: any[]) => runSql(sql, params).rows[0],
          run: async (...params: any[]) => ({ changes: runSql(sql, params).rowCount || 0 }),
        }),
        transaction: async (fn: (tx: any) => Promise<any>) => fn(driver),
      };

      return { driver, collections, createdViews };
    }

    it('infers date for Postgres to_char() and MSSQL CONVERT(VARCHAR)/FORMAT() despite text/varchar catalog type', async () => {
      const pgDb: any = {
        dialect: new PostgresDialect(),
        all: async (sql: string) => {
          if (/information_schema\.columns/i.test(sql)) {
            return [
              { name: 'id', type: 'text', is_nullable: 'NO' },
              { name: 'order_day', type: 'text', is_nullable: 'YES' },
              { name: 'formatted_amt', type: 'text', is_nullable: 'YES' },
              { name: 'iso_substr', type: 'text', is_nullable: 'YES' },
              { name: 'zip_text', type: 'text', is_nullable: 'YES' },
            ];
          }
          return [{ id: '1', order_day: '2026-10-01', formatted_amt: '120.50', iso_substr: '2026-10-01', zip_text: '90210' }];
        },
      };

      const pgFields = await ViewSchemaInferrer.infer({
        db: pgDb,
        viewName: 'pg_date_exprs',
        selectSql: `
          SELECT
            id,
            to_char(created::timestamptz, 'YYYY-MM-DD') AS order_day,
            to_char(amount, 'FM999,990.00') AS formatted_amt,
            SUBSTR(created, 1, 10) AS iso_substr,
            CAST(zip AS TEXT) AS zip_text
          FROM orders
        `,
        existingCollections: [],
      });

      expect(pgFields.map((f) => [f.name, f.type])).toEqual([
        ['id', 'text'],
        ['order_day', 'date'],
        ['formatted_amt', 'text'],
        ['iso_substr', 'date'],
        ['zip_text', 'text'],
      ]);

      const mssqlDb: any = {
        dialect: new MssqlDialect(),
        all: async (sql: string) => {
          if (/INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
            return [
              { name: 'id', type: 'nvarchar', IS_NULLABLE: 'NO' },
              { name: 'conv_day', type: 'varchar', IS_NULLABLE: 'YES' },
              { name: 'fmt_day', type: 'nvarchar', IS_NULLABLE: 'YES' },
              { name: 'fmt_money', type: 'nvarchar', IS_NULLABLE: 'YES' },
              { name: 'json_payload', type: 'nvarchar', IS_NULLABLE: 'YES' },
            ];
          }
          return [];
        },
      };

      const mssqlFields = await ViewSchemaInferrer.infer({
        db: mssqlDb,
        viewName: 'mssql_date_exprs',
        selectSql: `
          SELECT
            id,
            CONVERT(VARCHAR(10), TRY_CAST(created AS DATETIME2), 23) AS conv_day,
            FORMAT(TRY_CAST(created AS DATETIME2), 'yyyy-MM-dd') AS fmt_day,
            FORMAT(amount, 'N2') AS fmt_money,
            JSON_QUERY(meta, '$.tags') AS json_payload
          FROM orders
        `,
        existingCollections: [],
      });

      expect(mssqlFields.map((f) => [f.name, f.type])).toEqual([
        ['id', 'text'],
        ['conv_day', 'date'],
        ['fmt_day', 'date'],
        ['fmt_money', 'text'],
        ['json_payload', 'json'],
      ]);
    });

    it('migrates SQLite strftime/sample-date expressions and overridden view fields to Postgres and MSSQL without false-positive drift', async () => {
      await schema.createCollection({
        name: 'mig_events',
        type: 'base',
        schema: [
          { id: 'f_payload', name: 'payload', type: 'text' },
          { id: 'f_status', name: 'status', type: 'text' },
          { id: 'f_link', name: 'homepage', type: 'text' },
          { id: 'f_mail', name: 'contact_mail', type: 'text' },
          { id: 'f_occurred', name: 'occurred_at', type: 'date' },
        ],
        rlsEnabled: true,
      });
      await records.create(
        'mig_events',
        {
          id: 'ev_1',
          payload: '{"ok":true}',
          status: 'active',
          homepage: 'https://example.com',
          contact_mail: 'ops@example.com',
          occurred_at: '2026-10-01T10:00:00.000Z',
        },
        { isAdmin: true }
      );

      await schema.createCollection({
        name: 'event_rollups',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: `
              SELECT
                id,
                strftime('%Y-%m-%d', occurred_at) AS event_day,
                SUBSTR(occurred_at, 1, 10) AS sample_day,
                payload,
                status,
                homepage,
                contact_mail
              FROM mig_events
            `,
            postgres: `
              SELECT
                id,
                to_char(occurred_at::timestamptz, 'YYYY-MM-DD') AS event_day,
                SUBSTR(occurred_at, 1, 10) AS sample_day,
                payload,
                status,
                homepage,
                contact_mail
              FROM mig_events
            `,
            mssql: `
              SELECT
                id,
                CONVERT(VARCHAR(10), TRY_CAST(occurred_at AS DATETIME2), 23) AS event_day,
                LEFT(occurred_at, 10) AS sample_day,
                payload,
                status,
                homepage,
                contact_mail
              FROM mig_events
            `,
          },
        },
        schema: [
          { id: 'ov_payload', name: 'payload', type: 'json' },
          { id: 'ov_status', name: 'status', type: 'select', options: { values: ['active', 'archived'] } },
          { id: 'ov_link', name: 'homepage', type: 'url' },
          { id: 'ov_mail', name: 'contact_mail', type: 'email', options: { hidden: true } },
        ],
        rlsEnabled: true,
      });

      const pgTarget = createSimulatedTargetDriver({
        dialect: 'postgres',
        viewColumns: {
          event_rollups: [
            { name: 'id', type: 'text', nullable: false },
            { name: 'event_day', type: 'text' },
            { name: 'sample_day', type: 'text' },
            { name: 'payload', type: 'text' },
            { name: 'status', type: 'text' },
            { name: 'homepage', type: 'text' },
            { name: 'contact_mail', type: 'text' },
          ],
        },
        sampleRows: {
          event_rollups: {
            id: 'ev_1',
            event_day: '2026-10-01',
            sample_day: '2026-10-01',
            payload: '{"ok":true}',
            status: 'active',
            homepage: 'https://example.com',
            contact_mail: 'ops@example.com',
          },
        },
      });

      await DatabaseMigrationService.migrateAppScope(db.getRootDriver(), pgTarget.driver);
      const pgViewMeta = pgTarget.collections.get('event_rollups');
      const pgSchema = JSON.parse(pgViewMeta.schema);
      expect(pgSchema.find((f: any) => f.name === 'event_day')?.type).toBe('date');
      expect(pgSchema.find((f: any) => f.name === 'sample_day')?.type).toBe('date');
      expect(pgSchema.find((f: any) => f.name === 'payload')).toMatchObject({ id: 'ov_payload', type: 'json' });
      expect(pgSchema.find((f: any) => f.name === 'status')).toMatchObject({
        id: 'ov_status',
        type: 'select',
        options: { values: ['active', 'archived'] },
      });
      expect(pgSchema.find((f: any) => f.name === 'homepage')).toMatchObject({ id: 'ov_link', type: 'url' });
      expect(pgSchema.find((f: any) => f.name === 'contact_mail')).toMatchObject({
        id: 'ov_mail',
        type: 'email',
        options: { hidden: true },
      });

      const mssqlTarget = createSimulatedTargetDriver({
        dialect: 'mssql',
        viewColumns: {
          event_rollups: [
            { name: 'id', type: 'nvarchar', nullable: false },
            { name: 'event_day', type: 'varchar' },
            { name: 'sample_day', type: 'nvarchar' },
            { name: 'payload', type: 'nvarchar' },
            { name: 'status', type: 'nvarchar' },
            { name: 'homepage', type: 'nvarchar' },
            { name: 'contact_mail', type: 'nvarchar' },
          ],
        },
        sampleRows: {
          event_rollups: {
            id: 'ev_1',
            event_day: '2026-10-01',
            sample_day: '2026-10-01',
            payload: '{"ok":true}',
            status: 'active',
            homepage: 'https://example.com',
            contact_mail: 'ops@example.com',
          },
        },
      });

      await DatabaseMigrationService.migrateAppScope(db.getRootDriver(), mssqlTarget.driver);
      const mssqlSchema = JSON.parse(mssqlTarget.collections.get('event_rollups').schema);
      expect(mssqlSchema.find((f: any) => f.name === 'event_day')?.type).toBe('date');
      expect(mssqlSchema.find((f: any) => f.name === 'sample_day')?.type).toBe('date');
      expect(mssqlSchema.find((f: any) => f.name === 'payload')?.type).toBe('json');
      expect(mssqlSchema.find((f: any) => f.name === 'homepage')?.type).toBe('url');
      expect(mssqlSchema.find((f: any) => f.name === 'contact_mail')?.type).toBe('email');

      // Genuine cross-dialect drift (date on SQLite -> plain text column on Postgres) still throws
      await schema.createCollection({
        name: 'drifted_date_view',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: "SELECT id, strftime('%Y-%m-%d', occurred_at) AS event_day FROM mig_events",
            postgres: 'SELECT id, status AS event_day FROM mig_events',
          },
        },
      });

      const driftedPgTarget = createSimulatedTargetDriver({
        dialect: 'postgres',
        viewColumns: {
          event_rollups: [
            { name: 'id', type: 'text', nullable: false },
            { name: 'event_day', type: 'text' },
            { name: 'sample_day', type: 'text' },
            { name: 'payload', type: 'text' },
            { name: 'status', type: 'text' },
            { name: 'homepage', type: 'text' },
            { name: 'contact_mail', type: 'text' },
          ],
          drifted_date_view: [
            { name: 'id', type: 'text', nullable: false },
            { name: 'event_day', type: 'text' },
          ],
        },
        sampleRows: {
          event_rollups: {
            id: 'ev_1',
            event_day: '2026-10-01',
            sample_day: '2026-10-01',
            payload: '{"ok":true}',
            status: 'active',
            homepage: 'https://example.com',
            contact_mail: 'ops@example.com',
          },
          drifted_date_view: { id: 'ev_1', event_day: 'active' },
        },
      });

      await expect(
        DatabaseMigrationService.migrateAppScope(db.getRootDriver(), driftedPgTarget.driver)
      ).rejects.toThrow(/Schema drift detected for view 'drifted_date_view'.*event_day \(date -> text\)/i);
    });

    it('updates _collections (schema, options, listRule, viewRule) when re-migrating over an existing target view', async () => {
      await schema.createCollection({
        name: 'remig_items',
        type: 'base',
        schema: [
          { id: 'f_title', name: 'title', type: 'text', required: true },
          { id: 'f_price', name: 'price', type: 'number', required: true },
        ],
        rlsEnabled: true,
      });
      await records.create('remig_items', { id: 'r1', title: 'Item 1', price: 25 }, { isAdmin: true });

      await schema.createCollection({
        name: 'remig_view',
        type: 'view',
        options: {
          customTag: 'v1',
          viewQueries: { sqlite: 'SELECT id, title FROM remig_items' },
        },
        rlsEnabled: true,
        viewRule: '',
      });

      const targetDriver = new NodeSqliteDriver(':memory:');
      try {
        await DatabaseMigrationService.migrateAppScope(db.getRootDriver(), targetDriver);

        const initialMeta = targetDriver
          .prepareSync("SELECT schema, options, rlsEnabled FROM _collections WHERE name = 'remig_view'")
          .get<any>();
        expect(JSON.parse(initialMeta.schema).map((f: any) => f.name)).toEqual(['id', 'title']);
        expect(JSON.parse(initialMeta.options)).toMatchObject({ customTag: 'v1' });
        expect(Boolean(initialMeta.rlsEnabled)).toBe(true);

        // Update source view SQL, schema override, options, and rlsEnabled, then re-migrate onto same target
        await schema.updateCollection('remig_view', {
          options: {
            customTag: 'v2',
            viewQueries: { sqlite: 'SELECT id, title, price FROM remig_items' },
          },
          schema: [{ id: 'custom_title_id', name: 'title', type: 'url' }],
          rlsEnabled: false,
        });

        await DatabaseMigrationService.migrateAppScope(db.getRootDriver(), targetDriver);

        const updatedMeta = targetDriver
          .prepareSync("SELECT schema, options, rlsEnabled FROM _collections WHERE name = 'remig_view'")
          .get<any>();
        const updatedSchema = JSON.parse(updatedMeta.schema);
        expect(updatedSchema.map((f: any) => [f.name, f.type])).toEqual([
          ['id', 'text'],
          ['title', 'url'],
          ['price', 'number'],
        ]);
        expect(updatedSchema.find((f: any) => f.name === 'title')?.id).toBe('custom_title_id');
        expect(JSON.parse(updatedMeta.options)).toMatchObject({
          customTag: 'v2',
          viewQueries: { sqlite: 'SELECT id, title, price FROM remig_items' },
        });
        expect(Boolean(updatedMeta.rlsEnabled)).toBe(false);

        const targetRows = targetDriver.prepareSync('SELECT id, title, price FROM remig_view').all();
        expect(targetRows).toEqual([{ id: 'r1', title: 'Item 1', price: 25 }]);
      } finally {
        await targetDriver.close();
      }
    });
  });

  // ------------------------------------------------------------------
  // 8. Deterministic Pagination on Aggregate Views Without id/created
  // ------------------------------------------------------------------
  describe('Deterministic Pagination on Aggregate Views Without id or created', () => {
    it('paginates id/created-less aggregate views deterministically by first schema column ASC across SQLite, Postgres, and MSSQL', async () => {
      await schema.createCollection({
        name: 'sales_ledger',
        type: 'base',
        schema: [
          { id: 'f_region', name: 'region', type: 'text', required: true },
          { id: 'f_amount', name: 'amount', type: 'number', required: true },
        ],
        rlsEnabled: true,
      });

      const regions = ['zeta', 'alpha', 'delta', 'beta', 'epsilon'];
      for (let i = 0; i < regions.length; i++) {
        await records.create(
          'sales_ledger',
          { region: regions[i], amount: (i + 1) * 10 },
          { isAdmin: true }
        );
      }

      await schema.createCollection({
        name: 'region_totals',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT region, SUM(amount) AS total_amount, COUNT(*) AS entry_count FROM sales_ledger GROUP BY region',
          },
        },
        rlsEnabled: true,
        viewRule: '',
      });

      // No ?sort= supplied: pages 1, 2, 3 must return region ASC with disjoint boundaries
      const page1 = await records.getList('region_totals', { page: 1, perPage: 2 });
      const page2 = await records.getList('region_totals', { page: 2, perPage: 2 });
      const page3 = await records.getList('region_totals', { page: 3, perPage: 2 });

      expect(page1.totalItems).toBe(5);
      expect(page1.totalPages).toBe(3);
      expect(page1.items.map((r) => r.region)).toEqual(['alpha', 'beta']);
      expect(page2.items.map((r) => r.region)).toEqual(['delta', 'epsilon']);
      expect(page3.items.map((r) => r.region)).toEqual(['zeta']);

      // Verify generated SQL across SQLite, PostgreSQL, and MSSQL dialects (no ORDER BY (SELECT NULL))
      const viewCol = schema.getCollection('region_totals')!;
      for (const dialect of [new SqliteDialect(), new PostgresDialect(), new MssqlDialect()]) {
        let capturedQuerySql = '';
        const mockDb: any = {
          dialect,
          get: async () => ({ count: 5 }),
          all: async (sql: string) => {
            capturedQuerySql = sql;
            return [];
          },
        };
        const mockSchema: any = {
          getCollectionOrThrow: async () => viewCol,
        };
        const dialectRecords = new RecordService(mockDb, mockSchema, ruleEngine, eventBus, realtime, undefined, fts, authz);
        await dialectRecords.getList('region_totals', { page: 2, perPage: 2 });

        if (dialect.name === 'mssql') {
          expect(capturedQuerySql).toContain('ORDER BY [region] ASC');
          expect(capturedQuerySql).not.toContain('ORDER BY (SELECT NULL)');
          expect(capturedQuerySql).toContain('OFFSET ? ROWS FETCH NEXT ? ROWS ONLY');
        } else {
          expect(capturedQuerySql).toContain('ORDER BY "region" ASC');
          expect(capturedQuerySql).toContain('LIMIT ? OFFSET ?');
        }
      }
    });

    it('skips masked authEmail first column for non-admin callers when falling back to default view sort', async () => {
      const authCol: any = {
        id: 'col_view_auth_email_first',
        name: 'user_spend_summary',
        type: 'view',
        rlsEnabled: true,
        schema: [
          { id: 'f_mail', name: 'contact_email', type: 'email', options: { authEmail: true, authCollection: 'users' } },
          { id: 'f_tier', name: 'tier', type: 'text' },
          { id: 'f_total', name: 'total_spent', type: 'number' },
        ],
      };

      let anonSql = '';
      let adminSql = '';
      const mockSchema: any = { getCollectionOrThrow: async () => authCol };

      const anonRecords = new RecordService(
        {
          dialect: new MssqlDialect(),
          get: async () => ({ count: 0 }),
          all: async (sql: string) => {
            anonSql = sql;
            return [];
          },
        } as any,
        mockSchema,
        ruleEngine,
        eventBus,
        realtime,
        undefined,
        fts,
        authz
      );
      const nowIso = new Date().toISOString();
      db.runSync(
        `INSERT OR REPLACE INTO _resource_access (id, resourceType, resourceName, enabled, rules, system, created, updated) VALUES (?, 'collection', ?, 1, ?, 0, ?, ?)`,
        'ra_test_user_spend_summary',
        'user_spend_summary',
        JSON.stringify([{ subject: 'public', actions: ['list', 'view', 'export'], rowScope: 'all' }]),
        nowIso,
        nowIso
      );
      authz.clearCache();
      await anonRecords.getList('user_spend_summary', { page: 1, perPage: 10 });
      expect(anonSql).toContain('ORDER BY [tier] ASC');
      expect(anonSql).not.toContain('contact_email');

      const adminRecords = new RecordService(
        {
          dialect: new MssqlDialect(),
          get: async () => ({ count: 0 }),
          all: async (sql: string) => {
            adminSql = sql;
            return [];
          },
        } as any,
        mockSchema,
        ruleEngine,
        eventBus,
        realtime,
        undefined,
        fts
      );
      await adminRecords.getList('user_spend_summary', { page: 1, perPage: 10 }, { isAdmin: true });
      expect(adminSql).toContain('ORDER BY [contact_email] ASC');
    });
  });
});
