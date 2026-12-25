import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode } from '@nodestackapp/contracts';
import {
  BackupJournalManager,
  BackupService,
  BaseEngine,
  ConfigService,
  DatabaseMigrationService,
  DeltaEngine,
  LocalBackupStorage,
  LocalFsStorageDriver,
  NodeSqliteDriver,
  NodeStack,
  S3BackupStorage,
  TupleZstdCodec,
  TupleZstdWriter,
  type BackupWireFrame,
  type HostBackupManifest,
  type IDatabaseDriver,
  type TenantOrSystemSnapshotManifest,
} from '../src/index';
import { PostgresDialect } from '../src/modules/datastore/database/dialects/PostgresDialect';
import { MssqlDialect } from '../src/modules/datastore/database/dialects/MssqlDialect';
import { MssqlQueryQualifier } from '../src/modules/datastore/MssqlQueryQualifier';
import { MockS3Server } from './helpers/MockS3Server';

class TempDirTracker {
  private readonly dirs: string[] = [];

  public create(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nodestack-bak-m2-${prefix}-`));
    this.dirs.push(dir);
    return dir;
  }

  public cleanup(): void {
    for (const dir of this.dirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle release delay
      }
    }
    this.dirs.length = 0;
  }
}

describe('Milestone 2 — Transaction-Safe _backup_journal, Gap-Safe Deltas, DDL Hooks & switchDatabase() Handoff', () => {
  const tempTracker = new TempDirTracker();
  let mockS3: MockS3Server;

  beforeAll(async () => {
    mockS3 = new MockS3Server('nodestack-m2-bucket');
    await mockS3.start();
  });

  afterAll(async () => {
    await mockS3.stop();
    tempTracker.cleanup();
  });

  afterEach(() => {
    mockS3.objects.clear();
    mockS3.activeMultiparts.clear();
    mockS3.abortedUploadIds.length = 0;
    mockS3.completedUploadIds.length = 0;
    mockS3.requestLog.length = 0;
    mockS3.failAllPuts = false;
    mockS3.failPutKeyPattern = undefined;
  });

  describe('REQ-M2-01 & REQ-M2-02: Journal Contributor, PK-Aware Per-Dialect Triggers, Telemetry Filtering & Replay Suppression', () => {
    it('captures non-id PK system tables, filters _api_keys/_cron_schedules telemetry updates, and suppresses replay writes on SQLite', async () => {
      const dir = tempTracker.create('triggers-sqlite');
      const app = await NodeStack.create({ dataDir: dir });
      try {
        const scope = await app.apps.get('default');
        const driver = scope.db.getRootDriver();

        // Clear bootstrap journal rows to inspect exact mutations cleanly
        await driver.exec('DELETE FROM _backup_journal');

        // 1. Non-id PK system tables (_params.key, _queues.name, _plugin_settings.pluginName, _log_policies.category)
        await scope.db.run("INSERT INTO _params (key, value) VALUES ('theme', 'dark')");
        await scope.db.run("UPDATE _params SET value = 'light' WHERE key = 'theme'");
        await scope.db.run("DELETE FROM _params WHERE key = 'theme'");

        await scope.queue.upsertQueue({ name: 'billing', concurrency: 2 });
        await scope.db.run(
          "INSERT INTO _plugin_settings (pluginName, settings, updatedAt) VALUES ('resend', '{}', ?)",
          new Date().toISOString()
        );
        await scope.db.run(
          "INSERT OR REPLACE INTO _log_policies (category, enabled, minLevel, hotRetentionDays, archiveEnabled, archiveRetentionDays, sampleRate, coldExportEnabled, updated) VALUES ('payments', 1, 'info', 7, 0, 30, 1, 0, ?)",
          new Date().toISOString()
        );

        const rows = await scope.db.all<any>(
          'SELECT op, table_name, pk_json, row_json FROM _backup_journal ORDER BY seq ASC'
        );
        const paramRows = rows.filter((r) => r.table_name === '_params');
        expect(paramRows.map((r) => r.op)).toEqual(['I', 'U', 'D']);
        expect(JSON.parse(paramRows[0].pk_json)).toEqual({ key: 'theme' });
        expect(JSON.parse(paramRows[1].row_json).value).toBe('light');
        expect(paramRows[2].row_json).toBeNull();

        const queueRow = rows.find((r) => r.table_name === '_queues');
        expect(JSON.parse(queueRow.pk_json)).toEqual({ name: 'billing' });
        const pluginRow = rows.find((r) => r.table_name === '_plugin_settings');
        expect(JSON.parse(pluginRow.pk_json)).toEqual({ pluginName: 'resend' });
        const logPolRow = rows.find((r) => r.table_name === '_log_policies');
        expect(JSON.parse(logPolRow.pk_json)).toEqual({ category: 'payments' });

        // 2. Telemetry-filtered AFTER UPDATE triggers on _api_keys & _cron_schedules
        const now = new Date().toISOString();
        await scope.db.run(
          "INSERT INTO _api_keys (id, name, keyPrefix, secretHash, redactedKey, role, scopes, status, totalRequests, created, updated) VALUES ('key_1', 'CI', 'nsk_ci', 'hash1', 'nsk_ci...1234', 'service', '[]', 'active', 0, ?, ?)",
          now,
          now
        );
        await scope.db.run(
          "INSERT INTO _cron_schedules (id, name, targetType, targetId, cronExpression, timezone, enabled, created, updated) VALUES ('crn_1', 'nightly', 'function', 'cleanup', '0 2 * * *', 'UTC', 1, ?, ?)",
          now,
          now
        );
        await driver.exec('DELETE FROM _backup_journal');

        // Pure telemetry updates MUST produce ZERO journal entries!
        await scope.db.run(
          "UPDATE _api_keys SET lastUsedAt = ?, lastUsedIp = '10.0.0.1', totalRequests = totalRequests + 1, updated = ? WHERE id = 'key_1'",
          now,
          now
        );
        await scope.db.run(
          "UPDATE _cron_schedules SET leaseOwner = 'node-1', leaseExpiresAt = ?, claimToken = 'tok1', lastRunAt = ?, nextRunAt = ?, updated = ? WHERE id = 'crn_1'",
          now,
          now,
          now,
          now
        );
        const afterTelemetry = await scope.db.all<any>('SELECT * FROM _backup_journal');
        expect(afterTelemetry).toHaveLength(0);

        // Actual config changes MUST be journaled!
        await scope.db.run("UPDATE _api_keys SET status = 'revoked' WHERE id = 'key_1'");
        await scope.db.run("UPDATE _cron_schedules SET cronExpression = '0 3 * * *' WHERE id = 'crn_1'");
        const afterConfigChange = await scope.db.all<any>(
          'SELECT op, table_name, pk_json FROM _backup_journal ORDER BY seq ASC'
        );
        expect(afterConfigChange).toHaveLength(2);
        expect(afterConfigChange[0].table_name).toBe('_api_keys');
        expect(afterConfigChange[1].table_name).toBe('_cron_schedules');

        // 3. Replay suppression inside transaction produces ZERO journal entries
        await driver.exec('DELETE FROM _backup_journal');
        await driver.transaction(async (tx) => {
          await BackupJournalManager.withReplaySuppressed(tx, async () => {
            await tx.prepare("INSERT INTO _params (key, value) VALUES ('suppressed_k', '1')").run();
          });
        });
        expect(await scope.db.all('SELECT * FROM _backup_journal')).toHaveLength(0);

        // Normal writes resume journaling immediately afterwards
        await scope.db.run("INSERT INTO _params (key, value) VALUES ('live_k', '2')");
        expect(await scope.db.all('SELECT * FROM _backup_journal')).toHaveLength(1);

        // 4. Control-plane system DB also has _backup_journal + triggers installed by AppRegistry.init()
        const sysDriver = app.registry.getDriver();
        const sysJournalExists = await sysDriver
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_backup_journal'")
          .get<{ name: string }>();
        expect(sysJournalExists?.name).toBe('_backup_journal');
      } finally {
        await app.close();
      }
    });

    it('generates dialect-correct PK-aware triggers for PostgreSQL (row_to_json + jsonb telemetry diff) and MSSQL (CROSS APPLY INCLUDE_NULL_VALUES)', async () => {
      // PostgreSQL SQL generation check
      const pgSql: string[] = [];
      const mockPg: IDatabaseDriver = {
        dialect: new PostgresDialect(),
        exec: async (sql: string) => {
          pgSql.push(sql);
        },
        prepare: (sql: string) => ({
          run: async () => ({ changes: 1 }),
          get: async () => (sql.includes('information_schema.tables') ? { exists: 1 } : undefined),
          all: async () =>
            sql.includes('information_schema.columns')
              ? [{ name: 'id' }, { name: 'status' }, { name: 'lastUsedAt' }, { name: 'totalRequests' }]
              : [],
        }),
        transaction: async (fn) => fn(mockPg),
        close: async () => {},
      };

      await BackupJournalManager.installTriggersForTable(mockPg, '_api_keys');
      expect(pgSql.some((s) => s.includes('CREATE OR REPLACE FUNCTION "_ns_backup_journal_trigger_fn"'))).toBe(true);
      expect(pgSql.some((s) => s.includes('row_to_json(NEW)::text'))).toBe(true);
      expect(pgSql.some((s) => s.includes("current_setting('nodestack.backup_replay', true) = '1'"))).toBe(true);
      expect(pgSql.some((s) => s.includes('(v_row_jsonb - v_ignored) = (v_old_jsonb - v_ignored)'))).toBe(true);
      expect(pgSql.some((s) => s.includes("'lastUsedAt,lastUsedIp,totalRequests,updated'"))).toBe(true);

      // MSSQL SQL generation check (multi-row set-based CROSS APPLY + INCLUDE_NULL_VALUES + SESSION_CONTEXT)
      const mssqlSql: string[] = [];
      const mockMssql: IDatabaseDriver = {
        dialect: new MssqlDialect(),
        exec: async (sql: string) => {
          mssqlSql.push(sql);
        },
        prepare: (sql: string) => ({
          run: async () => ({ changes: 1 }),
          get: async () =>
            sql.includes('INFORMATION_SCHEMA.TABLES') || sql.includes('sys.tables')
              ? { exists: 1 }
              : undefined,
          all: async () =>
            sql.includes('sys.columns') || sql.includes('INFORMATION_SCHEMA.COLUMNS')
              ? [{ name: 'key' }, { name: 'value' }]
              : [],
        }),
        transaction: async (fn) => fn(mockMssql),
        close: async () => {},
      };

      await BackupJournalManager.installTriggersForTable(mockMssql, '_params');
      expect(
        mssqlSql.some((s) =>
          s.includes("IF SESSION_CONTEXT(N'nodestack_backup_replay') = 1 RETURN;")
        )
      ).toBe(true);
      expect(
        mssqlSql.some((s) =>
          s.includes('CROSS APPLY (SELECT i.* FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)')
        )
      ).toBe(true);
      // Non-id PK projection for _params uses 'key'
      expect(mssqlSql.some((s) => s.includes('i.[key] AS [key]'))).toBe(true);
    });
  });

  describe('REQ-M2-03 & REQ-M2-05: Mid-Stream DDL (ADD COLUMN, RENAME, CREATE/DELETE), Per-PK Coalescing & Incremental Chain Restore', () => {
    it('captures L0 -> DDL + 20 coalesced mutations -> L1 -> L2 and restores with 100% parity on live & empty Cold DR DB', async () => {
      const dir = tempTracker.create('ddl-and-coalesce');
      const coldDbPath = path.join(dir, 'cold-dr-tenant.db');
      const app = await NodeStack.create({ dataDir: dir });

      try {
        const scope = await app.apps.get('default');
        await scope.schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f_email', name: 'customerEmail', type: 'email', required: true },
            { id: 'f_note', name: 'note', type: 'text', fts: true },
            { id: 'f_total', name: 'total', type: 'number', required: true },
          ],
        });
        await scope.schema.createCollection({
          name: 'obsolete_items',
          type: 'base',
          schema: [{ id: 'f_title', name: 'title', type: 'text', fts: true }],
        });
        const ord1 = await scope.records.create(
          'orders',
          { customerEmail: 'alice@example.com', note: 'first shipment', total: 100 },
          { isAdmin: true }
        );

        // L0 Base backup
        const l0 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const l0Manifest = l0.manifest as TenantOrSystemSnapshotManifest;
        expect(l0Manifest.deltaRefs).toHaveLength(0);
        expect(l0Manifest.highSeq).toBeGreaterThan(0);

        // Between L0 and L1:
        // 1. Update ord1 15 times -> should coalesce into 1 mutation frame!
        for (let i = 1; i <= 15; i++) {
          await scope.records.update('orders', ord1.id, { total: 100 + i }, { isAdmin: true });
        }
        // 2. Mid-stream ADD COLUMN ('currency') -> refreshes SQLite json_object trigger automatically!
        const ordersCol = await scope.schema.getCollectionOrThrow('orders');
        await scope.schema.updateCollection(ordersCol.id, {
          schema: [
            ...ordersCol.schema,
            { id: 'f_cur', name: 'currency', type: 'text' },
          ],
        });
        // 3. Insert new row WITH new column 'currency'
        const ord2 = await scope.records.create(
          'orders',
          { customerEmail: 'bob@example.com', note: 'titanium express', total: 550, currency: 'EUR' },
          { isAdmin: true }
        );
        // 4. Create brand-new collection 'products' & delete 'obsolete_items'
        await scope.schema.createCollection({
          name: 'products',
          type: 'base',
          schema: [{ id: 'f_sku', name: 'sku', type: 'text', required: true }],
        });
        await scope.records.create('products', { sku: 'SKU-42' }, { isAdmin: true });
        await scope.schema.deleteCollection('obsolete_items');

        // L1 Incremental Delta backup
        const l1 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const l1Manifest = l1.manifest as TenantOrSystemSnapshotManifest;
        expect(l1Manifest.deltaRefs).toHaveLength(1);
        expect(l1Manifest.baseRef).toBe(l0Manifest.baseRef);
        expect(l1Manifest.deltaRefs[0].fromSeq).toBe(l0Manifest.highSeq);
        expect(l1Manifest.highSeq).toBeGreaterThan(l0Manifest.highSeq);

        // Verify per-PK coalescing inside L1 delta file (15 updates to ord1 before DDL collapsed to 1!)
        const localStore = new LocalBackupStorage(app.config.backupsDir);
        const l1DeltaStream = await localStore.getStream(l1Manifest.deltaRefs[0].ref);
        const l1Frames: BackupWireFrame[] = [];
        for await (const f of TupleZstdCodec.readFrames(l1DeltaStream!.stream)) {
          l1Frames.push(f);
        }
        const ord1Frames = l1Frames.filter(
          (f) => (f[0] === 'I' || f[0] === 'U') && f[2] === 'orders' && f[3] === ord1.id
        );
        expect(ord1Frames).toHaveLength(1);
        expect((ord1Frames[0] as any)[4].total).toBe(115);

        // Between L1 and L2:
        // RENAME orders -> invoices, update ord2, create SQL view 'high_value_invoices', mutate non-id PK _params
        await scope.schema.updateCollection(ordersCol.id, { name: 'invoices' });
        await scope.records.update('invoices', ord2.id, { total: 777 }, { isAdmin: true });
        await scope.schema.createCollection({
          name: 'high_value_invoices',
          type: 'view',
          options: {
            viewQueries: {
              sqlite: 'SELECT id, customerEmail, total, currency FROM invoices WHERE total >= 500',
            },
          },
        });
        await scope.db.run("INSERT INTO _params (key, value) VALUES ('invoice_prefix', 'INV-')");

        // L2 Incremental Delta backup
        const l2 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const l2Manifest = l2.manifest as TenantOrSystemSnapshotManifest;
        expect(l2Manifest.deltaRefs).toHaveLength(2);
        expect(l2Manifest.deltaRefs[1].fromSeq).toBe(l1Manifest.highSeq);

        // Verify journal was cleanly trimmed after successful L2 backup
        const remainingJournal = await scope.db.all('SELECT * FROM _backup_journal');
        expect(remainingJournal).toHaveLength(0);

        // Corrupt live DB (delete records), then restore L2 (Base + 2 Deltas!)
        await scope.db.run('DELETE FROM invoices');
        await scope.db.run('DELETE FROM products');
        const restoreRes = await app.backups.restoreBackup({
          scope: 'tenant',
          tenant: 'default',
          backupId: l2.id,
          source: 'local',
        });
        expect(restoreRes.nextTimeline).toBe(2);

        const restoredInvoices = await scope.db.all<any>('SELECT * FROM invoices ORDER BY total ASC');
        expect(restoredInvoices).toHaveLength(2);
        expect(restoredInvoices[0].total).toBe(115);
        expect(restoredInvoices[1].total).toBe(777);
        expect(restoredInvoices[1].currency).toBe('EUR');

        const restoredProducts = await scope.db.all<any>('SELECT sku FROM products');
        expect(restoredProducts).toEqual([{ sku: 'SKU-42' }]);

        const viewRows = await scope.db.all<any>('SELECT * FROM high_value_invoices');
        expect(viewRows).toHaveLength(1);
        expect(viewRows[0].currency).toBe('EUR');

        const paramVal = await scope.db.get<{ value: string }>(
          "SELECT value FROM _params WHERE key = 'invoice_prefix'"
        );
        expect(paramVal?.value).toBe('INV-');

        // FTS search rebuilt on renamed 'invoices' collection and orphan 'obsolete_items' removed
        const ftsHit = await scope.records.getList('invoices', { search: 'titanium' }, { isAdmin: true });
        expect(ftsHit.totalItems).toBe(1);
        expect(await scope.fts.hasFtsIndex('obsolete_items')).toBe(false);

        // Cold DR restore of L2 chain onto a brand-new empty SQLite DB
        const coldDriver = new NodeSqliteDriver(coldDbPath);
        try {
          const deltaEngine = new DeltaEngine();
          const baseS = await localStore.getStream(l2Manifest.baseRef);
          const d0 = await localStore.getStream(l2Manifest.deltaRefs[0].ref);
          const d1 = await localStore.getStream(l2Manifest.deltaRefs[1].ref);
          const chainRes = await deltaEngine.restoreChain({
            driver: coldDriver,
            scope: 'tenant',
            tenantSlug: 'default',
            expectedTimeline: l2Manifest.timeline,
            baseStream: baseS!.stream,
            expectedBaseSha256: l2Manifest.baseSha256,
            deltas: [
              {
                stream: d0!.stream,
                expectedSha256: l2Manifest.deltaRefs[0].sha256,
                expectedFromSeq: l2Manifest.deltaRefs[0].fromSeq,
                expectedToSeq: l2Manifest.deltaRefs[0].toSeq,
              },
              {
                stream: d1!.stream,
                expectedSha256: l2Manifest.deltaRefs[1].sha256,
                expectedFromSeq: l2Manifest.deltaRefs[1].fromSeq,
                expectedToSeq: l2Manifest.deltaRefs[1].toSeq,
              },
            ],
          });
          expect(chainRes.appliedDeltas).toBe(2);
          const coldInvoices = await coldDriver
            .prepare('SELECT customerEmail, total, currency FROM invoices ORDER BY total ASC')
            .all<any>();
          expect(coldInvoices).toEqual([
            { customerEmail: 'alice@example.com', total: 115, currency: null },
            { customerEmail: 'bob@example.com', total: 777, currency: 'EUR' },
          ]);
        } finally {
          await coldDriver.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);
  });

  describe('REQ-M2-04: Gap-Safe Watermarks (Out-of-Order PG/MSSQL Commits) & Safe Journal Trimming', () => {
    it('tracks invisible sequence holes in pendingGapSeqs, blocks premature trimming, captures late-committing rows in next delta, and expires rolled-back gaps', async () => {
      const dir = tempTracker.create('gap-safe');
      const driver = new NodeSqliteDriver(path.join(dir, 'gap.db'));
      const restoreDriver = new NodeSqliteDriver(path.join(dir, 'gap-restore.db'));

      try {
        const baseEngine = new BaseEngine();
        const deltaEngine = new DeltaEngine(baseEngine);

        // Initialize minimal tenant schema + _backup_journal
        await BackupJournalManager.ensureJournalTable(driver);
        await driver.exec(
          'CREATE TABLE IF NOT EXISTS _params (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
        );
        await BackupJournalManager.installTriggersForTable(driver, '_params');

        // Seed initial state at seq = 10 (simulating prior trim watermark = 9)
        await BackupJournalManager.seedSequence(driver, 9);
        await BackupJournalManager.writeTrimmedSeq(driver, 9, true);
        await driver.prepare("INSERT INTO _params (key, value) VALUES ('k0', 'v0')").run();
        expect(await BackupJournalManager.getMaxSeq(driver)).toBe(10);

        const basePath = path.join(dir, 'base.nsb.zst');
        const l0 = await baseEngine.captureBase({
          driver,
          scope: 'tenant',
          tenantSlug: 'shop',
          outputFilePath: basePath,
          timeline: 1,
        });
        expect(l0.highSeq).toBe(10);
        await BackupJournalManager.trimJournal(driver, l0.highSeq, l0.pendingGapSeqs);

        // Simulate out-of-order commits:
        // seq = 11 is an in-flight uncommitted Tx A (hole!)
        // seq = 12 is a rolled-back Tx R (hole that will never appear!)
        // seq = 13 commits first!
        await driver
          .prepare(
            "INSERT INTO _backup_journal (seq, ts, op, table_name, pk_json, row_json) VALUES (13, ?, 'I', '_params', '{\"key\":\"k13\"}', '{\"key\":\"k13\",\"value\":\"v13\"}')"
          )
          .run(new Date().toISOString());

        const l1Path = path.join(dir, 'delta1.nsb.zst');
        const l1 = await deltaEngine.captureDelta({
          driver,
          scope: 'tenant',
          tenantSlug: 'shop',
          outputFilePath: l1Path,
          timeline: 1,
          prevHighSeq: l0.highSeq,
          prevPendingGapSeqs: l0.pendingGapSeqs,
        });
        expect(l1.fromSeq).toBe(10);
        expect(l1.toSeq).toBe(13);
        expect(l1.pendingGapSeqs).toEqual([11, 12]);

        // Trimming MUST stop at MIN(pendingGapSeqs) - 1 = 10 -> seq 13 stays untouched!
        const trimmed1 = await BackupJournalManager.trimJournal(driver, l1.toSeq, l1.pendingGapSeqs);
        expect(trimmed1).toBe(0);
        const stillInJournal = await driver.prepare('SELECT seq FROM _backup_journal').all<any>();
        expect(stillInJournal.map((r) => r.seq)).toEqual([13]);

        // Now Tx A (seq = 11) finally commits, and Tx C (seq = 14) updates k11 -> 'v11-updated'!
        await driver
          .prepare(
            "INSERT INTO _backup_journal (seq, ts, op, table_name, pk_json, row_json) VALUES (11, ?, 'I', '_params', '{\"key\":\"k11\"}', '{\"key\":\"k11\",\"value\":\"v11-initial\"}')"
          )
          .run(new Date().toISOString());
        await driver
          .prepare(
            "INSERT INTO _backup_journal (seq, ts, op, table_name, pk_json, row_json) VALUES (14, ?, 'U', '_params', '{\"key\":\"k11\"}', '{\"key\":\"k11\",\"value\":\"v11-updated\"}')"
          )
          .run(new Date().toISOString());

        // Simulate stale rollback expiration for seq = 12 (mark observed 2 hours ago, cutoff = 30 min)
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const l2Path = path.join(dir, 'delta2.nsb.zst');
        const l2 = await deltaEngine.captureDelta({
          driver,
          scope: 'tenant',
          tenantSlug: 'shop',
          outputFilePath: l2Path,
          timeline: 1,
          prevHighSeq: l1.toSeq,
          prevPendingGapSeqs: l1.pendingGapSeqs,
          prevPendingGapObservedAt: { '11': twoHoursAgo, '12': twoHoursAgo },
          gapStaleCutoffMs: 30 * 60 * 1000,
        });

        // seq = 11 was captured, seq = 12 expired as a rolled-back transaction!
        expect(l2.capturedGaps).toEqual([11]);
        expect(l2.pendingGapSeqs).toEqual([]);
        expect(l2.toSeq).toBe(14);

        // Now journal trims cleanly up to seq <= 14 (0 rows left!)
        await BackupJournalManager.trimJournal(driver, l2.toSeq, l2.pendingGapSeqs);
        expect(await driver.prepare('SELECT seq FROM _backup_journal').all()).toHaveLength(0);

        // Restore L0 + L1 + L2 onto a fresh DB -> ALL 3 rows (k0, k11='v11-updated', k13) present!
        await deltaEngine.restoreChain({
          driver: restoreDriver,
          scope: 'tenant',
          tenantSlug: 'shop',
          expectedTimeline: 1,
          baseStream: fs.createReadStream(basePath),
          expectedBaseSha256: l0.sha256,
          deltas: [
            { stream: fs.createReadStream(l1Path), expectedSha256: l1.sha256, expectedFromSeq: 10, expectedToSeq: 13 },
            { stream: fs.createReadStream(l2Path), expectedSha256: l2.sha256, expectedFromSeq: 13, expectedToSeq: 14 },
          ],
        });

        const restored = await restoreDriver
          .prepare("SELECT key, value FROM _params WHERE key IN ('k0', 'k11', 'k13') ORDER BY key ASC")
          .all<any>();
        expect(restored).toEqual([
          { key: 'k0', value: 'v0' },
          { key: 'k11', value: 'v11-updated' },
          { key: 'k13', value: 'v13' },
        ]);
      } finally {
        await driver.close();
        await restoreDriver.close();
      }
    });
  });

  describe('REQ-M2-06: Chain Integrity Fault Injection & Partial Dual-Target Journal Safety', () => {
    it('aborts restore BEFORE mutating target DB on tampered delta SHA-256, broken fromSeq linkage, or timeline mismatch', async () => {
      const dir = tempTracker.create('chain-fault');
      const basePath = path.join(dir, 'base.nsb.zst');
      const badDeltaPath = path.join(dir, 'bad_delta.nsb.zst');
      const targetDriver = new NodeSqliteDriver(path.join(dir, 'target.db'));

      try {
        await targetDriver.exec('CREATE TABLE _params (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        await targetDriver.prepare("INSERT INTO _params (key, value) VALUES ('sentinel', 'alive')").run();

        const bw = TupleZstdWriter.toFile(basePath);
        await bw.writeFrame([
          'M',
          {
            v: 1,
            serverVersion: '3.1.0',
            kind: 'base',
            timeline: 1,
            seq: 5,
            scope: 'tenant',
            tenant: 'shop',
            dialect: 'sqlite',
            encryption: { mode: 'none' },
            createdAt: new Date().toISOString(),
          },
        ]);
        const bFin = await bw.finish();

        // Broken fromSeq (expects 5, header has 7!)
        const dw = TupleZstdWriter.toFile(badDeltaPath);
        await dw.writeFrame([
          'M',
          {
            v: 1,
            serverVersion: '3.1.0',
            kind: 'delta',
            timeline: 1,
            fromSeq: 7,
            toSeq: 9,
            capturedGaps: [],
            scope: 'tenant',
            tenant: 'shop',
            dialect: 'sqlite',
            encryption: { mode: 'none' },
            createdAt: new Date().toISOString(),
          },
        ]);
        const dFin = await dw.finish();

        const deltaEngine = new DeltaEngine();

        // 1. Broken sequence linkage -> BACKUP_CHAIN_BROKEN, sentinel untouched
        await expect(
          deltaEngine.restoreChain({
            driver: targetDriver,
            scope: 'tenant',
            tenantSlug: 'shop',
            expectedTimeline: 1,
            baseStream: fs.createReadStream(basePath),
            expectedBaseSha256: bFin.sha256,
            deltas: [{ stream: fs.createReadStream(badDeltaPath), expectedSha256: dFin.sha256 }],
          })
        ).rejects.toMatchObject({ code: ErrorCode.BACKUP_CHAIN_BROKEN });

        // 2. Tampered SHA-256 -> BACKUP_CHAIN_BROKEN, sentinel untouched
        await expect(
          deltaEngine.restoreChain({
            driver: targetDriver,
            scope: 'tenant',
            tenantSlug: 'shop',
            expectedTimeline: 1,
            baseStream: fs.createReadStream(basePath),
            expectedBaseSha256: bFin.sha256,
            deltas: [{ stream: fs.createReadStream(badDeltaPath), expectedSha256: 'f'.repeat(64) }],
          })
        ).rejects.toMatchObject({ code: ErrorCode.BACKUP_CHAIN_BROKEN });

        // 3. Timeline mismatch -> BACKUP_CHAIN_BROKEN, sentinel untouched
        await expect(
          deltaEngine.restoreChain({
            driver: targetDriver,
            scope: 'tenant',
            tenantSlug: 'shop',
            expectedTimeline: 2,
            baseStream: fs.createReadStream(basePath),
            expectedBaseSha256: bFin.sha256,
            deltas: [{ stream: fs.createReadStream(badDeltaPath), expectedSha256: dFin.sha256 }],
          })
        ).rejects.toMatchObject({ code: ErrorCode.BACKUP_CHAIN_BROKEN });

        const sentinel = await targetDriver
          .prepare("SELECT value FROM _params WHERE key = 'sentinel'")
          .get<{ value: string }>();
        expect(sentinel?.value).toBe('alive');
      } finally {
        await targetDriver.close();
      }
    });

    it('preserves _backup_journal when a dual-target delta fails partially and recovers cleanly on next run', async () => {
      const dir = tempTracker.create('partial-delta');
      const s3 = new S3BackupStorage({
        bucket: 'nodestack-m2-bucket',
        region: 'us-east-1',
        endpoint: mockS3.endpoint,
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
        forcePathStyle: true,
        prefix: 'backups',
        allowedInternalHosts: ['127.0.0.1'],
      });

      const app = await NodeStack.create({ dataDir: dir, s3AllowedInternalHosts: ['127.0.0.1'] });
      try {
        app.backups.setStorage('s3', s3);
        const scope = await app.apps.get('default');

        // L0 Base succeeds on BOTH local & s3
        const l0 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local', 's3'],
        });
        expect(l0.status).toBe('completed');

        // Mutate, then inject S3 failure during L1 -> status 'partial', journal MUST NOT be trimmed!
        await scope.db.run("INSERT INTO _params (key, value) VALUES ('k_partial', 'v_partial')");
        mockS3.failAllPuts = true;
        const l1Partial = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local', 's3'],
        });
        expect(l1Partial.status).toBe('partial');
        expect((await scope.db.all('SELECT * FROM _backup_journal')).length).toBeGreaterThan(0);

        // S3 recovers -> L2 selects common parent L0 (present on BOTH targets!) and captures k_partial to S3 cleanly!
        mockS3.failAllPuts = false;
        const l2 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local', 's3'],
        });
        expect(l2.status).toBe('completed');
        const l2Manifest = l2.manifest as TenantOrSystemSnapshotManifest;
        expect(l2Manifest.deltaRefs).toHaveLength(1);
        expect(l2Manifest.deltaRefs[0].fromSeq).toBe((l0.manifest as TenantOrSystemSnapshotManifest).highSeq);

        // Restoring L2 from S3 recovers k_partial with zero data loss!
        await scope.db.run("DELETE FROM _params WHERE key = 'k_partial'");
        await app.backups.restoreBackup({
          scope: 'tenant',
          tenant: 'default',
          backupId: l2.id,
          source: 's3',
        });
        const recovered = await scope.db.get<{ value: string }>(
          "SELECT value FROM _params WHERE key = 'k_partial'"
        );
        expect(recovered?.value).toBe('v_partial');
      } finally {
        await app.close();
      }
    }, 30_000);
  });

  describe('REQ-M2-07 & REQ-M2-08: Full Host Incremental Chain Cold DR, --full Force Base & switchDatabase() Sequence Handoff', () => {
    it('executes Host L0 -> L1 -> L2 incremental chain to S3, --full override, and Cold Host DR onto an empty host', async () => {
      const srcDir = tempTracker.create('host-inc-src');
      const drDir = tempTracker.create('host-inc-dr');
      const jwtSecret = 'm2-host-incremental-jwt-secret-12345678901234567890';
      const s3 = new S3BackupStorage({
        bucket: 'nodestack-m2-bucket',
        region: 'us-east-1',
        endpoint: mockS3.endpoint,
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
        forcePathStyle: true,
        prefix: 'backups',
        allowedInternalHosts: ['127.0.0.1'],
      });

      const app = await NodeStack.create({
        dataDir: srcDir,
        jwtSecret,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });
      let l2Id = '';
      try {
        app.backups.setStorage('s3', s3);
        const def = await app.apps.get('default');
        await def.schema.createCollection({
          name: 'tasks',
          type: 'base',
          schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
        });
        await def.records.create('tasks', { title: 'Seed Task' }, { isAdmin: true });

        // Host L0 (Base)
        const h0 = await app.backups.createBackup({ scope: 'host', targets: ['s3'] });
        expect(h0.status).toBe('completed');

        // Mutate system (_apps description) + tenant (new task)
        await app.registry.updateApp('default', { description: 'Updated via L1 delta' });
        await def.records.create('tasks', { title: 'Delta 1 Task' }, { isAdmin: true });

        // Host L1 (Incremental Delta on both system & default!)
        const h1 = await app.backups.createBackup({ scope: 'host', targets: ['s3'] });
        expect(h1.status).toBe('completed');
        const h1Manifest = h1.manifest as HostBackupManifest;
        const h1DefManifest = JSON.parse(
          (await s3.getBuffer(h1Manifest.tenantSnapshots['default'].manifestRef))!.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        expect(h1DefManifest.deltaRefs).toHaveLength(1);

        // Mutate again -> Host L2 (2nd Delta!)
        await def.records.create('tasks', { title: 'Delta 2 Task' }, { isAdmin: true });
        const h2 = await app.backups.createBackup({ scope: 'host', targets: ['s3'] });
        expect(h2.status).toBe('completed');
        l2Id = h2.id;

        // Verify forceFull: true creates a brand-new standalone Base (deltaRefs: [])
        const hFull = await app.backups.createBackup({
          scope: 'host',
          targets: ['s3'],
          forceFull: true,
        });
        const hFullManifest = hFull.manifest as HostBackupManifest;
        const hFullDef = JSON.parse(
          (await s3.getBuffer(hFullManifest.tenantSnapshots['default'].manifestRef))!.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        expect(hFullDef.deltaRefs).toHaveLength(0);
      } finally {
        await app.close();
      }

      // Cold Host DR of L2 (Base + 2 Deltas) onto brand-new empty directory!
      const drConfig = new ConfigService({
        dataDir: drDir,
        jwtSecret,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });
      const drSysDriver = new NodeSqliteDriver(drConfig.systemDbPath);
      const opened: IDatabaseDriver[] = [];
      try {
        const drSvc = new BackupService({
          config: drConfig,
          systemDriver: drSysDriver,
          s3Storage: s3,
          resolveTenantAdapter: async (slug) => {
            const d = new NodeSqliteDriver(drConfig.getAppDbPath(slug));
            opened.push(d);
            return {
              slug,
              driver: d,
              objectStorage: new LocalFsStorageDriver(drConfig.getAppStorageDir(slug)),
            };
          },
        });
        const drRes = await drSvc.restoreBackup({
          scope: 'host',
          backupId: l2Id,
          source: 's3',
        });
        expect(drRes.restoredTenants).toContain('default');
      } finally {
        for (const d of opened) await d.close();
        await drSysDriver.close();
      }

      // Boot DR host and verify BOTH system delta & tenant deltas restored!
      const restoredApp = await NodeStack.create({ dataDir: drDir, jwtSecret });
      try {
        const restoredDefMeta = await restoredApp.registry.getApp('default');
        expect(restoredDefMeta?.description).toBe('Updated via L1 delta');

        const restoredDef = await restoredApp.apps.get('default');
        const tasks = await restoredDef.db.all<any>('SELECT title FROM tasks ORDER BY title ASC');
        expect(tasks.map((t) => t.title)).toEqual(['Delta 1 Task', 'Delta 2 Task', 'Seed Task']);
      } finally {
        await restoredApp.close();
      }
    }, 30_000);

    it('hands off untrimmed _backup_journal rows & sequence across migrateAppScope() and forks timeline on migrateData: false cutover (Round 1 Blocker #1)', async () => {
      const dir = tempTracker.create('switch-db-handoff');
      const targetDbPath = path.join(dir, 'switched-target.db');
      const unmigratedDbPath = path.join(dir, 'unmigrated-target.db');
      const restoreDbPath = path.join(dir, 'restored-after-switch.db');

      const app = await NodeStack.create({ dataDir: dir });
      const targetDriver = new NodeSqliteDriver(targetDbPath);
      const restoreDriver = new NodeSqliteDriver(restoreDbPath);

      try {
        const scope = await app.apps.get('default');
        await scope.schema.createCollection({
          name: 'widgets',
          type: 'base',
          schema: [{ id: 'f_name', name: 'name', type: 'text', required: true }],
        });
        await scope.records.create('widgets', { name: 'A-Base Widget' }, { isAdmin: true });

        // 1. Take L0 Base on source DB (trims _backup_journal up to l0.highSeq)
        const l0 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const l0Manifest = l0.manifest as TenantOrSystemSnapshotManifest;
        const sourceDriver = scope.db.getRootDriver();
        expect(l0Manifest.highSeq).toBeGreaterThan(0);

        // 2. Write UN-BACKED-UP pre-switch mutations (DML + DDL) between L0 and switchDatabase()
        await scope.records.create('widgets', { name: 'B-Pre-Switch Unbacked Widget' }, { isAdmin: true });
        await scope.schema.createCollection({
          name: 'pre_switch_notes',
          type: 'base',
          schema: [{ id: 'f_body', name: 'body', type: 'text', required: true }],
        });
        await scope.records.create('pre_switch_notes', { body: 'Created before DB switch' }, { isAdmin: true });

        const preSwitchRows = await sourceDriver
          .prepare('SELECT seq FROM _backup_journal ORDER BY seq ASC')
          .all<{ seq: number }>();
        expect(preSwitchRows.length).toBeGreaterThanOrEqual(3);

        // 3. Hot-migrate app scope via DatabaseMigrationService.migrateAppScope()
        await DatabaseMigrationService.migrateAppScope(sourceDriver, targetDriver);

        // Target journal MUST preserve exact untrimmed pre-switch rows (zero lost mutations!)
        const handedOffRows = await targetDriver
          .prepare('SELECT seq FROM _backup_journal ORDER BY seq ASC')
          .all<{ seq: number }>();
        expect(handedOffRows.map((r) => Number(r.seq))).toEqual(
          preSwitchRows.map((r) => Number(r.seq))
        );

        // 4. Hot-swap active driver and write post-switch record
        await scope.db.switchDriver(targetDriver);
        await scope.records.create('widgets', { name: 'C-Post-Switch Widget' }, { isAdmin: true });

        const postSeq = await BackupJournalManager.getMaxSeq(targetDriver);
        expect(postSeq).toBeGreaterThan(Number(preSwitchRows[preSwitchRows.length - 1].seq));

        // 5. Take L1 Incremental Delta on NEW engine -> seamlessly extends L0 from OLD engine!
        const l1 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const l1Manifest = l1.manifest as TenantOrSystemSnapshotManifest;
        expect(l1Manifest.deltaRefs).toHaveLength(1);
        expect(l1Manifest.baseRef).toBe(l0Manifest.baseRef);
        expect(l1Manifest.deltaRefs[0].fromSeq).toBe(l0Manifest.highSeq);

        // 6. Restore L0 + L1 onto clean DB -> Base + pre-switch unbacked DML/DDL + post-switch DML ALL survive!
        const localStore = new LocalBackupStorage(app.config.backupsDir);
        const deltaEngine = new DeltaEngine();
        await deltaEngine.restoreChain({
          driver: restoreDriver,
          scope: 'tenant',
          tenantSlug: 'default',
          expectedTimeline: l1Manifest.timeline,
          baseStream: (await localStore.getStream(l1Manifest.baseRef))!.stream,
          expectedBaseSha256: l1Manifest.baseSha256,
          deltas: [
            {
              stream: (await localStore.getStream(l1Manifest.deltaRefs[0].ref))!.stream,
              expectedSha256: l1Manifest.deltaRefs[0].sha256,
              expectedFromSeq: l1Manifest.deltaRefs[0].fromSeq,
              expectedToSeq: l1Manifest.deltaRefs[0].toSeq,
            },
          ],
        });

        const widgets = await restoreDriver
          .prepare('SELECT name FROM widgets ORDER BY name ASC')
          .all<any>();
        expect(widgets.map((w) => w.name)).toEqual([
          'A-Base Widget',
          'B-Pre-Switch Unbacked Widget',
          'C-Post-Switch Widget',
        ]);
        const notes = await restoreDriver.prepare('SELECT body FROM pre_switch_notes').all<any>();
        expect(notes.map((n) => n.body)).toEqual(['Created before DB switch']);

        // 7. Blocker #1b: DatabaseController.switchDatabase(migrateData: false) forks timeline (tl1 -> tl2)
        let replyCode = 200;
        let replyPayload: any = null;
        const mockReply: any = {
          code(c: number) {
            replyCode = c;
            return mockReply;
          },
          status(c: number) {
            replyCode = c;
            return mockReply;
          },
          send(p: any) {
            replyPayload = p;
            return mockReply;
          },
        };
        await app.databaseController.switchDatabase(
          {
            body: {
              appName: 'default',
              config: {
                provider: 'sqlite',
                dbPath: unmigratedDbPath,
              },
              migrateData: false,
            },
            headers: {},
            query: {},
          } as any,
          mockReply
        );
        expect(replyCode).toBe(200);
        expect(replyPayload).toBeTruthy();

        const switchedScope = await app.apps.get('default');
        const forkedTimeline = await BackupJournalManager.readTimelineParam(
          switchedScope.db.getRootDriver()
        );
        expect(forkedTimeline).toBe(2);

        // Next backup on unmigrated DB starts fresh Base on timeline 2 (no collision with old tl1 chain)
        const postForkBak = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const postForkManifest = postForkBak.manifest as TenantOrSystemSnapshotManifest;
        expect(postForkManifest.timeline).toBe(2);
        expect(postForkManifest.deltaRefs).toHaveLength(0);
      } finally {
        await app.close();
        await targetDriver.close().catch(() => {});
        await restoreDriver.close().catch(() => {});
      }
    }, 30_000);

    it('qualifies MSSQL journal triggers, drops, IDENT_CURRENT, DBCC CHECKIDENT, and IDENTITY_INSERT on non-dbo tenant schemas and PG TG_TABLE_SCHEMA (Round 1 Blocker #2 & Note #2)', async () => {
      const executedMssql: string[] = [];
      const mssqlDialect = new MssqlDialect();
      const schemaName = 'app_shop';

      const qualify = (sql: string) => MssqlQueryQualifier.qualify(sql, schemaName);

      const mockMssqlAppShopDriver: IDatabaseDriver = {
        dialect: mssqlDialect,
        isConnected: true,
        exec: async (sql: string) => {
          executedMssql.push(qualify(sql));
        },
        prepare: (sql: string) => {
          const qualified = qualify(sql);
          return {
            run: async () => {
              executedMssql.push(qualified);
              return { changes: 1 };
            },
            get: async (...args: any[]) => {
              executedMssql.push(qualified);
              if (qualified.includes('INFORMATION_SCHEMA.TABLES')) {
                return { TABLE_NAME: args[0] || '_backup_journal' };
              }
              if (qualified.includes('IDENT_CURRENT')) {
                return { last_val: 10 };
              }
              if (qualified.includes('COALESCE(MAX(seq), 0)')) {
                return { max_seq: 10 };
              }
              return undefined;
            },
            all: async () => {
              executedMssql.push(qualified);
              if (qualified.includes('INFORMATION_SCHEMA.COLUMNS')) {
                return [
                  { name: 'id', type: 'nvarchar', IS_NULLABLE: 'NO', default_value: null },
                  { name: 'title', type: 'nvarchar', IS_NULLABLE: 'YES', default_value: null },
                ];
              }
              if (qualified.includes('sys.triggers')) {
                return [{ name: '_nsbak_trg_i_orders' }];
              }
              return [];
            },
          };
        },
        transaction: async <T>(fn: (tx: IDatabaseDriver) => Promise<T>) => fn(mockMssqlAppShopDriver),
        close: async () => {},
        withSchema: async () => mockMssqlAppShopDriver,
      };

      // 1. Install triggers on [app_shop].[orders]
      await BackupJournalManager.installTriggersForTable(mockMssqlAppShopDriver, 'orders', true);

      const createTriggerSqls = executedMssql.filter((s) => s.includes('CREATE TRIGGER'));
      expect(createTriggerSqls).toHaveLength(3);
      for (const s of createTriggerSqls) {
        expect(s).toMatch(/CREATE TRIGGER \[app_shop\]\.\[_nsbak_trg_[iud]_orders\] ON \[app_shop\]\.\[orders\]/);
        expect(s).toContain('INSERT INTO [app_shop].[_backup_journal]');
        expect(s).not.toContain('[app_shop].[inserted]');
        expect(s).not.toContain('[app_shop].[deleted]');
        expect(s).not.toContain('[app_shop].[AS]');
      }
      expect(createTriggerSqls.some((s) => s.includes('FROM inserted i'))).toBe(true);
      expect(createTriggerSqls.some((s) => s.includes('FROM deleted d'))).toBe(true);
      expect(createTriggerSqls.some((s) => s.includes('AFTER UPDATE AS'))).toBe(true);

      // Drop triggers via OBJECT_ID + DROP TRIGGER qualified to [app_shop]
      const dropWithObjId = executedMssql.filter((s) => s.includes('OBJECT_ID'));
      expect(
        dropWithObjId.some(
          (s) =>
            s.includes("OBJECT_ID(N'[app_shop].[_nsbak_trg_i_orders]', 'TR')") &&
            s.includes('DROP TRIGGER [app_shop].[_nsbak_trg_i_orders]')
        )
      ).toBe(true);

      // 2. dropAllJournalTriggers uses SCHEMA_ID('app_shop') & qualifies DROP TRIGGER
      executedMssql.length = 0;
      await BackupJournalManager.dropAllJournalTriggers(mockMssqlAppShopDriver);
      expect(executedMssql.some((s) => s.includes("SCHEMA_ID('app_shop')"))).toBe(true);
      expect(executedMssql.some((s) => s.includes('DROP TRIGGER [app_shop].[_nsbak_trg_i_orders]'))).toBe(true);

      // 3. getMaxSeq & seedSequence qualify IDENT_CURRENT and DBCC CHECKIDENT
      executedMssql.length = 0;
      await BackupJournalManager.getMaxSeq(mockMssqlAppShopDriver);
      expect(executedMssql.some((s) => s.includes("IDENT_CURRENT('[app_shop].[_backup_journal]')"))).toBe(true);

      executedMssql.length = 0;
      await BackupJournalManager.seedSequence(mockMssqlAppShopDriver, 42);
      expect(
        executedMssql.some((s) => s.includes("DBCC CHECKIDENT ('[app_shop].[_backup_journal]', RESEED, 42)"))
      ).toBe(true);

      // 4. handoffSequence qualifies SET IDENTITY_INSERT [app_shop].[_backup_journal] ON/OFF
      const srcSqlite = new NodeSqliteDriver(':memory:');
      try {
        await BackupJournalManager.ensureJournalTable(srcSqlite);
        await srcSqlite
          .prepare(
            "INSERT INTO _backup_journal (seq, ts, op, table_name, pk_json, row_json) VALUES (7, '2026-01-01T00:00:00Z', 'I', 'orders', '\"ord_1\"', '{\"id\":\"ord_1\"}')"
          )
          .run();
        executedMssql.length = 0;
        await BackupJournalManager.handoffSequence(srcSqlite, mockMssqlAppShopDriver);
        expect(
          executedMssql.some((s) => s.includes('SET IDENTITY_INSERT [app_shop].[_backup_journal] ON'))
        ).toBe(true);
        expect(
          executedMssql.some((s) => s.includes('SET IDENTITY_INSERT [app_shop].[_backup_journal] OFF'))
        ).toBe(true);
      } finally {
        await srcSqlite.close();
      }

      // 5. Note #2: PostgreSQL trigger function explicitly schema-qualifies _backup_journal via TG_TABLE_SCHEMA
      const pgSqls: string[] = [];
      const mockPgDriver: IDatabaseDriver = {
        dialect: new PostgresDialect(),
        isConnected: true,
        exec: async (sql: string) => {
          pgSqls.push(sql);
        },
        prepare: () => ({
          run: async () => ({ changes: 0 }),
          get: async () => undefined,
          all: async () => [],
        }),
        transaction: async <T>(fn: (tx: IDatabaseDriver) => Promise<T>) => fn(mockPgDriver),
        close: async () => {},
        withSchema: async () => mockPgDriver,
      };
      await BackupJournalManager.ensureJournalTable(mockPgDriver);
      const pgFnSql = pgSqls.find((s) => s.includes('_ns_backup_journal_trigger_fn')) || '';
      expect(pgFnSql).toContain('EXECUTE format(');
      expect(pgFnSql).toContain('INSERT INTO %I."_backup_journal"');
      expect(pgFnSql).toContain('TG_TABLE_SCHEMA');
    });

    it('supports live SQLite BLOB (Buffer/Uint8Array) INSERT and UPDATE with triggers active and restores bytes faithfully across deltas (Round 1 Blocker #3)', async () => {
      const dir = tempTracker.create('sqlite-blob-delta');
      const liveDbPath = path.join(dir, 'live.db');
      const restoredDbPath = path.join(dir, 'restored.db');
      const basePath = path.join(dir, 'base.nsb.zst');
      const deltaPath = path.join(dir, 'delta.nsb.zst');

      const liveDrv = new NodeSqliteDriver(liveDbPath);
      const restoredDrv = new NodeSqliteDriver(restoredDbPath);

      try {
        await BackupJournalManager.ensureJournalTable(liveDrv);
        await liveDrv.exec(
          'CREATE TABLE blobs_tbl (id TEXT PRIMARY KEY, label TEXT, raw_blob BLOB, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)'
        );
        await liveDrv.exec(
          `CREATE TABLE _collections (
            id TEXT PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            type TEXT DEFAULT 'base',
            system INTEGER DEFAULT 0,
            schema TEXT NOT NULL,
            indexes TEXT DEFAULT '[]',
            listRule TEXT,
            viewRule TEXT,
            createRule TEXT,
            updateRule TEXT,
            deleteRule TEXT,
            options TEXT DEFAULT '{}',
            created TEXT DEFAULT CURRENT_TIMESTAMP,
            updated TEXT DEFAULT CURRENT_TIMESTAMP
          )`
        );
        await liveDrv
          .prepare(
            `INSERT INTO _collections (id, name, type, system, schema) VALUES ('col_blobs', 'blobs_tbl', 'base', 0, ?)`
          )
          .run(
            JSON.stringify([
              { id: 'f_lbl', name: 'label', type: 'text' },
              { id: 'f_bin', name: 'raw_blob', type: 'text' },
            ])
          );
        await BackupJournalManager.installTriggersForTable(liveDrv, 'blobs_tbl', true);

        const initialBytes = Buffer.from([0x00, 0x01, 0xde, 0xad, 0xbe, 0xef, 0xff]);
        await liveDrv
          .prepare('INSERT INTO blobs_tbl (id, label, raw_blob) VALUES (?, ?, ?)')
          .run('b1', 'initial', initialBytes);

        // Capture Base L0
        const baseEngine = new BaseEngine();
        const l0 = await baseEngine.captureBase({
          driver: liveDrv,
          scope: 'tenant',
          tenantSlug: 'default',
          outputFilePath: basePath,
          timeline: 1,
        });

        // Live UPDATE with Uint8Array + INSERT with Buffer while SQLite triggers are active (must NOT throw JSON BLOB error)
        const updatedBytes = new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x42]);
        const addedBytes = Buffer.from([0x10, 0x20, 0x30, 0x40, 0xfe, 0xed]);
        await liveDrv
          .prepare('UPDATE blobs_tbl SET label = ?, raw_blob = ? WHERE id = ?')
          .run('updated', updatedBytes, 'b1');
        await liveDrv
          .prepare('INSERT INTO blobs_tbl (id, label, raw_blob) VALUES (?, ?, ?)')
          .run('b2', 'added', addedBytes);

        // Capture Delta L1
        const deltaEngine = new DeltaEngine(baseEngine);
        const l1 = await deltaEngine.captureDelta({
          driver: liveDrv,
          scope: 'tenant',
          tenantSlug: 'default',
          outputFilePath: deltaPath,
          timeline: 1,
          prevHighSeq: l0.highSeq,
        });
        expect(l1.coalescedMutations).toBe(2);

        // Restore Base L0 + Delta L1 onto fresh DB
        await deltaEngine.restoreChain({
          driver: restoredDrv,
          scope: 'tenant',
          tenantSlug: 'default',
          expectedTimeline: 1,
          baseStream: fs.createReadStream(basePath),
          expectedBaseSha256: l0.sha256,
          deltas: [
            {
              stream: fs.createReadStream(deltaPath),
              expectedSha256: l1.sha256,
              expectedFromSeq: l1.fromSeq,
              expectedToSeq: l1.toSeq,
            },
          ],
        });

        const r1 = await restoredDrv
          .prepare('SELECT label, raw_blob FROM blobs_tbl WHERE id = ?')
          .get<{ label: string; raw_blob: Uint8Array }>('b1');
        const r2 = await restoredDrv
          .prepare('SELECT label, raw_blob FROM blobs_tbl WHERE id = ?')
          .get<{ label: string; raw_blob: Uint8Array }>('b2');
        expect(r1?.label).toBe('updated');
        expect(Buffer.from(r1!.raw_blob).equals(Buffer.from(updatedBytes))).toBe(true);
        expect(r2?.label).toBe('added');
        expect(Buffer.from(r2!.raw_blob).equals(addedBytes)).toBe(true);
      } finally {
        await liveDrv.close();
        await restoredDrv.close();
      }
    });

    it('rejects stale pre-trim ancestors on multi-target delta selection, handles wiped DB currentMaxSeq=0, and scans BaseEngine gaps from trimmedSeq + 1 (Round 1 Blocker #4)', async () => {
      const dir = tempTracker.create('trim-watermark-and-base-gaps');
      const s3 = new S3BackupStorage({
        endpoint: mockS3.endpoint,
        bucket: 'm2-trim-bucket',
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        allowedInternalHosts: ['127.0.0.1'],
      });
      const app = await NodeStack.create({
        dataDir: dir,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });
      const restoreDrv = new NodeSqliteDriver(path.join(dir, 'restored-l2.db'));

      try {
        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          s3Storage: s3,
        });
        const scope = await app.apps.get('default');
        await scope.schema.createCollection({
          name: 'items',
          type: 'base',
          schema: [{ id: 'f_n', name: 'name', type: 'text', required: true }],
        });
        await scope.records.create('items', { name: 'Item-0' }, { isAdmin: true });

        // 1. L0 to ['local', 's3']
        const l0 = await svc.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local', 's3'],
        });
        const l0Manifest = l0.manifest as TenantOrSystemSnapshotManifest;
        expect(l0Manifest.deltaRefs).toHaveLength(0);

        // 2. Write Item-1 and take L1 to ['local'] ONLY -> succeeds and trims journal up to L1.highSeq!
        await scope.records.create('items', { name: 'Item-1-LocalOnly' }, { isAdmin: true });
        const l1 = await svc.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const l1Manifest = l1.manifest as TenantOrSystemSnapshotManifest;
        expect(l1Manifest.deltaRefs).toHaveLength(1);
        const trimmedSeq = await BackupJournalManager.readTrimmedSeq(scope.db.getRootDriver());
        expect(trimmedSeq).toBe(l1Manifest.highSeq);
        expect(trimmedSeq).toBeGreaterThan(l0Manifest.highSeq);

        // 3. Write Item-2 and take L2 to ['local', 's3'] -> L1 is absent on s3 and L0 < trimmedSeq,
        //    so L2 MUST fall back to a fresh Base (deltaRefs: []) instead of losing Item-1!
        await scope.records.create('items', { name: 'Item-2-Both' }, { isAdmin: true });
        const l2 = await svc.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local', 's3'],
        });
        const l2Manifest = l2.manifest as TenantOrSystemSnapshotManifest;
        expect(l2Manifest.deltaRefs).toHaveLength(0);

        // Verify restoring L2 from s3 recovers ALL 3 items (including Item-1!)
        const baseEngine = new BaseEngine();
        await baseEngine.restoreBase({
          driver: restoreDrv,
          scope: 'tenant',
          tenantSlug: 'default',
          archiveStream: (await s3.getStream(l2Manifest.baseRef))!.stream,
          expectedSha256: l2Manifest.baseSha256,
        });
        const restoredItems = await restoreDrv
          .prepare('SELECT name FROM items ORDER BY name ASC')
          .all<{ name: string }>();
        expect(restoredItems.map((r) => r.name)).toEqual([
          'Item-0',
          'Item-1-LocalOnly',
          'Item-2-Both',
        ]);

        // 4. Wiped DB with currentMaxSeq === 0 MUST NOT chain onto an older local highSeq > 0 parent
        const wipedDrv = new NodeSqliteDriver(path.join(dir, 'wiped.db'));
        try {
          await BackupJournalManager.ensureTenantJournal(wipedDrv);
          const wipedSvc = new BackupService({
            config: app.config,
            resolveTenantAdapter: async (slug) => ({
              slug,
              driver: wipedDrv,
              objectStorage: new LocalFsStorageDriver(path.join(dir, 'wiped-files')),
            }),
          });
          const wipedBak = await wipedSvc.createBackup({
            scope: 'tenant',
            tenant: 'default',
            targets: ['local'],
          });
          expect((wipedBak.manifest as TenantOrSystemSnapshotManifest).deltaRefs).toHaveLength(0);
        } finally {
          await wipedDrv.close();
        }

        // 5. BaseEngine.captureBase() detects uncommitted gaps < minSeq using trimmedSeq + 1
        const gapDrv = new NodeSqliteDriver(':memory:');
        try {
          await BackupJournalManager.ensureJournalTable(gapDrv);
          await BackupJournalManager.writeTrimmedSeq(gapDrv, 100, true);
          // seq=101 is in-flight (uncommitted); seq=102 is committed & visible
          await gapDrv
            .prepare(
              "INSERT INTO _backup_journal (seq, ts, op, table_name, pk_json, row_json) VALUES (102, '2026-01-01T00:00:00Z', 'I', '_params', '\"k\"', '{\"key\":\"k\",\"value\":\"v\"}')"
            )
            .run();
          const gapBase = await baseEngine.captureBase({
            driver: gapDrv,
            scope: 'tenant',
            tenantSlug: 'gap-test',
            outputFilePath: path.join(dir, 'gap-base.nsb.zst'),
            timeline: 1,
          });
          expect(gapBase.highSeq).toBe(102);
          expect(gapBase.pendingGapSeqs).toEqual([101]);
        } finally {
          await gapDrv.close();
        }
      } finally {
        await app.close();
        await restoreDrv.close().catch(() => {});
      }
    }, 30_000);

    it('forces full Base on includeEphemeralTables toggle, captures system._params deltas, and inspects delta frames on incremental snapshots (Round 1 Blocker #5 & Note #1)', async () => {
      const dir = tempTracker.create('ephemeral-sysparams-inspect');
      const drDir = tempTracker.create('ephemeral-sysparams-dr');
      const jwtSecret = 'm2-r1-b5-secret-32-chars-minimum!';

      const app = await NodeStack.create({ dataDir: dir, jwtSecret });
      try {
        const scope = await app.apps.get('default');
        await scope.schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [{ id: 'f_ref', name: 'ref', type: 'text', required: true }],
        });
        await scope.records.create('orders', { ref: 'ORD-1' }, { isAdmin: true });

        // 1. L0 normal tenant backup (includeEphemeralTables: false)
        const l0 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const l0Manifest = l0.manifest as TenantOrSystemSnapshotManifest;
        expect(l0Manifest.deltaRefs).toHaveLength(0);
        expect(l0Manifest.includeEphemeralTables).toBe(false);

        // 2. Normal L1 delta + Note #1: inspectBackup(l1.id) inspects the delta archive itself!
        await scope.records.create('orders', { ref: 'ORD-2' }, { isAdmin: true });
        const l1 = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        const l1Manifest = l1.manifest as TenantOrSystemSnapshotManifest;
        expect(l1Manifest.deltaRefs).toHaveLength(1);

        const inspectedDelta = await app.backups.inspectBackup(l1.id, {
          source: 'local',
          scope: 'tenant',
          tenant: 'default',
          limit: 50,
        });
        expect(inspectedDelta.frames?.[0][0]).toBe('M');
        expect((inspectedDelta.frames?.[0][1] as any).kind).toBe('delta');
        expect(inspectedDelta.frames?.some((f) => f[0] === 'I' && f[2] === 'orders')).toBe(true);

        // 3. Blocker #5a: Insert ephemeral _queue_messages row and take includeEphemeralTables: true backup
        const now = new Date().toISOString();
        await scope.db.run(
          "INSERT INTO _queue_messages (id, queue, payload, status, attempts, maxAttempts, availableAt, created, updated) VALUES ('msg_ephem_1', 'emails', '{}', 'queued', 0, 3, ?, ?, ?)",
          now,
          now,
          now
        );
        const ephemBak = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
          includeEphemeralTables: true,
        });
        const ephemManifest = ephemBak.manifest as TenantOrSystemSnapshotManifest;
        expect(ephemManifest.deltaRefs).toHaveLength(0);
        expect(ephemManifest.includeEphemeralTables).toBe(true);
        expect(ephemManifest.stats.tableCounts['_queue_messages']).toBe(1);

        // Subsequent includeEphemeralTables: false MUST also force fresh Base (never chain onto ephem Base!)
        const postEphemNormal = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
          includeEphemeralTables: false,
        });
        const postEphemManifest = postEphemNormal.manifest as TenantOrSystemSnapshotManifest;
        expect(postEphemManifest.deltaRefs).toHaveLength(0);
        expect(postEphemManifest.includeEphemeralTables).toBe(false);
        expect(postEphemManifest.stats.tableCounts['_queue_messages']).toBeUndefined();

        // 4. Blocker #5b: system._params exists at boot with triggers & changes are captured in Host incremental delta
        const hostL0 = await app.backups.createBackup({
          scope: 'host',
          targets: ['local'],
        });
        expect((hostL0.manifest as HostBackupManifest).scope).toBe('host');

        await app.registry
          .getDriver()
          .prepare("INSERT INTO _params (key, value) VALUES ('cluster_region', 'ap-south-1')")
          .run();

        const hostL1 = await app.backups.createBackup({
          scope: 'host',
          targets: ['local'],
        });
        const hostL1Manifest = hostL1.manifest as HostBackupManifest;
        const localStore = new LocalBackupStorage(app.config.backupsDir);
        const sysL1Manifest = JSON.parse(
          (await localStore.getBuffer(hostL1Manifest.systemSnapshot.manifestRef))!.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        expect(sysL1Manifest.deltaRefs).toHaveLength(1);

        // Restore Host L1 into clean DR dir and confirm system._params row was restored via system delta
        const drConfig = new ConfigService({ dataDir: drDir, jwtSecret });
        const drSysDrv = new NodeSqliteDriver(drConfig.systemDbPath);
        const drOpened: IDatabaseDriver[] = [];
        try {
          const drSvc = new BackupService({
            config: drConfig,
            systemDriver: drSysDrv,
            localStorage: localStore,
            resolveTenantAdapter: async (slug) => {
              const d = new NodeSqliteDriver(drConfig.getAppDbPath(slug));
              drOpened.push(d);
              return {
                slug,
                driver: d,
                objectStorage: new LocalFsStorageDriver(drConfig.getAppStorageDir(slug)),
              };
            },
          });
          await drSvc.restoreBackup({
            scope: 'host',
            backupId: hostL1.id,
            source: 'local',
          });
          const restoredParam = await drSysDrv
            .prepare("SELECT value FROM _params WHERE key = 'cluster_region'")
            .get<{ value: string }>();
          expect(restoredParam?.value).toBe('ap-south-1');
        } finally {
          for (const d of drOpened) await d.close();
          await drSysDrv.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);
  });
});
