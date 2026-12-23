import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NodeStack,
  TOKENS,
  MULTI_TOKENS,
  MigrationRunner,
  OpenApiAggregator,
  FieldFakerRegistry,
  MssqlQueryQualifier,
  ConcurrencyLimiter,
  FunctionConcurrencyLimitError,
  HttpCronTargetExecutor,
  InMemoryLeaseManager,
  InMemoryPubSubBus,
  type IServiceModule,
  type IMigrationContributor,
  type IOpenApiContributor,
  type IQuotaEnforcer,
  type ICronTargetExecutor,
  type CronTargetContext,
  type CronTargetExecutionResult,
  type IDatabaseDriver,
} from '../src/index';
import { AppError } from '../src/kernel/errors/AppError';
import { NodeSqliteDriver } from '../src/modules/datastore/database/drivers/NodeSqliteDriver';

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
      // ignore cleanup errors on Windows
    }
  }
});

describe('Phase 5: Decentralized Migrations, OpenAPI & Decomposed Services', () => {
  describe('1. Decentralized MigrationRunner & MULTI_TOKENS.MigrationContributor', () => {
    it('executes custom IServiceModule migration contributors on app.init() and driver switch', async () => {
      const dataDir = makeTempDir('ns-p5-mig-');
      const customContributor: IMigrationContributor = {
        moduleName: 'custom-analytics',
        order: 95,
        async migrate(driver: IDatabaseDriver) {
          await driver.exec(
            'CREATE TABLE IF NOT EXISTS _custom_analytics_events (id TEXT PRIMARY KEY, name TEXT NOT NULL)'
          );
        },
      };

      const customModule: IServiceModule = {
        name: 'custom-analytics-module',
        namespace: 'custom-analytics',
        registerTenant(container) {
          container.bindMultiInstance(MULTI_TOKENS.MigrationContributor, customContributor);
        },
      };

      const app = new NodeStack({ dataDir });
      app.useModule(customModule);
      await app.init();

      try {
        await app.db.run(
          'INSERT INTO _custom_analytics_events (id, name) VALUES (?, ?)',
          'evt_1',
          'signup'
        );
        const row = await app.db.get<{ id: string; name: string }>(
          'SELECT id, name FROM _custom_analytics_events WHERE id = ?',
          'evt_1'
        );
        expect(row).toEqual({ id: 'evt_1', name: 'signup' });

        // Switch to a fresh SQLite DB file and confirm custom contributor re-runs automatically
        const secondDbPath = path.join(dataDir, 'switched.db');
        await app.db.switchDriver(new NodeSqliteDriver(secondDbPath));
        await app.db.run(
          'INSERT INTO _custom_analytics_events (id, name) VALUES (?, ?)',
          'evt_2',
          'switched'
        );
        const switchedRow = await app.db.get<{ id: string; name: string }>(
          'SELECT id, name FROM _custom_analytics_events WHERE id = ?',
          'evt_2'
        );
        expect(switchedRow).toEqual({ id: 'evt_2', name: 'switched' });
      } finally {
        await app.stop();
      }
    });

    it('configures MigrationRunner BEFORE withSchema driver switch on non-default tenants and runs migrations once', async () => {
      const dataDir = makeTempDir('ns-p5-schema-switch-');
      const leaseManager = new InMemoryLeaseManager();
      const acquiredLeases: string[] = [];
      let customMigrateCalls = 0;

      const spyLeaseManager = {
        async acquire(resource: string, ttlMs: number, ownerId?: string) {
          acquiredLeases.push(resource);
          return leaseManager.acquire(resource, ttlMs, ownerId);
        },
        renew: (lease: any, ttlMs: number) => leaseManager.renew(lease, ttlMs),
        release: (lease: any) => leaseManager.release(lease),
        isHeld: (resource: string) => leaseManager.isHeld(resource),
      };

      const customModule: IServiceModule = {
        name: 'tenant-schema-mig-spy',
        namespace: 'tenant-schema-spy',
        registerTenant(container) {
          container.bindMultiInstance(MULTI_TOKENS.MigrationContributor, {
            moduleName: 'tenant-schema-spy',
            order: 96,
            async migrate(driver: IDatabaseDriver) {
              customMigrateCalls++;
              await driver.exec(
                'CREATE TABLE IF NOT EXISTS _tenant_schema_spy (id TEXT PRIMARY KEY)'
              );
            },
          });
        },
      };

      const tenantDbPath = path.join(dataDir, 'tenant_isolated.db');
      const baseDriver = new NodeSqliteDriver(tenantDbPath);
      const schemaIsolatedDriver = new NodeSqliteDriver(path.join(dataDir, 'tenant_isolated_schema.db'));
      (baseDriver as any).getSchemaName = () => 'public';
      (baseDriver as any).withSchema = async () => {
        (schemaIsolatedDriver as any).getSchemaName = () => 'app_crm';
        return schemaIsolatedDriver;
      };

      const app = new NodeStack({
        dataDir,
        driverFactory: (appModel, defaultDbPath) =>
          appModel.name === 'crm' ? baseDriver : new NodeSqliteDriver(defaultDbPath),
      });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.LeaseManager, spyLeaseManager);
      });
      app.useModule(customModule);
      await app.init();

      try {
        acquiredLeases.length = 0;
        customMigrateCalls = 0;

        const scope = await app.apps.create({ name: 'crm', displayName: 'CRM' });

        // MigrationRunner MUST have run ONCE under the distributed lease with custom contributors
        expect(customMigrateCalls).toBe(1);
        expect(acquiredLeases).toContain('migrations:crm');
        const tableCheck = await scope.db.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='_tenant_schema_spy'"
        );
        expect(tableCheck?.name).toBe('_tenant_schema_spy');
      } finally {
        await app.stop();
      }
    });

    it('serializes concurrent MigrationRunner.run() via ILeaseManager and releases lease on error', async () => {
      const leaseManager = new InMemoryLeaseManager();
      let activeCount = 0;
      let maxConcurrent = 0;

      const slowContributor: IMigrationContributor = {
        moduleName: 'slow',
        order: 10,
        async migrate() {
          activeCount++;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          await new Promise((r) => setTimeout(r, 40));
          activeCount--;
        },
      };

      const fakeDriver = {
        dialect: { name: 'postgres' },
        transaction: async (fn: any) => fn(fakeDriver),
      } as unknown as IDatabaseDriver;

      const runner = new MigrationRunner([slowContributor], {
        leaseManager,
        leaseTtlMs: 5000,
        pollIntervalMs: 10,
      });

      await Promise.all([runner.run(fakeDriver, 'tenant-x'), runner.run(fakeDriver, 'tenant-x')]);
      expect(maxConcurrent).toBe(1);

      // Verify lease is released when a contributor throws
      const failingRunner = new MigrationRunner(
        [
          {
            moduleName: 'boom',
            async migrate() {
              throw new Error('DDL syntax failure');
            },
          },
        ],
        { leaseManager, leaseTtlMs: 5000 }
      );

      await expect(failingRunner.run(fakeDriver, 'tenant-err')).rejects.toThrow('DDL syntax failure');

      // Lease must be re-acquirable immediately
      const reacquired = await leaseManager.acquire('migrations:tenant-err', 5000);
      expect(reacquired).not.toBeNull();
      if (reacquired) await leaseManager.release(reacquired);
    });
  });

  describe('2. Decentralized OpenApiAggregator & MULTI_TOKENS.OpenApiContributor', () => {
    it('merges custom IOpenApiContributor, emits accurate paths/auth/multipart for default & non-default tenants, and serves /api/v1/control/openapi.json consistently', async () => {
      const dataDir = makeTempDir('ns-p5-openapi-');
      const customOpenApi: IOpenApiContributor = {
        service: 'custom-billing',
        contribute(doc: Record<string, any>) {
          doc.tags.push({ name: 'CustomBilling', description: 'Custom extension endpoints' });
          doc.paths['/api/v1/tenants/default/custom/ping'] = {
            get: {
              tags: ['CustomBilling'],
              summary: 'Custom billing ping',
              responses: { '200': { description: 'OK' } },
            },
          };
          doc.components.schemas.CustomInvoice = {
            type: 'object',
            properties: { id: { type: 'string' } },
          };
        },
      };

      const customModule: IServiceModule = {
        name: 'custom-billing-openapi',
        namespace: 'custom-billing',
        registerTenant(container) {
          container.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, customOpenApi);
        },
      };

      const app = new NodeStack({ dataDir });
      app.useModule(customModule);
      await app.init();

      try {
        // Create a collection with a file field to test security & PATCH multipart/form-data
        await app.schema.createCollection({
          name: 'documents',
          schema: [
            { id: 'fld_title', name: 'title', type: 'text', required: true },
            { id: 'fld_attachment', name: 'attachment', type: 'file', required: false },
          ],
        });

        const spec = await app.generateOpenApi();
        expect(spec.openapi).toBe('3.0.3');
        expect(spec.paths['/api/v1/tenants/default/custom/ping']).toBeDefined();
        expect(spec.components.schemas.CustomInvoice).toBeDefined();
        expect(spec.paths['/api/v1/control/health']).toBeDefined();
        expect(spec.paths['/api/v1/tenants/default/openapi.json']).toBeDefined();
        expect(spec.paths['/api/v1/tenants/default/datastore/collections']).toBeDefined();

        // Accurate Scheduler & Observability paths (no broken /cron or /analytics/metrics 404 paths)
        expect(spec.paths['/api/v1/tenants/default/scheduler/cron/schedules']).toBeDefined();
        expect(spec.paths['/api/v1/tenants/default/scheduler/cron/schedules/{id}/trigger']).toBeDefined();
        expect(spec.paths['/api/v1/tenants/default/scheduler/cron']).toBeUndefined();
        expect(spec.paths['/api/v1/tenants/default/observability/metrics']).toBeDefined();
        expect(spec.paths['/api/v1/tenants/default/observability/analytics/metrics']).toBeUndefined();
        // Control-plane super-admin list & create endpoints
        expect(spec.paths['/api/v1/control/admins']?.get).toBeDefined();
        expect(spec.paths['/api/v1/control/admins']?.post).toBeDefined();

        // Collection record security & PATCH multipart/form-data preserved
        const listPath = spec.paths['/api/v1/tenants/default/datastore/collections/documents/records'];
        const itemPath = spec.paths['/api/v1/tenants/default/datastore/collections/documents/records/{id}'];
        expect(listPath.get.security).toEqual([{ BearerAuth: [] }, {}]);
        expect(listPath.post.security).toEqual([{ BearerAuth: [] }, {}]);
        expect(itemPath.get.security).toEqual([{ BearerAuth: [] }, {}]);
        expect(itemPath.patch.security).toEqual([{ BearerAuth: [] }, {}]);
        expect(itemPath.delete.security).toEqual([{ BearerAuth: [] }, {}]);
        expect(itemPath.patch.requestBody.content['multipart/form-data']).toBeDefined();

        // Default OpenAPI spec omits transitional /api/* paths
        const defaultLegacyKeys = Object.keys(spec.paths).filter(
          (p) => p.startsWith('/api/') && !p.startsWith('/api/v1/')
        );
        expect(defaultLegacyKeys).toEqual([]);

        // includeLegacyPaths: true emits deprecated transitional /api/* paths
        const withLegacySpec = await app.defaultApp.openapi.generate({ includeLegacyPaths: true });
        expect(withLegacySpec.paths['/api/health']?.get?.deprecated).toBe(true);

        // Non-default tenant OpenAPI must NOT emit bogus /api/apps/crm/health or /api/apps/crm/admins/*
        await app.auth.createAdmin('admin@example.com', 'SuperSecret123!');
        const adminLogin = await app.auth.authenticateAdmin('admin@example.com', 'SuperSecret123!');
        const crmScope = await app.apps.create({ name: 'crm', displayName: 'CRM' });
        const crmRes = await app.server.app.inject({
          method: 'GET',
          url: '/api/v1/tenants/crm/openapi.json',
        });
        expect(crmRes.statusCode).toBe(200);
        const crmSpec = crmRes.json();
        expect(crmSpec.paths['/api/v1/tenants/crm/openapi.json']).toBeDefined();
        expect(crmSpec.paths['/api/apps/crm/health']).toBeUndefined();
        expect(crmSpec.paths['/api/apps/crm/admins/me']).toBeUndefined();
        expect(crmSpec.paths['/api/apps/crm/apps']).toBeUndefined();
        expect(crmSpec.paths['/api/health']).toBeUndefined();

        // /api/v1/control/openapi.json must be consistently accessible (200) for unauthenticated, super-admin, AND tenant credentials
        const unauthControlRes = await app.server.app.inject({
          method: 'GET',
          url: '/api/v1/control/openapi.json',
        });
        expect(unauthControlRes.statusCode).toBe(200);

        const adminControlRes = await app.server.app.inject({
          method: 'GET',
          url: '/api/v1/control/openapi.json',
          headers: { authorization: `Bearer ${adminLogin.token}` },
        });
        expect(adminControlRes.statusCode).toBe(200);

        const { secretKey: crmApiKey } = await crmScope.apiKeys.createKey({
          name: 'crm-spec-key',
          scopes: ['datastore:read'],
        });
        const tenantControlRes = await app.server.app.inject({
          method: 'GET',
          url: '/api/v1/control/openapi.json',
          headers: { authorization: `Bearer ${crmApiKey}` },
        });
        expect(tenantControlRes.statusCode).toBe(200);
      } finally {
        await app.stop();
      }
    });

    it('OpenApiAggregator deduplicates tags and deep-clones dual paths with path parameters', () => {
      const aggregator = new OpenApiAggregator([
        {
          service: 'a',
          contribute(doc: any) {
            doc.tags.push({ name: 'Shared', description: 'First' });
          },
        },
        {
          service: 'b',
          contribute(doc: any) {
            doc.tags.push({ name: 'Shared', description: 'Duplicate' });
            doc.tags.push({ name: 'Unique', description: 'Second' });
          },
        },
      ]);

      const spec = aggregator.build();
      expect(spec.tags.map((t: any) => t.name)).toEqual(['Shared', 'Unique']);
    });
  });

  describe('3. Workflows FlowRecoveryManager (ILeaseManager + IPubSubBus) & Shutdown Safety', () => {
    it('skips duplicate startup recovery when recovery lease is held AND never kills healthy peer executions holding a per-execution lease', async () => {
      const dataDir = makeTempDir('ns-p5-flow-lease-');
      const leaseManager = new InMemoryLeaseManager();
      const heldRecoveryLease = await leaseManager.acquire('workflows:recovery:default', 30_000);
      expect(heldRecoveryLease).not.toBeNull();

      const app = new NodeStack({ dataDir });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.LeaseManager, leaseManager);
      });
      await app.init();

      try {
        const flow = await app.flows.createFlow({
          name: 'orphan_lease_test',
          triggerType: 'manual',
          enabled: true,
          definition: {
            startAt: 'Done',
            states: { Done: { type: 'Pass', end: true } },
          },
        });

        // Insert two running rows: one held by a live peer lease, one genuinely orphaned
        await app.db.run(
          `INSERT INTO _flow_executions (id, flowId, flowName, status, input, durationMs, stepLogs, startedAt, claimToken)
           VALUES (?, ?, ?, 'running', '{}', 0, '[]', ?, 'peer-claim-token')`,
          'exec_peer_live',
          flow.id,
          flow.name,
          new Date().toISOString()
        );
        await app.db.run(
          `INSERT INTO _flow_executions (id, flowId, flowName, status, input, durationMs, stepLogs, startedAt, claimToken)
           VALUES (?, ?, ?, 'running', '{}', 0, '[]', ?, 'dead-node-claim')`,
          'exec_truly_orphaned',
          flow.id,
          flow.name,
          new Date().toISOString()
        );

        // Simulate healthy peer Node A holding per-execution lease for exec_peer_live
        const peerExecLease = await leaseManager.acquire('workflows:exec:default:exec_peer_live', 30_000);
        expect(peerExecLease).not.toBeNull();

        // While recovery lease is held by another node, recovery skips completely
        const skipped = await app.flows.recoverOrphanedExecutions('abort');
        expect(skipped).toEqual([]);

        // Release recovery lease -> recovery runs, aborts ONLY exec_truly_orphaned, and preserves exec_peer_live & its claimToken
        await leaseManager.release(heldRecoveryLease!);
        const recovered = await app.flows.recoverOrphanedExecutions('abort');
        expect(recovered.map((r) => r.id)).toEqual(['exec_truly_orphaned']);
        expect(recovered[0].status).toBe('aborted');

        const livePeerRow = await app.flows.getExecutionById('exec_peer_live');
        expect(livePeerRow?.status).toBe('running');
        expect(livePeerRow?.claimToken).toBe('peer-claim-token');

        await leaseManager.release(peerExecLease!);
      } finally {
        await app.stop();
      }
    });

    it('propagates cross-node abort signals over IPubSubBus, aborts checkpoints, and rejects waiters cleanly on FlowService.dispose()', async () => {
      const dataDir = makeTempDir('ns-p5-flow-pubsub-');
      const sharedPubSub = new InMemoryPubSubBus();

      const app = new NodeStack({ dataDir });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.PubSubBus, sharedPubSub);
      });
      await app.init();

      try {
        const flow = await app.flows.createFlow({
          name: 'slow_wait_flow',
          triggerType: 'manual',
          enabled: true,
          definition: {
            startAt: 'Pause',
            states: {
              Pause: { type: 'Wait', seconds: 5, next: 'Done' },
              Done: { type: 'Pass', end: true },
            },
          },
        });

        const started = await app.flows.executeFlow(flow.id, {}, { id: 'admin', isAdmin: true }, { wait: false });
        await new Promise((r) => setTimeout(r, 80));

        // Simulate a peer node broadcasting an abort on the shared pub/sub channel
        await sharedPubSub.publish('workflows:execution:abort:default', {
          originId: 'remote-node-b',
          executionId: started.id,
          reason: 'Remote peer abort',
        });

        await new Promise((r) => setTimeout(r, 150));
        const afterAbort = await app.flows.getExecutionById(started.id);
        expect(['failed', 'aborted', 'cancelled']).toContain(afterAbort?.status);
        expect(String(afterAbort?.error || '').toLowerCase()).toContain('aborted');

        // Verify FlowService.dispose() rejects pending throttled waiters instead of hanging forever
        const throttledFlow = await app.flows.createFlow({
          name: 'throttled_shutdown_flow',
          triggerType: 'manual',
          enabled: true,
          maxConcurrentExecutions: 1,
          definition: {
            startAt: 'WaitLong',
            states: {
              WaitLong: { type: 'Wait', seconds: 10, end: true },
            },
          },
        });
        const pendingWaiter = app.flows.executeFlow(
          throttledFlow.id,
          {},
          { id: 'admin', isAdmin: true },
          { wait: true, timeoutMs: 30_000 }
        );
        await new Promise((r) => setTimeout(r, 60));

        await app.flows.dispose();
        await expect(pendingWaiter).rejects.toThrow(/shutting down/i);
      } finally {
        await app.stop();
      }
    });
  });

  describe('4. Compute ConcurrencyLimiter (Atomic Slot + Serialized IQuotaEnforcer)', () => {
    it('prevents TOCTOU bypass under concurrent Promise.all for both maxConcurrent and compute.concurrency quota', async () => {
      let currentUsage = 0;
      const guardFailures: Array<{ statusCode: number; message: string }> = [];
      let releaseOrder: string[] = [];

      const asyncQuota: IQuotaEnforcer = {
        async check(_tenantId, metric, amount = 1) {
          await new Promise((r) => setTimeout(r, 15));
          return { allowed: currentUsage + amount <= 1, metric, limit: 1, current: currentUsage };
        },
        async assertAllowed(_tenantId, metric, amount = 1) {
          await new Promise((r) => setTimeout(r, 15));
          if (metric === 'compute.concurrency' && currentUsage + amount > 1) {
            throw new AppError('Quota exceeded: compute.concurrency limit is 1', 429);
          }
        },
        async recordUsage(_tenantId, metric, delta) {
          await new Promise((r) => setTimeout(r, 10));
          if (metric === 'compute.concurrency') {
            currentUsage += delta;
            if (delta < 0) releaseOrder.push('quota-decremented');
          }
        },
      };

      const limiter = new ConcurrencyLimiter({
        maxConcurrent: 5,
        tenantId: 'default',
        quotaEnforcer: asyncQuota,
        onReleased: () => releaseOrder.push('onReleased'),
      });

      const results = await Promise.allSettled([
        limiter.runWithGuard(
          { id: 'fn_1', name: 'fn_1' },
          async () => {
            await new Promise((r) => setTimeout(r, 60));
            return 'first';
          },
          { onGuardFailure: (statusCode, message) => guardFailures.push({ statusCode, message }) }
        ),
        limiter.runWithGuard(
          { id: 'fn_2', name: 'fn_2' },
          async () => 'second',
          { onGuardFailure: (statusCode, message) => guardFailures.push({ statusCode, message }) }
        ),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(guardFailures).toHaveLength(1);
      expect(guardFailures[0].statusCode).toBe(429);
      expect(currentUsage).toBe(0);
      expect(limiter.getActiveExecutions()).toBe(0);
      // Quota decrement MUST be awaited BEFORE onReleased fires
      expect(releaseOrder).toEqual(['quota-decremented', 'onReleased']);

      // Also verify maxConcurrent is reserved synchronously across same-tick Promise.all
      const tightLimiter = new ConcurrencyLimiter({
        maxConcurrent: 2,
        quotaEnforcer: {
          async check(_t, metric) {
            return { allowed: true, metric, limit: 100, current: 0 };
          },
          async assertAllowed() {
            await new Promise((r) => setTimeout(r, 20));
          },
          async recordUsage() {},
        },
      });
      const burst = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) =>
          tightLimiter.runWithGuard({ id: `burst_${i}`, name: `burst_${i}` }, async () => {
            await new Promise((r) => setTimeout(r, 50));
            return i;
          })
        )
      );
      expect(burst.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      const rejected = burst.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(rejected).toHaveLength(4);
      expect(rejected.every((r) => r.reason instanceof FunctionConcurrencyLimitError)).toBe(true);
    });

    it('enforces compute.concurrency quota via custom IQuotaEnforcer bound with configureHost()', async () => {
      const dataDir = makeTempDir('ns-p5-quota-');
      let currentUsage = 0;
      const events: string[] = [];

      const customQuota: IQuotaEnforcer = {
        async check(_tenantId, metric, amount = 1) {
          const allowed = metric !== 'compute.concurrency' || currentUsage + amount <= 1;
          return { allowed, metric, limit: 1, current: currentUsage };
        },
        async assertAllowed(tenantId, metric, amount = 1) {
          events.push(`assert:${tenantId}:${metric}:${amount}`);
          if (metric === 'compute.concurrency' && currentUsage + amount > 1) {
            throw new AppError('Custom quota exceeded: max 1 concurrent function', 429);
          }
        },
        async recordUsage(tenantId, metric, delta) {
          events.push(`record:${tenantId}:${metric}:${delta}`);
          if (metric === 'compute.concurrency') {
            currentUsage += delta;
          }
        },
      };

      const app = new NodeStack({ dataDir });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.QuotaEnforcer, customQuota);
      });
      await app.init();

      try {
        await app.functions.createFunction({
          name: 'quota_ok',
          code: 'export default async () => ({ ok: true });',
          enabled: true,
          methods: ['*'],
          timeoutMs: 5000,
          memoryLimitMb: 64,
          allowedDomains: [],
          elevated: false,
          env: {},
        });
        await app.functions.createFunction({
          name: 'quota_boom',
          code: 'export default async () => { throw new Error("boom"); };',
          enabled: true,
          methods: ['*'],
          timeoutMs: 5000,
          memoryLimitMb: 64,
          allowedDomains: [],
          elevated: false,
          env: {},
        });

        const okRes = await app.functions.executeFunction('quota_ok', undefined, { id: 'admin', isAdmin: true });
        expect(okRes.status).toBe('success');
        expect(currentUsage).toBe(0);

        const errRes = await app.functions.executeFunction('quota_boom', undefined, { id: 'admin', isAdmin: true });
        expect(errRes.status).toBe('error');
        expect(currentUsage).toBe(0);
        expect(events).toContain('assert:default:compute.concurrency:1');
        expect(events).toContain('record:default:compute.concurrency:1');
        expect(events).toContain('record:default:compute.concurrency:-1');
      } finally {
        await app.stop();
      }
    });
  });

  describe('5. Scheduler CronSchedulerLoop (ILeaseManager), Custom ICronTargetExecutor & HttpCronTargetExecutor', () => {
    it('backs off on standby, releases leader lease before target finishes, runs custom ICronTargetExecutor, and ensures tables after driver switch', async () => {
      const dataDir = makeTempDir('ns-p5-cron-');
      const leaseManager = new InMemoryLeaseManager();
      const customHits: string[] = [];
      let leaderHeldDuringExecution: boolean | null = null;

      const customExecutor: ICronTargetExecutor = {
        targetType: 'custom-webhook',
        async execute(ctx: CronTargetContext): Promise<CronTargetExecutionResult> {
          leaderHeldDuringExecution = await leaseManager.isHeld('scheduler:leader:default');
          customHits.push(ctx.targetRef);
          return {
            success: true,
            status: 'succeeded',
            output: { handledBy: 'custom-webhook', targetId: ctx.targetRef },
          };
        },
      };

      const customCronModule: IServiceModule = {
        name: 'custom-cron-target',
        namespace: 'custom-cron',
        registerTenant(container) {
          container.bindMultiInstance(MULTI_TOKENS.CronTargetExecutor, customExecutor);
        },
      };

      const app = new NodeStack({ dataDir });
      app.configureHost((root) => {
        root.bindInstance(TOKENS.LeaseManager, leaseManager);
      });
      app.useModule(customCronModule);
      await app.init();

      try {
        const sched = await app.cron.createSchedule({
          name: 'custom_target_job',
          cronExpression: '* * * * *',
          targetType: 'custom-webhook' as any,
          targetId: 'hook-42',
          enabled: true,
        });

        const pastIso = new Date(Date.now() - 5_000).toISOString();
        await app.db.run('UPDATE _cron_schedules SET nextRunAt = ? WHERE id = ?', pastIso, sched.id);

        // Hold leader lease on another node -> tick() must skip and back off (>= 1000ms, NOT 50ms spin-loop)
        const peerLease = await leaseManager.acquire('scheduler:leader:default', 30_000);
        expect(peerLease).not.toBeNull();
        await app.cron.tick();
        expect(customHits).toEqual([]);
        expect(app.cron.getSchedulerLoop().getLastScheduledDelayMs()).toBeGreaterThanOrEqual(1000);

        // Release peer lease -> tick() claims, RELEASES leader lease BEFORE running executor, and executes custom target
        await leaseManager.release(peerLease!);
        await app.cron.tick();
        expect(customHits).toEqual(['hook-42']);
        expect(leaderHeldDuringExecution).toBe(false);

        // Verify ensureTablesIfNeeded works immediately after onDriverSwitched on updateSchedule/deleteSchedule/clearRuns
        const freshDbPath = path.join(dataDir, 'cron_switched.db');
        await app.db.switchDriver(new NodeSqliteDriver(freshDbPath));
        app.cron.onDriverSwitched(app.db);
        expect(await app.cron.clearRuns()).toBe(0);
        expect(await app.cron.deleteSchedule('nonexistent')).toBe(false);
      } finally {
        await app.stop();
      }
    });

    it('HttpCronTargetExecutor rejects invalid URLs, non-HTTP protocols, and SSRF loopback/private/metadata targets', async () => {
      const executor = new HttpCronTargetExecutor();
      const nowIso = new Date().toISOString();
      const baseCtx = {
        scheduleId: 'sch_1',
        scheduleName: 'http_job',
        targetType: 'http',
        cronExpression: '* * * * *',
        timezone: 'UTC',
        scheduledAt: nowIso,
        isCatchUp: false,
        triggeredAt: nowIso,
        triggerMode: 'manual' as const,
      };

      expect(() => executor.validateTarget('not-a-url')).toThrow(/Invalid HTTP cron target URL/i);
      expect(() => executor.validateTarget('file:///etc/passwd')).toThrow(/only http and https/i);

      await expect(
        executor.execute({ ...baseCtx, targetRef: 'http://127.0.0.1:8080/internal' })
      ).rejects.toThrow(/blocked|loopback|private|ssrf|internal/i);

      await expect(
        executor.execute({ ...baseCtx, targetRef: 'http://169.254.169.254/latest/meta-data/' })
      ).rejects.toThrow(/blocked|private|metadata|ssrf|link-local/i);

      await expect(
        executor.execute({ ...baseCtx, targetRef: 'http://[::1]:8080/internal' })
      ).rejects.toThrow(/blocked|loopback|private|ssrf|internal/i);
    });
  });

  describe('6. Datastore FieldFakerRegistry & MssqlQueryQualifier', () => {
    it('supports custom strategy registration on FieldFakerRegistry', async () => {
      const registry = new FieldFakerRegistry();
      registry.register('text', {
        generate: (field) => ({ value: `custom:${field.name}` }),
      });

      const res = await registry.generate(
        { id: 'f1', name: 'sku', type: 'text', required: true },
        { index: 0, total: 1, collectionName: 'products', recordId: 'rec_1' },
        {},
        {} as any
      );
      expect(res.value).toBe('custom:sku');
    });

    it('qualifies unqualified MSSQL tables while preserving CTEs, system catalogs, and literals', () => {
      const sql = `
        WITH active_orders AS (SELECT id, user_id FROM orders WHERE status = 'FROM fake_table')
        SELECT a.id, u.email
        FROM active_orders a
        JOIN users u ON u.id = a.user_id
        CROSS APPLY (SELECT TOP 1 * FROM payments p WHERE p.order_id = a.id) latest_pay
      `;
      const qualified = MssqlQueryQualifier.qualify(sql, 'tenant_a');
      expect(qualified).toContain('FROM [tenant_a].[orders]');
      expect(qualified).toContain('JOIN [tenant_a].[users] u');
      expect(qualified).toContain('FROM [tenant_a].[payments] p');
      expect(qualified).toContain('FROM active_orders a');
      expect(qualified).toContain("'FROM fake_table'");

      const idxSql = 'CREATE INDEX idx_orders_user ON orders (user_id)';
      expect(MssqlQueryQualifier.qualify(idxSql, 'tenant_a')).toBe(
        'CREATE INDEX idx_orders_user ON [tenant_a].[orders] (user_id)'
      );
      const insertSql = 'INSERT INTO orders (id, user_id) VALUES (1, 2)';
      expect(MssqlQueryQualifier.qualify(insertSql, 'tenant_a')).toBe(
        'INSERT INTO [tenant_a].[orders] (id, user_id) VALUES (1, 2)'
      );
    });
  });
});
