import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Container } from '../container/Container';
import { AppError, NotFoundError } from '../errors/AppError';
import type {
  AdminNavItem,
  INodeStackPlugin,
  NodeStackPlugin,
  NodeStackPluginContext,
  PluginConfigResult,
  PluginMetadata,
  PluginRouteOptions,
} from './types';
import type { IPluginHost } from '../../contracts/plugins';
import type { DatabaseService } from '../../database/DatabaseService';
import type { AppScope } from '../../apps/AppScope';
import { DynamicRouteTable } from '../../control-plane/plugins/DynamicRouteTable';
import {
  OFFICIAL_PLUGINS,
  OfficialPluginDef,
  OfficialPluginMetadata,
  PluginRegistry,
  getPluginAlias,
} from '../../control-plane/plugins/PluginRegistry';
import { PluginSettingsRepository } from '../../control-plane/plugins/PluginSettingsRepository';
import {
  ALLOWED_CORE_SERVICE_TOKENS,
  PluginContextFactory,
} from '../../control-plane/plugins/PluginContextFactory';
import { PluginConfigRouteRegistrar } from '../../control-plane/plugins/PluginConfigRouteRegistrar';

export { OFFICIAL_PLUGINS, ALLOWED_CORE_SERVICE_TOKENS };
export type { OfficialPluginDef, OfficialPluginMetadata };

export class PluginManager {
  private readonly registry = new PluginRegistry();
  private readonly settingsRepo: PluginSettingsRepository;
  private readonly routeTable: DynamicRouteTable;
  private readonly contextFactory: PluginContextFactory;
  private pendingInits: Promise<void>[] = [];
  private deferredInitTasks: Array<() => Promise<void>> = [];
  private readonly pluginHookUnsubscribers = new Map<string, Array<() => void>>();
  private readonly scopedHookUnsubscribers = new Map<string, Array<() => void>>();
  private readonly scopedPlugins = new Map<string, { plugin: INodeStackPlugin; context: NodeStackPluginContext }>();
  private readonly provisionedScopes = new Map<string, Promise<void>>();
  private readonly scopeProvisionPromises = new WeakMap<AppScope, Promise<void>>();
  private initialized = false;

  constructor(
    private readonly app: IPluginHost,
    private readonly container: Container
  ) {
    this.settingsRepo = new PluginSettingsRepository(() => this.app.db);
    this.routeTable = new DynamicRouteTable(this.app);
    this.contextFactory = new PluginContextFactory(this.app, this.container, this.routeTable, {
      getEffectiveConfig: (name, db) => this.getEffectiveConfig(name, db),
      isPluginRegistered: (pluginName) => this.registry.has(pluginName),
      isPluginEnabledInDb: (pluginName, db) => this.isPluginEnabledInDb(pluginName, db),
      trackPendingInit: (promise) => this.pendingInits.push(promise),
      addPluginHookUnsubscriber: (pluginName, unsub) => this.addPluginHookUnsubscriber(pluginName, unsub),
      addScopedHookUnsubscriber: (appSlug, pluginName, unsub) => this.addScopedHookUnsubscriber(appSlug, pluginName, unsub),
    });

    new PluginConfigRouteRegistrar(this.app, {
      ensureSettingsLoaded: (db) => this.ensureSettingsLoaded(db),
      getOfficialCatalog: (db) => this.getOfficialCatalog(db),
      enableOfficialPlugin: (id, scopeOrDb) => this.enableOfficialPlugin(id, scopeOrDb),
      disableOfficialPlugin: (id, scopeOrDb) => this.disableOfficialPlugin(id, scopeOrDb),
      getPluginConfig: (name, db) => this.getPluginConfig(name, db),
      updatePluginConfig: (name, updates, db) => this.updatePluginConfig(name, updates, db),
    }).register();

    this.wireHostIntegrations();
  }

