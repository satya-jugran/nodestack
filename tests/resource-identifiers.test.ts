import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { NodeSqliteDriver } from '../src/modules/datastore/database/drivers/NodeSqliteDriver';
import { SystemMigrations } from '../src/modules/datastore/database/migrations/SystemMigrations';
import { generateId, generateUlid, isPrefixedUlid, ID_PREFIXES } from '../src/kernel/id';
import {
  slugifyResourceName,
  slugifyTenantName,
  validateCollectionName,
  validateResourceKey,
  validateTenantSlug,
  formatResourceId,
  parseResourceId,
} from '../src/kernel/resourceId';
import {
  getCanonicalScope,
  getCanonicalWildcardScope,
  isValidCanonicalScopeString,
  matchesCanonicalScope,
} from '../src/modules/iam/authz/canonicalScopes';

describe('Core Prefixed ULID Generator & Generic Resource Identifiers', () => {
  it('generates 30-char strictly lowercase Crockford Base32 ULIDs with 3-char prefixes and monotonic ordering', () => {
    for (const prefix of ID_PREFIXES) {
      const id = generateId(prefix);
      expect(id.length).toBe(30);
      expect(isPrefixedUlid(id, prefix)).toBe(true);
      expect(id).toMatch(/^[a-z]{3}_[0-9a-hjkmnp-tv-z]{26}$/);
    }

    // 2,000 rapid sequential ULIDs must be unique and strictly lexicographically monotonic
    const generated = new Set<string>();
    let prev = '';
    const fixedNow = Date.now();
    for (let i = 0; i < 2000; i++) {
      const ulid = generateUlid(fixedNow);
      expect(ulid.length).toBe(26);
      expect(generated.has(ulid)).toBe(false);
      generated.add(ulid);
      if (prev) {
        expect(ulid > prev).toBe(true);
      }
      prev = ulid;
    }
  });

  it('slugifies human titles and strictly validates collection names, resource slugs, and resourceIds', () => {
    expect(slugifyResourceName("Customer's Checkout")).toBe('customers-checkout');
    expect(slugifyResourceName('Check Email Health!')).toBe('check-email-health');
    expect(slugifyResourceName('123 Daily Job', 'cron')).toBe('cron-123-daily-job');

    expect(validateCollectionName('Order_Items')).toBe('order_items');
    expect(() => validateCollectionName('_secret', false)).toThrow();
    expect(() => validateCollectionName('order-items', false)).toThrow();
    expect(() => validateCollectionName('123orders', false)).toThrow();
    expect(validateCollectionName('_identities', true)).toBe('_identities');

    expect(validateResourceKey('send-email', 'Function name')).toBe('send-email');
    expect(validateResourceKey('email_jobs', 'Queue name')).toBe('email_jobs');
    expect(() => validateResourceKey('my flow', 'Flow slug')).toThrow();
    expect(() => validateResourceKey('bad:colon', 'Queue name')).toThrow();
    expect(() => validateResourceKey('_internal', 'Queue name')).toThrow();
    expect(validateResourceKey('_system:flow:flw_123', 'Queue name', { allowSystemPrefix: true })).toBe(
      '_system:flow:flw_123'
    );

    const rid = formatResourceId('crm-app', 'cron', 'check-email-health');
    expect(rid).toBe('ns:crm-app:cron:check-email-health');
    expect(parseResourceId(rid)).toEqual({
      appName: 'crm-app',
      resourceType: 'cron',
      resourceKey: 'check-email-health',
    });
    expect(parseResourceId('ns:crm-app:app:*')).toEqual({
      appName: 'crm-app',
      resourceType: 'app',
      resourceKey: '*',
    });
    expect(parseResourceId('ns:crm-app:invalid:foo')).toBeNull();
    expect(parseResourceId('collections:orders')).toBeNull();
  });

  it('enforces all-singular canonical scopes cleanly with zero plural prefixes', () => {
    expect(getCanonicalScope('collection', 'order_items', 'list')).toBe('collection:order_items:list');
    expect(getCanonicalScope('collection', 'order_items', 'list', 'filtered')).toBe('collection:order_items:list:own');
    expect(getCanonicalScope('function', 'send-email', 'invoke')).toBe('function:send-email:invoke');
    expect(getCanonicalScope('flow', 'customers-checkout', 'execute')).toBe('flow:customers-checkout:execute');
    expect(getCanonicalScope('queue', 'email-jobs', 'send')).toBe('queue:email-jobs:send');
    expect(getCanonicalScope('cron', 'check-email-health', 'trigger')).toBe('cron:check-email-health:trigger');
    expect(getCanonicalScope('app', '*', 'admin')).toBe('app:admin');

    expect(getCanonicalWildcardScope('collection', 'orders', 'filtered')).toBe('collection:orders:*:own');
    expect(getCanonicalWildcardScope('flow', 'customers-checkout')).toBe('flow:customers-checkout:*');

    expect(isValidCanonicalScopeString('collection:orders:list')).toBe(true);
    expect(isValidCanonicalScopeString('function:send-email:invoke')).toBe(true);
    expect(isValidCanonicalScopeString('flow:customers-checkout:execute')).toBe(true);
    expect(isValidCanonicalScopeString('queue:email-jobs:send')).toBe(true);
    expect(isValidCanonicalScopeString('cron:check-email-health:trigger')).toBe(true);
    expect(isValidCanonicalScopeString('APP:ADMIN')).toBe(true);

    // Legacy plural prefixes are rejected cleanly (no backward-compat shims)
    expect(isValidCanonicalScopeString('collections:orders:list')).toBe(false);
    expect(isValidCanonicalScopeString('functions:send-email:invoke')).toBe(false);
    expect(isValidCanonicalScopeString('flows:checkout:execute')).toBe(false);
    expect(isValidCanonicalScopeString('queues:emails:send')).toBe(false);

    expect(matchesCanonicalScope(['cron:check-email-health:trigger'], 'cron', 'check-email-health', 'trigger')).toBe(
      true
    );
  });
});

