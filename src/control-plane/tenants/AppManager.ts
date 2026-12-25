import * as fs from 'fs';
import { AppRegistry } from './AppRegistry';
import { AppScope, type AppScopeRuntimeOptions } from './AppScope';
import { AppModel, CreateAppDto, UpdateAppDto } from './models/App';
import { ConfigService } from '../../kernel/config/ConfigService';
import { AppError, NotFoundError } from '../../kernel/errors/AppError';
import { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import { IDatabaseDriver } from '../../modules/datastore/database/drivers/IDatabaseDriver';
import { NodeSqliteDriver } from '../../modules/datastore/database/drivers/NodeSqliteDriver';
import { DemoProvisioner } from '../templates/DemoProvisioner';

export type DatabaseDriverFactory = (app: AppModel, defaultDbPath: string) => IDatabaseDriver;

export class AppManager {
  private appCache: Map<string, AppScope> = new Map();
  private readyScopes = new WeakSet<AppScope>();
  private scopeReadyPromises = new WeakMap<AppScope, Promise<void>>();
  private onScopeInitHandlers: Array<(scope: AppScope) => void | Promise<void>> = [];
  private readonly demoProvisioner: DemoProvisioner;
  private readonly runtimeOptions: AppScopeRuntimeOptions;
  private hostStarted = false;

  constructor(
    public readonly registry: AppRegistry,
    public readonly config: ConfigService,
    private customDriver?: IDatabaseDriver,
    private driverFactory?: DatabaseDriverFactory,
    runtimeOptions: AppScopeRuntimeOptions = {},
    demoProvisioner?: DemoProvisioner
  ) {
    this.runtimeOptions = runtimeOptions;
    this.demoProvisioner = demoProvisioner ?? new DemoProvisioner(registry);
  }

  public setHostStarted(started: boolean): void {
    this.hostStarted = started;
  }

  public isHostStarted(): boolean {
    return this.hostStarted;
  }

  private shouldStartWorkers(): boolean {
    const role = this.runtimeOptions.role ?? 'all-in-one';
    return role === 'all-in-one' || role === 'worker';
  }

  private shouldStartScheduler(): boolean {
    const role = this.runtimeOptions.role ?? 'all-in-one';
    return role === 'all-in-one' || role === 'scheduler';
  }

  public onScopeInit(handler: (scope: AppScope) => void | Promise<void>): void {
    this.onScopeInitHandlers.push(handler);
    for (const scope of this.getCachedScopes()) {
      if (this.readyScopes.has(scope)) {
        void Promise.resolve()
          .then(() => handler(scope))
          .catch((err: any) => {
            console.warn(`[AppManager] onScopeInit handler error: ${err?.message || err}`);
          });
      }
    }
  }

  public getCachedScopes(): AppScope[] {
    return Array.from(new Set(this.appCache.values()));
  }

  public getCached(nameOrId?: string): AppScope | undefined {
    const target = (nameOrId || 'default').trim();
    return this.appCache.get(target);
  }

  public async switchAppDriver(appName: string, newDriver?: IDatabaseDriver): Promise<void> {
    const targetName = (appName || 'default').trim();
    const scope = await this.get(targetName);
    let appDriver: IDatabaseDriver;

    if (newDriver) {
      if (newDriver.dialect.name === 'sqlite' && (newDriver as any).getPath?.() !== ':memory:') {
        const appDbPath = this.config.getAppDbPath(targetName);
        if (targetName === 'default' && (newDriver as any).getPath?.() === appDbPath) {
          appDriver = newDriver;
        } else {
          appDriver = await newDriver.withSchema(targetName);
        }
      } else {
        appDriver = await newDriver.withSchema(targetName);
      }
    } else {
      const appDbPath = this.config.getAppDbPath(targetName);
      appDriver = new NodeSqliteDriver(appDbPath, {
        baseDir: this.config.appsDir,
      });
    }

    await scope.db.switchDriver(appDriver);
    await scope.init(true);
  }

  public async switchDriver(newDriver?: IDatabaseDriver, appName?: string): Promise<void> {
    if (appName) {
      return this.switchAppDriver(appName, newDriver);
    }
    const oldRootDriver = this.customDriver;
    try {
      this.customDriver = newDriver;
      for (const scope of this.getCachedScopes()) {
        if (newDriver) {
          let appDriver: IDatabaseDriver;
          if (newDriver.dialect.name === 'sqlite' && (newDriver as any).getPath?.() !== ':memory:') {
            const appDbPath = this.config.getAppDbPath(scope.app.name);
            if (scope.app.name === 'default' && (newDriver as any).getPath?.() === appDbPath) {
              appDriver = newDriver;
            } else {
              appDriver = await newDriver.withSchema(scope.app.name);
            }
          } else {
            appDriver = await newDriver.withSchema(scope.app.name);
          }
          await scope.db.switchDriver(appDriver);
        } else {
          const appDbPath = this.config.getAppDbPath(scope.app.name);
          const sqliteDriver = new NodeSqliteDriver(appDbPath, {
            baseDir: this.config.appsDir,
          });
          await scope.db.switchDriver(sqliteDriver);
        }
        await scope.init(true);
      }
      if (oldRootDriver && oldRootDriver !== newDriver) {
        try {
          await oldRootDriver.close();
        } catch {
          // ignore
        }
      }
    } catch (err) {
      this.customDriver = oldRootDriver;
      throw err;
    }
  }

  public findScopeByDb(db: DatabaseService): AppScope | undefined {
    for (const scope of this.getCachedScopes()) {
      if (scope.db === db || (scope.db as any)?.driver === (db as any)?.driver) {
        return scope;
      }
    }
    return undefined;
  }

  /**
   * Synchronously constructs and caches the default AppScope in memory without
   * performing any database I/O. Call `await init()` to initialize persistence.
   */
  public prepareDefaultScope(): AppScope {
    const existing = this.appCache.get('default') || this.appCache.get('app_default');
    if (existing) {
      return existing;
    }
    return this.createAndCacheScope(this.registry.getDefaultAppModel());
  }

  public async init(): Promise<AppScope> {
    await this.registry.init();
    const defaultScope = this.prepareDefaultScope();
    const persistedDefault = await this.registry.getApp('default');
    if (persistedDefault) {
      await defaultScope.reloadAuthConfig(persistedDefault);
    }
    await this.ensureScopeReady(defaultScope);
    return defaultScope;
  }

  public async ensureDemoAppInitialized(
    force = false,
    options?: { overwrite?: boolean }
  ): Promise<AppScope | undefined> {
    return this.demoProvisioner.ensureDemoAppInitialized(this, force, options);
  }

  public async resetDemoApp(): Promise<AppScope | undefined> {
    return this.demoProvisioner.resetDemoApp(this);
  }

  public async list(): Promise<AppModel[]> {
    const apps = await this.registry.getAllApps();
    const result: AppModel[] = [];

    for (const app of apps) {
      const scope = this.appCache.get(app.name) || this.appCache.get(app.id);
      if (scope) {
        try {
          const collections = await scope.schema.getAllCollections();
          const cols = collections || [];
          const collectionsCount = cols.filter((c: any) => !c.system).length;
          let recordsCount = 0;
          for (const col of cols) {
            if (!col.system) {
              const countRow = await scope.db.get<{ count: number }>(
                `SELECT COUNT(*) as count FROM ${scope.db.dialect.quoteIdentifier(col.name)}`
              );
              recordsCount += Number(countRow?.count || 0);
            }
          }
          let dbSizeBytes = 0;
          if (scope.db.dialect?.name === 'postgres') {
            try {
              const targetSchema =
                (scope.db as any).getSchemaName?.() ||
                (typeof (scope.db.getDriver?.() as any)?.getSchemaName === 'function'
                  ? (scope.db.getDriver() as any).getSchemaName()
                  : app.name === 'default'
                    ? 'public'
                    : `app_${app.name}`);
              const sizeRow = await scope.db.get<{ size: number | string }>(
                `SELECT COALESCE(SUM(pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename))), 0) as size ` +
                  `FROM pg_tables WHERE schemaname = current_schema() OR schemaname = '${targetSchema.replace(/'/g, "''")}'`
              );
              if (sizeRow?.size !== undefined && sizeRow.size !== null) {
                dbSizeBytes = Number(sizeRow.size);
              }
            } catch {}
          } else if (scope.db.dialect?.name === 'mssql') {
            try {
              const targetSchema =
                (scope.db as any).getSchemaName?.() ||
                (typeof (scope.db.getDriver?.() as any)?.getSchemaName === 'function'
                  ? (scope.db.getDriver() as any).getSchemaName()
                  : app.name === 'default'
                    ? 'dbo'
                    : `app_${app.name}`);
              const sizeRow = await scope.db.get<{ size: number | string }>(
                `SELECT COALESCE(SUM(a.total_pages) * 8 * 1024, 0) as size ` +
                  `FROM sys.tables t ` +
                  `JOIN sys.schemas s ON t.schema_id = s.schema_id ` +
                  `JOIN sys.indexes i ON t.object_id = i.object_id ` +
                  `JOIN sys.partitions p ON i.object_id = p.object_id AND i.index_id = p.index_id ` +
                  `JOIN sys.allocation_units a ON p.partition_id = a.container_id ` +
                  `WHERE s.name = '${targetSchema.replace(/'/g, "''")}' OR s.name = SCHEMA_NAME()`
              );
              if (sizeRow?.size !== undefined && sizeRow.size !== null) {
                dbSizeBytes = Number(sizeRow.size);
              }
            } catch {}
          } else {
            const appDbPath = this.config.getAppDbPath(app.name);
            dbSizeBytes = fs.existsSync(appDbPath) ? fs.statSync(appDbPath).size : 0;
          }
          result.push({
            ...app,
            stats: {
              collectionsCount,
              recordsCount,
              storageSizeBytes: 0,
              dbSizeBytes,
            },
          });
        } catch {
          result.push(app);
        }
      } else {
        result.push(app);
      }
    }

    return result;
  }

  public async has(slugOrId: string): Promise<boolean> {
    if (this.appCache.has(slugOrId)) return true;
    const app = await this.registry.getApp(slugOrId);
    return Boolean(app);
  }

  public async get(nameOrId?: string): Promise<AppScope> {
    const target = (nameOrId || 'default').trim();

    let scope = this.appCache.get(target);
    if (!scope) {
      let appModel = await this.registry.getApp(target);

      if (!appModel) {
        if (target === 'default' || target === 'app_default') {
          appModel = this.registry.getDefaultAppModel();
        } else {
          throw new NotFoundError(`Application '${target}' not found`);
        }
      }

      scope = this.createAndCacheScope(appModel);
    }

    await this.ensureScopeReady(scope);
    return scope;
  }

  private async ensureScopeReady(scope: AppScope): Promise<void> {
    await scope.ensureInitialized();
    if (this.readyScopes.has(scope)) {
      return;
    }
    let readyPromise = this.scopeReadyPromises.get(scope);
    if (!readyPromise) {
      readyPromise = (async () => {
        for (const handler of [...this.onScopeInitHandlers]) {
          try {
            await handler(scope);
          } catch (err: any) {
            console.warn(`[AppManager] onScopeInit handler error: ${err?.message || err}`);
          }
        }
        this.readyScopes.add(scope);
      })().finally(() => {
        this.scopeReadyPromises.delete(scope);
      });
      this.scopeReadyPromises.set(scope, readyPromise);
    }
    await readyPromise;
  }

  private createAndCacheScope(appModel: AppModel): AppScope {
    // Check if cached under other key (id vs name)
    if (this.appCache.has(appModel.name)) {
      return this.appCache.get(appModel.name)!;
    }
    if (this.appCache.has(appModel.id)) {
      return this.appCache.get(appModel.id)!;
    }

    // Non-default applications start on SQLite by default unless driverFactory explicitly overrides
    const driverToUse = appModel.name === 'default' || appModel.isDefault ? this.customDriver : undefined;
    const scope = AppScope.create(
      appModel,
      this.config,
      this.registry,
      driverToUse,
      this.driverFactory,
      this.runtimeOptions
    );
    this.appCache.set(appModel.name, scope);
    this.appCache.set(appModel.id, scope);

    if (appModel.name === 'default' || appModel.isDefault) {
      const propagateToTenants = (filter: any) => {
        for (const otherScope of this.getCachedScopes()) {
          if (otherScope !== scope) {
            otherScope.realtime.revokeClientsByIdentity({
              ...filter,
              onlySuperAdmin: true,
            });
          }
        }
      };
      scope.auth.onSessionRevoked(propagateToTenants);
      scope.apiKeys.onKeyRevoked(propagateToTenants);
    }

    return scope;
  }

  public async create(dto: CreateAppDto): Promise<AppScope> {
    const appModel = await this.registry.createApp(dto);
    const scope = await this.get(appModel.name);
    if (this.shouldStartWorkers()) {
      await scope.queue.start();
    }
    if (this.shouldStartScheduler()) {
      await scope.cron.start();
    }
    if (this.hostStarted) {
      await scope.startParticipants();
    }

    if (dto.template && dto.template.trim()) {
      try {
        await scope.templates.apply(dto.template.trim());
      } catch (err: any) {
        // Template application is best-effort on creation
        console.warn(`Template '${dto.template}' failed to apply: ${err.message}`);
      }
    }

    return scope;
  }

  public async update(nameOrId: string, dto: UpdateAppDto): Promise<AppModel> {
    const updated = await this.registry.updateApp(nameOrId, dto);
    const cached = this.appCache.get(updated.name) || this.appCache.get(updated.id);
    if (cached) {
      await cached.reloadAuthConfig(updated);
    }
    return updated;
  }

  public async delete(nameOrId: string): Promise<void> {
    const target = await this.registry.getAppOrThrow(nameOrId);
    if (target.isDefault || target.name === 'default') {
      throw new AppError('Cannot delete the default application', 400);
    }

    if (target.name === 'ecommerce-demo') {
      this.demoProvisioner.resetCache();
    }

    const cached = this.appCache.get(target.name) || this.appCache.get(target.id);
    if (cached) {
      await cached.closeAsync();
      this.appCache.delete(target.name);
      this.appCache.delete(target.id);
    }

    await this.registry.deleteApp(target.id);

    const appDir = this.config.getAppDir(target.name);
    if (fs.existsSync(appDir)) {
      try {
        fs.rmSync(appDir, { recursive: true, force: true });
      } catch {
        // ignore locked cleanup
      }
    }
  }

  public getLoadedScopes(): AppScope[] {
    return Array.from(new Set(this.appCache.values()));
  }

  public async closeAllAsync(): Promise<void> {
    const closed = new Set<AppScope>();
    for (const scope of this.appCache.values()) {
      if (!closed.has(scope)) {
        await scope.closeAsync();
        closed.add(scope);
      }
    }
    if (this.customDriver) {
      try {
        await this.customDriver.close();
      } catch {}
    }
    this.appCache.clear();
    await this.registry.close();
  }
}