  private wireHostIntegrations(): void {
    const adminUi = this.app.adminUi as any;
    if (adminUi && typeof adminUi.setCatalogGetter === 'function') {
      adminUi.setCatalogGetter((db?: DatabaseService) => this.getOfficialCatalog(db));
    }
    if (adminUi && typeof adminUi.setNavItemsGetter === 'function') {
      adminUi.setNavItemsGetter((db?: DatabaseService) => this.getScopedNavItems(db));
    }

    const server = this.app.server as any;
    if (server && typeof server.setDynamicRouteHandler === 'function') {
      server.setDynamicRouteHandler((req: FastifyRequest, reply: FastifyReply) =>
        this.handleDynamicRoute(req, reply)
      );
    }
    if (server && typeof server.setDynamicRouteMatcher === 'function') {
      server.setDynamicRouteMatcher((method: string, path: string) => this.findDynamicRoute(method, path));
    }

    const apps = this.app.apps as any;
    if (apps && typeof apps.onScopeInit === 'function') {
      apps.onScopeInit(async (scope: AppScope) => {
        await this.provisionScope(scope);
        if (typeof (scope as any).onClose === 'function') {
          (scope as any).onClose(() => {
            this.scopeProvisionPromises.delete(scope);
            this.disposeScope(scope.app.name);
          });
        }
      });
    }
  }

  public async init(): Promise<void> {
    if (this.initialized) {
      await this.ensureInitialized();
      return;
    }
    this.initialized = true;
    await this.loadAutoEnabledPlugins();
    await this.ensureInitialized();
  }

  public createPluginContext(pluginName: string, targetScope?: AppScope): NodeStackPluginContext {
    return this.contextFactory.createPluginContext(pluginName, targetScope);
  }

  public use(pluginOrFn: NodeStackPlugin, targetScope?: AppScope): this {
    const plugin = this.registry.normalizeAndValidate(pluginOrFn);
    const context = this.createPluginContext(plugin.name);

    const scopeToProvision = targetScope || this.app.defaultApp;
    const isNonDefaultTargetScope = this.isNonDefaultScope(scopeToProvision);
    const hasConfigHydration = Boolean(
      plugin.configSchema?.fields &&
        plugin.configSchema.fields.length > 0 &&
        typeof plugin.onConfigUpdate === 'function'
    );

    const runProvision = async () => {
      if (scopeToProvision) {
        await this.provisionPluginForScope(plugin, scopeToProvision);
      }
    };

    let provisionPromise: Promise<void> | undefined;
    if (this.initialized && scopeToProvision) {
      provisionPromise = runProvision();
      provisionPromise.catch(() => {});
      this.pendingInits.push(provisionPromise);
    }

    this.registerDeclarativeResources(plugin, context);

    const onRegisterPromise = this.invokeRegistrationHook(plugin.name, 'onRegister', (plugin as any).onRegister, context);
    const registerFn = plugin.register !== (plugin as any).onRegister ? plugin.register : undefined;
    const registerPromise = this.invokeRegistrationHook(plugin.name, 'register', registerFn, context);

    const runInit = this.buildInitRunner({
      plugin,
      context,
      scopeToProvision,
      isNonDefaultTargetScope,
      hasConfigHydration,
      provisionPromise,
      runProvision,
      onRegisterPromise,
      registerPromise,
    });

    this.registry.set(plugin.name, {
      name: plugin.name,
      plugin,
      context,
      status: 'registered',
    });

    this.scheduleInitialization(plugin, scopeToProvision, isNonDefaultTargetScope, hasConfigHydration, runInit);
    this.registerServeHooks(plugin);

    this.app.adminUi.registerPluginMeta({
      name: plugin.name,
      version: plugin.version,
      description: plugin.description,
      hasConfig: Boolean(plugin.configSchema?.fields && plugin.configSchema.fields.length > 0),
    });

    if (this.initialized && hasConfigHydration && !isNonDefaultTargetScope) {
      this.hydrateImmediateConfig(plugin);
    }

    return this;
  }

