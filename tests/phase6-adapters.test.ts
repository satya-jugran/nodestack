import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
  NodeStack,
  TOKENS,
  DomainEventTypes,
  LocalFsStorageDriver,
  MemoryStorageDriver,
  S3StorageDriver,
  SigV4Signer,
  ObjectStorageService,
  PubSubRealtimeBroker,
  SqliteQueueDriverFactory,
  SqliteQueueDriver,
  InMemoryPubSubBus,
  InMemoryEventRouter,
  ConfigService,
  NodeSqliteDriver,
  QueueService,
  type IObjectStorageDriver,
  type IObjectStorageDriverFactory,
  type IQueueDriverFactory,
  type IQuotaEnforcer,
  type IRealtimeBroker,
  type ISecretVault,
  type EventEnvelope,
} from '../src/index';
import { DatabaseConfigService } from '../src/modules/datastore/database/config/DatabaseConfigService';
import { AppError } from '../src/kernel/errors/AppError';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup locks
    }
  }
});

describe('Phase 6: Pluggable Object Storage, Messaging & Secret Adapters', () => {
  describe('1. Unified Object Storage Drivers (LocalFS, Memory, S3/SigV4)', () => {
    it('supports full CRUD, prefix listing/deletion, and strict traversal rejection on LocalFsStorageDriver & MemoryStorageDriver', async () => {
      const dir = makeTempDir('ns-p6-localfs-');
      const drivers = [new LocalFsStorageDriver(dir), new MemoryStorageDriver()];

      for (const driver of drivers) {
        const body = Buffer.from('hello-nodestack-v3', 'utf8');
        const putMeta = await driver.putObject('col1/rec1/readme.txt', body, {
          mimeType: 'text/plain',
          metadata: { author: 'tester' },
        });
        expect(putMeta.key).toBe('col1/rec1/readme.txt');
        expect(putMeta.size).toBe(body.byteLength);
        expect(putMeta.mimeType).toBe('text/plain');

        // Mutating caller buffer must not affect stored bytes
        body.write('XXXXX');
        const fetched = await driver.getObject('col1/rec1/readme.txt');
        expect(fetched?.body.toString('utf8')).toBe('hello-nodestack-v3');
        expect((await driver.headObject('col1/rec1/readme.txt'))?.size).toBe(18);

        await driver.putObject('col1/rec1/second.json', Buffer.from('{"a":1}'));
        await driver.putObject('col1/rec2/other.txt', Buffer.from('other'));

        const listed = await driver.listObjects('col1/rec1');
        expect(listed.map((m) => m.key).sort()).toEqual([
          'col1/rec1/readme.txt',
          'col1/rec1/second.json',
        ]);

        expect(await driver.deletePrefix('col1/rec1')).toBe(2);
        expect(await driver.getObject('col1/rec1/readme.txt')).toBeNull();
        expect(await driver.headObject('col1/rec2/other.txt')).not.toBeNull();
        expect(await driver.deleteObject('col1/rec2/other.txt')).toBe(true);
        expect(await driver.deleteObject('col1/rec2/other.txt')).toBe(false);

        // Strict traversal rejection across all drivers
        for (const badKey of ['../secret.txt', 'col1/../secret', '/etc/passwd', 'a\\b.txt', 'a\0b']) {
          await expect(driver.putObject(badKey, Buffer.from('x'))).rejects.toThrow(/Invalid storage key/i);
          await expect(driver.getObject(badKey)).rejects.toThrow(/Invalid storage key/i);
        }
      }
    });

    it('S3StorageDriver signs SigV4 requests, isolates keyPrefix, paginates ListObjectsV2, and generates presigned URLs', async () => {
      const store = new Map<string, { body: Buffer; contentType: string; etag: string }>();
      const capturedAuthHeaders: string[] = [];

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method || 'GET').toUpperCase();
        const headers = (init?.headers || {}) as Record<string, string>;
        if (headers.authorization) {
          capturedAuthHeaders.push(headers.authorization);
        }

        // Path-style endpoint: http://minio.local:9000/my-bucket/<key>
        const pathWithoutBucket = url.pathname.replace(/^\/my-bucket\/?/, '');
        const key = decodeURIComponent(pathWithoutBucket);

        if (method === 'PUT') {
          const buf = Buffer.from(init?.body as Uint8Array);
          const etag = crypto.createHash('md5').update(buf).digest('hex');
          store.set(key, {
            body: buf,
            contentType: headers['content-type'] || 'application/octet-stream',
            etag,
          });
          return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
        }

        if (method === 'GET' && url.searchParams.get('list-type') === '2') {
          const prefix = url.searchParams.get('prefix') || '';
          const token = url.searchParams.get('continuation-token');
          const allMatching = Array.from(store.entries())
            .filter(([k]) => k.startsWith(prefix))
            .sort(([a], [b]) => a.localeCompare(b));
          const page = token === 'page2' ? allMatching.slice(1) : allMatching.slice(0, 1);
          const truncated = !token && allMatching.length > 1;
          const contentsXml = page
            .map(
              ([k, v]) =>
                `<Contents><Key>${k}</Key><Size>${v.body.byteLength}</Size><ETag>"${v.etag}"</ETag></Contents>`
            )
            .join('');
          const xml = `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${
            truncated ? '<NextContinuationToken>page2</NextContinuationToken>' : ''
          }${contentsXml}</ListBucketResult>`;
          return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
        }

        if (method === 'HEAD') {
          const entry = store.get(key);
          if (!entry) return new Response(null, { status: 404 });
          return new Response(null, {
            status: 200,
            headers: {
              'content-length': String(entry.body.byteLength),
              'content-type': entry.contentType,
              etag: `"${entry.etag}"`,
            },
          });
        }

        if (method === 'GET') {
          const entry = store.get(key);
          if (!entry) return new Response(null, { status: 404 });
          return new Response(new Uint8Array(entry.body), {
            status: 200,
            headers: { 'content-type': entry.contentType, etag: `"${entry.etag}"` },
          });
        }

        if (method === 'DELETE') {
          const existed = store.delete(key);
          return new Response(null, { status: existed ? 204 : 404 });
        }

        return new Response(null, { status: 405 });
      }) as typeof fetch;

      const s3 = new S3StorageDriver({
        bucket: 'my-bucket',
        region: 'us-east-1',
        endpoint: 'http://minio.local:9000',
        accessKeyId: 'AKIA_TEST_KEY',
        secretAccessKey: 'SECRET_TEST_KEY',
        forcePathStyle: true,
        keyPrefix: 'tenants/acme',
        fetchImpl: mockFetch,
      });

      await s3.putObject('docs/a.txt', Buffer.from('alpha'), { mimeType: 'text/plain' });
      await s3.putObject('docs/b.txt', Buffer.from('beta'), { mimeType: 'text/plain' });

      // Stored keys in S3 must be isolated under tenants/acme/
      expect(Array.from(store.keys()).sort()).toEqual([
        'tenants/acme/docs/a.txt',
        'tenants/acme/docs/b.txt',
      ]);
      expect(capturedAuthHeaders.every((h) => h.startsWith('AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY/'))).toBe(
        true
      );

      // Paginated ListObjectsV2 returns both objects with tenant prefix stripped
      const listed = await s3.listObjects('docs');
      expect(listed.map((o) => o.key)).toEqual(['docs/a.txt', 'docs/b.txt']);

      const fetched = await s3.getObject('docs/a.txt');
      expect(fetched?.body.toString('utf8')).toBe('alpha');
      expect((await s3.headObject('docs/b.txt'))?.size).toBe(4);

      const presigned = await s3.getPresignedUrl("docs/hello (1)!.txt", {
        method: 'GET',
        expiresInSeconds: 600,
      });
      expect(presigned).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
      expect(presigned).toContain('X-Amz-Expires=600');
      expect(presigned).toContain('X-Amz-Signature=');
      expect(presigned).toContain('hello%20%281%29%21.txt');
      expect(SigV4Signer.rfc3986Encode("a!b'c(d)e*")).toBe('a%21b%27c%28d%29e%2A');

      expect(await s3.deletePrefix('docs')).toBe(2);
      expect(store.size).toBe(0);
    });

    it('ObjectStorageService enforces serialized storage.bytes quota and emits CloudEvents', async () => {
      const mem = new MemoryStorageDriver();
      const router = new InMemoryEventRouter();
      const events: EventEnvelope<any>[] = [];
      router.subscribe('nodestack.storage.*', (evt) => {
        events.push(evt);
      });

      let usedBytes = 0;
      const quotaEnforcer: IQuotaEnforcer = {
        async check(_tenantId, metric, amount = 0) {
          return { allowed: usedBytes + amount <= 10, metric, limit: 10, current: usedBytes };
        },
        async assertAllowed(_tenantId, metric, amount = 0) {
          await new Promise((r) => setTimeout(r, 10));
          if (metric === 'storage.bytes' && usedBytes + amount > 10) {
            throw new AppError('Storage quota exceeded (10 bytes)', 429);
          }
        },
        async recordUsage(_tenantId, metric, delta) {
          if (metric === 'storage.bytes') usedBytes += delta;
        },
      };

      const storage = new ObjectStorageService(mem, {
        tenantId: 'acme',
        getRegion: () => 'us-west-2',
        quotaEnforcer,
        eventRouter: router,
      });

      // Two concurrent 7-byte uploads against a 10-byte limit -> exactly ONE succeeds, ONE fails 429
      const results = await Promise.allSettled([
        storage.putObject('files/one.bin', Buffer.alloc(7, 1)),
        storage.putObject('files/two.bin', Buffer.alloc(7, 2)),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(usedBytes).toBe(7);

      const savedKey = (await storage.listObjects('files'))[0].key;
      expect(await storage.deleteObject(savedKey)).toBe(true);
      expect(usedBytes).toBe(0);

      expect(events.map((e) => e.type)).toEqual([
        DomainEventTypes.OBJECT_UPLOADED,
        DomainEventTypes.OBJECT_DELETED,
      ]);
      expect(events[0].tenantId).toBe('acme');
      expect(events[0].region).toBe('us-west-2');
    });

    it('swaps LocalFsStorageDriver to MemoryStorageDriver via DI only and serves files over HTTP with zero disk writes', async () => {
      const dataDir = makeTempDir('ns-p6-http-mem-');
      const memoryDrivers = new Map<string, MemoryStorageDriver>();
      const memoryFactory: IObjectStorageDriverFactory = {
        createDriver(ctx) {
          const d = new MemoryStorageDriver();
          memoryDrivers.set(ctx.tenantId, d);
          return d;
        },
      };

      const app = new NodeStack({ dataDir });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.ObjectStorageDriverFactory, memoryFactory);
      });
      await app.init();

      try {
        expect(app.files.getDriver().name).toBe('memory');
        await app.auth.createAdmin('admin@example.com', 'SuperSecret123!');
        const { token } = await app.auth.authenticateAdmin('admin@example.com', 'SuperSecret123!');

        const col = await app.schema.createCollection({
          name: 'assets',
          schema: [
            { id: 'f_title', name: 'title', type: 'text', required: true },
            { id: 'f_doc', name: 'doc', type: 'file', required: false },
          ],
        });

        const saved = await app.files.saveFile(
          col.id,
          'rec_mem_1',
          'hello.txt',
          Buffer.from('in-memory-payload', 'utf8'),
          'text/plain'
        );
        await app.records.create(
          'assets',
          { id: 'rec_mem_1', title: 'Doc 1', doc: saved.filename },
          { id: 'adm_1', isAdmin: true }
        );

        // Confirm zero files were written to the local storage directory
        const diskEntries = fs.existsSync(app.files.storageDir)
          ? fs.readdirSync(app.files.storageDir)
          : [];
        expect(diskEntries).toEqual([]);
        expect(memoryDrivers.get('default')?.size()).toBe(1);

        // Fetch the stored file over v1 HTTP endpoint — must stream from MemoryStorageDriver!
        const res = await app.server.app.inject({
          method: 'GET',
          url: `/api/v1/tenants/default/storage/files/assets/rec_mem_1/${saved.filename}`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe('in-memory-payload');
      } finally {
        await app.stop();
      }
    });
  });

  describe('2. Pluggable Queue Driver Factory (TOKENS.QueueDriverFactory)', () => {
    it('creates per-tenant queue drivers through DI IQueueDriverFactory for both default and dynamic tenants', async () => {
      const dataDir = makeTempDir('ns-p6-queue-di-');
      const createdForTenants: string[] = [];
      const fallbackFactory = new SqliteQueueDriverFactory();

      const customFactory: IQueueDriverFactory = {
        createDriver(ctx) {
          createdForTenants.push(ctx.tenantId);
          return new SqliteQueueDriver(ctx.db);
        },
      };

      const app = new NodeStack({ dataDir });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.QueueDriverFactory, customFactory);
      });
      await app.init();

      try {
        expect(createdForTenants).toContain('default');
        expect(fallbackFactory.createDriver({ tenantId: 't', db: app.db, config: app.config })).toBeDefined();

        const tenantScope = await app.apps.create({ name: 'billing', displayName: 'Billing' });
        expect(createdForTenants).toContain('billing');
        expect(tenantScope.queue.getDriver()).toBeDefined();
      } finally {
        await app.stop();
      }
    });
  });

  describe('3. Pluggable Realtime Broker (IRealtimeBroker & PubSubRealtimeBroker)', () => {
    it('fans out record and system SSE broadcasts across peer nodes via shared IPubSubBus without self-echo', async () => {
      const dirA = makeTempDir('ns-p6-rt-a-');
      const dirB = makeTempDir('ns-p6-rt-b-');
      const sharedPubSub = new InMemoryPubSubBus();

      const nodeA = new NodeStack({ dataDir: dirA });
      nodeA.configureHost((root) => root.bindInstance(TOKENS.PubSubBus, sharedPubSub));
      await nodeA.init();

      const nodeB = new NodeStack({ dataDir: dirB });
      nodeB.configureHost((root) => root.bindInstance(TOKENS.PubSubBus, sharedPubSub));
      await nodeB.init();

      try {
        const schemaDef = {
          name: 'posts',
          schema: [{ id: 'f_title', name: 'title', type: 'text' as const, required: true }],
        };
        await nodeA.schema.createCollection(schemaDef);
        await nodeB.schema.createCollection(schemaDef);

        const makeMockReply = () => {
          const chunks: string[] = [];
          const reply: any = {
            raw: {
              write(chunk: string) {
                chunks.push(chunk);
                return true;
              },
              on() {},
              end() {},
            },
          };
          return { reply, chunks };
        };

        const clientA = makeMockReply();
        const clientB = makeMockReply();
        const adminAuth = { id: 'adm_1', email: 'a@b.com', isAdmin: true, principalType: 'admin' };

        const idA = nodeA.realtime.registerClient(clientA.reply, adminAuth, () => true);
        const idB = nodeB.realtime.registerClient(clientB.reply, adminAuth, () => true);
        await nodeA.realtime.setSubscriptions(idA, ['posts'], { callerAuth: adminAuth });
        await nodeB.realtime.setSubscriptions(idB, ['posts'], { callerAuth: adminAuth });

        // Broadcast on Node A -> Node B receives cross-node fan-out, Node A receives exactly once (no echo)
        await nodeA.realtime.broadcast('create', 'posts', { id: 'rec_1', title: 'Cross-Node Hello' });
        await new Promise((r) => setTimeout(r, 40));

        const postEventsA = clientA.chunks.filter((c) => c.startsWith('event: posts\n'));
        const postEventsB = clientB.chunks.filter((c) => c.startsWith('event: posts\n'));
        expect(postEventsA).toHaveLength(1);
        expect(postEventsB).toHaveLength(1);
        expect(postEventsB[0]).toContain('Cross-Node Hello');

        // System event fan-out
        nodeA.realtime.broadcastSystemEvent('SCHEMA_SYNC', { version: 2 });
        await new Promise((r) => setTimeout(r, 40));
        expect(clientA.chunks.filter((c) => c.startsWith('event: SCHEMA_SYNC\n'))).toHaveLength(1);
        expect(clientB.chunks.filter((c) => c.startsWith('event: SCHEMA_SYNC\n'))).toHaveLength(1);

        // Verify PubSubRealtimeBroker.dispose() cleanly unsubscribes
        const broker = new PubSubRealtimeBroker(sharedPubSub);
        let hits = 0;
        broker.subscribe('test:topic', () => {
          hits++;
        });
        await broker.publish('test:topic', { ok: true });
        expect(hits).toBe(1);
        await broker.dispose();
        await broker.publish('test:topic', { ok: true });
        expect(hits).toBe(1);
      } finally {
        await nodeA.stop();
        await nodeB.stop();
      }
    });
  });

  describe('4. Pluggable Secret Vault & Crypto (ConfigService & DatabaseConfigService)', () => {
    it('routes master secret provisioning and _db_configs encryption through custom ISecretVault', async () => {
      const dataDir = makeTempDir('ns-p6-vault-');
      const vaultCalls: string[] = [];

      const customKmsVault: ISecretVault = {
        getOrCreateMasterSecret(_path, envVar) {
          vaultCalls.push(`master:${envVar}`);
          return 'kms-provisioned-master-secret-32chars!!';
        },
        encryptSecret(plaintext, context) {
          vaultCalls.push(`encrypt:${context}`);
          return `kms:v1:${Buffer.from(plaintext, 'utf8').toString('base64')}`;
        },
        decryptSecret(ciphertext, context) {
          vaultCalls.push(`decrypt:${context}`);
          if (!ciphertext.startsWith('kms:v1:')) {
            throw new Error('Invalid KMS ciphertext');
          }
          return Buffer.from(ciphertext.slice('kms:v1:'.length), 'base64').toString('utf8');
        },
        isEncrypted(value) {
          return typeof value === 'string' && value.startsWith('kms:v1:');
        },
      };

      const cfg = new ConfigService({ dataDir, secretVault: customKmsVault });
      expect(cfg.jwtSecret).toBe('kms-provisioned-master-secret-32chars!!');
      expect(cfg.getSecretVault()).toBe(customKmsVault);
      expect(vaultCalls).toContain('master:NODESTACK_JWT_SECRET');

      const app = new NodeStack({ dataDir, secretVault: customKmsVault });
      await app.init();

      try {
        await app.databaseConfig.saveConfig(
          {
            provider: 'postgres',
            host: 'db.internal',
            port: 5432,
            user: 'app_user',
            password: 'UltraSecretDbPassword!',
            database: 'prod_db',
          },
          true,
          'default'
        );

        // Stored DB row must contain KMS envelope, NOT plaintext password
        const rawRow = await app.registry
          .getDriver()
          .prepare('SELECT encrypted_config, iv, auth_tag FROM _db_configs WHERE app_slug = ? AND is_active = 1')
          .get<{ encrypted_config: string; iv: string; auth_tag: string }>('default');
        expect(rawRow?.encrypted_config.startsWith('kms:v1:')).toBe(true);
        expect(rawRow?.encrypted_config).not.toContain('UltraSecretDbPassword!');
        expect(rawRow?.iv).toBe('vault-v1');

        const loaded = await app.databaseConfig.getActiveConfig('default');
        expect(loaded.password).toBe('UltraSecretDbPassword!');
        expect(loaded.host).toBe('db.internal');
        expect(vaultCalls).toContain('encrypt:nodestack-db-config-v1');
        expect(vaultCalls).toContain('decrypt:nodestack-db-config-v1');
      } finally {
        await app.stop();
      }
    });

    it('DatabaseConfigService still decrypts legacy raw AES-256-GCM hex rows cleanly', async () => {
      const dataDir = makeTempDir('ns-p6-legacy-dbcfg-');
      const cfg = new ConfigService({ dataDir, jwtSecret: 'legacy-jwt-secret-12345' });
      const driver = new NodeSqliteDriver(':memory:');
      const svc = new DatabaseConfigService(cfg, driver);

      try {
        const legacyKey = crypto.scryptSync('legacy-jwt-secret-12345', 'nodestack-db-config-salt', 32);
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
        const payload = JSON.stringify({ provider: 'postgres', host: 'legacy-host', password: 'old-password' });
        let enc = cipher.update(payload, 'utf8', 'hex');
        enc += cipher.final('hex');
        const tag = cipher.getAuthTag().toString('hex');

        const decrypted = svc.decryptConfig(enc, iv.toString('hex'), tag);
        expect(decrypted.host).toBe('legacy-host');
        expect(decrypted.password).toBe('old-password');
      } finally {
        await driver.close();
      }
    });
  });

  describe('5. Round 1 Review Remediation Regressions', () => {
    it('Blocker #1: deletePrefix enforces strict segment boundaries on S3, Memory, LocalFS, and ObjectStorageService quota accounting', async () => {
      // 1a. S3StorageDriver must not delete sibling prefix col1/rec10/* when deleting col1/rec1
      const s3Store = new Map<string, { body: Buffer; etag: string }>();
      const s3Fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method || 'GET').toUpperCase();
        const key = decodeURIComponent(url.pathname.replace(/^\/bkt\/?/, ''));

        if (method === 'PUT') {
          const buf = Buffer.from(init?.body as Uint8Array);
          const etag = crypto.createHash('md5').update(buf).digest('hex');
          s3Store.set(key, { body: buf, etag });
          return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
        }
        if (method === 'GET' && url.searchParams.get('list-type') === '2') {
          const prefix = url.searchParams.get('prefix') || '';
          const matching = Array.from(s3Store.entries()).filter(([k]) => k.startsWith(prefix));
          const xml = `<ListBucketResult><IsTruncated>false</IsTruncated>${matching
            .map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.body.byteLength}</Size><ETag>"${v.etag}"</ETag></Contents>`)
            .join('')}</ListBucketResult>`;
          return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
        }
        if (method === 'DELETE') {
          return new Response(null, { status: s3Store.delete(key) ? 204 : 404 });
        }
        if (method === 'GET') {
          const item = s3Store.get(key);
          return item ? new Response(new Uint8Array(item.body), { status: 200 }) : new Response(null, { status: 404 });
        }
        return new Response(null, { status: 405 });
      }) as typeof fetch;

      const s3 = new S3StorageDriver({
        bucket: 'bkt',
        region: 'us-east-1',
        endpoint: 'http://s3.local:9000',
        accessKeyId: 'AKIA_KEY',
        secretAccessKey: 'SECRET_KEY',
        forcePathStyle: true,
        fetchImpl: s3Fetch,
      });

      const localDir = makeTempDir('ns-p6-b1-local-');
      const drivers: IObjectStorageDriver[] = [s3, new MemoryStorageDriver(), new LocalFsStorageDriver(localDir)];

      for (const driver of drivers) {
        let usedBytes = 0;
        const router = new InMemoryEventRouter();
        const deletedEvents: EventEnvelope<any>[] = [];
        router.subscribe(DomainEventTypes.OBJECT_DELETED, (evt) => {
          deletedEvents.push(evt);
        });

        const quotaEnforcer: IQuotaEnforcer = {
          async check(_t, metric, amount = 0) {
            return { allowed: true, metric, limit: 1000, current: usedBytes + amount };
          },
          async assertAllowed() {},
          async recordUsage(_t, metric, delta) {
            if (metric === 'storage.bytes') usedBytes += delta;
          },
        };

        const storage = new ObjectStorageService(driver, {
          tenantId: 'default',
          quotaEnforcer,
          eventRouter: router,
        });

        await storage.putObject('col1/rec1/a.txt', Buffer.from('12345', 'utf8')); // 5 bytes
        await storage.putObject('col1/rec10/b.txt', Buffer.from('123456789', 'utf8')); // 9 bytes
        expect(usedBytes).toBe(14);

        const deletedCount = await storage.deletePrefix('col1/rec1');
        expect(deletedCount).toBe(1);
        expect(await storage.getObject('col1/rec1/a.txt')).toBeNull();
        const sibling = await storage.getObject('col1/rec10/b.txt');
        expect(sibling?.body.toString('utf8')).toBe('123456789');

        // Quota must reflect only the 5 deleted bytes (remaining 9), never corrupted by col1/rec10
        expect(usedBytes).toBe(9);
        expect(deletedEvents).toHaveLength(1);
        expect(deletedEvents[0].data.deletedCount).toBe(1);
        expect(deletedEvents[0].data.size).toBe(5);
      }
    });

    it('Blocker #2: S3StorageDriver handles non-Latin-1/CR-LF/multi-space metadata safely, SigV4 collapses header whitespace, and XML decodes entities once', async () => {
      let capturedHeaders: Record<string, string> | undefined;

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method || 'GET').toUpperCase();
        // Node fetch / undici validates all headers through the Web Headers ByteString check
        const validatedHeaders = new Headers(init?.headers as Record<string, string>);
        capturedHeaders = Object.fromEntries(validatedHeaders.entries());

        if (method === 'PUT') {
          return new Response(null, { status: 200, headers: { etag: '"abc"' } });
        }
        if (method === 'GET' && url.searchParams.get('list-type') === '2') {
          // &amp;lt; must decode once to &lt;, NOT double-unescape to <
          const xml =
            '<ListBucketResult><IsTruncated>false</IsTruncated>' +
            '<Contents><Key>docs/a&amp;lt;tag&amp;gt;&amp;quot;.txt</Key><Size>3</Size><ETag>&quot;abc&quot;</ETag></Contents>' +
            '</ListBucketResult>';
          return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      const s3 = new S3StorageDriver({
        bucket: 'my-bucket',
        region: 'us-east-1',
        endpoint: 'http://minio.local:9000',
        accessKeyId: 'AKIA_KEY',
        secretAccessKey: 'SECRET_KEY',
        forcePathStyle: true,
        fetchImpl: mockFetch,
      });

      await expect(
        s3.putObject('docs/report.pdf', Buffer.from('pdf-data'), {
          mimeType: 'application/pdf',
          metadata: {
            originalName: '日本語  my\r\nreport🚀.pdf',
          },
        })
      ).resolves.toMatchObject({ key: 'docs/report.pdf', size: 8 });

      expect(capturedHeaders?.['x-amz-meta-originalname']).toBeDefined();
      expect(capturedHeaders?.['x-amz-meta-originalname']).not.toMatch(/[\r\n]/);
      // Verify RFC-3986 encoded value round-trips cleanly
      expect(decodeURIComponent(capturedHeaders!['x-amz-meta-originalname'])).toBe('日本語  my\r\nreport🚀.pdf');

      // Direct SigV4Signer.signRequest strips CR/LF and collapses runs of internal spaces (Trimall)
      const signed = SigV4Signer.signRequest({
        method: 'PUT',
        target: SigV4Signer.resolveEndpointTarget({
          bucket: 'my-bucket',
          region: 'us-east-1',
          endpoint: 'http://minio.local:9000',
          forcePathStyle: true,
          key: 'docs/test.txt',
        }),
        credentials: {
          region: 'us-east-1',
          accessKeyId: 'AKIA_KEY',
          secretAccessKey: 'SECRET_KEY',
        },
        headers: {
          'x-amz-meta-note': '  hello   world\r\n\tagain  ',
        },
        payload: Buffer.from('ok'),
      });
      expect(() => new Headers(signed.headers)).not.toThrow();
      expect(signed.headers['x-amz-meta-note']).toBe('hello world again');

      // Verify single-pass XML entity decoding
      const listed = await s3.listObjects('docs');
      expect(listed).toHaveLength(1);
      expect(listed[0].key).toBe('docs/a&lt;tag&gt;&quot;.txt');
    });

    it('Blocker #3: closing a secondary tenant does not dispose host-bound TOKENS.RealtimeBroker or TOKENS.ObjectStorageDriver', async () => {
      const dataDir = makeTempDir('ns-p6-b3-host-singleton-');
      let brokerDisposed = 0;
      let driverDisposed = 0;

      const sharedPubSub = new InMemoryPubSubBus();
      const baseBroker = new PubSubRealtimeBroker(sharedPubSub);
      const sharedBroker: IRealtimeBroker & { dispose: () => Promise<void> } = {
        publish: (topic, payload) => baseBroker.publish(topic, payload),
        subscribe: (topic, handler) => baseBroker.subscribe(topic, handler),
        async dispose() {
          brokerDisposed++;
          await baseBroker.dispose();
        },
      };

      const baseDriver = new MemoryStorageDriver();
      const sharedDriver: IObjectStorageDriver & { dispose: () => Promise<void> } = {
        name: 'shared-host-mem',
        putObject: (k, d, o) => baseDriver.putObject(k, d, o),
        getObject: (k) => baseDriver.getObject(k),
        headObject: (k) => baseDriver.headObject(k),
        deleteObject: (k) => baseDriver.deleteObject(k),
        deletePrefix: (p) => baseDriver.deletePrefix(p),
        listObjects: (p) => baseDriver.listObjects(p),
        async dispose() {
          driverDisposed++;
        },
      };

      const app = new NodeStack({ dataDir });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.RealtimeBroker, sharedBroker);
        root.bindInstance(TOKENS.ObjectStorageDriver, sharedDriver);
      });
      await app.init();

      try {
        const crm = await app.apps.create({ name: 'crm', displayName: 'CRM' });
        expect(crm.files.getDriver().name).toBe('shared-host-mem');
        await crm.files.getObjectStorage().putObject('crm/test.txt', Buffer.from('crm'));

        // Close/delete the secondary tenant — must NOT dispose host singletons
        await app.apps.delete('crm');
        expect(brokerDisposed).toBe(0);
        expect(driverDisposed).toBe(0);

        // Default tenant continues using the still-live host singletons cleanly
        await app.files.getObjectStorage().putObject('default/alive.txt', Buffer.from('alive'));
        const fetched = await app.files.getObjectStorage().getObject('default/alive.txt');
        expect(fetched?.body.toString('utf8')).toBe('alive');
      } finally {
        await app.stop();
      }
      // Only host shutdown disposes host singletons
      expect(brokerDisposed).toBe(1);
      expect(driverDisposed).toBe(1);
    });

    it('Blocker #4: ConfigService and NodeStack fail fast when an explicit options.secretVault throws', () => {
      const dataDir = makeTempDir('ns-p6-b4-vault-failfast-');
      const brokenVault: ISecretVault = {
        getOrCreateMasterSecret() {
          throw new Error('KMS unreachable: access denied');
        },
        encryptSecret(p) {
          return p;
        },
        decryptSecret(c) {
          return c;
        },
        isEncrypted() {
          return false;
        },
      };

      expect(() => new ConfigService({ dataDir, secretVault: brokenVault })).toThrow(
        'KMS unreachable: access denied'
      );
      expect(() => new NodeStack({ dataDir, secretVault: brokenVault })).toThrow(
        'KMS unreachable: access denied'
      );
    });

    it('Blocker #5: ObjectStorageService enforces allowedMimeTypes using inferred MIME type when options.mimeType is omitted', async () => {
      const storage = new ObjectStorageService(new MemoryStorageDriver(), { tenantId: 'default' });

      await expect(
        storage.putObject('uploads/evil.html', Buffer.from('<h1>xss</h1>', 'utf8'), {
          allowedMimeTypes: ['image/png', 'image/jpeg'],
        })
      ).rejects.toThrow(/Invalid file mime type: text\/html/i);

      await expect(
        storage.putObject('uploads/unknown.xyzbin', Buffer.from([0x00, 0x01]), {
          allowedMimeTypes: ['image/png'],
        })
      ).rejects.toThrow(/Invalid file mime type: application\/octet-stream/i);

      const allowed = await storage.putObject('uploads/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        allowedMimeTypes: ['image/png'],
      });
      expect(allowed.mimeType).toBe('image/png');
    });

    it('Non-blocking fixes: QueueService.dispose() skips uninitialized lazy driver factory, FileController falls back when resolveLocalFilePath returns null, and RealtimeService isolates subscriber errors', async () => {
      // 1. QueueService.dispose() must not invoke driverProvider if driver was never resolved
      let factoryCalled = 0;
      const lazyQueue = new QueueService(() => {
        factoryCalled++;
        throw new Error('Should not be instantiated during dispose');
      });
      await lazyQueue.dispose();
      expect(factoryCalled).toBe(0);

      // 2. FileController hybrid driver fallback when resolveLocalFilePath() returns null
      const dataDir = makeTempDir('ns-p6-hybrid-fc-');
      const hybridMem = new MemoryStorageDriver();
      const hybridDriver: IObjectStorageDriver = {
        name: 'hybrid-mem',
        putObject: (k, d, o) => hybridMem.putObject(k, d, o),
        getObject: (k) => hybridMem.getObject(k),
        headObject: (k) => hybridMem.headObject(k),
        deleteObject: (k) => hybridMem.deleteObject(k),
        deletePrefix: (p) => hybridMem.deletePrefix(p),
        listObjects: (p) => hybridMem.listObjects(p),
        resolveLocalFilePath: () => null,
      };

      const app = new NodeStack({ dataDir });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.ObjectStorageDriver, hybridDriver);
      });
      await app.init();
      try {
        await app.auth.createAdmin('admin@example.com', 'SuperSecret123!');
        const { token } = await app.auth.authenticateAdmin('admin@example.com', 'SuperSecret123!');
        const col = await app.schema.createCollection({
          name: 'hybrid_assets',
          schema: [
            { id: 'f_title', name: 'title', type: 'text', required: true },
            { id: 'f_doc', name: 'doc', type: 'file', required: false },
          ],
        });
        const saved = await app.files.saveFile(
          col.id,
          'rec_hyb_1',
          'fallback.txt',
          Buffer.from('hybrid-fallback-payload', 'utf8'),
          'text/plain'
        );
        await app.records.create(
          'hybrid_assets',
          { id: 'rec_hyb_1', title: 'Hybrid 1', doc: saved.filename },
          { id: 'adm_1', isAdmin: true }
        );
        const res = await app.server.app.inject({
          method: 'GET',
          url: `/api/v1/tenants/default/storage/files/hybrid_assets/rec_hyb_1/${saved.filename}`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe('hybrid-fallback-payload');

        // 3. RealtimeService subscriber error isolation on broker fan-out
        const isolatedPubSub = new InMemoryPubSubBus();
        const isolatedApp = new NodeStack({ dataDir: makeTempDir('ns-p6-rt-iso-') });
        isolatedApp.configureHost((root) => {
          root.bindInstance(TOKENS.PubSubBus, isolatedPubSub);
        });
        await isolatedApp.init();
        try {
          (isolatedApp.realtime as any).deliverLocalSystemEvent = () => {
            throw new Error('simulated-realtime-delivery-failure');
          };
          let peerReceived = 0;
          isolatedPubSub.subscribe('realtime:system:default', () => {
            peerReceived++;
          });
          await expect(
            isolatedPubSub.publish('realtime:system:default', {
              originId: 'remote-node',
              event: 'PING',
              data: {},
            })
          ).resolves.toBeUndefined();
          expect(peerReceived).toBe(1);
        } finally {
          await isolatedApp.stop();
        }
      } finally {
        await app.stop();
      }
    });
  });
});
