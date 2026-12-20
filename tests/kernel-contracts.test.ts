import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ResourceName,
  ErrorCode,
  DomainEventTypes,
} from '@nodestackapp/contracts';
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  QuotaExceededError,
} from '../src/kernel/errors/AppError';
import { ExecutionContext } from '../src/kernel/context/ExecutionContext';
import { InMemoryLeaseManager } from '../src/kernel/distributed/InMemoryLeaseManager';
import { InMemoryCacheStore } from '../src/kernel/distributed/InMemoryCacheStore';
import { InMemoryPubSubBus } from '../src/kernel/distributed/InMemoryPubSubBus';
import { InMemoryIdempotencyStore } from '../src/kernel/distributed/InMemoryIdempotencyStore';
import { InMemoryEventRouter } from '../src/kernel/events/InMemoryEventRouter';
import { PipelineInterceptorChain } from '../src/kernel/events/PipelineInterceptorChain';
import { AesGcmCryptoService } from '../src/kernel/crypto/AesGcmCryptoService';
import { ProjectFileConfigSource } from '../src/kernel/config/ConfigSources';
import { MaintenanceGate } from '../src/kernel/maintenance/MaintenanceGate';
import type { ILeaseManager, LeaseHandle } from '../src/contracts/distributed';

describe('NodeStack v3 Kernel & Cloud Contracts (Phase 1)', () => {
  describe('ResourceName (NRN)', () => {
    it('should create, serialize, and parse canonical 6-segment NRNs', () => {
      const arn = ResourceName.create({
        service: 'datastore',
        tenant: 'crm',
        resource: 'collection/orders/record/rec_01J',
      });

      expect(arn.toString()).toBe('nrn:ns:datastore:local:crm:collection/orders/record/rec_01J');
      expect(arn.partition).toBe('ns');
      expect(arn.region).toBe('local');
      expect(arn.resourceType).toBe('collection');
      expect(arn.resourceKey).toBe('orders/record/rec_01J');

      const parsed = ResourceName.parse(arn.toString());
      expect(parsed.equals(arn)).toBe(true);
    });

    it('should support wildcard pattern matching across segments and paths', () => {
      const arn = ResourceName.parse('nrn:ns:storage:us-east-1:crm:bucket/avatars/user-1.png');

      expect(arn.matches('*')).toBe(true);
      expect(arn.matches('nrn:ns:storage:*:crm:bucket/avatars/*')).toBe(true);
      expect(arn.matches('nrn:ns:storage:us-east-1:crm:bucket/avatars/user-?.png')).toBe(true);
      expect(arn.matches('nrn:ns:storage:eu-west-1:crm:bucket/avatars/*')).toBe(false);
      expect(arn.matches('nrn:ns:compute:*:crm:*')).toBe(false);
    });

    it('should reject empty segments, malformed NRNs, and path traversal', () => {
      expect(ResourceName.tryParse('invalid')).toBeNull();
      expect(ResourceName.tryParse('nrn:ns:datastore:local')).toBeNull();
      expect(ResourceName.tryParse('nrn:ns:datastore:local::collection/orders')).toBeNull();
      expect(ResourceName.isValid('nrn::datastore:::collection/orders')).toBe(false);
      expect(ResourceName.tryParse('nrn:ns:datastore: :crm:collection/orders')).toBeNull();

      expect(() =>
        ResourceName.create({ service: 'datastore', tenant: '', resource: 'collection/orders' })
      ).toThrow(/Invalid NRN tenant/);
      expect(() =>
        ResourceName.create({ partition: '', service: 'datastore', tenant: 'crm', resource: 'collection/orders' })
      ).toThrow(/Invalid NRN partition/);
      expect(() =>
        ResourceName.create({ region: '', service: 'datastore', tenant: 'crm', resource: 'collection/orders' })
      ).toThrow(/Invalid NRN region/);
      expect(() =>
        ResourceName.create({ service: 'storage', tenant: 'crm', resource: 'bucket/../secret' })
      ).toThrow(/Invalid NRN resource path/);
    });

    it('should match adversarial multi-wildcard patterns in linear/polynomial time without ReDoS', () => {
      const target = ResourceName.create({
        service: 'storage',
        tenant: 'crm',
        resource: 'a'.repeat(80) + 'c',
      });
      const adversarialPattern = `nrn:ns:storage:local:crm:${'*a'.repeat(25)}*b`;

      const start = performance.now();
      const matched = target.matches(adversarialPattern);
      const elapsedMs = performance.now() - start;

      expect(matched).toBe(false);
      expect(elapsedMs).toBeLessThan(50);
    });
  });

  describe('Cloud Error Envelope & AppError', () => {
    it('should serialize structured CloudErrorResponse with stable error codes', () => {
      const err = new ForbiddenError('Access denied');
      expect(err.code).toBe(ErrorCode.IAM_ACCESS_DENIED);
      expect(err.toCloudError({ requestId: 'req_1', traceId: 'trc_1' })).toEqual({
        error: {
          code: 'IAM_ACCESS_DENIED',
          message: 'Access denied',
          statusCode: 403,
          requestId: 'req_1',
          traceId: 'trc_1',
        },
      });

      const tenantErr = new NotFoundError('Tenant missing', undefined, ErrorCode.TENANT_NOT_FOUND);
      expect(tenantErr.code).toBe(ErrorCode.TENANT_NOT_FOUND);

      const quotaErr = new QuotaExceededError('Storage limit reached', { limitBytes: 1024 });
      expect(quotaErr.statusCode).toBe(429);
      expect(quotaErr.code).toBe(ErrorCode.QUOTA_EXCEEDED);

      const customDataCode = new AppError('Custom', 409, { code: 'CUSTOM_CONFLICT' });
      expect(customDataCode.code).toBe('CUSTOM_CONFLICT');
    });
  });

  describe('ExecutionContext', () => {
    it('should propagate traceId, tenantId, and patch updates across async boundaries', async () => {
      const result = await ExecutionContext.run(
        { requestId: 'req_abc', traceId: 'trc_xyz', tenantId: 'crm' },
        async () => {
          await Promise.resolve();
          ExecutionContext.patch({ actorId: 'usr_123' });
          return ExecutionContext.current();
        }
      );

      expect(result?.requestId).toBe('req_abc');
      expect(result?.traceId).toBe('trc_xyz');
      expect(result?.tenantId).toBe('crm');
      expect(result?.region).toBe('local');
      expect(result?.actorId).toBe('usr_123');
      expect(ExecutionContext.current()).toBeUndefined();
    });
  });

  describe('AesGcmCryptoService (Context Domain Separation)', () => {
    it('should enforce key-derivation context isolation across encrypt/decrypt and encryptSecret/decryptSecret', () => {
      const masterSecret = 'super-secret-master-key-32-chars!!';
      const cryptoSvc = new AesGcmCryptoService(() => masterSecret);

      const ctA = cryptoSvc.encrypt('sensitive-payload', masterSecret, 'tenant-a');
      expect(cryptoSvc.isEncrypted(ctA)).toBe(true);
      expect(cryptoSvc.decrypt(ctA, masterSecret, 'tenant-a')).toBe('sensitive-payload');

      // Cross-context decryption MUST fail
      expect(() => cryptoSvc.decrypt(ctA, masterSecret, 'tenant-b')).toThrow();
      expect(() => cryptoSvc.decrypt(ctA, masterSecret)).toThrow();

      // Vault methods must also propagate context
      const vaultCt = cryptoSvc.encryptSecret('db-password', 'db:tenant-x');
      expect(cryptoSvc.decryptSecret(vaultCt, 'db:tenant-x')).toBe('db-password');
      expect(() => cryptoSvc.decryptSecret(vaultCt, 'db:tenant-y')).toThrow();
    });
  });

  describe('ProjectFileConfigSource', () => {
    it('should load from explicitPath when provided and throw if explicitPath does not exist', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cfg-src-'));
      try {
        const customCfgPath = path.join(tmpDir, 'custom-config.json');
        fs.writeFileSync(
          customCfgPath,
          JSON.stringify({ dataDir: './custom-data', app: 'billing', dev: true }),
          'utf8'
        );

        const src = new ProjectFileConfigSource(tmpDir, customCfgPath);
        const loaded = src.load();
        expect(loaded.app).toBe('billing');
        expect(loaded.dev).toBe(true);
        expect(loaded.dataDir).toBe(path.resolve(tmpDir, './custom-data'));

        const missingSrc = new ProjectFileConfigSource(tmpDir, path.join(tmpDir, 'missing.json'));
        expect(() => missingSrc.load()).toThrow();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('Distributed Kernel Ports (In-Memory Defaults)', () => {
    it('InMemoryLeaseManager should enforce exclusive acquisition, renewal, and release', async () => {
      const leases = new InMemoryLeaseManager();
      const l1 = await leases.acquire('cron:leader', 5000, 'node-1');
      expect(l1).not.toBeNull();
      expect(await leases.isHeld('cron:leader')).toBe(true);

      const l2 = await leases.acquire('cron:leader', 5000, 'node-2');
      expect(l2).toBeNull();

      const renewed = await leases.renew(l1!, 10000);
      expect(renewed).not.toBeNull();
      expect(renewed!.expiresAt).toBeGreaterThanOrEqual(l1!.expiresAt);

      expect(await leases.release(l1!)).toBe(true);
      expect(await leases.isHeld('cron:leader')).toBe(false);
    });

    it('MaintenanceGate should coordinate exclusivity, release leases on failure/reset, and release before unblocking', async () => {
      const leases = new InMemoryLeaseManager();
      const gate1 = new MaintenanceGate({ leaseManager: leases, leaseKey: 'maint:crm' });
      const gate2 = new MaintenanceGate({ leaseManager: leases, leaseKey: 'maint:crm' });

      // 1. Happy path + concurrent conflict
      let releaseAction!: () => void;
      const running = gate1.executeExclusive(
        () =>
          new Promise<string>((resolve) => {
            releaseAction = () => resolve('done');
          })
      );

      await new Promise((r) => setTimeout(r, 15));
      await expect(gate2.executeExclusive(() => 'conflict')).rejects.toThrow(/already in progress/);

      releaseAction();
      expect(await running).toBe('done');
      expect(await leases.isHeld('maint:crm')).toBe(false);

      // 2. Lease is released when action() throws
      await expect(
        gate1.executeExclusive(async () => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');
      expect(await leases.isHeld('maint:crm')).toBe(false);

      // 3. Lease is released when acquireFileLock() fails after lease acquisition
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-gate-lock-'));
      try {
        const lockFilePath = path.join(tmpDir, 'maint.lock');
        // Pre-create lock held by current live PID so acquireFileLock() rejects with ConflictError
        fs.writeFileSync(
          lockFilePath,
          JSON.stringify({ pid: process.pid, token: 'other-owner', timestamp: new Date().toISOString() }),
          'utf8'
        );
        const gateWithFileLock = new MaintenanceGate({
          leaseManager: leases,
          leaseKey: 'maint:filefail',
          lockFilePath,
        });
        await expect(gateWithFileLock.executeExclusive(() => 'never')).rejects.toThrow(/already in progress/);
        expect(await leases.isHeld('maint:filefail')).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // 4. Async lease release completes BEFORE exclusive flag clears (no spurious ConflictError on back-to-back runs)
      let held = false;
      const asyncLeaseManager: ILeaseManager = {
        async acquire(key, ttlMs) {
          if (held) return null;
          held = true;
          return { key, token: 'tok', ownerId: 'test', expiresAt: Date.now() + ttlMs };
        },
        async renew(lease: LeaseHandle, ttlMs: number) {
          return { ...lease, expiresAt: Date.now() + ttlMs };
        },
        async release() {
          await new Promise((r) => setTimeout(r, 25));
          held = false;
          return true;
        },
        async isHeld() {
          return held;
        },
      };
      const asyncGate = new MaintenanceGate({ leaseManager: asyncLeaseManager, leaseKey: 'maint:async' });
      expect(await asyncGate.executeExclusive(() => 'first')).toBe('first');
      expect(await asyncGate.executeExclusive(() => 'second')).toBe('second');

      // 5. reset() releases an active lease
      let finishResetTest!: () => void;
      const p = gate1.executeExclusive(
        () =>
          new Promise<void>((resolve) => {
            finishResetTest = resolve;
          })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(await leases.isHeld('maint:crm')).toBe(true);
      gate1.reset();
      await new Promise((r) => setTimeout(r, 10));
      expect(await leases.isHeld('maint:crm')).toBe(false);
      finishResetTest();
      await p;
    });

    it('InMemoryCacheStore should store, prefix-invalidate, and immediately expire ttlMs <= 0', async () => {
      const cache = new InMemoryCacheStore();
      await cache.set('iam:u1:perms', ['a', 'b']);
      await cache.set('iam:u2:perms', ['c']);
      await cache.set('schema:orders', { id: 'col_1' });

      expect(await cache.get<string[]>('iam:u1:perms')).toEqual(['a', 'b']);
      expect(await cache.deleteByPrefix('iam:')).toBe(2);
      expect(await cache.get('iam:u1:perms')).toBeUndefined();
      expect(await cache.get('schema:orders')).toEqual({ id: 'col_1' });

      // ttlMs <= 0 expires/deletes immediately
      await cache.set('schema:orders', { id: 'col_2' }, 0);
      expect(await cache.get('schema:orders')).toBeUndefined();
      await cache.set('ephemeral', 'val', -50);
      expect(await cache.get('ephemeral')).toBeUndefined();
    });

    it('InMemoryPubSubBus should deliver messages and clean up unsubscribed handlers', async () => {
      const bus = new InMemoryPubSubBus();
      const received: string[] = [];
      const unsub = bus.subscribe<string>('iam:invalidate', (payload) => {
        received.push(payload);
      });

      await bus.publish('iam:invalidate', 'user-1');
      unsub();
      await bus.publish('iam:invalidate', 'user-2');

      expect(received).toEqual(['user-1']);
    });

    it('InMemoryIdempotencyStore should detect replays and payload conflicts', async () => {
      const store = new InMemoryIdempotencyStore();
      expect(await store.tryBegin('tenant:key1', 'hashA', 5000)).toBe('acquired');
      expect(await store.tryBegin('tenant:key1', 'hashA', 5000)).toBe('in_progress');
      expect(await store.tryBegin('tenant:key1', 'hashB', 5000)).toBe('conflict');

      await store.complete('tenant:key1', { requestHash: 'hashA', statusCode: 201, body: { id: '1' } }, 5000);
      expect(await store.tryBegin('tenant:key1', 'hashA', 5000)).toBe('completed');
      const rec = await store.get('tenant:key1');
      expect(rec?.statusCode).toBe(201);
      expect(rec?.body).toEqual({ id: '1' });
    });

    it('InMemoryEventRouter should route CloudEvents 1.0 envelopes by wildcard and treat ? literally', async () => {
      const router = new InMemoryEventRouter();
      const seen: string[] = [];

      router.subscribe('nodestack.datastore.*', (ev) => {
        seen.push(`${ev.type}:${ev.tenantId}`);
      });
      router.subscribe('custom.event?v1', (ev) => {
        seen.push(`literal:${ev.type}`);
      });

      await router.publish({
        specversion: '1.0',
        id: 'evt_01',
        source: 'nrn:ns:datastore:local:crm:collection/orders',
        type: DomainEventTypes.RECORD_CREATED,
        tenantId: 'crm',
        region: 'local',
        time: new Date().toISOString(),
        data: { id: 'rec_1' },
      });

      // '?' must NOT act as regex optional quantifier matching 'custom.evenv1'
      await router.publish({
        specversion: '1.0',
        id: 'evt_02',
        source: 'nrn:ns:datastore:local:crm:collection/orders',
        type: 'custom.evenv1',
        tenantId: 'crm',
        region: 'local',
        time: new Date().toISOString(),
        data: {},
      });

      await router.publish({
        specversion: '1.0',
        id: 'evt_03',
        source: 'nrn:ns:datastore:local:crm:collection/orders',
        type: 'custom.event?v1',
        tenantId: 'crm',
        region: 'local',
        time: new Date().toISOString(),
        data: {},
      });

      expect(seen).toEqual([
        'nodestack.datastore.record.created:crm',
        'literal:custom.event?v1',
      ]);
    });

    it('PipelineInterceptorChain should run pre-mutation hooks and abort on cancel()', async () => {
      const chain = new PipelineInterceptorChain();
      chain.register<{ amount: number }>('record:beforeCreate', 'orders', (ctx) => {
        if (ctx.payload.amount < 0) {
          ctx.cancel('Amount cannot be negative');
        }
      });

      const ok = await chain.execute('record:beforeCreate', 'orders', { amount: 50 });
      expect(ok.isCanceled).toBe(false);

      await expect(
        chain.execute('record:beforeCreate', 'orders', { amount: -10 })
      ).rejects.toThrow('Amount cannot be negative');
    });
  });
});
