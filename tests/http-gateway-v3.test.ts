import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  NodeStack,
  TOKENS,
  MULTI_TOKENS,
  ErrorCode,
  DomainEventTypes,
  ExecutionContext,
  InMemoryEventRouter,
  InMemoryIdempotencyStore,
  type IEventRouter,
  type IPipelineInterceptorChain,
  type IRouteRegistrar,
  type IServiceModule,
} from '../src';

describe('Phase 4: Versioned Control/Data Plane HttpGateway, Error Envelope, Idempotency & EventRouter', () => {
  let tmpDir: string;
  let app: NodeStack;
  let superAdminToken: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-gateway-v3-'));
    app = await NodeStack.create({ dataDir: tmpDir });

    // Bootstrap super-admin via v3 Control Plane endpoint
    const initRes = await app.server.inject({
      method: 'POST',
      url: '/api/v1/control/admins/create-initial',
      payload: {
        email: 'root@nodestack.dev',
        password: 'SuperSecurePassword123!',
      },
    });
    expect(initRes.statusCode).toBe(201);

    const loginRes = await app.server.inject({
      method: 'POST',
      url: '/api/v1/control/admins/auth-with-password',
      payload: {
        email: 'root@nodestack.dev',
        password: 'SuperSecurePassword123!',
      },
    });
    expect(loginRes.statusCode).toBe(200);
    superAdminToken = loginRes.json().token;
  });

  afterEach(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves /api/v1/control/* health, tenant lifecycle, and blocks tenant credentials with 403 HOST_ACCESS_DENIED', async () => {
    const healthRes = await app.server.inject({
      method: 'GET',
      url: '/api/v1/control/health',
      headers: {
        'x-request-id': 'req_custom_1',
        'x-trace-id': 'trc_custom_1',
      },
    });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.headers['x-request-id']).toBe('req_custom_1');
    expect(healthRes.headers['x-trace-id']).toBe('trc_custom_1');

    // Create tenant via v3 control plane
    const createTenant = await app.server.inject({
      method: 'POST',
      url: '/api/v1/control/tenants',
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        name: 'crm',
        displayName: 'CRM Workspace',
        orgId: 'org_acme',
        region: 'us-east-1',
        environment: 'staging',
      },
    });
    expect(createTenant.statusCode).toBe(201);
    const createdTenant = createTenant.json();
    expect(createdTenant.name).toBe('crm');
    expect(createdTenant.orgId).toBe('org_acme');
    expect(createdTenant.region).toBe('us-east-1');
    expect(createdTenant.nrn).toBe('nrn:ns:control:us-east-1:crm:tenant/crm');

    // Get tenant via /api/v1/control/tenants/:tenantId
    const getTenant = await app.server.inject({
      method: 'GET',
      url: '/api/v1/control/tenants/crm',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(getTenant.statusCode).toBe(200);
    expect(getTenant.json().name).toBe('crm');

    // Create a tenant-scoped API key inside `crm`
    const keyRes = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/crm/iam/api-keys',
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { name: 'crm-service-key', role: 'admin' },
    });
    expect(keyRes.statusCode).toBe(201);
    const tenantApiKey = keyRes.json().secretKey;
    expect(tenantApiKey).toMatch(/^nsk_/);

    // Tenant-scoped key is not a control-plane super-admin -> blocked with 403 IAM_SUPER_ADMIN_REQUIRED
    const keyDenied = await app.server.inject({
      method: 'GET',
      url: '/api/v1/control/tenants',
      headers: {
        'x-api-key': tenantApiKey,
        'x-trace-id': 'trc_host_guard_key',
      },
    });
    expect(keyDenied.statusCode).toBe(403);
    expect(keyDenied.json().error.code).toBe(ErrorCode.IAM_SUPER_ADMIN_REQUIRED);

    // Non-super-admin authenticated user on control plane MUST be blocked by HostGuardMiddleware with 403 HOST_ACCESS_DENIED
    const regUser = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/iam/auth/register',
      payload: {
        email: 'regular@nodestack.dev',
        password: 'RegularUserPass123!',
      },
    });
    expect(regUser.statusCode).toBe(201);
    const userToken = regUser.json().token;

    const denied = await app.server.inject({
      method: 'GET',
      url: '/api/v1/control/tenants',
      headers: {
        authorization: `Bearer ${userToken}`,
        'x-trace-id': 'trc_host_guard',
      },
    });
    expect(denied.statusCode).toBe(403);
    const deniedBody = denied.json();
    expect(deniedBody.error).toBeDefined();
    expect(deniedBody.error.code).toBe(ErrorCode.HOST_ACCESS_DENIED);
    expect(deniedBody.error.statusCode).toBe(403);
    expect(deniedBody.error.traceId).toBe('trc_host_guard');
    expect(deniedBody.error.requestId).toBeTruthy();
  });

  it('enforces fail-closed 404 TENANT_NOT_FOUND and 403 TENANT_SUSPENDED on /api/v1/tenants/:tenantId/*', async () => {
    // Unknown tenant never falls back to default
    const missing = await app.server.inject({
      method: 'GET',
      url: '/api/v1/tenants/nonexistent-tenant/datastore/collections',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe(ErrorCode.TENANT_NOT_FOUND);
    expect(missing.json().error.statusCode).toBe(404);

    // Create a tenant and suspend it
    await app.apps.create({ name: 'suspended-co', displayName: 'Suspended Co', status: 'active' });
    await app.apps.update('suspended-co', { status: 'suspended' });

    const blocked = await app.server.inject({
      method: 'GET',
      url: '/api/v1/tenants/suspended-co/datastore/collections',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe(ErrorCode.TENANT_SUSPENDED);
    expect(blocked.json().error.statusCode).toBe(403);

    // Unknown route inside valid tenant returns 404 RESOURCE_NOT_FOUND CloudErrorResponse
    const unknownRoute = await app.server.inject({
      method: 'GET',
      url: '/api/v1/tenants/default/datastore/does-not-exist',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(unknownRoute.statusCode).toBe(404);
    expect(unknownRoute.json().error.code).toBe(ErrorCode.RESOURCE_NOT_FOUND);

    // Unauthenticated admin route returns 403 IAM_ADMIN_REQUIRED CloudErrorResponse
    const unauthAdmin = await app.server.inject({
      method: 'GET',
      url: '/api/v1/tenants/default/datastore/collections',
    });
    expect(unauthAdmin.statusCode).toBe(403);
    expect(unauthAdmin.json().error.code).toBe(ErrorCode.IAM_ADMIN_REQUIRED);
  });

  it('supports Idempotency-Key replay, payload conflict (409 IDEMPOTENCY_CONFLICT), and validation on /api/v1/*', async () => {
    await app.apps.create({ name: 'shop', displayName: 'Shop' });

    const colRes = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/shop/datastore/collections',
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        name: 'orders',
        type: 'base',
        schema: [
          { id: 'f_sku', name: 'sku', type: 'text', required: true },
          { id: 'f_total', name: 'total', type: 'number', required: true },
        ],
      },
    });
    expect(colRes.statusCode).toBe(201);

    // Empty Idempotency-Key rejected with 400 VALIDATION_ERROR
    const emptyKey = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/shop/datastore/collections/orders/records',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'idempotency-key': '   ',
      },
      payload: { sku: 'SKU-1', total: 42 },
    });
    expect(emptyKey.statusCode).toBe(400);
    expect(emptyKey.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);

    // First request creates record
    const first = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/shop/datastore/collections/orders/records',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'idempotency-key': 'order-key-001',
      },
      payload: { sku: 'SKU-1', total: 99 },
    });
    expect(first.statusCode).toBe(201);
    expect(first.headers['x-idempotency-replayed']).toBeUndefined();
    const createdId = first.json().id;

    // Second identical request replays cached response without duplicating record
    const second = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/shop/datastore/collections/orders/records',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'idempotency-key': 'order-key-001',
      },
      payload: { total: 99, sku: 'SKU-1' }, // different key order, same canonical payload
    });
    expect(second.statusCode).toBe(201);
    expect(second.headers['x-idempotency-replayed']).toBe('true');
    expect(second.json().id).toBe(createdId);

    // Verify only 1 record exists in DB
    const listRes = await app.server.inject({
      method: 'GET',
      url: '/api/v1/tenants/shop/datastore/collections/orders/records',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().items).toHaveLength(1);

    // Reusing key with a different payload returns 409 IDEMPOTENCY_CONFLICT
    const conflict = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/shop/datastore/collections/orders/records',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'idempotency-key': 'order-key-001',
      },
      payload: { sku: 'SKU-2', total: 150 },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);
  });

  it('evaluates universal IAM policies via POST /api/v1/tenants/:tenantId/iam/policies/evaluate', async () => {
    await app.schema.createCollection({
      name: 'catalog',
      type: 'base',
      rlsEnabled: true,
      schema: [{ id: 'f_title', name: 'title', type: 'text' }],
    });
    await app.authz.setResourceAccess('collection', 'catalog', {
      enabled: true,
      rules: [{ subject: 'public', actions: ['list'], rowScope: 'all' }],
    });

    const evalRes = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/iam/policies/evaluate',
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:default:collection/catalog',
        principal: { type: 'anonymous' },
      },
    });
    expect(evalRes.statusCode).toBe(200);
    expect(evalRes.json().allowed).toBe(true);
    expect(evalRes.json().effect).toBe('allow');
  });

  it('mounts custom MULTI_TOKENS.RouteRegistrar from useModule() and bridges IEventRouter & IPipelineInterceptorChain', async () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-gw-ext-'));
    const capturedEvents: any[] = [];
    const customRouter = new InMemoryEventRouter();
    customRouter.subscribe('nodestack.datastore.*', (evt) => {
      capturedEvents.push(evt);
    });

    const customIdemStore = new InMemoryIdempotencyStore();
    let seenBeginKeys: string[] = [];
    const origTryBegin = customIdemStore.tryBegin.bind(customIdemStore);
    customIdemStore.tryBegin = async (k, h, ttl) => {
      seenBeginKeys.push(k);
      return origTryBegin(k, h, ttl);
    };

    const billingRegistrar: IRouteRegistrar = {
      plane: 'data',
      service: 'billing',
      registerRoutes({ app: fastifyApp, prefix }) {
        fastifyApp.get(`${prefix}/ping`, async (req, reply) => {
          const ctx = ExecutionContext.current();
          return reply.send({
            ok: true,
            tenant: req.appScope?.app.name,
            hasTenantContainer: Boolean(req.tenant),
            traceId: ctx?.traceId,
            tenantFromCtx: ctx?.tenantId,
          });
        });
      },
    };

    const billingModule: IServiceModule = {
      name: 'billing-routes-module',
      namespace: 'billing',
      registerHost(root) {
        root.bindMultiInstance(MULTI_TOKENS.RouteRegistrar, billingRegistrar);
      },
    };

    const extApp = new NodeStack({ dataDir: customDir });
    extApp.useModule(billingModule);
    extApp.configureHost((root) => {
      root.bindInstance<IEventRouter>(TOKENS.EventRouter, customRouter);
      root.bindInstance(TOKENS.IdempotencyStore, customIdemStore);
    });

    await extApp.init();

    try {
      // Register pre-mutation interceptor blocking negative totals
      const interceptors = extApp.container.get<IPipelineInterceptorChain>(TOKENS.PipelineInterceptors);
      interceptors.register<any>('record:beforeCreate', 'ledger', (ctx) => {
        if (Number(ctx.payload?.record?.amount) < 0) {
          ctx.cancel('Negative ledger amounts are forbidden');
        }
      });

      // Custom data-plane module route receives tenant container + ExecutionContext
      const pingRes = await extApp.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/billing/ping',
        headers: { 'x-trace-id': 'trc_billing_123' },
      });
      expect(pingRes.statusCode).toBe(200);
      expect(pingRes.json()).toEqual({
        ok: true,
        tenant: 'default',
        hasTenantContainer: true,
        traceId: 'trc_billing_123',
        tenantFromCtx: 'default',
      });

      // Bootstrap admin and create ledger collection
      await extApp.server.inject({
        method: 'POST',
        url: '/api/v1/control/admins/create-initial',
        payload: { email: 'admin@ext.dev', password: 'StrongPassword123!' },
      });
      const login = await extApp.server.inject({
        method: 'POST',
        url: '/api/v1/control/admins/auth-with-password',
        payload: { email: 'admin@ext.dev', password: 'StrongPassword123!' },
      });
      const token = login.json().token;

      await extApp.schema.createCollection({
        name: 'ledger',
        type: 'base',
        schema: [{ id: 'f_amt', name: 'amount', type: 'number', required: true }],
      });

      // Blocked by PipelineInterceptorChain -> 400 VALIDATION_ERROR in CloudErrorResponse
      const rejected = await extApp.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/collections/ledger/records',
        headers: {
          authorization: `Bearer ${token}`,
          'x-trace-id': 'trc_rejected',
        },
        payload: { amount: -10 },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);
      expect(rejected.json().error.message).toContain('Negative ledger amounts are forbidden');
      expect(capturedEvents).toHaveLength(0);

      // Valid record emits CloudEvents 1.0 envelope on swapped IEventRouter with traceId + NRN source
      const accepted = await extApp.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/collections/ledger/records',
        headers: {
          authorization: `Bearer ${token}`,
          'x-trace-id': 'trc_ledger_ok',
          'idempotency-key': 'ledger-ok-1',
        },
        payload: { amount: 250 },
      });
      expect(accepted.statusCode).toBe(201);
      expect(accepted.json().amount).toBe(250);
      expect(seenBeginKeys.some((k) => k.endsWith(':ledger-ok-1'))).toBe(true);

      expect(capturedEvents).toHaveLength(1);
      expect(capturedEvents[0].specversion).toBe('1.0');
      expect(capturedEvents[0].type).toBe(DomainEventTypes.RECORD_CREATED);
      expect(capturedEvents[0].source).toBe('nrn:ns:datastore:local:default:collection/ledger');
      expect(capturedEvents[0].tenantId).toBe('default');
      expect(capturedEvents[0].traceId).toBe('trc_ledger_ok');
      expect(capturedEvents[0].data.record.amount).toBe(250);
    } finally {
      await extApp.close();
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  it('blocks unauthenticated template apply on non-default tenants after host admin bootstrap', async () => {
    await app.apps.create({ name: 'crm', displayName: 'CRM' });

    const res1 = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/crm/datastore/templates/apply',
      payload: { template: 'blog', overwrite: true },
    });
    expect(res1.statusCode).toBe(403);
    expect(res1.json().error.code).toBe(ErrorCode.IAM_ADMIN_REQUIRED);

    const res2 = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/crm/datastore/templates/blog/apply',
      payload: { overwrite: true },
    });
    expect(res2.statusCode).toBe(403);
    expect(res2.json().error.code).toBe(ErrorCode.IAM_ADMIN_REQUIRED);
  });

  it('returns CloudErrorResponse for invalid Bearer tokens, direct controller 404s, unmatched /api/v1/*, and rate-limit 429s', async () => {
    // Invalid Bearer token on /api/v1/* -> 401 IAM_UNAUTHENTICATED CloudErrorResponse
    const badToken = await app.server.inject({
      method: 'GET',
      url: '/api/v1/tenants/default/datastore/collections',
      headers: {
        authorization: 'Bearer invalid.jwt.token',
        'x-trace-id': 'trc_bad_token',
      },
    });
    expect(badToken.statusCode).toBe(401);
    expect(badToken.json().error.code).toBe(ErrorCode.IAM_UNAUTHENTICATED);
    expect(badToken.json().error.statusCode).toBe(401);
    expect(badToken.json().error.traceId).toBe('trc_bad_token');

    // BaseController.error() 404 on workflows/flows/:id -> CloudErrorResponse
    const missingFlow = await app.server.inject({
      method: 'GET',
      url: '/api/v1/tenants/default/workflows/flows/nonexistent-flow-id',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(missingFlow.statusCode).toBe(404);
    expect(missingFlow.json().error.code).toBe(ErrorCode.RESOURCE_NOT_FOUND);
    expect(missingFlow.json().error.statusCode).toBe(404);

    // Direct controller 404 on iam/auth/roles/:id -> CloudErrorResponse
    const missingRole = await app.server.inject({
      method: 'GET',
      url: '/api/v1/tenants/default/iam/auth/roles/nonexistent-role-id',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(missingRole.statusCode).toBe(404);
    expect(missingRole.json().error.code).toBe(ErrorCode.RESOURCE_NOT_FOUND);

    // Unmatched /api/v1/unknown with invalid x-nodestack-app header must not fall through to legacy resolver
    const unknownV1 = await app.server.inject({
      method: 'GET',
      url: '/api/v1/unknown',
      headers: { 'x-nodestack-app': 'nonexistent-legacy-app' },
    });
    expect(unknownV1.statusCode).toBe(404);
    expect(unknownV1.json().error.code).toBe(ErrorCode.RESOURCE_NOT_FOUND);

    // Rate-limit exhaustion on /api/v1/* returns 429 RATE_LIMIT_EXCEEDED (never 500 INTERNAL_ERROR)
    let rateLimitedRes: any = null;
    for (let i = 0; i < 12; i++) {
      const res = await app.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/iam/auth/request-verification',
        payload: { email: `ratelimit-${i}@nodestack.dev` },
      });
      if (res.statusCode === 429) {
        rateLimitedRes = res;
        break;
      }
    }
    expect(rateLimitedRes).not.toBeNull();
    expect(rateLimitedRes.statusCode).toBe(429);
    expect(rateLimitedRes.json().error.code).toBe(ErrorCode.RATE_LIMIT_EXCEEDED);
    expect(rateLimitedRes.json().error.statusCode).toBe(429);
  });

  it('enforces authz before idempotency replay, handles in-flight 409, releases on errors, hashes query params, and rejects multipart', async () => {
    await app.schema.createCollection({
      name: 'tasks',
      type: 'base',
      rlsEnabled: true,
      schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
    });

    // Register user and grant app:admin elevation so user can create collections/records
    const reg = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/iam/auth/register',
      payload: { email: 'idem-user@nodestack.dev', password: 'StrongPassword123!' },
    });
    expect(reg.statusCode).toBe(201);
    const userId = reg.json().user.id;
    const userToken = reg.json().token;

    await app.authz.setResourceAccess('app', 'admin', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['admin'], permission: 'app:admin' }],
    });
    await app.authz.setUserPermissions(userId, ['app:admin']);

    // 1. Authorized mutating requests succeed and cache responses under Idempotency-Key
    //    (both route-level requireAdmin endpoint and RLS record endpoint)
    const firstCol = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections',
      headers: {
        authorization: `Bearer ${userToken}`,
        'idempotency-key': 'revoked-admin-col-key',
      },
      payload: {
        name: 'user_created_col',
        type: 'base',
        schema: [{ id: 'f_name', name: 'name', type: 'text' }],
      },
    });
    expect(firstCol.statusCode).toBe(201);

    const first = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections/tasks/records',
      headers: {
        authorization: `Bearer ${userToken}`,
        'idempotency-key': 'revoked-replay-key',
      },
      payload: { title: 'Initial task' },
    });
    expect(first.statusCode).toBe(201);

    // 2. Revoke user's app:admin permission and replay with SAME Idempotency-Keys -> MUST be 403, not cached 201
    await app.authz.setUserPermissions(userId, []);

    const replayedAdminAfterRevoke = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections',
      headers: {
        authorization: `Bearer ${userToken}`,
        'idempotency-key': 'revoked-admin-col-key',
      },
      payload: {
        name: 'user_created_col',
        type: 'base',
        schema: [{ id: 'f_name', name: 'name', type: 'text' }],
      },
    });
    expect(replayedAdminAfterRevoke.statusCode).toBe(403);
    expect(replayedAdminAfterRevoke.json().error.code).toBe(ErrorCode.IAM_ADMIN_REQUIRED);
    expect(replayedAdminAfterRevoke.headers['x-idempotency-replayed']).toBeUndefined();

    const replayedAfterRevoke = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections/tasks/records',
      headers: {
        authorization: `Bearer ${userToken}`,
        'idempotency-key': 'revoked-replay-key',
      },
      payload: { title: 'Initial task' },
    });
    expect(replayedAfterRevoke.statusCode).toBe(403);
    expect(replayedAfterRevoke.headers['x-idempotency-replayed']).toBeUndefined();

    // 3. Release key on 422 validation failure so caller can retry with valid payload
    const badReq = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections/tasks/records',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'idempotency-key': 'release-on-422',
      },
      payload: {}, // missing required title
    });
    expect(badReq.statusCode).toBe(422);

    const retryAfter422 = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections/tasks/records',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'idempotency-key': 'release-on-422',
      },
      payload: { title: 'Valid after retry' },
    });
    expect(retryAfter422.statusCode).toBe(201);

    // 4. Query-parameter difference with same Idempotency-Key returns 409 IDEMPOTENCY_CONFLICT
    const q1 = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections/tasks/records?mode=a',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'idempotency-key': 'query-hash-key',
      },
      payload: { title: 'Query test' },
    });
    expect(q1.statusCode).toBe(201);

    const q2 = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections/tasks/records?mode=b',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'idempotency-key': 'query-hash-key',
      },
      payload: { title: 'Query test' },
    });
    expect(q2.statusCode).toBe(409);
    expect(q2.json().error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);

    // 5. multipart/form-data with Idempotency-Key is rejected with 400 VALIDATION_ERROR
    const multipartRes = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/datastore/collections/tasks/records',
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        'content-type': 'multipart/form-data; boundary=----nodestacktest',
        'idempotency-key': 'multipart-key',
      },
      payload: '------nodestacktest--',
    });
    expect(multipartRes.statusCode).toBe(400);
    expect(multipartRes.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);

    // 6. Unauthenticated callers never share an 'anon' idempotency cache bucket
    const anon1 = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/iam/auth/register',
      headers: { 'idempotency-key': 'shared-anon-key' },
      payload: { email: 'anon1@nodestack.dev', password: 'StrongPassword123!' },
    });
    expect(anon1.statusCode).toBe(201);

    const anon2 = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/iam/auth/register',
      headers: { 'idempotency-key': 'shared-anon-key' },
      payload: { email: 'anon2@nodestack.dev', password: 'StrongPassword123!' },
    });
    expect(anon2.statusCode).toBe(201);
    expect(anon2.json().user.email).toBe('anon2@nodestack.dev');
  });

  it('returns 409 IDEMPOTENCY_CONFLICT for concurrent in-flight duplicate requests and releases key on 500 error', async () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-gw-inflight-'));
    let releaseGate!: () => void;
    let enteredGate!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredGate = resolve;
    });
    const gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const slowRegistrar: IRouteRegistrar = {
      plane: 'data',
      service: 'slowtest',
      registerRoutes({ app: fastifyApp, prefix }) {
        fastifyApp.post(`${prefix}/work`, async (req, reply) => {
          const body = req.body as any;
          if (body?.fail) {
            throw new Error('Simulated 500 failure');
          }
          enteredGate();
          await gatePromise;
          return reply.status(201).send({ done: true });
        });
      },
    };

    const slowModule: IServiceModule = {
      name: 'slowtest-module',
      namespace: 'slowtest',
      registerHost(root) {
        root.bindMultiInstance(MULTI_TOKENS.RouteRegistrar, slowRegistrar);
      },
    };

    const slowApp = new NodeStack({ dataDir: customDir });
    slowApp.useModule(slowModule);
    await slowApp.init();

    try {
      await slowApp.server.inject({
        method: 'POST',
        url: '/api/v1/control/admins/create-initial',
        payload: { email: 'admin@slow.dev', password: 'StrongPassword123!' },
      });
      const login = await slowApp.server.inject({
        method: 'POST',
        url: '/api/v1/control/admins/auth-with-password',
        payload: { email: 'admin@slow.dev', password: 'StrongPassword123!' },
      });
      const token = login.json().token;

      // Launch first request and wait until handler is in-flight
      const req1Promise = slowApp.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/slowtest/work',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': 'inflight-key-1',
        },
        payload: { op: 'run' },
      });
      await enteredPromise;

      // Second concurrent request with same key gets 409 IDEMPOTENCY_CONFLICT
      const req2 = await slowApp.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/slowtest/work',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': 'inflight-key-1',
        },
        payload: { op: 'run' },
      });
      expect(req2.statusCode).toBe(409);
      expect(req2.json().error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);

      // Release gate and confirm req1 succeeds
      releaseGate();
      const req1 = await req1Promise;
      expect(req1.statusCode).toBe(201);
      expect(req1.json().done).toBe(true);

      // Thrown 500 error releases the key so retry succeeds
      const failed500 = await slowApp.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/slowtest/work',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': 'err-500-key',
        },
        payload: { fail: true },
      });
      expect(failed500.statusCode).toBe(500);
      expect(failed500.json().error.code).toBe(ErrorCode.INTERNAL_ERROR);

      const retried = await slowApp.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/slowtest/work',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': 'err-500-key',
        },
        payload: { fail: false },
      });
      expect(retried.statusCode).toBe(201);
    } finally {
      await slowApp.close();
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  it('validates POST /api/v1/tenants/:tenantId/iam/policies/evaluate body and returns 400 VALIDATION_ERROR', async () => {
    const emptyRes = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/iam/policies/evaluate',
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {},
    });
    expect(emptyRes.statusCode).toBe(400);
    expect(emptyRes.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);

    const noPrincipal = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/iam/policies/evaluate',
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:default:collection/catalog',
      },
    });
    expect(noPrincipal.statusCode).toBe(400);
    expect(noPrincipal.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);

    const badPrincipalType = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/default/iam/policies/evaluate',
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:default:collection/catalog',
        principal: { type: 'invalid_type' },
      },
    });
    expect(badPrincipalType.statusCode).toBe(400);
    expect(badPrincipalType.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);
  });

  it('returns tenant-scoped v1 pollUrl for async flow execution on /api/v1/tenants/:tenantId/workflows/flows/:id/execute', async () => {
    await app.apps.create({ name: 'crm', displayName: 'CRM' });

    const createFlow = await app.server.inject({
      method: 'POST',
      url: '/api/v1/tenants/crm/workflows/flows',
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        name: 'crm-ping',
        triggerType: 'http',
        enabled: true,
        definition: {
          startAt: 'Step1',
          states: {
            Step1: {
              type: 'Pass',
              result: { ok: true },
              end: true,
            },
          },
        },
      },
    });
    expect(createFlow.statusCode).toBe(201);
    const flowId = createFlow.json().id;

    const execRes = await app.server.inject({
      method: 'POST',
      url: `/api/v1/tenants/crm/workflows/flows/${flowId}/execute?wait=false`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { input: 'hello' },
    });
    expect(execRes.statusCode).toBe(202);
    const execBody = execRes.json();
    expect(execBody.executionId).toBeTruthy();
    expect(execBody.pollUrl).toBe(
      `/api/v1/tenants/crm/workflows/flows/executions/${execBody.executionId}`
    );

    // Polling the returned v1 pollUrl resolves in the `crm` tenant
    const pollRes = await app.server.inject({
      method: 'GET',
      url: execBody.pollUrl,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(pollRes.statusCode).toBe(200);
    expect(pollRes.json().id).toBe(execBody.executionId);
  });

  it('protects v1 control-plane health endpoint from ChaosMiddleware disruption', async () => {
    const res = await app.server.inject({
      method: 'GET',
      url: '/api/v1/control/health?mock_error=500',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(res.statusCode).toBe(200);

    const neutralHealth = await app.server.inject({
      method: 'GET',
      url: '/api/v1/health?mock_error=500',
    });
    expect(neutralHealth.statusCode).toBe(200);
    expect(neutralHealth.json().role).toBe('all-in-one');
  });

  it('serves /api/v1/* exclusively by default and emits RFC 8594 Deprecation headers when legacy routes are opted in', async () => {
    // Default v3 app disables legacy /api/* routes
    expect(app.server.isLegacyRoutesEnabled()).toBe(false);
    const defaultLegacyHealth = await app.server.inject({ method: 'GET', url: '/api/health' });
    expect(defaultLegacyHealth.statusCode).toBe(404);
    const defaultLegacyOpenApi = await app.server.inject({ method: 'GET', url: '/api/openapi.json' });
    expect(defaultLegacyOpenApi.statusCode).toBe(404);

    // Opt-in legacy mode mounts /api/* with Deprecation + Link headers and marks OpenAPI legacy paths deprecated
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-gw-legacy-optin-'));
    const legacyApp = await NodeStack.create({
      dataDir: legacyDir,
      enableTransitionalLegacyRoutes: true,
    });
    try {
      expect(legacyApp.server.isLegacyRoutesEnabled()).toBe(true);
      const legacyHealth = await legacyApp.server.inject({ method: 'GET', url: '/api/health' });
      expect(legacyHealth.statusCode).toBe(200);
      expect(legacyHealth.headers['deprecation']).toBe('true');
      expect(legacyHealth.headers['link']).toContain('rel="successor-version"');

      const legacySpecRes = await legacyApp.server.inject({ method: 'GET', url: '/api/openapi.json' });
      expect(legacySpecRes.statusCode).toBe(200);
      expect(legacySpecRes.headers['deprecation']).toBe('true');
      expect(legacySpecRes.json().paths['/api/health']?.get?.deprecated).toBe(true);
    } finally {
      await legacyApp.close();
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('enforces RuntimeRole HTTP plane isolation between api-gateway and control-plane nodes', async () => {
    // 1. api-gateway: serves /api/v1/health and data-plane routes; hides control plane, Admin UI, and extensions/plugin config
    const gwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-gw-role-data-'));
    const gwApp = await NodeStack.create({ dataDir: gwDir, role: 'api-gateway' });
    try {
      const gwHealth = await gwApp.server.inject({ method: 'GET', url: '/api/v1/health' });
      expect(gwHealth.statusCode).toBe(200);
      expect(gwHealth.json().role).toBe('api-gateway');

      const gwDataRoute = await gwApp.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/iam/auth/config',
      });
      expect(gwDataRoute.statusCode).toBe(200);

      const gwControlRoute = await gwApp.server.inject({
        method: 'GET',
        url: '/api/v1/control/admins/has-admins',
      });
      expect(gwControlRoute.statusCode).toBe(404);

      const gwAdminUi = await gwApp.server.inject({ method: 'GET', url: '/_/' });
      expect(gwAdminUi.statusCode).toBe(404);

      // Unmatched /_/* SPA fallback must also return 404 on api-gateway (serveAdminUi = false)
      const gwSpaFallback = await gwApp.server.inject({ method: 'GET', url: '/_/settings' });
      expect(gwSpaFallback.statusCode).toBe(404);

      // Admin UI extensions & plugin config/mutation routes must NOT be exposed on api-gateway
      for (const blockedPath of [
        '/api/v1/control/tenants/default/extensions/nav-items',
        '/api/v1/control/tenants/default/extensions/plugins',
        '/api/v1/control/tenants/default/extensions/plugins/available',
        '/api/v1/tenants/default/extensions/nav-items',
        '/api/v1/tenants/default/extensions/plugins',
        '/api/v1/tenants/default/extensions/plugins/available',
      ]) {
        const res = await gwApp.server.inject({ method: 'GET', url: blockedPath });
        expect(res.statusCode).toBe(404);
      }
      const gwEnableRes = await gwApp.server.inject({
        method: 'POST',
        url: '/api/v1/control/tenants/default/extensions/plugins/stripe/enable',
      });
      expect(gwEnableRes.statusCode).toBe(404);
    } finally {
      await gwApp.close();
      fs.rmSync(gwDir, { recursive: true, force: true });
    }

    // 1b. api-gateway with opt-in legacy routes: Link header points to tenant OpenAPI and 403 preHandlers carry Deprecation
    const gwLegacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-gw-role-legacy-'));
    const gwLegacyApp = await NodeStack.create({
      dataDir: gwLegacyDir,
      role: 'api-gateway',
      enableTransitionalLegacyRoutes: true,
    });
    try {
      const legacyOpenApi = await gwLegacyApp.server.inject({ method: 'GET', url: '/api/openapi.json' });
      expect(legacyOpenApi.statusCode).toBe(200);
      expect(legacyOpenApi.headers['deprecation']).toBe('true');
      expect(legacyOpenApi.headers['link']).toBe('</api/v1/tenants/default/openapi.json>; rel="successor-version"');

      // preHandler 403 rejection on legacy route still includes Deprecation + Link headers
      const rejectedLegacy = await gwLegacyApp.server.inject({ method: 'GET', url: '/api/collections' });
      expect(rejectedLegacy.statusCode).toBe(403);
      expect(rejectedLegacy.headers['deprecation']).toBe('true');
      expect(rejectedLegacy.headers['link']).toContain('rel="successor-version"');
    } finally {
      await gwLegacyApp.close();
      fs.rmSync(gwLegacyDir, { recursive: true, force: true });
    }

    // 2. control-plane: serves /api/v1/health, /api/v1/control/* (including extensions), Admin UI & /_/docs; hides data-plane
    const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-gw-role-ctrl-'));
    const cpApp = await NodeStack.create({ dataDir: cpDir, role: 'control-plane' });
    try {
      const cpHealth = await cpApp.server.inject({ method: 'GET', url: '/api/v1/health' });
      expect(cpHealth.statusCode).toBe(200);
      expect(cpHealth.json().role).toBe('control-plane');

      const cpControlRoute = await cpApp.server.inject({
        method: 'GET',
        url: '/api/v1/control/admins/has-admins',
      });
      expect(cpControlRoute.statusCode).toBe(200);

      const cpAdminUi = await cpApp.server.inject({ method: 'GET', url: '/_/' });
      expect(cpAdminUi.statusCode).toBe(200);

      const cpSpaFallback = await cpApp.server.inject({ method: 'GET', url: '/_/settings' });
      expect(cpSpaFallback.statusCode).toBe(200);

      // Interactive docs viewer on control-plane must reference mounted /_/openapi.json (not 404 data-plane URLs)
      const cpDocs = await cpApp.server.inject({ method: 'GET', url: '/_/docs' });
      expect(cpDocs.statusCode).toBe(200);
      expect(cpDocs.payload).not.toContain('/datastore/types.d.ts');
      const specMatch = cpDocs.payload.match(/data-url="([^"]+)"/);
      expect(specMatch).not.toBeNull();
      expect(specMatch![1]).toBe('/_/openapi.json');
      const cpSpecRes = await cpApp.server.inject({ method: 'GET', url: specMatch![1] });
      expect(cpSpecRes.statusCode).toBe(200);
      expect(cpSpecRes.json().paths['/api/v1/health']?.get).toBeDefined();

      // Admin UI /_/types.d.ts serves generated TypeScript definitions (not Admin UI HTML fallback)
      const cpTypesRes = await cpApp.server.inject({ method: 'GET', url: '/_/types.d.ts' });
      expect(cpTypesRes.statusCode).toBe(200);
      expect(cpTypesRes.headers['content-type']).toContain('text/plain');
      expect(cpTypesRes.payload).toContain('export interface');

      // Extensions endpoints on control-plane require super-admin auth & resolve tenant fail-closed
      const unauthExt = await cpApp.server.inject({
        method: 'GET',
        url: '/api/v1/control/tenants/default/extensions/plugins',
      });
      expect(unauthExt.statusCode).toBe(403);

      await cpApp.auth.createAdmin('cp-root@nodestack.dev', 'StrongPass123!');
      const { token: cpToken } = await cpApp.auth.authenticateAdmin('cp-root@nodestack.dev', 'StrongPass123!');

      const authExtPlugins = await cpApp.server.inject({
        method: 'GET',
        url: '/api/v1/control/tenants/default/extensions/plugins',
        headers: { authorization: `Bearer ${cpToken}` },
      });
      expect(authExtPlugins.statusCode).toBe(200);

      const authExtNav = await cpApp.server.inject({
        method: 'GET',
        url: '/api/v1/control/tenants/default/extensions/nav-items',
        headers: { authorization: `Bearer ${cpToken}` },
      });
      expect(authExtNav.statusCode).toBe(200);

      const authExtAvail = await cpApp.server.inject({
        method: 'GET',
        url: '/api/v1/control/tenants/default/extensions/plugins/available',
        headers: { authorization: `Bearer ${cpToken}` },
      });
      expect(authExtAvail.statusCode).toBe(200);

      const missingTenantExt = await cpApp.server.inject({
        method: 'GET',
        url: '/api/v1/control/tenants/nonexistent-tenant/extensions/plugins',
        headers: { authorization: `Bearer ${cpToken}` },
      });
      expect(missingTenantExt.statusCode).toBe(404);
      expect(missingTenantExt.json().error.code).toBe(ErrorCode.TENANT_NOT_FOUND);

      const cpDataRoute = await cpApp.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/iam/auth/config',
      });
      expect(cpDataRoute.statusCode).toBe(404);
    } finally {
      await cpApp.close();
      fs.rmSync(cpDir, { recursive: true, force: true });
    }
  });
});
