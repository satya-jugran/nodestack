import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
// IMPORTANT: Imports strictly from public root exports only (zero internal deep paths)
import {
  NodeStack,
  TOKENS,
  MULTI_TOKENS,
  InMemoryLeaseManager,
  InMemoryCacheStore,
  PermissionCatalogRegistry,
  type Container,
  type IServiceModule,
  type IMigrationContributor,
  type IRouteRegistrar,
  type IOpenApiContributor,
  type IPermissionContributor,
  type IPolicyEvaluator,
  type ILeaseManager,
  type ICacheStore,
  type DatabaseService,
  type RuntimeRole,
  type PolicyEvaluationRequest,
  type PolicyEvaluationDecision,
} from '../src/index';
import { ResourceName, ErrorCode } from '@nodestackapp/contracts';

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
      // ignore Windows cleanup locks
    }
  }
});

describe('Phase 7: Public Module Extensibility Contract (Zero Core Forking)', () => {
  it('supports swapping host adapters, decorating tenant policy evaluation, registering a full custom IServiceModule, and sealing core tokens before plugins load', async () => {
    const dataDir = makeTempDir('ns-p7-ext-');

    // (a) Custom host distributed adapters swapped strictly via configureHost()
    const baseLeases = new InMemoryLeaseManager();
    const acquiredLeases: string[] = [];
    const customLeaseManager: ILeaseManager = {
      async acquire(key, ttlMs, ownerId) {
        acquiredLeases.push(key);
        return baseLeases.acquire(key, ttlMs, ownerId);
      },
      renew: (lease, ttlMs) => baseLeases.renew(lease, ttlMs),
      release: (lease) => baseLeases.release(lease),
      isHeld: (key) => baseLeases.isHeld(key),
      dispose: () => baseLeases.dispose(),
    };

    const baseCache = new InMemoryCacheStore();
    const cacheWrites: string[] = [];
    const customCacheStore: ICacheStore = {
      get: (k) => baseCache.get(k),
      async set(k, v, ttlMs) {
        cacheWrites.push(k);
        return baseCache.set(k, v, ttlMs);
      },
      delete: (k) => baseCache.delete(k),
      deleteByPrefix: (p) => baseCache.deleteByPrefix(p),
      clear: () => baseCache.clear(),
      dispose: () => baseCache.dispose(),
    };

    // (b) Custom IServiceModule contributing Migrations, Permissions, Control+Data Routes, and OpenAPI docs
    const migrationContributor: IMigrationContributor = {
      moduleName: 'billing-budgets-migration',
      order: 95,
      async migrate(driver) {
        await driver.exec(`
          CREATE TABLE IF NOT EXISTS _ext_billing_budgets (
            id TEXT PRIMARY KEY,
            monthly_limit_cents INTEGER NOT NULL
          );
        `);
        const existing = await driver
          .prepare('SELECT id FROM _ext_billing_budgets WHERE id = ?')
          .get('default_budget');
        if (!existing) {
          await driver
            .prepare('INSERT INTO _ext_billing_budgets (id, monthly_limit_cents) VALUES (?, ?)')
            .run('default_budget', 50000);
        }
      },
    };

    const permissionContributor: IPermissionContributor = {
      service: 'billing',
      getPermissionDefinitions() {
        return [
          {
            service: 'billing',
            resourceType: 'billing',
            actions: ['billing:read', 'billing:manage', 'billing:export'],
            description: 'Custom billing & budget controls',
          },
        ];
      },
    };

    const controlRouteRegistrar: IRouteRegistrar = {
      plane: 'control',
      service: 'billing',
      registerRoutes({ app, prefix }) {
        app.get(`${prefix}/summary`, async (_req, reply) => {
          return reply.send({ module: 'billing', status: 'active' });
        });
      },
    };

    const tenantRouteRegistrar: IRouteRegistrar = {
      plane: 'data',
      service: 'billing',
      registerRoutes({ app, prefix }) {
        app.get(`${prefix}/budget`, async (req: any, reply) => {
          const tenantDb = req.tenant.get(TOKENS.DatabaseService) as DatabaseService;
          const row = await tenantDb
            .prepare('SELECT id, monthly_limit_cents FROM _ext_billing_budgets WHERE id = ?')
            .get<{ id: string; monthly_limit_cents: number }>('default_budget');
          return reply.send({
            tenant: req.appScope.app.name,
            monthlyLimitCents: row?.monthly_limit_cents ?? 0,
          });
        });
      },
    };

    const openApiContributor: IOpenApiContributor = {
      service: 'billing',
      contribute(spec, ctx) {
        const tenantPath = `/api/v1/tenants/${ctx?.appName || 'default'}/billing/budget`;
        spec.tags.push({ name: 'Billing', description: 'External billing extension endpoints' });
        spec.paths[tenantPath] = {
          get: {
            tags: ['Billing'],
            summary: 'Get tenant monthly budget',
            responses: { '200': { description: 'OK' } },
          },
        };
      },
    };

    const customBillingModule: IServiceModule = {
      name: 'billing-extension',
      namespace: 'billing',
      registerHost(root: Container, _role: RuntimeRole) {
        root.bindMultiInstance(MULTI_TOKENS.RouteRegistrar, controlRouteRegistrar);
        root.bindMultiInstance(MULTI_TOKENS.RouteRegistrar, tenantRouteRegistrar);
      },
      registerTenant(tenant: Container, _role: RuntimeRole) {
        tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, migrationContributor);
        tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, permissionContributor);
        tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, openApiContributor);
      },
    };

    // (c) Decorator wrapping tenant IPolicyEvaluator to audit and enforce an extra custom Deny policy
    const decoratedActions: string[] = [];
    const wrapPolicyEvaluator = (tenant: Container) => {
      tenant.decorate<IPolicyEvaluator>(TOKENS.PolicyEvaluator, (inner) => {
        const decorated = Object.create(inner) as IPolicyEvaluator;
        decorated.evaluatePolicy = async (request: PolicyEvaluationRequest): Promise<PolicyEvaluationDecision> => {
          decoratedActions.push(request.action);
          if (request.action === 'billing:export') {
            return {
              allowed: false,
              effect: 'explicit_deny',
              reason: 'Blocked by external policy decorator',
              matchedStatementIds: [],
            };
          }
          return inner.evaluatePolicy!(request);
        };
        return decorated;
      });
    };

    const app = new NodeStack({
      dataDir,
      enableTransitionalLegacyRoutes: false,
      modules: [customBillingModule],
      configureHost(root) {
        root.bindInstance(TOKENS.LeaseManager, customLeaseManager);
        root.bindInstance(TOKENS.CacheStore, customCacheStore);
      },
      configureTenant(tenant) {
        wrapPolicyEvaluator(tenant);
      },
    });

    // Register a third-party plugin that attempts to hijack a locked core token during init
    let pluginHijackError: Error | null = null;
    app.use({
      name: 'untrusted-extension',
      version: '1.0.0',
      init(ctx) {
        try {
          ctx.bindService(TOKENS.LeaseManager, new InMemoryLeaseManager());
        } catch (err: any) {
          pluginHijackError = err;
        }
      },
    });

    await app.init();

    try {
      // 1. Verify custom host LeaseManager & CacheStore are active
      expect(app.container.get(TOKENS.LeaseManager)).toBe(customLeaseManager);
      expect(app.container.get(TOKENS.CacheStore)).toBe(customCacheStore);
      expect(acquiredLeases.some((k) => k.startsWith('migrations:'))).toBe(true);

      // 2. Verify core tokens were sealed before third-party plugins loaded
      expect(pluginHijackError).not.toBeNull();
      expect(() => app.container.bindInstance(TOKENS.CacheStore, new InMemoryCacheStore())).toThrow(/locked/i);
      expect(() => app.defaultApp.container.bindInstance(TOKENS.PolicyEvaluator, {} as any)).toThrow(/locked/i);

      // 3. Create super-admin and verify custom Control Plane & Data Plane /api/v1/* routes + MigrationContributor
      await app.auth.createAdmin('ext@example.com', 'SuperSecret123!');
      const { token } = await app.auth.authenticateAdmin('ext@example.com', 'SuperSecret123!');

      const summaryRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/control/billing/summary',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(summaryRes.statusCode).toBe(200);
      expect(summaryRes.json()).toEqual({ module: 'billing', status: 'active' });

      const defaultBudgetRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/billing/budget',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(defaultBudgetRes.statusCode).toBe(200);
      expect(defaultBudgetRes.json()).toEqual({ tenant: 'default', monthlyLimitCents: 50000 });

      // 4. Dynamically created tenants also receive the custom migration, route, and policy decorator
      await app.apps.create({ name: 'enterprise-co', displayName: 'Enterprise Co' });
      const tenantBudgetRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/enterprise-co/billing/budget',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(tenantBudgetRes.statusCode).toBe(200);
      expect(tenantBudgetRes.json()).toEqual({ tenant: 'enterprise-co', monthlyLimitCents: 50000 });

      // 5. Verify PermissionContributor registered custom actions in the tenant PermissionCatalogRegistry
      const registry = app.defaultApp.container.get<PermissionCatalogRegistry>(TOKENS.PermissionCatalogRegistry);
      expect(registry.getServiceDefinitions('billing')[0]?.actions).toEqual([
        'billing:read',
        'billing:manage',
        'billing:export',
      ]);
      expect(registry.isKnownAction('billing', 'billing:export')).toBe(true);

      // 6. Verify OpenApiContributor injected custom paths into live v1 OpenAPI spec
      const specRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/openapi.json',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(specRes.statusCode).toBe(200);
      const spec = specRes.json();
      expect(spec.paths['/api/v1/tenants/default/billing/budget']).toBeDefined();

      // 7. Verify tenant.decorate(TOKENS.PolicyEvaluator) intercepts /api/v1/tenants/:tenantId/iam/policies/evaluate
      const targetNrn = ResourceName.create({
        service: 'billing',
        tenant: 'enterprise-co',
        resource: 'budget/default_budget',
      }).toString();

      const deniedEvalRes = await app.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/enterprise-co/iam/policies/evaluate',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          principal: { type: 'admin', id: 'adm_1', isSuperAdmin: true },
          action: 'billing:export',
          resource: targetNrn,
        },
      });
      expect(deniedEvalRes.statusCode).toBe(200);
      expect(deniedEvalRes.json()).toMatchObject({
        allowed: false,
        effect: 'explicit_deny',
        reason: 'Blocked by external policy decorator',
      });
      expect(decoratedActions).toContain('billing:export');

      // 8. Verify legacy /api/* (including /api/plugins* and /api/admin/nav-items) return 404 when enableTransitionalLegacyRoutes: false
      const legacyHealthRes = await app.server.inject({ method: 'GET', url: '/api/health' });
      expect(legacyHealthRes.statusCode).toBe(404);
      const legacyPluginsRes = await app.server.inject({
        method: 'GET',
        url: '/api/plugins',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(legacyPluginsRes.statusCode).toBe(404);
      const legacyNavRes = await app.server.inject({
        method: 'GET',
        url: '/api/admin/nav-items',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(legacyNavRes.statusCode).toBe(404);
      const legacyAvailableRes = await app.server.inject({
        method: 'GET',
        url: '/api/plugins/available',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(legacyAvailableRes.statusCode).toBe(404);

      // Canonical Control Plane /api/v1/control/tenants/:tenantId/extensions/* endpoints remain active
      const v1PluginsRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/control/tenants/default/extensions/plugins',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(v1PluginsRes.statusCode).toBe(200);
      const v1AvailableRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/control/tenants/default/extensions/plugins/available',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(v1AvailableRes.statusCode).toBe(200);

      // 9. Prove swapped customCacheStore was actively exercised at runtime (e.g. IAM admin/policy cache writes)
      expect(ErrorCode.TENANT_NOT_FOUND).toBe('TENANT_NOT_FOUND');
      expect(cacheWrites.length).toBeGreaterThan(0);
    } finally {
      await app.stop();
    }
  });
});