  public async ensureInitialized(): Promise<void> {
    if (this.deferredInitTasks.length > 0) {
      const deferred = [...this.deferredInitTasks];
      this.deferredInitTasks = [];
      for (const task of deferred) {
        this.pendingInits.push(task());
      }
    }
    while (this.pendingInits.length > 0) {
      const inits = [...this.pendingInits];
      this.pendingInits = [];
      await Promise.all(inits);
    }
  }

  public hasPlugin(name: string, db?: DatabaseService): boolean {
    if (!db || db === this.app.db) {
      return this.registry.hasPluginByAlias(name);
    }
    if (this.isPluginEnabledInDb(name, db)) return true;
    const alias = getPluginAlias(name);
    return alias ? this.isPluginEnabledInDb(alias, db) : false;
  }

  public getPlugin<T extends INodeStackPlugin = INodeStackPlugin>(name: string): T | undefined {
    return this.registry.getPlugin<T>(name);
  }

  public getAllPlugins(): INodeStackPlugin[] {
    return this.registry.getAllPlugins();
  }

  public getPluginsMetadata(): PluginMetadata[] {
    return this.registry.getPluginsMetadata();
  }

  public findDynamicRoute(method: string, path: string): any {
    return this.routeTable.findDynamicRoute(method, path);
  }

  public async handleDynamicRoute(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    return this.routeTable.handleDynamicRoute(req, reply);
  }

  public getScopedNavItems(db?: DatabaseService): AdminNavItem[] {
    const targetDb = db || this.app.db;
    return this.registry.getScopedNavItems(
      targetDb,
      this.app.db,
      (d, name) => this.settingsRepo.getCachedEnabled(d, name),
      (name, d) => this.getEffectiveConfig(name, d)
    );
  }

  public getOfficialCatalog(db?: DatabaseService): OfficialPluginMetadata[] {
    return this.registry.getOfficialCatalog(db || this.app.db, this.app.db, (d, name) =>
      this.settingsRepo.getCachedEnabled(d, name)
    );
  }

  public async enableOfficialPlugin(
    id: string,
    scopeOrDb?: AppScope | DatabaseService
  ): Promise<PluginConfigResult | null> {
    const { targetScope, targetDb } = this.resolveTargetScopeAndDb(scopeOrDb);
    const def = this.registry.findOfficialDefinition(id);
    if (!def) {
      throw new NotFoundError(`Official plugin "${id}" not found in catalog`);
    }

    if (!this.registry.has(def.name)) {
      this.registry.markRuntimeOfficial(def.name);
      const plugin = def.factory();
      this.use(plugin, targetScope || this.app.defaultApp);
      await this.ensureInitialized();
    } else if (targetScope) {
      await this.provisionPluginForScope(this.registry.get(def.name)!.plugin, targetScope);
    }

    await this.ensureSettingsLoaded(targetDb);
    const dbSettings = await this.settingsRepo.readRawDbSettings(targetDb, def.name, false);
    dbSettings._enabled = true;
    await this.settingsRepo.savePluginSettings(targetDb, def.name, dbSettings);

    return this.getPluginConfig(def.name, targetDb);
  }

  public async disableOfficialPlugin(id: string, scopeOrDb?: AppScope | DatabaseService): Promise<void> {
    const { targetScope, targetDb } = this.resolveTargetScopeAndDb(scopeOrDb);
    const def = this.registry.findOfficialDefinition(id);
    const name = def ? def.name : id === 'webhooks' ? 'chat-notifications' : id;

    await this.ensureSettingsLoaded(targetDb);
    const dbSettings = await this.settingsRepo.readRawDbSettings(targetDb, name, true);
    dbSettings._enabled = false;
    await this.settingsRepo.savePluginSettings(targetDb, name, dbSettings);

    if (targetScope) {
      this.removeScopedHooks(targetScope.app.name, name);
      this.provisionedScopes.delete(`${targetScope.app.name}:${name}`);
    }

    if (!(await this.isPluginEnabledInAnyApp(name, targetDb))) {
      await this.unloadPluginGlobally(name);
    }
  }

