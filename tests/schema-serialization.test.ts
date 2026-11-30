import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../src/NodeStack';
import { ConfigService } from '../src/core/config/ConfigService';
import { DatabaseService } from '../src/database/DatabaseService';
import { NodeSqliteDriver } from '../src/database/drivers/NodeSqliteDriver';
import { PostgresDriver } from '../src/database/drivers/PostgresDriver';
import { SchemaService } from '../src/schema/SchemaService';
import { FtsService } from '../src/records/FtsService';

describe('Schema Mutation Serialization (runSerialized Coverage)', () => {
  const testDir = path.resolve(__dirname, `../.test_schema_serialization_${Date.now()}`);
  let app: NodeStack;

  beforeEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    app = new NodeStack({ dataDir: testDir });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
  });

  function createGate() {
    let notifyEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { entered, notifyEntered, gate, release };
  }

  it('preserves synchronous return/throw behavior when SchemaService is idle on SQLite', () => {
    const col = app.schema.createCollection({
      name: 'sync_idle_items',
      type: 'base',
      schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
    });
    expect(col.name).toBe('sync_idle_items');

    const updated = app.schema.updateCollection('sync_idle_items', {
      listRule: '',
    });
    expect(updated.listRule).toBe('');

    const delRes = app.schema.deleteCollection('sync_idle_items');
    expect(delRes).toBeUndefined();
    expect(app.schema.getCollection('sync_idle_items')).toBeUndefined();

    expect(() => app.schema.deleteCollection('sync_idle_items')).toThrow(/not found/i);
  });

  it('serializes direct SDK createCollection behind an in-flight beforeDrop deletion', async () => {
    app.schema.createCollection({
      name: 'base_docs',
      type: 'base',
      schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
    });

    const { entered, notifyEntered, gate, release } = createGate();

    const deletePromise = app.schema.deleteCollection('base_docs', {
      beforeDrop: async () => {
        notifyEntered();
        await gate;
      },
    });
    await entered;

    let createSettled = false;
    const createPromise = Promise.resolve(
      app.schema.createCollection({
        name: 'late_docs_view',
        type: 'view',
        options: { viewQueries: { sqlite: 'SELECT id, title FROM base_docs' } },
      })
    ).then(
      (col) => {
        createSettled = true;
        return { ok: true as const, col };
      },
      (err) => {
        createSettled = true;
        return { ok: false as const, message: err?.message };
      }
    );

    await new Promise((r) => setTimeout(r, 25));
    expect(createSettled).toBe(false);
    expect(app.schema.getCollection('base_docs')).toBeDefined();

    release();
    await expect(deletePromise).resolves.toBeUndefined();

    const createResult = await createPromise;
    expect(createResult.ok).toBe(false);
    expect(app.schema.getCollection('base_docs')).toBeUndefined();
    expect(app.schema.getCollection('late_docs_view')).toBeUndefined();
  });

  it('serializes direct SDK updateCollection behind an in-flight beforeDrop deletion', async () => {
    app.schema.createCollection({
      name: 'rename_target',
      type: 'base',
      schema: [{ id: 'f_name', name: 'name', type: 'text', required: true }],
    });

    const { entered, notifyEntered, gate, release } = createGate();

    const deletePromise = app.schema.deleteCollection('rename_target', {
      beforeDrop: async () => {
        notifyEntered();
        await gate;
      },
    });
    await entered;

    let updateSettled = false;
    const updatePromise = Promise.resolve(
      app.schema.updateCollection('rename_target', { name: 'rename_target_v2' })
    ).then(
      (col) => {
        updateSettled = true;
        return { ok: true as const, col };
      },
      (err) => {
        updateSettled = true;
        return { ok: false as const, statusCode: err?.statusCode, message: err?.message };
      }
    );

    await new Promise((r) => setTimeout(r, 25));
    expect(updateSettled).toBe(false);
    expect(app.schema.getCollection('rename_target')).toBeDefined();

    release();
    await expect(deletePromise).resolves.toBeUndefined();

    const updateResult = await updatePromise;
    expect(updateResult.ok).toBe(false);
    expect(updateResult.statusCode).toBe(404);
    expect(app.schema.getCollection('rename_target')).toBeUndefined();
    expect(app.schema.getCollection('rename_target_v2')).toBeUndefined();
  });

  it('serializes sync deleteCollection (without beforeDrop) behind in-flight beforeDrop and previewViewQuery', async () => {
    app.schema.createCollection({
      name: 'sync_drop_target',
      type: 'base',
      schema: [{ id: 'f_name', name: 'name', type: 'text', required: true }],
    });

    const { entered, notifyEntered, gate, release } = createGate();

    const deleteWithBeforeDrop = app.schema.deleteCollection('sync_drop_target', {
      beforeDrop: async () => {
        notifyEntered();
        await gate;
      },
    });
    await entered;

    // Call sync deleteCollection (no beforeDrop) while beforeDrop is suspended
    let secondDeleteSettled = false;
    const secondDelete = Promise.resolve(app.schema.deleteCollection('sync_drop_target')).then(
      () => {
        secondDeleteSettled = true;
        return { ok: true as const };
      },
      (err) => {
        secondDeleteSettled = true;
        return { ok: false as const, statusCode: err?.statusCode };
      }
    );

    await new Promise((r) => setTimeout(r, 25));
    expect(secondDeleteSettled).toBe(false);
    expect(app.schema.getCollection('sync_drop_target')).toBeDefined();

    release();
    await expect(deleteWithBeforeDrop).resolves.toBeUndefined();
    const secondRes = await secondDelete;
    expect(secondRes).toEqual({ ok: false, statusCode: 404 });

    // Also ensure sync deleteCollection queues behind an active previewViewQuery
    app.schema.createCollection({
      name: 'previewed_orders',
      type: 'base',
      schema: [{ id: 'f_amount', name: 'amount', type: 'number', required: true }],
    });

    const previewPromise = app.schema.previewViewQuery({
      viewQueries: { sqlite: 'SELECT id, amount FROM previewed_orders' },
      dialect: 'sqlite',
    });
    const dropAfterPreview = Promise.resolve(app.schema.deleteCollection('previewed_orders'));

    const [previewRes] = await Promise.all([previewPromise, dropAfterPreview]);
    expect(previewRes.valid).toBe(true);
    expect(app.schema.getCollection('previewed_orders')).toBeUndefined();
  });

  it('serializes TemplateService.apply with runSerialized against concurrent overwrite, SDK mutations, and preview', async () => {
    const runSerializedSpy = vi.spyOn(app.schema, 'runSerialized');

    // Initial apply
    const first = await app.templates.apply('blog');
    expect(first.success).toBe(true);
    expect(first.skipped).toBe(false);
    expect(runSerializedSpy).toHaveBeenCalled();

    // Suspend inside deleteRecordFiles (called inside overwrite's beforeDrop)
    const origDeleteRecordFiles = app.files.deleteRecordFiles.bind(app.files);
    const { entered, notifyEntered, gate, release } = createGate();
    let gateTriggered = false;

    (app.files as any).deleteRecordFiles = async (colId: string, recordId: string) => {
      if (!gateTriggered) {
        gateTriggered = true;
        notifyEntered();
        await gate;
      }
      return origDeleteRecordFiles(colId, recordId);
    };

    try {
      const overwritePromise = app.templates.apply('blog', { overwrite: true });
      await entered;

      const order: string[] = [];

      // Launch concurrent SDK createCollection, updateCollection, sync deleteCollection, and second TemplateService.apply
      const concurrentCreate = Promise.resolve(
        app.schema.createCollection({
          name: 'concurrent_sdk_col',
          type: 'base',
          schema: [{ id: 'f_v', name: 'v', type: 'text' }],
        })
      ).then((c) => {
        order.push('create');
        return c;
      });

      const concurrentUpdate = Promise.resolve(
        app.schema.updateCollection('posts', { listRule: '' })
      ).then((c) => {
        order.push('update');
        return c;
      });

      const concurrentSyncDelete = Promise.resolve(
        app.schema.deleteCollection('concurrent_sdk_col')
      ).then(() => {
        order.push('delete');
      });

      const concurrentTemplateApply = app.templates.apply('blog', { overwrite: false }).then((r) => {
        order.push('template2');
        return r;
      });

      await new Promise((r) => setTimeout(r, 25));
      // None of the concurrent mutations may have completed while TemplateService.apply holds runSerialized
      expect(order).toEqual([]);

      release();

      const [overwriteRes, createdCol, updatedCol, , secondTemplateRes] = await Promise.all([
        overwritePromise.then((r) => {
          order.push('overwrite');
          return r;
        }),
        concurrentCreate,
        concurrentUpdate,
        concurrentSyncDelete,
        concurrentTemplateApply,
      ]);

      expect(overwriteRes.success).toBe(true);
      expect(overwriteRes.skipped).toBe(false);
      expect(createdCol.name).toBe('concurrent_sdk_col');
      expect(updatedCol.listRule).toBe('');
      expect(app.schema.getCollection('concurrent_sdk_col')).toBeUndefined();
      expect(secondTemplateRes.skipped).toBe(true);
      expect(order).toEqual(['overwrite', 'create', 'update', 'delete', 'template2']);
    } finally {
      (app.files as any).deleteRecordFiles = origDeleteRecordFiles;
    }
  });

  it('serializes concurrent createCollection, updateCollection, and deleteCollection on async drivers (PostgresDriver)', async () => {
    const backing = new NodeSqliteDriver(':memory:');
    backing.execSync(`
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
    `);

    const makeClient = () => ({
      query: async (sql: string, params?: any[]) => {
        // Yield across timers to expose any missing serialization lock
        await new Promise((r) => setTimeout(r, 2));
        const trimmed = sql.trim();
        if (/^(BEGIN|COMMIT|ROLLBACK|SET\s+LOCAL|SET\s+search_path|DISCARD\s+TEMP)/i.test(trimmed)) {
          if (/^(BEGIN|COMMIT|ROLLBACK);?$/i.test(trimmed)) {
            backing.execSync(trimmed.replace(/;$/, ''));
          }
          return { rows: [] };
        }
        const sqliteSql = trimmed
          .replace(/\$\d+/g, '?')
          .replace(/\bVARCHAR\(\d+\)/gi, 'TEXT')
          .replace(/\bJSONB\b/gi, 'TEXT')
          .replace(/\bBOOLEAN\b/gi, 'INTEGER')
          .replace(/\bTIMESTAMPTZ\b/gi, 'TEXT')
          .replace(/\bDOUBLE\s+PRECISION\b/gi, 'REAL');
        if (/^SELECT\b/i.test(sqliteSql)) {
          const rows = backing.prepareSync(sqliteSql).all(...(params || []));
          return { rows, rowCount: rows.length };
        }
        if (/^(INSERT|UPDATE|DELETE)\b/i.test(sqliteSql)) {
          backing.prepareSync(sqliteSql).run(...(params || []));
          return { rows: [], rowCount: 1 };
        }
        backing.execSync(sqliteSql);
        return { rows: [] };
      },
      release: () => {},
    });

    const mockPool = {
      connect: async () => makeClient(),
      query: async (sql: string, params?: any[]) => makeClient().query(sql, params),
      end: async () => {},
    };

    const pgDriver = new PostgresDriver({ pool: mockPool as any, schemaName: 'public' });
    const pgDb = new DatabaseService(new ConfigService({ dataDir: testDir }), pgDriver);
    const pgSchema = new SchemaService(pgDb);

    try {
      const runSerializedSpy = vi.spyOn(pgSchema, 'runSerialized');

      // Two concurrent creates with the same name must serialize: one succeeds, one fails with 409 ConflictError
      const results = await Promise.allSettled([
        pgSchema.createCollection({
          name: 'async_items',
          type: 'base',
          schema: [{ id: 'f_title', name: 'title', type: 'text' }],
        }),
        pgSchema.createCollection({
          name: 'async_items',
          type: 'base',
          schema: [{ id: 'f_title', name: 'title', type: 'text' }],
        }),
      ]);

      expect(runSerializedSpy).toHaveBeenCalledTimes(2);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason?.statusCode).toBe(409);

      // Concurrent update + delete must serialize cleanly without transaction interleaving
      const [updateOutcome, deleteOutcome] = await Promise.allSettled([
        pgSchema.updateCollection('async_items', { listRule: '' }),
        pgSchema.deleteCollection('async_items'),
      ]);
      expect(updateOutcome.status).toBe('fulfilled');
      expect(deleteOutcome.status).toBe('fulfilled');
      expect(await pgSchema.getCollection('async_items')).toBeUndefined();
    } finally {
      await pgDriver.close();
      await backing.close();
    }
  });
});
