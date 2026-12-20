import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { INodeStackPlugin } from '../src/control-plane/plugins/types';
import { NodeSqliteDriver } from '../src/modules/datastore/database/drivers/NodeSqliteDriver';
import { SystemMigrations } from '../src/modules/datastore/database/migrations/SystemMigrations';

describe('Phase 2: Pure Async Persistence & Explicit Lifecycle', () => {
  const tempDirs: string[] = [];
  const instances: NodeStack[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (instances.length > 0) {
      const app = instances.pop()!;
      try {
        await app.close();
      } catch {
        // ignore
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // ignore
      }
    }
  });

  it('keeps new NodeStack() constructor free of DB migration and seeding side effects until init()', async () => {
    const dataDir = makeTempDir('ns-phase2-ctor-');
    const app = new NodeStack({ dataDir });
    instances.push(app);

    // Before init(), neither system.db nor default app data.db should have schema tables created
    const sysTablesBefore = await app.registry
      .getDriver()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all<{ name: string }>();
    expect(sysTablesBefore).toEqual([]);

    const appTablesBefore = await app.db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    expect(appTablesBefore).toEqual([]);

    // Explicit init() populates system registry, control-plane DB config, default app tables, and plugin settings
    await app.init();

    const sysTablesAfter = (
      await app.registry
        .getDriver()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all<{ name: string }>()
    ).map((r) => r.name);
    expect(sysTablesAfter).toEqual(expect.arrayContaining(['_apps', '_admins', '_db_configs']));

    const appTablesAfter = (
      await app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((r) => r.name);
    expect(appTablesAfter).toEqual(
      expect.arrayContaining([
        '_collections',
        '_users',
        '_functions',
        '_flows',
        '_queues',
        '_webhooks',
        '_plugin_settings',
      ])
    );
  });

  it('supports idempotent and concurrent app.init() calls and NodeStack.create()', async () => {
    const dataDir = makeTempDir('ns-phase2-create-');
    const app = new NodeStack({ dataDir });
    instances.push(app);

    // Concurrent and repeated init() calls should coalesce without error
    await Promise.all([app.init(), app.init(), app.init()]);
    await app.init();

    const col = await app.schema.createCollection({
      name: 'widgets',
      type: 'base',
      schema: [{ id: 'f_name', name: 'name', type: 'text', required: true }],
    });
    expect(col.name).toBe('widgets');

    // Static NodeStack.create() factory returns an already-initialized instance
    const dataDir2 = makeTempDir('ns-phase2-factory-');
    const created = await NodeStack.create({ dataDir: dataDir2 });
    instances.push(created);

    const cols = await created.schema.getAllCollections();
    expect(cols.some((c) => c.name === '_users')).toBe(true);
  });

  it('auto-initializes on start() and runs plugin lifecycle sequentially (provision -> register -> init)', async () => {
    const dataDir = makeTempDir('ns-phase2-start-');
    const app = new NodeStack({ dataDir, port: 0 });
    instances.push(app);

    const lifecycleOrder: string[] = [];

    const orderedPlugin: INodeStackPlugin = {
      name: 'ordered-lifecycle-plugin',
      collections: [
        {
          name: '_plugin_ordered_items',
          type: 'base',
          schema: [{ id: 'f_label', name: 'label', type: 'text', required: true }],
        },
      ],
      register(ctx) {
        lifecycleOrder.push('register');
        ctx.router.get('/api/ordered-ping', async () => ({ ok: true }));
      },
      async init(ctx) {
        lifecycleOrder.push('init:start');
        const sysCol = await ctx.schema.getCollection('_plugin_ordered_items');
        expect(sysCol).toBeDefined();
        await ctx.schema.createCollection({
          name: 'plugin_notes',
          type: 'base',
          schema: [{ id: 'f_body', name: 'body', type: 'text', required: true }],
        });
        const note = await ctx.records.create('plugin_notes', { body: 'created-in-init' }, { isAdmin: true });
        expect(note.body).toBe('created-in-init');
        lifecycleOrder.push('init:end');
      },
    };

    app.use(orderedPlugin);
    // Register ran synchronously, while DB provisioning and init() are deferred until start()/init()
    expect(lifecycleOrder).toEqual(['register']);
    await app.start(0, '127.0.0.1');

    expect(lifecycleOrder).toEqual(['register', 'init:start', 'init:end']);
  });

  it('does not expose any legacy *Sync persistence methods on core services or drivers', async () => {
    const dataDir = makeTempDir('ns-phase2-nosync-');
    const app = await NodeStack.create({ dataDir });
    instances.push(app);

    const removedDbMethods = ['initSync', 'execSync', 'prepareSync', 'transactionSync', 'getSync', 'allSync', 'runSync'];
    for (const m of removedDbMethods) {
      expect((app.db as any)[m]).toBeUndefined();
      expect((app.db.getRootDriver() as any)[m]).toBeUndefined();
    }

    expect((app.registry as any).initSync).toBeUndefined();
    expect((app.registry as any).getAllAppsSync).toBeUndefined();
    expect((app.registry as any).getAppSync).toBeUndefined();
    expect((app.authz as any).syncCollectionRlsStateSync).toBeUndefined();
    expect((app.authz as any).deleteResourceAccessSync).toBeUndefined();
    expect((app.authz as any).renameResourceAccessSync).toBeUndefined();
    expect((app.authz as any).getUserPermissionsSync).toBeUndefined();
    expect((app.users as any).getAuthSnapshotSync).toBeUndefined();
    expect((app.apps as any).getAsync).toBeUndefined();
    expect((app.apps as any).hasAsync).toBeUndefined();
  });

  it('serializes concurrent top-level SQLite transactions while supporting nested savepoints with rollback', async () => {
    const dataDir = makeTempDir('ns-phase2-tx-');
    const app = await NodeStack.create({ dataDir });
    instances.push(app);

    await app.db.exec('CREATE TABLE tx_items (id TEXT PRIMARY KEY, val TEXT NOT NULL)');

    // 1. Concurrent top-level transactions must serialize cleanly via acquireTxLock without savepoint collisions
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        app.db.transaction(async (tx) => {
          await new Promise((r) => setTimeout(r, 5));
          await tx.prepare('INSERT INTO tx_items (id, val) VALUES (?, ?)').run(`k_${idx}`, `v_${idx}`);
        })
      )
    );

    const rows = await app.db.all<{ id: string }>('SELECT id FROM tx_items');
    expect(rows).toHaveLength(10);

    // 2. Nested transaction inside an outer transaction uses a savepoint; inner failure rolls back only inner work
    await app.db.transaction(async (outerTx) => {
      await outerTx.prepare('INSERT INTO tx_items (id, val) VALUES (?, ?)').run('outer_ok', 'yes');

      await expect(
        app.db.transaction(async (innerTx) => {
          await innerTx.prepare('INSERT INTO tx_items (id, val) VALUES (?, ?)').run('inner_fail', 'no');
          throw new Error('rollback inner savepoint');
        })
      ).rejects.toThrow('rollback inner savepoint');
    });

    expect(await app.db.get('SELECT id FROM tx_items WHERE id = ?', 'outer_ok')).toBeDefined();
    expect(await app.db.get('SELECT id FROM tx_items WHERE id = ?', 'inner_fail')).toBeUndefined();
  });

  it('re-hydrates persisted _plugin_settings into onConfigUpdate on restart when app.use() precedes init()/start()', async () => {
    const dataDir = makeTempDir('ns-phase2-plugin-restart-');

    const makeConfigurablePlugin = (onUpdateSpy: (cfg: Record<string, any>) => void): INodeStackPlugin => ({
      name: 'persisted-config-plugin',
      configSchema: {
        fields: [
          { name: 'apiKey', label: 'API Key', type: 'password', required: true },
          { name: 'region', label: 'Region', type: 'text', defaultValue: 'us-east-1' },
        ],
      },
      codeOptions: { apiKey: 'default-code-key', region: 'us-east-1' },
      onConfigUpdate(cfg) {
        onUpdateSpy({ ...cfg });
      },
    });

    // Run 1: Persist custom DB settings and shut down
    const run1Updates: Array<Record<string, any>> = [];
    const app1 = await NodeStack.create({ dataDir });
    instances.push(app1);
    app1.use(makeConfigurablePlugin((cfg) => run1Updates.push(cfg)));
    await app1.initPlugins();

    await app1.pluginManager.updatePluginConfig('persisted-config-plugin', {
      apiKey: 'persisted-secret-key-999',
      region: 'eu-central-1',
    });
    await app1.close();
    instances.pop();

    // Run 2: Standard Phase 2 lifecycle -> new NodeStack() -> app.use(plugin) -> await app.init()
    const run2Updates: Array<Record<string, any>> = [];
    const app2 = new NodeStack({ dataDir });
    instances.push(app2);
    app2.use(makeConfigurablePlugin((cfg) => run2Updates.push(cfg)));

    // Before init(), onConfigUpdate must NOT have been prematurely fired with stale defaults
    expect(run2Updates).toEqual([]);

    await app2.init();

    // After init(), onConfigUpdate must have received the persisted DB settings
    expect(run2Updates.length).toBeGreaterThanOrEqual(1);
    const latestCfg = run2Updates[run2Updates.length - 1];
    expect(latestCfg.apiKey).toBe('persisted-secret-key-999');
    expect(latestCfg.region).toBe('eu-central-1');

    const effective = app2.pluginManager.getEffectiveConfig('persisted-config-plugin');
    expect(effective.apiKey).toBe('persisted-secret-key-999');
    expect(effective.region).toBe('eu-central-1');
  });

  it('awaits tenant-scoped plugin provisioning on cold app.apps.get() and queues pre-init non-default scope plugins', async () => {
    const dataDir = makeTempDir('ns-phase2-tenant-provision-');

    // 1. Cold tenant resolution after init(): create a tenant DB offline with resend enabled in _plugin_settings
    const app = await NodeStack.create({ dataDir });
    instances.push(app);

    // Prepare tenant-cold DB on disk with _plugin_settings enabling resend (not enabled in default)
    const tenantDbPath = app.config.getAppDbPath('tenant-cold');
    const tenantDriver = new NodeSqliteDriver(tenantDbPath);
    await SystemMigrations.run(tenantDriver);
    await tenantDriver.exec(
      'CREATE TABLE IF NOT EXISTS _plugin_settings (pluginName VARCHAR(255) PRIMARY KEY, settings TEXT NOT NULL, updatedAt VARCHAR(50) NOT NULL)'
    );
    await tenantDriver
      .prepare('INSERT INTO _plugin_settings (pluginName, settings, updatedAt) VALUES (?, ?, ?)')
      .run(
        'resend',
        JSON.stringify({ _enabled: true, apiKey: 're_tenant_cold_key', from: 'cold@tenant.test' }),
        new Date().toISOString()
      );
    await tenantDriver.close();

    // Register tenant-cold directly in the shared AppRegistry (not cached in AppManager)
    await app.registry.createApp({ name: 'tenant-cold', displayName: 'Tenant Cold' });
    expect(app.apps.getCached('tenant-cold')).toBeUndefined();
    expect(app.pluginManager.hasPlugin('resend', app.db)).toBe(false);

    // Resolving tenant-cold via apps.get() MUST NOT return until resend collections & scoped config are fully provisioned
    const coldScope = await app.apps.get('tenant-cold');
    const emailLogsCol = await coldScope.schema.getCollection('_email_logs');
    expect(emailLogsCol).toBeDefined();
    expect(emailLogsCol?.system).toBe(true);
    expect(app.pluginManager.isPluginEnabledInDb('resend', coldScope.db)).toBe(true);
    const tenantCfg = app.pluginManager.getEffectiveConfig('resend', coldScope.db);
    expect(tenantCfg.apiKey).toBe('re_tenant_cold_key');
    expect(tenantCfg.from).toBe('cold@tenant.test');

    // 2. Pre-init use(plugin, nonDefaultScope) for a hook-only plugin (no init() and no collections)
    const dataDir2 = makeTempDir('ns-phase2-preinit-scoped-');
    const appPre = await NodeStack.create({ dataDir: dataDir2 });
    instances.push(appPre);
    await appPre.apps.create({ name: 'tenant-hook', displayName: 'Tenant Hook' });
    await appPre.close();
    instances.pop();

    const appPre2 = new NodeStack({ dataDir: dataDir2 });
    instances.push(appPre2);
    // Construct a fresh non-default scope in memory before appPre2.init()
    await appPre2.registry.init();
    const tenantModel = await appPre2.registry.getAppOrThrow('tenant-hook');
    const { AppScope } = await import('../src/control-plane/tenants/AppScope');
    const preScope = AppScope.create(tenantModel, appPre2.config, appPre2.registry);

    let scopedRegistered = false;
    let hookFired = false;
    const hookOnlyPlugin: INodeStackPlugin = {
      name: 'hook-only-scoped-plugin',
      register(ctx) {
        if (ctx.db === preScope.db) {
          scopedRegistered = true;
          ctx.eventBus.on('custom:ping', () => {
            hookFired = true;
          });
        }
      },
    };

    appPre2.pluginManager.use(hookOnlyPlugin, preScope);
    await appPre2.init();
    expect(scopedRegistered).toBe(true);
    await preScope.eventBus.emit('custom:ping', {});
    expect(hookFired).toBe(true);
    await preScope.closeAsync();
  });

  it('reloads and seeds _log_policies when switching database drivers via switchAppDriver()', async () => {
    const dataDir = makeTempDir('ns-phase2-log-policy-switch-');
    const app = await NodeStack.create({ dataDir });
    instances.push(app);

    // 1. Customize http policy on DB1 to minLevel='error'
    await app.logs.upsertPolicy({ category: 'http', minLevel: 'error' });
    const retention = app.logs.getRetentionService()!;
    expect(retention.shouldAccept('http', 'info').accepted).toBe(false);
    expect(retention.shouldAccept('http', 'error').accepted).toBe(true);

    // 2. Switch to fresh empty SQLite DB2 via switchAppDriver() -> must seed defaults and clear stale DB1 cache
    const db2Driver = new NodeSqliteDriver(':memory:');
    await app.apps.switchAppDriver('default', db2Driver);

    const db2PolicyRows = await app.db.all<{ category: string; minLevel: string }>('SELECT category, minLevel FROM _log_policies');
    expect(db2PolicyRows.length).toBeGreaterThan(0);
    expect(retention.shouldAccept('http', 'info').accepted).toBe(true);

    // 3. Switch to SQLite DB3 with pre-existing custom http minLevel='warn' policy
    const db3Path = path.join(dataDir, 'apps', 'default', 'switched_db3.db');
    const db3Setup = new NodeSqliteDriver(db3Path, { baseDir: app.config.appsDir });
    await SystemMigrations.run(db3Setup);
    await db3Setup
      .prepare(
        `INSERT INTO _log_policies (category, enabled, minLevel, hotRetentionDays, archiveEnabled, archiveRetentionDays, sampleRate, maxHotRows, maxArchiveRows, coldExportEnabled, updated)
         VALUES ('http', 1, 'warn', 7, 1, 30, 1, 100000, 500000, 0, ?)`
      )
      .run(new Date().toISOString());
    await db3Setup.close();

    const db3Driver = new NodeSqliteDriver(db3Path, { baseDir: app.config.appsDir });
    await app.defaultApp.db.switchDriver(db3Driver);
    await app.defaultApp.init(true);

    expect(retention.shouldAccept('http', 'info').accepted).toBe(false);
    expect(retention.shouldAccept('http', 'warn').accepted).toBe(true);
  });

  it('keeps an official plugin globally loaded when disabling in default if still enabled in an uncached registry tenant', async () => {
    const dataDir = makeTempDir('ns-phase2-registry-scan-');
    const app = await NodeStack.create({ dataDir });
    instances.push(app);

    // Enable resend in default app
    await app.pluginManager.enableOfficialPlugin('resend', app.defaultApp);
    expect(app.pluginManager.getPlugin('resend')).toBeDefined();

    // Prepare an uncached tenant in the shared AppRegistry that also has resend enabled in its DB
    const uncachedDbPath = app.config.getAppDbPath('tenant-uncached');
    const uncachedDriver = new NodeSqliteDriver(uncachedDbPath);
    await SystemMigrations.run(uncachedDriver);
    await uncachedDriver.exec(
      'CREATE TABLE IF NOT EXISTS _plugin_settings (pluginName VARCHAR(255) PRIMARY KEY, settings TEXT NOT NULL, updatedAt VARCHAR(50) NOT NULL)'
    );
    await uncachedDriver
      .prepare('INSERT INTO _plugin_settings (pluginName, settings, updatedAt) VALUES (?, ?, ?)')
      .run('resend', JSON.stringify({ _enabled: true }), new Date().toISOString());
    await uncachedDriver.close();

    await app.registry.createApp({ name: 'tenant-uncached', displayName: 'Tenant Uncached' });
    expect(app.apps.getCached('tenant-uncached')).toBeUndefined();

    // Disabling resend in default MUST detect tenant-uncached via AppRegistry and NOT unload resend globally
    await app.pluginManager.disableOfficialPlugin('resend', app.defaultApp);
    expect(app.pluginManager.isPluginEnabledInDb('resend', app.db)).toBe(false);
    expect(app.pluginManager.getPlugin('resend')).toBeDefined();
  });
});