  public findScopeForDb(db?: DatabaseService): AppScope | undefined {
    if (!db || db === this.app.db) return this.app.defaultApp;
    if (this.app.apps && typeof (this.app.apps as any).findScopeByDb === 'function') {
      return (this.app.apps as any).findScopeByDb(db);
    }
    return undefined;
  }

  public isPluginEnabledInDb(pluginName: string, db?: DatabaseService): boolean {
    return this.settingsRepo.isPluginEnabledInDb(
      pluginName,
      db,
      (name) => this.registry.has(name) && !this.registry.isRuntimeOfficial(name)
    );
  }

  public disposeScope(appSlug: string): void {
    const prefix = `${appSlug}:`;
    for (const [key, entry] of this.scopedPlugins.entries()) {
      if (key.startsWith(prefix)) {
        if (typeof entry.plugin.onDestroy === 'function') {
          try {
            entry.plugin.onDestroy(entry.context);
          } catch {}
        }
        this.scopedPlugins.delete(key);
      }
    }
    for (const [key, unsubs] of this.scopedHookUnsubscribers.entries()) {
      if (key.startsWith(prefix)) {
        for (const unsub of unsubs) {
          try {
            unsub();
          } catch {}
        }
        this.scopedHookUnsubscribers.delete(key);
      }
    }
    for (const prov of Array.from(this.provisionedScopes.keys())) {
      if (prov.startsWith(prefix)) {
        this.provisionedScopes.delete(prov);
      }
    }
  }

  public async provisionPluginForScope(plugin: INodeStackPlugin, scope: AppScope): Promise<void> {
    if (!plugin || !scope) return;
    const key = `${scope.app.name}:${plugin.name}`;
    const existing = this.provisionedScopes.get(key);
    if (existing) return existing;

    const task = (async () => {
      if (plugin.collections && Array.isArray(plugin.collections) && plugin.collections.length > 0) {
        await scope.ensureInitialized();
        for (const colDto of plugin.collections) {
          await scope.schema.registerSystemCollection(colDto);
        }
      }

      if (this.isNonDefaultScope(scope)) {
        await this.ensureSettingsLoaded(scope.db, true);
        await this.wireScopedPluginLifecycle(plugin, scope);
      }
    })().catch((err) => {
      if (this.provisionedScopes.get(key) === task) {
        this.provisionedScopes.delete(key);
      }
      throw err;
    });

    this.provisionedScopes.set(key, task);
    return task;
  }

  public async ensureSettingsLoaded(db?: DatabaseService, force = false): Promise<void> {
    await this.settingsRepo.ensureSettingsLoaded(db, force);
  }

  public async provisionScope(scope: AppScope, force = false): Promise<void> {
    if (!scope || !scope.db) return;
    if (!force) {
      const existing = this.scopeProvisionPromises.get(scope);
      if (existing) return existing;
    }

    const task = this.doProvisionScope(scope).catch((err) => {
      if (this.scopeProvisionPromises.get(scope) === task) {
        this.scopeProvisionPromises.delete(scope);
      }
      throw err;
    });
    this.scopeProvisionPromises.set(scope, task);
    return task;
  }

  public getEffectiveConfig(name: string, db?: DatabaseService): Record<string, any> {
    const resolved = this.registry.resolvePluginRecord(name);
    return this.settingsRepo.resolveEffectiveConfig(resolved.record.plugin, resolved.name, db);
  }

  public getPluginConfig(name: string, db?: DatabaseService): PluginConfigResult {
    const resolved = this.registry.resolvePluginRecord(name);
    return this.settingsRepo.resolvePluginConfig(resolved.record.plugin, resolved.name, db);
  }

  public async updatePluginConfig(
    name: string,
    updates: Record<string, any>,
    db?: DatabaseService
  ): Promise<PluginConfigResult> {
    const targetDb = db || this.app.db;
    const resolved = this.registry.resolvePluginRecord(name);
    const resolvedName = resolved.name;
    const record = resolved.record;

    await this.ensureSettingsLoaded(targetDb);
    const currentConfig = this.getPluginConfig(resolvedName, targetDb);
    if (!currentConfig.hasConfig) {
      throw new AppError(`Plugin "${resolvedName}" does not define a configuration schema`, 400);
    }

    await this.settingsRepo.mergeAndPersistConfigUpdates(resolvedName, currentConfig, updates, targetDb);
    await this.notifyPluginConfigUpdated(resolvedName, record.plugin, db, targetDb);

    return this.getPluginConfig(resolvedName, targetDb);
  }

