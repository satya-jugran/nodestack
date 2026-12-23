import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  NodeStack,
  AppRegistry,
  PolicyEvaluator,
  PermissionCatalogRegistry,
  SwitchboardAdapter,
  SessionService,
  InMemoryCacheStore,
  InMemoryPubSubBus,
  matchGlob,
  AuthorizationService,
  AuthService,
  UserService,
  IdentityService,
  RuleEngine,
  SchemaService,
  DatabaseService,
  ConfigService,
  FtsService,
} from '../src';
import type { PolicyStatement } from '@nodestackapp/contracts';

describe('Universal Declarative IAM Policy Engine (Phase 3)', () => {
  describe('PolicyEvaluator — Core Evaluation & Precedence', () => {
    it('enforces Default (Implicit) Deny when no statements match', () => {
      const evaluator = new PolicyEvaluator();
      const decision = evaluator.evaluate({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:crm:collection/orders',
        principal: { id: 'usr_1', type: 'user' },
      });

      expect(decision.allowed).toBe(false);
      expect(decision.effect).toBe('implicit_deny');
      expect(decision.matchedStatementIds).toEqual([]);
    });

    it('fails closed on malformed NRN strings', () => {
      const evaluator = new PolicyEvaluator([
        {
          sid: 'allow-all',
          effect: 'allow',
          principals: ['*'],
          actions: ['*'],
          resources: ['*'],
        },
      ]);

      const decision = evaluator.evaluate({
        action: 'datastore:list',
        resource: 'not-an-nrn',
        principal: { id: 'usr_1', type: 'super_admin', isSuperAdmin: true },
      });

      expect(decision.allowed).toBe(false);
      expect(decision.effect).toBe('implicit_deny');
    });

    it('matches principals, wildcard actions, and wildcard NRNs', () => {
      const evaluator = new PolicyEvaluator([
        {
          sid: 'allow-role-orders',
          effect: 'allow',
          principals: ['role:sales-manager'],
          actions: ['datastore:list', 'datastore:view'],
          resources: ['nrn:ns:datastore:*:crm:collection/orders*'],
        },
        {
          sid: 'allow-service-compute',
          effect: 'allow',
          principals: ['service:billing-worker'],
          actions: ['compute:*'],
          resources: ['nrn:ns:compute:local:crm:function/*'],
        },
        {
          sid: 'allow-apikey-queue',
          effect: 'allow',
          principals: ['apiKey:key_123'],
          actions: ['messaging:send'],
          resources: ['nrn:ns:messaging:local:crm:queue/invoices'],
        },
      ]);

      const roleDecision = evaluator.evaluate({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:us-east-1:crm:collection/orders_archive',
        principal: { id: 'usr_1', type: 'user', roles: ['Sales-Manager'] },
      });
      expect(roleDecision.allowed).toBe(true);
      expect(roleDecision.effect).toBe('allow');
      expect(roleDecision.matchedStatementIds).toEqual(['allow-role-orders']);

      const wrongTenant = evaluator.evaluate({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:us-east-1:other-tenant:collection/orders',
        principal: { id: 'usr_1', type: 'user', roles: ['sales-manager'] },
      });
      expect(wrongTenant.allowed).toBe(false);

      const serviceDecision = evaluator.evaluate({
        action: 'compute:invoke',
        resource: 'nrn:ns:compute:local:crm:function/charge-card',
        principal: { id: 'billing-worker', type: 'service' },
      });
      expect(serviceDecision.allowed).toBe(true);

      const apiKeyDecision = evaluator.evaluate({
        action: 'messaging:send',
        resource: 'nrn:ns:messaging:local:crm:queue/invoices',
        principal: { id: 'key_123', type: 'api_key' },
      });
      expect(apiKeyDecision.allowed).toBe(true);
    });

    it('Explicit Deny unconditionally overrides Explicit Allow AND super_admin', () => {
      const evaluator = new PolicyEvaluator([
        {
          sid: 'allow-everything',
          effect: 'allow',
          principals: ['*'],
          actions: ['*'],
          resources: ['*'],
        },
        {
          sid: 'deny-prod-delete',
          effect: 'deny',
          principals: ['*'],
          actions: ['datastore:delete'],
          resources: ['nrn:ns:datastore:*:prod-app:collection/*'],
        },
      ]);

      // Regular user denied
      const userDeny = evaluator.evaluate({
        action: 'datastore:delete',
        resource: 'nrn:ns:datastore:local:prod-app:collection/ledger',
        principal: { id: 'usr_1', type: 'user' },
      });
      expect(userDeny.allowed).toBe(false);
      expect(userDeny.effect).toBe('explicit_deny');
      expect(userDeny.matchedStatementIds).toEqual(['deny-prod-delete']);

      // Super-admin STILL explicitly denied
      const superAdminDeny = evaluator.evaluate({
        action: 'datastore:delete',
        resource: 'nrn:ns:datastore:local:prod-app:collection/ledger',
        principal: { id: 'adm_root', type: 'super_admin', isSuperAdmin: true, isAdmin: true },
      });
      expect(superAdminDeny.allowed).toBe(false);
      expect(superAdminDeny.effect).toBe('explicit_deny');
      expect(superAdminDeny.matchedStatementIds).toEqual(['deny-prod-delete']);

      // Super-admin allowed on non-denied action even without allow statements
      const cleanEvaluator = new PolicyEvaluator();
      const superAdminImplicitAllow = cleanEvaluator.evaluate({
        action: 'datastore:delete',
        resource: 'nrn:ns:datastore:local:prod-app:collection/ledger',
        principal: { id: 'adm_root', type: 'super_admin', isSuperAdmin: true },
      });
      expect(superAdminImplicitAllow.allowed).toBe(true);
      expect(superAdminImplicitAllow.effect).toBe('allow');
    });

    it('evaluates all Condition operators including IPv4 CIDR, IPv4-mapped IPv6, numeric, bool, string, and fail-closed unknown operators', () => {
      const statements: PolicyStatement[] = [
        {
          sid: 'corp-vpn-high-clearance',
          effect: 'allow',
          principals: ['authenticated'],
          actions: ['datastore:view'],
          resources: ['nrn:ns:datastore:local:crm:collection/secrets'],
          condition: {
            operators: {
              StringEquals: { 'request.env': 'production' },
              StringNotEquals: { 'request.method': 'DELETE' },
              StringEqualsIgnoreCase: { 'request.dept': 'Engineering' },
              StringLike: { 'request.path': '/api/v1/tenants/*/datastore/*' },
              StringNotLike: { 'request.userAgent': '*blocked-bot*' },
              Bool: { 'request.mfaVerified': true },
              NumericGreaterThanEquals: { 'request.clearanceLevel': 3 },
              NumericLessThan: { 'request.riskScore': 50 },
              IpAddress: { 'request.ip': ['10.0.0.0/8', '192.168.1.0/24'] },
              NotIpAddress: { 'request.ip': '10.0.0.99' },
            },
          },
        },
        {
          sid: 'unknown-operator-fail-closed',
          effect: 'allow',
          principals: ['*'],
          actions: ['datastore:list'],
          resources: ['nrn:ns:datastore:local:crm:collection/secrets'],
          condition: {
            operators: {
              NonExistentOperator: { 'request.env': 'production' },
            },
          },
        },
      ];

      const evaluator = new PolicyEvaluator(statements);

      const passing = evaluator.evaluate({
        action: 'datastore:view',
        resource: 'nrn:ns:datastore:local:crm:collection/secrets',
        principal: { id: 'usr_1', type: 'user' },
        context: {
          request: {
            env: 'production',
            method: 'GET',
            dept: 'engineering',
            path: '/api/v1/tenants/crm/datastore/secrets',
            userAgent: 'NodeStackSDK/3.0',
            mfaVerified: true,
            clearanceLevel: 4,
            riskScore: 12,
            ip: '::ffff:10.42.1.7',
          },
        },
      });
      expect(passing.allowed).toBe(true);
      expect(passing.matchedStatementIds).toEqual(['corp-vpn-high-clearance']);

      // Denied IP inside allowed CIDR via NotIpAddress
      const blockedIp = evaluator.evaluate({
        action: 'datastore:view',
        resource: 'nrn:ns:datastore:local:crm:collection/secrets',
        principal: { id: 'usr_1', type: 'user' },
        context: {
          request: {
            env: 'production',
            method: 'GET',
            dept: 'engineering',
            path: '/api/v1/tenants/crm/datastore/secrets',
            userAgent: 'NodeStackSDK/3.0',
            mfaVerified: true,
            clearanceLevel: 4,
            riskScore: 12,
            ip: '10.0.0.99',
          },
        },
      });
      expect(blockedIp.allowed).toBe(false);

      // Risk score too high
      const highRisk = evaluator.evaluate({
        action: 'datastore:view',
        resource: 'nrn:ns:datastore:local:crm:collection/secrets',
        principal: { id: 'usr_1', type: 'user' },
        context: {
          request: {
            env: 'production',
            method: 'GET',
            dept: 'engineering',
            path: '/api/v1/tenants/crm/datastore/secrets',
            userAgent: 'NodeStackSDK/3.0',
            mfaVerified: true,
            clearanceLevel: 4,
            riskScore: 50,
            ip: '192.168.1.25',
          },
        },
      });
      expect(highRisk.allowed).toBe(false);

      // Unknown operator fails closed
      const unknownOp = evaluator.evaluate({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:crm:collection/secrets',
        principal: { id: 'usr_1', type: 'user' },
        context: { request: { env: 'production' } },
      });
      expect(unknownOp.allowed).toBe(false);
    });

    it('combines filtered rowFilter expressions and lifts filter when an unfiltered allow also matches', () => {
      const evaluator = new PolicyEvaluator([
        {
          sid: 'own-rows',
          effect: 'allow',
          principals: ['authenticated'],
          actions: ['datastore:list'],
          resources: ['nrn:ns:datastore:local:crm:collection/tickets'],
          condition: { rowScope: 'filtered', rule: 'ownerId = @request.auth.id' },
        },
        {
          sid: 'team-rows',
          effect: 'allow',
          principals: ['role:support'],
          actions: ['datastore:list'],
          resources: ['nrn:ns:datastore:local:crm:collection/tickets'],
          condition: { rowScope: 'filtered', rule: 'team = "support"' },
        },
        {
          sid: 'all-rows-auditor',
          effect: 'allow',
          principals: ['role:auditor'],
          actions: ['datastore:list'],
          resources: ['nrn:ns:datastore:local:crm:collection/tickets'],
          condition: { rowScope: 'all' },
        },
      ]);

      const single = evaluator.evaluate({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:crm:collection/tickets',
        principal: { id: 'usr_1', type: 'user' },
      });
      expect(single.allowed).toBe(true);
      expect(single.rowFilter).toBe('ownerId = @request.auth.id');

      const combined = evaluator.evaluate({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:crm:collection/tickets',
        principal: { id: 'usr_1', type: 'user', roles: ['support'] },
      });
      expect(combined.allowed).toBe(true);
      expect(combined.rowFilter).toBe('(ownerId = @request.auth.id) || (team = "support")');

      const unfiltered = evaluator.evaluate({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:crm:collection/tickets',
        principal: { id: 'usr_1', type: 'user', roles: ['support', 'auditor'] },
      });
      expect(unfiltered.allowed).toBe(true);
      expect(unfiltered.rowFilter).toBeUndefined();
    });

    it('is immune to ReDoS on pathological multi-wildcard patterns', () => {
      const start = Date.now();
      const pattern = '*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b';
      const value = 'a'.repeat(120) + 'c';
      expect(matchGlob(pattern, value)).toBe(false);
      expect(Date.now() - start).toBeLessThan(100);
    });

    it('supports full IPv6 CIDR matching and fails closed for NotIpAddress on malformed CIDRs', () => {
      const evaluator = new PolicyEvaluator([
        {
          sid: 'allow-ipv6-cidr',
          effect: 'allow',
          principals: ['*'],
          actions: ['datastore:view'],
          resources: ['nrn:ns:datastore:local:crm:collection/docs'],
          condition: {
            operators: {
              IpAddress: { 'request.ip': '2001:db8::/32' },
              NotIpAddress: { 'request.ip': '2001:db8:dead::/48' },
            },
          },
        },
        {
          sid: 'malformed-not-ip-must-fail-closed',
          effect: 'allow',
          principals: ['*'],
          actions: ['datastore:delete'],
          resources: ['nrn:ns:datastore:local:crm:collection/docs'],
          condition: {
            operators: {
              NotIpAddress: { 'request.ip': '2001:db8::/999' },
            },
          },
        },
      ]);

      expect(
        evaluator.evaluate({
          action: 'datastore:view',
          resource: 'nrn:ns:datastore:local:crm:collection/docs',
          principal: { type: 'anonymous' },
          context: { request: { ip: '2001:db8:1234::1' } },
        }).allowed
      ).toBe(true);

      expect(
        evaluator.evaluate({
          action: 'datastore:view',
          resource: 'nrn:ns:datastore:local:crm:collection/docs',
          principal: { type: 'anonymous' },
          context: { request: { ip: '2001:db8:dead::42' } },
        }).allowed
      ).toBe(false);

      // Malformed CIDR in NotIpAddress MUST fail closed (allowed: false)
      expect(
        evaluator.evaluate({
          action: 'datastore:delete',
          resource: 'nrn:ns:datastore:local:crm:collection/docs',
          principal: { type: 'anonymous' },
          context: { request: { ip: '198.51.100.1' } },
        }).allowed
      ).toBe(false);
    });
  });

  describe('PermissionCatalogRegistry — Open/Closed Service Registration', () => {
    it('registers and queries service permission definitions dynamically', () => {
      const registry = new PermissionCatalogRegistry();
      registry.register({
        service: 'search',
        getPermissionDefinitions: () => [
          {
            service: 'search',
            resourceType: 'index',
            actions: ['query', 'reindex'],
          },
        ],
      });

      expect(registry.listServices()).toEqual(['search']);
      expect(registry.isKnownAction('search', 'query')).toBe(true);
      expect(registry.isKnownAction('search', 'search:reindex')).toBe(true);
      expect(registry.isKnownAction('search', 'drop')).toBe(false);
    });
  });

  describe('SwitchboardAdapter, Distributed IAM Cache Invalidation & Session Revocation', () => {
    let tmpDir: string;
    let app: NodeStack;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-iam-v3-'));
      app = await NodeStack.create({ dataDir: tmpDir });
    });

    afterEach(async () => {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('translates Switchboard rules into PolicyStatements and evaluates via AuthorizationService.evaluatePolicy()', async () => {
      await app.schema.createCollection({
        name: 'invoices',
        type: 'base',
        rlsEnabled: true,
        schema: [{ id: 'f_owner', name: 'owner', type: 'text' }],
      });

      const saved = await app.authz.setResourceAccess('collection', 'invoices', {
        enabled: true,
        rules: [
          { subject: 'public', actions: ['list'], rowScope: 'all' },
          {
            subject: 'permissioned',
            actions: ['view'],
            rowScope: 'filtered',
            condition: 'owner = @request.auth.id',
          },
        ],
      });

      const translated = SwitchboardAdapter.toPolicyStatements(saved, { tenant: 'default' });
      expect(translated.length).toBe(2);
      expect(translated[0].resources[0]).toBe('nrn:ns:datastore:local:default:collection/invoices');

      // Anonymous caller allowed on datastore:list via Switchboard public rule
      const pubDecision = await app.authz.evaluatePolicy({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:default:collection/invoices',
        principal: { type: 'anonymous' },
      });
      expect(pubDecision.allowed).toBe(true);

      // Permissioned caller with canonical scope allowed with rowFilter
      const permDecision = await app.authz.evaluatePolicy({
        action: 'datastore:view',
        resource: 'nrn:ns:datastore:local:default:collection/invoices',
        principal: {
          id: 'usr_42',
          type: 'user',
          scopes: ['collection:invoices:view:own'],
        },
      });
      expect(permDecision.allowed).toBe(true);
      expect(permDecision.rowFilter).toBe('owner = @request.auth.id');

      // Permissioned caller missing scope is denied
      const deniedDecision = await app.authz.evaluatePolicy({
        action: 'datastore:view',
        resource: 'nrn:ns:datastore:local:default:collection/invoices',
        principal: {
          id: 'usr_42',
          type: 'user',
          scopes: ['collection:other:view:own'],
        },
      });
      expect(deniedDecision.allowed).toBe(false);

      // Explicit deny policy registered on evaluator overrides Switchboard public allow
      app.authz.registerStatements([
        {
          sid: 'lockdown-invoices',
          effect: 'deny',
          principals: ['*'],
          actions: ['datastore:list'],
          resources: ['nrn:ns:datastore:local:default:collection/invoices'],
          condition: {
            operators: {
              IpAddress: { 'request.ip': '203.0.113.0/24' },
            },
          },
        },
      ]);

      const overridden = await app.authz.evaluatePolicy({
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:default:collection/invoices',
        principal: { type: 'anonymous' },
        context: { request: { ip: '203.0.113.44' } },
      });
      expect(overridden.allowed).toBe(false);
      expect(overridden.effect).toBe('explicit_deny');
    });

    it('propagates IAM cache invalidation and session revocations across nodes via shared ICacheStore & IPubSubBus', async () => {
      const sharedCache = new InMemoryCacheStore();
      const sharedPubSub = new InMemoryPubSubBus();

      const cfg = new ConfigService({ dataDir: tmpDir });
      const db = new DatabaseService(cfg, undefined, cfg.getAppDbPath('default'));
      await db.init();
      const fts = new FtsService(db);
      const schema = new SchemaService(db, fts, 'default');
      const ruleEngine = new RuleEngine();

      let nodeAChangeCount = 0;
      let nodeBChangeCount = 0;
      const nodeA = new AuthorizationService(db, schema, ruleEngine, 'default', {
        cache: sharedCache,
        pubSub: sharedPubSub,
        onChange: () => {
          nodeAChangeCount++;
        },
      });
      const nodeB = new AuthorizationService(db, schema, ruleEngine, 'default', {
        cache: sharedCache,
        pubSub: sharedPubSub,
        onChange: () => {
          nodeBChangeCount++;
        },
      });
      const sessionA = new SessionService({ appName: 'default', pubSub: sharedPubSub });
      const sessionB = new SessionService({ appName: 'default', pubSub: sharedPubSub });

      try {
        await nodeA.init();
        await nodeB.init();

        // Prime nodeB cache
        await nodeB.getResourceAccess('app', '*');

        // Mutate via nodeA -> broadcasts invalidation to nodeB, without self-echo doubling nodeA's onChange
        await nodeA.setResourceAccess('app', '*', {
          enabled: true,
          rules: [{ subject: 'permissioned', actions: ['admin'] }],
        });
        await new Promise((r) => setImmediate(r));

        expect(nodeAChangeCount).toBe(1);
        expect(nodeBChangeCount).toBe(1);
        const refreshedOnB = await nodeB.getResourceAccess('app', '*');
        expect(refreshedOnB?.enabled).toBe(true);

        // Disposing nodeA must NOT wipe the shared distributed ICacheStore for nodeB
        await nodeA.dispose();
        expect(await sharedCache.get('iam:resource_access:default')).toBeDefined();

        // Cross-node SessionService revocation without self-echo
        await sessionA.subscribe();
        await sessionB.subscribe();

        let revokedOnA = 0;
        let revokedOnB = 0;
        sessionA.onSessionRevoked(() => revokedOnA++);
        sessionB.onSessionRevoked(() => revokedOnB++);

        sessionA.notifySessionRevoked({ principalType: 'user', id: 'usr_99' });
        await new Promise((r) => setImmediate(r));

        expect(revokedOnA).toBe(1); // Local only (no duplicate from pubSub echo)
        expect(revokedOnB).toBe(1); // Received via pubSub
      } finally {
        await sessionA.dispose();
        await sessionB.dispose();
        await nodeA.dispose();
        await nodeB.dispose();
        await db.close();
      }
    });

    it('evicts peer node TokenService.localAdminCache on cross-node revokeAdminSessions() without wiping shared cache on dispose()', async () => {
      const sharedCache = new InMemoryCacheStore();
      const sharedPubSub = new InMemoryPubSubBus();

      const cfg = new ConfigService({ dataDir: tmpDir });
      const registry = new AppRegistry(cfg);
      await registry.init();
      const db = new DatabaseService(cfg, undefined, cfg.getAppDbPath('default'));
      await db.init();
      const fts = new FtsService(db);
      const schema = new SchemaService(db, fts, 'default');
      const ruleEngine = new RuleEngine();
      const authzA = new AuthorizationService(db, schema, ruleEngine, 'default', { cache: sharedCache, pubSub: sharedPubSub });
      const authzB = new AuthorizationService(db, schema, ruleEngine, 'default', { cache: sharedCache, pubSub: sharedPubSub });
      const usersA = new UserService(db, schema, authzA);
      const usersB = new UserService(db, schema, authzB);
      const idsA = new IdentityService(db, usersA, authzA);
      const idsB = new IdentityService(db, usersB, authzB);

      const authA = new AuthService(db, cfg, usersA, idsA, registry, undefined, undefined, undefined, {
        appName: 'default',
        isControlPlane: true,
        authzService: authzA,
        cache: sharedCache,
        pubSub: sharedPubSub,
      });
      const authB = new AuthService(db, cfg, usersB, idsB, registry, undefined, undefined, undefined, {
        appName: 'default',
        isControlPlane: true,
        authzService: authzB,
        cache: sharedCache,
        pubSub: sharedPubSub,
      });

      try {
        await authA.init();
        await authB.init();

        const admin = await authA.createAdmin('xnode-admin@example.com', 'StrongAdminPass123!');
        const login = await authA.authenticateAdmin('xnode-admin@example.com', 'StrongAdminPass123!');

        // Node B verifies and caches admin tokenKey locally in TokenService.localAdminCache
        const verifiedOnB = await authB.verifyToken(login.token);
        expect(verifiedOnB.id).toBe(admin.id);
        expect((authB.getTokenService() as any).localAdminCache.has(admin.id)).toBe(true);

        // Node A revokes admin sessions -> broadcasts over IPubSubBus
        await authA.revokeAdminSessions(admin.id);
        await new Promise((r) => setImmediate(r));

        // Node B MUST have evicted its localAdminCache and immediately reject the revoked token
        expect((authB.getTokenService() as any).localAdminCache.has(admin.id)).toBe(false);
        await expect(authB.verifyToken(login.token)).rejects.toThrow(/revoked or expired/i);

        // Re-login and populate shared cache on Node B; disposing Node A must NOT clear Node B's shared cache entry
        const relogin = await authB.authenticateAdmin('xnode-admin@example.com', 'StrongAdminPass123!');
        await authB.verifyToken(relogin.token);
        await authA.dispose();
        expect(await sharedCache.get(`iam:admin_tk:default:${admin.id}`)).toBeDefined();
      } finally {
        await authA.dispose();
        await authB.dispose();
        await authzA.dispose();
        await authzB.dispose();
        await db.close();
        await registry.close();
      }
    });

    it('prevents stale-write race in RoleRepository.invalidateUserPermissionsCache() and propagates invalidations to peer nodes', async () => {
      const sharedCache = new InMemoryCacheStore();
      const sharedPubSub = new InMemoryPubSubBus();

      const cfg = new ConfigService({ dataDir: tmpDir });
      const db = new DatabaseService(cfg, undefined, cfg.getAppDbPath('default'));
      await db.init();
      const fts = new FtsService(db);
      const schema = new SchemaService(db, fts, 'default');
      const ruleEngine = new RuleEngine();

      const nodeA = new AuthorizationService(db, schema, ruleEngine, 'default', {
        cache: sharedCache,
        pubSub: sharedPubSub,
      });
      const nodeB = new AuthorizationService(db, schema, ruleEngine, 'default', {
        cache: sharedCache,
        pubSub: sharedPubSub,
      });

      try {
        await nodeA.init();
        await nodeB.init();

        const users = new UserService(db, schema, nodeA);
        await users.ensureSystemCollection();
        const user = await users.createUser(
          { email: 'race-user@example.com', password: 'StrongUserPass123!' },
          { isAdmin: true }
        );
        await nodeA.setUserPermissions(user.id, ['collection:invoices:list']);

        // 1. Prime Node B's local userPermCache
        expect(await nodeB.getUserPermissions(user.id)).toEqual(['collection:invoices:list']);

        // 2. Mutate directly in DB and call nodeA.invalidateUserPermissionsCache(user.id)
        await db.prepare('DELETE FROM _user_permissions WHERE userId = ?').run(user.id);
        nodeA.invalidateUserPermissionsCache(user.id);
        await new Promise((r) => setImmediate(r));

        // Peer Node B must have evicted its non-expiring userPermCache via pub/sub
        expect(await nodeB.getUserPermissions(user.id)).toEqual([]);

        // 3. Stale-write race: in-flight getUserPermissions() started before invalidateUserPermissionsCache(userId)
        await nodeA.setUserPermissions(user.id, ['collection:invoices:view']);
        nodeA.clearCache();

        const origAll = db.all.bind(db);
        let releaseInFlight!: () => void;
        const loadStarted = new Promise<void>((resolve) => {
          let intercepted = false;
          (db as any).all = async (sql: string, ...params: any[]) => {
            if (!intercepted && sql.includes('_user_permissions')) {
              intercepted = true;
              const staleRows = await origAll(sql, ...params);
              resolve();
              await new Promise<void>((r) => {
                releaseInFlight = r;
              });
              return staleRows;
            }
            return origAll(sql, ...params);
          };
        });

        try {
          const inFlightPromise = nodeA.getUserPermissions(user.id);
          await loadStarted;

          // Revoke in DB and call invalidateUserPermissionsCache while first load is in flight
          await db.prepare('DELETE FROM _user_permissions WHERE userId = ?').run(user.id);
          nodeA.invalidateUserPermissionsCache(user.id);

          releaseInFlight();
          await inFlightPromise;

          // Subsequent read MUST NOT return stale cached permissions
          expect(await nodeA.getUserPermissions(user.id)).toEqual([]);
        } finally {
          (db as any).all = origAll;
        }
      } finally {
        await nodeA.dispose();
        await nodeB.dispose();
        await db.close();
      }
    });
  });
});
