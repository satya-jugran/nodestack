import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as os from 'os';
import { NodeStack } from '../src/NodeStack';
import {
  getCanonicalScope,
  isValidCanonicalScopeString,
  matchesCanonicalScope,
} from '../src/authz/canonicalScopes';

describe('Resource Access Switchboard & Implicit Canonical Scopes', () => {
  let tmpDir: string;
  let ns: NodeStack;
  let adminToken: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-access-test-'));
    ns = new NodeStack({ dataDir: tmpDir, dev: true });
    await ns.defaultApp.ensureInitialized();
    const admin = await ns.auth.createAdmin('admin@authz.test', 'SuperSecret123!');
    const login = await ns.auth.authenticateAdmin('admin@authz.test', 'SuperSecret123!');
    adminToken = login.token;
    expect(admin.id).toBeTruthy();
  });

  afterEach(async () => {
    try {
      await ns.stop();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces PoLP: all resources default to OFF (Admin-only) even when caller carries valid canonical scopes', async () => {
    const col = await ns.schema.createCollection({
      name: 'secrets',
      schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
    });
    expect(col.rlsEnabled).toBe(false);
    await ns.records.create('secrets', { title: 'Top Secret' }, { id: 'adm', isAdmin: true });

    await ns.functions.createFunction({
      name: 'refund-payment',
      code: 'export default async function() { return { status: 200, body: { refunded: true } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });

    const scopedCaller = {
      id: 'sub_alice',
      isAdmin: false,
      authProvider: 'external_oidc' as const,
      scopes: ['collection:secrets:list', 'collection:secrets:*', 'function:refund-payment:invoke', '*'],
    };

    // Denied because switch is OFF on both resources
    await expect(ns.records.getList('secrets', {}, scopedCaller)).rejects.toThrow(/Admin-only|disabled/i);
    const fnDec = await ns.authz.authorizeEntity(scopedCaller, 'function', 'refund-payment', 'invoke');
    expect(fnDec.allowed).toBe(false);

    // Admin still has access
    const adminList = await ns.records.getList('secrets', {}, { id: 'adm', isAdmin: true });
    expect(adminList.items).toHaveLength(1);
  });

  it('supports mixed Collection rules (Public Read + Permissioned Filtered :own + Permissioned All Rows) and syncs rlsEnabled', async () => {
    const col = await ns.schema.createCollection({
      name: 'deals',
      schema: [
        { id: 'f_title', name: 'title', type: 'text', required: true },
        { id: 'f_owner', name: 'owner', type: 'text', required: true },
        { id: 'f_status', name: 'status', type: 'text', required: false },
      ],
    });
    expect(col.rlsEnabled).toBe(false);

    await ns.records.create('deals', { title: 'Alice Deal', owner: 'id_alice', status: 'draft' }, { id: 'adm', isAdmin: true });
    await ns.records.create('deals', { title: 'Bob Public Deal', owner: 'id_bob', status: 'public' }, { id: 'adm', isAdmin: true });
    await ns.records.create('deals', { title: 'Bob Private Deal', owner: 'id_bob', status: 'draft' }, { id: 'adm', isAdmin: true });

    // Flip deals ON with 3 distinct rules:
    // 1. Public can list/view published deals (filtered)
    // 2. Permissioned (:own) can list/view/export own deals
    // 3. Permissioned (all) can list/view all deals
    const saved = await ns.authz.setResourceAccess('collection', 'deals', {
      enabled: true,
      rules: [
        { subject: 'public', actions: ['list', 'view'], rowScope: 'filtered', condition: 'status = "public"' },
        { subject: 'permissioned', actions: ['list', 'view', 'export'], rowScope: 'filtered', condition: 'owner = @request.auth.identityId' },
        { subject: 'permissioned', actions: ['list', 'view'], rowScope: 'all' },
      ],
    });
    expect(saved.enabled).toBe(true);
    expect(saved.canonicalScopes).toContain('collection:deals:list:own');
    expect(saved.canonicalScopes).toContain('collection:deals:export:own');
    expect(saved.canonicalScopes).toContain('collection:deals:list');

    // Verify Collection.rlsEnabled synced to true
    const refreshedCol = await ns.schema.getCollectionOrThrow('deals');
    expect(refreshedCol.rlsEnabled).toBe(true);

    // Anonymous guest sees only public deals
    const anonList = await ns.records.getList('deals', {}, null);
    expect(anonList.items.map((r) => r.title)).toEqual(['Bob Public Deal']);

    // Sales Rep carrying :own scope sees Alice's deal OR public deals (additive OR), NOT Bob's private deal
    const salesRep = {
      id: 'sub_alice',
      identityId: 'id_alice',
      isAdmin: false,
      authProvider: 'external_oidc' as const,
      scopes: ['collection:deals:list:own', 'collection:deals:export:own'],
    };
    const repList = await ns.records.getList('deals', {}, salesRep);
    expect(repList.items.map((r) => r.title).sort()).toEqual(['Alice Deal', 'Bob Public Deal']);

    // Export enforces :own RLS filter (public rule does not include export!)
    const exported = await ns.records.exportRecords('deals', 'json', {}, salesRep);
    const exportedItems = JSON.parse(String(exported.data));
    expect(exportedItems.map((r: any) => r.title)).toEqual(['Alice Deal']);

    // Manager carrying base canonical scope 'collection:deals:list' sees ALL rows
    const manager = {
      id: 'sub_mgr',
      identityId: 'id_mgr',
      isAdmin: false,
      authProvider: 'external_oidc' as const,
      scopes: ['collection:deals:list'],
    };
    const mgrList = await ns.records.getList('deals', {}, manager);
    expect(mgrList.items).toHaveLength(3);

    // Flipping deals OFF immediately locks everyone out and syncs rlsEnabled=false
    await ns.authz.setResourceAccess('collection', 'deals', { enabled: false, rules: saved.rules });
    expect((await ns.schema.getCollectionOrThrow('deals')).rlsEnabled).toBe(false);
    await expect(ns.records.getList('deals', {}, manager)).rejects.toThrow(/Admin-only|disabled/i);
  });

  it('enforces Implicit Canonical Scopes across Functions, Flows, Queues, Crons, and Switchboard HTTP API', async () => {
    await ns.functions.createFunction({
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
    await ns.flows.createFlow({
      name: 'approve-order',
      enabled: true,
      triggerType: 'http',
      definition: { startAt: 'Done', states: { Done: { type: 'Pass', result: { ok: true }, end: true } } },
    });
    await ns.queue.upsertQueue({ name: 'emails' });
    const schedule = await ns.cron.createSchedule({
      name: 'nightly-sync',
      cronExpression: '0 0 * * *',
      targetType: 'function',
      targetId: 'send-email',
      enabled: true,
    });

    // Enable via HTTP PUT /api/auth/access/:resourceType/:resourceName
    const putFn = await ns.server.app.inject({
      method: 'PUT',
      url: '/api/auth/access/function/send-email',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { enabled: true, rules: [{ subject: 'permissioned', actions: ['invoke'] }] },
    });
    expect(putFn.statusCode).toBe(200);
    expect(putFn.json().canonicalScopes).toEqual(['function:send-email:invoke']);

    await ns.authz.setResourceAccess('flow', 'approve-order', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['execute'] }],
    });
    await ns.authz.setResourceAccess('queue', 'emails', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['send', 'read'] }],
    });
    await ns.authz.setResourceAccess('cron', schedule.name, {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['read', 'trigger'] }],
    });

    // Switchboard list & Canonical Scope Catalog
    const listRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/auth/access',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    const items = listRes.json().items as any[];
    expect(items.some((i) => i.resourceType === 'function' && i.resourceName === 'send-email' && i.enabled)).toBe(true);
    expect(items.some((i) => i.resourceType === 'app' && i.resourceName === '*')).toBe(true);

    const catRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/auth/permissions',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(catRes.statusCode).toBe(200);
    expect(catRes.json().scopes).toEqual(
      expect.arrayContaining([
        'function:send-email:invoke',
        'flow:approve-order:execute',
        'queue:emails:send',
        'queue:emails:read',
        `cron:${schedule.name}:read`,
        `cron:${schedule.name}:trigger`,
      ])
    );

    // Bare '*' NEVER grants access
    const wildcardKey = await ns.apiKeys.createKey({ name: 'Wildcard', role: 'service', scopes: ['*'] });
    const fnDenied = await ns.server.app.inject({
      method: 'POST',
      url: '/api/functions/send-email/invoke',
      headers: { 'x-api-key': wildcardKey.secretKey },
      payload: {},
    });
    expect(fnDenied.statusCode).toBe(403);

    // Exact canonical scopes grant access; cron mutations stay strictly 403
    const opsKey = await ns.apiKeys.createKey({
      name: 'Ops Canonical Key',
      role: 'service',
      scopes: [
        'function:send-email:invoke',
        'flow:approve-order:execute',
        'queue:emails:send',
        `cron:${schedule.name}:read`,
        `cron:${schedule.name}:trigger`,
      ],
    });
    expect(
      (await ns.server.app.inject({ method: 'POST', url: '/api/functions/send-email/invoke', headers: { 'x-api-key': opsKey.secretKey }, payload: {} })).statusCode
    ).toBe(200);
    expect(
      (await ns.server.app.inject({ method: 'POST', url: `/api/cron/schedules/${schedule.id}/trigger`, headers: { 'x-api-key': opsKey.secretKey } })).statusCode
    ).toBe(200);
    expect(
      (await ns.server.app.inject({ method: 'DELETE', url: `/api/cron/schedules/${schedule.id}`, headers: { 'x-api-key': opsKey.secretKey } })).statusCode
    ).toBe(403);
    // Reject invalid cron:write action
    await expect(
      ns.authz.setResourceAccess('cron', schedule.id, {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['write' as any] }],
      })
    ).rejects.toThrow(/Invalid action 'write'/i);
  });

  it('hydrates Local Auth _user_permissions identically to External OIDC & API Keys, prevents self-assignment, and supports live SSE revocation for app:admin', async () => {
    const port = 18900 + Math.floor(Math.random() * 900);
    await ns.start(port);
    const baseUrl = `http://127.0.0.1:${port}`;

    await ns.schema.createCollection({
      name: 'admin_vault',
      rlsEnabled: false,
      schema: [{ id: 'f_secret', name: 'secret', type: 'text', required: true }],
    });
    await ns.schema.createCollection({
      name: 'notes',
      schema: [
        { id: 'f_body', name: 'body', type: 'text', required: true },
        { id: 'f_owner', name: 'owner', type: 'text', required: true },
      ],
    });
    await ns.authz.setResourceAccess('collection', 'notes', {
      enabled: true,
      rules: [
        { subject: 'permissioned', actions: ['list', 'view'], rowScope: 'filtered', condition: 'owner = @request.auth.id' },
      ],
    });
    // Allow users self-update to test that local users can NEVER self-assign scopes
    await ns.authz.setResourceAccess('collection', 'users', {
      enabled: true,
      rules: [{ subject: 'authenticated', actions: ['view', 'update'], rowScope: 'filtered', condition: 'id = @request.auth.id' }],
    });

    const alice = await ns.records.create(
      'users',
      { email: 'alice@local.test', password: 'Password123!', name: 'Alice' },
      { id: 'adm', isAdmin: true }
    );
    await ns.records.create('notes', { body: 'Alice Note', owner: alice.id }, { id: 'adm', isAdmin: true });
    await ns.records.create('notes', { body: 'Other Note', owner: 'other_user' }, { id: 'adm', isAdmin: true });

    const { token: aliceToken } = await ns.auth.authenticateRecord('users', 'alice@local.test', 'Password123!');

    // Before assignment -> 403 on notes
    const deniedBefore = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/notes/records',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(deniedBefore.statusCode).toBe(403);

    // Self-PATCH trying to inject scopes is ignored (scopes is reserved!)
    await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/collections/users/records/${alice.id}`,
      headers: { Authorization: `Bearer ${aliceToken}` },
      payload: { name: 'Alice Hacker', scopes: ['collection:notes:list:own', 'app:admin'] },
    });
    const stillDenied = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/notes/records',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(stillDenied.statusCode).toBe(403);

    // Admin assigns canonical scope via PUT /api/auth/users/users/:id/permissions -> takes effect immediately without re-login!
    const assignRes = await ns.server.app.inject({
      method: 'PUT',
      url: `/api/auth/users/users/${alice.id}/permissions`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { permissions: ['collection:notes:list:own'] },
    });
    expect(assignRes.statusCode).toBe(200);

    const allowedAfter = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/notes/records',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(allowedAfter.statusCode).toBe(200);
    expect(allowedAfter.json().items.map((r: any) => r.body)).toEqual(['Alice Note']);

    // Enable App Admin switch (must reject public/authenticated)
    await expect(
      ns.authz.setResourceAccess('app', '*', { enabled: true, rules: [{ subject: 'authenticated', actions: ['admin'] }] })
    ).rejects.toThrow(/only permits subject mode 'permissioned'/i);
    await ns.authz.setResourceAccess('app', '*', { enabled: true, rules: [{ subject: 'permissioned', actions: ['admin'] }] });

    // Assign app:admin to Alice -> elevates to tenant App Admin (never super-admin!) and works with live SSE
    await ns.authz.setUserPermissions('users', alice.id, ['app:admin']);

    const connectSse = (headers: Record<string, string>) =>
      new Promise<{ clientId: string; events: any[]; isClosed: () => boolean; close: () => void }>((resolve, reject) => {
        const events: any[] = [];
        let clientId = '';
        let closed = false;
        const req = http.get(`${baseUrl}/api/realtime`, { headers }, (res) => {
          res.on('close', () => { closed = true; });
          res.on('end', () => { closed = true; });
          let buffer = '';
          res.on('data', (chunk) => {
            buffer += chunk.toString();
            const chunks = buffer.split('\n\n');
            buffer = chunks.pop() || '';
            for (const block of chunks) {
              const eventMatch = block.match(/event:\s*([^\r\n]+)/);
              const dataMatch = block.match(/data:\s*(\{.*\})/);
              if (!dataMatch) continue;
              const eventName = eventMatch ? eventMatch[1].trim() : 'message';
              const parsed = JSON.parse(dataMatch[1]);
              if (eventName === 'NS_CONNECT' && !clientId) {
                clientId = parsed.clientId;
                resolve({
                  clientId,
                  events,
                  isClosed: () => closed,
                  close: () => { try { req.destroy(); res.destroy(); } catch {} },
                });
              } else {
                events.push({ event: eventName, data: parsed });
              }
            }
          });
        });
        req.on('error', (err) => { if (!clientId) reject(err); });
      });

    const sse = await connectSse({ Authorization: `Bearer ${aliceToken}` });
    try {
      const subRes = await fetch(`${baseUrl}/api/realtime`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({ clientId: sse.clientId, subscriptions: ['admin_vault'] }),
      });
      expect(subRes.status).toBe(204);

      const v1 = await ns.records.create('admin_vault', { secret: 's1' }, { id: 'adm', isAdmin: true });
      await new Promise((r) => setTimeout(r, 120));
      expect(sse.events.some((e) => e.data?.record?.id === v1.id)).toBe(true);

      // Revoking Alice's app:admin permission closes her open SSE stream immediately!
      await ns.authz.setUserPermissions('users', alice.id, []);
      const v2 = await ns.records.create('admin_vault', { secret: 's2' }, { id: 'adm', isAdmin: true });
      await new Promise((r) => setTimeout(r, 150));
      expect(sse.events.some((e) => e.data?.record?.id === v2.id)).toBe(false);
      expect(sse.isClosed()).toBe(true);
    } finally {
      sse.close();
    }

    // Deleting Alice cascades _user_permissions cleanup
    await ns.authz.setUserPermissions('users', alice.id, ['collection:notes:list:own']);
    await ns.records.delete('users', alice.id, { id: 'adm', isAdmin: true });
    expect(await ns.authz.getUserPermissions('users', alice.id)).toEqual([]);
  });

  it('prevents in-flight loadAllAccessConfigs() from repopulating stale rows after clearCache() and cleans up case-insensitively', async () => {
    await ns.schema.createCollection({
      name: 'cache_items',
      schema: [{ id: 'f_name', name: 'name', type: 'text' }],
    });
    await ns.authz.setResourceAccess('collection', 'cache_items', {
      enabled: true,
      rules: [{ subject: 'public', actions: ['list'], rowScope: 'all' }],
    });

    ns.authz.clearCache();
    const origAll = ns.defaultApp.db.all.bind(ns.defaultApp.db);
    let releaseFirst!: () => void;
    const started = new Promise<void>((r) => {
      let intercepted = false;
      (ns.defaultApp.db as any).all = async (sql: string, ...params: any[]) => {
        if (!intercepted && sql.includes('_resource_access')) {
          intercepted = true;
          const staleRows = await origAll(sql, ...params);
          r();
          await new Promise<void>((res) => { releaseFirst = res; });
          return staleRows;
        }
        return origAll(sql, ...params);
      };
    });

    try {
      const inflight = ns.authz.getResourceAccess('collection', 'cache_items');
      await started;

      // Disable in DB & clear cache while first load is in flight
      await ns.defaultApp.db.prepare("UPDATE _resource_access SET enabled = 0 WHERE resourceName = 'cache_items'").run();
      ns.authz.clearCache();

      releaseFirst();
      await inflight;

      const fresh = await ns.authz.getResourceAccess('collection', 'cache_items');
      expect(fresh?.enabled).toBe(false);
    } finally {
      (ns.defaultApp.db as any).all = origAll;
    }

    // Case-insensitive rename & delete cleanup
    await ns.authz.setResourceAccess('function', 'My-Fn', {
      enabled: true,
      rules: [{ subject: 'public', actions: ['invoke'] }],
    });
    await ns.authz.renameResourceAccess('function', 'my-fn', 'renamed-fn');
    expect((await ns.authz.getResourceAccess('function', 'RENAMED-FN'))?.resourceName).toBe('renamed-fn');
    await ns.authz.deleteResourceAccess('function', 'RENAMED-FN');
    expect(await ns.authz.getResourceAccess('function', 'renamed-fn')).toBeNull();
  });

  it('prevents anonymous event-triggered flows from fabricating an authenticated runtime actor and keeps wildcard service keys non-admin', async () => {
    await ns.schema.createCollection({
      name: 'public_leads',
      schema: [{ id: 'f_note', name: 'note', type: 'text', required: true }],
    });
    await ns.authz.setResourceAccess('collection', 'public_leads', {
      enabled: true,
      rules: [{ subject: 'public', actions: ['create'], rowScope: 'all' }],
    });
    await ns.functions.createFunction({
      name: 'auth-only-enricher',
      code: 'export default async function(core, ctx) { return { status: 200, body: { isAdmin: Boolean(ctx.request.auth?.isAdmin) } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });
    await ns.authz.setResourceAccess('function', 'auth-only-enricher', {
      enabled: true,
      rules: [{ subject: 'authenticated', actions: ['invoke'] }],
    });

    const flow = await ns.flows.createFlow({
      name: 'lead-created-flow',
      enabled: true,
      triggerType: 'event',
      eventTrigger: 'public_leads:create',
      definition: {
        startAt: 'CallEnricher',
        states: { CallEnricher: { type: 'Task', function: 'auth-only-enricher', end: true } },
      },
    });

    const createRes = await ns.server.app.inject({
      method: 'POST',
      url: '/api/collections/public_leads/records',
      payload: { note: 'Hello from anon' },
    });
    expect(createRes.statusCode).toBe(201);

    let exec: any = null;
    for (let i = 0; i < 30; i++) {
      const res = await ns.flows.getExecutions({ flowId: flow.id, perPage: 5 });
      if (res.items.length > 0 && res.items[0].status !== 'running' && res.items[0].status !== 'queued') {
        exec = res.items[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(exec).toBeTruthy();
    expect(exec.status).toBe('failed');
    expect(exec.actorId).toBe('event:public_leads:create');
    expect(exec.actor).toBeNull();

    // Wildcard '*' service key is denied on /api/logs/ingest and non-admin in testFunction
    const { secretKey: wildcardServiceKey } = await ns.apiKeys.createKey({
      name: 'Wildcard Service Key',
      role: 'service',
      scopes: ['*'],
    });
    expect(
      (await ns.server.app.inject({
        method: 'POST',
        url: '/api/logs/ingest',
        headers: { 'x-api-key': wildcardServiceKey },
        payload: { level: 'info', message: 'denied' },
      })).statusCode
    ).toBe(403);
    const fn = await ns.functions.getFunctionByName('auth-only-enricher');
    const testResult = await ns.functions.testFunction(fn!.id, {
      headers: { 'x-api-key': wildcardServiceKey },
    });
    expect(testResult.status).toBe('success');
    expect(testResult.body?.isAdmin).toBe(false);
  });

  it('excludes internal system and underscore-prefixed collections from switchboard and permission catalog', async () => {
    await ns.schema.createCollection({
      name: '_stripe_customers',
      type: 'base',
      system: true,
      schema: [{ id: 'f_cid', name: 'customer_id', type: 'text' }],
    });
    await ns.schema.createCollection({
      name: '_webhook_logs',
      type: 'base',
      system: true,
      schema: [{ id: 'f_evt', name: 'event', type: 'text' }],
    });
    await ns.schema.createCollection({
      name: 'invoices',
      type: 'base',
      schema: [{ id: 'f_amt', name: 'amount', type: 'number' }],
    });

    const resources = await ns.authz.listSwitchboardResources({ resourceType: 'collection' });
    const names = resources.map((r) => r.resourceName);
    expect(names).toContain('invoices');
    expect(names).not.toContain('_stripe_customers');
    expect(names).not.toContain('_webhook_logs');

    const catalog = await ns.authz.getPermissionCatalog();
    expect(catalog.resources.some((r) => r.resourceName === '_stripe_customers' || r.resourceName === '_webhook_logs')).toBe(false);
    expect(catalog.scopes.some((s) => s.includes('_stripe_customers') || s.includes('_webhook_logs'))).toBe(false);
  });

  it('does not trigger duplicate key error when syncing rlsEnabled on async drivers (Postgres/MSSQL) with warm cache', async () => {
    await ns.schema.createCollection({
      name: 'pg_orders',
      type: 'base',
      rlsEnabled: false,
      schema: [{ id: 'f_total', name: 'total', type: 'number' }],
    });

    // Warm the in-memory accessCache before saving
    await ns.authz.listSwitchboardResources();

    // Force async syncCollectionRlsState path (as used by PostgresDriver / MssqlDriver)
    const origHasSync = (ns.authz as any).hasSyncDriver.bind(ns.authz);
    (ns.authz as any).hasSyncDriver = () => false;
    try {
      const saved = await ns.authz.setResourceAccess('collection', 'pg_orders', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['list', 'view'], rowScope: 'all' }],
      });
      expect(saved.enabled).toBe(true);
      expect(saved.canonicalScopes).toEqual(['collection:pg_orders:list', 'collection:pg_orders:view']);

      // Simulate SchemaService async lifecycle hook firing again
      await ns.authz.syncCollectionRlsState('pg_orders', true);
      const col = await ns.schema.getCollectionOrThrow('pg_orders');
      expect(col.rlsEnabled).toBe(true);
    } finally {
      (ns.authz as any).hasSyncDriver = origHasSync;
    }
  });

  it('supports Local Auth Roles + optional Direct Permissions union with instant propagation and OIDC lockout', async () => {
    await ns.schema.createCollection({
      name: 'articles',
      type: 'base',
      schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
    });
    await ns.authz.setResourceAccess('collection', 'articles', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['list', 'view', 'create', 'delete'], rowScope: 'all' }],
    });
    await ns.records.create('articles', { title: 'Hello Roles' }, { id: 'adm', isAdmin: true });

    const bob = await ns.records.create(
      'users',
      { email: 'bob@example.com', password: 'BobPassword123!' },
      { id: 'adm', isAdmin: true }
    );
    const { token: bobToken } = await ns.auth.authenticateRecord('users', 'bob@example.com', 'BobPassword123!');

    // Initially Bob has no roles and no direct permissions -> 403 on articles
    expect(
      (await ns.server.app.inject({
        method: 'GET',
        url: '/api/collections/articles/records',
        headers: { Authorization: `Bearer ${bobToken}` },
      })).statusCode
    ).toBe(403);

    // 1. Create a Local Role "Editor" with list + create
    const roleCreateRes = await ns.server.app.inject({
      method: 'POST',
      url: '/api/auth/roles',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: {
        name: 'Editor',
        description: 'Can read and create articles',
        permissions: ['collection:articles:list', 'collection:articles:create'],
      },
    });
    expect(roleCreateRes.statusCode).toBe(201);
    const editorRole = roleCreateRes.json();
    expect(editorRole.name).toBe('Editor');

    // 2. Assign "Editor" role + direct override "collection:articles:delete" to Bob in one PUT
    const assignRes = await ns.server.app.inject({
      method: 'PUT',
      url: `/api/auth/users/users/${bob.id}/permissions`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: {
        roleIds: [editorRole.id],
        permissions: ['collection:articles:delete'],
      },
    });
    expect(assignRes.statusCode).toBe(200);
    const detail = assignRes.json();
    expect(detail.roleIds).toEqual([editorRole.id]);
    expect(detail.permissions).toEqual(['collection:articles:delete']);
    expect(detail.effectivePermissions).toEqual([
      'collection:articles:create',
      'collection:articles:delete',
      'collection:articles:list',
    ]);

    // 3. Existing JWT works immediately (no re-login): can list (via role), create (via role), delete (via direct), NOT view
    expect(
      (await ns.server.app.inject({
        method: 'GET',
        url: '/api/collections/articles/records',
        headers: { Authorization: `Bearer ${bobToken}` },
      })).statusCode
    ).toBe(200);

    const createdArt = await ns.server.app.inject({
      method: 'POST',
      url: '/api/collections/articles/records',
      headers: { Authorization: `Bearer ${bobToken}` },
      payload: { title: 'By Bob' },
    });
    expect(createdArt.statusCode).toBe(201);
    const artId = createdArt.json().id;

    expect(
      (await ns.server.app.inject({
        method: 'GET',
        url: `/api/collections/articles/records/${artId}`,
        headers: { Authorization: `Bearer ${bobToken}` },
      })).statusCode
    ).toBe(403);

    // 4. Updating Editor role to include view propagates immediately to Bob's existing JWT
    const patchRoleRes = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/auth/roles/${editorRole.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { permissions: ['collection:articles:list', 'collection:articles:view'] },
    });
    expect(patchRoleRes.statusCode).toBe(200);

    expect(
      (await ns.server.app.inject({
        method: 'GET',
        url: `/api/collections/articles/records/${artId}`,
        headers: { Authorization: `Bearer ${bobToken}` },
      })).statusCode
    ).toBe(200);

    // Bob can still delete (direct override), and create is now revoked since removed from Editor role
    expect(
      (await ns.server.app.inject({
        method: 'POST',
        url: '/api/collections/articles/records',
        headers: { Authorization: `Bearer ${bobToken}` },
        payload: { title: 'Denied Now' },
      })).statusCode
    ).toBe(403);
    expect(
      (await ns.server.app.inject({
        method: 'DELETE',
        url: `/api/collections/articles/records/${artId}`,
        headers: { Authorization: `Bearer ${bobToken}` },
      })).statusCode
    ).toBe(204);

    // 5. Deleting Editor role immediately revokes its inherited permissions (direct override stays)
    const delRoleRes = await ns.server.app.inject({
      method: 'DELETE',
      url: `/api/auth/roles/${editorRole.id}`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRoleRes.statusCode).toBe(204);
    expect(
      (await ns.server.app.inject({
        method: 'GET',
        url: '/api/collections/articles/records',
        headers: { Authorization: `Bearer ${bobToken}` },
      })).statusCode
    ).toBe(403);
    expect(await ns.authz.getUserPermissions('users', bob.id)).toEqual(['collection:articles:delete']);

    // 6. Deleting Bob cascades _user_permissions & _user_roles cleanup
    const r2 = await ns.authz.createRole({ name: 'Reader', permissions: ['collection:articles:list'] });
    await ns.authz.setUserRoles('users', bob.id, [r2.id]);
    await ns.records.delete('users', bob.id, { id: 'adm', isAdmin: true });
    expect(await ns.authz.getUserPermissions('users', bob.id)).toEqual([]);
    expect(await ns.authz.getUserRoles('users', bob.id)).toEqual([]);

    // 7. External OIDC app rejects local role mutations with 403 EXTERNAL_AUTH_ENFORCED
    const oidcApp = await ns.apps.create({
      name: 'oidc-tenant',
      displayName: 'OIDC Tenant',
      authMode: 'external_oidc',
      authConfig: {
        oidc: {
          issuer: 'https://auth.example.com/p1',
          audience: 'urn:app:oidc-tenant',
        },
      },
    });
    const blockedRoleRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/apps/${oidcApp.app.name}/auth/roles`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { name: 'Blocked', permissions: [] },
    });
    expect(blockedRoleRes.statusCode).toBe(403);
    expect(blockedRoleRes.json().code).toBe('EXTERNAL_AUTH_ENFORCED');
  });

  it('reports collections created with rlsEnabled: true and no _resource_access row as Admin-only (enabled: false) across switchboard, catalog, and runtime', async () => {
    const col = await ns.schema.createCollection({
      name: 'invoices',
      rlsEnabled: true,
      schema: [{ id: 'f_num', name: 'number', type: 'text', required: true }],
    });
    expect(col.rlsEnabled).toBe(true);

    // Switchboard, catalog, and single-resource endpoint must all agree: enabled === false
    const listRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/auth/access',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    const invEntry = listRes.json().items.find(
      (i: any) => i.resourceType === 'collection' && i.resourceName === 'invoices'
    );
    expect(invEntry).toBeDefined();
    expect(invEntry.enabled).toBe(false);

    const singleRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/auth/access/collection/invoices',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(singleRes.statusCode).toBe(200);
    expect(singleRes.json().enabled).toBe(false);

    const catalog = await ns.authz.getPermissionCatalog();
    expect(catalog.resources.find((r) => r.resourceName === 'invoices')).toBeUndefined();

    // Runtime must reject non-admin callers with 403
    const caller = {
      id: 'u_inv',
      isAdmin: false,
      authProvider: 'external_oidc' as const,
      scopes: ['collection:invoices:list', 'collection:invoices:*'],
    };
    await expect(ns.records.getList('invoices', {}, caller)).rejects.toThrow(/Admin-only|disabled/i);
  });

  it('simulates collection export using authorizeCollectionList and returns effectiveRowFilter on RLS-filtered collections', async () => {
    await ns.schema.createCollection({
      name: 'deals',
      schema: [
        { id: 'f_title', name: 'title', type: 'text', required: true },
        { id: 'f_owner', name: 'owner', type: 'text' },
      ],
    });

    await ns.authz.setResourceAccess('collection', 'deals', {
      enabled: true,
      rules: [
        {
          subject: 'permissioned',
          actions: ['list', 'export'],
          rowScope: 'filtered',
          condition: 'owner = @request.auth.identityId',
        },
      ],
    });

    // Caller with :own export scope gets ALLOW + effectiveRowFilter
    const allowSim = await ns.authz.simulate({
      subjectType: 'permissioned',
      scopes: ['collection:deals:export:own'],
      identityId: 'id_seller_1',
      resourceType: 'collection',
      resourceName: 'deals',
      action: 'export',
    });
    expect(allowSim.allowed).toBe(true);
    expect(allowSim.effectiveRowFilter).toContain('owner');

    // Caller without export scope gets DENY
    const denySim = await ns.authz.simulate({
      subjectType: 'permissioned',
      scopes: ['collection:deals:list:own'],
      identityId: 'id_seller_1',
      resourceType: 'collection',
      resourceName: 'deals',
      action: 'export',
    });
    expect(denySim.allowed).toBe(false);
    expect(denySim.effectiveRowFilter).toBeNull();
  });

  it('atomically rejects PUT /users/:collection/:recordId/permissions when permissions are invalid without persisting roleIds', async () => {
    await ns.schema.createCollection({
      name: 'reports',
      schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
    });
    await ns.authz.setResourceAccess('collection', 'reports', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['list'], rowScope: 'all' }],
    });

    const user = await ns.records.create(
      'users',
      { email: 'atomic@example.com', password: 'Password123!' },
      { id: 'adm', isAdmin: true }
    );
    const login = await ns.auth.authenticateRecord('users', 'atomic@example.com', 'Password123!');
    const role = await ns.authz.createRole({
      name: 'ReportViewer',
      permissions: ['collection:reports:list'],
    });

    // Invalid permission alongside valid roleId must fail 400 and leave roles untouched
    const badRes = await ns.server.app.inject({
      method: 'PUT',
      url: `/api/auth/users/users/${user.id}/permissions`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: {
        roleIds: [role.id],
        permissions: ['invalid scope with spaces'],
      },
    });
    expect(badRes.statusCode).toBe(400);

    // Role was NOT granted in DB and live session still receives 403
    expect(await ns.authz.getUserRoles('users', user.id)).toEqual([]);
    expect((await ns.authz.getUserAccessDetail('users', user.id)).effectivePermissions).toEqual([]);
    const deniedRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/reports/records',
      headers: { Authorization: `Bearer ${login.token}` },
    });
    expect(deniedRes.statusCode).toBe(403);
  });

  it('elevates a local user to tenant App Admin when app:admin is granted via a Local Role and App Admin switch is ON', async () => {
    await ns.schema.createCollection({
      name: 'vault',
      schema: [{ id: 'f_secret', name: 'secret', type: 'text', required: true }],
    });
    await ns.records.create('vault', { secret: 'classified' }, { id: 'adm', isAdmin: true });

    const carol = await ns.records.create(
      'users',
      { email: 'carol@example.com', password: 'Password123!' },
      { id: 'adm', isAdmin: true }
    );
    const login = await ns.auth.authenticateRecord('users', 'carol@example.com', 'Password123!');

    // Enable App Admin delegation switch
    await ns.authz.setResourceAccess('app', '*', {
      enabled: true,
      rules: [{ subject: 'permissioned', actions: ['admin'], rowScope: 'all' }],
    });

    const tenantAdminRole = await ns.authz.createRole({
      name: 'TenantAdmin',
      permissions: ['app:admin'],
    });
    await ns.authz.setUserRoles('users', carol.id, [tenantAdminRole.id]);

    // Carol can now read Admin-only collection 'vault' because her role grants app:admin
    const vaultRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/vault/records',
      headers: { Authorization: `Bearer ${login.token}` },
    });
    expect(vaultRes.statusCode).toBe(200);
    expect(vaultRes.json().items).toHaveLength(1);

    // But Carol is NOT a host super-admin (cannot create/manage host apps)
    const hostAppsRes = await ns.server.app.inject({
      method: 'POST',
      url: '/api/apps',
      headers: { Authorization: `Bearer ${login.token}` },
      payload: { name: 'unauth-app', displayName: 'Unauthorized App' },
    });
    expect(hostAppsRes.statusCode).toBe(403);
  });

  it('rejects direct API PUT and DELETE on system collections such as _identities with 403', async () => {
    const putRes = await ns.server.app.inject({
      method: 'PUT',
      url: '/api/auth/access/collection/_identities',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: {
        enabled: true,
        rules: [{ subject: 'public', actions: ['list'], rowScope: 'all' }],
      },
    });
    expect(putRes.statusCode).toBe(403);

    const delRes = await ns.server.app.inject({
      method: 'DELETE',
      url: '/api/auth/access/collection/_identities',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.statusCode).toBe(403);
  });

  it('validates app:admin case-insensitively and enforces strict URL-safe slugs on flows', async () => {
    expect(isValidCanonicalScopeString('app:admin')).toBe(true);
    expect(isValidCanonicalScopeString('APP:ADMIN')).toBe(true);

    const flow = await ns.flows.createFlow({
      displayName: 'My Checkout Flow',
      enabled: true,
      triggerType: 'http',
      definition: { startAt: 'Done', states: { Done: { type: 'Pass', end: true } } },
    });
    expect(flow.name).toBe('my-checkout-flow');
    const flowScope = getCanonicalScope('flow', flow.name, 'execute');
    expect(flowScope).toBe('flow:my-checkout-flow:execute');
    expect(isValidCanonicalScopeString(flowScope)).toBe(true);
    expect(matchesCanonicalScope([flowScope], 'flow', flow.name, 'execute')).toBe(true);

    // Assigning the flow slug scope to a Local Role succeeds without validation failure
    const role = await ns.authz.createRole({
      name: 'FlowRunner',
      permissions: [flowScope],
    });
    expect(role.permissions).toEqual(['flow:my-checkout-flow:execute']);
  });
});
