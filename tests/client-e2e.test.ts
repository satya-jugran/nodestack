import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../src/bootstrap/NodeStack';
import {
  NodeStackClient,
  ClientResponseError,
  MemoryAuthStore,
  WebhookService,
  verifyWebhookSignature,
  computeWebhookSignature,
} from '../packages/client/src';

describe('NodeStackClient End-to-End Integration Tests', () => {
  const testDir = path.resolve(__dirname, '../.test_client_e2e_data');
  const port = 8198;
  let server: NodeStack;
  let client: NodeStackClient;

  beforeAll(async () => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }

    server = await NodeStack.create({
      dataDir: testDir,
      port,
      appName: 'Client E2E Test App',
      enableTransitionalLegacyRoutes: false,
    });

    await server.start(port);

    // Initialize client using MemoryAuthStore for Node test environment
    client = new NodeStackClient(`http://127.0.0.1:${port}`, {
      authStore: new MemoryAuthStore(),
    });
  }, 30000);

  afterAll(async () => {
    await server.stop();
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should query health and settings endpoints', async () => {
    const health = await client.health();
    expect(health.status).toBe('ok');

    const settings = await client.settings();
    expect(settings.appName).toBe('Client E2E Test App');
  });

  it('should detect no admins on fresh instance and create initial superuser', async () => {
    const hasAdmins = await client.admins.hasAdmins();
    expect(hasAdmins).toBe(false);

    const authRes = await client.admins.createInitial('superadmin@nodestack.io', 'supersecret123');
    expect(authRes.token).toBeDefined();
    expect(authRes.admin.email).toBe('superadmin@nodestack.io');

    // Verify authStore auto-persistence and validity
    expect(client.authStore.isValid).toBe(true);
    expect(client.authStore.token).toBe(authRes.token);
    expect(client.authStore.model?.email).toBe('superadmin@nodestack.io');

    const hasAdminsNow = await client.admins.hasAdmins();
    expect(hasAdminsNow).toBe(true);

    const me = await client.admins.getMe();
    expect(me.email).toBe('superadmin@nodestack.io');
  });

  it('should create a collection schema using CollectionService', async () => {
    const col = await client.collections.create({
      name: 'products',
      type: 'base',
      schema: [
        { id: 'f_name', name: 'name', type: 'text', required: true },
        { id: 'f_price', name: 'price', type: 'number', defaultValue: 0 },
        { id: 'f_category', name: 'category', type: 'text' },
        { id: 'f_inStock', name: 'inStock', type: 'bool', defaultValue: true },
      ],
      listRule: '',
      viewRule: '',
      createRule: '',
      updateRule: '',
      deleteRule: '',
    });

    expect(col.name).toBe('products');
    expect(col.schema.length).toBe(4);

    const list = await client.collections.getList();
    expect(list.some((c) => c.name === 'products')).toBe(true);
  });

  it('should perform RecordService CRUD operations', async () => {
    const productsService = client.collection('products');

    // 1. Create records
    const item1 = await productsService.create({
      name: 'Wireless Keyboard',
      price: 49.99,
      category: 'Electronics',
      inStock: true,
    });
    expect(item1.id).toBeDefined();
    expect(item1.name).toBe('Wireless Keyboard');
    expect(item1.price).toBe(49.99);

    const item2 = await productsService.create({
      name: 'Ergonomic Mouse',
      price: 29.99,
      category: 'Electronics',
      inStock: true,
    });

    const item3 = await productsService.create({
      name: 'Coffee Mug',
      price: 12.5,
      category: 'Kitchenware',
      inStock: false,
    });

    // 2. Get list with pagination
    const listRes = await productsService.getList(1, 2);
    expect(listRes.page).toBe(1);
    expect(listRes.perPage).toBe(2);
    expect(listRes.totalItems).toBe(3);
    expect(listRes.totalPages).toBe(2);
    expect(listRes.items.length).toBe(2);

    // 3. Get full list across all pages
    const fullList = await productsService.getFullList({ batch: 2 });
    expect(fullList.length).toBe(3);

    // 4. Query with filter and sort
    const filtered = await productsService.getList(1, 10, {
      filter: "category = 'Electronics' && price > 30",
    });
    expect(filtered.totalItems).toBe(1);
    expect(filtered.items[0].name).toBe('Wireless Keyboard');

    // 5. Get first list item helper
    const firstMatch = await productsService.getFirstListItem("category = 'Kitchenware'");
    expect(firstMatch.name).toBe('Coffee Mug');

    // 6. Get single record by ID
    const single = await productsService.getOne(item1.id);
    expect(single.id).toBe(item1.id);
    expect(single.name).toBe('Wireless Keyboard');

    // 7. Update record
    const updated = await productsService.update(item1.id, {
      price: 39.99,
    });
    expect(updated.price).toBe(39.99);

    // 8. Delete record
    const deleted = await productsService.delete(item3.id);
    expect(deleted).toBe(true);

    const remaining = await productsService.getList();
    expect(remaining.totalItems).toBe(2);
  });

  it('should throw ClientResponseError with 404 for non-existent records', async () => {
    const productsService = client.collection('products');

    try {
      await productsService.getOne('non_existent_id');
      expect.fail('Expected request to fail with 404');
    } catch (err: any) {
      expect(err).toBeInstanceOf(ClientResponseError);
      expect(err.status).toBe(404);
    }
  });

  it('should support Unified IAM authentication and user session management', async () => {
    // 1. Create a user in Unified IAM (_users) via Admin SDK
    const createdUser = await client.iam.users.create({
      email: 'member@nodestack.io',
      password: 'password1234',
      displayName: 'Test Member',
    });
    expect(createdUser.id).toBeDefined();
    expect(createdUser.id.startsWith('usr_')).toBe(true);

    // 2. Separate client for the end-user (independent authStore)
    const userClient = new NodeStackClient(`http://127.0.0.1:${port}`, {
      authStore: new MemoryAuthStore(),
    });

    expect(userClient.authStore.isValid).toBe(false);

    // 3. Authenticate with password via /api/auth/login
    const authResult = await userClient.auth.login('member@nodestack.io', 'password1234');

    expect(authResult.token).toBeDefined();
    expect(authResult.user.email).toBe('member@nodestack.io');

    expect(userClient.authStore.isValid).toBe(true);
    expect(userClient.authStore.token).toBe(authResult.token);
    expect(userClient.authStore.model?.email).toBe('member@nodestack.io');

    // 4. Fetch own profile via /api/auth/me
    const me = await userClient.auth.me();
    expect(me.id).toBe(createdUser.id);
    expect(me.email).toBe('member@nodestack.io');
    expect(me.displayName).toBe('Test Member');

    // 5. Logout revokes session server-side and clears authStore
    await userClient.auth.logout();
    expect(userClient.authStore.isValid).toBe(false);
    expect(userClient.authStore.token).toBe('');
  });

  it('should build file URLs using FileService', () => {
    const url = client.files.getUrl(
      { id: 'prod_99', collection: 'products' },
      'image.webp',
      { download: true, token: true }
    );

    expect(url).toContain('/api/v1/tenants/default/storage/files/products/prod_99/image.webp');
    expect(url).toContain('download=1');
    expect(url).toContain('token=');
  });

  it('should export records to CSV and JSON formats', async () => {
    const productsService = client.collection('products');

    const csvData = await productsService.export('csv');
    expect(typeof csvData).toBe('string');
    expect(csvData).toContain('name');
    expect(csvData).toContain('Wireless Keyboard');

    const jsonData = await productsService.export('json');
    const parsed = typeof jsonData === 'string' ? JSON.parse(jsonData) : jsonData;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
  });

  describe('WebhookService via Client SDK (client.webhooks)', () => {
    let createdWebhookId = '';

    it('should manage webhook configurations via client.webhooks CRUD', async () => {
      // 1. Create a new outbound webhook
      const created = await client.webhooks.create({
        name: 'Order Notifications',
        url: 'https://api.example.com/webhooks/orders',
        collection: 'products',
        event: 'products.created',
        method: 'POST',
        headers: { 'X-Custom-Env': 'production' },
        secret: 'whsec_sample_secret_key_123',
        enabled: true,
      });

      expect(created.id).toBeDefined();
      expect(created.name).toBe('Order Notifications');
      expect(created.url).toBe('https://api.example.com/webhooks/orders');
      expect(created.collection).toBe('products');
      expect(created.secret).toBe('whsec_sample_secret_key_123');
      createdWebhookId = created.id;

      // 2. List webhooks
      const list = await client.webhooks.getList();
      expect(Array.isArray(list)).toBe(true);
      expect(list.some((w) => w.id === createdWebhookId)).toBe(true);

      // 3. Get single webhook by ID
      const single = await client.webhooks.getOne(createdWebhookId);
      expect(single.id).toBe(createdWebhookId);
      expect(single.name).toBe('Order Notifications');

      // 4. Update webhook
      const updated = await client.webhooks.update(createdWebhookId, {
        name: 'Order & Product Notifications',
        enabled: false,
      });
      expect(updated.name).toBe('Order & Product Notifications');
      expect(updated.enabled).toBe(false);

      // Re-enable for subsequent delivery tests
      await client.webhooks.update(createdWebhookId, { enabled: true });

      // 5. Query stats
      const stats = await client.webhooks.getStats();
      expect(stats.totalWebhooks).toBeGreaterThanOrEqual(1);
      expect(stats.activeWebhooks).toBeGreaterThanOrEqual(1);
    });

    it('should dispatch test events and track delivery logs with manual retry and clear', async () => {
      // Mock fetch on server webhook service to simulate successful endpoint response
      const serverWebhooks = (server as any).webhooks;
      if (serverWebhooks) {
        serverWebhooks.setFetch(async () => ({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => '{"received":true}',
        }));
      }

      // 1. Test dispatch
      const testResult = await client.webhooks.test(createdWebhookId, {
        sampleKey: 'sampleValue',
      });
      expect(testResult.id).toBeDefined();
      expect(testResult.webhookId).toBe(createdWebhookId);
      expect(testResult.responseStatus).toBe(200);
      expect(testResult.status).toBe('success');

      // 2. Query delivery logs
      const deliveries = await client.webhooks.getDeliveries({
        webhookId: createdWebhookId,
        page: 1,
        perPage: 10,
      });
      expect(deliveries.items.length).toBeGreaterThan(0);
      expect(deliveries.totalItems).toBeGreaterThan(0);

      // 3. Get single delivery log
      const delivery = await client.webhooks.getDelivery(testResult.id);
      expect(delivery.id).toBe(testResult.id);
      expect(delivery.url).toBe('https://api.example.com/webhooks/orders');

      // 4. Manual retry
      const retryResult = await client.webhooks.retryDelivery(testResult.id);
      expect(retryResult.id).toBeDefined();
      expect(retryResult.attempt).toBeGreaterThanOrEqual(2);

      // 5. Clear delivery logs
      const clearRes = await client.webhooks.clearDeliveries();
      expect(clearRes.success).toBe(true);
      expect(clearRes.deletedCount).toBeGreaterThanOrEqual(1);

      const afterClear = await client.webhooks.getDeliveries({ webhookId: createdWebhookId });
      expect(afterClear.items.length).toBe(0);

      // 6. Delete webhook
      const deleted = await client.webhooks.delete(createdWebhookId);
      expect(deleted).toBe(true);

      const remainingList = await client.webhooks.getList();
      expect(remainingList.some((w) => w.id === createdWebhookId)).toBe(false);
    });

    it('should compute and verify HMAC-SHA256 signatures via WebhookService helper', () => {
      const secret = 'whsec_my_super_secure_secret_987';
      const payload = {
        event: 'posts.created',
        action: 'create',
        collection: 'posts',
        record: { id: 'rec_123', title: 'Hello World' },
        timestamp: '2026-10-20T12:00:00.000Z',
      };

      // 1. Compute signature
      const sig = client.webhooks.computeSignature(payload, secret);
      expect(typeof sig).toBe('string');
      expect(sig.length).toBe(64);

      // 2. Verify raw hex signature
      expect(client.webhooks.verifySignature(payload, sig, secret)).toBe(true);
      expect(WebhookService.verifySignature(payload, sig, secret)).toBe(true);
      expect(verifyWebhookSignature(payload, sig, secret)).toBe(true);

      // 3. Verify signature with "sha256=" prefix (standard Stripe/GitHub/NodeStack header)
      expect(client.webhooks.verifySignature(payload, `sha256=${sig}`, secret)).toBe(true);
      expect(verifyWebhookSignature(payload, `sha256=${sig}`, secret)).toBe(true);

      // 4. Reject tampered payload
      const tamperedPayload = { ...payload, record: { ...payload.record, title: 'Hacked Title' } };
      expect(client.webhooks.verifySignature(tamperedPayload, sig, secret)).toBe(false);

      // 5. Reject wrong secret
      expect(client.webhooks.verifySignature(payload, sig, 'wrong_secret')).toBe(false);

      // 6. Reject empty or invalid signature headers
      expect(client.webhooks.verifySignature(payload, '', secret)).toBe(false);
      expect(client.webhooks.verifySignature(payload, 'invalid_sig', secret)).toBe(false);
    });
  });

  describe('Access Control, Canonical Scope Catalog & Local Roles (client.access)', () => {
    it('manages resource access rules, scope catalog, simulation, local roles, and user access end-to-end', async () => {
      // Create a test collection and a local IAM user
      await client.collections.create({
        name: 'sdk_items',
        schema: [{ id: 'f_name', name: 'name', type: 'text', required: true }],
      });
      const user = await client.iam.users.create({
        email: 'sdk-rbac@example.com',
        password: 'Password123!',
      });

      // 1. Default state is Deny (Admin-only)
      const initial = await client.access.get('collection', 'sdk_items');
      expect(initial.enabled).toBe(false);

      // 2. Enable permissioned access via client.access.set
      const saved = await client.access.set('collection', 'sdk_items', {
        enabled: true,
        rules: [
          {
            subject: 'permissioned',
            actions: ['list', 'view', 'create'],
            rowScope: 'all',
          },
        ],
      });
      expect(saved.enabled).toBe(true);
      expect(saved.canonicalScopes).toEqual(
        expect.arrayContaining([
          'collection:sdk_items:list',
          'collection:sdk_items:view',
          'collection:sdk_items:create',
        ])
      );

      // 3. Switchboard list & catalog reflect enabled resource
      const switchboard = await client.access.list({ resourceType: 'collection', status: 'allowed' });
      expect(switchboard.some((e) => e.resourceName === 'sdk_items' && e.enabled)).toBe(true);

      const catalog = await client.access.catalog();
      expect(catalog.scopes).toContain('collection:sdk_items:list');

      // 4. Dry-run simulation
      const allowSim = await client.access.simulate({
        subjectType: 'permissioned',
        scopes: ['collection:sdk_items:list'],
        resourceType: 'collection',
        resourceName: 'sdk_items',
        action: 'list',
      });
      expect(allowSim.allowed).toBe(true);

      const denySim = await client.access.simulate({
        subjectType: 'permissioned',
        scopes: ['collection:sdk_items:list'],
        resourceType: 'collection',
        resourceName: 'sdk_items',
        action: 'delete',
      });
      expect(denySim.allowed).toBe(false);

      // 5. Local Roles CRUD + User Access assignment
      const role = await client.access.createRole({
        name: 'SdkEditor',
        description: 'SDK managed editor role',
        permissions: ['collection:sdk_items:list', 'collection:sdk_items:view'],
      });
      expect(role.id).toBeTruthy();

      const roles = await client.access.listRoles();
      expect(roles.some((r) => r.id === role.id)).toBe(true);

      const fetchedRole = await client.access.getRole(role.id);
      expect(fetchedRole.name).toBe('SdkEditor');

      const updatedRole = await client.access.updateRole(role.id, {
        permissions: ['collection:sdk_items:list', 'collection:sdk_items:view', 'collection:sdk_items:create'],
      });
      expect(updatedRole.permissions).toContain('collection:sdk_items:create');

      const userAccess = await client.access.setUserAccess(user.id, {
        roleIds: [role.id],
        permissions: ['collection:sdk_items:list'],
      });
      expect(userAccess.roleIds).toEqual([role.id]);
      expect(userAccess.effectivePermissions).toEqual(
        expect.arrayContaining([
          'collection:sdk_items:list',
          'collection:sdk_items:view',
          'collection:sdk_items:create',
        ])
      );

      const fetchedUserAccess = await client.access.getUserAccess(user.id);
      expect(fetchedUserAccess.roleIds).toEqual([role.id]);

      const userRoles = await client.access.getUserRoles(user.id);
      expect(userRoles.roleIds).toEqual([role.id]);

      const clearedRoles = await client.access.setUserRoles(user.id, []);
      expect(clearedRoles.roleIds).toEqual([]);
      expect(clearedRoles.permissions).toEqual(['collection:sdk_items:list']);

      // 6. Delete role & reset resource back to Admin-only
      expect(await client.access.deleteRole(role.id)).toBe(true);
      expect(await client.access.reset('collection', 'sdk_items')).toBe(true);

      const afterReset = await client.access.get('collection', 'sdk_items');
      expect(afterReset.enabled).toBe(false);
    });
  });

  describe('v3 Cloud Contract (CloudErrorResponse, Idempotency-Key & Universal Policy Evaluation)', () => {
    it('unpacks CloudErrorResponse, honors Idempotency-Key replay, and evaluates IAM policies over /api/v1/*', async () => {
      // 1. CloudErrorResponse unpacking on 404
      try {
        await client.datastore.collection('products').getOne('rec_does_not_exist');
        expect.fail('Expected 404 ClientResponseError');
      } catch (err: any) {
        expect(err).toBeInstanceOf(ClientResponseError);
        expect(err.status).toBe(404);
        expect(err.code).toBe('RESOURCE_NOT_FOUND');
        expect(typeof err.requestId).toBe('string');
      }

      // 2. Idempotency-Key replay returns identical record without duplicating
      const first = await client.datastore.collection('products').create(
        { name: 'Idempotent Widget', price: 19.99, category: 'Gadgets', inStock: true },
        { idempotencyKey: 'e2e-widget-key-1' }
      );
      const replay = await client.datastore.collection('products').create(
        { name: 'Idempotent Widget', price: 19.99, category: 'Gadgets', inStock: true },
        { idempotencyKey: 'e2e-widget-key-1' }
      );
      expect(replay.id).toBe(first.id);

      // 3. Universal IAM policy evaluation via /api/v1/tenants/default/iam/policies/evaluate
      const decision = await client.iam.access.evaluatePolicy({
        principal: { type: 'admin', id: 'adm_1', isSuperAdmin: true },
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:default:collection/products',
      });
      expect(decision.allowed).toBe(true);
    });
  });
});
