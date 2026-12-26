import { describe, it, expect, vi } from 'vitest';
import {
  decodeJwtPayload,
  BaseAuthStore,
  MemoryAuthStore,
  LocalAuthStore,
  ClientResponseError,
  FileService,
  RealtimeService,
  LogService,
  NodeStackClient,
} from '../src';

describe('nodestack-client Unit Tests', () => {
  describe('JWT Payload Decoding & AuthStore Expiration', () => {
    // Helper to generate a fake unverified JWT with given payload
    function createTestToken(payload: Record<string, any>): string {
      const buf = (globalThis as any).Buffer;
      const header = buf.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64');
      const body = buf.from(JSON.stringify(payload)).toString('base64');
      const signature = 'test_signature';
      return `${header}.${body}.${signature}`;
    }

    it('should decode payload correctly from valid JWT string', () => {
      const token = createTestToken({ sub: 'user_123', email: 'test@nodestack.io' });
      const payload = decodeJwtPayload(token);
      expect(payload).toBeDefined();
      expect(payload?.sub).toBe('user_123');
      expect(payload?.email).toBe('test@nodestack.io');
    });

    it('should return null for invalid or malformed tokens', () => {
      expect(decodeJwtPayload('')).toBeNull();
      expect(decodeJwtPayload('invalid.token')).toBeNull();
      expect(decodeJwtPayload('a.b.c.d')).toBeNull();
    });

    it('should accurately calculate isValid based on exp timestamp', () => {
      const store = new MemoryAuthStore();
      expect(store.isValid).toBe(false);

      // Future expiration (valid)
      const futureExp = Math.floor(Date.now() / 1000) + 3600;
      const validToken = createTestToken({ exp: futureExp });
      store.save(validToken, { id: 'u_1', created: '', updated: '' });
      expect(store.isValid).toBe(true);
      expect(store.token).toBe(validToken);
      expect(store.model?.id).toBe('u_1');

      // Past expiration (expired)
      const pastExp = Math.floor(Date.now() / 1000) - 3600;
      const expiredToken = createTestToken({ exp: pastExp });
      store.save(expiredToken);
      expect(store.isValid).toBe(false);

      // Token without exp claim is treated as valid
      const noExpToken = createTestToken({ sub: 'admin' });
      store.save(noExpToken);
      expect(store.isValid).toBe(true);

      // Clearing resets validity
      store.clear();
      expect(store.isValid).toBe(false);
      expect(store.token).toBe('');
      expect(store.model).toBeNull();
    });

    it('should notify onChange listeners when state changes and allow unbinding', () => {
      const store = new MemoryAuthStore();
      const listener = vi.fn();
      const unbind = store.onChange(listener);

      store.save('tok_123', { id: 'user_1', created: '', updated: '' });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith('tok_123', expect.objectContaining({ id: 'user_1' }));

      store.clear();
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledWith('', null);

      unbind();
      store.save('tok_456');
      expect(listener).toHaveBeenCalledTimes(2); // No further calls
    });
  });

  describe('LocalAuthStore with Mock Storage', () => {
    it('should synchronize state to and from storage', () => {
      const storageData: Record<string, string> = {};
      const mockStorage = {
        getItem: (k: string) => storageData[k] || null,
        setItem: (k: string, v: string) => {
          storageData[k] = v;
        },
        removeItem: (k: string) => {
          delete storageData[k];
        },
      };

      const store1 = new LocalAuthStore('test_key', mockStorage);
      store1.save('persisted_token', { id: 'rec_99', created: '', updated: '' });

      expect(storageData['test_key']).toBeDefined();
      expect(JSON.parse(storageData['test_key']).token).toBe('persisted_token');

      // Second store instance loads existing persisted data on init
      const store2 = new LocalAuthStore('test_key', mockStorage);
      expect(store2.token).toBe('persisted_token');
      expect(store2.model?.id).toBe('rec_99');

      store2.clear();
      expect(storageData['test_key']).toBeUndefined();
    });
  });

  describe('ClientResponseError', () => {
    it('should format error status, url, message, and toJSON properly', () => {
      const err = new ClientResponseError({
        url: 'http://localhost:8090/api/test',
        status: 404,
        data: { message: 'Item not found', code: 'NOT_FOUND' },
      });

      expect(err.name).toBe('ClientResponseError');
      expect(err.status).toBe(404);
      expect(err.url).toBe('http://localhost:8090/api/test');
      expect(err.message).toBe('Item not found');
      expect(err.isAbort).toBe(false);

      const json = err.toJSON();
      expect(json.status).toBe(404);
      expect(json.message).toBe('Item not found');
      expect(json.data.code).toBe('NOT_FOUND');
    });

    it('should detect abort errors', () => {
      const err = new ClientResponseError({
        isAbort: true,
        message: 'Request was aborted',
      });
      expect(err.isAbort).toBe(true);
      expect(err.message).toBe('Request was aborted');
    });
  });

  describe('FileService', () => {
    const mockClient: any = {
      baseUrl: 'http://127.0.0.1:8090',
      authStore: { token: 'jwt_admin_token' },
      send: vi.fn(),
    };

    const files = new FileService(mockClient);

    it('should build file URLs correctly from record object', () => {
      const url = files.getUrl(
        { id: 'rec_abc', collection: 'posts' },
        'sample.png'
      );
      expect(url).toBe('http://127.0.0.1:8090/api/v1/tenants/default/storage/files/posts/rec_abc/sample.png');
    });

    it('should support download and token options', () => {
      const url = files.getUrl(
        { id: 'rec_abc', collectionName: 'documents' },
        'report.pdf',
        { download: true, token: true }
      );
      expect(url).toBe(
        'http://127.0.0.1:8090/api/v1/tenants/default/storage/files/documents/rec_abc/report.pdf?download=1&token=jwt_admin_token'
      );
    });

    it('should support record ID string with collection option override', () => {
      const url = files.getUrl('rec_123', 'avatar.jpg', {
        collection: 'users',
        token: 'custom_token',
      });
      expect(url).toBe(
        'http://127.0.0.1:8090/api/v1/tenants/default/storage/files/users/rec_123/avatar.jpg?token=custom_token'
      );
    });

    it('should throw an error if collection or record ID is missing', () => {
      expect(() => files.getUrl('', 'test.png')).toThrow();
      expect(() => files.getUrl({ id: 'rec_1' }, 'test.png')).toThrow();
    });
  });

  describe('RealtimeService with Mock EventSource', () => {
    class MockEventSource {
      public listeners: Record<string, Function[]> = {};
      public url: string;
      public onerror: any = null;

      constructor(url: string) {
        this.url = url;
        // Simulate async handshake emission
        setTimeout(() => {
          this.emit('NS_CONNECT', { data: JSON.stringify({ clientId: 'cl_mock_123' }) });
        }, 10);
      }

      public addEventListener(type: string, listener: Function) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(listener);
      }

      public removeEventListener(type: string, listener: Function) {
        if (this.listeners[type]) {
          this.listeners[type] = this.listeners[type].filter((l) => l !== listener);
        }
      }

      public emit(type: string, event: any) {
        if (this.listeners[type]) {
          for (const l of this.listeners[type]) {
            l(event);
          }
        }
      }

      public close() {}
    }

    it('should connect, complete handshake, register topic, and dispatch event', async () => {
      let registeredSubscriptions: any = null;

      const mockClient: any = {
        baseUrl: 'http://127.0.0.1:8090',
        tenantId: 'default',
        authStore: { token: '' },
        send: vi.fn().mockImplementation(async (path: string, options: any) => {
          if (path === '/api/v1/tenants/default/messaging/realtime' && options.method === 'POST') {
            registeredSubscriptions = options.body.subscriptions;
            return null;
          }
          return null;
        }),
      };

      const realtime = new RealtimeService(mockClient, MockEventSource);

      const receivedEvents: any[] = [];
      const unsubscribe = await realtime.subscribe('posts', (e) => {
        receivedEvents.push(e);
      });

      expect(realtime.isConnected).toBe(true);
      expect(registeredSubscriptions).toContain('posts');

      // Dispatch simulated event through the mock EventSource
      const es = (realtime as any).eventSource as MockEventSource;
      es.emit('posts', {
        data: JSON.stringify({
          action: 'create',
          record: { id: 'post_1', title: 'Realtime Post' },
        }),
      });

      expect(receivedEvents.length).toBe(1);
      expect(receivedEvents[0].action).toBe('create');
      expect(receivedEvents[0].record.title).toBe('Realtime Post');

      // Unsubscribe
      await unsubscribe();
      expect((realtime as any).subscriptions.has('posts')).toBe(false);

      realtime.disconnect();
      expect(realtime.isConnected).toBe(false);
    });

    it('should include clientSecret from NS_CONNECT handshake when syncing subscriptions', async () => {
      class MockSecretEventSource {
        public listeners: Record<string, Function[]> = {};
        public onerror: any = null;

        constructor(_url: string) {
          setTimeout(() => {
            this.emit('NS_CONNECT', {
              data: JSON.stringify({ clientId: 'cl_sec_1', clientSecret: 'sec_token_abc' }),
            });
          }, 10);
        }

        public addEventListener(type: string, listener: Function) {
          if (!this.listeners[type]) this.listeners[type] = [];
          this.listeners[type].push(listener);
        }

        public emit(type: string, event: any) {
          if (this.listeners[type]) {
            for (const l of this.listeners[type]) l(event);
          }
        }

        public close() {}
      }

      let lastPostBody: any = null;
      const mockClient: any = {
        baseUrl: 'http://127.0.0.1:8090',
        tenantId: 'default',
        authStore: { token: '' },
        send: vi.fn().mockImplementation(async (path: string, options: any) => {
          if (path === '/api/v1/tenants/default/messaging/realtime' && options.method === 'POST') {
            lastPostBody = options.body;
            return null;
          }
          return null;
        }),
      };

      const realtime = new RealtimeService(mockClient, MockSecretEventSource);
      await realtime.subscribe('posts', () => {});
      expect(lastPostBody).toEqual({
        clientId: 'cl_sec_1',
        clientSecret: 'sec_token_abc',
        subscriptions: ['posts'],
      });

      realtime.disconnect();
    });
  });
describe('Multi-Application & MVP SDK Support', () => {
    it('should create scoped client with client.app(slug) and inject x-nodestack-app header', async () => {
      let requestedHeaders = {};
      const mockFetch = vi.fn().mockImplementation(async (url, opts) => {
        requestedHeaders = opts.headers;
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ items: [], totalItems: 0 }),
        };
      });

      const client = new NodeStackClient('http://127.0.0.1:8090', { fetch: mockFetch as any });
      const storeClient = client.app('store-app');

      expect(storeClient.appName).toBe('store-app');

      await storeClient.collection('products').getList();
      expect(requestedHeaders['x-nodestack-app']).toBe('store-app');

      // Regular client does not inject header
      await client.collection('products').getList();
      expect(requestedHeaders['x-nodestack-app']).toBeUndefined();
    });

    it('should format scoped file URLs with /api/v1/tenants/:tenantId/storage/files/... in FileService', () => {
      const client = new NodeStackClient('http://127.0.0.1:8090');
      const storeClient = client.app('store-app');

      const urlDefault = client.files.getUrl({ id: 'rec_1', collection: 'photos' }, 'banner.jpg');
      expect(urlDefault).toBe('http://127.0.0.1:8090/api/v1/tenants/default/storage/files/photos/rec_1/banner.jpg');

      const urlScoped = storeClient.files.getUrl({ id: 'rec_1', collection: 'photos' }, 'banner.jpg');
      expect(urlScoped).toBe('http://127.0.0.1:8090/api/v1/tenants/store-app/storage/files/photos/rec_1/banner.jpg');

      const urlOverride = client.files.getUrl(
        { id: 'rec_1', collection: 'photos' },
        'banner.jpg',
        { app: 'custom-app' }
      );
      expect(urlOverride).toBe('http://127.0.0.1:8090/api/v1/tenants/custom-app/storage/files/photos/rec_1/banner.jpg');
    });

    it('should connect Realtime EventSource to /api/v1/tenants/:tenantId/messaging/realtime', async () => {
      let connectedUrl = '';
      class MockEventSourceApp {
        public listeners: Record<string, Function[]> = {};
        constructor(url: string) {
          connectedUrl = url;
          setTimeout(() => {
            if (this.listeners['NS_CONNECT']) {
              this.listeners['NS_CONNECT'].forEach(cb => cb({ data: JSON.stringify({ clientId: 'cl_app_1' }) }));
            }
          }, 5);
        }
        public addEventListener(type: string, cb: Function) {
          if (!this.listeners[type]) this.listeners[type] = [];
          this.listeners[type].push(cb);
        }
        public removeEventListener() {}
        public close() {}
      }

      const mockFetch = vi.fn().mockImplementation(async () => ({
        ok: true,
        status: 204,
        headers: { get: () => '' },
      }));

      const client = new NodeStackClient('http://127.0.0.1:8090', {
        fetch: mockFetch as any,
        EventSource: MockEventSourceApp,
      });
      const crmClient = client.app('crm-app');

      await crmClient.realtime.connect();
      expect(connectedUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/crm-app/messaging/realtime');
    });

    it('should manage applications via client.apps service (CRUD)', async () => {
      let lastMethod = '';
      let lastUrl = '';
      let lastBody: any = null;

      const mockFetch = vi.fn().mockImplementation(async (url, opts) => {
        lastUrl = url;
        lastMethod = opts.method;
        lastBody = opts.body ? JSON.parse(opts.body) : null;
        if (opts.method === 'DELETE') {
          return { ok: true, status: 204, headers: { get: () => '' } };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ id: 'app_1', name: 'crm-app', displayName: 'CRM App', environment: 'development' }),
        };
      });

      const client = new NodeStackClient('http://127.0.0.1:8090', { fetch: mockFetch as any });

      await client.apps.getList();
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/control/tenants');
      expect(lastMethod).toBe('GET');

      await client.apps.create({ name: 'crm-app', displayName: 'CRM App', template: 'crm' });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/control/tenants');
      expect(lastMethod).toBe('POST');
      expect(lastBody.name).toBe('crm-app');
      expect(lastBody.displayName).toBe('CRM App');
      expect(lastBody.template).toBe('crm');

      await client.apps.getOne('crm-app');
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/control/tenants/crm-app');
      expect(lastMethod).toBe('GET');

      await client.apps.update('crm-app', { displayName: 'CRM Updated', environment: 'production' });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/control/tenants/crm-app');
      expect(lastMethod).toBe('PATCH');
      expect(lastBody.displayName).toBe('CRM Updated');
      expect(lastBody.environment).toBe('production');

      const deleted = await client.apps.delete('crm-app');
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/control/tenants/crm-app');
      expect(lastMethod).toBe('DELETE');
      expect(deleted).toBe(true);
    });

    it('should support External OIDC auth config discovery, app authMode updates, and error codes', async () => {
      const requests: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];

      const mockFetch = vi.fn().mockImplementation(async (url, opts) => {
        requests.push({
          url,
          method: opts.method,
          headers: opts.headers || {},
          body: opts.body ? JSON.parse(opts.body) : null,
        });

        if (url.endsWith('/iam/auth/login')) {
          return {
            ok: false,
            status: 403,
            statusText: 'Forbidden',
            headers: { get: () => 'application/json' },
            json: async () => ({
              error: {
                code: 'EXTERNAL_AUTH_ENFORCED',
                message: 'Local authentication is disabled; this application enforces External OIDC authentication.',
                statusCode: 403,
                requestId: 'req_oidc_1',
                traceId: 'tr_oidc_1',
              },
            }),
          };
        }

        if (url.endsWith('/auth/config')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              authMode: 'external_oidc',
              oidc: {
                issuer: 'https://auth.example.com',
                audience: 'https://api.example.com',
              },
            }),
          };
        }

        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            id: 'app_oidc',
            name: 'OIDC App',
            slug: 'oidc-app',
            authMode: 'external_oidc',
            authConfig: {
              oidc: {
                issuer: 'https://auth.example.com',
                audience: 'https://api.example.com',
              },
            },
          }),
        };
      });

      const client = new NodeStackClient('http://127.0.0.1:8090', { fetch: mockFetch as any });

      const defaultCfg = await client.getAuthConfig();
      expect(defaultCfg.authMode).toBe('external_oidc');
      expect(defaultCfg.oidc?.issuer).toBe('https://auth.example.com');
      expect(requests[0].url).toBe('http://127.0.0.1:8090/api/v1/tenants/default/iam/auth/config');

      await client.apps.getAuthConfig('oidc-app');
      expect(requests[1].url).toBe('http://127.0.0.1:8090/api/v1/tenants/oidc-app/iam/auth/config');

      await client.app('oidc-app').getAuthConfig();
      expect(requests[2].url).toBe('http://127.0.0.1:8090/api/v1/tenants/oidc-app/iam/auth/config');
      expect(requests[2].headers['x-nodestack-app']).toBe('oidc-app');

      await client.apps.update('oidc-app', {
        authMode: 'hybrid',
        authConfig: {
          oidc: {
            issuer: 'https://auth.example.com',
            audience: ['https://api.example.com'],
            requireDpop: true,
          },
        },
      });
      expect(requests[3].method).toBe('PATCH');
      expect(requests[3].body.authMode).toBe('hybrid');
      expect(requests[3].body.authConfig.oidc.requireDpop).toBe(true);

      try {
        await client.auth.login('user@example.com', 'secret');
        expect.fail('Expected EXTERNAL_AUTH_ENFORCED error');
      } catch (err: any) {
        expect(err).toBeInstanceOf(ClientResponseError);
        expect(err.status).toBe(403);
        expect(err.code).toBe('EXTERNAL_AUTH_ENFORCED');
        expect(err.requestId).toBe('req_oidc_1');
        expect(err.traceId).toBe('tr_oidc_1');
      }
    });

    it('should support Unified IAM AuthService and IamUsersService endpoints', async () => {
      const requests: Array<{ url: string; method: string; body: any }> = [];
      const mockFetch = vi.fn().mockImplementation(async (url, opts) => {
        requests.push({
          url: String(url),
          method: opts.method || 'GET',
          body: opts.body ? JSON.parse(opts.body) : null,
        });
        const headers = { get: () => 'application/json' };
        if (String(url).endsWith('/iam/auth/register') || String(url).endsWith('/iam/auth/login') || String(url).endsWith('/iam/auth/refresh')) {
          return {
            ok: true,
            status: 200,
            headers,
            json: async () => ({
              token: 'jwt_iam_tok',
              user: { id: 'usr_01TEST', email: 'alice@example.com', displayName: 'Alice', verified: false, disabled: false, authSource: 'local', metadata: {} },
            }),
          };
        }
        if (String(url).endsWith('/iam/auth/logout') || opts.method === 'DELETE') {
          return { ok: true, status: 204, headers: { get: () => '' } };
        }
        if (String(url).includes('/identities')) {
          return { ok: true, status: 200, headers, json: async () => ({ items: [{ id: 'ext_1', provider: 'google' }], totalItems: 1 }) };
        }
        return { ok: true, status: 200, headers, json: async () => ({ id: 'usr_01TEST', items: [], totalItems: 0 }) };
      });

      const client = new NodeStackClient('http://127.0.0.1:8090', { fetch: mockFetch as any });
      const reg = await client.auth.register({ email: 'alice@example.com', password: 'Password123!', displayName: 'Alice' });
      expect(reg.token).toBe('jwt_iam_tok');
      expect(client.authStore.token).toBe('jwt_iam_tok');
      expect(requests[0].url).toBe('http://127.0.0.1:8090/api/v1/tenants/default/iam/auth/register');

      const ids = await client.auth.listMyIdentities();
      expect(ids).toHaveLength(1);
      expect(ids[0].id).toBe('ext_1');

      await client.auth.logout();
      expect(client.authStore.token).toBe('');

      const appClient = client.app('shop-app');
      await appClient.iam.users.list({ search: 'alice', authSource: 'local' });
      expect(requests[requests.length - 1].url).toBe('http://127.0.0.1:8090/api/v1/tenants/shop-app/iam/auth/users?search=alice&authSource=local');

      await appClient.iam.users.revokeSessions('usr_01TEST');
      expect(requests[requests.length - 1].url).toBe('http://127.0.0.1:8090/api/v1/tenants/shop-app/iam/auth/users/usr_01TEST/revoke-sessions');

      await appClient.iam.access.getUserAccess('usr_01TEST');
      expect(requests[requests.length - 1].url).toBe('http://127.0.0.1:8090/api/v1/tenants/shop-app/iam/auth/users/usr_01TEST/permissions');
    });

    it('should operate on queues via client.queue(name) (send, claim, complete, fail, getJob, forceSkip)', async () => {
      let lastMethod = '';
      let lastUrl = '';
      let lastBody = null;

      const mockFetch = vi.fn().mockImplementation(async (url, opts) => {
        lastUrl = url;
        lastMethod = opts.method;
        lastBody = opts.body ? JSON.parse(opts.body) : null;
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ success: true, id: 'msg_123', status: 'completed' }),
        };
      });

      const client = new NodeStackClient('http://127.0.0.1:8090', { fetch: mockFetch as any });
      const q = client.queue('email-notifications');

      // 1. send
      await q.send({ to: 'alice@example.com' }, { delaySeconds: 10, priority: 5 });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages');
      expect(lastMethod).toBe('POST');
      expect(lastBody).toEqual({
        payload: { to: 'alice@example.com' },
        delaySeconds: 10,
        priority: 5,
      });

      // 2. claim
      await q.claim({ visibilityTimeoutSeconds: 30, limit: 1 });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages?limit=1&visibilityTimeoutSeconds=30');
      expect(lastMethod).toBe('GET');

      // 3. complete / ack
      await q.complete('msg_123', { delivered: true });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages/msg_123/ack');
      expect(lastMethod).toBe('POST');
      expect(lastBody).toEqual({ result: { delivered: true } });

      // 4. fail / nack
      await q.fail('msg_123', 'SMTP connection timeout');
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages/msg_123/nack');
      expect(lastMethod).toBe('POST');
      expect(lastBody).toEqual({ error: 'SMTP connection timeout' });

      // 5. getMessage / getJob
      await q.getMessage('msg_123');
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages/msg_123');
      expect(lastMethod).toBe('GET');

      // 6. upsert queue config with strictOrder and maxAttempts 0
      await q.upsert({ strictOrder: true, concurrency: 5, maxAttempts: 0 });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues');
      expect(lastMethod).toBe('POST');
      expect(lastBody).toEqual({ name: 'email-notifications', strictOrder: true, concurrency: 5, maxAttempts: 0 });

      // 7. getConfig
      await q.getConfig();
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications');
      expect(lastMethod).toBe('GET');

      // 8. touch with claimToken
      await q.touch('msg_123', 60, { claimToken: 'token_abc' });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages/msg_123/touch');
      expect(lastMethod).toBe('POST');
      expect(lastBody).toEqual({ extensionSeconds: 60, claimToken: 'token_abc' });

      // 9. complete with claimToken
      await q.complete('msg_123', { success: true }, { claimToken: 'token_abc' });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages/msg_123/ack');
      expect(lastMethod).toBe('POST');
      expect(lastBody).toEqual({ result: { success: true }, claimToken: 'token_abc' });

      // 10. fail with backoffDelayMs=0 and claimToken
      await q.fail('msg_123', 'worker error', { backoffDelayMs: 0, claimToken: 'token_abc' });
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages/msg_123/nack');
      expect(lastMethod).toBe('POST');
      expect(lastBody).toEqual({ error: 'worker error', backoffDelayMs: 0, claimToken: 'token_abc' });

      // 11. forceSkip to DLQ
      await q.forceSkip('msg_123', 'stuck poisoning item');
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications/messages/msg_123/skip');
      expect(lastMethod).toBe('POST');
      expect(lastBody).toEqual({ reason: 'stuck poisoning item' });

      // 12. delete queue
      await q.delete();
      expect(lastUrl).toBe('http://127.0.0.1:8090/api/v1/tenants/default/messaging/queues/email-notifications');
      expect(lastMethod).toBe('DELETE');
    });
  });

  describe('LogService Batch Ingestion & Query API', () => {
    it('should batch logs, flush to /api/logs/ingest, and support admin query/stats/policies', async () => {
      const calls: Array<{ url: string; method: string; body: any }> = [];
      const mockFetch = async (input: any, init: any) => {
        const url = String(input);
        const method = init?.method || 'GET';
        const body = init?.body ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });

        const headers = { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) };

        if (url.endsWith('/logs/ingest')) {
          return {
            ok: true,
            status: 202,
            headers,
            json: async () => ({ accepted: body?.entries?.length || 0, rejected: 0 }),
          } as any;
        }
        if (url.includes('/logs/stats')) {
          return {
            ok: true,
            status: 200,
            headers,
            json: async () => ({ hotCount: 10, archiveCount: 5, bufferSize: 0, hardBufferLimit: 5000, droppedCount: 0, sampledOutCount: 0, truncatedCount: 0, lastSweepAt: null, lastSweepResult: null }),
          } as any;
        }
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => ({ items: [], totalItems: 0, totalPages: 1, page: 1, perPage: 50 }),
        } as any;
      };

      const client = new NodeStackClient('http://127.0.0.1:8090', {
        fetch: mockFetch as any,
        apiKey: 'nsk_test_123',
        logs: {
          category: 'sdk',
          stream: 'unit-test',
          autoFlush: false,
          maxBatchSize: 10,
        },
      });

      client.logs.info('User signed in', { traceId: 'tr_1', metadata: { plan: 'pro' } });
      client.logs.error('Payment failed', { traceId: 'tr_1' });
      expect(client.logs.getPendingCount()).toBe(2);

      const flushRes = await client.logs.flush();
      expect(flushRes).toEqual({ accepted: 2, rejected: 0 });
      expect(client.logs.getPendingCount()).toBe(0);
      expect(calls[0].url).toBe('http://127.0.0.1:8090/api/v1/tenants/default/observability/logs/ingest');
      expect(calls[0].method).toBe('POST');
      expect(calls[0].body.entries).toHaveLength(2);
      expect(calls[0].body.entries[0].stream).toBe('unit-test');

      await client.logs.query({ category: 'sdk', level: 'error', source: 'both' });
      expect(calls[1].url).toContain('/api/v1/tenants/default/observability/logs?category=sdk&level=error&source=both');

      // v3 removes Proxy hack: client.logs is a pure LogService instance; client.getLogs() queries logs
      expect(typeof client.logs).toBe('object');
      expect(client.logs instanceof LogService).toBe(true);
      await client.getLogs(2, 25);
      expect(calls[2].url).toContain('/api/v1/tenants/default/observability/logs?page=2&perPage=25');

      const stats = await client.logs.getStats();
      expect(stats.hotCount).toBe(10);
      await client.logs.dispose();
    });

    it('should authenticate client.logs.tail() via Authorization header for apiKey without leaking credentials in the URL', async () => {
      const tailCalls: Array<{ url: string; headers: Record<string, string>; aborted: boolean }> = [];
      const sseChunk = new TextEncoder().encode(
        `event: connected\ndata: {"ok":true}\n\nevent: log\ndata: ${JSON.stringify({
          id: 'log_sdk_tail_1',
          category: 'http',
          stream: 'api',
          level: 'info',
          message: 'GET /api/orders -> 200 (4.1ms)',
          traceId: 'tr_tail_1',
          requestId: null,
          appName: 'shop-app',
          method: 'GET',
          url: '/api/orders',
          status: 200,
          duration: 4.1,
          ip: null,
          authId: null,
          authCollection: null,
          userAgent: null,
          data: null,
          created: new Date().toISOString(),
        })}\n\n`
      );

      const mockFetch = async (input: any, init: any) => {
        const call = {
          url: String(input),
          headers: (init?.headers || {}) as Record<string, string>,
          aborted: false,
        };
        init?.signal?.addEventListener?.('abort', () => {
          call.aborted = true;
        });
        tailCalls.push(call);
        let idx = 0;
        return {
          ok: true,
          status: 200,
          body: {
            getReader() {
              return {
                async read() {
                  if (idx === 0) {
                    idx++;
                    return { value: sseChunk, done: false };
                  }
                  return { value: undefined, done: true };
                },
              };
            },
          },
        } as any;
      };

      const apiKeyClient = new NodeStackClient('http://127.0.0.1:8090', {
        fetch: mockFetch as any,
        apiKey: 'nsk_admin_secret_key',
        app: 'shop-app',
        logs: { autoFlush: false },
      });

      const received: any[] = [];
      const unsub = apiKeyClient.logs.tail({ category: 'http', durationOp: 'gt', durationMs: 2 }, (entry) => {
        received.push(entry);
      });

      await new Promise((r) => setTimeout(r, 20));
      unsub();

      expect(tailCalls).toHaveLength(1);
      expect(tailCalls[0].url).toBe(
        'http://127.0.0.1:8090/api/v1/tenants/shop-app/observability/logs/tail?category=http&durationOp=gt&durationMs=2'
      );
      expect(tailCalls[0].url).not.toContain('token=');
      expect(tailCalls[0].url).not.toContain('nsk_admin_secret_key');
      expect(tailCalls[0].headers['Authorization']).toBe('Bearer nsk_admin_secret_key');
      expect(tailCalls[0].headers['x-nodestack-app']).toBe('shop-app');
      expect(tailCalls[0].aborted).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0].id).toBe('log_sdk_tail_1');

      // Explicit EventSource-only configuration rejects apiKey clearly
      class DummyEventSource {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      }
      const esOnlyClient = new NodeStackClient('http://127.0.0.1:8090', {
        apiKey: 'nsk_admin_secret_key',
        EventSource: DummyEventSource,
        logs: { autoFlush: false },
      });
      (esOnlyClient as any).getFetch = () => null;
      expect(() => esOnlyClient.logs.tail()).toThrow(/EventSource does not support API key headers/i);
    });
  });

  describe('v3 Modular Cloud Namespaces, Idempotency-Key & Policy Evaluation', () => {
    it('exposes all 9 cloud namespaces and injects Idempotency-Key header on mutating requests', async () => {
      const captured: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
      const mockFetch = vi.fn().mockImplementation(async (url, opts) => {
        captured.push({ url: String(url), method: opts?.method || 'GET', headers: opts?.headers || {} });
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ allowed: true, effect: 'Allow', matchedStatements: [] }),
        };
      });

      const client = new NodeStackClient('http://127.0.0.1:8090', {
        tenant: 'acme',
        fetch: mockFetch as any,
      });

      expect(client.tenantId).toBe('acme');
      expect(client.controlPlane.admins).toBe(client.admins);
      expect(client.controlPlane.tenants).toBe(client.apps);
      expect(client.iam.auth).toBe(client.auth);
      expect(client.iam.users).toBe(client.users);
      expect(client.iam.apiKeys).toBe(client.apiKeys);
      expect(client.datastore.collections).toBe(client.collections);
      expect(client.datastore.backups).toBe(client.backups);
      expect(client.controlPlane.backups).toBe(client.backups);
      expect(client.storage).toBe(client.files);
      expect(client.compute.functions).toBe(client.functions);
      expect(client.workflows.flows).toBe(client.flows);
      expect(client.messaging.realtime).toBe(client.realtime);
      expect(client.messaging.webhooks).toBe(client.webhooks);
      expect(client.scheduler.cron).toBe(client.cron);
      expect(client.observability.logs).toBe(client.logs);

      await client.datastore.collection('orders').create(
        { total: 42 },
        { idempotencyKey: 'idem-order-1' }
      );
      expect(captured[0].url).toBe('http://127.0.0.1:8090/api/v1/tenants/acme/datastore/collections/orders/records');
      expect(captured[0].headers['Idempotency-Key']).toBe('idem-order-1');

      await client.iam.access.evaluatePolicy({
        principal: { type: 'admin', id: 'adm_1', isSuperAdmin: true },
        action: 'datastore:list',
        resource: 'nrn:ns:datastore:local:acme:collection/orders',
      });
      expect(captured[1].url).toBe('http://127.0.0.1:8090/api/v1/tenants/acme/iam/policies/evaluate');
      expect(captured[1].method).toBe('POST');

      await client.observability.metrics();
      expect(captured[2].url).toBe('http://127.0.0.1:8090/api/v1/tenants/acme/observability/metrics');

      await client.collections.create({ name: 'invoices', schema: [] }, { idempotencyKey: 'idem-col-1' });
      expect(captured[3].headers['Idempotency-Key']).toBe('idem-col-1');

      await client.users.create({ email: 'u@acme.dev', password: 'Password123!' }, { idempotencyKey: 'idem-usr-1' });
      expect(captured[4].headers['Idempotency-Key']).toBe('idem-usr-1');

      await client.apps.create({ name: 'beta' }, { idempotencyKey: 'idem-app-1' });
      expect(captured[5].headers['Idempotency-Key']).toBe('idem-app-1');

      await client.webhooks.create({ name: 'wh', url: 'https://example.com', events: ['*'] }, { idempotencyKey: 'idem-wh-1' });
      expect(captured[6].headers['Idempotency-Key']).toBe('idem-wh-1');

      await client.backups.create({ label: 'v1', idempotencyKey: 'idem-bak-1' });
      expect(captured[7].headers['Idempotency-Key']).toBe('idem-bak-1');

      await client.apiKeys.create({ name: 'ci', role: 'admin' }, { idempotencyKey: 'idem-key-1' });
      expect(captured[8].headers['Idempotency-Key']).toBe('idem-key-1');

      await client.controlPlane.backups.getHostTopology({ source: 'all', days: 30 });
      expect(captured[9].url).toBe('http://127.0.0.1:8090/api/v1/control/backups/topology?source=all&days=30');
      expect(captured[9].method).toBe('GET');

      await client.controlPlane.backups.purgeTenant('legacy-app', { reason: 'Offboarding', wait: true });
      expect(captured[10].url).toBe('http://127.0.0.1:8090/api/v1/control/backups/tenants/legacy-app/purge?wait=true');
      expect(captured[10].method).toBe('POST');
    });
  });

  describe('AdminService Control-Plane Lifecycle Methods', () => {
    it('supports list, getOne, create, update, revokeSessions, delete, and updateMe with authStore token rotation', async () => {
      const captured: Array<{ url: string; method: string; body?: any }> = [];
      const mockFetch = vi.fn().mockImplementation(async (url, opts) => {
        const parsedBody = opts?.body ? JSON.parse(String(opts.body)) : undefined;
        captured.push({ url: String(url), method: opts?.method || 'GET', body: parsedBody });

        const u = String(url);
        const m = opts?.method || 'GET';
        if (m === 'GET' && u.endsWith('/api/v1/control/admins')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              items: [{ id: 'adm_1', email: 'founder@nodestack.io', displayName: 'Founder', disabled: false, created: '', updated: '' }],
              totalItems: 1,
            }),
          };
        }
        if (m === 'GET' && u.endsWith('/api/v1/control/admins/adm_1')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({ id: 'adm_1', email: 'founder@nodestack.io', displayName: 'Founder', disabled: false, created: '', updated: '' }),
          };
        }
        if (m === 'POST' && u.endsWith('/api/v1/control/admins')) {
          return {
            ok: true,
            status: 201,
            headers: { get: () => 'application/json' },
            json: async () => ({ id: 'adm_2', email: parsedBody.email, displayName: parsedBody.displayName, disabled: false, created: '', updated: '' }),
          };
        }
        if (m === 'PATCH' && u.endsWith('/api/v1/control/admins/adm_2')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({ id: 'adm_2', email: 'ops@nodestack.io', displayName: parsedBody.displayName ?? 'Ops', disabled: Boolean(parsedBody.disabled), created: '', updated: '' }),
          };
        }
        if (m === 'POST' && u.endsWith('/api/v1/control/admins/adm_2/revoke-sessions')) {
          return { ok: true, status: 204, headers: { get: () => '' }, text: async () => '' };
        }
        if (m === 'DELETE' && u.endsWith('/api/v1/control/admins/adm_2')) {
          return { ok: true, status: 204, headers: { get: () => '' }, text: async () => '' };
        }
        if (m === 'PATCH' && u.endsWith('/api/v1/control/admins/me')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              id: 'adm_1',
              email: 'founder@nodestack.io',
              displayName: parsedBody.displayName,
              token: 'rotated_jwt_token_999',
              created: '',
              updated: '',
            }),
          };
        }
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) };
      });

      const client = new NodeStackClient('http://127.0.0.1:8090', {
        fetch: mockFetch as any,
        logs: { autoFlush: false },
      });
      client.authStore.save('initial_jwt_token', { id: 'adm_1', email: 'founder@nodestack.io', created: '', updated: '' });

      const listed = await client.admins.list();
      expect(listed.totalItems).toBe(1);
      expect(listed.items[0].id).toBe('adm_1');

      const one = await client.admins.getOne('adm_1');
      expect(one.email).toBe('founder@nodestack.io');

      const created = await client.admins.create({
        email: 'ops@nodestack.io',
        password: 'OpsPassword123!',
        displayName: 'Ops',
      });
      expect((created as any).id).toBe('adm_2');

      const updated = await client.admins.update('adm_2', { displayName: 'Senior Ops', disabled: true });
      expect(updated.displayName).toBe('Senior Ops');
      expect(updated.disabled).toBe(true);

      await client.admins.revokeSessions('adm_2');
      await client.admins.delete('adm_2');

      const meRes = await client.admins.updateMe({
        displayName: 'Lead Founder',
        oldPassword: 'OldPassword123!',
        password: 'NewPassword456!',
      });
      expect(meRes.displayName).toBe('Lead Founder');
      expect(meRes.token).toBe('rotated_jwt_token_999');
      expect(client.authStore.token).toBe('rotated_jwt_token_999');
      expect(client.authStore.model?.displayName).toBe('Lead Founder');

      expect(captured.map((c) => `${c.method} ${c.url}`)).toEqual([
        'GET http://127.0.0.1:8090/api/v1/control/admins',
        'GET http://127.0.0.1:8090/api/v1/control/admins/adm_1',
        'POST http://127.0.0.1:8090/api/v1/control/admins',
        'PATCH http://127.0.0.1:8090/api/v1/control/admins/adm_2',
        'POST http://127.0.0.1:8090/api/v1/control/admins/adm_2/revoke-sessions',
        'DELETE http://127.0.0.1:8090/api/v1/control/admins/adm_2',
        'PATCH http://127.0.0.1:8090/api/v1/control/admins/me',
      ]);
    });
  });
});
