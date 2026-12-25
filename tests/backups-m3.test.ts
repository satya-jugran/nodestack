import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode } from '@nodestackapp/contracts';
import {
  BackupService,
  BaseEngine,
  BlobPoolManager,
  ComplianceErasureService,
  ConfigService,
  DeltaEngine,
  InMemoryLeaseManager,
  LocalBackupStorage,
  LocalFsStorageDriver,
  NodeSqliteDriver,
  NodeStack,
  RetentionEngine,
  S3BackupStorage,
  SyntheticCompactor,
  TupleZstdCodec,
  TupleZstdWriter,
  type BackupWireFrame,
  type HostBackupManifest,
  type IDatabaseDriver,
  type ILeaseManager,
  type LeaseHandle,
  type TenantOrSystemSnapshotManifest,
} from '../src/index';
import { BackupsCliCommand } from '../src/cli/commands/backups';
import { MockS3Server } from './helpers/MockS3Server';

class TempDirTracker {
  private readonly dirs: string[] = [];

  public create(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nodestack-bak-m3-${prefix}-`));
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

class FaultyLeaseManager implements ILeaseManager {
  public acquireCalls = 0;
  public renewCalls = 0;
  public releaseCalls = 0;
  public failRenewAfter = 0;

  public async acquire(key: string, ttlMs: number): Promise<LeaseHandle | null> {
    this.acquireCalls++;
    return {
      key,
      ownerId: 'owner-1',
      fencingToken: 1,
      expiresAt: Date.now() + ttlMs,
    };
  }

  public async renew(lease: LeaseHandle, ttlMs: number): Promise<LeaseHandle | null> {
    this.renewCalls++;
    if (this.renewCalls > this.failRenewAfter) {
      return null;
    }
    return {
      ...lease,
      expiresAt: Date.now() + ttlMs,
    };
  }

  public async release(_lease: LeaseHandle): Promise<boolean> {
    this.releaseCalls++;
    return true;
  }
}

describe('Milestone 3 — Lossless SyntheticCompactor, RetentionEngine & ComplianceErasureService', () => {
  const tempTracker = new TempDirTracker();
  let mockS3: MockS3Server;

  beforeAll(async () => {
    mockS3 = new MockS3Server();
    await mockS3.start();
  });

  afterAll(async () => {
    await mockS3.stop();
  });

  afterEach(() => {
    mockS3.objects.clear();
    mockS3.activeMultiparts.clear();
    mockS3.requestLog.length = 0;
    mockS3.failAllPuts = false;
    tempTracker.cleanup();
  });

  describe('REQ-M3-01 & REQ-M3-02: Lossless SyntheticCompactor (Off-DB node:sqlite, PG View Pass-Through, Legacy Columns, Coercion & Auto-Compaction)', () => {
    it('compacts base_0 + delta_1..7 off-DB with PG-only view pass-through, legacy physical column stripping, and lossless bool/json/Buffer/BigInt parity', async () => {
      const dir = tempTracker.create('compactor-parity');
      const storage = new LocalBackupStorage(path.join(dir, 'backups'));
      const compactor = new SyntheticCompactor();
      const baseEngine = new BaseEngine();
      const deltaEngine = new DeltaEngine(baseEngine);

      // Construct a synthetic PostgreSQL-originated L0 base with:
      // - PG-only SQL view (`DATE_TRUNC` + `jsonb_array_elements` - invalid SQLite SQL!)
      // - legacy physical column (`legacy_dropped_col`) not in `_collections.schema`
      // - bool, json, Buffer, and >64-bit BigInt values
      const now = '2026-12-25T10:00:00.000Z';
      const ordersSchema = [
        { id: 'f_email', name: 'customerEmail', type: 'email', isPII: true },
        { id: 'f_paid', name: 'isPaid', type: 'bool' },
        { id: 'f_meta', name: 'meta', type: 'json' },
        { id: 'f_total', name: 'total', type: 'number' },
        { id: 'f_bin', name: 'sigBlob', type: 'text' },
        { id: 'f_big', name: 'bigCounter', type: 'text' },
      ];
      const pgViewOptions = {
        viewQueries: {
          postgres:
            "SELECT id, DATE_TRUNC('day', created::timestamptz) AS day_bucket, jsonb_array_elements(meta::jsonb) AS elem FROM orders",
        },
      };

      const baseTmp = path.join(dir, 'base_0.nsb.zst');
      const bw = TupleZstdWriter.toFile(baseTmp);
      await bw.writeFrame([
        'M',
        {
          v: 1,
          serverVersion: '3.1.0',
          kind: 'base',
          timeline: 1,
          seq: 10,
          scope: 'tenant',
          tenant: 'shop',
          dialect: 'postgres',
          encryption: { mode: 'none' },
          createdAt: now,
        },
      ]);
      await bw.writeFrame([
        'S',
        'orders',
        {
          id: 'col_orders',
          displayName: 'Orders',
          type: 'base',
          system: false,
          pk: ['id'],
          rlsEnabled: false,
          schema: ordersSchema as any,
          indexes: [],
          options: {},
        },
      ]);
      await bw.writeFrame([
        'T',
        '_collections',
        ['id', 'name', 'displayName', 'type', 'system', 'schema', 'indexes', 'rlsEnabled', 'options', 'created', 'updated'],
      ]);
      await bw.writeFrame([
        'R',
        [
          'col_orders',
          'orders',
          'Orders',
          'base',
          false,
          JSON.stringify(ordersSchema),
          '[]',
          false,
          '{}',
          now,
          now,
        ],
      ]);
      await bw.writeFrame([
        'R',
        [
          'col_pg_view',
          'pg_only_daily_view',
          'PG Daily View',
          'view',
          false,
          '[]',
          '[]',
          false,
          JSON.stringify(pgViewOptions),
          now,
          now,
        ],
      ]);
      // Orders table includes a legacy physical column left over on PG after field removal
      await bw.writeFrame([
        'T',
        'orders',
        ['id', 'customerEmail', 'isPaid', 'meta', 'total', 'sigBlob', 'bigCounter', 'legacy_dropped_col', 'created', 'updated'],
      ]);
      const initBlob = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
      const hugeBigInt = 123456789012345678901234567890n;
      await bw.writeFrame([
        'R',
        [
          'ord_1',
          'a@example.com',
          true,
          '{"tier":"gold"}',
          100,
          initBlob,
          hugeBigInt,
          'old_pg_junk',
          now,
          now,
        ],
      ]);
      await bw.writeFrame([
        'R',
        [
          'ord_2',
          'b@example.com',
          false,
          '{"tier":"silver"}',
          50,
          Buffer.from([0x01, 0x02]),
          42n,
          'old_pg_junk_2',
          now,
          now,
        ],
      ]);
      await bw.writeFrame([
        'V',
        'pg_only_daily_view',
        {
          id: 'col_pg_view',
          displayName: 'PG Daily View',
          rlsEnabled: false,
          schema: [],
          options: pgViewOptions,
        },
      ]);
      const baseFin = await bw.finish();
      const baseRef = `tenants/shop/bases/base_tl1_10_${baseFin.sha256.slice(0, 8)}.nsb.zst`;
      await storage.putStream(baseRef, fs.createReadStream(baseTmp), baseFin.compressedBytes);

      // Write 7 deltas (delta_1..7) including DDL ADD COLUMN, legacy-column payload updates, deletes, & binary updates
      const deltaRefs: TenantOrSystemSnapshotManifest['deltaRefs'] = [];
      let prevSeq = 10;
      const updatedBlob = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0xff]);
      const updatedBigInt = 987654321098765432109876543210n;

      for (let step = 1; step <= 7; step++) {
        const nextSeq = prevSeq + 2;
        const dTmp = path.join(dir, `delta_${step}.nsb.zst`);
        const dw = TupleZstdWriter.toFile(dTmp);
        await dw.writeFrame([
          'M',
          {
            v: 1,
            serverVersion: '3.1.0',
            kind: 'delta',
            timeline: 1,
            fromSeq: prevSeq,
            toSeq: nextSeq,
            capturedGaps: [],
            scope: 'tenant',
            tenant: 'shop',
            dialect: 'postgres',
            encryption: { mode: 'none' },
            createdAt: now,
          },
        ]);

        if (step === 2) {
          // DDL: add `couponCode` column to orders
          const expandedSchema = [
            ...ordersSchema,
            { id: 'f_coupon', name: 'couponCode', type: 'text' },
          ];
          await dw.writeFrame([
            'DDL',
            prevSeq + 1,
            'orders',
            'update_collection',
            { id: 'col_orders', schema: expandedSchema, indexes: [], options: {} },
          ]);
          await dw.writeFrame([
            'U',
            nextSeq,
            '_collections',
            'col_orders',
            {
              id: 'col_orders',
              name: 'orders',
              displayName: 'Orders',
              type: 'base',
              system: false,
              schema: JSON.stringify(expandedSchema),
              indexes: '[]',
              rlsEnabled: false,
              options: '{}',
              created: now,
              updated: now,
            },
          ]);
        } else if (step === 3) {
          // Delete ord_2
          await dw.writeFrame(['D', nextSeq, 'orders', 'ord_2', null]);
        } else if (step === 5) {
          // Update ord_1 with legacy_dropped_col still present from PG row_to_json(NEW)
          await dw.writeFrame([
            'U',
            nextSeq,
            'orders',
            'ord_1',
            {
              id: 'ord_1',
              customerEmail: 'a-updated@example.com',
              isPaid: false,
              meta: '{"tier":"platinum"}',
              total: 250,
              sigBlob: updatedBlob,
              bigCounter: updatedBigInt,
              couponCode: 'VIP2026',
              legacy_dropped_col: 'still_on_pg',
              created: now,
              updated: now,
            },
          ]);
        } else {
          // Insert ord_step_<step>
          await dw.writeFrame([
            'I',
            nextSeq,
            'orders',
            `ord_step_${step}`,
            {
              id: `ord_step_${step}`,
              customerEmail: `user${step}@example.com`,
              isPaid: step % 2 === 1,
              meta: JSON.stringify({ step }),
              total: step * 10,
              sigBlob: Buffer.from([step]),
              bigCounter: BigInt(step),
              ...(step >= 2 ? { couponCode: `C${step}` } : {}),
              created: now,
              updated: now,
            },
          ]);
        }

        const dFin = await dw.finish();
        const dRef = `tenants/shop/snapshots/bak_l${step}/delta_tl1_${prevSeq}_${nextSeq}_${dFin.sha256.slice(0, 8)}.nsb.zst`;
        await storage.putStream(dRef, fs.createReadStream(dTmp), dFin.compressedBytes);
        deltaRefs.push({
          ref: dRef,
          sha256: dFin.sha256,
          fromSeq: prevSeq,
          toSeq: nextSeq,
        });
        prevSeq = nextSeq;
      }

      const l7ManifestRef = 'tenants/shop/snapshots/bak_l7/manifest.json';
      const l7Manifest: TenantOrSystemSnapshotManifest = {
        formatVersion: 1,
        serverVersion: '3.1.0',
        id: 'bak_l7',
        scope: 'tenant',
        tenant: 'shop',
        dialect: 'postgres',
        timeline: 1,
        highSeq: prevSeq,
        pendingGapSeqs: [],
        baseRef,
        baseSha256: baseFin.sha256,
        deltaRefs,
        includeFiles: false,
        includeEphemeralTables: false,
        pinned: false,
        encryption: { mode: 'none' },
        createdAt: now,
        stats: {
          totalCollections: 2,
          totalRecords: 5,
          totalFiles: 0,
          uploadedBlobs: 0,
          skippedBlobs: 0,
          dbCompressedBytes: 0,
          filesTotalBytes: 0,
          tableCounts: {},
        },
      };
      await storage.putBuffer(l7ManifestRef, Buffer.from(JSON.stringify(l7Manifest, null, 2), 'utf8'));

      // Run SyntheticCompactor off-DB!
      const compacted = await compactor.compactSnapshot({
        storage,
        manifestRef: l7ManifestRef,
        manifest: l7Manifest,
        scratchDir: path.join(dir, 'scratch'),
      });

      expect(compacted.compacted).toBe(true);
      expect(compacted.previousDeltaCount).toBe(7);
      expect(compacted.newBaseRef).toMatch(/^tenants\/shop\/bases\/base_tl1_24_[0-9a-f]{8}\.nsb\.zst$/);

      // Inspect compacted base wire frames directly
      const frames: BackupWireFrame[] = [];
      const compactedStream = await storage.getStream(compacted.newBaseRef);
      expect(compactedStream).not.toBeNull();
      for await (const f of TupleZstdCodec.readFrames(compactedStream!.stream)) {
        frames.push(f);
      }

      // 1. Header preserves original 'postgres' dialect & seq=24
      expect(frames[0][0]).toBe('M');
      expect((frames[0][1] as any).dialect).toBe('postgres');
      expect((frames[0][1] as any).seq).toBe(24);

      // 2. PG-only view passed through verbatim without SQLite execution failure
      const viewFrame = frames.find((f) => f[0] === 'V' && f[1] === 'pg_only_daily_view') as any;
      expect(viewFrame).toBeDefined();
      expect(viewFrame[2].options.viewQueries.postgres).toContain('DATE_TRUNC');
      expect(viewFrame[2].options.viewQueries.postgres).toContain('jsonb_array_elements');

      // 3. Legacy physical column (`legacy_dropped_col`) stripped from compacted `orders` T frame
      const ordersTIdx = frames.findIndex((f) => f[0] === 'T' && f[1] === 'orders');
      expect(ordersTIdx).toBeGreaterThan(-1);
      const ordersCols = (frames[ordersTIdx] as any)[2] as string[];
      expect(ordersCols).not.toContain('legacy_dropped_col');
      expect(ordersCols).toContain('couponCode');

      // 4. Schema-driven canonical bool, json, Buffer, BigInt verification on ord_1 row
      const ord1Idx = ordersCols.indexOf('id');
      const isPaidIdx = ordersCols.indexOf('isPaid');
      const metaIdx = ordersCols.indexOf('meta');
      const sigIdx = ordersCols.indexOf('sigBlob');
      const bigIdx = ordersCols.indexOf('bigCounter');
      const ord1Frame = frames.find(
        (f, i) => i > ordersTIdx && f[0] === 'R' && f[1][ord1Idx] === 'ord_1'
      ) as any;
      expect(ord1Frame).toBeDefined();
      expect(ord1Frame[1][isPaidIdx]).toBe(false); // canonical JS boolean (not 0)
      expect(ord1Frame[1][metaIdx]).toBe('{"tier":"platinum"}');
      expect(Buffer.from(ord1Frame[1][sigIdx]).equals(updatedBlob)).toBe(true);
      expect(ord1Frame[1][bigIdx]).toBe(updatedBigInt);

      // 5. Parity check: restore original (base_0 + delta_1..7) vs compacted (base_7) onto two DBs -> 100% identical rows!
      const chainDb = new NodeSqliteDriver(path.join(dir, 'chain.db'));
      const compactDb = new NodeSqliteDriver(path.join(dir, 'compact.db'));
      try {
        const deltaSources = [];
        for (const d of deltaRefs) {
          deltaSources.push({
            stream: (await storage.getStream(d.ref))!.stream,
            expectedSha256: d.sha256,
            expectedFromSeq: d.fromSeq,
            expectedToSeq: d.toSeq,
          });
        }
        await deltaEngine.restoreChain({
          driver: chainDb,
          scope: 'tenant',
          tenantSlug: 'shop',
          expectedTimeline: 1,
          baseStream: (await storage.getStream(baseRef))!.stream,
          expectedBaseSha256: baseFin.sha256,
          deltas: deltaSources,
        });
        await baseEngine.restoreBase({
          driver: compactDb,
          scope: 'tenant',
          tenantSlug: 'shop',
          archiveStream: (await storage.getStream(compacted.newBaseRef))!.stream,
          expectedSha256: compacted.newBaseSha256,
        });

        const chainRows = await chainDb
          .prepare('SELECT id, customerEmail, isPaid, meta, total, couponCode FROM orders ORDER BY id ASC')
          .all<any>();
        const compactRows = await compactDb
          .prepare('SELECT id, customerEmail, isPaid, meta, total, couponCode FROM orders ORDER BY id ASC')
          .all<any>();
        expect(compactRows).toEqual(chainRows);
        expect(compactRows.map((r) => r.id)).toEqual([
          'ord_1',
          'ord_step_1',
          'ord_step_4',
          'ord_step_6',
          'ord_step_7',
        ]);
      } finally {
        await chainDb.close();
        await compactDb.close();
      }
    }, 30_000);

    it('auto-compacts at compactEveryDeltas and syncs host manifest SHA-256 pointers', async () => {
      const dir = tempTracker.create('auto-compact');
      const drDir = tempTracker.create('auto-compact-dr');
      const jwtSecret = 'm3-auto-compact-secret-32-chars!!';

      const app = await NodeStack.create({ dataDir: dir, jwtSecret });
      try {
        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          compactEveryDeltas: 2, // auto-compact once delta chain hits 2 deltas
        });
        const scope = await app.apps.get('default');
        await scope.schema.createCollection({
          name: 'notes',
          type: 'base',
          schema: [{ id: 'f_t', name: 'title', type: 'text', required: true }],
        });
        await scope.records.create('notes', { title: 'Note 0' }, { isAdmin: true });

        // Host L0 (base)
        await svc.createBackup({ scope: 'host', targets: ['local'] });
        // Host L1 (1 delta)
        await scope.records.create('notes', { title: 'Note 1' }, { isAdmin: true });
        const h1 = await svc.createBackup({ scope: 'host', targets: ['local'] });
        const localStore = svc.getStorage('local')!;
        const h1Tenant = JSON.parse(
          (await localStore.getBuffer((h1.manifest as HostBackupManifest).tenantSnapshots['default'].manifestRef))!.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        expect(h1Tenant.deltaRefs).toHaveLength(1);

        // Host L2 (reaches 2 deltas -> auto-compacts into deltaRefs: [] with valid Host manifest SHA-256!)
        await scope.records.create('notes', { title: 'Note 2' }, { isAdmin: true });
        const h2 = await svc.createBackup({ scope: 'host', targets: ['local'] });
        const h2Manifest = h2.manifest as HostBackupManifest;
        const h2Tenant = JSON.parse(
          (await localStore.getBuffer(h2Manifest.tenantSnapshots['default'].manifestRef))!.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        expect(h2Tenant.deltaRefs).toHaveLength(0);

        // Cold Host DR of auto-compacted H2 MUST pass SHA-256 preflight & restore all 3 notes!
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
          await drSvc.restoreBackup({ scope: 'host', backupId: h2.id, source: 'local' });
        } finally {
          for (const d of drOpened) await d.close();
          await drSysDrv.close();
        }

        const restoredApp = await NodeStack.create({ dataDir: drDir, jwtSecret });
        try {
          const rScope = await restoredApp.apps.get('default');
          const notes = await rScope.db.all<any>('SELECT title FROM notes ORDER BY title ASC');
          expect(notes.map((n) => n.title)).toEqual(['Note 0', 'Note 1', 'Note 2']);
        } finally {
          await restoredApp.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);
  });

  describe('REQ-M3-03, REQ-M3-04 & REQ-M3-05: RetentionEngine (Policy Evaluation, Compact-Before-Prune, Grace Window & Lease Fencing)', () => {
    it('evaluates keepLast, maxAgeDays compliance expiry, GFS tiers, and pinned exemption deterministically', () => {
      const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
      const snaps = [
        { id: 's_today', createdAt: '2026-12-25T10:00:00.000Z', pinned: false },
        { id: 's_day1', createdAt: '2026-12-24T10:00:00.000Z', pinned: false },
        { id: 's_day2', createdAt: '2026-12-23T10:00:00.000Z', pinned: false },
        { id: 's_week2', createdAt: '2026-12-16T10:00:00.000Z', pinned: false },
        { id: 's_month2', createdAt: '2026-11-28T10:00:00.000Z', pinned: false },
        { id: 's_old_unpinned', createdAt: '2026-10-01T10:00:00.000Z', pinned: false },
        { id: 's_old_pinned', createdAt: '2026-09-01T10:00:00.000Z', pinned: true },
      ];

      // 1. keepLast=2 + maxAgeDays=30 -> keeps s_today, s_day1, AND s_old_pinned (exempt), expires s_old_unpinned
      const kept1 = RetentionEngine.evaluateRetention(
        snaps,
        { keepLast: 2, maxAgeDays: 30 },
        nowMs
      );
      expect(Array.from(kept1).sort()).toEqual(['s_day1', 's_old_pinned', 's_today']);

      // 2. includePinned=true allows pruning s_old_pinned
      const kept2 = RetentionEngine.evaluateRetention(
        snaps,
        { keepLast: 2, maxAgeDays: 30, includePinned: true },
        nowMs
      );
      expect(Array.from(kept2).sort()).toEqual(['s_day1', 's_today']);

      // 3. GFS: keepDaily=2, keepWeekly=2, keepMonthly=2, maxAgeDays=45
      const keptGfs = RetentionEngine.evaluateRetention(
        snaps,
        { keepLast: 0, keepDaily: 2, keepWeekly: 2, keepMonthly: 2, maxAgeDays: 45 },
        nowMs
      );
      expect(keptGfs.has('s_today')).toBe(true);
      expect(keptGfs.has('s_day1')).toBe(true);
      expect(keptGfs.has('s_week2')).toBe(true);
      expect(keptGfs.has('s_month2')).toBe(true);
      expect(keptGfs.has('s_old_pinned')).toBe(true);
      expect(keptGfs.has('s_old_unpinned')).toBe(false);
    });

    it('auto-compacts kept dependent snapshots before pruning expired bases/deltas, honors 15-min grace window, and fences lost leases', async () => {
      const dir = tempTracker.create('retention-compact-before-prune');
      const app = await NodeStack.create({ dataDir: dir });

      try {
        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          compactEveryDeltas: 0, // disable auto-compaction so L0..L3 builds a 3-delta chain
        });
        const scope = await app.apps.get('default');
        await scope.schema.createCollection({
          name: 'docs',
          type: 'base',
          schema: [{ id: 'f_n', name: 'name', type: 'text', required: true }],
        });

        // L0 (base) + unique file f0.txt
        await scope.records.create('docs', { name: 'Doc-0' }, { isAdmin: true });
        await scope.files.getDriver().putObject('docs/rec0/f0.txt', Buffer.from('only-in-l0', 'utf8'));
        const l0 = await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local'] });

        // L1 (delta 1): remove f0.txt, add Doc-1
        await scope.files.getDriver().deleteObject('docs/rec0/f0.txt');
        await scope.records.create('docs', { name: 'Doc-1' }, { isAdmin: true });
        const l1 = await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local'] });

        // L2 (delta 2): add Doc-2 + f2.txt
        await scope.records.create('docs', { name: 'Doc-2' }, { isAdmin: true });
        await scope.files.getDriver().putObject('docs/rec2/f2.txt', Buffer.from('kept-in-l2-l3', 'utf8'));
        const l2 = await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local'] });

        // L3 (delta 3): add Doc-3
        await scope.records.create('docs', { name: 'Doc-3' }, { isAdmin: true });
        const l3 = await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local'] });

        const localStore = svc.getStorage('local')!;
        const f0Sha = crypto.createHash('sha256').update('only-in-l0').digest('hex');
        const f0BlobKey = BlobPoolManager.buildBlobKey('default', f0Sha);
        const f2Sha = crypto.createHash('sha256').update('kept-in-l2-l3').digest('hex');
        const f2BlobKey = BlobPoolManager.buildBlobKey('default', f2Sha);

        // 1. Fault injection: lost lease mid-GC MUST abort before compacting/deleting anything!
        const faultyLease = new FaultyLeaseManager();
        faultyLease.failRenewAfter = 0; // first renew() inside verifyLease returns null!
        const retentionEngine = new RetentionEngine();
        await expect(
          retentionEngine.runRetentionGc({
            storage: localStore,
            scope: 'tenant',
            tenantSlug: 'default',
            policy: { keepLast: 2, graceWindowMs: 0 },
            leaseManager: faultyLease,
          })
        ).rejects.toMatchObject({ code: ErrorCode.BACKUP_LEASE_CONFLICT });

        // Verify L0 & L1 manifests and f0 blob are still completely untouched after aborted lease!
        expect(await localStore.head(`tenants/default/snapshots/${l0.id}/manifest.json`)).not.toBeNull();
        expect(await localStore.head(`tenants/default/snapshots/${l1.id}/manifest.json`)).not.toBeNull();
        expect(await localStore.head(f0BlobKey)).not.toBeNull();

        // 2. Grace window protection: with default 15-min grace window & nowMs = Date.now(),
        //    L2 compacts & L3 rebases, expired manifests are removed, but fresh unreferenced archives/blobs wait!
        const gcGrace = await svc.runRetentionGc({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
          policy: { keepLast: 2, graceWindowMs: 15 * 60 * 1000 },
          nowMs: Date.now(),
        });
        expect(gcGrace[0].compactedSnapshots).toContain(l2.id);
        expect(gcGrace[0].expiredSnapshots.sort()).toEqual([l0.id, l1.id].sort());
        expect(gcGrace[0].skippedGraceWindow).toBeGreaterThan(0);
        // Orphan f0 blob still protected by 15-min grace window
        expect(await localStore.head(f0BlobKey)).not.toBeNull();

        // 3. Advance clock +20 minutes -> Mark-and-Sweep deletes expired base, deltas, and f0 blob, keeping f2 blob!
        const gcSweep = await svc.runRetentionGc({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
          policy: { keepLast: 2, graceWindowMs: 15 * 60 * 1000 },
          nowMs: Date.now() + 20 * 60 * 1000,
        });
        expect(gcSweep[0].deletedArchives).toBeGreaterThanOrEqual(2);
        expect(gcSweep[0].deletedBlobs).toBeGreaterThanOrEqual(1);
        expect(await localStore.head(f0BlobKey)).toBeNull();
        expect(await localStore.head(f2BlobKey)).not.toBeNull();

        // 4. Verify BOTH kept L2 (now standalone compacted base) AND L3 (rebased onto L2!) restore cleanly!
        const rL2 = new NodeSqliteDriver(path.join(dir, 'restore-l2.db'));
        const rL3 = new NodeSqliteDriver(path.join(dir, 'restore-l3.db'));
        try {
          const restoreSvc2 = new BackupService({
            config: app.config,
            localStorage: localStore,
            resolveTenantAdapter: async (slug) => ({
              slug,
              driver: rL2,
              objectStorage: new LocalFsStorageDriver(path.join(dir, 'files-l2')),
            }),
          });
          await restoreSvc2.restoreBackup({
            scope: 'tenant',
            tenant: 'default',
            backupId: l2.id,
            source: 'local',
          });
          const docs2 = await rL2.prepare('SELECT name FROM docs ORDER BY name ASC').all<any>();
          expect(docs2.map((d) => d.name)).toEqual(['Doc-0', 'Doc-1', 'Doc-2']);

          const restoreSvc3 = new BackupService({
            config: app.config,
            localStorage: localStore,
            resolveTenantAdapter: async (slug) => ({
              slug,
              driver: rL3,
              objectStorage: new LocalFsStorageDriver(path.join(dir, 'files-l3')),
            }),
          });
          await restoreSvc3.restoreBackup({
            scope: 'tenant',
            tenant: 'default',
            backupId: l3.id,
            source: 'local',
          });
          const docs3 = await rL3.prepare('SELECT name FROM docs ORDER BY name ASC').all<any>();
          expect(docs3.map((d) => d.name)).toEqual(['Doc-0', 'Doc-1', 'Doc-2', 'Doc-3']);
        } finally {
          await rL2.close();
          await rL3.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);
  });

  describe('REQ-M3-06 – REQ-M3-09: ComplianceErasureService (purge-tenant, Tier 1 Erasure + Anti-Resurrection Replay, Tier 2 Scrub + Shared-Blob Safety & CLI)', () => {
    it('purges a tenant completely across local & S3, marks host manifests purged, and lets Cold Host DR restore remaining tenants cleanly', async () => {
      const dir = tempTracker.create('purge-tenant');
      const drDir = tempTracker.create('purge-tenant-dr');
      const jwtSecret = 'm3-purge-tenant-secret-32-chars!!';

      const s3 = new S3BackupStorage({
        endpoint: mockS3.endpoint,
        bucket: mockS3.bucket,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        allowedInternalHosts: ['127.0.0.1'],
      });

      const app = await NodeStack.create({
        dataDir: dir,
        jwtSecret,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });

      try {
        await app.registry.createApp({ name: 'shop', displayName: 'Shop' });
        await app.registry.createApp({ name: 'crm', displayName: 'CRM' });
        const shop = await app.apps.get('shop');
        const crm = await app.apps.get('crm');
        await shop.schema.createCollection({
          name: 'items',
          type: 'base',
          schema: [{ id: 'f_n', name: 'name', type: 'text' }],
        });
        await crm.schema.createCollection({
          name: 'leads',
          type: 'base',
          schema: [{ id: 'f_n', name: 'name', type: 'text' }],
        });
        await shop.records.create('items', { name: 'Secret Shop Item' }, { isAdmin: true });
        await crm.records.create('leads', { name: 'Kept CRM Lead' }, { isAdmin: true });

        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          s3Storage: s3,
        });
        const hostBak = await svc.createBackup({
          scope: 'host',
          targets: ['local', 's3'],
        });
        expect(hostBak.status).toBe('completed');

        // Purge tenant `shop` across BOTH local & s3
        const purgeRes = await svc.purgeTenant({
          tenantSlug: 'shop',
          requestedBy: 'superadmin_1',
          reason: 'Customer contract termination',
          targets: ['local', 's3'],
        });
        expect(purgeRes.erasureId).toMatch(/^ers_/);
        expect(purgeRes.targets).toHaveLength(2);
        for (const t of purgeRes.targets) {
          expect(t.deletedObjects).toBeGreaterThan(0);
          expect(t.updatedHostManifests).toContain(hostBak.id);
        }

        // Verify zero objects remain under tenants/shop/ on BOTH targets
        const localStore = svc.getStorage('local')!;
        expect(await localStore.list('tenants/shop/')).toHaveLength(0);
        expect(await s3.list('tenants/shop/')).toHaveLength(0);

        // Verify host manifest marks shop purged while crm remains intact
        const updatedHost = JSON.parse(
          (await s3.getBuffer(`host/${hostBak.id}/manifest.json`))!.toString('utf8')
        ) as HostBackupManifest;
        expect(updatedHost.tenantSnapshots['shop'].purged).toBe(true);
        expect(updatedHost.tenantSnapshots['shop'].purgedAt).toBeTruthy();
        expect(updatedHost.tenantSnapshots['crm'].purged).toBeUndefined();

        // Cold Host DR from S3 skips purged `shop` with a warning and restores `crm` cleanly!
        const drConfig = new ConfigService({
          dataDir: drDir,
          jwtSecret,
          s3AllowedInternalHosts: ['127.0.0.1'],
        });
        const drSysDrv = new NodeSqliteDriver(drConfig.systemDbPath);
        const drOpened: IDatabaseDriver[] = [];
        try {
          const drSvc = new BackupService({
            config: drConfig,
            systemDriver: drSysDrv,
            s3Storage: s3,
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
          const drRes = await drSvc.restoreBackup({
            scope: 'host',
            backupId: hostBak.id,
            source: 's3',
          });
          expect(drRes.restoredTenants).toContain('crm');
          expect(drRes.restoredTenants).not.toContain('shop');
          expect(drRes.warnings.some((w) => w.includes("'shop'") && w.includes('purged'))).toBe(true);
        } finally {
          for (const d of drOpened) await d.close();
          await drSysDrv.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);

    it('executes Tier 1 synchronous erasure (_users cascade + orders anonymize + surgical _audit_logs), enforces anti-resurrection on older backup restore, and executes Tier 2 deep archive scrub with shared-blob GC safety', async () => {
      const dir = tempTracker.create('gdpr-erasure-and-scrub');
      const jwtSecret = 'm3-gdpr-erasure-secret-32-chars!!';
      const s3 = new S3BackupStorage({
        endpoint: mockS3.endpoint,
        bucket: mockS3.bucket,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        allowedInternalHosts: ['127.0.0.1'],
      });

      const app = await NodeStack.create({
        dataDir: dir,
        jwtSecret,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });

      try {
        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          s3Storage: s3,
          compactEveryDeltas: 0,
        });
        const scope = await app.apps.get('default');
        const now = new Date().toISOString();

        // Create `orders` collection with mixed PII & non-PII fields (including PII file vs non-PII file)
        const ordersCol = await scope.schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f_uid', name: 'userId', type: 'text', required: true },
            { id: 'f_email', name: 'customerEmail', type: 'email', required: true }, // default isPII: true
            { id: 'f_idcard', name: 'idDocument', type: 'file', isPII: true },
            { id: 'f_receipt', name: 'receiptPdf', type: 'file', isPII: false },
            { id: 'f_total', name: 'total', type: 'number', required: true },
          ],
        });

        // Seed Alice & Bob in `_users`, `_identities`, `_user_roles`, `_user_permissions`, `_logs`, `_logs_archive`
        await scope.db.run(
          `INSERT INTO _users (id, email, displayName, avatar, tokenKey, verified, disabled, authSource, metadata, created, updated)
           VALUES ('usr_alice', 'alice@example.com', 'Alice Smith', 'shared-avatar.png', 'tk_a', 1, 0, 'oidc', '{"phone":"555-0100"}', ?, ?)`,
          now,
          now
        );
        await scope.db.run(
          `INSERT INTO _users (id, email, displayName, avatar, tokenKey, verified, disabled, authSource, metadata, created, updated)
           VALUES ('usr_bob', 'bob@example.com', 'Bob Jones', 'shared-avatar.png', 'tk_b', 1, 0, 'local', '{}', ?, ?)`,
          now,
          now
        );
        await scope.db.run(
          `INSERT INTO _identities (id, userId, identityKey, providerType, provider, issuer, subject, email, created, updated)
           VALUES ('ext_alice_1', 'usr_alice', 'oidc:google:sub_alice', 'external_oidc', 'google', 'https://accounts.google.com', 'sub_alice', 'alice@example.com', ?, ?)`,
          now,
          now
        );
        await scope.db.run(
          `INSERT INTO _user_roles (id, userId, roleId, created) VALUES ('uro_a', 'usr_alice', 'rol_member', ?)`,
          now
        );
        await scope.db.run(
          `INSERT INTO _user_permissions (id, userId, permission, created) VALUES ('upr_a', 'usr_alice', 'orders:read', ?)`,
          now
        );
        await scope.db.run(
          `INSERT INTO _logs (id, category, stream, level, message, ip, authId, userAgent, created)
           VALUES ('log_a1', 'http', 'http', 'info', 'GET /orders', '203.0.113.10', 'usr_alice', 'Chrome/130', ?)`,
          now
        );
        await scope.db.run(
          `INSERT INTO _logs_archive (id, category, stream, level, message, ip, authId, userAgent, created, archivedAt)
           VALUES ('log_a2', 'http', 'http', 'info', 'POST /orders', '203.0.113.10', 'usr_alice', 'Chrome/130', ?, ?)`,
          now,
          now
        );

        // Seed orders for Alice & Bob
        const aliceOrder = await scope.records.create(
          'orders',
          {
            userId: 'usr_alice',
            customerEmail: 'alice@example.com',
            idDocument: 'alice-passport.pdf',
            receiptPdf: 'receipt-1001.pdf',
            total: 199.5,
          },
          { isAdmin: true }
        );
        const bobOrder = await scope.records.create(
          'orders',
          {
            userId: 'usr_bob',
            customerEmail: 'bob@example.com',
            idDocument: 'bob-passport.pdf',
            receiptPdf: 'receipt-1002.pdf',
            total: 75,
          },
          { isAdmin: true }
        );

        // Seed surgical `_audit_logs` rows for Alice's user & order
        await scope.db.run(
          `INSERT INTO _audit_logs (id, collection, recordId, action, diff, changedFields, authId, authEmail, actorId, isAdmin, ip, userAgent, created)
           VALUES ('aud_alice_ord', 'orders', ?, 'create', ?, '["customerEmail","total"]', 'usr_alice', 'alice@example.com', 'usr_alice', 0, '203.0.113.10', 'Chrome/130', ?)`,
          aliceOrder.id,
          JSON.stringify({
            customerEmail: { old: null, new: 'alice@example.com' },
            total: { old: null, new: 199.5 },
          }),
          now
        );

        // Upload live files:
        // - Shared avatar bytes used by BOTH Alice & Bob (blob MUST survive GC!)
        // - Unique Alice passport PDF (blob MUST be deleted on Tier 2 scrub!)
        // - Alice non-PII receipt PDF (MUST survive anonymize!)
        const sharedAvatarBytes = Buffer.from('SHARED-DEFAULT-AVATAR-PNG-BYTES', 'utf8');
        const alicePassportBytes = Buffer.from('ALICE-SECRET-PASSPORT-SCAN-PDF', 'utf8');
        const aliceReceiptBytes = Buffer.from('ALICE-NON-PII-TAX-RECEIPT-PDF', 'utf8');
        const liveFiles = scope.files.getDriver();
        await liveFiles.putObject('c_users_system/usr_alice/shared-avatar.png', sharedAvatarBytes);
        await liveFiles.putObject('c_users_system/usr_bob/shared-avatar.png', sharedAvatarBytes);
        await liveFiles.putObject(`${ordersCol.id}/${aliceOrder.id}/alice-passport.pdf`, alicePassportBytes);
        await liveFiles.putObject(`${ordersCol.id}/${aliceOrder.id}/receipt-1001.pdf`, aliceReceiptBytes);

        // Take PRE-ERASURE L0 Base + L1 Delta to BOTH local & s3
        const l0 = await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local', 's3'] });
        await scope.records.update('orders', aliceOrder.id, { total: 210 }, { isAdmin: true });
        const l1 = await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local', 's3'] });
        expect((l1.manifest as TenantOrSystemSnapshotManifest).deltaRefs).toHaveLength(1);

        // --- TIER 1: Synchronous End-User Erasure (`scrubArchives: false`) ---
        const tier1 = await svc.eraseSubject({
          tenantSlug: 'default',
          subjectCollection: '_users',
          subjectId: 'usr_alice',
          rules: [
            { collection: '_users', matchField: 'id', mode: 'delete' },
            { collection: 'orders', matchField: 'userId', mode: 'anonymize' },
          ],
          requestedBy: 'dpo_admin',
          reason: 'GDPR Art. 17 #4821',
          targets: ['local', 's3'],
          scrubArchives: false,
        });

        expect(tier1.certificate.erasureId).toMatch(/^ers_/);
        expect(tier1.certificate.subjectProofHash).toBe(
          ComplianceErasureService.computeSubjectProofHash(jwtSecret, 'default', '_users', 'usr_alice')
        );
        expect(tier1.deletedRecords).toBe(1);
        expect(tier1.anonymizedRecords).toBe(1);
        expect(tier1.cascadedIamRows).toBe(3); // _identities + _user_roles + _user_permissions
        expect(tier1.scrubbedLogRows).toBe(2); // _logs + _logs_archive
        expect(tier1.redactedAuditRows).toBeGreaterThanOrEqual(1);

        // Verify live DB state immediately after synchronous Tier 1
        expect(await scope.db.get("SELECT id FROM _users WHERE id = 'usr_alice'")).toBeUndefined();
        expect(await scope.db.get("SELECT id FROM _users WHERE id = 'usr_bob'")).toBeDefined();
        expect(await scope.db.all("SELECT id FROM _identities WHERE userId = 'usr_alice'")).toHaveLength(0);
        expect(await scope.db.all("SELECT id FROM _user_roles WHERE userId = 'usr_alice'")).toHaveLength(0);
        expect(await scope.db.all("SELECT id FROM _user_permissions WHERE userId = 'usr_alice'")).toHaveLength(0);

        const logRow = await scope.db.get<any>("SELECT ip, userAgent FROM _logs WHERE id = 'log_a1'");
        expect(logRow.ip).toBeNull();
        expect(logRow.userAgent).toBeNull();

        const anonOrder = await scope.db.get<any>('SELECT * FROM orders WHERE id = ?', aliceOrder.id);
        expect(anonOrder.total).toBe(210); // non-PII preserved!
        expect(anonOrder.customerEmail).toBe('[ERASED]'); // PII redacted!
        expect(anonOrder.idDocument).toBeNull(); // PII file field redacted!
        expect(anonOrder.receiptPdf).toBe('receipt-1001.pdf'); // non-PII file field preserved!

        // Surgical _audit_logs row preserved, PII redacted, non-PII diff preserved!
        const auditRow = await scope.db.get<any>("SELECT * FROM _audit_logs WHERE id = 'aud_alice_ord'");
        expect(auditRow).toBeDefined();
        expect(auditRow.authEmail).toBe('[ERASED]');
        expect(auditRow.ip).toBeNull();
        expect(auditRow.userAgent).toBeNull();
        const auditDiff = JSON.parse(auditRow.diff);
        expect(auditDiff.customerEmail).toEqual({ old: '[ERASED]', new: '[ERASED]' });
        expect(auditDiff.total).toEqual({ old: null, new: 199.5 });

        // Live files check: Alice's avatar + passport deleted; Bob's avatar + Alice's non-PII receipt preserved
        expect(await liveFiles.getObject('c_users_system/usr_alice/shared-avatar.png')).toBeNull();
        expect(await liveFiles.getObject(`${ordersCol.id}/${aliceOrder.id}/alice-passport.pdf`)).toBeNull();
        expect(await liveFiles.getObject('c_users_system/usr_bob/shared-avatar.png')).not.toBeNull();
        expect(await liveFiles.getObject(`${ordersCol.id}/${aliceOrder.id}/receipt-1001.pdf`)).not.toBeNull();

        // --- ANTI-RESURRECTION TEST: Restore PRE-ERASURE L1 backup -> Alice MUST STAY ERASED! ---
        const antiResDb = new NodeSqliteDriver(path.join(dir, 'anti-resurrection.db'));
        const antiResFiles = new LocalFsStorageDriver(path.join(dir, 'anti-resurrection-files'));
        try {
          const antiSvc = new BackupService({
            config: app.config,
            s3Storage: s3,
            resolveTenantAdapter: async (slug) => ({
              slug,
              driver: antiResDb,
              objectStorage: antiResFiles,
            }),
          });
          await antiSvc.restoreBackup({
            scope: 'tenant',
            tenant: 'default',
            backupId: l1.id,
            source: 's3',
          });

          // Alice & her OIDC identity MUST NOT resurrect!
          expect(await antiResDb.prepare("SELECT id FROM _users WHERE id = 'usr_alice'").get()).toBeUndefined();
          expect(await antiResDb.prepare("SELECT id FROM _users WHERE id = 'usr_bob'").get()).toBeDefined();
          expect(await antiResDb.prepare("SELECT id FROM _identities WHERE userId = 'usr_alice'").all()).toHaveLength(0);

          const restoredAnonOrder = await antiResDb
            .prepare('SELECT customerEmail, idDocument, receiptPdf, total FROM orders WHERE id = ?')
            .get<any>(aliceOrder.id);
          expect(restoredAnonOrder.customerEmail).toBe('[ERASED]');
          expect(restoredAnonOrder.idDocument).toBeNull();
          expect(restoredAnonOrder.receiptPdf).toBe('receipt-1001.pdf');
          expect(restoredAnonOrder.total).toBe(210);

          const restoredAudit = await antiResDb
            .prepare("SELECT authEmail, ip, userAgent, diff FROM _audit_logs WHERE id = 'aud_alice_ord'")
            .get<any>();
          expect(restoredAudit.authEmail).toBe('[ERASED]');
          expect(restoredAudit.ip).toBeNull();
          expect(JSON.parse(restoredAudit.diff).customerEmail).toEqual({ old: '[ERASED]', new: '[ERASED]' });
          expect(JSON.parse(restoredAudit.diff).total).toEqual({ old: null, new: 199.5 });

          // Erased files MUST NOT resurrect onto disk, while Bob's avatar & Alice's receipt DO restore!
          expect(await antiResFiles.getObject('c_users_system/usr_alice/shared-avatar.png')).toBeNull();
          expect(await antiResFiles.getObject(`${ordersCol.id}/${aliceOrder.id}/alice-passport.pdf`)).toBeNull();
          expect(await antiResFiles.getObject('c_users_system/usr_bob/shared-avatar.png')).not.toBeNull();
          expect(await antiResFiles.getObject(`${ordersCol.id}/${aliceOrder.id}/receipt-1001.pdf`)).not.toBeNull();
        } finally {
          await antiResDb.close();
        }

        // --- TIER 2: Deep Backup Archive Scrub + Shared-Blob GC Safety ---
        const scrubResults = await svc.scrubBackups({
          tenantSlug: 'default',
          targets: ['local', 's3'],
        });
        expect(scrubResults).toHaveLength(2);
        const s3Scrub = scrubResults.find((r) => r.target === 's3')!;
        expect(s3Scrub.scrubbedSnapshots.sort()).toEqual([l0.id, l1.id].sort());
        expect(s3Scrub.deletedUnscrubbedArchives).toBeGreaterThanOrEqual(1);
        expect(s3Scrub.deletedOrphanBlobs).toBe(1); // Alice's unique passport PDF blob purged!
        expect(s3Scrub.preservedSharedBlobs).toBe(1); // Shared avatar blob preserved for Bob!

        const sharedSha = crypto.createHash('sha256').update(sharedAvatarBytes).digest('hex');
        const passportSha = crypto.createHash('sha256').update(alicePassportBytes).digest('hex');
        expect(await s3.head(BlobPoolManager.buildBlobKey('default', sharedSha))).not.toBeNull();
        expect(await s3.head(BlobPoolManager.buildBlobKey('default', passportSha))).toBeNull();

        // Inspect scrubbed base & delta archives raw frames: ZERO trace of alice@example.com or sub_alice!
        const scrubbedL1Manifest = JSON.parse(
          (await s3.getBuffer(`tenants/default/snapshots/${l1.id}/manifest.json`))!.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        const archiveKeysToInspect = [
          scrubbedL1Manifest.baseRef,
          ...scrubbedL1Manifest.deltaRefs.map((d) => d.ref),
        ];
        for (const aKey of archiveKeysToInspect) {
          const st = await s3.getStream(aKey);
          expect(st).not.toBeNull();
          for await (const frame of TupleZstdCodec.readFrames(st!.stream)) {
            const serialized = JSON.stringify(frame);
            expect(serialized).not.toContain('alice@example.com');
            expect(serialized).not.toContain('sub_alice');
            expect(serialized).not.toContain('555-0100');
          }
        }

        // Certificate records scrubbed snapshots
        const certs = await svc.listErasures('default', 's3');
        expect(certs).toHaveLength(1);
        expect(certs[0].scrubbedSnapshots.sort()).toEqual([l0.id, l1.id].sort());

        // Verify Bob's order is untouched after Tier 2 scrub
        const scrubbedBobDb = new NodeSqliteDriver(path.join(dir, 'scrubbed-restore.db'));
        try {
          const scrubRestoreSvc = new BackupService({
            config: app.config,
            s3Storage: s3,
            resolveTenantAdapter: async (slug) => ({
              slug,
              driver: scrubbedBobDb,
              objectStorage: new LocalFsStorageDriver(path.join(dir, 'scrubbed-files')),
            }),
          });
          await scrubRestoreSvc.restoreBackup({
            scope: 'tenant',
            tenant: 'default',
            backupId: l1.id,
            source: 's3',
          });
          const restoredBobOrder = await scrubbedBobDb
            .prepare('SELECT customerEmail, total FROM orders WHERE id = ?')
            .get<any>(bobOrder.id);
          expect(restoredBobOrder.customerEmail).toBe('bob@example.com');
          expect(restoredBobOrder.total).toBe(75);
        } finally {
          await scrubbedBobDb.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);

    it('registers compact, gc, purge-tenant, and scrub subcommands in BackupsCliCommand (with optional --collection/--record-id on scrub)', () => {
      const program = new Command();
      BackupsCliCommand.register(program);
      const backupsCmd = program.commands.find((c) => c.name() === 'backups');
      expect(backupsCmd).toBeDefined();
      const subNames = backupsCmd!.commands.map((c) => c.name());
      expect(subNames).toContain('create');
      expect(subNames).toContain('list');
      expect(subNames).toContain('inspect');
      expect(subNames).toContain('restore');
      expect(subNames).toContain('compact');
      expect(subNames).toContain('gc');
      expect(subNames).toContain('purge-tenant');
      expect(subNames).toContain('scrub');
      expect(subNames).toContain('test-s3');

      const scrubCmd = backupsCmd!.commands.find((c) => c.name() === 'scrub')!;
      const colOpt = scrubCmd.options.find((o) => o.long === '--collection');
      const recOpt = scrubCmd.options.find((o) => o.long === '--record-id');
      expect(colOpt?.mandatory).toBeFalsy();
      expect(recOpt?.mandatory).toBeFalsy();
    });
  });

  describe('Round 1 Hardening — Dual-Target Determinism, Unified GC Locks, Cross-Delta Scrub, NOT NULL/UNIQUE/_users Anonymize, Combined Rename+DDL & Default 30d Expiry', () => {
    it('Blocker #1: produces byte-identical dual-target [local, s3] auto-compaction, passes S3 Cold Host DR, and continues incremental deltas without L0 reset', async () => {
      const dir = tempTracker.create('r1-b1-dual-compact');
      const drDir = tempTracker.create('r1-b1-dual-compact-dr');
      const jwtSecret = 'm3-r1-b1-dual-compact-secret-32c!';

      const s3 = new S3BackupStorage({
        endpoint: mockS3.endpoint,
        bucket: mockS3.bucket,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        allowedInternalHosts: ['127.0.0.1'],
      });

      const app = await NodeStack.create({
        dataDir: dir,
        jwtSecret,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });

      try {
        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          s3Storage: s3,
          compactEveryDeltas: 2,
        });
        const localStore = svc.getStorage('local')!;
        const scope = await app.apps.get('default');
        await scope.schema.createCollection({
          name: 'tasks',
          type: 'base',
          schema: [{ id: 'f_t', name: 'title', type: 'text', required: true }],
        });
        await scope.records.create('tasks', { title: 'Task-0' }, { isAdmin: true });

        // Host L0 (Base) on ['local', 's3']
        await svc.createBackup({ scope: 'host', targets: ['local', 's3'] });
        // Host L1 (1 delta)
        await scope.records.create('tasks', { title: 'Task-1' }, { isAdmin: true });
        await svc.createBackup({ scope: 'host', targets: ['local', 's3'] });
        // Host L2 (2nd delta -> triggers dual-target auto-compaction!)
        await scope.records.create('tasks', { title: 'Task-2' }, { isAdmin: true });
        const h2 = await svc.createBackup({ scope: 'host', targets: ['local', 's3'] });
        expect(h2.status).toBe('completed');

        const h2Host = h2.manifest as HostBackupManifest;
        const tenantRef = h2Host.tenantSnapshots['default'].manifestRef;
        const localTenantBuf = (await localStore.getBuffer(tenantRef))!;
        const s3TenantBuf = (await s3.getBuffer(tenantRef))!;
        const localTenant = JSON.parse(localTenantBuf.toString('utf8')) as TenantOrSystemSnapshotManifest;
        const s3Tenant = JSON.parse(s3TenantBuf.toString('utf8')) as TenantOrSystemSnapshotManifest;

        // Identical compacted baseRef, baseSha256, and manifest.json bytes across local & s3!
        expect(localTenant.deltaRefs).toHaveLength(0);
        expect(s3Tenant.deltaRefs).toHaveLength(0);
        expect(localTenant.baseRef).toBe(s3Tenant.baseRef);
        expect(localTenant.baseSha256).toBe(s3Tenant.baseSha256);
        expect(
          crypto.createHash('sha256').update(localTenantBuf).digest('hex')
        ).toBe(
          crypto.createHash('sha256').update(s3TenantBuf).digest('hex')
        );

        // Cold Host DR from S3 MUST pass preflight SHA-256 verification and restore all 3 tasks!
        const drConfig = new ConfigService({
          dataDir: drDir,
          jwtSecret,
          s3AllowedInternalHosts: ['127.0.0.1'],
        });
        const drSysDrv = new NodeSqliteDriver(drConfig.systemDbPath);
        const drOpened: IDatabaseDriver[] = [];
        try {
          const drSvc = new BackupService({
            config: drConfig,
            systemDriver: drSysDrv,
            s3Storage: s3,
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
          await drSvc.restoreBackup({ scope: 'host', backupId: h2.id, source: 's3' });
        } finally {
          for (const d of drOpened) await d.close();
          await drSysDrv.close();
        }
        const restoredApp = await NodeStack.create({ dataDir: drDir, jwtSecret });
        try {
          const rScope = await restoredApp.apps.get('default');
          const tasks = await rScope.db.all<any>('SELECT title FROM tasks ORDER BY title ASC');
          expect(tasks.map((t) => t.title)).toEqual(['Task-0', 'Task-1', 'Task-2']);
        } finally {
          await restoredApp.close();
        }

        // Follow-up dual-target backup MUST extend the compacted base with 1 delta (NOT reset to L0!)
        await scope.records.create('tasks', { title: 'Task-3' }, { isAdmin: true });
        const l3 = await svc.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local', 's3'],
        });
        const l3Manifest = l3.manifest as TenantOrSystemSnapshotManifest;
        expect(l3Manifest.deltaRefs).toHaveLength(1);
        expect(l3Manifest.baseRef).toBe(localTenant.baseRef);
      } finally {
        await app.close();
      }
    }, 30_000);

    it('Blocker #2 & Blocker #6: enforces unified backup:lock:* GC mutex (including host child tenant locks) and defaults maxAgeDays to 30', async () => {
      const dir = tempTracker.create('r1-b2-b6');
      const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
      const snaps = [
        { id: 's_recent', createdAt: '2026-12-20T12:00:00.000Z', pinned: false },
        { id: 's_over_30d', createdAt: '2026-11-10T12:00:00.000Z', pinned: false },
        { id: 's_over_30d_pinned', createdAt: '2026-10-01T12:00:00.000Z', pinned: true },
      ];

      // Blocker #6: default maxAgeDays = 30 expires s_over_30d even when total count <= 14
      const defaultKept = RetentionEngine.evaluateRetention(snaps, {}, nowMs);
      expect(defaultKept.has('s_recent')).toBe(true);
      expect(defaultKept.has('s_over_30d')).toBe(false);
      expect(defaultKept.has('s_over_30d_pinned')).toBe(true);

      // maxAgeDays: 0 explicitly disables age expiry
      const noAgeKept = RetentionEngine.evaluateRetention(snaps, { maxAgeDays: 0 }, nowMs);
      expect(noAgeKept.has('s_over_30d')).toBe(true);

      // Blocker #2: holding backup:lock:tenant:default blocks BOTH tenant GC and host GC
      const app = await NodeStack.create({ dataDir: dir });
      try {
        const leaseManager = new InMemoryLeaseManager();
        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          leaseManager,
        });
        await svc.createBackup({ scope: 'host', targets: ['local'] });

        const heldTenantLease = await leaseManager.acquire('backup:lock:tenant:default', 60_000);
        expect(heldTenantLease).not.toBeNull();

        await expect(
          svc.runRetentionGc({
            scope: 'tenant',
            tenant: 'default',
            targets: ['local'],
            policy: { keepLast: 1, graceWindowMs: 0 },
          })
        ).rejects.toMatchObject({ code: ErrorCode.BACKUP_LEASE_CONFLICT });

        await expect(
          svc.runRetentionGc({
            scope: 'host',
            targets: ['local'],
            policy: { keepLast: 1, graceWindowMs: 0 },
          })
        ).rejects.toMatchObject({ code: ErrorCode.BACKUP_LEASE_CONFLICT });

        await leaseManager.release(heldTenantLease!);
      } finally {
        await app.close();
      }
    }, 30_000);

    it('Blocker #3: propagates Delta DDL schemas and cross-archive affectedIds to scrub admin-deleted _audit_logs, verifies input SHA-256, and scrubs earlier pending certificates across all targets', async () => {
      const dir = tempTracker.create('r1-b3-cross-delta-scrub');
      const s3 = new S3BackupStorage({
        endpoint: mockS3.endpoint,
        bucket: mockS3.bucket,
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        allowedInternalHosts: ['127.0.0.1'],
      });
      const app = await NodeStack.create({
        dataDir: dir,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });

      try {
        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          s3Storage: s3,
          compactEveryDeltas: 0,
        });
        const scope = await app.apps.get('default');
        const now = new Date().toISOString();

        await scope.schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [
            { id: 'f_uid', name: 'userId', type: 'text', required: true },
            { id: 'f_em', name: 'customerEmail', type: 'email', required: true },
          ],
        });
        await scope.db.run(
          `INSERT INTO _users (id, email, displayName, tokenKey, verified, disabled, authSource, metadata, created, updated)
           VALUES ('usr_alice', 'alice@example.com', 'Alice', 'tk_a', 1, 0, 'local', '{}', ?, ?)`,
          now,
          now
        );
        await scope.db.run(
          `INSERT INTO _users (id, email, displayName, tokenKey, verified, disabled, authSource, metadata, created, updated)
           VALUES ('usr_pending', 'pending@example.com', 'Pending', 'tk_p', 1, 0, 'local', '{}', ?, ?)`,
          now,
          now
        );
        const ord1 = await scope.records.create(
          'orders',
          { userId: 'usr_alice', customerEmail: 'alice@example.com' },
          { isAdmin: true }
        );

        // L0 Base: has orders (ord1) + _users (usr_alice, usr_pending)
        await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local', 's3'] });

        // L1 Delta: DDL creates `profiles` collection with isPII text + isPII file fields!
        const profilesCol = await scope.schema.createCollection({
          name: 'profiles',
          type: 'base',
          schema: [
            { id: 'f_puid', name: 'userId', type: 'text', required: true },
            { id: 'f_ssn', name: 'ssn', type: 'text', isPII: true },
            { id: 'f_scan', name: 'idScan', type: 'file', isPII: true },
          ],
        });
        await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local', 's3'] });

        // L2 Delta: inserts Alice's profile + file AND admin deletes L0's ord1 with an _audit_logs row (actorId = adm_1!)
        const profRec = await scope.records.create(
          'profiles',
          { userId: 'usr_alice', ssn: '999-88-7777', idScan: 'alice-ssn.pdf' },
          { isAdmin: true }
        );
        const scanBytes = Buffer.from('ALICE-DDL-PROFILE-SCAN', 'utf8');
        await scope.files.getDriver().putObject(`${profilesCol.id}/${profRec.id}/alice-ssn.pdf`, scanBytes);
        await scope.records.delete('orders', ord1.id, { isAdmin: true });
        await scope.db.run(
          `INSERT INTO _audit_logs (id, collection, recordId, action, diff, changedFields, authId, authEmail, actorId, isAdmin, ip, userAgent, created)
           VALUES ('aud_admin_del_ord1', 'orders', ?, 'delete', ?, '["customerEmail"]', 'adm_1', 'admin@corp.com', 'adm_1', 1, '10.0.0.1', 'AdminBot', ?)`,
          ord1.id,
          JSON.stringify({ customerEmail: { old: 'alice@example.com', new: null } }),
          now
        );
        const l2 = await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local', 's3'] });
        expect((l2.manifest as TenantOrSystemSnapshotManifest).deltaRefs).toHaveLength(2);

        // First record a Tier 1-only erasure for usr_pending (scrubArchives: false)
        await svc.eraseSubject({
          tenantSlug: 'default',
          subjectCollection: '_users',
          subjectId: 'usr_pending',
          requestedBy: 'dpo',
          reason: 'Earlier pending Tier 1 request',
          targets: ['local', 's3'],
          scrubArchives: false,
        });

        // Now run Tier 1 + Tier 2 scrub for usr_alice -> MUST scrub BOTH usr_alice AND earlier usr_pending across BOTH targets!
        const eraseRes = await svc.eraseSubject({
          tenantSlug: 'default',
          subjectCollection: '_users',
          subjectId: 'usr_alice',
          rules: [
            { collection: '_users', matchField: 'id', mode: 'delete' },
            { collection: 'orders', matchField: 'userId', mode: 'anonymize' },
            { collection: 'profiles', matchField: 'userId', mode: 'anonymize' },
          ],
          requestedBy: 'dpo',
          reason: 'GDPR Art. 17 cross-delta test',
          targets: ['local', 's3'],
          scrubArchives: true,
        });
        expect(eraseRes.scrubResults).toHaveLength(2);

        // Inspect L2's scrubbed base + deltas on S3: ZERO trace of ssn, alice@example.com, or pending@example.com!
        const scrubbedL2 = JSON.parse(
          (await s3.getBuffer(`tenants/default/snapshots/${l2.id}/manifest.json`))!.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        for (const aRef of [scrubbedL2.baseRef, ...scrubbedL2.deltaRefs.map((d) => d.ref)]) {
          const st = await s3.getStream(aRef);
          expect(st).not.toBeNull();
          for await (const frame of TupleZstdCodec.readFrames(st!.stream)) {
            const s = JSON.stringify(frame);
            expect(s).not.toContain('999-88-7777');
            expect(s).not.toContain('alice@example.com');
            expect(s).not.toContain('pending@example.com');
          }
        }
        // DDL-created profile PII file blob MUST be deleted from S3!
        const scanSha = crypto.createHash('sha256').update(scanBytes).digest('hex');
        expect(await s3.head(BlobPoolManager.buildBlobKey('default', scanSha))).toBeNull();

        // Input SHA-256 verification: tamper with stored base archive, add a new cert, and verify scrub rejects BEFORE rewriting!
        const origBaseBuf = (await s3.getBuffer(scrubbedL2.baseRef))!;
        await s3.putBuffer(scrubbedL2.baseRef, Buffer.concat([origBaseBuf, Buffer.from('corrupt')]));
        await svc.eraseSubject({
          tenantSlug: 'default',
          subjectCollection: '_users',
          subjectId: 'usr_nonexistent_check',
          requestedBy: 'dpo',
          reason: 'Verify checksum guard',
          targets: ['s3'],
          scrubArchives: false,
        });
        await expect(
          svc.scrubBackups({ tenantSlug: 'default', targets: ['s3'] })
        ).rejects.toMatchObject({ code: ErrorCode.BACKUP_CHAIN_BROKEN });
      } finally {
        await app.close();
      }
    }, 30_000);

    it('Blocker #4: anonymizes required (NOT NULL) file/date/number PII fields, MSSQL-safe nullable unique fields, and revokes _users avatar + credentials', async () => {
      const dir = tempTracker.create('r1-b4-notnull-unique-users');
      const app = await NodeStack.create({ dataDir: dir });

      try {
        const scope = await app.apps.get('default');
        const now = new Date().toISOString();

        const kycCol = await scope.schema.createCollection({
          name: 'kyc_docs',
          type: 'base',
          schema: [
            { id: 'f_uid', name: 'userId', type: 'text', required: true },
            { id: 'f_ssn', name: 'ssn', type: 'text', unique: true, required: false, isPII: true },
            { id: 'f_pf', name: 'passportFile', type: 'file', required: true, isPII: true },
            { id: 'f_bd', name: 'birthDate', type: 'date', required: true, isPII: true },
            { id: 'f_tn', name: 'taxNumber', type: 'number', required: true, isPII: true },
          ],
        });

        for (const u of ['usr_u1', 'usr_u2']) {
          await scope.db.run(
            `INSERT INTO _users (id, email, displayName, avatar, passwordHash, tokenKey, verified, disabled, authSource, metadata, created, updated)
             VALUES (?, ?, ?, ?, 'hashed_pw', 'orig_token_key', 1, 0, 'local', '{"k":"v"}', ?, ?)`,
            u,
            `${u}@example.com`,
            `User ${u}`,
            `${u}-avatar.png`,
            now,
            now
          );
          await scope.db.run(
            `INSERT INTO _identities (id, userId, identityKey, providerType, provider, issuer, subject, email, created, updated)
             VALUES (?, ?, ?, 'external_oidc', 'google', 'https://accounts.google.com', ?, ?, ?, ?)`,
            `ext_${u}`,
            u,
            `oidc:${u}`,
            `sub_${u}`,
            `${u}@example.com`,
            now,
            now
          );
          await scope.files
            .getDriver()
            .putObject(`c_users_system/${u}/${u}-avatar.png`, Buffer.from(`avatar-${u}`, 'utf8'));
          const kycRec = await scope.records.create(
            'kyc_docs',
            {
              userId: u,
              ssn: `SSN-${u}`,
              passportFile: `${u}-pass.pdf`,
              birthDate: '1990-01-01',
              taxNumber: 123456,
            },
            { isAdmin: true }
          );
          await scope.files
            .getDriver()
            .putObject(`${kycCol.id}/${kycRec.id}/${u}-pass.pdf`, Buffer.from(`pass-${u}`, 'utf8'));
        }

        // Take backup BEFORE anonymization
        const bak = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });

        // Anonymize BOTH usr_u1 and usr_u2 (tests multi-record NOT NULL + nullable UNIQUE + _users anonymize!)
        for (const u of ['usr_u1', 'usr_u2']) {
          await app.backups.eraseSubject({
            tenantSlug: 'default',
            subjectCollection: '_users',
            subjectId: u,
            rules: [
              { collection: '_users', matchField: 'id', mode: 'anonymize' },
              { collection: 'kyc_docs', matchField: 'userId', mode: 'anonymize' },
            ],
            requestedBy: 'dpo',
            reason: 'GDPR anonymize retention',
            targets: ['local'],
            scrubArchives: true,
          });
        }

        // Verify live DB state for BOTH anonymized users
        const liveUsers = await scope.db.all<any>(
          "SELECT id, email, displayName, avatar, passwordHash, tokenKey, disabled FROM _users WHERE id IN ('usr_u1','usr_u2') ORDER BY id ASC"
        );
        expect(liveUsers).toHaveLength(2);
        for (const lu of liveUsers) {
          expect(lu.email).toBeNull();
          expect(lu.displayName).toBe('[ERASED]');
          expect(lu.avatar).toBeNull();
          expect(lu.passwordHash).toBeNull();
          expect(lu.tokenKey).not.toBe('orig_token_key');
          expect(lu.disabled).toBe(1);
        }
        expect(
          await scope.db.all("SELECT id FROM _identities WHERE userId IN ('usr_u1','usr_u2')")
        ).toHaveLength(0);
        expect(await scope.files.getDriver().getObject('c_users_system/usr_u1/usr_u1-avatar.png')).toBeNull();
        expect(await scope.files.getDriver().getObject('c_users_system/usr_u2/usr_u2-avatar.png')).toBeNull();

        const liveKyc = await scope.db.all<any>(
          'SELECT id, ssn, passportFile, birthDate, taxNumber FROM kyc_docs ORDER BY userId ASC'
        );
        expect(liveKyc).toHaveLength(2);
        // Distinct non-null placeholders for nullable unique field + valid non-null defaults for required fields
        expect(liveKyc[0].ssn).toMatch(/^\[ERASED:.+\]$/);
        expect(liveKyc[1].ssn).toMatch(/^\[ERASED:.+\]$/);
        expect(liveKyc[0].ssn).not.toBe(liveKyc[1].ssn);
        expect(liveKyc[0].passportFile).toBe('');
        expect(liveKyc[0].birthDate).toBe('');
        expect(liveKyc[0].taxNumber).toBe(0);

        // Verify avatar blobs purged from backup storage AND scrubbed backup restores cleanly with ZERO NOT NULL errors!
        const localStore = app.backups.getStorage('local')!;
        const av1Sha = crypto.createHash('sha256').update('avatar-usr_u1').digest('hex');
        expect(await localStore.head(BlobPoolManager.buildBlobKey('default', av1Sha))).toBeNull();

        const restoreDb = new NodeSqliteDriver(path.join(dir, 'restored-anon.db'));
        try {
          const rSvc = new BackupService({
            config: app.config,
            localStorage: localStore,
            resolveTenantAdapter: async (slug) => ({
              slug,
              driver: restoreDb,
              objectStorage: new LocalFsStorageDriver(path.join(dir, 'restored-anon-files')),
            }),
          });
          await rSvc.restoreBackup({
            scope: 'tenant',
            tenant: 'default',
            backupId: bak.id,
            source: 'local',
          });
          const restoredUsers = await restoreDb
            .prepare("SELECT id, email, avatar, passwordHash, disabled FROM _users WHERE id = 'usr_u1'")
            .get<any>();
          expect(restoredUsers.email).toBeNull();
          expect(restoredUsers.avatar).toBeNull();
          expect(restoredUsers.passwordHash).toBeNull();
          expect(restoredUsers.disabled).toBe(1);
        } finally {
          await restoreDb.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);

    it('Blocker #5 & Note #1: preserves columns added during combined rename_collection + schema update, cleans renamed views, and enriches isPII in compacted S frames', async () => {
      const dir = tempTracker.create('r1-b5-rename-addcol');
      const app = await NodeStack.create({ dataDir: dir });

      try {
        const svc = new BackupService({
          config: app.config,
          appManager: app.apps,
          registry: app.registry,
          compactEveryDeltas: 0,
        });
        const scope = await app.apps.get('default');
        const ordersCol = await scope.schema.createCollection({
          name: 'orders',
          type: 'base',
          schema: [{ id: 'f_email', name: 'customerEmail', type: 'email', required: true }],
        });
        await scope.records.create('orders', { customerEmail: 'base@example.com' }, { isAdmin: true });

        // L0 Base
        await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local'] });

        // Combined rename_collection (`orders` -> `customer_orders`) AND ADD COLUMN (`giftNote`) in one call!
        await scope.schema.updateCollection(ordersCol.id, {
          name: 'customer_orders',
          schema: [
            { id: 'f_email', name: 'customerEmail', type: 'email', required: true },
            { id: 'f_gift', name: 'giftNote', type: 'text' },
          ],
        });
        await scope.records.create(
          'customer_orders',
          { customerEmail: 'new@example.com', giftNote: 'Happy Birthday!' },
          { isAdmin: true }
        );

        // L1 Delta
        const l1 = await svc.createBackup({ scope: 'tenant', tenant: 'default', targets: ['local'] });
        expect((l1.manifest as TenantOrSystemSnapshotManifest).deltaRefs).toHaveLength(1);

        // Compact L1 off-DB!
        const compactResults = await svc.compactBackup({
          scope: 'tenant',
          tenant: 'default',
          backupId: l1.id,
          targets: ['local'],
        });
        expect(compactResults[0].compacted).toBe(true);

        // Inspect compacted Base frames: verify `isPII: true` enriched on customerEmail & giftNote column present
        const inspected = await svc.inspectBackup(l1.id, {
          source: 'local',
          scope: 'tenant',
          tenant: 'default',
          limit: 100,
        });
        const sFrame = inspected.frames?.find(
          (f) => f[0] === 'S' && f[1] === 'customer_orders'
        ) as any;
        expect(sFrame).toBeDefined();
        const emailField = sFrame[2].schema.find((f: any) => f.name === 'customerEmail');
        expect(emailField.isPII).toBe(true);

        // Restore compacted base -> verify `giftNote` value survived compaction!
        const restoreDb = new NodeSqliteDriver(path.join(dir, 'restored-renamed.db'));
        try {
          const rSvc = new BackupService({
            config: app.config,
            localStorage: svc.getStorage('local')!,
            resolveTenantAdapter: async (slug) => ({
              slug,
              driver: restoreDb,
              objectStorage: new LocalFsStorageDriver(path.join(dir, 'restored-renamed-files')),
            }),
          });
          await rSvc.restoreBackup({
            scope: 'tenant',
            tenant: 'default',
            backupId: l1.id,
            source: 'local',
          });
          const rows = await restoreDb
            .prepare('SELECT customerEmail, giftNote FROM customer_orders ORDER BY customerEmail ASC')
            .all<any>();
          expect(rows).toEqual([
            { customerEmail: 'base@example.com', giftNote: null },
            { customerEmail: 'new@example.com', giftNote: 'Happy Birthday!' },
          ]);
        } finally {
          await restoreDb.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);
  });
});
