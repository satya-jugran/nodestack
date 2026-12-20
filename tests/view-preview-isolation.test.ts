import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../src/kernel/config/ConfigService';
import { DatabaseService } from '../src/modules/datastore/database/DatabaseService';
import { NodeSqliteDriver } from '../src/modules/datastore/database/drivers/NodeSqliteDriver';
import { PostgresDriver } from '../src/modules/datastore/database/drivers/PostgresDriver';
import { MssqlDriver } from '../src/modules/datastore/database/drivers/MssqlDriver';
import { SchemaService } from '../src/modules/datastore/schema/SchemaService';
import { ViewSchemaInferrer } from '../src/modules/datastore/schema/ViewSchemaInferrer';
import { CollectionController } from '../src/gateway/http/controllers/CollectionController';
import { FtsService } from '../src/modules/datastore/records/FtsService';
import { RecordService } from '../src/modules/datastore/records/RecordService';
import { RuleEngine } from '../src/modules/datastore/rules/RuleEngine';
import { EventBus } from '../src/kernel/events/EventBus';
import { RealtimeService } from '../src/modules/messaging/realtime/RealtimeService';

describe('previewViewQuery Serialization, Rollback & Read-Replica Isolation', () => {
  const testDir = path.resolve(__dirname, `../.test_view_preview_iso_${Date.now()}`);
  let db: DatabaseService;
  let schema: SchemaService;
  let records: RecordService;

  beforeEach(async () => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testDir, { recursive: true });

    const config = new ConfigService({ dataDir: testDir });
    db = new DatabaseService(config, new NodeSqliteDriver(path.join(testDir, 'data.db')));
    await db.init();
    const fts = new FtsService(db);
    schema = new SchemaService(db, fts);
    const ruleEngine = new RuleEngine();
    const realtime = new RealtimeService(ruleEngine, schema);
    records = new RecordService(db, schema, ruleEngine, new EventBus(), realtime, undefined, fts);

    await schema.createCollection({
      name: 'orders',
      type: 'base',
      schema: [
        { id: 'f_customer', name: 'customer', type: 'text', required: true },
        { id: 'f_amount', name: 'amount', type: 'number', required: true },
      ],
      listRule: '',
    });
    await records.create('orders', { id: 'ord_1', customer: 'Alice', amount: 120 }, { isAdmin: true });
    await records.create('orders', { id: 'ord_2', customer: 'Bob', amount: 80 }, { isAdmin: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('SQLite: previewViewQuery rolls back completely without bumping PRAGMA schema_version or leaving views', async () => {
    const getSchemaVersion = async () => {
      const row = await db.prepare('PRAGMA schema_version').get<{ schema_version: number }>();
      return row?.schema_version;
    };

    const versionBefore = await getSchemaVersion();
    expect(typeof versionBefore).toBe('number');

    const okPreview = await schema.previewViewQuery({
      name: 'preview_orders',
      viewQueries: { sqlite: 'SELECT id, customer, amount FROM orders ORDER BY amount DESC' },
      dialect: 'sqlite',
      limit: 10,
    });
    expect(okPreview.valid).toBe(true);
    expect(okPreview.rows).toHaveLength(2);
    expect(okPreview.schema.map((f) => [f.name, f.type])).toEqual([
      ['id', 'text'],
      ['customer', 'text'],
      ['amount', 'number'],
    ]);

    expect(await getSchemaVersion()).toBe(versionBefore);
    expect(
      await db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE '_nodestack_preview_%'").all()
    ).toHaveLength(0);

    const badPreview = await schema.previewViewQuery({
      viewQueries: { sqlite: 'SELECT id, missing_col FROM orders' },
      dialect: 'sqlite',
    });
    expect(badPreview.valid).toBe(false);
    expect(badPreview.error).toMatch(/no such column/i);
    expect(await getSchemaVersion()).toBe(versionBefore);
    expect(
      await db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE '_nodestack_preview_%'").all()
    ).toHaveLength(0);
  });

  it('SQLite: previewViewQuery rolls back inside an outer transaction via savepoint without aborting outer work', async () => {
    const result = await db.transaction(async () => {
      await db.prepare('INSERT INTO orders (id, customer, amount, created, updated) VALUES (?, ?, ?, ?, ?)').run(
        'ord_3',
        'Charlie',
        200,
        new Date().toISOString(),
        new Date().toISOString()
      );
      const preview = await schema.previewViewQuery({
        viewQueries: { sqlite: 'SELECT id, customer, amount FROM orders ORDER BY amount DESC' },
        dialect: 'sqlite',
      });
      return preview;
    });

    expect(result.valid).toBe(true);
    expect(result.rows.map((r) => r.id)).toEqual(['ord_3', 'ord_1', 'ord_2']);
    expect(
      await db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE '_nodestack_preview_%'").all()
    ).toHaveLength(0);
    const persisted = await db.prepare('SELECT id FROM orders WHERE id = ?').get('ord_3');
    expect(persisted).toBeDefined();
  });

  it('CollectionController.previewView serializes via runSerialized without deadlocking nested runSerialized', async () => {
    const controller = new CollectionController(schema);
    const runSerializedSpy = vi.spyOn(schema, 'runSerialized');

    const replies: any[] = [];
    const makeReply = () => {
      const r: any = {
        statusCode: 200,
        status(c: number) {
          r.statusCode = c;
          return r;
        },
        send(payload: any) {
          replies.push(payload);
          return r;
        },
      };
      return r;
    };

    await Promise.all([
      controller.previewView(
        { body: { viewQueries: { sqlite: 'SELECT id, amount FROM orders' }, dialect: 'sqlite' } } as any,
        makeReply()
      ),
      controller.previewView(
        { body: { viewQueries: { sqlite: 'SELECT id, customer FROM orders' }, dialect: 'sqlite' } } as any,
        makeReply()
      ),
    ]);

    expect(runSerializedSpy).toHaveBeenCalled();
    expect(replies).toHaveLength(2);
    expect(replies.every((r) => r.valid === true)).toBe(true);
    expect(
      await db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE '_nodestack_preview_%'").all()
    ).toHaveLength(0);
  });

  it('PostgresDriver: previewViewQuery runs inside a rolled-back transaction on primary and never queries read replicas', async () => {
    const backing = new NodeSqliteDriver(':memory:');
    await backing.exec(`
      CREATE TABLE _collections (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        type TEXT NOT NULL,
        system INTEGER NOT NULL DEFAULT 0,
        schema TEXT NOT NULL,
        indexes TEXT NOT NULL,
        listRule TEXT,
        viewRule TEXT,
        createRule TEXT,
        updateRule TEXT,
        deleteRule TEXT,
        options TEXT NOT NULL,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        customer TEXT NOT NULL,
        amount REAL NOT NULL,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      INSERT INTO orders (id, customer, amount, created, updated)
      VALUES ('o1', 'Alice', 99.5, '2026-01-01', '2026-01-01');
    `);

    const primarySql: string[] = [];
    const replicaSql: string[] = [];
    let inTx = false;
    let viewsCreatedOnPrimary = new Set<string>();

    const makePrimaryClient = () => ({
      query: async (sql: string, params?: any[]) => {
        const trimmed = sql.trim();
        primarySql.push(trimmed);
        if (/^BEGIN;?$/i.test(trimmed)) {
          inTx = true;
          await backing.exec('BEGIN');
          return { rows: [] };
        }
        if (/^COMMIT;?$/i.test(trimmed)) {
          inTx = false;
          await backing.exec('COMMIT');
          return { rows: [] };
        }
        if (/^ROLLBACK;?$/i.test(trimmed)) {
          inTx = false;
          viewsCreatedOnPrimary.clear();
          await backing.exec('ROLLBACK');
          return { rows: [] };
        }
        if (/^SET\s+(?:LOCAL\s+)?search_path/i.test(trimmed) || /^DISCARD\s+TEMP/i.test(trimmed)) {
          return { rows: [] };
        }
        if (/^(SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT|RELEASE\s+SAVEPOINT)\s+/i.test(trimmed)) {
          await backing.exec(trimmed);
          return { rows: [] };
        }
        const createOrReplace = trimmed.match(/^CREATE\s+OR\s+REPLACE\s+VIEW\s+"([^"]+)"\s+AS\s+([\s\S]+)$/i);
        if (createOrReplace) {
          const [, vName, selectSql] = createOrReplace;
          await backing.exec(`DROP VIEW IF EXISTS "${vName}"`);
          await backing.exec(`CREATE VIEW "${vName}" AS ${selectSql}`);
          viewsCreatedOnPrimary.add(vName);
          return { rows: [] };
        }
        if (/information_schema\.columns/i.test(trimmed)) {
          const vName = String(params?.[0] || '');
          const cols = await backing.prepare(`PRAGMA table_info("${vName}")`).all<any>();
          return {
            rows: cols.map((c) => ({
              name: c.name,
              type: c.type || 'text',
              udt_name: c.type || 'text',
              is_nullable: c.notnull ? 'NO' : 'YES',
              column_default: c.dflt_value ?? null,
            })),
          };
        }
        const sqliteSql = trimmed.replace(/\$\d+/g, '?');
        const rows = await backing.prepare(sqliteSql).all(...(params || []));
        return { rows, rowCount: rows.length };
      },
      release: () => {},
    });

    const mockPrimaryPool = {
      connect: async () => makePrimaryClient(),
      query: async (sql: string, params?: any[]) => makePrimaryClient().query(sql, params),
      end: async () => {},
    };

    const mockReplicaPool = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.startsWith('SET search_path') || sql.startsWith('DISCARD')) {
            return { rows: [] };
          }
          replicaSql.push(sql.trim());
          throw new Error('Replica lag: relation does not exist');
        },
        release: () => {},
      }),
      query: async (sql: string) => {
        replicaSql.push(sql.trim());
        throw new Error('Replica lag: relation does not exist');
      },
      end: async () => {},
    };

    const pgDriver = new PostgresDriver({
      pool: mockPrimaryPool as any,
      replicaPools: [mockReplicaPool as any],
      schemaName: 'public',
    });
    const pgDb = new DatabaseService(new ConfigService({ dataDir: testDir }), pgDriver);
    const pgSchema = new SchemaService(pgDb);

    const preview = await pgSchema.previewViewQuery({
      viewQueries: { postgres: 'SELECT id, customer, amount FROM orders' },
      dialect: 'postgres',
      limit: 5,
    });

    expect(preview.valid).toBe(true);
    expect(preview.rows).toHaveLength(1);
    expect(preview.rows[0]).toMatchObject({ id: 'o1', customer: 'Alice', amount: 99.5 });
    expect(preview.schema.map((f) => f.name)).toEqual(['id', 'customer', 'amount']);
    expect(replicaSql).toHaveLength(0);
    expect(primarySql).toContain('BEGIN;');
    expect(primarySql).toContain('ROLLBACK;');
    expect(primarySql).not.toContain('COMMIT;');
    expect(inTx).toBe(false);
    expect(
      await backing.prepare("SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE '_nodestack_preview_%'").all()
    ).toHaveLength(0);

    // Calling ViewSchemaInferrer.infer outside a transaction must also pin reads to primary
    await backing.exec('CREATE VIEW "committed_pg_view" AS SELECT id, customer FROM orders');
    const outsideInferred = await ViewSchemaInferrer.infer({
      db: pgDb,
      viewName: 'committed_pg_view',
      selectSql: 'SELECT id, customer FROM orders',
      existingCollections: [],
    });
    expect(outsideInferred.map((f) => f.name)).toEqual(['id', 'customer']);
    expect(replicaSql).toHaveLength(0);

    // Regular user reads outside a transaction still route to replica
    await expect(pgDb.all('SELECT * FROM orders')).rejects.toThrow(/Replica lag/i);
    expect(replicaSql.length).toBeGreaterThan(0);

    await pgDriver.close();
    await backing.close();
  });

  it('MssqlDriver: previewViewQuery runs inside a rolled-back transaction on primary and never queries read replicas', async () => {
    const primarySql: string[] = [];
    const replicaSql: string[] = [];
    const createdViews = new Set<string>();
    let txBegun = 0;
    let txCommitted = 0;
    let txRolledBack = 0;

    const executeOnPrimary = async (sql: string) => {
      const trimmed = sql.trim();
      primarySql.push(trimmed);

      if (/^SAVE\s+TRANSACTION\s+/i.test(trimmed) || /^ROLLBACK\s+TRANSACTION\s+/i.test(trimmed)) {
        return { recordset: [], rowsAffected: [0] };
      }

      const dropMatch = trimmed.match(/DROP\s+VIEW\s+\[([^\]]+)\]/i);
      if (dropMatch) {
        createdViews.delete(dropMatch[1]);
        return { recordset: [], rowsAffected: [0] };
      }

      const createMatch = trimmed.match(/^CREATE\s+VIEW\s+\[([^\]]+)\]\s+AS\s+([\s\S]+)$/i);
      if (createMatch) {
        createdViews.add(createMatch[1]);
        return { recordset: [], rowsAffected: [0] };
      }

      if (/INFORMATION_SCHEMA\.COLUMNS/i.test(trimmed)) {
        return {
          recordset: [
            { name: 'id', type: 'nvarchar', IS_NULLABLE: 'NO', default_value: null },
            { name: 'expr_col', type: 'nvarchar', IS_NULLABLE: 'YES', default_value: null },
          ],
          rowsAffected: [2],
        };
      }

      const selectViewMatch = trimmed.match(/FROM\s+\[(_nodestack_preview_[a-z0-9]+|committed_mssql_view)\]/i);
      if (selectViewMatch) {
        const vName = selectViewMatch[1];
        if (!createdViews.has(vName)) {
          throw new Error(`Invalid object name '${vName}'`);
        }
        if (/WHERE\s+1\s*=\s*0/i.test(trimmed)) {
          return { recordset: [], rowsAffected: [0] };
        }
        return {
          recordset: [{ id: 'm1', expr_col: 'hello' }],
          rowsAffected: [1],
        };
      }

      if (/FROM\s+_collections/i.test(trimmed)) {
        return { recordset: [], rowsAffected: [0] };
      }

      return { recordset: [], rowsAffected: [0] };
    };

    const makeRequest = () => ({
      input: () => {},
      batch: executeOnPrimary,
      query: executeOnPrimary,
    });

    const mockPrimaryPool = {
      request: makeRequest,
      transaction: () => ({
        begin: async () => {
          txBegun++;
        },
        commit: async () => {
          txCommitted++;
        },
        rollback: async () => {
          txRolledBack++;
          createdViews.clear();
        },
        request: makeRequest,
      }),
      close: async () => {},
    };

    const mockReplicaPool = {
      request: () => ({
        input: () => {},
        query: async (sql: string) => {
          replicaSql.push(sql.trim());
          throw new Error('Replica lag: Invalid object name');
        },
      }),
      close: async () => {},
    };

    const mssqlDriver = new MssqlDriver({
      connectionPool: mockPrimaryPool,
      replicaPools: [mockReplicaPool],
      schemaName: 'dbo',
    });
    const mssqlDb = new DatabaseService(new ConfigService({ dataDir: testDir }), mssqlDriver);
    const mssqlSchema = new SchemaService(mssqlDb);

    const preview = await mssqlSchema.previewViewQuery({
      viewQueries: { mssql: 'SELECT id, expr_col FROM orders' },
      dialect: 'mssql',
      limit: 5,
    });

    expect(preview.valid).toBe(true);
    expect(preview.rows).toEqual([{ id: 'm1', expr_col: 'hello' }]);
    expect(preview.schema.map((f) => f.name)).toEqual(['id', 'expr_col']);
    expect(replicaSql).toHaveLength(0);
    expect(txBegun).toBe(1);
    expect(txRolledBack).toBe(1);
    expect(txCommitted).toBe(0);
    expect(createdViews.size).toBe(0);

    // Nested transaction inside MssqlDriver uses SAVE TRANSACTION / ROLLBACK TRANSACTION without rolling back outer tx
    await mssqlDb.transaction(async () => {
      const nestedPreview = await mssqlSchema.previewViewQuery({
        viewQueries: { mssql: 'SELECT id, expr_col FROM orders' },
        dialect: 'mssql',
      });
      expect(nestedPreview.valid).toBe(true);
    });
    expect(txBegun).toBe(2);
    expect(txCommitted).toBe(1);
    expect(txRolledBack).toBe(1);
    expect(primarySql.some((s) => /^SAVE\s+TRANSACTION\s+sp_/i.test(s))).toBe(true);
    expect(primarySql.some((s) => /^ROLLBACK\s+TRANSACTION\s+sp_/i.test(s))).toBe(true);
    expect(replicaSql).toHaveLength(0);

    // ViewSchemaInferrer.infer called outside a transaction pins metadata + TOP 1 sample row to primary
    createdViews.add('committed_mssql_view');
    const inferredOutside = await ViewSchemaInferrer.infer({
      db: mssqlDb,
      viewName: 'committed_mssql_view',
      selectSql: "SELECT id, LOWER(name) AS expr_col FROM orders",
      existingCollections: [],
    });
    expect(inferredOutside.map((f) => f.name)).toEqual(['id', 'expr_col']);
    expect(replicaSql).toHaveLength(0);

    // Regular user reads outside a transaction still route to replica
    await expect(mssqlDb.all('SELECT * FROM orders')).rejects.toThrow(/Replica lag/i);
    expect(replicaSql.length).toBeGreaterThan(0);

    await mssqlDriver.close();
  });
});