describe('End-to-End Unified IDs, Slugs, resourceId & Slug-Based Authorization', () => {
  let tmpDir: string;
  let ns: NodeStack;
  let adminToken: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-rid-test-'));
    ns = await NodeStack.create({ enableTransitionalLegacyRoutes: true, dataDir: tmpDir, dev: true });
    await ns.defaultApp.ensureInitialized();
    await ns.auth.createAdmin('admin@rid.test', 'SuperSecret123!');
    const login = await ns.auth.authenticateAdmin('admin@rid.test', 'SuperSecret123!');
    adminToken = login.token;
  });

  afterEach(async () => {
    try {
      await ns.stop();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('assigns 30-char prefixed ULIDs, universal name + displayName, and ns:<app>:<type>:<name> resourceId across all 6 entities with zero slug fields', async () => {
    const scope = await ns.apps.create({ name: 'crm-app', displayName: 'CRM App' });
    const app = scope.app;
    expect(isPrefixedUlid(app.id, 'app')).toBe(true);
    expect(app.name).toBe('crm-app');
    expect(app.displayName).toBe('CRM App');
    expect(app.environment).toBe('development');
    expect(app.resourceId).toBe('ns:crm-app:app:*');
    expect('slug' in app).toBe(false);

    const col = await scope.schema.createCollection({
      name: 'order_items',
      displayName: 'Order Items',
      schema: [{ name: 'sku', type: 'text', required: true }],
    });
    expect(isPrefixedUlid(col.id, 'col')).toBe(true);
    expect(isPrefixedUlid(col.schema[0].id, 'fld')).toBe(true);
    expect(col.name).toBe('order_items');
    expect(col.displayName).toBe('Order Items');
    expect(col.resourceId).toBe('ns:crm-app:collection:order_items');
    expect('slug' in col).toBe(false);

    const rec = await scope.records.create('order_items', { sku: 'SKU-1' }, { id: 'adm', isAdmin: true });
    expect(isPrefixedUlid(rec.id, 'rec')).toBe(true);

    const fn = await scope.functions.createFunction({
      name: 'send-email',
      displayName: 'Send Email',
      code: 'export default async function() { return { status: 200, body: { sent: true } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });
    expect(isPrefixedUlid(fn.id, 'fnc')).toBe(true);
    expect(fn.name).toBe('send-email');
    expect(fn.displayName).toBe('Send Email');
    expect(fn.resourceId).toBe('ns:crm-app:function:send-email');
    expect('slug' in fn).toBe(false);

    // Invalid function name with spaces is rejected strictly (no silent mangling)
    await expect(
      scope.functions.createFunction({
        name: 'Bad Function Name',
        code: 'export default async function() { return { status: 200 }; }',
        enabled: true,
        methods: ['POST'],
        timeoutMs: 1000,
        memoryLimitMb: 32,
        allowedDomains: [],
        elevated: false,
        env: {},
      })
    ).rejects.toThrow(/invalid/i);

    const flow = await scope.flows.createFlow({
      displayName: "Customer's Checkout",
      enabled: true,
      triggerType: 'http',
      definition: {
        startAt: 'Done',
        states: { Done: { type: 'Pass', result: { ok: true }, end: true } },
      },
    });
    expect(isPrefixedUlid(flow.id, 'flw')).toBe(true);
    expect(flow.name).toBe('customers-checkout');
    expect(flow.displayName).toBe("Customer's Checkout");
    expect(flow.resourceId).toBe('ns:crm-app:flow:customers-checkout');
    expect('slug' in flow).toBe(false);

    const queue = await scope.queue.createQueue({ name: 'email-jobs', displayName: 'Email Jobs' });
    expect(isPrefixedUlid(queue.id, 'que')).toBe(true);
    expect(queue.name).toBe('email-jobs');
    expect(queue.displayName).toBe('Email Jobs');
    expect(queue.resourceId).toBe('ns:crm-app:queue:email-jobs');
    expect('slug' in queue).toBe(false);
    const msg = await scope.queue.send('email-jobs', { to: 'a@b.com' });
    expect(isPrefixedUlid(msg.id, 'msg')).toBe(true);

    const cron = await scope.cron.createSchedule({
      displayName: 'Check Email Health',
      targetType: 'function',
      targetId: fn.id,
      cronExpression: '*/15 * * * *',
    });
    expect(isPrefixedUlid(cron.id, 'crn')).toBe(true);
    expect(cron.name).toBe('check-email-health');
    expect(cron.displayName).toBe('Check Email Health');
    expect(cron.resourceId).toBe('ns:crm-app:cron:check-email-health');
    expect('slug' in cron).toBe(false);

    const role = await scope.authz.createRole({
      name: 'Ops',
      permissions: ['cron:check-email-health:trigger', 'flow:customers-checkout:execute'],
    });
    expect(isPrefixedUlid(role.id, 'rol')).toBe(true);

    const { apiKey } = await scope.apiKeys.createKey({
      name: 'Ops Bot',
      role: 'service',
      scopes: ['cron:check-email-health:trigger'],
    });
    expect(isPrefixedUlid(apiKey.id, 'key')).toBe(true);

    // Switchboard exposes resourceId, canonical names, and human displayNames (zero GUIDs)
    const entries = await scope.authz.listSwitchboardResources();
    const cronEntry = entries.find((e) => e.resourceType === 'cron' && e.resourceName === 'check-email-health');
    expect(cronEntry).toBeDefined();
    expect(cronEntry?.displayName).toBe('Check Email Health');
    expect(cronEntry?.resourceId).toBe('ns:crm-app:cron:check-email-health');

    const flowEntry = entries.find((e) => e.resourceType === 'flow' && e.resourceName === 'customers-checkout');
    expect(flowEntry).toBeDefined();
    expect(flowEntry?.displayName).toBe("Customer's Checkout");
    expect(flowEntry?.resourceId).toBe('ns:crm-app:flow:customers-checkout');

    const colEntry = entries.find((e) => e.resourceType === 'collection' && e.resourceName === 'order_items');
    expect(colEntry?.displayName).toBe('Order Items');
  });

  it('authorizes Cron endpoints by either canonical name or ULID and cascades name renames to roles & API keys', async () => {
    const fn = await ns.functions.createFunction({
      name: 'health-ping',
      code: 'export default async function() { return { status: 200, body: { ok: true } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });

    const cron = await ns.cron.createSchedule({
      displayName: 'Check Email Health',
      targetType: 'function',
      targetId: fn.id,
      cronExpression: '0 * * * *',
    });

    // Enable permissioned trigger on cron canonical name
    await ns.authz.setResourceAccess('cron', cron.name, {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['read', 'trigger'], rowScope: 'all' }],
    });

    const role = await ns.authz.createRole({
      name: 'CronRunner',
      permissions: ['cron:check-email-health:read', 'cron:check-email-health:trigger'],
    });

    const { apiKey, secretKey } = await ns.apiKeys.createKey({
      name: 'Cron Trigger Key',
      role: 'service',
      scopes: ['cron:check-email-health:read', 'cron:check-email-health:trigger'],
    });

    // Trigger works via BOTH canonical name AND internal ULID (`crn_...`)
    const byNameRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/cron/schedules/${cron.name}/trigger`,
      headers: { Authorization: `ApiKey ${secretKey}` },
    });
    expect(byNameRes.statusCode).toBe(200);
    expect(isPrefixedUlid(byNameRes.json().id, 'crr')).toBe(true);

    const byIdRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/cron/schedules/${cron.id}/trigger`,
      headers: { Authorization: `ApiKey ${secretKey}` },
    });
    expect(byIdRes.statusCode).toBe(200);

    // Rename cron canonical name -> cascades to _resource_access, _roles, and _api_keys
    const renamed = await ns.cron.updateSchedule(cron.name, { name: 'email-health-check' });
    expect(renamed.name).toBe('email-health-check');
    expect(renamed.displayName).toBe('Check Email Health');
    expect(renamed.resourceId).toBe('ns:default:cron:email-health-check');

    const updatedRole = await ns.authz.getRole(role.id);
    expect(updatedRole?.permissions).toEqual([
      'cron:email-health-check:read',
      'cron:email-health-check:trigger',
    ]);

    const updatedKey = await ns.apiKeys.getKey(apiKey.id);
    expect(updatedKey?.scopes).toEqual([
      'cron:email-health-check:read',
      'cron:email-health-check:trigger',
    ]);

    // Trigger now works under the new canonical name
    const afterRenameRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/cron/schedules/email-health-check/trigger`,
      headers: { Authorization: `ApiKey ${secretKey}` },
    });
    expect(afterRenameRes.statusCode).toBe(200);

    // Admin route also accepts canonical name for GET / PATCH / DELETE
    const adminGet = await ns.server.app.inject({
      method: 'GET',
      url: '/api/cron/schedules/email-health-check',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminGet.statusCode).toBe(200);
    expect(adminGet.json().id).toBe(cron.id);

    // CronService.getRuns and clearRuns accept schedule canonical name
    const runsByName = await ns.cron.getRuns({ scheduleId: 'email-health-check' });
    expect(runsByName.items.length).toBeGreaterThanOrEqual(3);
    const clearedCount = await ns.cron.clearRuns('email-health-check');
    expect(clearedCount).toBeGreaterThanOrEqual(3);
    const runsAfterClear = await ns.cron.getRuns({ scheduleId: 'email-health-check' });
    expect(runsAfterClear.items.length).toBe(0);
  });

  it('authorizes Flow HTTP execution and /executions lookup by canonical name or ULID and cascades Flow name renames', async () => {
    const flow = await ns.flows.createFlow({
      displayName: "Customer's Checkout",
      triggerType: 'http',
      enabled: true,
      definition: {
        startAt: 'Done',
        states: {
          Done: { type: 'Pass', result: { ok: true }, end: true },
        },
      },
    });
    expect(isPrefixedUlid(flow.id, 'flw')).toBe(true);
    expect(flow.name).toBe('customers-checkout');
    expect(flow.displayName).toBe("Customer's Checkout");

    await ns.authz.setResourceAccess('flow', flow.name, {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['execute'], rowScope: 'all' }],
    });

    const role = await ns.authz.createRole({
      name: 'FlowRunner',
      permissions: ['flow:customers-checkout:execute'],
    });
    const { apiKey, secretKey } = await ns.apiKeys.createKey({
      name: 'Flow Exec Key',
      role: 'service',
      scopes: ['flow:customers-checkout:execute'],
    });

    // Execute by canonical name AND by ULID
    const execByName = await ns.server.app.inject({
      method: 'POST',
      url: `/api/flows/${flow.name}/execute?wait=true`,
      headers: { Authorization: `ApiKey ${secretKey}` },
      payload: { input: { order: 1 } },
    });
    expect(execByName.statusCode).toBe(200);
    expect(isPrefixedUlid(execByName.json().id, 'flx')).toBe(true);

    const execById = await ns.server.app.inject({
      method: 'POST',
      url: `/api/flows/${flow.id}/execute?wait=true`,
      headers: { Authorization: `ApiKey ${secretKey}` },
      payload: { input: { order: 2 } },
    });
    expect(execById.statusCode).toBe(200);

    // GET /executions works by both canonical name and ULID
    const listByName = await ns.server.app.inject({
      method: 'GET',
      url: `/api/flows/${flow.name}/executions`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listByName.statusCode).toBe(200);
    expect(listByName.json().items.length).toBe(2);

    const listById = await ns.server.app.inject({
      method: 'GET',
      url: `/api/flows/${flow.id}/executions`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listById.statusCode).toBe(200);
    expect(listById.json().items.length).toBe(2);

    // DELETE /executions works by canonical name
    const clearByName = await ns.server.app.inject({
      method: 'DELETE',
      url: `/api/flows/${flow.name}/executions`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(clearByName.statusCode).toBe(200);

    const afterClear = await ns.server.app.inject({
      method: 'GET',
      url: `/api/flows/${flow.name}/executions`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(afterClear.json().items.length).toBe(0);

    // Rename Flow canonical name -> cascades to _resource_access, _roles, _api_keys
    const renamed = await ns.flows.updateFlow(flow.name, { name: 'checkout-v2' });
    expect(renamed.name).toBe('checkout-v2');
    expect(renamed.displayName).toBe("Customer's Checkout");
    expect(renamed.resourceId).toBe('ns:default:flow:checkout-v2');

    expect((await ns.authz.getRole(role.id))?.permissions).toEqual(['flow:checkout-v2:execute']);
    expect((await ns.apiKeys.getKey(apiKey.id))?.scopes).toEqual(['flow:checkout-v2:execute']);

    // Execution works under new canonical name with existing key
    const execRenamed = await ns.server.app.inject({
      method: 'POST',
      url: '/api/flows/checkout-v2/execute?wait=true',
      headers: { Authorization: `ApiKey ${secretKey}` },
      payload: { input: { order: 3 } },
    });
    expect(execRenamed.statusCode).toBe(200);
  });

  it('supports Queue HTTP lifecycle via que_ ULID, validates sendBatch, and blocks _system: access via que_ ULID (B1)', async () => {
    const queue = await ns.queue.upsertQueue({
      name: 'order-events',
      maxAttempts: 1,
      deadLetterQueue: 'order-events-dlq',
    });
    expect(isPrefixedUlid(queue.id, 'que')).toBe(true);

    await ns.authz.setResourceAccess('queue', 'order-events', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['send', 'read', 'delete'], rowScope: 'all' }],
    });
    const { secretKey: queueKey } = await ns.apiKeys.createKey({
      name: 'Order Queue Worker',
      role: 'service',
      scopes: ['queue:order-events:send', 'queue:order-events:read', 'queue:order-events:delete'],
    });

    // 1. sendBatch rejects invalid queue names with 400 and does NOT create a queue
    const badBatch = await ns.server.app.inject({
      method: 'POST',
      url: `/api/queues/${encodeURIComponent('Bad Queue:Name')}/messages`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { messages: [{ payload: { x: 1 } }] },
    });
    expect(badBatch.statusCode).toBe(400);
    expect(await ns.queue.getQueue('Bad Queue:Name')).toBeNull();

    // 2. sendBatch via que_ ULID enqueues into canonical queue and does NOT create a literal `que_...` queue
    const batchRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/queues/${queue.id}/messages`,
      headers: { Authorization: `ApiKey ${queueKey}` },
      payload: { messages: [{ payload: { seq: 1 } }, { payload: { seq: 2 } }] },
    });
    expect(batchRes.statusCode).toBe(201);
    const batchMsgs = batchRes.json();
    expect(batchMsgs.length).toBe(2);
    expect(batchMsgs[0].queue).toBe('order-events');
    const allQueues = await ns.queue.getAllQueues(false);
    expect(allQueues.some((q) => q.name === queue.id)).toBe(false);

    // 3. Single send via que_ ULID
    const singleRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/queues/${queue.id}/messages`,
      headers: { Authorization: `ApiKey ${queueKey}` },
      payload: { payload: { seq: 3 } },
    });
    expect(singleRes.statusCode).toBe(201);
    const msg3 = singleRes.json();
    expect(msg3.queue).toBe('order-events');

    // 4. Inspect, getMessage, claim, touch, ack, nack, retryDlq, deleteMessage, purge via que_ ULID
    const inspectRes = await ns.server.app.inject({
      method: 'GET',
      url: `/api/queues/${queue.id}/messages?inspect=true`,
      headers: { Authorization: `ApiKey ${queueKey}` },
    });
    expect(inspectRes.statusCode).toBe(200);
    expect(inspectRes.json().items.length).toBe(3);

    const getMsgRes = await ns.server.app.inject({
      method: 'GET',
      url: `/api/queues/${queue.id}/messages/${msg3.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(getMsgRes.statusCode).toBe(200);
    expect(getMsgRes.json().id).toBe(msg3.id);

    const claimRes = await ns.server.app.inject({
      method: 'GET',
      url: `/api/queues/${queue.id}/messages?limit=2`,
      headers: { Authorization: `ApiKey ${queueKey}` },
    });
    expect(claimRes.statusCode).toBe(200);
    const claimed = claimRes.json();
    expect(claimed.length).toBe(2);

    const touchRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/queues/${queue.id}/messages/${claimed[0].id}/touch`,
      headers: { Authorization: `ApiKey ${queueKey}` },
      payload: { extensionSeconds: 60, claimToken: claimed[0].claimToken },
    });
    expect(touchRes.statusCode).toBe(200);

    const ackRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/queues/${queue.id}/messages/${claimed[0].id}/ack`,
      headers: { Authorization: `ApiKey ${queueKey}` },
      payload: { result: { ok: true }, claimToken: claimed[0].claimToken },
    });
    expect(ackRes.statusCode).toBe(200);

    const nackRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/queues/${queue.id}/messages/${claimed[1].id}/nack`,
      headers: { Authorization: `ApiKey ${queueKey}` },
      payload: { error: 'boom', claimToken: claimed[1].claimToken },
    });
    expect(nackRes.statusCode).toBe(200);

    const retryDlqRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/queues/${queue.id}/dlq/retry`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { limit: 10 },
    });
    expect(retryDlqRes.statusCode).toBe(200);
    expect(retryDlqRes.json().retriedCount).toBeGreaterThanOrEqual(1);

    const delMsgRes = await ns.server.app.inject({
      method: 'DELETE',
      url: `/api/queues/${queue.id}/messages/${msg3.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delMsgRes.statusCode).toBe(200);

    const purgeRes = await ns.server.app.inject({
      method: 'DELETE',
      url: `/api/queues/${queue.id}/purge`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(purgeRes.statusCode).toBe(200);
    expect(purgeRes.json().purgedCount).toBeGreaterThanOrEqual(1);

    // 5. Security: _system: queue cannot be targeted via its que_ ULID (admin OR wildcard non-admin)
    const sysQueue = await ns.queue.upsertQueue({
      name: '_system:flow:flw_internaltest',
      isSystem: true,
    });
    expect(isPrefixedUlid(sysQueue.id, 'que')).toBe(true);

    const { secretKey: wildcardKey } = await ns.apiKeys.createKey({
      name: 'Wildcard Queue Key',
      role: 'service',
      scopes: ['queue:*:send', 'queue:*:read', 'queue:*:delete'],
    });

    for (const headers of [
      { Authorization: `Bearer ${adminToken}` },
      { Authorization: `ApiKey ${wildcardKey}` },
    ]) {
      const sysSend = await ns.server.app.inject({
        method: 'POST',
        url: `/api/queues/${sysQueue.id}/messages`,
        headers,
        payload: { payload: { hijack: true } },
      });
      expect(sysSend.statusCode).toBe(403);

      const sysBatch = await ns.server.app.inject({
        method: 'POST',
        url: `/api/queues/${sysQueue.id}/messages`,
        headers,
        payload: { messages: [{ payload: { hijack: true } }] },
      });
      expect(sysBatch.statusCode).toBe(403);

      const sysClaim = await ns.server.app.inject({
        method: 'GET',
        url: `/api/queues/${sysQueue.id}/messages?limit=1`,
        headers,
      });
      expect(sysClaim.statusCode).toBe(403);
    }

    const sysPurge = await ns.server.app.inject({
      method: 'DELETE',
      url: `/api/queues/${sysQueue.id}/purge`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(sysPurge.statusCode).toBe(403);

    const sysDelete = await ns.server.app.inject({
      method: 'DELETE',
      url: `/api/queues/${sysQueue.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(sysDelete.statusCode).toBe(403);

    // Verify no hijacked messages entered the system queue
    const sysInspect = await ns.queue.getMessages({ queue: sysQueue.name, includeSystem: true });
    expect(sysInspect.items.length).toBe(0);
  });

  it('deduplicates _user_permissions collisions on rename without aborting _roles and _api_keys cascade (B5)', async () => {
    const user = await ns.users.createUser(
      {
        email: 'ops@example.com',
        password: 'Password123!',
      },
      { isAdmin: true }
    );

    // User already holds BOTH old-slug and new-slug permissions (causes UNIQUE collision on UPDATE)
    await ns.authz.setUserPermissions(user.id, [
      'cron:old-slug:trigger',
      'cron:new-slug:trigger',
      'cron:old-slug:read',
    ]);

    const role = await ns.authz.createRole({
      name: 'CollisionRole',
      permissions: ['cron:old-slug:trigger', 'cron:new-slug:trigger', 'cron:old-slug:read'],
    });
    const { apiKey } = await ns.apiKeys.createKey({
      name: 'CollisionKey',
      role: 'service',
      scopes: ['cron:old-slug:trigger', 'cron:new-slug:trigger', 'cron:old-slug:read'],
    });

    await ns.authz.setResourceAccess('cron', 'old-slug', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['read', 'trigger'], rowScope: 'all' }],
    });

    await ns.authz.renameResourceAccess('cron', 'old-slug', 'new-slug');

    // _user_permissions must cleanly deduplicate without throwing
    const userPerms = await ns.authz.getUserPermissions(user.id);
    expect(userPerms.sort()).toEqual(['cron:new-slug:read', 'cron:new-slug:trigger']);

    // _roles and _api_keys must still be cascaded and deduplicated
    const updatedRole = await ns.authz.getRole(role.id);
    expect((updatedRole?.permissions || []).sort()).toEqual(['cron:new-slug:read', 'cron:new-slug:trigger']);

    const updatedKey = await ns.apiKeys.getKey(apiKey.id);
    expect((updatedKey?.scopes || []).sort()).toEqual(['cron:new-slug:read', 'cron:new-slug:trigger']);
  });

  it('backfills displayName, canonical unique name, and queue IDs BEFORE creating unique indexes in SystemMigrations', async () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mig-backfill-'));
    const dbPath = path.join(migDir, 'legacy.db');
    const driver = new NodeSqliteDriver(dbPath);
    try {
      // Simulate pre-upgrade tables missing displayName and _queues.id, with human names in _flows/_cron_schedules
      await driver.exec(`
        CREATE TABLE _flows (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          description TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          triggerType TEXT NOT NULL DEFAULT 'http',
          eventTrigger TEXT,
          definition TEXT NOT NULL DEFAULT '{}',
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
        CREATE TABLE _cron_schedules (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          targetType TEXT NOT NULL,
          targetId TEXT NOT NULL,
          cronExpression TEXT NOT NULL,
          timezone TEXT NOT NULL DEFAULT 'UTC',
          missedRunPolicy TEXT NOT NULL DEFAULT 'skip',
          enabled INTEGER NOT NULL DEFAULT 1,
          nextRunAt TEXT,
          leaseExpiresAt TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
        CREATE TABLE _queues (
          name TEXT PRIMARY KEY,
          concurrency INTEGER NOT NULL DEFAULT 0,
          visibilityTimeoutSeconds INTEGER NOT NULL DEFAULT 30,
          maxAttempts INTEGER NOT NULL DEFAULT 3,
          backoffDelayMs INTEGER NOT NULL DEFAULT 1000,
          isSystem INTEGER NOT NULL DEFAULT 0,
          strictOrder INTEGER NOT NULL DEFAULT 0,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);
      const now = new Date().toISOString();
      const t1 = '2026-01-01T00:00:00.000Z';
      const t2 = '2026-01-02T00:00:00.000Z';
      const t3 = '2026-01-03T00:00:00.000Z';
      // Older non-canonical row ('Daily Sync') collides with a newer already-canonical row ('daily-sync') (B3)
      await driver.prepare(
        'INSERT INTO _flows (id, name, created, updated) VALUES (?, ?, ?, ?)'
      ).run('flw_legacy1', 'Daily Sync', t1, t1);
      await driver.prepare(
        'INSERT INTO _flows (id, name, created, updated) VALUES (?, ?, ?, ?)'
      ).run('flw_legacy2', 'daily-sync', t2, t2);
      await driver.prepare(
        'INSERT INTO _flows (id, name, created, updated) VALUES (?, ?, ?, ?)'
      ).run('flw_legacy3', 'Other Flow', t3, t3);
      await driver.prepare(
        'INSERT INTO _cron_schedules (id, name, targetType, targetId, cronExpression, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('crn_legacy1', '2026 Report', 'function', 'fn1', '0 * * * *', t1, t1);
      await driver.prepare(
        'INSERT INTO _cron_schedules (id, name, targetType, targetId, cronExpression, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('crn_legacy2', 'cron-2026-report', 'function', 'fn2', '0 * * * *', t2, t2);
      await driver.prepare(
        'INSERT INTO _cron_schedules (id, name, targetType, targetId, cronExpression, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('crn_legacy3', 'Nightly Cleanup', 'function', 'fn3', '0 3 * * *', t3, t3);
      await driver.prepare(
        'INSERT INTO _queues (name, created, updated) VALUES (?, ?, ?)'
      ).run('emails', now, now);
      await driver.prepare(
        'INSERT INTO _queues (name, created, updated) VALUES (?, ?, ?)'
      ).run('webhooks', now, now);

      await SystemMigrations.run(driver);

      const flows = (await driver.prepare('SELECT id, name, displayName FROM _flows ORDER BY id ASC').all()) as any[];
      expect(flows.map((r) => r.name)).toEqual(['daily-sync-2', 'daily-sync', 'other-flow']);
      expect(flows.map((r) => r.displayName)).toEqual(['Daily Sync', 'daily-sync', 'Other Flow']);

      const crons = (await driver.prepare('SELECT id, name, displayName FROM _cron_schedules ORDER BY id ASC').all()) as any[];
      expect(crons.map((r) => r.name)).toEqual(['cron-2026-report-2', 'cron-2026-report', 'nightly-cleanup']);
      expect(crons.map((r) => r.displayName)).toEqual(['2026 Report', 'cron-2026-report', 'Nightly Cleanup']);

      const queues = (await driver.prepare('SELECT id, name, displayName FROM _queues ORDER BY name ASC').all()) as any[];
      expect(queues.every((q) => isPrefixedUlid(q.id, 'que'))).toBe(true);
      expect(queues.map((q) => q.displayName)).toEqual(['emails', 'webhooks']);
      expect(new Set(queues.map((q) => q.id)).size).toBe(2);

      // Unique indexes must exist and enforce uniqueness
      const indexes = (await driver
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_flows_name', 'idx_cron_name', 'idx_queues_id')")
        .all()) as any[];
      expect(indexes.map((i) => i.name).sort()).toEqual(['idx_cron_name', 'idx_flows_name', 'idx_queues_id']);

      await expect(
        driver
          .prepare('INSERT INTO _flows (id, name, displayName, created, updated) VALUES (?, ?, ?, ?, ?)')
          .run('flw_dup', 'daily-sync', 'Dup', now, now)
      ).rejects.toThrow();
    } finally {
      try {
        await driver.close();
      } catch {}
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });

  it('enforces per-app Development vs Production mode (Super-Admin only toggle, immutable names, disabled generate-mock, editable displayName, reversible downgrade)', async () => {
    // 1. Create isolated app (defaults to development)
    const scope = await ns.apps.create({ name: 'shop-app', displayName: 'Shop App' });
    expect(scope.app.environment).toBe('development');

    const col = await scope.schema.createCollection({
      name: 'products',
      displayName: 'Products',
      schema: [{ name: 'title', type: 'text', required: true }],
    });
    const fn = await scope.functions.createFunction({
      name: 'calc-tax',
      displayName: 'Calculate Tax',
      code: 'export default async function() { return { status: 200, body: { tax: 10 } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });
    const flow = await scope.flows.createFlow({
      name: 'checkout-flow',
      displayName: 'Checkout Flow',
      triggerType: 'http',
      enabled: true,
      definition: { startAt: 'Done', states: { Done: { type: 'Pass', result: { ok: true }, end: true } } },
    });
    const cron = await scope.cron.createSchedule({
      name: 'daily-digest',
      displayName: 'Daily Digest',
      targetType: 'function',
      targetId: fn.id,
      cronExpression: '0 8 * * *',
    });
    const queue = await scope.queue.upsertQueue({
      name: 'order-queue',
      displayName: 'Order Queue',
    });

    // 2. Super-Admin-only enforcement for changing environment
    await scope.authz.setResourceAccess('app', '*', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['admin'], rowScope: 'all' }],
    });
    const { secretKey: tenantAdminKey } = await scope.apiKeys.createKey({
      name: 'Tenant App Admin Key',
      role: 'service',
      scopes: ['app:admin'],
    });
    const tenantAdminAttempt = await ns.server.app.inject({
      method: 'PATCH',
      url: '/api/apps/shop-app',
      headers: { Authorization: `ApiKey ${tenantAdminKey}` },
      payload: { environment: 'production' },
    });
    expect(tenantAdminAttempt.statusCode).toBe(403);

    const localUser = await scope.users.createUser(
      { email: 'tenantadmin@shop.test', password: 'Password123!' },
      { isAdmin: true }
    );
    await scope.authz.setUserPermissions(localUser.id, ['app:admin']);
    const localLoginRes = await ns.server.app.inject({
      method: 'POST',
      url: '/api/apps/shop-app/auth/login',
      payload: { email: 'tenantadmin@shop.test', password: 'Password123!' },
    });
    expect(localLoginRes.statusCode).toBe(200);
    const localLogin = localLoginRes.json();
    const localUserAttempt = await ns.server.app.inject({
      method: 'PATCH',
      url: '/api/apps/shop-app',
      headers: { Authorization: `Bearer ${localLogin.token}`, 'x-nodestack-app': 'shop-app' },
      payload: { environment: 'production' },
    });
    expect([401, 403]).toContain(localUserAttempt.statusCode);

    // 3. In development: renames and generate-mock succeed; app name itself is always immutable
    const appRenameAttempt = await ns.server.app.inject({
      method: 'PATCH',
      url: '/api/apps/shop-app',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: 'renamed-shop' },
    });
    expect(appRenameAttempt.statusCode).toBe(400);

    const devMockRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/apps/shop-app/collections/${col.name}/generate-mock`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { count: 2 },
    });
    expect(devMockRes.statusCode).toBe(201);
    expect(devMockRes.json().count).toBe(2);

    const devRenameCol = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/collections/${col.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: 'catalog_items' },
    });
    expect(devRenameCol.statusCode).toBe(200);
    expect(devRenameCol.json().name).toBe('catalog_items');

    // 4. Super-Admin promotes app to Production
    const promoteRes = await ns.server.app.inject({
      method: 'PATCH',
      url: '/api/apps/shop-app',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { environment: 'production', displayName: 'Shop App Live' },
    });
    expect(promoteRes.statusCode).toBe(200);
    expect(promoteRes.json().environment).toBe('production');
    expect(promoteRes.json().displayName).toBe('Shop App Live');

    // 5. In Production: renaming canonical `name` on Collection, Function, Flow, Cron returns 403 PRODUCTION_IMMUTABLE
    const prodColRename = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/collections/${col.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: 'products_v2' },
    });
    expect(prodColRename.statusCode).toBe(403);
    expect(prodColRename.json().code).toBe('PRODUCTION_IMMUTABLE');

    const prodFnRename = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/functions/${fn.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: 'calc-tax-v2' },
    });
    expect(prodFnRename.statusCode).toBe(403);
    expect(prodFnRename.json().code).toBe('PRODUCTION_IMMUTABLE');

    const prodFlowRename = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/flows/${flow.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: 'checkout-flow-v2' },
    });
    expect(prodFlowRename.statusCode).toBe(403);
    expect(prodFlowRename.json().code).toBe('PRODUCTION_IMMUTABLE');

    const prodCronRename = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/cron/schedules/${cron.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: 'daily-digest-v2' },
    });
    expect(prodCronRename.statusCode).toBe(403);
    expect(prodCronRename.json().code).toBe('PRODUCTION_IMMUTABLE');

    // 6. In Production: generate-mock returns 403 PRODUCTION_MOCK_DISABLED (HTTP + Service)
    const prodMockRes = await ns.server.app.inject({
      method: 'POST',
      url: '/api/apps/shop-app/collections/catalog_items/generate-mock',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { count: 2 },
    });
    expect(prodMockRes.statusCode).toBe(403);
    expect(prodMockRes.json().code).toBe('PRODUCTION_MOCK_DISABLED');

    await expect(scope.mockData.generate('catalog_items', 2)).rejects.toThrow(/production/i);

    // 7. In Production: editing displayName STILL succeeds on all 6 resources
    const colDisp = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/collections/${col.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { displayName: 'Catalog Items Prod' },
    });
    expect(colDisp.statusCode).toBe(200);
    expect(colDisp.json().displayName).toBe('Catalog Items Prod');

    const fnDisp = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/functions/${fn.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { displayName: 'Calculate Tax Prod' },
    });
    expect(fnDisp.statusCode).toBe(200);
    expect(fnDisp.json().displayName).toBe('Calculate Tax Prod');

    const flowDisp = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/flows/${flow.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { displayName: 'Checkout Flow Prod' },
    });
    expect(flowDisp.statusCode).toBe(200);
    expect(flowDisp.json().displayName).toBe('Checkout Flow Prod');

    const cronDisp = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/cron/schedules/${cron.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { displayName: 'Daily Digest Prod' },
    });
    expect(cronDisp.statusCode).toBe(200);
    expect(cronDisp.json().displayName).toBe('Daily Digest Prod');

    const updatedQueue = await scope.queue.upsertQueue({
      name: queue.name,
      displayName: 'Order Queue Prod',
    });
    expect(updatedQueue.displayName).toBe('Order Queue Prod');

    // 8. Super-Admin downgrades back to Development -> renames & generate-mock work immediately
    const downgradeRes = await ns.server.app.inject({
      method: 'PATCH',
      url: '/api/apps/shop-app',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { environment: 'development' },
    });
    expect(downgradeRes.statusCode).toBe(200);
    expect(downgradeRes.json().environment).toBe('development');

    const reenabledRename = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/cron/schedules/${cron.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: 'daily-digest-v2' },
    });
    expect(reenabledRename.statusCode).toBe(200);
    expect(reenabledRename.json().name).toBe('daily-digest-v2');

    const reenabledMock = await ns.server.app.inject({
      method: 'POST',
      url: '/api/apps/shop-app/collections/catalog_items/generate-mock',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { count: 1 },
    });
    expect(reenabledMock.statusCode).toBe(201);

    // 9. Non-string function name returns 400 (NB2 — no TypeError)
    const nonStringFnName = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/apps/shop-app/functions/${fn.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: null },
    });
    expect(nonStringFnName.statusCode).toBe(400);
  });

  it('enforces DNS-safe RFC 1123 tenant slugs (rejects underscores and trailing hyphens; auto-derives hyphens)', async () => {
    expect(validateTenantSlug('acme-prod-1')).toBe('acme-prod-1');
    expect(validateTenantSlug('a')).toBe('a');
    expect(slugifyTenantName('My_Store_MVP!')).toBe('my-store-mvp');
    expect(slugifyTenantName('___123_demo---')).toBe('app-123-demo');

    expect(() => validateTenantSlug('my_tenant')).toThrow(/DNS-safe/i);
    expect(() => validateTenantSlug('tenant-')).toThrow(/DNS-safe/i);
    expect(() => validateTenantSlug('-tenant')).toThrow(/DNS-safe/i);
    expect(() => validateTenantSlug('1tenant')).toThrow(/DNS-safe/i);
    expect(() => validateTenantSlug('a'.repeat(64))).toThrow(/DNS-safe/i);

    await expect(
      ns.apps.create({ name: 'bad_tenant_name', displayName: 'Bad Tenant' })
    ).rejects.toThrow(/DNS-safe/i);

    await expect(
      ns.apps.create({ name: 'trailing-hyphen-', displayName: 'Trailing Hyphen' })
    ).rejects.toThrow(/DNS-safe/i);

    // Auto-derived name from displayName with underscores converts cleanly to hyphens
    const derived = await ns.apps.create({ displayName: 'Acme_Enterprise_Portal' });
    expect(derived.app.name).toBe('acme-enterprise-portal');
  });
});