  public async dispose(): Promise<void> {
    for (const scopedEntry of this.scopedPlugins.values()) {
      if (typeof scopedEntry.plugin.onDestroy === 'function') {
        try {
          await scopedEntry.plugin.onDestroy(scopedEntry.context);
        } catch {}
      }
    }
    this.scopedPlugins.clear();

    for (const record of this.registry.values()) {
      if (typeof record.plugin.onDestroy === 'function') {
        try {
          await record.plugin.onDestroy(record.context);
        } catch (e) {
          console.error(`[PluginManager] Error disposing plugin "${record.name}":`, e);
        }
      }
    }
    this.registry.clear();
    this.pendingInits = [];
    this.deferredInitTasks = [];
  }

  // ── Private Helpers ────────────────────────────────────────────────────────

  private isNonDefaultScope(scope?: AppScope): boolean {
    return Boolean(
      scope && scope !== this.app.defaultApp && scope.app.name !== 'default' && scope.db !== this.app.db
    );
  }

  private resolveTargetScopeAndDb(scopeOrDb?: AppScope | DatabaseService): {
    targetScope?: AppScope;
    targetDb: DatabaseService;
  } {
    if (scopeOrDb && 'schema' in scopeOrDb && 'db' in scopeOrDb && 'app' in scopeOrDb) {
      const targetScope = scopeOrDb as AppScope;
      return { targetScope, targetDb: targetScope.db };
    }
    if (scopeOrDb && 'get' in scopeOrDb && 'run' in scopeOrDb) {
      const targetDb = scopeOrDb as DatabaseService;
      return { targetScope: this.findScopeForDb(targetDb), targetDb };
    }
    return { targetScope: this.app.defaultApp, targetDb: this.app.db };
  }

  private registerDeclarativeResources(plugin: INodeStackPlugin, context: NodeStackPluginContext): void {
    if (plugin.routes && Array.isArray(plugin.routes)) {
      for (const route of plugin.routes) {
        const routeOpts: PluginRouteOptions = { ...(route.options || {}) };
        if (route.auth && !routeOpts.auth) routeOpts.auth = route.auth;
        context.registerRoute(route.method, route.path, route.handler, routeOpts);
      }
    }
    if (plugin.adminNavItems && Array.isArray(plugin.adminNavItems)) {
      for (const navItem of plugin.adminNavItems) {
        context.registerAdminNav(navItem);
      }
    }
  }

  private invokeRegistrationHook(
    pluginName: string,
    hookName: string,
    hookFn: ((ctx: NodeStackPluginContext) => Promise<void> | void) | undefined,
    context: NodeStackPluginContext
  ): Promise<void> | undefined {
    if (typeof hookFn !== 'function') return undefined;
    const res = hookFn(context);
    if (!(res instanceof Promise)) return undefined;
    const tracked = res.catch((err: any) => {
      const record = this.registry.get(pluginName);
      if (record) {
        record.status = 'error';
        record.error = err;
      }
      console.error(`[PluginManager] Error in ${hookName} hook for "${pluginName}":`, err);
    });
    this.pendingInits.push(tracked);
    return tracked;
  }

