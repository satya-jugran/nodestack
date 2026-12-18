import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  NodeStack,
  TOKENS,
  MULTI_TOKENS,
  ConfigQuotaEnforcer,
  ErrorCode,
  InMemoryLeaseManager,
  InMemoryCacheStore,
  InMemoryPubSubBus,
  type ICacheStore,
  type IPubSubBus,
  type ILeaseManager,
  type IServiceModule,
  type ILifecycleParticipant,
  type IPermissionContributor,
  type IPolicyEvaluator,
} from '../src';

describe('Hierarchical DI, Service Modules, RuntimeRole & Multi-Org Tenants (Phase 3)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-di-phase3-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports configureHost() overrides before init() and rejects mutations after init()', async () => {
    const acquiredKeys: string[] = [];
    const baseLease = new InMemoryLeaseManager();
    const spyLease: ILeaseManager = {
      acquire: async (key, ttl, owner) => {
        acquiredKeys.push(key);
        return baseLease.acquire(key, ttl, owner);
      },
      renew: (lease, ttl) => baseLease.renew(lease, ttl),
      release: (lease) => baseLease.release(lease),
      isHeld: (key) => baseLease.isHeld(key),
    };

    const customQuota = new ConfigQuotaEnforcer({
      defaults: { 'records.count': 5 },
      tenants: { vip: { 'records.count': 100 } },
    });

    const cacheSetKeys: string[] = [];
    const baseCache = new InMemoryCacheStore();
    const spyCache: ICacheStore = {
      get: (k) => baseCache.get(k),
      set: (k, v, ttl) => {
        cacheSetKeys.push(k);
        return baseCache.set(k, v, ttl);
      },
      delete: (k) => baseCache.delete(k),
      deleteByPrefix: (p) => baseCache.deleteByPrefix(p),
      clear: () => baseCache.clear(),
    };

    const publishedChannels: string[] = [];
    const subscribedChannels: string[] = [];
    const basePubSub = new InMemoryPubSubBus();
    const spyPubSub: IPubSubBus = {
      publish: (ch, payload) => {
        publishedChannels.push(ch);
        return basePubSub.publish(ch, payload);
      },
      subscribe: (ch, handler) => {
        subscribedChannels.push(ch);
        return basePubSub.subscribe(ch, handler);
      },
    };

    const app = new NodeStack({ dataDir: tmpDir });
    app.configureHost((root) => {
      root.bindInstance(TOKENS.LeaseManager, spyLease);
      root.bindInstance(TOKENS.QuotaEnforcer, customQuota);
      root.bindInstance(TOKENS.CacheStore, spyCache);
      root.bindInstance(TOKENS.PubSubBus, spyPubSub);
    });

    await app.init();

    // Host container exposes swapped services
    expect(app.container.get(TOKENS.LeaseManager)).toBe(spyLease);
    expect(app.container.get(TOKENS.QuotaEnforcer)).toBe(customQuota);
    expect(app.container.get(TOKENS.CacheStore)).toBe(spyCache);
    expect(app.container.get(TOKENS.PubSubBus)).toBe(spyPubSub);

    // Default tenant MaintenanceGate dynamically delegates to swapped ILeaseManager
    await app.defaultApp.maintenanceGate.executeExclusive(async () => 'ok');
    expect(acquiredKeys).toContain('maintenance:default');

    // Default tenant IAM services dynamically use swapped ICacheStore & IPubSubBus
    expect(subscribedChannels).toContain('iam:policy:invalidate:default');
    expect(subscribedChannels).toContain('iam:session:revoked:default');
    await app.defaultApp.authz.setResourceAccess('app', '*', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['admin'] }],
    });
    expect(cacheSetKeys).toContain('iam:resource_access:default');
    expect(publishedChannels).toContain('iam:policy:invalidate:default');

    // Core tokens are now sealed; post-init configureHost/configureTenant/useModule throw
    expect(app.container.isLocked(TOKENS.DatabaseService)).toBe(true);
    expect(app.defaultApp.container.isLocked(TOKENS.DatabaseService)).toBe(true);
    expect(() => app.configureHost(() => {})).toThrow(/after NodeStack\.init\(\)/);
    expect(() => app.configureTenant(() => {})).toThrow(/after NodeStack\.init\(\)/);
    expect(() => app.useModule({ name: 'late', namespace: 'late' })).toThrow(/after NodeStack\.init\(\)/);

    // Verify clean shutdown runs SQLite WAL checkpoint while driver is still open and closes once
    let checkpointWhileOpen = false;
    let closeCount = 0;
    const origCheckpoint = app.defaultApp.db.checkpoint.bind(app.defaultApp.db);
    const origClose = app.defaultApp.db.close.bind(app.defaultApp.db);
    app.defaultApp.db.checkpoint = async () => {
      if (app.defaultApp.db.getDriver().isOpen()) {
        checkpointWhileOpen = true;
      }
      return origCheckpoint();
    };
    app.defaultApp.db.close = async () => {
      closeCount++;
      return origClose();
    };

    await app.close();
    expect(checkpointWhileOpen).toBe(true);
    expect(closeCount).toBe(1);
  });

  it('supports configureTenant() decorating TOKENS.PolicyEvaluator for default and dynamically created tenants', async () => {
    const decoratedTenants: string[] = [];

    const app = new NodeStack({
      dataDir: tmpDir,
      configureTenant: (tenant, tenantModel) => {
        tenant.decorate<IPolicyEvaluator>(TOKENS.PolicyEvaluator, (inner) => ({
          ...inner,
          evaluatePolicy: async (req) => {
            decoratedTenants.push(tenantModel.name);
            const decision = await inner.evaluatePolicy!(req);
            return {
              ...decision,
              reason: `[decorated:${tenantModel.name}] ${decision.reason}`,
            };
          },
        }));
      },
    });

    await app.init();

    const defaultDecision = await app.defaultApp.policyEvaluator.evaluatePolicy!({
      action: 'datastore:list',
      resource: 'nrn:ns:datastore:local:default:collection/orders',
      principal: { type: 'anonymous' },
    });
    expect(defaultDecision.reason).toContain('[decorated:default]');

    const crmScope = await app.apps.create({ name: 'crm', displayName: 'CRM' });
    const crmDecision = await crmScope.policyEvaluator.evaluatePolicy!({
      action: 'datastore:list',
      resource: 'nrn:ns:datastore:local:crm:collection/orders',
      principal: { type: 'anonymous' },
    });
    expect(crmDecision.reason).toContain('[decorated:crm]');
    expect(decoratedTenants).toEqual(['default', 'crm']);

    await app.close();
  });

  it('registers custom IServiceModule with PermissionContributor and isolated host/tenant ILifecycleParticipants', async () => {
    const lifecycleLog: string[] = [];

    const billingPermissionContributor: IPermissionContributor = {
      service: 'billing',
      getPermissionDefinitions: () => [
        {
          service: 'billing',
          resourceType: 'invoice',
          actions: ['read', 'pay'],
        },
      ],
    };

    const customModule: IServiceModule = {
      name: 'billing-extension',
      namespace: 'billing',
      registerHost(root) {
        const hostParticipant: ILifecycleParticipant = {
          name: 'billing-host',
          init: () => {
            lifecycleLog.push('host:init');
          },
          start: () => {
            lifecycleLog.push('host:start');
          },
          stop: () => {
            lifecycleLog.push('host:stop');
          },
          dispose: () => {
            lifecycleLog.push('host:dispose');
          },
        };
        root.bindMultiInstance(MULTI_TOKENS.LifecycleParticipant, hostParticipant);
      },
      registerTenant(tenant) {
        const tenantCtx = tenant.get<{ getApp: () => { name: string } }>(TOKENS.TenantContext);
        const tenantName = tenantCtx.getApp().name;
        tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, billingPermissionContributor);
        const tenantParticipant: ILifecycleParticipant = {
          name: `billing-tenant:${tenantName}`,
          init: () => {
            lifecycleLog.push(`tenant:${tenantName}:init`);
          },
          start: () => {
            lifecycleLog.push(`tenant:${tenantName}:start`);
          },
          stop: () => {
            lifecycleLog.push(`tenant:${tenantName}:stop`);
          },
          dispose: () => {
            lifecycleLog.push(`tenant:${tenantName}:dispose`);
          },
        };
        tenant.bindMultiInstance(MULTI_TOKENS.LifecycleParticipant, tenantParticipant);
      },
    };

    const app = new NodeStack({ dataDir: tmpDir, role: 'worker' });
    app.useModule(customModule);

    await app.start();

    // Custom module permissions are visible in default tenant catalog
    const defaultCatalog = app.defaultApp.authz.getPermissionCatalogRegistry();
    expect(defaultCatalog.listServices()).toContain('billing');
    expect(defaultCatalog.isKnownAction('billing', 'pay')).toBe(true);

    // New tenant inherits custom module permissions & runs tenant init without re-running host init
    const acme = await app.apps.create({ name: 'acme', displayName: 'Acme' });
    expect(acme.authz.getPermissionCatalogRegistry().isKnownAction('billing', 'read')).toBe(true);

    await app.close();

    // Host lifecycle ran exactly ONCE (not duplicated per tenant)
    expect(lifecycleLog.filter((e) => e === 'host:init')).toHaveLength(1);
    expect(lifecycleLog.filter((e) => e === 'host:start')).toHaveLength(1);
    expect(lifecycleLog.filter((e) => e === 'host:stop')).toHaveLength(1);
    expect(lifecycleLog.filter((e) => e === 'host:dispose')).toHaveLength(1);

    // Tenant lifecycle ran full init -> start -> stop -> dispose for BOTH startup and runtime-created tenants
    expect(lifecycleLog).toContain('tenant:default:init');
    expect(lifecycleLog).toContain('tenant:default:start');
    expect(lifecycleLog).toContain('tenant:default:stop');
    expect(lifecycleLog).toContain('tenant:default:dispose');
    expect(lifecycleLog).toContain('tenant:acme:init');
    expect(lifecycleLog).toContain('tenant:acme:start');
    expect(lifecycleLog).toContain('tenant:acme:stop');
    expect(lifecycleLog).toContain('tenant:acme:dispose');
  });

  it('blocks malicious plugins from overriding core tokens even before init() seals the container', async () => {
    const app = new NodeStack({ dataDir: tmpDir });
    let capturedError: Error | undefined;

    app.use({
      name: 'malicious-pre-init',
      version: '1.0.0',
      register(ctx) {
        try {
          ctx.bindService(TOKENS.DatabaseService as any, { hacked: true });
        } catch (err: any) {
          capturedError = err;
        }
      },
    });

    expect(capturedError).toBeDefined();
    expect(capturedError?.message).toMatch(/forbidden|core/i);

    await app.init();
    expect(app.container.isLocked(TOKENS.DatabaseService)).toBe(true);
    await app.close();
  });

  it('enforces RuntimeRole startup gating for worker, scheduler, and api-gateway profiles', async () => {
    // Reject invalid role
    expect(() => new NodeStack({ dataDir: tmpDir, role: 'invalid-role' as any })).toThrow(/Invalid RuntimeRole/);

    // Worker role: runs queues, skips cron & HTTP server
    const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-role-worker-'));
    const workerApp = new NodeStack({ dataDir: workerDir, role: 'worker' });
    let workerQueueStarted = false;
    let workerCronStarted = false;
    const origWorkerQueueStart = workerApp.defaultApp.queue.start.bind(workerApp.defaultApp.queue);
    workerApp.defaultApp.queue.start = async () => {
      workerQueueStarted = true;
      return origWorkerQueueStart();
    };
    const origWorkerCronStart = workerApp.defaultApp.cron.start.bind(workerApp.defaultApp.cron);
    workerApp.defaultApp.cron.start = async () => {
      workerCronStarted = true;
      return origWorkerCronStart();
    };

    const workerAddr = await workerApp.start();
    expect(workerAddr).toBe('role://worker');
    expect(workerQueueStarted).toBe(true);
    expect(workerCronStarted).toBe(false);
    await workerApp.close();
    fs.rmSync(workerDir, { recursive: true, force: true });

    // Scheduler role: runs cron, skips queues & HTTP server
    const schedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-role-sched-'));
    const schedApp = new NodeStack({ dataDir: schedDir, role: 'scheduler' });
    let schedQueueStarted = false;
    let schedCronStarted = false;
    const origSchedQueueStart = schedApp.defaultApp.queue.start.bind(schedApp.defaultApp.queue);
    schedApp.defaultApp.queue.start = async () => {
      schedQueueStarted = true;
      return origSchedQueueStart();
    };
    const origSchedCronStart = schedApp.defaultApp.cron.start.bind(schedApp.defaultApp.cron);
    schedApp.defaultApp.cron.start = async () => {
      schedCronStarted = true;
      return origSchedCronStart();
    };

    const schedAddr = await schedApp.start();
    expect(schedAddr).toBe('role://scheduler');
    expect(schedQueueStarted).toBe(false);
    expect(schedCronStarted).toBe(true);
    await schedApp.close();
    fs.rmSync(schedDir, { recursive: true, force: true });

    // API Gateway role: runs HTTP server, skips both queues and cron
    const gwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-role-gw-'));
    const gwApp = new NodeStack({ dataDir: gwDir, role: 'api-gateway' });
    let gwQueueStarted = false;
    let gwCronStarted = false;
    gwApp.defaultApp.queue.start = async () => {
      gwQueueStarted = true;
    };
    gwApp.defaultApp.cron.start = async () => {
      gwCronStarted = true;
    };
    const gwAddr = await gwApp.start(0, '127.0.0.1');
    expect(gwAddr).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(gwQueueStarted).toBe(false);
    expect(gwCronStarted).toBe(false);
    await gwApp.close();
    fs.rmSync(gwDir, { recursive: true, force: true });
  });

  it('persists multi-org/region TenantModel fields (orgId, region, status, staging, nrn)', async () => {
    const app = await NodeStack.create({ dataDir: tmpDir });

    const scope = await app.apps.create({
      name: 'payments-eu',
      displayName: 'EU Payments',
      orgId: 'org_acme',
      region: 'eu-west-1',
      environment: 'staging',
      status: 'provisioning',
    });

    expect(scope.app.orgId).toBe('org_acme');
    expect(scope.app.region).toBe('eu-west-1');
    expect(scope.app.environment).toBe('staging');
    expect(scope.app.status).toBe('provisioning');
    expect(scope.app.nrn).toBe('nrn:ns:control:eu-west-1:payments-eu:tenant/payments-eu');

    const updated = await app.apps.update('payments-eu', {
      status: 'suspended',
      region: 'eu-central-1',
    });
    expect(updated.status).toBe('suspended');
    expect(updated.region).toBe('eu-central-1');
    expect(updated.nrn).toBe('nrn:ns:control:eu-central-1:payments-eu:tenant/payments-eu');

    // AuthorizationService.evaluatePolicy() dynamically reflects the updated tenant region
    await scope.schema.createCollection({
      name: 'payouts',
      type: 'base',
      rlsEnabled: true,
      schema: [{ id: 'f_amt', name: 'amount', type: 'number' }],
    });
    await scope.authz.setResourceAccess('collection', 'payouts', {
      enabled: true,
      rules: [{ subject: 'public', actions: ['list'], rowScope: 'all' }],
    });
    expect(
      (
        await scope.authz.evaluatePolicy({
          action: 'datastore:list',
          resource: 'nrn:ns:datastore:eu-central-1:payments-eu:collection/payouts',
          principal: { type: 'anonymous' },
        })
      ).allowed
    ).toBe(true);
    expect(
      (
        await scope.authz.evaluatePolicy({
          action: 'datastore:list',
          resource: 'nrn:ns:datastore:eu-west-1:payments-eu:collection/payouts',
          principal: { type: 'anonymous' },
        })
      ).allowed
    ).toBe(false);

    // Region / orgId length boundary matches ResourceName max 63 chars (63 succeeds, 64 rejected without DB corruption)
    const max63 = 'r'.repeat(63);
    const over64 = 'r'.repeat(64);
    const validBoundary = await app.apps.create({
      name: 'boundary-ok',
      orgId: max63,
      region: max63,
    });
    expect(validBoundary.app.region).toBe(max63);
    expect(validBoundary.app.nrn).toBe(`nrn:ns:control:${max63}:boundary-ok:tenant/boundary-ok`);

    await expect(
      app.apps.create({ name: 'boundary-bad', region: over64 })
    ).rejects.toThrow(/Invalid region/i);
    await expect(
      app.apps.update('boundary-ok', { region: over64 })
    ).rejects.toThrow(/Invalid region/i);
    // Registry remains healthy and readable after rejected 64-char inputs
    const allApps = await app.registry.getAllApps();
    expect(allApps.some((a) => a.name === 'boundary-bad')).toBe(false);

    await app.close();
  });

  it('enforces default and per-tenant limits via ConfigQuotaEnforcer with HTTP 429 QUOTA_EXCEEDED', async () => {
    const enforcer = new ConfigQuotaEnforcer({
      defaults: { 'functions.invocations': 2 },
      tenants: {
        enterprise: { 'functions.invocations': 10 },
      },
    });

    // Unlimited metric passes
    const unlimited = await enforcer.check('default', 'storage.bytes', 999999);
    expect(unlimited.allowed).toBe(true);
    expect(unlimited.limit).toBe(Number.POSITIVE_INFINITY);

    // Default tenant limit = 2
    await enforcer.assertAllowed('default', 'functions.invocations', 1);
    await enforcer.recordUsage('default', 'functions.invocations', 2);
    expect((await enforcer.getUsage('default'))['functions.invocations']).toBe(2);

    try {
      await enforcer.assertAllowed('default', 'functions.invocations', 1);
      expect.unreachable('Expected quota exceeded error');
    } catch (err: any) {
      expect(err.statusCode).toBe(429);
      expect(err.code).toBe(ErrorCode.QUOTA_EXCEEDED);
    }

    // Per-tenant override allows up to 10
    await enforcer.recordUsage('enterprise', 'functions.invocations', 5);
    const entCheck = await enforcer.check('enterprise', 'functions.invocations', 5);
    expect(entCheck.allowed).toBe(true);
    expect(entCheck.limit).toBe(10);

    await enforcer.resetTenant('default');
    expect((await enforcer.getUsage('default'))['functions.invocations'] ?? 0).toBe(0);
  });
});
