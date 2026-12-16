import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as os from 'os';
import { NodeStack } from '../src/NodeStack';

describe('Unified AuthorizationService & PoLP Access Policy Mapper', () => {
  let tmpDir: string;
  let ns: NodeStack;
  let adminToken: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-authz-test-'));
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

  it('enforces PoLP: newly created collections default to rlsEnabled=false (Admin-only) even with wildcard policies', async () => {
    const col = await ns.schema.createCollection({
      name: 'secrets',
      schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
    });
    expect(col.rlsEnabled).toBe(false);

    // Seed record as admin
    await ns.records.create('secrets', { title: 'Top Secret' }, { id: 'adm', isAdmin: true });

    // Create a wildcard policy granting public read on all collections
    await ns.authz.createPolicy({
      name: 'Wildcard Public Read',
      subjectType: 'public',
      resourceType: 'collection',
      resourceName: '*',
      actions: ['list', 'view'],
      rowScope: 'all',
    });

    // Public, authenticated, scoped OIDC, and non-admin API key are ALL denied because rlsEnabled=false
    await expect(ns.records.getList('secrets', {}, null)).rejects.toThrow(/RLS disabled/i);
    await expect(
      ns.records.getList('secrets', {}, { id: 'u1', isAdmin: false, scopes: ['*'] })
    ).rejects.toThrow(/RLS disabled/i);

    // Admin still has access
    const adminList = await ns.records.getList('secrets', {}, { id: 'adm', isAdmin: true });
    expect(adminList.items).toHaveLength(1);

    // Attempting to create a specific policy on a collection with rlsEnabled=false fails unless enableRls=true
    await expect(
      ns.authz.createPolicy({
        name: 'Blocked Policy',
        subjectType: 'public',
        resourceType: 'collection',
        resourceName: 'secrets',
        actions: ['list'],
        rowScope: 'all',
      })
    ).rejects.toThrow(/RLS disabled/i);
  });

  it('keeps rlsEnabled=true deny-by-default until policies exist, and supports enableRls atomic opt-in + OR merging', async () => {
    const col = await ns.schema.createCollection({
      name: 'deals',
      rlsEnabled: true,
      schema: [
        { id: 'f_title', name: 'title', type: 'text', required: true },
        { id: 'f_owner', name: 'owner', type: 'text', required: true },
        { id: 'f_status', name: 'status', type: 'text', required: false },
      ],
    });
    expect(col.rlsEnabled).toBe(true);

    await ns.records.create('deals', { title: 'Alice Deal', owner: 'id_alice', status: 'draft' }, { id: 'adm', isAdmin: true });
    await ns.records.create('deals', { title: 'Bob Public Deal', owner: 'id_bob', status: 'public' }, { id: 'adm', isAdmin: true });
    await ns.records.create('deals', { title: 'Bob Private Deal', owner: 'id_bob', status: 'draft' }, { id: 'adm', isAdmin: true });

    const aliceAuth = {
      id: 'sub_alice',
      identityId: 'id_alice',
      isAdmin: false,
      authProvider: 'external_oidc',
      scopes: ['deals:read'],
    };

    // Zero policies -> denied
    await expect(ns.records.getList('deals', {}, aliceAuth)).rejects.toThrow(/no policy grants/i);

    // Add policy 1: scope deals:read -> own deals
    await ns.authz.createPolicy({
      name: 'Own Deals',
      subjectType: 'scope',
      subjectValue: 'deals:read',
      resourceType: 'collection',
      resourceName: 'deals',
      actions: ['list', 'view', 'export'],
      rowScope: 'filtered',
      condition: 'owner = @request.auth.identityId',
    });

    const ownList = await ns.records.getList('deals', {}, aliceAuth);
    expect(ownList.items.map((r) => r.title)).toEqual(['Alice Deal']);

    // Export also enforces RLS filter!
    const exported = await ns.records.exportRecords('deals', 'json', {}, aliceAuth);
    const exportedItems = JSON.parse(String(exported.data));
    expect(exportedItems.map((r: any) => r.title)).toEqual(['Alice Deal']);

    // Add policy 2: authenticated -> public deals (additive OR with policy 1!)
    await ns.authz.createPolicy({
      name: 'Public Deals',
      subjectType: 'authenticated',
      resourceType: 'collection',
      resourceName: 'deals',
      actions: ['list', 'view'],
      rowScope: 'filtered',
      condition: 'status = "public"',
    });

    const combinedList = await ns.records.getList('deals', {}, aliceAuth);
    expect(combinedList.items.map((r) => r.title).sort()).toEqual(['Alice Deal', 'Bob Public Deal']);

    // Add policy 3: manager role -> all rows
    await ns.authz.createPolicy({
      name: 'Manager All Deals',
      subjectType: 'role',
      subjectValue: 'sales_manager',
      resourceType: 'collection',
      resourceName: 'deals',
      actions: ['list', 'view', 'delete'],
      rowScope: 'all',
    });

    const managerAuth = {
      id: 'sub_mgr',
      identityId: 'id_mgr',
      isAdmin: false,
      authProvider: 'external_oidc',
      scopes: ['deals:read'],
      roles: ['sales_manager'],
    };
    const allDeals = await ns.records.getList('deals', {}, managerAuth);
    expect(allDeals.items).toHaveLength(3);
  });

  it('enforces PoLP on Functions, Flows, Queues, and Crons through the central policy mapper', async () => {
    const fn = await ns.functions.createFunction({
      name: 'send-invoice',
      code: 'export default async function() { return { status: 200, body: { ok: true } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });

    const userAuth = { id: 'u1', isAdmin: false, authProvider: 'external_oidc', scopes: ['billing.send'] };

    // Denied by default (PoLP)
    await expect(ns.functions.authorizeInvoke(fn, userAuth)).rejects.toThrow(/no policy grants/i);
    await expect(ns.functions.authorizeInvoke(fn, null)).rejects.toThrow();

    // Grant via central policy with custom WitsAuth permission name
    await ns.authz.createPolicy({
      name: 'Billing Invoke',
      subjectType: 'scope',
      subjectValue: 'billing.send',
      resourceType: 'function',
      resourceName: 'send-invoice',
      actions: ['invoke'],
    });

    await expect(ns.functions.authorizeInvoke(fn, userAuth)).resolves.toBeUndefined();

    // Queue policy with custom permission string
    const qDenied = await ns.authz.authorizeEntity(userAuth, 'queue', 'emails', 'send');
    expect(qDenied.allowed).toBe(false);

    await ns.authz.createPolicy({
      name: 'Enqueue Emails',
      subjectType: 'scope',
      subjectValue: 'billing.send',
      resourceType: 'queue',
      resourceName: 'emails',
      actions: ['send'],
    });

    const qAllowed = await ns.authz.authorizeEntity(userAuth, 'queue', 'emails', 'send');
    expect(qAllowed.allowed).toBe(true);

    // Cron trigger policy
    const cronDenied = await ns.authz.authorizeEntity(userAuth, 'cron', 'nightly-sync', 'trigger');
    expect(cronDenied.allowed).toBe(false);

    await ns.authz.createPolicy({
      name: 'Trigger Nightly Sync',
      subjectType: 'scope',
      subjectValue: 'billing.send',
      resourceType: 'cron',
      resourceName: 'nightly-sync',
      actions: ['trigger'],
    });

    const cronAllowed = await ns.authz.authorizeEntity(userAuth, 'cron', 'nightly-sync', 'trigger');
    expect(cronAllowed.allowed).toBe(true);
  });

  it('prevents public/authenticated app:admin policies and elevates scoped app:admin without super-admin escalation', async () => {
    await expect(
      ns.authz.createPolicy({
        name: 'Bad Public Admin',
        subjectType: 'public',
        resourceType: 'app',
        resourceName: '*',
        actions: ['admin'],
      })
    ).rejects.toThrow(/cannot grant app admin/i);

    await ns.authz.createPolicy({
      name: 'App Admin Scope',
      subjectType: 'scope',
      subjectValue: 'crm.admin',
      resourceType: 'app',
      resourceName: '*',
      actions: ['admin'],
    });

    const regularUser = { id: 'u1', isAdmin: false, isSuperAdmin: false, scopes: ['deals:read'] };
    const appAdminUser = { id: 'u2', isAdmin: false, isSuperAdmin: false, scopes: ['crm.admin'] };

    expect(await ns.authz.isAppAdmin(regularUser)).toBe(false);
    expect(await ns.authz.isAppAdmin(appAdminUser)).toBe(true);
  });

  it('exposes Policy CRUD, Permission Catalog, and Unified Access Simulator via HTTP API', async () => {
    await ns.schema.createCollection({
      name: 'projects',
      rlsEnabled: false,
      schema: [{ id: 'f_owner', name: 'owner', type: 'text', required: true }],
    });

    // Create policy with enableRls: true atomically enables RLS on 'projects'
    const createRes = await ns.server.app.inject({
      method: 'POST',
      url: '/api/auth/policies',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        name: 'Projects Scope Access',
        subjectType: 'scope',
        subjectValue: 'projects:read',
        resourceType: 'collection',
        resourceName: 'projects',
        actions: ['list', 'view'],
        rowScope: 'filtered',
        condition: 'owner = @request.auth.identityId',
        enableRls: true,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdPol = createRes.json();
    expect(createdPol.id).toMatch(/^pol_/);

    const refreshedCol = await ns.schema.getCollection('projects');
    expect(refreshedCol?.rlsEnabled).toBe(true);

    // Permission Catalog
    const catRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/auth/permissions',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(catRes.statusCode).toBe(200);
    const catalog = catRes.json();
    expect(catalog.scopes.some((s: any) => s.value === 'projects:read')).toBe(true);

    // Simulator: allow with projects:read
    const simAllow = await ns.server.app.inject({
      method: 'POST',
      url: '/api/auth/simulate',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        subjectType: 'scope',
        scopes: ['projects:read'],
        resourceType: 'collection',
        resourceName: 'projects',
        action: 'list',
        identityId: 'id_user_42',
      },
    });
    expect(simAllow.statusCode).toBe(200);
    const simAllowJson = simAllow.json();
    expect(simAllowJson.allowed).toBe(true);
    expect(simAllowJson.effectiveRowFilter).toContain('id_user_42');

    // Simulator: deny without scope
    const simDeny = await ns.server.app.inject({
      method: 'POST',
      url: '/api/auth/simulate',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        subjectType: 'scope',
        scopes: ['unrelated:scope'],
        resourceType: 'collection',
        resourceName: 'projects',
        action: 'list',
      },
    });
    expect(simDeny.statusCode).toBe(200);
    expect(simDeny.json().allowed).toBe(false);

    // Deleting the collection cascades and cleans up bound policies
    await ns.schema.deleteCollection('projects');
    const remaining = await ns.authz.listPolicies({ resourceType: 'collection', resourceName: 'projects' });
    expect(remaining).toHaveLength(0);
  });

  it('governs non-admin API keys through _access_policies and rlsEnabled identically to External OIDC', async () => {
    await ns.schema.createCollection({
      name: 'invoices',
      rlsEnabled: true,
      schema: [{ id: 'f_amt', name: 'amount', type: 'number', required: true }],
    });
    await ns.records.create('invoices', { amount: 500 }, { id: 'adm', isAdmin: true });

    const { secretKey } = await ns.apiKeys.createKey({
      name: 'Billing Reader',
      role: 'custom',
      scopes: ['billing.invoices.read'],
    });

    // Without a matching policy, API key is denied (403)
    const deniedRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/invoices/records',
      headers: { 'x-api-key': secretKey },
    });
    expect(deniedRes.statusCode).toBe(403);

    // Add matching policy for scope 'billing.invoices.read'
    await ns.authz.createPolicy({
      name: 'Read Invoices',
      subjectType: 'scope',
      subjectValue: 'billing.invoices.read',
      resourceType: 'collection',
      resourceName: 'invoices',
      actions: ['list', 'view'],
      rowScope: 'all',
    });

    const okRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/invoices/records',
      headers: { 'x-api-key': secretKey },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().items).toHaveLength(1);
  });

  // =========================================================================
  // Round 1 Security & Review Remediation Regression Tests (B1-B4, Notes 2-8)
  // =========================================================================

  it('B1: keeps cron mutations admin-only and rejects cron:write policies while allowing cron:read and cron:trigger', async () => {
    // cron:write must be rejected as an invalid action
    await expect(
      ns.authz.createPolicy({
        name: 'Invalid Cron Write',
        subjectType: 'scope',
        subjectValue: 'ops',
        resourceType: 'cron',
        resourceName: '*',
        actions: ['write' as any],
      })
    ).rejects.toThrow(/Invalid action 'write'/i);

    // Seed a function and cron schedule as admin
    await ns.functions.createFunction({
      name: 'cron-ping',
      code: 'export default async function() { return { status: 200, body: { ok: true } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });
    const schedule = await ns.cron.createSchedule({
      name: 'hourly-ping',
      cronExpression: '0 * * * *',
      targetType: 'function',
      targetId: 'cron-ping',
      enabled: true,
    });

    // Grant cron:* to ops service key
    await ns.authz.createPolicy({
      name: 'Ops Cron Wildcard',
      subjectType: 'scope',
      subjectValue: 'ops:cron',
      resourceType: 'cron',
      resourceName: '*',
      actions: ['*'],
    });
    const { secretKey: opsKey } = await ns.apiKeys.createKey({
      name: 'Ops Key',
      role: 'service',
      scopes: ['ops:cron'],
    });

    // Allowed: read & trigger
    const listRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/cron/schedules',
      headers: { 'x-api-key': opsKey },
    });
    expect(listRes.statusCode).toBe(200);

    const triggerRes = await ns.server.app.inject({
      method: 'POST',
      url: `/api/cron/schedules/${schedule.id}/trigger`,
      headers: { 'x-api-key': opsKey },
    });
    expect(triggerRes.statusCode).toBe(200);

    // Denied (403): create, update, delete are strictly admin-only
    const createRes = await ns.server.app.inject({
      method: 'POST',
      url: '/api/cron/schedules',
      headers: { 'x-api-key': opsKey },
      payload: {
        name: 'escalate-cron',
        cronExpression: '* * * * *',
        targetType: 'function',
        targetId: 'cron-ping',
        enabled: true,
      },
    });
    expect(createRes.statusCode).toBe(403);

    const patchRes = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/cron/schedules/${schedule.id}`,
      headers: { 'x-api-key': opsKey },
      payload: { name: 'hijacked-cron' },
    });
    expect(patchRes.statusCode).toBe(403);

    const deleteRes = await ns.server.app.inject({
      method: 'DELETE',
      url: `/api/cron/schedules/${schedule.id}`,
      headers: { 'x-api-key': opsKey },
    });
    expect(deleteRes.statusCode).toBe(403);
  });

  it('B2 + Note 5: supports realtime subscribe/broadcast for app:admin-promoted API keys and local users, closes SSE on revocation, and validates wildcard service keys cleanly', async () => {
    const port = 18800 + Math.floor(Math.random() * 1000);
    await ns.start(port);
    const baseUrl = `http://127.0.0.1:${port}`;

    // Admin-only collection (rlsEnabled: false)
    await ns.schema.createCollection({
      name: 'admin_vault',
      rlsEnabled: false,
      schema: [{ id: 'f_secret', name: 'secret', type: 'text', required: true }],
    });

    // Helper to connect SSE via http.get and capture events
    const connectSse = (headers: Record<string, string>) => {
      return new Promise<{
        clientId: string;
        events: Array<{ event: string; data: any }>;
        isClosed: () => boolean;
        close: () => void;
      }>((resolve, reject) => {
        const events: Array<{ event: string; data: any }> = [];
        let clientId = '';
        let closed = false;

        const req = http.get(`${baseUrl}/api/realtime`, { headers }, (res) => {
          res.on('close', () => {
            closed = true;
          });
          res.on('end', () => {
            closed = true;
          });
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
              let parsed: any;
              try {
                parsed = JSON.parse(dataMatch[1]);
              } catch {
                continue;
              }
              if (eventName === 'NS_CONNECT' && !clientId) {
                clientId = parsed.clientId;
                resolve({
                  clientId,
                  events,
                  isClosed: () => closed,
                  close: () => {
                    try {
                      req.destroy();
                      res.destroy();
                    } catch {}
                  },
                });
              } else {
                events.push({ event: eventName, data: parsed });
              }
            }
          });
        });

        req.on('error', (err) => {
          if (!clientId) reject(err);
        });
      });
    };

    // 1. Service API key with legacy '*' scope revalidates cleanly (non-admin)
    const { secretKey: wildcardKey, apiKey: wildcardModel } = await ns.apiKeys.createKey({
      name: 'Wildcard Service Key',
      role: 'service',
      scopes: ['*'],
    });
    const verifiedWildcard = await ns.apiKeys.verifyClaims({
      id: wildcardModel.id,
      email: 'wildcard@service.nodestack.local',
      collection: '_api_keys',
      tokenKey: wildcardModel.id,
      isAdmin: false,
      isApiKey: true,
      apiKeyId: wildcardModel.id,
      scopes: ['*'],
    });
    expect(verifiedWildcard).toBe(true);
    expect(wildcardKey).toMatch(/^nsk_/);

    // 2. Service API key promoted via app:admin policy
    const keyAdminPolicy = await ns.authz.createPolicy({
      name: 'Promote Ops Key to App Admin',
      subjectType: 'scope',
      subjectValue: 'ops:super',
      resourceType: 'app',
      resourceName: '*',
      actions: ['admin'],
    });
    const { secretKey: promotedKey } = await ns.apiKeys.createKey({
      name: 'Promoted Ops Key',
      role: 'service',
      scopes: ['ops:super'],
    });

    const keySse = await connectSse({ 'x-api-key': promotedKey });
    try {
      const subRes = await fetch(`${baseUrl}/api/realtime`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': promotedKey },
        body: JSON.stringify({ clientId: keySse.clientId, subscriptions: ['admin_vault'] }),
      });
      expect(subRes.status).toBe(204);

      const rec1 = await ns.records.create('admin_vault', { secret: 'v1' }, { id: 'adm', isAdmin: true });
      await new Promise((r) => setTimeout(r, 120));
      expect(keySse.events.some((e) => e.data?.record?.id === rec1.id)).toBe(true);

      // Revoke app:admin policy -> open SSE must NOT receive next broadcast and must close
      await ns.authz.deletePolicy(keyAdminPolicy.id);
      const rec2 = await ns.records.create('admin_vault', { secret: 'v2' }, { id: 'adm', isAdmin: true });
      await new Promise((r) => setTimeout(r, 150));
      expect(keySse.events.some((e) => e.data?.record?.id === rec2.id)).toBe(false);
      expect(keySse.isClosed()).toBe(true);
    } finally {
      keySse.close();
    }

    // 3. Local user JWT promoted via app:admin role policy (tests AuthService.verifyDecodedClaims with elevatedByPolicy)
    await ns.records.create(
      'users',
      { email: 'promoted-local@authz.test', password: 'Password123!', name: 'Local Promoted' },
      { id: 'adm', isAdmin: true }
    );
    const localLogin = await ns.auth.authenticateRecord('users', 'promoted-local@authz.test', 'Password123!');
    const localClaims = await ns.auth.verifyToken(localLogin.token);
    const localTokenWithRole = ns.auth.generateToken({
      id: localClaims.id,
      email: localClaims.email,
      collection: localClaims.collection,
      tokenKey: localClaims.tokenKey,
      isAdmin: false,
      roles: ['app_admin'],
    });

    const userAdminPolicy = await ns.authz.createPolicy({
      name: 'Promote Verified Role to App Admin',
      subjectType: 'role',
      subjectValue: 'app_admin',
      resourceType: 'app',
      resourceName: '*',
      actions: ['admin'],
    });

    const userSse = await connectSse({ Authorization: `Bearer ${localTokenWithRole}` });
    try {
      const subRes = await fetch(`${baseUrl}/api/realtime`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localTokenWithRole}` },
        body: JSON.stringify({ clientId: userSse.clientId, subscriptions: ['admin_vault'] }),
      });
      expect(subRes.status).toBe(204);

      const rec3 = await ns.records.create('admin_vault', { secret: 'v3' }, { id: 'adm', isAdmin: true });
      await new Promise((r) => setTimeout(r, 120));
      expect(userSse.events.some((e) => e.data?.record?.id === rec3.id)).toBe(true);

      // Revoke app:admin policy -> open SSE must stop receiving broadcasts and close
      await ns.authz.deletePolicy(userAdminPolicy.id);
      const rec4 = await ns.records.create('admin_vault', { secret: 'v4' }, { id: 'adm', isAdmin: true });
      await new Promise((r) => setTimeout(r, 150));
      expect(userSse.events.some((e) => e.data?.record?.id === rec4.id)).toBe(false);
      expect(userSse.isClosed()).toBe(true);
    } finally {
      userSse.close();
    }
  });

  it('B3: prevents local users from self-elevating via mutable role/roles fields and blocks local role from app:admin even when adminOnly', async () => {
    const usersCol = await ns.schema.getCollectionOrThrow('users');
    // Mutable (non-adminOnly) role & roles fields on users
    await ns.schema.updateCollection('users', {
      rlsEnabled: true,
      schema: [
        ...usersCol.schema,
        { id: 'f_role', name: 'role', type: 'text', adminOnly: false },
        { id: 'f_roles', name: 'roles', type: 'text', adminOnly: false },
      ],
    });
    await ns.authz.createPolicy({
      name: 'Self Update Users',
      subjectType: 'authenticated',
      resourceType: 'collection',
      resourceName: 'users',
      actions: ['view', 'update'],
      rowScope: 'filtered',
      condition: 'id = @request.auth.id',
    });

    await ns.schema.createCollection({
      name: 'articles',
      rlsEnabled: true,
      schema: [{ id: 'f_title', name: 'title', type: 'text', required: true }],
    });
    await ns.records.create('articles', { title: 'Editorial Draft' }, { id: 'adm', isAdmin: true });

    await ns.authz.createPolicy({
      name: 'Admin Role -> App Admin',
      subjectType: 'role',
      subjectValue: 'admin',
      resourceType: 'app',
      resourceName: '*',
      actions: ['admin'],
    });
    await ns.authz.createPolicy({
      name: 'Editor Role -> Read Articles',
      subjectType: 'role',
      subjectValue: 'editor',
      resourceType: 'collection',
      resourceName: 'articles',
      actions: ['list', 'view'],
      rowScope: 'all',
    });

    const user = await ns.records.create(
      'users',
      { email: 'attacker@authz.test', password: 'Password123!', name: 'Attacker', role: 'viewer' },
      { id: 'adm', isAdmin: true }
    );
    const { token } = await ns.auth.authenticateRecord('users', 'attacker@authz.test', 'Password123!');

    // Attacker edits their own mutable role/roles fields to 'admin'
    const patchRes = await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/collections/users/records/${user.id}`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { role: 'admin', roles: 'admin' },
    });
    expect(patchRes.statusCode).toBe(200);

    // Must NOT be promoted to app admin!
    const adminEndpointRes = await ns.server.app.inject({
      method: 'GET',
      url: '/api/auth/policies',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(adminEndpointRes.statusCode).toBe(403);

    // Attacker edits their own mutable role to 'editor' -> STILL denied on articles because role is not adminOnly
    await ns.server.app.inject({
      method: 'PATCH',
      url: `/api/collections/users/records/${user.id}`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { role: 'editor' },
    });
    const articlesDenied = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/articles/records',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(articlesDenied.statusCode).toBe(403);

    // Now mark `role` as adminOnly: true -> admin-assigned 'editor' DOES grant non-app collection access
    const currentUsersCol = await ns.schema.getCollectionOrThrow('users');
    await ns.schema.updateCollection('users', {
      schema: currentUsersCol.schema.map((f) => (f.name === 'role' ? { ...f, adminOnly: true } : f)),
    });
    const articlesAllowed = await ns.server.app.inject({
      method: 'GET',
      url: '/api/collections/articles/records',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(articlesAllowed.statusCode).toBe(200);

    // Even when `role` is adminOnly: true and set to 'admin' by an admin, local DB role MUST NOT grant app:admin
    await ns.records.update('users', user.id, { role: 'admin' }, { id: 'adm', isAdmin: true });
    const stillNotAppAdmin = await ns.server.app.inject({
      method: 'GET',
      url: '/api/auth/policies',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(stillNotAppAdmin.statusCode).toBe(403);
  });

  it('B4: prevents in-flight loadAllPolicies() from repopulating stale rows after clearCache()', async () => {
    await ns.schema.createCollection({
      name: 'cache_items',
      rlsEnabled: true,
      schema: [{ id: 'f_name', name: 'name', type: 'text' }],
    });
    const policy = await ns.authz.createPolicy({
      name: 'Temporary Public Read',
      subjectType: 'public',
      resourceType: 'collection',
      resourceName: 'cache_items',
      actions: ['list'],
      rowScope: 'all',
    });

    // Clear cache and intercept the next db.all() to simulate a slow async query
    ns.authz.clearCache();
    const origAll = ns.defaultApp.db.all.bind(ns.defaultApp.db);
    let releaseFirstQuery!: () => void;
    const firstQueryStarted = new Promise<void>((r) => {
      let intercepted = false;
      (ns.defaultApp.db as any).all = async (sql: string, ...params: any[]) => {
        if (!intercepted && sql.includes('_access_policies')) {
          intercepted = true;
          const staleRows = await origAll(sql, ...params);
          r();
          await new Promise<void>((res) => {
            releaseFirstQuery = res;
          });
          return staleRows;
        }
        return origAll(sql, ...params);
      };
    });

    try {
      const inflightLoad = ns.authz.listPolicies();
      await firstQueryStarted;

      // While first load is in-flight, revoke the policy in DB and invalidate cache (bumping cacheVersion)
      await ns.defaultApp.db.prepare('DELETE FROM _access_policies WHERE id = ?').run(policy.id);
      ns.authz.clearCache();

      // Release the stale in-flight load
      releaseFirstQuery();
      await inflightLoad;

      // Subsequent lookup MUST NOT see the deleted policy in cache
      const freshPolicies = await ns.authz.listPolicies();
      expect(freshPolicies.some((p) => p.id === policy.id)).toBe(false);
    } finally {
      (ns.defaultApp.db as any).all = origAll;
    }
  });

  it('Note 2: anonymous event-triggered flows do not fabricate an authenticated runtime actor', async () => {
    await ns.schema.createCollection({
      name: 'public_leads',
      rlsEnabled: true,
      schema: [{ id: 'f_note', name: 'note', type: 'text', required: true }],
    });
    await ns.authz.createPolicy({
      name: 'Public Lead Submit',
      subjectType: 'public',
      resourceType: 'collection',
      resourceName: 'public_leads',
      actions: ['create'],
      rowScope: 'all',
    });

    await ns.functions.createFunction({
      name: 'auth-only-enricher',
      code: 'export default async function(core, ctx) { return { status: 200, body: { actor: ctx.request.auth } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });
    await ns.authz.createPolicy({
      name: 'Authenticated Only Enricher',
      subjectType: 'authenticated',
      resourceType: 'function',
      resourceName: 'auth-only-enricher',
      actions: ['invoke'],
    });

    const flow = await ns.flows.createFlow({
      name: 'lead-created-flow',
      enabled: true,
      triggerType: 'event',
      eventTrigger: 'public_leads:create',
      definition: {
        startAt: 'CallEnricher',
        states: {
          CallEnricher: {
            type: 'Task',
            function: 'auth-only-enricher',
            end: true,
          },
        },
      },
    });

    // Anonymous public create triggers the event flow
    const createRes = await ns.server.app.inject({
      method: 'POST',
      url: '/api/collections/public_leads/records',
      payload: { note: 'Hello from anon' },
    });
    expect(createRes.statusCode).toBe(201);

    // Wait briefly for async event flow execution to settle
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
    // Task invoking authenticated-only function must fail (not bypass via synthetic event actor)
    expect(exec.status).toBe('failed');
    expect(String(exec.error || '')).toMatch(/Authentication required|Access denied|no policy grants/i);
    // Audit label is preserved in actorId without setting runtime actor
    expect(exec.actorId).toBe('event:public_leads:create');
    expect(exec.actor).toBeNull();
  });

  it('Notes 3, 4, 8: removes wildcard scope admin in testFunction & logs ingest, syncs system policy on change, and cleans up policies case-insensitively', async () => {
    // Note 3: wildcard '*' scope on service key is NOT admin in testFunction and cannot ingest logs
    const { secretKey: wildcardServiceKey } = await ns.apiKeys.createKey({
      name: 'Wildcard Service Key',
      role: 'service',
      scopes: ['*'],
    });

    const ingestDenied = await ns.server.app.inject({
      method: 'POST',
      url: '/api/logs/ingest',
      headers: { 'x-api-key': wildcardServiceKey },
      payload: { level: 'info', message: 'should be denied' },
    });
    expect(ingestDenied.statusCode).toBe(403);

    const fn = await ns.functions.createFunction({
      name: 'echo-auth-test',
      code: 'export default async function(core, ctx) { return { status: 200, body: { isAdmin: Boolean(ctx.request.auth?.isAdmin) } }; }',
      enabled: true,
      methods: ['POST'],
      timeoutMs: 1000,
      memoryLimitMb: 32,
      allowedDomains: [],
      elevated: false,
      env: {},
    });
    // Without an invoke policy, wildcard '*' service key must be denied (not treated as admin)
    const deniedTestResult = await ns.functions.testFunction(fn.id, {
      headers: { 'x-api-key': wildcardServiceKey },
    });
    expect(deniedTestResult.status).toBe('error');

    // Even when granted invoke policy, resolved auth.isAdmin must be false
    await ns.authz.createPolicy({
      name: 'Allow Wildcard Service Invoke',
      subjectType: 'authenticated',
      resourceType: 'function',
      resourceName: 'echo-auth-test',
      actions: ['invoke'],
    });
    const allowedTestResult = await ns.functions.testFunction(fn.id, {
      headers: { 'x-api-key': wildcardServiceKey },
    });
    expect(allowedTestResult.status).toBe('success');
    expect(allowedTestResult.body?.isAdmin).toBe(false);

    // Note 4: ensureSystemPolicy with syncIfChanged updates existing system policy condition
    await ns.schema.createCollection({
      name: 'store_catalog',
      rlsEnabled: true,
      schema: [{ id: 'f_sku', name: 'sku', type: 'text' }],
    });
    await ns.authz.ensureSystemPolicy(
      {
        id: 'pol_sys_sync_test',
        name: 'Store Manager Write',
        subjectType: 'authenticated',
        resourceType: 'collection',
        resourceName: 'store_catalog',
        actions: ['create', 'update'],
        rowScope: 'filtered',
        condition: '@request.auth.email = "old@store.test"',
      },
      { syncIfChanged: true }
    );
    const updatedSys = await ns.authz.ensureSystemPolicy(
      {
        id: 'pol_sys_sync_test',
        name: 'Store Manager Write',
        subjectType: 'authenticated',
        resourceType: 'collection',
        resourceName: 'store_catalog',
        actions: ['create', 'update'],
        rowScope: 'filtered',
        condition: '@request.auth.email = "new@store.test"',
      },
      { syncIfChanged: true }
    );
    expect(updatedSys.condition).toBe('@request.auth.email = "new@store.test"');

    // Note 8: Case-insensitive policy rename & delete cleanup
    await ns.authz.createPolicy({
      name: 'Mixed Case Function Policy',
      subjectType: 'public',
      resourceType: 'function',
      resourceName: 'ECHO-AUTH-TEST',
      actions: ['invoke'],
    });
    await ns.authz.renameResourcePolicies('function', 'echo-auth-test', 'renamed-fn');
    const afterRename = await ns.authz.listPolicies({ resourceType: 'function', resourceName: 'renamed-fn' });
    expect(afterRename).toHaveLength(2);
    expect(afterRename.every((p) => p.resourceName === 'renamed-fn')).toBe(true);

    await ns.authz.deletePoliciesForResource('function', 'RENAMED-FN');
    const afterDelete = await ns.authz.listPolicies({ resourceType: 'function', resourceName: 'renamed-fn' });
    expect(afterDelete).toHaveLength(0);
  });
});