  private buildInitRunner(params: {
    plugin: INodeStackPlugin;
    context: NodeStackPluginContext;
    scopeToProvision?: AppScope;
    isNonDefaultTargetScope: boolean;
    hasConfigHydration: boolean;
    provisionPromise?: Promise<void>;
    runProvision: () => Promise<void>;
    onRegisterPromise?: Promise<void>;
    registerPromise?: Promise<void>;
  }): (shouldHydrateConfig: boolean) => Promise<void> {
    const {
      plugin,
      context,
      scopeToProvision,
      isNonDefaultTargetScope,
      hasConfigHydration,
      provisionPromise,
      runProvision,
      onRegisterPromise,
      registerPromise,
    } = params;

    return async (shouldHydrateConfig: boolean) => {
      if (provisionPromise) {
        await provisionPromise;
      } else if (scopeToProvision) {
        await runProvision();
      }
      if (onRegisterPromise) await onRegisterPromise;
      if (registerPromise) await registerPromise;

      if (shouldHydrateConfig && hasConfigHydration && !isNonDefaultTargetScope) {
        try {
          await this.ensureSettingsLoaded(this.app.db);
          await plugin.onConfigUpdate!(this.getEffectiveConfig(plugin.name, this.app.db));
        } catch {}
      }

      if (typeof plugin.init === 'function') {
        try {
          if (this.app.defaultApp) await this.app.defaultApp.ensureInitialized();
          await plugin.init(context);
          const record = this.registry.get(plugin.name);
          if (record && record.status !== 'error') record.status = 'initialized';
        } catch (err: any) {
          const record = this.registry.get(plugin.name);
          if (record) {
            record.status = 'error';
            record.error = err instanceof Error ? err : new Error(String(err));
          }
          console.error(`[PluginManager] Error initializing plugin "${plugin.name}":`, err);
        }
      } else {
        const record = this.registry.get(plugin.name);
        if (record && record.status !== 'error') record.status = 'initialized';
      }
    };
  }

  private scheduleInitialization(
    plugin: INodeStackPlugin,
    scopeToProvision: AppScope | undefined,
    isNonDefaultTargetScope: boolean,
    hasConfigHydration: boolean,
    runInit: (shouldHydrateConfig: boolean) => Promise<void>
  ): void {
    if (this.initialized) {
      if (typeof plugin.init === 'function') {
        this.pendingInits.push(runInit(false));
      } else {
        const record = this.registry.get(plugin.name);
        if (record) record.status = 'initialized';
      }
      return;
    }

    const needsDeferredInit =
      typeof plugin.init === 'function' ||
      Boolean(scopeToProvision && plugin.collections && plugin.collections.length > 0) ||
      isNonDefaultTargetScope ||
      hasConfigHydration;

    if (needsDeferredInit) {
      this.deferredInitTasks.push(() => runInit(true));
    }
  }

  private registerServeHooks(plugin: INodeStackPlugin): void {
    if (typeof plugin.onBeforeServe === 'function') {
      const unsub = this.app.eventBus.onBeforeServe(async (ctx) => {
        if (!this.registry.has(plugin.name)) return;
        return plugin.onBeforeServe!(ctx);
      });
      this.addPluginHookUnsubscriber(plugin.name, unsub);
    }
    if (typeof plugin.onAfterServe === 'function') {
      const unsub = this.app.eventBus.onAfterServe(async (ctx) => {
        if (!this.registry.has(plugin.name)) return;
        return plugin.onAfterServe!(ctx);
      });
      this.addPluginHookUnsubscriber(plugin.name, unsub);
    }
  }

  private hydrateImmediateConfig(plugin: INodeStackPlugin): void {
    try {
      const initialSync = plugin.onConfigUpdate!(this.getEffectiveConfig(plugin.name));
      if (initialSync instanceof Promise) {
        this.pendingInits.push(initialSync.catch(() => {}));
      }
    } catch {}
  }

  private addPluginHookUnsubscriber(pluginName: string, unsub: () => void): void {
    if (!this.pluginHookUnsubscribers.has(pluginName)) {
      this.pluginHookUnsubscribers.set(pluginName, []);
    }
    this.pluginHookUnsubscribers.get(pluginName)!.push(unsub);
  }

