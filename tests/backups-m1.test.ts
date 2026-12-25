import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DomainEventTypes, ErrorCode } from '@nodestackapp/contracts';
import {
  BackupService,
  BaseEngine,
  BlobPoolManager,
  ConfigService,
  FieldPiiClassifier,
  generateId,
  LocalBackupStorage,
  LocalFsStorageDriver,
  MssqlDriver,
  NodeSqliteDriver,
  NodeStack,
  PostgresDriver,
  S3BackupStorage,
  S3StorageDriver,
  SsrfGuard,
  SsrfGuardError,
  TableCatalog,
  TupleZstdCodec,
  TupleZstdWriter,
  type BackupWireFrame,
  type IDatabaseDriver,
  type TenantOrSystemSnapshotManifest,
} from '../src/index';
import { BackupsCliCommand } from '../src/cli/commands/backups';
import { DatabaseConfigService } from '../src/modules/datastore/database/config/DatabaseConfigService';
import { DriverRegistry } from '../src/modules/datastore/database/drivers/DriverRegistry';
import { PostgresDialect } from '../src/modules/datastore/database/dialects/PostgresDialect';
import { MockS3Server } from './helpers/MockS3Server';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `nodestack-bak-m1-${prefix}-`));
}

describe('Milestone 1 — Backup Base Engine, Streaming S3, Tenant Blob Pool, Timeline & Cold DR', () => {
  const tempDirs: string[] = [];
  let mockS3: MockS3Server;

  beforeAll(async () => {
    mockS3 = new MockS3Server('nodestack-test-bucket');
    await mockS3.start();
  });

  afterAll(async () => {
    await mockS3.stop();
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle release delay
      }
    }
  });

  afterEach(() => {
    mockS3.objects.clear();
    mockS3.activeMultiparts.clear();
    mockS3.abortedUploadIds.length = 0;
    mockS3.completedUploadIds.length = 0;
    mockS3.requestLog.length = 0;
    mockS3.failOnPartNumber = undefined;
    mockS3.failAllPuts = false;
    mockS3.failCompleteMultipartWith200Error = false;
    mockS3.failPutKeyPattern = undefined;
    mockS3.maxKeysPerList = 1000;
  });

  describe('REQ-M1-01: Node 24 native Zstd, Contracts & Prefixed IDs', () => {
    it('exposes backup EventTypes, ErrorCodes, bak_/ers_ IDs, and native Zstd compression', async () => {
      const zlib = await import('node:zlib');
      expect(typeof (zlib as any).createZstdCompress).toBe('function');
      expect(typeof (zlib as any).createZstdDecompress).toBe('function');

      expect(DomainEventTypes.BACKUP_CREATED).toBe('nodestack.datastore.backup.created');
      expect(DomainEventTypes.BACKUP_RESTORED).toBe('nodestack.datastore.backup.restored');
      expect(DomainEventTypes.BACKUP_DELETED).toBe('nodestack.datastore.backup.deleted');
      expect(DomainEventTypes.COMPLIANCE_ERASURE_RECORDED).toBe('nodestack.compliance.erasure.recorded');

      expect(ErrorCode.BACKUP_CHAIN_BROKEN).toBe('BACKUP_CHAIN_BROKEN');
      expect(ErrorCode.BACKUP_FORMAT_UNSUPPORTED).toBe('BACKUP_FORMAT_UNSUPPORTED');
      expect(ErrorCode.BACKUP_SECRET_MISMATCH).toBe('BACKUP_SECRET_MISMATCH');
      expect(ErrorCode.BACKUP_LEASE_CONFLICT).toBe('BACKUP_LEASE_CONFLICT');
      expect(ErrorCode.BACKUP_CONFIG_LOCKED).toBe('BACKUP_CONFIG_LOCKED');

      expect(generateId('bak')).toMatch(/^bak_/);
      expect(generateId('ers')).toMatch(/^ers_/);
    });
  });

  describe('REQ-M1-02: SchemaField.isPII smart defaults & _users metadata', () => {
    it('resolves email and built-in _users identity columns as PII by default while honoring explicit overrides', () => {
      expect(FieldPiiClassifier.isPII({ name: 'customerEmail', type: 'email' }, 'orders')).toBe(true);
      expect(FieldPiiClassifier.isPII({ name: 'supportEmail', type: 'email', isPII: false }, 'orders')).toBe(false);
      expect(FieldPiiClassifier.isPII({ name: 'ssn', type: 'text', isPII: true }, 'profiles')).toBe(true);
      expect(FieldPiiClassifier.isPII({ name: 'total', type: 'number' }, 'orders')).toBe(false);

      // Built-in _users defaults
      expect(FieldPiiClassifier.isPII({ name: 'email', type: 'email' }, '_users')).toBe(true);
      expect(FieldPiiClassifier.isPII({ name: 'displayName', type: 'text' }, '_users')).toBe(true);
      expect(FieldPiiClassifier.isPII({ name: 'avatar', type: 'text' }, '_users')).toBe(true);
      expect(FieldPiiClassifier.isPII({ name: 'metadata', type: 'json' }, '_users')).toBe(true);
      expect(FieldPiiClassifier.isPII({ name: 'verified', type: 'bool' }, '_users')).toBe(false);
      expect(FieldPiiClassifier.isPII({ name: 'disabled', type: 'bool' }, '_users')).toBe(false);
    });
  });

  describe('REQ-M1-03: IDatabaseDriver.transaction isolation options (SQLite, PG, MSSQL)', () => {
    it('SQLite honors readOnly: true (BEGIN DEFERRED) and default (BEGIN IMMEDIATE)', async () => {
      const driver = new NodeSqliteDriver(':memory:');
      await driver.exec('CREATE TABLE t (id TEXT PRIMARY KEY, v INT)');
      await driver.transaction(async (tx) => {
        await tx.prepare('INSERT INTO t VALUES (?, ?)').run('1', 42);
      });
      const row = await driver.transaction(
        async (tx) => tx.prepare('SELECT v FROM t WHERE id = ?').get<{ v: number }>('1'),
        { readOnly: true, isolationLevel: 'repeatable_read' }
      );
      expect(row?.v).toBe(42);
      await driver.close();
    });

    it('PostgresDriver issues REPEATABLE READ READ ONLY and retries on primary when replica hits SQLSTATE 40001', async () => {
      const queries: string[] = [];
      const primaryPool = {
        connect: async () => ({
          query: async (sql: string) => {
            queries.push(`primary:${sql}`);
            return { rows: [{ ok: 1 }] };
          },
          release: () => {},
        }),
      };
      const replicaPool = {
        connect: async () => ({
          query: async (sql: string) => {
            queries.push(`replica:${sql}`);
            if (sql.includes('SELECT 1')) {
              const err: any = new Error('canceling statement due to conflict with recovery');
              err.code = '40001';
              throw err;
            }
            return { rows: [] };
          },
          release: () => {},
        }),
      };

      const pg = new PostgresDriver({
        pool: primaryPool,
        replicaPools: [replicaPool],
        schemaName: 'ns_shop_12345678',
      });

      const res = await pg.transaction(
        async (tx) => tx.prepare('SELECT 1').get(),
        { isolationLevel: 'repeatable_read', readOnly: true, preferReplica: true }
      );

      expect(res).toEqual({ ok: 1 });
      expect(
        queries.some((q) => q.includes('replica:BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;'))
      ).toBe(true);
      expect(
        queries.some((q) => q.includes('primary:BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;'))
      ).toBe(true);
    });

    it('MssqlDriver requests SNAPSHOT isolation and falls back to REPEATABLE_READ when error 3952 occurs', async () => {
      const begunLevels: Array<number | undefined> = [];
      let txCount = 0;
      const mockPool = {
        transaction: () => {
          txCount++;
          const idx = txCount;
          return {
            begin: async (level?: number) => {
              begunLevels.push(level);
              if (idx === 1 && level === 5) {
                const err: any = new Error('Snapshot isolation transaction failed. ALLOW_SNAPSHOT_ISOLATION is OFF.');
                err.number = 3952;
                throw err;
              }
            },
            request: () => ({
              input: () => {},
              query: async () => ({ recordset: [{ v: 7 }] }),
            }),
            commit: async () => {},
            rollback: async () => {},
          };
        },
      };

      const mssql = new MssqlDriver({ connectionPool: mockPool, schemaName: 'dbo' });
      const res = await mssql.transaction(
        async (tx) => tx.prepare('SELECT 7 AS v').get(),
        { isolationLevel: 'snapshot' }
      );
      expect(res).toEqual({ v: 7 });
      expect(begunLevels).toEqual([5, 3]); // SNAPSHOT (5) -> fallback REPEATABLE_READ (3)
    });
  });

  describe('REQ-M1-04 & REQ-M1-05: Streaming Storage, SsrfGuard Allowlist & S3 Multipart + Abort', () => {
    it('LocalFsStorageDriver streams putObjectStream and getObjectStream with exact SHA-256 etag', async () => {
      const dir = createTempDir('localfs-stream');
      tempDirs.push(dir);
      const driver = new LocalFsStorageDriver(dir);
      const payload = crypto.randomBytes(256 * 1024);
      const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

      const meta = await driver.putObjectStream(
        'col_1/rec_1/video.bin',
        Readable.from([payload.subarray(0, 100000), payload.subarray(100000)]),
        payload.byteLength,
        { mimeType: 'application/octet-stream' }
      );
      expect(meta.size).toBe(payload.byteLength);
      expect(meta.etag).toBe(expectedSha);

      const readRes = await driver.getObjectStream('col_1/rec_1/video.bin');
      expect(readRes).not.toBeNull();
      const chunks: Buffer[] = [];
      for await (const c of readRes!.stream) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      expect(Buffer.concat(chunks).equals(payload)).toBe(true);
    });

    it('SsrfGuard blocks loopback by default, allows explicitly allowlisted MinIO host, and always blocks cloud metadata', async () => {
      await expect(
        SsrfGuard.openPinnedStream(`${mockS3.endpoint}/nodestack-test-bucket/?list-type=2`)
      ).rejects.toThrow(SsrfGuardError);

      await expect(
        SsrfGuard.openPinnedStream('http://169.254.169.254/latest/meta-data/', {
          allowedInternalHosts: ['169.254.169.254'],
        })
      ).rejects.toThrow(SsrfGuardError);

      const okRes = await SsrfGuard.openPinnedStream(
        `${mockS3.endpoint}/nodestack-test-bucket/?list-type=2`,
        { allowedInternalHosts: ['127.0.0.1'] }
      );
      expect(okRes.ok).toBe(true);
      await okRes.drain();
    });

    it('S3BackupStorage performs single-shot PUT, streaming Multipart Upload, paginated ListObjectsV2, and aborts failed multiparts', async () => {
      const s3 = new S3BackupStorage({
        bucket: 'nodestack-test-bucket',
        region: 'us-east-1',
        endpoint: mockS3.endpoint,
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
        forcePathStyle: true,
        prefix: 'backups',
        allowedInternalHosts: ['127.0.0.1'],
        multipartThresholdBytes: 16 * 1024, // 16 KB threshold for fast test verification
        multipartPartSizeBytes: 8 * 1024,   // 8 KB parts -> 30 KB splits into 4 parts
      });

      const conn = await s3.testConnection();
      expect(conn.ok).toBe(true);

      // 1. Single-shot PUT
      const small = Buffer.from('small-manifest-json', 'utf8');
      const smallPut = await s3.putBuffer('system/small.json', small, { contentType: 'application/json' });
      expect(smallPut.size).toBe(small.byteLength);
      expect((await s3.getBuffer('system/small.json'))?.equals(small)).toBe(true);

      // 2. Streaming Multipart Upload (30 KB -> 4 parts)
      const large = crypto.randomBytes(30 * 1024);
      const mpRes = await s3.putStream('tenants/shop/bases/large.nsb.zst', Readable.from([large]), large.byteLength);
      expect(mpRes.size).toBe(large.byteLength);
      expect(mockS3.completedUploadIds.length).toBe(1);
      expect(mockS3.activeMultiparts.size).toBe(0);
      expect((await s3.getBuffer('tenants/shop/bases/large.nsb.zst'))?.equals(large)).toBe(true);

      // 3. Fault injection: fail on Part #2 -> guaranteed AbortMultipartUpload
      mockS3.failOnPartNumber = 2;
      await expect(
        s3.putStream('tenants/shop/bases/broken.nsb.zst', Readable.from([large]), large.byteLength)
      ).rejects.toThrow(/UploadPart #2 failed/);
      expect(mockS3.abortedUploadIds.length).toBe(1);
      expect(mockS3.activeMultiparts.size).toBe(0);
      expect(await s3.head('tenants/shop/bases/broken.nsb.zst')).toBeNull();
      mockS3.failOnPartNumber = undefined;

      // 4. Paginated ListObjectsV2 (force maxKeys=1 per page)
      mockS3.maxKeysPerList = 1;
      const listed = await s3.list('');
      expect(listed.map((o) => o.key)).toEqual([
        'system/small.json',
        'tenants/shop/bases/large.nsb.zst',
      ]);
    });
  });

  describe('REQ-M1-06: TupleZstdCodec (.nsb.zst) typed values & SHA-256 tamper detection', () => {
    it('round-trips Buffer, BigInt, Date, and rejects corrupted archives before restore', async () => {
      const dir = createTempDir('codec');
      tempDirs.push(dir);
      const filePath = path.join(dir, 'sample.nsb.zst');

      const rawBuf = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x42]);
      const big = BigInt('9007199254740993123456789');
      const now = new Date('2026-12-25T10:00:00.000Z');

      expect(TupleZstdCodec.decodeTypedValue(TupleZstdCodec.encodeTypedValue(rawBuf))).toEqual(rawBuf);
      expect(TupleZstdCodec.decodeTypedValue(TupleZstdCodec.encodeTypedValue(big))).toBe(big);
      expect(TupleZstdCodec.decodeTypedValue(TupleZstdCodec.encodeTypedValue(now))).toBe('2026-12-25T10:00:00.000Z');

      const writer = TupleZstdWriter.toFile(filePath);
      await writer.writeFrame([
        'M',
        {
          v: 1,
          serverVersion: '3.1.0',
          kind: 'base',
          timeline: 1,
          seq: 0,
          scope: 'tenant',
          tenant: 'shop',
          dialect: 'sqlite',
          encryption: { mode: 'none' },
          createdAt: now.toISOString(),
        },
      ]);
      await writer.writeFrame(['T', 'blobs_test', ['id', 'bin', 'big', 'ts']]);
      await writer.writeFrame(['R', ['r1', rawBuf, big, now]]);
      const fin = await writer.finish();
      expect(fin.compressedBytes).toBeGreaterThan(0);

      const frames: BackupWireFrame[] = [];
      for await (const f of TupleZstdCodec.readFrames(fs.createReadStream(filePath), { expectedSha256: fin.sha256 })) {
        frames.push(f);
      }
      expect(frames).toHaveLength(3);
      expect(frames[2][0]).toBe('R');
      const row = (frames[2] as ['R', any[]])[1];
      expect(Buffer.isBuffer(row[1])).toBe(true);
      expect(row[1].equals(rawBuf)).toBe(true);
      expect(row[2]).toBe(big);
      expect(row[3]).toBe('2026-12-25T10:00:00.000Z');

      // Fault injection: wrong SHA-256 rejects
      await expect(async () => {
        for await (const _f of TupleZstdCodec.readFrames(fs.createReadStream(filePath), {
          expectedSha256: '0'.repeat(64),
        })) {
          // drain
        }
      }).rejects.toThrow(/SHA-256 mismatch/);
    });
  });

  describe('REQ-M1-07, REQ-M1-08 & REQ-M1-09: Full Host + Tenant Backup, Stateless Blob Pool, Timeline Fork Safety, Forward Schema Upgrade & Cold Host DR', () => {
    it('completes round-trip Host + Multi-Tenant Backup & Cold Host DR with stateless blob dedup, tenant isolation, non-id PKs, views, FTS rebuild, timeline tl1->tl2, and secret verification', async () => {
      const sourceDir = createTempDir('source-host');
      const drDir = createTempDir('dr-host');
      tempDirs.push(sourceDir, drDir);

      const jwtSecret = 'super-secret-jwt-key-for-cold-dr-testing-1234567890';
      const apiKeySecret = 'super-secret-api-key-hmac-for-cold-dr-1234567890';
      const sharedContent = Buffer.from('shared-invoice-pdf-bytes-12345', 'utf8');

      const s3Storage = new S3BackupStorage({
        bucket: 'nodestack-test-bucket',
        region: 'us-east-1',
        endpoint: mockS3.endpoint,
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
        forcePathStyle: true,
        prefix: 'backups',
        allowedInternalHosts: ['127.0.0.1'],
      });

      const app = await NodeStack.create({
        dataDir: sourceDir,
        jwtSecret,
        apiKeySecret,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });
      let appClosed = false;
      try {
      app.backups.setStorage('s3', s3Storage);

      // Provision two isolated tenants: 'shop' and 'crm'
      await app.registry.createApp({ name: 'shop', displayName: 'Shop' });
      await app.registry.createApp({ name: 'crm', displayName: 'CRM' });
      const shop = await app.apps.get('shop');
      const crm = await app.apps.get('crm');

      // Create collections with FTS, isPII, SQL View, non-id PK system tables, and uploaded files
      const ordersCol = await shop.schema.createCollection({
        name: 'orders',
        type: 'base',
        schema: [
          { id: 'f_email', name: 'customerEmail', type: 'email', required: true },
          { id: 'f_note', name: 'note', type: 'text', fts: true },
          { id: 'f_total', name: 'total', type: 'number', required: true },
          { id: 'f_paid', name: 'paid', type: 'bool' },
          { id: 'f_meta', name: 'meta', type: 'json' },
        ],
      });
      await shop.schema.createCollection({
        name: 'paid_orders',
        type: 'view',
        options: {
          viewQueries: {
            sqlite: 'SELECT id, customerEmail, total FROM orders WHERE paid = 1',
          },
        },
      });
      await shop.records.create(
        'orders',
        {
          customerEmail: 'jane@example.com',
          note: 'Express titanium laptop delivery',
          total: 1499.5,
          paid: true,
          meta: { region: 'IN' },
        },
        { isAdmin: true }
      );

      // Populate non-id PK system tables (_params.key, _queues.name, _plugin_settings.pluginName, _log_policies.category)
      await shop.db.run("INSERT INTO _params (key, value) VALUES ('store_currency', 'INR')");
      await shop.queue.upsertQueue({ name: 'email-dispatch', concurrency: 2 });
      await shop.db.run(
        "INSERT INTO _plugin_settings (pluginName, settings, updatedAt) VALUES ('stripe', '{\"mode\":\"live\"}', ?)",
        new Date().toISOString()
      );
      await shop.db.run(
        "INSERT OR REPLACE INTO _log_policies (category, enabled, minLevel, hotRetentionDays, archiveEnabled, archiveRetentionDays, sampleRate, coldExportEnabled, updated) VALUES ('audit_custom', 1, 'warn', 14, 1, 60, 1, 0, ?)",
        new Date().toISOString()
      );
      // Insert ephemeral log row (must be excluded by default)
      await shop.db.run(
        "INSERT INTO _logs (id, category, stream, level, message, method, url, status, duration, created) VALUES ('log_ephem_1', 'http', 'http', 'info', 'ephemeral', 'GET', '/health', 200, 1, ?)",
        new Date().toISOString()
      );

      // Upload identical file content to BOTH 'shop' and 'crm' to verify strict tenant blob isolation
      await shop.files.saveFile(ordersCol.id, 'rec_1', 'invoice.pdf', sharedContent, 'application/pdf');
      await crm.files.saveFile('col_crm', 'rec_9', 'copy.pdf', sharedContent, 'application/pdf');

      // 1. First Host Backup to BOTH local & S3
      const bak1 = await app.backups.createBackup({
        scope: 'host',
        targets: ['local', 's3'],
        pin: true,
        label: 'initial-release',
      });
      expect(bak1.status).toBe('completed');
      expect(bak1.targets).toEqual([
        { target: 'local', ok: true },
        { target: 's3', ok: true },
      ]);

      // Verify tenant blob isolation on S3 (separate prefixes under tenants/shop/blobs vs tenants/crm/blobs)
      const sharedSha = crypto.createHash('sha256').update(sharedContent).digest('hex');
      expect(mockS3.objects.has(`backups/tenants/shop/blobs/${sharedSha.slice(0, 2)}/${sharedSha}`)).toBe(true);
      expect(mockS3.objects.has(`backups/tenants/crm/blobs/${sharedSha.slice(0, 2)}/${sharedSha}`)).toBe(true);

      // 2. Second Backup on a BRAND-NEW stateless BackupService instance -> uploads 0 unchanged blobs!
      const freshNodeBackupSvc = new BackupService({
        config: app.config,
        registry: app.registry,
        appManager: app.apps,
        s3Storage,
      });
      const bak2 = await freshNodeBackupSvc.createBackup({
        scope: 'tenant',
        tenant: 'shop',
        targets: ['s3'],
      });
      const bak2Manifest = bak2.manifest as TenantOrSystemSnapshotManifest;
      expect(bak2Manifest.stats.totalFiles).toBe(1);
      expect(bak2Manifest.stats.uploadedBlobs).toBe(0);
      expect(bak2Manifest.stats.skippedBlobs).toBe(1);
      expect(bak2Manifest.timeline).toBe(1);

      // Inspect base backup frames (verify isPII embedded in ["S", "orders", ...])
      const bak1ShopId = (bak1.manifest as HostBackupManifest).tenantSnapshots['shop'].id;
      const inspected = await freshNodeBackupSvc.inspectBackup(bak1ShopId, {
        source: 's3',
        scope: 'tenant',
        tenant: 'shop',
        limit: 50,
      });
      const ordersSchemaFrame = inspected.frames?.find((f) => f[0] === 'S' && f[1] === 'orders') as any;
      expect(ordersSchemaFrame).toBeDefined();
      const emailField = ordersSchemaFrame[2].schema.find((f: any) => f.name === 'customerEmail');
      expect(emailField.isPII).toBe(true);

      // 3. Dual-target 'partial' status when S3 fails while Local succeeds
      mockS3.failAllPuts = true;
      const partialRes = await app.backups.createBackup({
        scope: 'tenant',
        tenant: 'shop',
        targets: ['local', 's3'],
      });
      expect(partialRes.status).toBe('partial');
      expect(partialRes.targets.find((t) => t.target === 'local')?.ok).toBe(true);
      expect(partialRes.targets.find((t) => t.target === 's3')?.ok).toBe(false);
      mockS3.failAllPuts = false;

      // 4. Point-in-time restore increments timeline (tl1 -> tl2) without overwriting tl1 archive
      await shop.records.create(
        'orders',
        {
          customerEmail: 'accidental@example.com',
          note: 'Accidental bad record',
          total: 1,
          paid: false,
        },
        { isAdmin: true }
      );
      const pitrRes = await app.backups.restoreBackup({
        scope: 'tenant',
        tenant: 'shop',
        backupId: bak2.id,
        source: 's3',
      });
      expect(pitrRes.nextTimeline).toBe(2);
      const ordersAfterRestore = await shop.db.all('SELECT * FROM orders');
      expect(ordersAfterRestore).toHaveLength(1);
      expect(ordersAfterRestore[0].customerEmail).toBe('jane@example.com');
      // Verify FTS5 index was rebuilt post-restore
      const ftsHit = await shop.records.getList('orders', { search: 'titanium' }, { isAdmin: true });
      expect(ftsHit.totalItems).toBe(1);
      // Verify SQL view was recreated
      const viewRows = await shop.db.all('SELECT * FROM paid_orders');
      expect(viewRows).toHaveLength(1);
      // Verify ephemeral _logs was NOT restored
      const restoredLogs = await shop.db.all("SELECT * FROM _logs WHERE id = 'log_ephem_1'");
      expect(restoredLogs).toHaveLength(0);

      // Next backup writes to tl2, keeping tl1 completely intact on S3!
      const bak3 = await app.backups.createBackup({
        scope: 'tenant',
        tenant: 'shop',
        targets: ['s3'],
      });
      expect((bak3.manifest as TenantOrSystemSnapshotManifest).timeline).toBe(2);
      expect((bak3.manifest as TenantOrSystemSnapshotManifest).baseRef).toContain('base_tl2_');
      expect(mockS3.objects.has(`backups/${bak2Manifest.baseRef}`)).toBe(true);

      await app.close();
      appClosed = true;
      } finally {
        if (!appClosed) {
          await app.close();
        }
      }

      // 5. Cold Host DR onto a brand-new empty server directory!
      // 5a. Wrong JWT secret MUST abort before touching disk
      const badDrConfig = new ConfigService({
        dataDir: drDir,
        jwtSecret: 'WRONG-JWT-SECRET-000000000000000000000000',
        apiKeySecret,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });
      const badDrSysDriver = new NodeSqliteDriver(badDrConfig.systemDbPath);
      const badDrSvc = new BackupService({
        config: badDrConfig,
        systemDriver: badDrSysDriver,
        s3Storage,
      });
      await expect(
        badDrSvc.restoreBackup({ scope: 'host', latest: true, source: 's3' })
      ).rejects.toMatchObject({ code: ErrorCode.BACKUP_SECRET_MISMATCH });
      await badDrSysDriver.close();

      // 5b. Matching secrets restore full Host (system + shop + crm + non-id PKs + files!)
      const drConfig = new ConfigService({
        dataDir: drDir,
        jwtSecret,
        apiKeySecret,
        s3AllowedInternalHosts: ['127.0.0.1'],
      });
      const drSysDriver = new NodeSqliteDriver(drConfig.systemDbPath);
      const drOpened: NodeSqliteDriver[] = [];
      const drSvc = new BackupService({
        config: drConfig,
        systemDriver: drSysDriver,
        s3Storage,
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
      const coldDr = await drSvc.restoreBackup({
        scope: 'host',
        latest: true,
        source: 's3',
      });
      expect(coldDr.restoredTenants).toContain('shop');
      expect(coldDr.restoredTenants).toContain('crm');
      expect(coldDr.restoredFiles).toBeGreaterThanOrEqual(2);

      for (const d of drOpened) await d.close();
      await drSysDriver.close();

      // Boot restored NodeStack on drDir and verify full parity!
      const restoredApp = await NodeStack.create({
        dataDir: drDir,
        jwtSecret,
        apiKeySecret,
      });
      const restoredShop = await restoredApp.apps.get('shop');
      const restoredOrders = await restoredShop.db.all('SELECT * FROM orders');
      expect(restoredOrders).toHaveLength(1);
      expect(restoredOrders[0].customerEmail).toBe('jane@example.com');

      // Non-id PK system tables restored intact
      const paramRow = await restoredShop.db.get<{ value: string }>(
        "SELECT value FROM _params WHERE key = 'store_currency'"
      );
      expect(paramRow?.value).toBe('INR');
      const queueRow = await restoredShop.db.get<{ name: string }>(
        "SELECT name FROM _queues WHERE name = 'email-dispatch'"
      );
      expect(queueRow?.name).toBe('email-dispatch');
      const pluginRow = await restoredShop.db.get<{ settings: string }>(
        "SELECT settings FROM _plugin_settings WHERE pluginName = 'stripe'"
      );
      expect(pluginRow?.settings).toBe('{"mode":"live"}');
      const logPolRow = await restoredShop.db.get<{ minLevel: string }>(
        "SELECT minLevel FROM _log_policies WHERE category = 'audit_custom'"
      );
      expect(logPolRow?.minLevel).toBe('warn');

      // Restored files verified
      const shopFiles = await restoredShop.files.getDriver().listObjects('');
      expect(shopFiles).toHaveLength(1);
      const restoredFileObj = await restoredShop.files.getDriver().getObject(shopFiles[0].key);
      expect(restoredFileObj?.body.equals(sharedContent)).toBe(true);

      await restoredApp.close();
    }, 30_000);

    it('rejects unsupported formatVersion > 1 and coerces cross-dialect bool/json values cleanly', async () => {
      // Cross-dialect coercion checks
      expect(TableCatalog.coerceValueForDialect('_users', 'verified', 1, 'postgres')).toBe(true);
      expect(TableCatalog.coerceValueForDialect('_users', 'verified', true, 'sqlite')).toBe(1);
      expect(TableCatalog.coerceValueForDialect('_users', 'verified', true, 'mssql')).toBe(1);
      expect(
        TableCatalog.coerceValueForDialect(
          'orders',
          'meta',
          '',
          'postgres',
          new Map([['meta', { id: 'f1', name: 'meta', type: 'json' }]])
        )
      ).toBe('{}');
      expect(
        TableCatalog.coerceValueForDialect(
          'orders',
          'meta',
          { a: 1 },
          'sqlite',
          new Map([['meta', { id: 'f1', name: 'meta', type: 'json' }]])
        )
      ).toBe('{"a":1}');

      // Unsupported formatVersion fails fast
      const dir = createTempDir('future-fmt');
      tempDirs.push(dir);
      const futureArchive = path.join(dir, 'future.nsb.zst');
      const w = TupleZstdWriter.toFile(futureArchive);
      await w.writeFrame([
        'M',
        {
          v: 99,
          serverVersion: '9.0.0',
          kind: 'base',
          timeline: 1,
          seq: 0,
          scope: 'tenant',
          tenant: 'shop',
          dialect: 'sqlite',
          encryption: { mode: 'none' },
          createdAt: new Date().toISOString(),
        },
      ]);
      await w.finish();

      const engine = new BaseEngine();
      const drv = new NodeSqliteDriver(':memory:');
      await expect(
        engine.restoreBase({
          driver: drv,
          scope: 'tenant',
          tenantSlug: 'shop',
          archiveStream: fs.createReadStream(futureArchive),
        })
      ).rejects.toMatchObject({ code: ErrorCode.BACKUP_FORMAT_UNSUPPORTED });
      await drv.close();
    });

    it('detects corrupted file blobs before overwriting live files and runs forward migrations on older backups', async () => {
      const dir = createTempDir('corrupt-blob-and-migrate');
      tempDirs.push(dir);
      const backupStore = new LocalBackupStorage(path.join(dir, 'backups'));
      const liveFiles = new LocalFsStorageDriver(path.join(dir, 'live-files'));
      const pool = new BlobPoolManager();

      const originalBytes = Buffer.from('precious-contract-pdf', 'utf8');
      await liveFiles.putObject('col_1/rec_1/contract.pdf', originalBytes, {
        mimeType: 'application/pdf',
      });

      const synced = await pool.syncTenantFiles({
        tenantSlug: 'acme',
        objectStorage: liveFiles,
        backupStorages: [backupStore],
      });
      expect(synced.uploadedBlobs).toBe(1);

      // Tamper with stored blob bytes on backup target
      const entry = synced.filesManifest['col_1/rec_1/contract.pdf'];
      const blobKey = BlobPoolManager.buildBlobKey('acme', entry.sha256);
      await backupStore.putBuffer(blobKey, Buffer.from('TAMPERED-CORRUPT-BYTES', 'utf8'));

      // Modify live file so restore attempts to download the tampered blob
      await liveFiles.putObject('col_1/rec_1/contract.pdf', Buffer.from('live-copy', 'utf8'));

      await expect(
        pool.restoreTenantFiles({
          tenantSlug: 'acme',
          filesManifest: synced.filesManifest,
          objectStorage: liveFiles,
          sourceStorage: backupStore,
        })
      ).rejects.toMatchObject({ code: ErrorCode.BACKUP_CHAIN_BROKEN });

      // Live copy must remain untouched (not overwritten with tampered bytes)
      const stillLive = await liveFiles.getObject('col_1/rec_1/contract.pdf');
      expect(stillLive?.body.toString('utf8')).toBe('live-copy');

      // Forward schema migration check: restore an archive created on an older schema lacking _log_policies
      const legacyArchivePath = path.join(dir, 'legacy-v3-0.nsb.zst');
      const w = TupleZstdWriter.toFile(legacyArchivePath);
      await w.writeFrame([
        'M',
        {
          v: 1,
          serverVersion: '3.0.0',
          kind: 'base',
          timeline: 1,
          seq: 0,
          scope: 'tenant',
          tenant: 'legacy',
          dialect: 'sqlite',
          encryption: { mode: 'none' },
          createdAt: new Date().toISOString(),
        },
      ]);
      await w.writeFrame(['T', '_params', ['key', 'value']]);
      await w.writeFrame(['R', ['legacy_key', 'legacy_val']]);
      const fin = await w.finish();

      const freshDrv = new NodeSqliteDriver(path.join(dir, 'legacy-restored.db'));
      const baseEngine = new BaseEngine();
      await baseEngine.restoreBase({
        driver: freshDrv,
        scope: 'tenant',
        tenantSlug: 'legacy',
        archiveStream: fs.createReadStream(legacyArchivePath),
        expectedSha256: fin.sha256,
      });

      // Verify both restored data AND forward-migrated system tables exist post-restore
      const restoredParam = await freshDrv
        .prepare("SELECT value FROM _params WHERE key = 'legacy_key'")
        .get<{ value: string }>();
      expect(restoredParam?.value).toBe('legacy_val');
      const hasLogPolicies = await freshDrv
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_log_policies'")
        .get<{ name: string }>();
      expect(hasLogPolicies?.name).toBe('_log_policies');
      await freshDrv.close();
    });

    it('executes OSS CLI `backups create / list / inspect / test-s3 / restore` end-to-end', async () => {
      const cliDir = createTempDir('oss-cli');
      tempDirs.push(cliDir);
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      const cliEntry = path.resolve(__dirname, '../dist/cli/cli.js');

      const env = {
        ...process.env,
        NODESTACK_DATA_DIR: cliDir,
        NODESTACK_JWT_SECRET: 'cli-test-jwt-secret-12345678901234567890',
        NODESTACK_S3_ALLOWED_INTERNAL_HOSTS: '127.0.0.1',
        NODESTACK_BACKUP_S3_BUCKET: 'nodestack-test-bucket',
        NODESTACK_BACKUP_S3_REGION: 'us-east-1',
        NODESTACK_BACKUP_S3_ENDPOINT: mockS3.endpoint,
        NODESTACK_BACKUP_S3_ACCESS_KEY_ID: 'cli-key',
        NODESTACK_BACKUP_S3_SECRET_ACCESS_KEY: 'cli-secret',
        NODESTACK_BACKUP_S3_FORCE_PATH_STYLE: 'true',
      };

      const { stdout: testS3Out } = await execFileAsync(
        process.execPath,
        [cliEntry, 'backups', 'test-s3'],
        { env }
      );
      expect(testS3Out).toContain('S3 backup storage connection OK');

      const { stdout: createOut } = await execFileAsync(
        process.execPath,
        [cliEntry, 'backups', 'create', '--scope', 'host', '--targets', 'local,s3', '--pin'],
        { env }
      );
      expect(createOut).toContain("completed with status 'completed'");

      const { stdout: listOut } = await execFileAsync(
        process.execPath,
        [cliEntry, 'backups', 'list', '--source', 's3', '--scope', 'host'],
        { env }
      );
      const idMatch = listOut.match(/(nsbak_[0-9TZ]+_[a-z0-9]+)/);
      expect(idMatch?.[1]).toBeDefined();

      const { stdout: inspectOut } = await execFileAsync(
        process.execPath,
        [cliEntry, 'backups', 'inspect', idMatch![1], '--source', 's3', '--scope', 'host'],
        { env }
      );
      const inspectedJson = JSON.parse(inspectOut);
      expect(inspectedJson.scope).toBe('host');
      expect(inspectedJson.manifest.pinned).toBe(true);

      const { stdout: restoreOut } = await execFileAsync(
        process.execPath,
        [cliEntry, 'backups', 'restore', '--scope', 'host', '--source', 's3', '--latest', '--yes'],
        { env }
      );
      expect(restoreOut).toContain('Restored backup');
    }, 30_000);
  });

  describe('Round 1 Hardening — PG Retry/Savepoints, Plugin Collections, Stream Abort, S3 200-Error, Ephemeral Leases & Restore Fencing', () => {
    it('Blocker #2: BaseEngine.captureBase retries cleanly on mid-export PG SQLSTATE 40001 without duplicating frames', async () => {
      const dir = createTempDir('pg-40001-mid-export');
      tempDirs.push(dir);
      const outPath = path.join(dir, 'mid_retry.nsb.zst');

      let replicaSelects = 0;
      const runSelect = (sql: string, isReplica: boolean, params?: any[]) => {
        if (sql.includes('information_schema.tables')) {
          return { rows: params?.[0] === '_params' ? [{ '?column?': 1 }] : [] };
        }
        if (sql.includes('information_schema.columns')) {
          return { rows: [{ name: 'key' }, { name: 'value' }] };
        }
        if (sql.includes('SELECT * FROM "_params"')) {
          if (isReplica) {
            replicaSelects++;
            if (replicaSelects === 1) {
              // First chunk succeeds so M + T + first R frame are already written to Zstd stream!
              return { rows: [{ key: 'k1', value: 'v1' }] };
            }
            const err: any = new Error('canceling statement due to conflict with recovery');
            err.code = '40001';
            throw err;
          }
          // Primary returns clean full dataset in 1 page
          return {
            rows: [
              { key: 'k1', value: 'v1' },
              { key: 'k2', value: 'v2' },
            ],
          };
        }
        return { rows: [] };
      };

      const primaryPool = {
        connect: async () => ({
          query: async (sql: string, params?: any[]) => {
            if (sql.startsWith('BEGIN') || sql === 'COMMIT;' || sql === 'ROLLBACK;') return { rows: [] };
            return runSelect(sql, false, params);
          },
          release: () => {},
        }),
      };
      const replicaPool = {
        connect: async () => ({
          query: async (sql: string, params?: any[]) => {
            if (sql.startsWith('BEGIN') || sql === 'COMMIT;' || sql === 'ROLLBACK;') return { rows: [] };
            if (sql.includes('SELECT * FROM "_params"')) {
              replicaSelects++;
              if (replicaSelects === 1) {
                // Return chunkSize (100) rows on first page so exportTable loops to page 2 and fails mid-export!
                return {
                  rows: Array.from({ length: 100 }, (_, i) => ({ key: `rep_${i}`, value: `v_${i}` })),
                };
              }
              const err: any = new Error('canceling statement due to conflict with recovery');
              err.code = '40001';
              throw err;
            }
            return runSelect(sql, true, params);
          },
          release: () => {},
        }),
      };

      const pg = new PostgresDriver({
        pool: primaryPool,
        replicaPools: [replicaPool],
        schemaName: 'public',
      });

      const engine = new BaseEngine();
      const captured = await engine.captureBase({
        driver: pg,
        scope: 'system',
        outputFilePath: outPath,
        timeline: 1,
        preferReplica: true,
        chunkSize: 100,
      });

      // Verify clean single-M archive with primary's exact 2 rows (zero duplicates from aborted replica attempt)
      const frames: BackupWireFrame[] = [];
      for await (const f of TupleZstdCodec.readFrames(fs.createReadStream(outPath), {
        expectedSha256: captured.sha256,
      })) {
        frames.push(f);
      }
      const mFrames = frames.filter((f) => f[0] === 'M');
      const rFrames = frames.filter((f) => f[0] === 'R');
      expect(mFrames).toHaveLength(1);
      expect(rFrames).toHaveLength(2);
      expect(captured.totalRecords).toBe(2);
      expect(captured.tableCounts['_params']).toBe(2);
    });

    it('Blocker #3: BaseEngine.restoreBase wraps failing indexes & views in PostgreSQL SAVEPOINTs so outer transaction never aborts (25P02)', async () => {
      const dir = createTempDir('pg-savepoints');
      tempDirs.push(dir);
      const archivePath = path.join(dir, 'pg_restore.nsb.zst');

      const w = TupleZstdWriter.toFile(archivePath);
      await w.writeFrame([
        'M',
        {
          v: 1,
          serverVersion: '3.1.0',
          kind: 'base',
          timeline: 1,
          seq: 0,
          scope: 'tenant',
          tenant: 'shop',
          dialect: 'postgres',
          encryption: { mode: 'none' },
          createdAt: new Date().toISOString(),
        },
      ]);
      await w.writeFrame([
        'S',
        'orders',
        {
          id: 'col_orders',
          displayName: 'Orders',
          type: 'base',
          system: false,
          pk: ['id'],
          rlsEnabled: false,
          schema: [{ id: 'f1', name: 'customerEmail', type: 'email', required: true }],
          indexes: [
            'customerEmail',
            'CREATE INDEX idx_bad ON orders (nonexistent_col)',
          ],
          options: {},
        },
      ]);
      await w.writeFrame([
        'V',
        'broken_view',
        {
          id: 'col_view',
          displayName: 'Broken View',
          rlsEnabled: false,
          schema: [],
          options: { viewQueries: { postgres: 'SELECT id FROM orders' } },
        },
      ]);
      await w.writeFrame(['T', 'orders', ['id', 'customerEmail', 'created', 'updated']]);
      await w.writeFrame(['R', ['ord_1', 'a@b.com', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z']]);
      const fin = await w.finish();

      // Stateful PG mock enforcing real 25P02 abort semantics unless SAVEPOINT/ROLLBACK TO SAVEPOINT is used
      const sqlLog: string[] = [];
      let inTx = false;
      let aborted = false;
      const savepoints: string[] = [];
      const insertedRows: any[] = [];
      let committedCleanly = false;
      const pgDialect = new PostgresDialect();

      const executeMockSql = (sql: string, params: any[] = []) => {
        const trimmed = sql.trim();
        sqlLog.push(trimmed);

        if (trimmed.startsWith('ROLLBACK TO SAVEPOINT ')) {
          aborted = false;
          return { rows: [] };
        }
        if (trimmed.startsWith('RELEASE SAVEPOINT ')) {
          savepoints.pop();
          return { rows: [] };
        }
        if (trimmed.startsWith('SAVEPOINT ')) {
          savepoints.push(trimmed.slice('SAVEPOINT '.length));
          return { rows: [] };
        }
        if (aborted) {
          const err: any = new Error('current transaction is aborted, commands ignored until end of transaction block');
          err.code = '25P02';
          throw err;
        }
        if (trimmed.includes('nonexistent_col')) {
          if (inTx) aborted = true;
          throw new Error('column "nonexistent_col" does not exist');
        }
        if (/CREATE\s+(OR\s+REPLACE\s+)?VIEW\s+"broken_view"/i.test(trimmed)) {
          if (inTx) aborted = true;
          throw new Error('simulated view syntax error on PG');
        }
        if (trimmed.includes('information_schema.tables')) {
          return { rows: [{ table_name: params[0] || 'orders' }] };
        }
        if (trimmed.includes('information_schema.columns')) {
          return {
            rows: [
              { name: 'id' },
              { name: 'customerEmail' },
              { name: 'created' },
              { name: 'updated' },
            ],
          };
        }
        if (trimmed.startsWith('INSERT INTO "orders"')) {
          insertedRows.push(params);
          return { rows: [] };
        }
        return { rows: [] };
      };

      const makeTxDriver = (): IDatabaseDriver => ({
        dialect: pgDialect,
        exec: async (sql: string) => {
          executeMockSql(sql);
        },
        prepare: (sql: string) => ({
          run: async (...p: any[]) => {
            executeMockSql(sql, p);
            return { changes: 1 };
          },
          get: async (...p: any[]) => executeMockSql(sql, p).rows[0],
          all: async (...p: any[]) => executeMockSql(sql, p).rows,
        }),
        transaction: async (fn) => fn(makeTxDriver()),
        close: async () => {},
      });

      const mockPgDriver: IDatabaseDriver = {
        dialect: pgDialect,
        exec: async (sql: string) => {
          executeMockSql(sql);
        },
        prepare: (sql: string) => ({
          run: async (...p: any[]) => {
            executeMockSql(sql, p);
            return { changes: 1 };
          },
          get: async (...p: any[]) => executeMockSql(sql, p).rows[0],
          all: async (...p: any[]) => executeMockSql(sql, p).rows,
        }),
        transaction: async (fn) => {
          inTx = true;
          aborted = false;
          try {
            const res = await fn(makeTxDriver());
            if (aborted) {
              throw new Error('PG transaction ended in aborted (25P02) state and would silently rollback on COMMIT!');
            }
            committedCleanly = true;
            return res;
          } finally {
            inTx = false;
          }
        },
        close: async () => {},
      };

      const engine = new BaseEngine();
      const res = await engine.restoreBase({
        driver: mockPgDriver,
        scope: 'tenant',
        tenantSlug: 'shop',
        archiveStream: fs.createReadStream(archivePath),
        expectedSha256: fin.sha256,
        migrationRunner: { run: async () => {} } as any,
      });

      expect(committedCleanly).toBe(true);
      expect(insertedRows).toHaveLength(1);
      // Shorthand index ("customerEmail") was converted to CREATE INDEX IF NOT EXISTS
      expect(sqlLog.some((s) => s.includes('CREATE INDEX IF NOT EXISTS "idx_orders_customerEmail"'))).toBe(true);
      // Both failing index and failing view rolled back cleanly to SAVEPOINT
      expect(sqlLog.filter((s) => s.startsWith('ROLLBACK TO SAVEPOINT ')).length).toBeGreaterThanOrEqual(2);
      expect(res.warnings.some((w) => w.includes('Skipped index'))).toBe(true);
      expect(res.warnings.some((w) => w.includes("Could not recreate SQL view 'broken_view'"))).toBe(true);
    });

    it('Blocker #4 & Note #1: restores plugin system collections (system: true) on both Cold DR and Live Restore and drops orphan _fts_* tables', async () => {
      const dir = createTempDir('plugin-sys-col');
      const drDbPath = path.join(dir, 'cold-dr-tenant.db');
      tempDirs.push(dir);

      const app = await NodeStack.create({ dataDir: dir });
      try {
        const scope = await app.apps.get('default');
        await scope.schema.registerSystemCollection({
          name: '_plugin_invoices',
          displayName: 'Plugin Invoices',
          schema: [
            { id: 'f_code', name: 'code', type: 'text', required: true },
            { id: 'f_amt', name: 'amount', type: 'number', required: true },
          ],
        });
        await scope.records.create(
          '_plugin_invoices',
          { code: 'INV-001', amount: 250 },
          { isAdmin: true }
        );

        const bak = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
        });
        expect(bak.status).toBe('completed');

        // Post-backup: mutate plugin collection AND create an extra FTS collection that should be orphaned on restore
        await scope.records.create(
          '_plugin_invoices',
          { code: 'INV-002', amount: 999 },
          { isAdmin: true }
        );
        await scope.schema.createCollection({
          name: 'temp_fts_notes',
          type: 'base',
          schema: [{ id: 'f_body', name: 'body', type: 'text', fts: true }],
        });
        expect(await scope.fts.hasFtsIndex('temp_fts_notes')).toBe(true);

        // 1. Live Restore: must cleanly drop & recreate _plugin_invoices (no PK collision!) and remove orphan _fts_temp_fts_notes
        await app.backups.restoreBackup({
          scope: 'tenant',
          tenant: 'default',
          backupId: bak.id,
          source: 'local',
        });
        const liveRows = await scope.db.all<any>('SELECT code, amount FROM _plugin_invoices');
        expect(liveRows).toHaveLength(1);
        expect(liveRows[0].code).toBe('INV-001');
        expect(await scope.fts.hasFtsIndex('temp_fts_notes')).toBe(false);

        // 2. Cold DR into brand-new empty SQLite database: physical _plugin_invoices table MUST be created & populated
        const manifest = bak.manifest as TenantOrSystemSnapshotManifest;
        const localStore = new LocalBackupStorage(app.config.backupsDir);
        const archiveStream = await localStore.getStream(manifest.baseRef);
        expect(archiveStream).not.toBeNull();

        const coldDriver = new NodeSqliteDriver(drDbPath);
        try {
          const engine = new BaseEngine();
          await engine.restoreBase({
            driver: coldDriver,
            scope: 'tenant',
            tenantSlug: 'default',
            archiveStream: archiveStream!.stream,
            expectedSha256: manifest.baseSha256,
          });
          const coldRows = await coldDriver.prepare('SELECT code, amount FROM _plugin_invoices').all<any>();
          expect(coldRows).toHaveLength(1);
          expect(coldRows[0].code).toBe('INV-001');
        } finally {
          await coldDriver.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);

    it('Blocker #5: readZstdFrames rejects promptly with BACKUP_CHAIN_BROKEN on upstream error or premature close (never hangs)', async () => {
      // 1. Upstream emits error mid-stream
      const errStream = new Readable({
        read() {
          this.push(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])); // Zstd magic header only
          process.nextTick(() => this.destroy(new Error('Simulated ECONNRESET')));
        },
      });
      await expect(async () => {
        for await (const _f of TupleZstdCodec.readFrames(errStream)) {
          // drain
        }
      }).rejects.toMatchObject({ code: ErrorCode.BACKUP_CHAIN_BROKEN });

      // 2. Upstream closes prematurely without 'end'
      const abortedStream = new Readable({
        read() {
          this.push(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
          process.nextTick(() => this.destroy());
        },
      });
      await expect(async () => {
        for await (const _f of TupleZstdCodec.readFrames(abortedStream)) {
          // drain
        }
      }).rejects.toMatchObject({ code: ErrorCode.BACKUP_CHAIN_BROKEN });
    });

    it('Blocker #6: S3 CompleteMultipartUpload HTTP 200 <Error> XML triggers abort, and dual-target blob failure isolates to status partial', async () => {
      const s3 = new S3BackupStorage({
        bucket: 'nodestack-test-bucket',
        region: 'us-east-1',
        endpoint: mockS3.endpoint,
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
        forcePathStyle: true,
        prefix: 'backups',
        allowedInternalHosts: ['127.0.0.1'],
        multipartThresholdBytes: 16 * 1024,
        multipartPartSizeBytes: 8 * 1024,
      });

      // 1. HTTP 200 OK with <Error> XML body during CompleteMultipartUpload -> must fail AND call AbortMultipartUpload
      mockS3.failCompleteMultipartWith200Error = true;
      const large = crypto.randomBytes(24 * 1024);
      await expect(
        s3.putStream('tenants/shop/bases/err200.nsb.zst', Readable.from([large]), large.byteLength)
      ).rejects.toThrow(/InternalError/);
      expect(mockS3.abortedUploadIds).toHaveLength(1);
      expect(mockS3.activeMultiparts.size).toBe(0);
      expect(await s3.head('tenants/shop/bases/err200.nsb.zst')).toBeNull();
      mockS3.failCompleteMultipartWith200Error = false;

      // 2. Dual-target ['local', 's3']: base archive succeeds on BOTH, then S3 fails ONLY on blob upload -> local completes as 'partial'
      const dir = createTempDir('dual-blob-partial');
      tempDirs.push(dir);
      const app = await NodeStack.create({ dataDir: dir, s3AllowedInternalHosts: ['127.0.0.1'] });
      try {
        app.backups.setStorage('s3', s3);
        const scope = await app.apps.get('default');
        await scope.files.saveFile('col_1', 'rec_1', 'doc.txt', Buffer.from('important-doc', 'utf8'), 'text/plain');

        mockS3.failPutKeyPattern = /\/blobs\//;
        const partial = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local', 's3'],
        });
        expect(partial.status).toBe('partial');
        expect(partial.targets.find((t) => t.target === 'local')?.ok).toBe(true);
        expect(partial.targets.find((t) => t.target === 's3')?.ok).toBe(false);

        // Verify the local backup is complete and restorable (including the file!)
        const liveFiles = await scope.files.getDriver().listObjects('');
        for (const obj of liveFiles) {
          await scope.files.getDriver().deleteObject(obj.key);
        }
        const localRestore = await app.backups.restoreBackup({
          scope: 'tenant',
          tenant: 'default',
          backupId: partial.id,
          source: 'local',
        });
        expect(localRestore.restoredFiles).toBe(1);
      } finally {
        await app.close();
      }
    }, 30_000);

    it('Blocker #7: S3StorageDriver.putObjectStream & getObjectStream honor NODESTACK_S3_ALLOWED_INTERNAL_HOSTS env fallback', async () => {
      const prevEnv = process.env.NODESTACK_S3_ALLOWED_INTERNAL_HOSTS;
      try {
        delete process.env.NODESTACK_S3_ALLOWED_INTERNAL_HOSTS;
        const blockedDriver = new S3StorageDriver({
          bucket: 'nodestack-test-bucket',
          region: 'us-east-1',
          endpoint: mockS3.endpoint,
          accessKeyId: 'test-key',
          secretAccessKey: 'test-secret',
          forcePathStyle: true,
        });
        const payload = Buffer.from('streaming-s3-object-payload', 'utf8');
        await expect(
          blockedDriver.putObjectStream('col_1/rec_1/file.bin', Readable.from([payload]), payload.byteLength)
        ).rejects.toThrow(SsrfGuardError);

        // With env fallback set (and allowedInternalHosts omitted in constructor), streaming succeeds
        process.env.NODESTACK_S3_ALLOWED_INTERNAL_HOSTS = '127.0.0.1';
        const envAllowedDriver = new S3StorageDriver({
          bucket: 'nodestack-test-bucket',
          region: 'us-east-1',
          endpoint: mockS3.endpoint,
          accessKeyId: 'test-key',
          secretAccessKey: 'test-secret',
          forcePathStyle: true,
        });
        const putMeta = await envAllowedDriver.putObjectStream(
          'col_1/rec_1/file.bin',
          Readable.from([payload]),
          payload.byteLength,
          { mimeType: 'application/octet-stream' }
        );
        expect(putMeta.size).toBe(payload.byteLength);

        const got = await envAllowedDriver.getObjectStream('col_1/rec_1/file.bin');
        expect(got).not.toBeNull();
        const chunks: Buffer[] = [];
        for await (const c of got!.stream) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        expect(Buffer.concat(chunks).equals(payload)).toBe(true);
      } finally {
        if (prevEnv === undefined) {
          delete process.env.NODESTACK_S3_ALLOWED_INTERNAL_HOSTS;
        } else {
          process.env.NODESTACK_S3_ALLOWED_INTERNAL_HOSTS = prevEnv;
        }
      }
    });

    it('Blocker #8: CLI restore resolver honors active non-SQLite _db_configs bindings and attaches FtsService', async () => {
      const dir = createTempDir('cli-resolver-pg');
      tempDirs.push(dir);
      const config = new ConfigService({ dataDir: dir });
      const systemDriver = new NodeSqliteDriver(config.systemDbPath);
      const opened: IDatabaseDriver[] = [];

      try {
        const dbCfg = new DatabaseConfigService(config, systemDriver);
        await dbCfg.init();
        await dbCfg.saveConfig(
          {
            provider: 'postgres',
            host: 'pg.internal',
            port: 5432,
            database: 'shop_prod',
            user: 'nodestack',
            password: 'secret',
          },
          true,
          'shop'
        );

        let createdProvider: string | undefined;
        let requestedSchemaSlug: string | undefined;
        let rootClosed = false;
        const scopedChildDriver = new NodeSqliteDriver(':memory:');
        const rootPgDriver: IDatabaseDriver = {
          dialect: new PostgresDialect(),
          exec: async () => {},
          prepare: () => ({
            run: async () => ({ changes: 0 }),
            get: async () => undefined,
            all: async () => [],
          }),
          transaction: async (fn) => fn(rootPgDriver),
          withSchema: async (tenantSlug: string) => {
            requestedSchemaSlug = tenantSlug;
            return scopedChildDriver;
          },
          close: async () => {
            rootClosed = true;
          },
        };
        const customRegistry = new DriverRegistry({ dataDir: config.dataDir });
        customRegistry.register('postgres', async (cfg) => {
          createdProvider = cfg.provider;
          return rootPgDriver;
        });

        const resolveAdapter = BackupsCliCommand.createRestoreTenantAdapterResolver({
          config,
          systemDriver,
          openedDrivers: opened,
          driverRegistry: customRegistry,
        });

        const adapter = await resolveAdapter('shop');
        expect(createdProvider).toBe('postgres');
        expect(requestedSchemaSlug).toBe('shop');
        expect(adapter.driver).toBe(scopedChildDriver);
        expect(adapter.ftsService).toBeDefined();
        expect(opened).toContain(rootPgDriver);

        // Closing openedDrivers (as CLI finally does) must close the root pool driver cleanly
        for (const d of opened) await d.close();
        opened.length = 0;
        expect(rootClosed).toBe(true);
      } finally {
        for (const d of opened) await d.close().catch(() => {});
        await systemDriver.close();
      }
    });

    it('Blocker #9: includeEphemeralTables resets _queue_messages & _flow_executions (excluding _system:backup*), restoreBackup fences with lease & MaintenanceGate, and Host DR preflight aborts before mutating system DB', async () => {
      const dir = createTempDir('ephemeral-and-fencing');
      const drDir = createTempDir('ephemeral-dr');
      tempDirs.push(dir, drDir);

      const s3 = new S3BackupStorage({
        bucket: 'nodestack-test-bucket',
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
        const now = new Date().toISOString();

        // Populate _queue_messages (normal processing job + _system:backup job) & _flow_executions (running + claimed queued)
        await scope.queue.upsertQueue({ name: 'emails', concurrency: 1 });
        await scope.queue.upsertQueue({ name: '_system:backup', concurrency: 1 });
        await scope.db.run(
          "INSERT INTO _queue_messages (id, queue, payload, status, attempts, maxAttempts, availableAt, claimedBy, claimToken, leaseExpiresAt, created, updated) VALUES ('msg_live_1', 'emails', '{}', 'processing', 1, 3, ?, 'worker-1', 'ctok-1', ?, ?, ?)",
          now,
          now,
          now,
          now
        );
        await scope.db.run(
          "INSERT INTO _queue_messages (id, queue, payload, status, attempts, maxAttempts, availableAt, created, updated) VALUES ('msg_sys_bak_1', '_system:backup', '{}', 'processing', 1, 3, ?, ?, ?)",
          now,
          now,
          now
        );
        await scope.db.run(
          "INSERT INTO _flow_executions (id, flowId, flowName, status, durationMs, startedAt, claimToken) VALUES ('flx_1', 'flw_1', 'welcome', 'running', 10, ?, 'claim_a')",
          now
        );
        await scope.db.run(
          "INSERT INTO _flow_executions (id, flowId, flowName, status, durationMs, startedAt, claimToken) VALUES ('flx_2', 'flw_1', 'welcome', 'queued', 0, ?, 'claim_b')",
          now
        );

        // 1. Backup with includeEphemeralTables: true
        const bak = await app.backups.createBackup({
          scope: 'tenant',
          tenant: 'default',
          targets: ['local'],
          includeEphemeralTables: true,
        });
        expect(bak.status).toBe('completed');

        // Spy on scope.maintenanceGate.executeExclusive during live tenant restore
        let exclusiveCalls = 0;
        const origExec = scope.maintenanceGate.executeExclusive.bind(scope.maintenanceGate);
        scope.maintenanceGate.executeExclusive = (async (fn: any) => {
          exclusiveCalls++;
          return await origExec(fn);
        }) as any;

        await app.backups.restoreBackup({
          scope: 'tenant',
          tenant: 'default',
          backupId: bak.id,
          source: 'local',
        });
        expect(exclusiveCalls).toBe(1);

        // Verify _system:backup* was excluded and stale leases on _queue_messages + _flow_executions were reset
        const msgs = await scope.db.all<any>('SELECT id, queue, status, claimedBy, claimToken, leaseExpiresAt FROM _queue_messages');
        expect(msgs).toHaveLength(1);
        expect(msgs[0].id).toBe('msg_live_1');
        expect(msgs[0].status).toBe('queued');
        expect(msgs[0].claimedBy).toBeNull();
        expect(msgs[0].claimToken).toBeNull();
        expect(msgs[0].leaseExpiresAt).toBeNull();

        const flxs = await scope.db.all<any>('SELECT id, status, claimToken FROM _flow_executions ORDER BY id ASC');
        expect(flxs).toEqual([
          { id: 'flx_1', status: 'queued', claimToken: null },
          { id: 'flx_2', status: 'queued', claimToken: null },
        ]);

        // 2. Lease conflict on restoreBackup when another holder owns the lease
        const busyLeaseSvc = new BackupService({
          config: app.config,
          registry: app.registry,
          appManager: app.apps,
          leaseManager: {
            acquire: async () => null,
            renew: async () => null,
            release: async () => {},
          } as any,
        });
        await expect(
          busyLeaseSvc.restoreBackup({
            scope: 'tenant',
            tenant: 'default',
            backupId: bak.id,
            source: 'local',
          })
        ).rejects.toMatchObject({ code: ErrorCode.BACKUP_LEASE_CONFLICT });

        // 3. Host restore preflight aborts BEFORE mutating target system DB when tenant sub-manifest SHA-256 is tampered
        const hostBak = await app.backups.createBackup({
          scope: 'host',
          targets: ['s3'],
        });
        expect(hostBak.status).toBe('completed');

        // Tamper with the default tenant manifest on S3
        const hostManifest = hostBak.manifest as any;
        const tenantManifestKey = `backups/${hostManifest.tenantSnapshots['default'].manifestRef}`;
        const existingObj = mockS3.objects.get(tenantManifestKey)!;
        mockS3.objects.set(tenantManifestKey, {
          ...existingObj,
          body: Buffer.from(existingObj.body.toString('utf8') + ' ', 'utf8'),
        });

        // Seed a sentinel row in drDir's system DB to prove preflight aborts BEFORE wiping system DB
        const drConfig = new ConfigService({
          dataDir: drDir,
          jwtSecret: app.config.jwtSecret,
          apiKeySecret: app.config.apiKeySecret,
          s3AllowedInternalHosts: ['127.0.0.1'],
        });
        const drSysDriver = new NodeSqliteDriver(drConfig.systemDbPath);
        try {
          await drSysDriver.exec('CREATE TABLE IF NOT EXISTS _params (key TEXT PRIMARY KEY, value TEXT)');
          await drSysDriver.prepare("INSERT INTO _params (key, value) VALUES ('sentinel', 'untouched')").run();

          const drSvc = new BackupService({
            config: drConfig,
            systemDriver: drSysDriver,
            s3Storage: s3,
          });
          await expect(
            drSvc.restoreBackup({ scope: 'host', backupId: hostBak.id, source: 's3' })
          ).rejects.toMatchObject({ code: ErrorCode.BACKUP_CHAIN_BROKEN });

          // System DB sentinel MUST remain completely untouched!
          const sentinel = await drSysDriver
            .prepare("SELECT value FROM _params WHERE key = 'sentinel'")
            .get<{ value: string }>();
          expect(sentinel?.value).toBe('untouched');
        } finally {
          await drSysDriver.close();
        }
      } finally {
        await app.close();
      }
    }, 30_000);
  });
});
