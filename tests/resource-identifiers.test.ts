import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NodeStack } from '../src/NodeStack';
import { NodeSqliteDriver } from '../src/database/drivers/NodeSqliteDriver';
import { SystemMigrations } from '../src/database/migrations/SystemMigrations';
import { generateId, generateUlid, isPrefixedUlid, ID_PREFIXES } from '../src/core/id';
import {
  slugifyResourceName,
  validateCollectionName,
  validateResourceKey,
  formatResourceId,
  parseResourceId,
} from '../src/core/resourceId';
import {
  getCanonicalScope,
  getCanonicalWildcardScope,
  isValidCanonicalScopeString,
  matchesCanonicalScope,
} from '../src/authz/canonicalScopes';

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
      appSlug: 'crm-app',
      resourceType: 'cron',
      resourceKey: 'check-email-health',
    });
    expect(parseResourceId('ns:crm-app:app:*')).toEqual({
      appSlug: 'crm-app',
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
    ns = new NodeStack({ dataDir: tmpDir, dev: true });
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

  it('assigns 30-char prefixed ULIDs and ns:<app>:<type>:<key> resourceId across all entities', async () => {
    const scope = await ns.apps.create({ name: 'CRM App', slug: 'crm-app' });
    const app = scope.app;
    expect(isPrefixedUlid(app.id, 'app')).toBe(true);
    expect(app.resourceId).toBe('ns:crm-app:app:*');

    const col = await scope.schema.createCollection({
      name: 'order_items',
      schema: [{ name: 'sku', type: 'text', required: true }],
    });
    expect(isPrefixedUlid(col.id, 'col')).toBe(true);
    expect(isPrefixedUlid(col.schema[0].id, 'fld')).toBe(true);
    expect(col.resourceId).toBe('ns:crm-app:collection:order_items');

    const rec = await scope.records.create('order_items', { sku: 'SKU-1' }, { id: 'adm', isAdmin: true });
    expect(isPrefixedUlid(rec.id, 'rec')).toBe(true);

    const fn = await scope.functions.createFunction({
      name: 'send-email',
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
    expect(fn.resourceId).toBe('ns:crm-app:function:send-email');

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
      name: "Customer's Checkout",
      enabled: true,
      triggerType: 'http',
      definition: {
        startAt: 'Done',
        states: { Done: { type: 'Pass', result: { ok: true }, end: true } },
      },
    });
    expect(isPrefixedUlid(flow.id, 'flw')).toBe(true);
    expect(flow.slug).toBe('customers-checkout');
    expect(flow.resourceId).toBe('ns:crm-app:flow:customers-checkout');

    const queue = await scope.queue.createQueue({ name: 'email-jobs' });
    expect(isPrefixedUlid(queue.id, 'que')).toBe(true);
    expect(queue.resourceId).toBe('ns:crm-app:queue:email-jobs');
    const msg = await scope.queue.send('email-jobs', { to: 'a@b.com' });
    expect(isPrefixedUlid(msg.id, 'msg')).toBe(true);

    const cron = await scope.cron.createSchedule({
      name: 'Check Email Health',
      targetType: 'function',
      targetId: fn.id,
      cronExpression: '*/15 * * * *',
    });
    expect(isPrefixedUlid(cron.id, 'crn')).toBe(true);
    expect(cron.slug).toBe('check-email-health');
    expect(cron.resourceId).toBe('ns:crm-app:cron:check-email-health');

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

    // Switchboard exposes resourceId and clean slugs (zero GUIDs)
    const entries = await scope.authz.listSwitchboardResources();
    const cronEntry = entries.find((e) => e.resourceType === 'cron' && e.resourceName === 'check-email-health');
    expect(cronEntry).toBeDefined();
    expect(cronEntry?.displayName).toBe('Check Email Health');
    expect(cronEntry?.resourceId).toBe('ns:crm-app:cron:check-email-health');

    const flowEntry = entries.find((e) => e.resourceType === 'flow' && e.resourceName === 'customers-checkout');
    expect(flowEntry).toBeDefined();
    expect(flowEntry?.displayName).toBe("Customer's Checkout");
    expect(flowEntry?.resourceId).toBe('ns:crm-app:flow:customers-checkout');
  });

  it('authorizes Cron & Flow endpoints by either slug or ULID and cascades slug renames to roles & API keys', async () => {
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
      name: 'Check Email Health',
      targetType: 'function',
      targetId: fn.id,
      cronExpression: '0 * * * *',
    });

    // Enable permissioned trigger on cron slug
    await ns.authz.setResourceAccess('cron', cron.slug, {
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

    // Trigger works via BOTH slug AND internal ULID (`crn_...`)
    const bySlugRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/cron/schedules/${cron.slug}/trigger`,
      headers: { Authorization: `ApiKey ${secretKey}` },
    });
    expect(bySlugRes.statusCode).toBe(200);
    expect(isPrefixedUlid(bySlugRes.json().id, 'crr')).toBe(true);

    const byIdRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/cron/schedules/${cron.id}/trigger`,
      headers: { Authorization: `ApiKey ${secretKey}` },
    });
    expect(byIdRes.statusCode).toBe(200);

    // Rename cron slug -> cascades to _resource_access, _roles, and _api_keys
    const renamed = await ns.cron.updateSchedule(cron.slug, { slug: 'email-health-check' });
    expect(renamed.slug).toBe('email-health-check');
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

    // Trigger now works under the new slug
    const afterRenameRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/cron/schedules/email-health-check/trigger`,
      headers: { Authorization: `ApiKey ${secretKey}` },
    });
    expect(afterRenameRes.statusCode).toBe(200);

    // Admin route also accepts slug for GET / PATCH / DELETE
    const adminGet = await ns.server.app.inject({
      method: 'GET',
      url: '/api/cron/schedules/email-health-check',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminGet.statusCode).toBe(200);
    expect(adminGet.json().id).toBe(cron.id);

    // CronService.getRuns and clearRuns accept schedule slug (NB1)
    const runsBySlug = await ns.cron.getRuns({ scheduleId: 'email-health-check' });
    expect(runsBySlug.items.length).toBeGreaterThanOrEqual(3);
    const clearedCount = await ns.cron.clearRuns('email-health-check');
    expect(clearedCount).toBeGreaterThanOrEqual(3);
    const runsAfterClear = await ns.cron.getRuns({ scheduleId: 'email-health-check' });
    expect(runsAfterClear.items.length).toBe(0);
  });

  it('authorizes Flow HTTP execution and /executions lookup by slug or ULID and cascades Flow slug renames', async () => {
    const flow = await ns.flows.createFlow({
      name: "Customer's Checkout",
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
    expect(flow.slug).toBe('customers-checkout');

    await ns.authz.setResourceAccess('flow', flow.slug, {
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

    // Execute by slug AND by ULID
    const execBySlug = await ns.server.app.inject({
      method: 'POST',
      url: `/api/flows/${flow.slug}/execute?wait=true`,
      headers: { Authorization: `ApiKey ${secretKey}` },
      payload: { input: { order: 1 } },
    });
    expect(execBySlug.statusCode).toBe(200);
    expect(isPrefixedUlid(execBySlug.json().id, 'flx')).toBe(true);

    const execById = await ns.server.app.inject({
      method: 'POST',
      url: `/api/flows/${flow.id}/execute?wait=true`,
      headers: { Authorization: `ApiKey ${secretKey}` },
      payload: { input: { order: 2 } },
    });
    expect(execById.statusCode).toBe(200);

    // GET /executions works by both slug and ULID (B2)
    const listBySlug = await ns.server.app.inject({
      method: 'GET',
      url: `/api/flows/${flow.slug}/executions`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listBySlug.statusCode).toBe(200);
    expect(listBySlug.json().items.length).toBe(2);

    const listById = await ns.server.app.inject({
      method: 'GET',
      url: `/api/flows/${flow.id}/executions`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listById.statusCode).toBe(200);
    expect(listById.json().items.length).toBe(2);

    // DELETE /executions works by slug (B2)
    const clearBySlug = await ns.server.app.inject({
      method: 'DELETE',
      url: `/api/flows/${flow.slug}/executions`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(clearBySlug.statusCode).toBe(200);

    const afterClear = await ns.server.app.inject({
      method: 'GET',
      url: `/api/flows/${flow.slug}/executions`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(afterClear.json().items.length).toBe(0);

    // Rename Flow slug -> cascades to _resource_access, _roles, _api_keys
    const renamed = await ns.flows.updateFlow(flow.slug, { slug: 'checkout-v2' });
    expect(renamed.slug).toBe('checkout-v2');
    expect(renamed.resourceId).toBe('ns:default:flow:checkout-v2');

    expect((await ns.authz.getRole(role.id))?.permissions).toEqual(['flow:checkout-v2:execute']);
    expect((await ns.apiKeys.getKey(apiKey.id))?.scopes).toEqual(['flow:checkout-v2:execute']);

    // Execution works under new slug with existing key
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
    const user = await ns.records.create(
      'users',
      {
        email: 'ops@example.com',
        password: 'Password123!',
        passwordConfirm: 'Password123!',
      },
      { id: 'adm_test', isAdmin: true }
    );

    // User already holds BOTH old-slug and new-slug permissions (causes UNIQUE collision on UPDATE)
    await ns.authz.setUserPermissions('users', user.id, [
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
    const userPerms = await ns.authz.getUserPermissions('users', user.id);
    expect(userPerms.sort()).toEqual(['cron:new-slug:read', 'cron:new-slug:trigger']);

    // _roles and _api_keys must still be cascaded and deduplicated
    const updatedRole = await ns.authz.getRole(role.id);
    expect((updatedRole?.permissions || []).sort()).toEqual(['cron:new-slug:read', 'cron:new-slug:trigger']);

    const updatedKey = await ns.apiKeys.getKey(apiKey.id);
    expect((updatedKey?.scopes || []).sort()).toEqual(['cron:new-slug:read', 'cron:new-slug:trigger']);
  });

  it('backfills NULL slugs and queue IDs BEFORE creating unique indexes in SystemMigrations (B3)', async () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mig-backfill-'));
    const dbPath = path.join(migDir, 'legacy.db');
    const driver = new NodeSqliteDriver(dbPath);
    try {
      // Simulate pre-upgrade tables missing _flows.slug, _cron_schedules.slug, and _queues.id
      driver.execSync(`
        CREATE TABLE _flows (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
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
      driver.prepareSync(
        'INSERT INTO _flows (id, name, created, updated) VALUES (?, ?, ?, ?)'
      ).run('flw_legacy1', 'Daily Sync', now, now);
      driver.prepareSync(
        'INSERT INTO _flows (id, name, created, updated) VALUES (?, ?, ?, ?)'
      ).run('flw_legacy2', 'Daily Sync', now, now);
      driver.prepareSync(
        'INSERT INTO _cron_schedules (id, name, targetType, targetId, cronExpression, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('crn_legacy1', '2026 Report', 'function', 'fn1', '0 * * * *', now, now);
      driver.prepareSync(
        'INSERT INTO _cron_schedules (id, name, targetType, targetId, cronExpression, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('crn_legacy2', '2026 Report', 'function', 'fn2', '0 * * * *', now, now);
      driver.prepareSync(
        'INSERT INTO _queues (name, created, updated) VALUES (?, ?, ?)'
      ).run('emails', now, now);
      driver.prepareSync(
        'INSERT INTO _queues (name, created, updated) VALUES (?, ?, ?)'
      ).run('webhooks', now, now);

      await SystemMigrations.run(driver);

      const flows = driver.prepareSync('SELECT id, slug FROM _flows ORDER BY id ASC').all() as any[];
      expect(flows.map((r) => r.slug)).toEqual(['daily-sync', 'daily-sync-2']);

      const crons = driver.prepareSync('SELECT id, slug FROM _cron_schedules ORDER BY id ASC').all() as any[];
      expect(crons.map((r) => r.slug)).toEqual(['cron-2026-report', 'cron-2026-report-2']);

      const queues = driver.prepareSync('SELECT id, name FROM _queues ORDER BY name ASC').all() as any[];
      expect(queues.every((q) => isPrefixedUlid(q.id, 'que'))).toBe(true);
      expect(new Set(queues.map((q) => q.id)).size).toBe(2);

      // Unique indexes must exist and enforce uniqueness
      const indexes = driver
        .prepareSync("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_flows_slug', 'idx_cron_slug', 'idx_queues_id')")
        .all() as any[];
      expect(indexes.map((i) => i.name).sort()).toEqual(['idx_cron_slug', 'idx_flows_slug', 'idx_queues_id']);

      expect(() =>
        driver
          .prepareSync('INSERT INTO _flows (id, name, slug, created, updated) VALUES (?, ?, ?, ?)')
          .run('flw_dup', 'Dup', 'daily-sync', now, now)
      ).toThrow();
    } finally {
      try {
        await driver.close();
      } catch {}
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });
});