  private removeHooksForPlugin(pluginName: string): void {
    const unsubs = this.pluginHookUnsubscribers.get(pluginName);
    if (!unsubs) return;
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {}
    }
    this.pluginHookUnsubscribers.delete(pluginName);
  }

  private addScopedHookUnsubscriber(appSlug: string, pluginName: string, unsub: () => void): void {
    const key = `${appSlug}:${pluginName}`;
    if (!this.scopedHookUnsubscribers.has(key)) {
      this.scopedHookUnsubscribers.set(key, []);
    }
    this.scopedHookUnsubscribers.get(key)!.push(unsub);
  }

  private removeScopedHooks(appSlug: string, pluginName: string): void {
    const key = `${appSlug}:${pluginName}`;
    const unsubs = this.scopedHookUnsubscribers.get(key);
    if (unsubs) {
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {}
      }
      this.scopedHookUnsubscribers.delete(key);
    }
    const scopedEntry = this.scopedPlugins.get(key);
    if (scopedEntry) {
      if (typeof scopedEntry.plugin.onDestroy === 'function') {
        try {
          scopedEntry.plugin.onDestroy(scopedEntry.context);
        } catch {}
      }
      this.scopedPlugins.delete(key);
    }
  }

  private async unloadPluginGlobally(name: string): Promise<void> {
    const record = this.registry.get(name);
    if (!record) return;

    if (typeof record.plugin.onDestroy === 'function') {
      try {
        await record.plugin.onDestroy(record.context);
      } catch (e) {
        console.error(`[PluginManager] Error destroying plugin "${name}":`, e);
      }
    }
    if (record.plugin.adminNavItems) {
      for (const item of record.plugin.adminNavItems) {
        this.app.adminUi.removeNavItem(item.id);
      }
    }
    this.app.adminUi.removePluginMeta(name);
    this.removeHooksForPlugin(name);
    this.routeTable.removeRoutesForPlugin(name);
    this.registry.delete(name);
  }

  private async isPluginEnabledInAnyApp(pluginName: string, excludeDb?: DatabaseService): Promise<boolean> {
    const checkedDbs = new Set<DatabaseService>();
    if (excludeDb) checkedDbs.add(excludeDb);

    if (this.app.db && !checkedDbs.has(this.app.db)) {
      checkedDbs.add(this.app.db);
      await this.ensureSettingsLoaded(this.app.db);
      if (this.isPluginEnabledInDb(pluginName, this.app.db)) return true;
    }

    if (!this.app.apps) return false;
    const scopes = await this.collectAllCandidateScopes();
    for (const scope of scopes) {
      try {
        if (scope?.db && !checkedDbs.has(scope.db)) {
          checkedDbs.add(scope.db);
          await this.ensureSettingsLoaded(scope.db);
          if (this.isPluginEnabledInDb(pluginName, scope.db)) return true;
        }
      } catch {}
    }
    return false;
  }

  private async collectAllCandidateScopes(): Promise<AppScope[]> {
    const scopes: AppScope[] = [];
    const apps = this.app.apps as any;

    if (apps.registry && typeof apps.registry.getAllApps === 'function') {
      try {
        const allApps = await apps.registry.getAllApps();
        for (const app of allApps) {
          try {
            const scope =
              typeof apps.getCached === 'function'
                ? apps.getCached(app.name) || (await apps.get(app.name))
                : await apps.get(app.name);
            if (scope) scopes.push(scope);
          } catch {}
        }
      } catch {}
    }

    if (typeof apps.getCachedScopes === 'function') {
      scopes.push(...apps.getCachedScopes());
    }
    return scopes;
  }

  private async wireScopedPluginLifecycle(plugin: INodeStackPlugin, scope: AppScope): Promise<void> {
    if (typeof plugin.register !== 'function' && typeof (plugin as any).onRegister !== 'function') return;

    try {
      const def = this.registry.findOfficialDefinition(plugin.name);
      const scopedPlugin: INodeStackPlugin = def ? def.factory() : plugin;
      const scopedContext = this.createPluginContext(scopedPlugin.name, scope);
      this.scopedPlugins.set(`${scope.app.name}:${scopedPlugin.name}`, {
        plugin: scopedPlugin,
        context: scopedContext,
      });

      await this.runScopedHook(scopedPlugin.name, scope.app.name, 'onRegister', () =>
        (scopedPlugin as any).onRegister?.(scopedContext)
      );
      if (typeof scopedPlugin.register === 'function' && scopedPlugin.register !== (scopedPlugin as any).onRegister) {
        await this.runScopedHook(scopedPlugin.name, scope.app.name, 'register', () =>
          scopedPlugin.register!(scopedContext)
        );
      }
      if (scopedPlugin.configSchema?.fields && typeof scopedPlugin.onConfigUpdate === 'function') {
        try {
          await scopedPlugin.onConfigUpdate(this.getEffectiveConfig(scopedPlugin.name, scope.db));
        } catch {}
      }
      if (typeof scopedPlugin.init === 'function') {
        await this.runScopedHook(scopedPlugin.name, scope.app.name, 'init', () => scopedPlugin.init!(scopedContext));
      }
    } catch (err: any) {
      console.error(`[PluginManager] Error wiring scoped lifecycle for "${plugin.name}" in app "${scope.app.name}":`, err);
    }
  }

  private async runScopedHook(
    pluginName: string,
    appName: string,
    hookName: string,
    fn: () => Promise<any> | any
  ): Promise<void> {
    try {
      await fn();
    } catch (err: any) {
      console.error(`[PluginManager] Scoped ${hookName} error for "${pluginName}" in app "${appName}":`, err);
    }
  }

  private async doProvisionScope(scope: AppScope): Promise<void> {
    const enabledPluginNames = await this.settingsRepo.loadScopeSettings(scope.db);

    if (!this.isNonDefaultScope(scope)) {
      for (const record of this.registry.values()) {
        await this.provisionPluginForScope(record.plugin, scope);
      }
    }

    let registeredViaUse = false;
    for (const pluginName of enabledPluginNames) {
      try {
        let plugin = this.registry.get(pluginName)?.plugin;
        if (!plugin) {
          const def = this.registry.findOfficialDefinition(pluginName);
          if (def) {
            this.registry.markRuntimeOfficial(def.name);
            plugin = def.factory();
            this.use(plugin, scope);
            registeredViaUse = true;
            await this.provisionPluginForScope(plugin, scope);
          }
        } else {
          await this.provisionPluginForScope(plugin, scope);
        }
      } catch {}
    }

    if (registeredViaUse && this.initialized) {
      await this.ensureInitialized();
    }
  }

  private async loadAutoEnabledPlugins(): Promise<void> {
    if (this.app.defaultApp) {
      await this.provisionScope(this.app.defaultApp);
    } else {
      await this.settingsRepo.initSettingsTable(this.app.db);
    }

    if (this.app.apps) {
      try {
        const apps = await this.app.apps.registry.getAllApps();
        for (const app of apps) {
          if (app.name !== 'default') {
            await this.app.apps.get(app.name);
          }
        }
      } catch {}
    }
  }

  private async notifyPluginConfigUpdated(
    resolvedName: string,
    plugin: INodeStackPlugin,
    explicitDb: DatabaseService | undefined,
    targetDb: DatabaseService
  ): Promise<void> {
    const targetScope = this.findScopeForDb(targetDb);
    const isDefaultDb = !explicitDb || targetDb === this.app.db || !this.isNonDefaultScope(targetScope);

    if (isDefaultDb) {
      if (typeof plugin.onConfigUpdate === 'function') {
        await plugin.onConfigUpdate(this.getEffectiveConfig(resolvedName, targetDb));
      }
      return;
    }

    if (!targetScope) return;
    const key = `${targetScope.app.name}:${resolvedName}`;
    let scopedEntry = this.scopedPlugins.get(key);
    if (!scopedEntry && this.isPluginEnabledInDb(resolvedName, targetDb)) {
      await this.provisionPluginForScope(plugin, targetScope);
      scopedEntry = this.scopedPlugins.get(key);
    }
    if (scopedEntry && typeof scopedEntry.plugin.onConfigUpdate === 'function') {
      await scopedEntry.plugin.onConfigUpdate(this.getEffectiveConfig(resolvedName, targetDb));
    }
  }
}
