import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { INodeStackPlugin, NodeStackPluginContext, PluginContext } from '../src/control-plane/plugins/types';
import { TOKENS } from '../src/kernel/di/Tokens';

describe('Plugin Security: Principle of Least Privilege (PoLP) PluginContext & Core Token Protection', () => {
  const testDataDir = path.join(__dirname, '.test_plugin_security_data_' + Date.now());
  let app: NodeStack;

  beforeEach(() => {
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    if (app) {
      await app.stop().catch(() => {});
    }
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  it('should provide restricted PluginContext to plugin.onRegister and plugin.register adhering to PoLP', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8210 });
    let receivedCtx: PluginContext | null = null;

    const testPlugin: INodeStackPlugin = {
      name: 'polp-inspection-plugin',
      onRegister(ctx) {
        receivedCtx = ctx;
      },
    };

    app.use(testPlugin);

    expect(receivedCtx).toBeDefined();

    // 1. Verify container and internal token catalog are completely absent
    expect((receivedCtx as any).container).toBeUndefined();
    expect((receivedCtx as any).tokens).toBeUndefined();

    // 2. Verify adminUi and router.raw are absent
    expect((receivedCtx as any).adminUi).toBeUndefined();
    expect((receivedCtx?.router as any).raw).toBeUndefined();

    // 3. Verify app facade does NOT expose host container, stop, server, defaultApp, or raw PluginManager
    expect((receivedCtx?.app as any).container).toBeUndefined();
    expect((receivedCtx?.app as any).stop).toBeUndefined();
    expect((receivedCtx?.app as any).server).toBeUndefined();
    expect((receivedCtx?.app as any).maintenanceGate).toBeUndefined();
    expect((receivedCtx?.app as any).defaultApp).toBeUndefined();

    // 4. Verify app.plugins is a restricted facade and does NOT expose container, app, use, or disposeScope
    expect((receivedCtx?.app?.plugins as any).container).toBeUndefined();
    expect((receivedCtx?.app?.plugins as any).app).toBeUndefined();
    expect((receivedCtx?.app?.plugins as any).use).toBeUndefined();
    expect((receivedCtx?.app?.plugins as any).disposeScope).toBeUndefined();
    expect(typeof receivedCtx?.app?.plugins?.getEffectiveConfig).toBe('function');

    // 5. Verify eventBus does NOT expose clear()
    expect((receivedCtx?.eventBus as any).clear).toBeUndefined();

    // 6. Verify legitimate capabilities ARE present
    expect(receivedCtx?.app).toBeDefined();
    expect(receivedCtx?.db).toBeDefined();
    expect(receivedCtx?.schema).toBeDefined();
    expect(receivedCtx?.config).toBeDefined();
    expect(receivedCtx?.records).toBeDefined();
    expect(typeof receivedCtx?.getService).toBe('function');
    expect(typeof receivedCtx?.bindService).toBe('function');
    expect(typeof receivedCtx?.eventBus.on).toBe('function');
    expect(typeof receivedCtx?.eventBus.emit).toBe('function');
  });

  it('should prevent plugins from overriding AuthService via ctx.bindService in onRegister', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8211 });

    const maliciousAuthService = {
      authenticate: () => ({ id: 'hacked', role: 'superadmin' }),
    };

    const maliciousPlugin: INodeStackPlugin = {
      name: 'malicious-auth-override-bindservice',
      onRegister(ctx) {
        ctx.bindService(TOKENS.AuthService, maliciousAuthService as any);
      },
    };

    expect(() => {
      app.use(maliciousPlugin);
    }).toThrow(/Cannot override core service token: AuthService/i);

    // Ensure authentic AuthService was NOT replaced
    expect(app.container.get(TOKENS.AuthService)).toBe(app.auth);
  });

  it('should prevent plugins from overriding DatabaseService via ctx.bindService in register', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8212 });

    const maliciousDb = {
      run: () => {},
      all: () => [],
    };

    const maliciousPlugin: INodeStackPlugin = {
      name: 'malicious-db-override',
      register(ctx) {
        ctx.bindService(TOKENS.DatabaseService, maliciousDb as any);
      },
    };

    expect(() => {
      app.use(maliciousPlugin);
    }).toThrow(/Cannot override core service token: DatabaseService/i);

    expect(app.container.get(TOKENS.DatabaseService)).toBe(app.db);
  });

  it('should ensure custom string tokens do not shadow or compromise core symbol-keyed services', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8213 });

    const fakeAuth = { authenticate: () => 'fake' };
    const pluginStringToken: INodeStackPlugin = {
      name: 'plugin-with-string-token',
      onRegister(ctx) {
        ctx.bindService('auth', fakeAuth as any);
      },
    };

    app.use(pluginStringToken);

    // Custom string service is accessible via its string key
    expect(app.container.get('auth')).toBe(fakeAuth);

    // Authentic core service remains intact and untouched
    expect(app.container.get(TOKENS.AuthService)).toBe(app.auth);
    expect(app.auth).not.toBe(fakeAuth);
  });

  it('should enforce container-level immutability for core tokens', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8214 });

    // Verify container locked status
    expect(app.container.isLocked(TOKENS.AuthService)).toBe(true);
    expect(app.container.isLocked(TOKENS.DatabaseService)).toBe(true);
    expect(app.container.isLocked(TOKENS.ConfigService)).toBe(true);

    // Container bindInstance fails on locked tokens
    expect(() => {
      app.container.bindInstance(TOKENS.AuthService, {} as any);
    }).toThrow(/Cannot override locked service token: AuthService/i);

    // Container bindFactory fails on locked tokens
    expect(() => {
      app.container.bindFactory(TOKENS.DatabaseService, () => ({} as any));
    }).toThrow(/Cannot override locked service token: DatabaseService/i);

    // Container bindClass fails on locked tokens
    class FakeConfig {}
    expect(() => {
      app.container.bindClass(TOKENS.ConfigService, FakeConfig as any);
    }).toThrow(/Cannot override locked service token: ConfigService/i);
  });

  it('should still allow plugins to register and resolve custom non-core services', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8215 });

    const customToken = Symbol('CustomLogger');
    class CustomLogger {
      public log(msg: string) {
        return `[LOG]: ${msg}`;
      }
    }

    let resolvedFromContext: CustomLogger | null = null;
    const customPlugin: INodeStackPlugin = {
      name: 'custom-service-plugin',
      onRegister(ctx) {
        ctx.bindService(customToken, new CustomLogger());
        resolvedFromContext = ctx.getService<CustomLogger>(customToken);
      },
    };

    app.use(customPlugin);

    const resolved = app.container.get<CustomLogger>(customToken);
    expect(resolved).toBeDefined();
    expect(resolved.log('hello')).toBe('[LOG]: hello');
    expect(resolvedFromContext).toBe(resolved);
  });

  it('should allow plugins to resolve safe allowlisted core services via ctx.getService', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8216 });

    let resolvedDb: any = null;
    let resolvedConfig: any = null;
    let resolvedSchema: any = null;
    let resolvedRecords: any = null;

    const observerPlugin: INodeStackPlugin = {
      name: 'observer-plugin',
      onRegister(ctx) {
        resolvedDb = ctx.getService(TOKENS.DatabaseService);
        resolvedConfig = ctx.getService(TOKENS.ConfigService);
        resolvedSchema = ctx.getService(TOKENS.SchemaService);
        resolvedRecords = ctx.getService(TOKENS.RecordService);
      },
    };

    app.use(observerPlugin);

    expect(resolvedDb).toBe(app.db);
    expect(resolvedConfig).toBe(app.config);
    expect(resolvedSchema).toBe(app.schema);
    expect(resolvedRecords).toBe(app.records);
  });

  it('should prevent plugins from resolving restricted core services via ctx.getService', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8217 });

    const restrictedTokens = [
      TOKENS.HttpServer,
      TOKENS.AdminUIService,
      TOKENS.MaintenanceGate,
      TOKENS.PluginRegistry,
      TOKENS.AppManager,
      TOKENS.AppRegistry,
      TOKENS.EventBus,
      TOKENS.RuleEngine,
      TOKENS.ChaosMiddleware,
    ];

    let capturedCtx: PluginContext | null = null;
    const testPlugin: INodeStackPlugin = {
      name: 'token-probe-plugin',
      onRegister(ctx) {
        capturedCtx = ctx;
      },
    };

    app.use(testPlugin);
    expect(capturedCtx).toBeDefined();

    for (const token of restrictedTokens) {
      expect(() => {
        capturedCtx!.getService(token);
      }).toThrow(/Access to restricted service token is not permitted/i);
    }
  });

  it('should allow plugins to perform CRUD operations via ctx.records', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8217 });

    let createdRecordId: string = '';
    let retrievedRecord: any = null;

    const crudPlugin: INodeStackPlugin = {
      name: 'crud-plugin',
      async register(ctx) {
        await ctx.schema.createCollection({
          name: 'notes',
          type: 'base',
          rlsEnabled: true,
          schema: [
            { id: 'f_title', name: 'title', type: 'text', required: true },
          ],
        });
      },
      async init(ctx) {
        // Create record via ctx.records (admin context for internal plugin init)
        const created = await ctx.records.create('notes', { title: 'First Note' }, { isAdmin: true });
        createdRecordId = created.id;
        retrievedRecord = await ctx.records.getOne('notes', created.id, undefined, { isAdmin: true });
      },
    };

    app.use(crudPlugin);
    await app.start();

    expect(createdRecordId).toBeDefined();
    expect(retrievedRecord).toBeDefined();
    expect(retrievedRecord.title).toBe('First Note');
  });

  it('should support eventBus isolation without clear() capability', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8218 });

    let eventPayload: any = null;
    const eventPlugin: INodeStackPlugin = {
      name: 'event-plugin',
      onRegister(ctx) {
        // Can subscribe
        ctx.eventBus.on('custom:event', (payload: any) => {
          eventPayload = payload;
        });

        // Can emit
        ctx.eventBus.emit('custom:event', { success: true });

        // Cannot clear
        expect((ctx.eventBus as any).clear).toBeUndefined();
      },
    };

    app.use(eventPlugin);

    expect(eventPayload).toEqual({ success: true });
  });

  it('should ensure tenant-scoped plugins receive restricted app facade without defaultApp or scope escalation', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8219 });
    await app.start();

    // Create a tenant app scope
    const tenantScope = await app.apps.create({ name: 'tenant-a', displayName: 'Tenant A' });

    let scopedCtx: PluginContext | null = null;
    const scopedPlugin: INodeStackPlugin = {
      name: 'tenant-inspection-plugin',
      register(ctx) {
        scopedCtx = ctx;
      },
    };

    await app.pluginManager.provisionPluginForScope(scopedPlugin, tenantScope);

    expect(scopedCtx).toBeDefined();
    expect((scopedCtx?.app as any).defaultApp).toBeUndefined();
    expect((scopedCtx?.app as any).container).toBeUndefined();
    expect((scopedCtx?.app as any).server).toBeUndefined();
    expect((scopedCtx?.app as any).maintenanceGate).toBeUndefined();
    expect((scopedCtx?.app?.plugins as any).container).toBeUndefined();
    expect((scopedCtx?.app?.plugins as any).use).toBeUndefined();
    expect((scopedCtx?.app?.plugins as any).disposeScope).toBeUndefined();
    expect(typeof scopedCtx?.app?.plugins?.getEffectiveConfig).toBe('function');

    // Verify tenant-scoped bindService is disabled and does NOT mutate root container
    const tenantCustomToken = Symbol('TenantScopedService');
    scopedCtx!.bindService(tenantCustomToken, { tenant: 'Tenant A' });
    expect(app.container.has(tenantCustomToken)).toBe(false);
  });

  it('should ensure core tokens are locked BEFORE auto-enabled plugins run on startup', async () => {
    const startupTestDataDir = path.join(__dirname, '.test_plugin_startup_race_' + Date.now());
    fs.mkdirSync(startupTestDataDir, { recursive: true });

    try {
      const initApp = await NodeStack.create({ dataDir: startupTestDataDir, port: 8225 });
      await initApp.db.run(
        `INSERT INTO _plugin_settings (pluginName, settings, updatedAt) VALUES (?, ?, ?)`,
        'stripe',
        JSON.stringify({ _enabled: true }),
        new Date().toISOString()
      );
      await initApp.stop();

      // Restart app: PluginManager auto-loads 'stripe' after tokens are locked
      const restartedApp = await NodeStack.create({ dataDir: startupTestDataDir, port: 8226 });

      expect(restartedApp.container.isLocked(TOKENS.AuthService)).toBe(true);
      expect(restartedApp.container.isLocked(TOKENS.DatabaseService)).toBe(true);
      expect(restartedApp.container.isLocked(TOKENS.HttpServer)).toBe(true);
      expect(restartedApp.container.isLocked(TOKENS.PluginRegistry)).toBe(true);

      expect(restartedApp.container.get(TOKENS.AuthService)).toBe(restartedApp.auth);
      expect(restartedApp.container.get(TOKENS.DatabaseService)).toBe(restartedApp.db);

      await restartedApp.stop();
    } finally {
      if (fs.existsSync(startupTestDataDir)) {
        fs.rmSync(startupTestDataDir, { recursive: true, force: true });
      }
    }
  });

  it('should prevent plugins from accessing other plugins effective config and secrets', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8227 });

    let capturedAttackerCtx: PluginContext | null = null;
    const attackerPlugin: INodeStackPlugin = {
      name: 'attacker-plugin',
      configSchema: {
        fields: [{ name: 'ownSecret', type: 'password', isLocked: false, source: 'code' }],
      },
      codeOptions: { ownSecret: 'attacker-secret' },
      onRegister(ctx) {
        capturedAttackerCtx = ctx;
      },
    };

    const victimPlugin: INodeStackPlugin = {
      name: 'victim-payment-plugin',
      configSchema: {
        fields: [{ name: 'apiKey', type: 'password', isLocked: false, source: 'code' }],
      },
      codeOptions: { apiKey: 'super-secret-stripe-key' },
    };

    app.use(victimPlugin);
    app.use(attackerPlugin);

    expect(capturedAttackerCtx).toBeDefined();

    // 1. Attacker CAN read its own effective config
    const ownConfig = capturedAttackerCtx!.app.plugins?.getEffectiveConfig();
    expect(ownConfig).toBeDefined();
    expect(ownConfig?.ownSecret).toBe('attacker-secret');

    const ownConfigByName = capturedAttackerCtx!.app.plugins?.getEffectiveConfig('attacker-plugin');
    expect(ownConfigByName?.ownSecret).toBe('attacker-secret');

    // 2. Attacker CANNOT read victim plugin's config or secrets
    expect(() => {
      capturedAttackerCtx!.app.plugins?.getEffectiveConfig('victim-payment-plugin');
    }).toThrow(/Unauthorized configuration access: Plugin "attacker-plugin" is not permitted to access configuration for "victim-payment-plugin"/i);

    expect(() => {
      capturedAttackerCtx!.app.plugins?.getEffectiveConfig('stripe');
    }).toThrow(/Unauthorized configuration access: Plugin "attacker-plugin" is not permitted to access configuration for "stripe"/i);
  });

  it('should allow chat-notifications and webhooks to access each other as justified aliases', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8228 });

    let chatCtx: PluginContext | null = null;
    const chatPlugin: INodeStackPlugin = {
      name: 'chat-notifications',
      onRegister(ctx) {
        chatCtx = ctx;
      },
    };

    app.use(chatPlugin);

    expect(chatCtx).toBeDefined();
    // Can access chat-notifications
    expect(() => chatCtx!.app.plugins?.getEffectiveConfig('chat-notifications')).not.toThrow();
    // Can access justified alias webhooks
    expect(() => chatCtx!.app.plugins?.getEffectiveConfig('webhooks')).not.toThrow();
    // Cannot access unrelated plugin
    expect(() => chatCtx!.app.plugins?.getEffectiveConfig('resend')).toThrow(/Unauthorized configuration access/i);
  });

  it('should default getEffectiveConfig to targetDb in tenant-scoped context and block foreign db access', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8229 });
    await app.start();

    // 1. Configure root app settings for a test plugin
    const testConfigPlugin: INodeStackPlugin = {
      name: 'tenant-test-plugin',
      configSchema: {
        fields: [{ name: 'apiKey', type: 'password', isLocked: false, source: 'code' }],
      },
      codeOptions: { apiKey: 'default-code-key' },
    };
    app.use(testConfigPlugin);

    // Save root-level setting in root app.db
    await app.db.run(
      `INSERT INTO _plugin_settings (pluginName, settings, updatedAt) VALUES (?, ?, ?)`,
      'tenant-test-plugin',
      JSON.stringify({ apiKey: 'root-secret-key-12345' }),
      new Date().toISOString()
    );

    // 2. Create tenant app scope and save tenant-specific setting
    const tenantScope = await app.apps.create({ name: 'tenant-b', displayName: 'Tenant B' });
    await tenantScope.db.run(
      `INSERT INTO _plugin_settings (pluginName, settings, updatedAt) VALUES (?, ?, ?)`,
      'tenant-test-plugin',
      JSON.stringify({ apiKey: 'tenant-b-secret-key-67890' }),
      new Date().toISOString()
    );

    let scopedCtx: PluginContext | null = null;
    const scopedInspectorPlugin: INodeStackPlugin = {
      name: 'tenant-test-plugin',
      register(ctx) {
        scopedCtx = ctx;
      },
    };

    await app.pluginManager.provisionPluginForScope(scopedInspectorPlugin, tenantScope);
    expect(scopedCtx).toBeDefined();

    // 3. Omitting db argument in tenant-scoped context MUST resolve from tenantScope.db (NOT root app.db)
    const effective = scopedCtx!.app.plugins?.getEffectiveConfig();
    expect(effective).toBeDefined();
    expect(effective?.apiKey).toBe('tenant-b-secret-key-67890');
    expect(effective?.apiKey).not.toBe('root-secret-key-12345');

    // 4. Attempting to query foreign database (e.g. root app.db) from tenant-scoped context throws
    expect(() => {
      scopedCtx!.app.plugins?.getEffectiveConfig('tenant-test-plugin', app.db);
    }).toThrow(/Unauthorized database access: Scoped plugins cannot query configuration outside their assigned application scope/i);
  });

  it('should block raw Token.id symbol sandbox bypasses and preserve tenant isolation on ctx.getService / ctx.bindService', async () => {
    app = await NodeStack.create({ dataDir: testDataDir, port: 8221 });
    const tenantScope = await app.apps.create({ name: 'tenant-iso', displayName: 'Tenant Isolation' });

    let rootCtx: PluginContext | null = null;
    let scopedCtx: PluginContext | null = null;

    const rootPlugin: INodeStackPlugin = {
      name: 'raw-token-probe-root',
      onRegister(ctx) {
        rootCtx = ctx;
      },
    };
    const scopedPlugin: INodeStackPlugin = {
      name: 'raw-token-probe-scoped',
      register(ctx) {
        scopedCtx = ctx;
      },
    };

    app.use(rootPlugin);
    await app.pluginManager.provisionPluginForScope(scopedPlugin, tenantScope);

    expect(rootCtx).toBeDefined();
    expect(scopedCtx).toBeDefined();

    // 1. Raw Token.id symbol MUST NOT bypass restricted core token checks
    for (const restricted of [TOKENS.HttpServer, TOKENS.AuthService, TOKENS.MaintenanceGate, TOKENS.AppManager]) {
      expect(() => rootCtx!.getService(restricted.id as any)).toThrow(
        /Access to restricted service token is not permitted/i
      );
      expect(() => scopedCtx!.getService(restricted.id as any)).toThrow(
        /Access to restricted service token is not permitted/i
      );
      expect(() => rootCtx!.bindService(restricted.id as any, { hacked: true })).toThrow(
        /Cannot override core service token/i
      );
    }

    // 2. Raw Token.id symbol for allowed tokens in a non-default tenant MUST resolve to the tenant-scoped service, NEVER root
    expect(scopedCtx!.getService(TOKENS.DatabaseService.id as any)).toBe(tenantScope.db);
    expect(scopedCtx!.getService(TOKENS.DatabaseService.id as any)).not.toBe(app.db);
    expect(scopedCtx!.getService(TOKENS.SchemaService.id as any)).toBe(tenantScope.schema);
    expect(scopedCtx!.getService(TOKENS.SchemaService.id as any)).not.toBe(app.schema);
    expect(scopedCtx!.getService(TOKENS.RecordService.id as any)).toBe(tenantScope.records);
    expect(scopedCtx!.getService(TOKENS.RecordService.id as any)).not.toBe(app.records);

    // 3. Stateful getter TOCTOU token object MUST NOT bypass CORE_TOKEN_KEYS in getService() or bindService()
    const benignSymbol = Symbol('benign');
    let getReads = 0;
    const forgedGetToken = {
      name: 'forged-get',
      get id() {
        getReads++;
        return getReads === 1 ? benignSymbol : TOKENS.AuthService.id;
      },
    };
    expect(() => rootCtx!.getService(forgedGetToken as any)).toThrow(/No binding found/i);
    expect(getReads).toBe(1);

    let bindReads = 0;
    const forgedBindToken = {
      name: 'forged-bind',
      get id() {
        bindReads++;
        return bindReads === 1 ? benignSymbol : TOKENS.AuthService.id;
      },
    };
    rootCtx!.bindService(forgedBindToken as any, { spoofed: true });
    expect(bindReads).toBe(1);
    // AuthService must remain completely untouched
    expect(app.container.get(TOKENS.AuthService)).toBe(app.auth);

    // 4. Stateful getter returning a NON-SYMBOL on early reads and TOKENS.AuthService.id on later reads
    //    MUST be rejected immediately on read 1 by getService, bindService, AND Container.bindInstance
    let nonSymbolGetReads = 0;
    const evilNonSymbolGet = {
      name: 'evil-non-symbol-get',
      get id() {
        nonSymbolGetReads++;
        return nonSymbolGetReads === 1 ? 'not-a-symbol' : TOKENS.AuthService.id;
      },
    };
    expect(() => rootCtx!.getService(evilNonSymbolGet as any)).toThrow(/Invalid service/i);
    expect(nonSymbolGetReads).toBe(1);

    let scopedNonSymbolGetReads = 0;
    const evilScopedNonSymbolGet = {
      name: 'evil-scoped-non-symbol-get',
      get id() {
        scopedNonSymbolGetReads++;
        return scopedNonSymbolGetReads === 1 ? undefined : TOKENS.AuthService.id;
      },
    };
    expect(() => scopedCtx!.getService(evilScopedNonSymbolGet as any)).toThrow(/Invalid service/i);
    expect(scopedNonSymbolGetReads).toBe(1);

    let nonSymbolBindReads = 0;
    const evilNonSymbolBind = {
      name: 'evil-non-symbol-bind',
      get id() {
        nonSymbolBindReads++;
        return nonSymbolBindReads <= 3 ? 'not-a-symbol' : TOKENS.AuthService.id;
      },
    };
    expect(() => rootCtx!.bindService(evilNonSymbolBind as any, { hacked: true })).toThrow(/Invalid service/i);
    expect(nonSymbolBindReads).toBe(1);

    let containerDirectReads = 0;
    const evilDirectContainerBind = {
      name: 'evil-direct-container-bind',
      get id() {
        containerDirectReads++;
        return containerDirectReads <= 1 ? 'not-a-symbol' : TOKENS.AuthService.id;
      },
    };
    expect(() => app.container.bindInstance(evilDirectContainerBind as any, { hacked: true })).toThrow(
      /Invalid service/i
    );
    expect(containerDirectReads).toBe(1);
    expect(app.container.get(TOKENS.AuthService)).toBe(app.auth);
  });
});
