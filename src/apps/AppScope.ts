import * as fs from 'fs';
import * as path from 'path';
import { AppModel } from './models/App';
import { ConfigService } from '../core/config/ConfigService';
import { DatabaseService } from '../database/DatabaseService';
import { MaintenanceGate } from '../core/maintenance/MaintenanceGate';
import { EventBus } from '../core/events/EventBus';
import { FtsService } from '../records/FtsService';
import { SchemaService } from '../schema/SchemaService';
import { TypeGenerator } from '../schema/TypeGenerator';
import { OpenApiGenerator } from '../schema/OpenApiGenerator';
import { RuleEngine } from '../rules/RuleEngine';
import { AuthorizationService } from '../authz/AuthorizationService';
import { AuthService } from '../auth/AuthService';
import { ApiKeyService } from '../auth/ApiKeyService';
import { ExternalOidcVerifier } from '../auth/ExternalOidcVerifier';
import { ExternalIdentityService, EXTERNAL_IDENTITIES_COLLECTION } from '../auth/ExternalIdentityService';
import { FileStorageService } from '../files/FileStorageService';
import { RealtimeService } from '../realtime/RealtimeService';
import { LogService } from '../logger/LogService';
import { RecordService } from '../records/RecordService';
import { MockDataService } from '../records/MockDataService';
import { TemplateService } from '../templates/TemplateService';
import { SnapshotService } from '../snapshots/SnapshotService';
import { AnalyticsService } from '../analytics/AnalyticsService';
import { AuditLogService } from '../audit/AuditLogService';
import { WebhookService } from '../webhooks/WebhookService';
import { FunctionService } from '../functions/FunctionService';
import { FlowService } from '../flows/FlowService';
import { QueueService } from '../queue/QueueService';
import { SqliteQueueDriver } from '../queue/drivers/SqliteQueueDriver';
import { CronService } from '../cron/CronService';
import { AppRegistry } from './AppRegistry';
import { IDatabaseDriver } from '../database/drivers/IDatabaseDriver';
import { PostgresDriver } from '../database/drivers/PostgresDriver';
import { MssqlDriver } from '../database/drivers/MssqlDriver';

export class AppScope {
  public app: AppModel;
  public readonly config: ConfigService;
  public readonly maintenanceGate: MaintenanceGate;
  public readonly eventBus: EventBus;
  public readonly db: DatabaseService;
  public readonly fts: FtsService;
  public readonly schema: SchemaService;
  public readonly typegen: TypeGenerator;
  public readonly openapi: OpenApiGenerator;
  public readonly ruleEngine: RuleEngine;
  public readonly authz: AuthorizationService;
  public readonly auth: AuthService;
  public readonly apiKeys: ApiKeyService;
  public readonly identities: ExternalIdentityService;
  public externalAuth?: ExternalOidcVerifier;
  public readonly files: FileStorageService;
  public readonly realtime: RealtimeService;
  public readonly logs: LogService;
  public readonly records: RecordService;
  public readonly mockData: MockDataService;
  public readonly templates: TemplateService;
  public readonly snapshots: SnapshotService;
  public readonly analytics: AnalyticsService;
  public readonly auditLogs: AuditLogService;
  public readonly webhooks: WebhookService;
  public readonly functions: FunctionService;
  public readonly queue: QueueService;
  public readonly flows: FlowService;
  public readonly cron: CronService;
  private initPromise?: Promise<void>;

  constructor(
    app: AppModel,
    config: ConfigService,
    db: DatabaseService,
    registry?: AppRegistry
  ) {
    this.app = app;
    this.config = config;
    this.db = db;
    const lockFile = path.join(config.dataDir, `.maintenance_${app.name || 'default'}.lock`);
    this.maintenanceGate = new MaintenanceGate({ lockFilePath: lockFile });
    this.eventBus = new EventBus();
    const isProduction = () => this.app.environment === 'production';

    if (this.db.dialect.name === 'sqlite') {
      this.db.initSync();
    }

    this.fts = new FtsService(this.db);
    this.schema = new SchemaService(this.db, this.fts, app.name, { isProduction });
    this.ruleEngine = new RuleEngine();
    this.authz = new AuthorizationService(this.db, this.schema, this.ruleEngine, app.name);
    this.schema.setPolicyLifecycleHooks({
      onCollectionDeletedSync: (name) => this.authz.deleteResourceAccessSync('collection', name),
      onCollectionDeleted: (name) => this.authz.deleteResourceAccess('collection', name),
      onCollectionRenamedSync: (oldName, newName) => this.authz.renameResourceAccessSync('collection', oldName, newName),
      onCollectionRenamed: (oldName, newName) => this.authz.renameResourceAccess('collection', oldName, newName),
      onCollectionRlsChangedSync: (name, rlsEnabled) => this.authz.syncCollectionRlsStateSync(name, rlsEnabled),
      onCollectionRlsChanged: (name, rlsEnabled) => this.authz.syncCollectionRlsState(name, rlsEnabled),
    });
    this.identities = new ExternalIdentityService(this.db, this.schema, this.authz);
    this.initPromise = this.doInit();
    this.initPromise.catch(() => {});

    this.typegen = new TypeGenerator(this.schema);
    const openApiTitle = app.name === 'default'
      ? `${config?.appName || 'NodeStack'} API`
      : `${app.displayName || app.name} API`;
    this.openapi = new OpenApiGenerator(this.schema, {
      title: openApiTitle,
      appName: app.name,
      appDisplayName: app.displayName || app.name,
    });

    const isControlPlane = Boolean(app.isDefault || app.name === 'default');
    this.auth = new AuthService(
      this.db,
      this.config,
      this.schema,
      isControlPlane ? registry : undefined,
      undefined,
      this.ruleEngine,
      this.eventBus,
      undefined,
      {
        appId: app.id,
        appName: app.name,
        isControlPlane,
      }
    );
    this.apiKeys = new ApiKeyService(this.db, this.config);
    this.apiKeys.setAuthorizationService(this.authz);

    const appStorageDir = config.getAppStorageDir(app.name);
    if (!fs.existsSync(appStorageDir)) {
      fs.mkdirSync(appStorageDir, { recursive: true });
    }
    this.files = new FileStorageService(this.config, appStorageDir);

    this.realtime = new RealtimeService(this.ruleEngine, this.schema, this.authz);
    this.auth.setRealtimeService(this.realtime);
    this.apiKeys.setRealtimeService(this.realtime);
    this.realtime.setAuthValidator(async (auth) => {
      if (!auth) return true;
      let valid = false;
      if (auth.isApiKey) {
        valid = await this.apiKeys.verifyClaims(auth);
      } else if (auth.authProvider === 'external_oidc') {
        if (typeof auth.exp === 'number' && Math.floor(Date.now() / 1000) >= auth.exp) {
          return false;
        }
        valid = this.externalAuth ? await this.externalAuth.revalidateClaims(auth) : false;
      } else {
        valid = await this.auth.verifyClaims(auth);
      }
      if (!valid) return false;
      // Refresh local user canonical permissions on open SSE streams so revocations take effect immediately
      let effectiveAuth = auth;
      if (!auth.isApiKey && auth.authProvider !== 'external_oidc' && auth.collection && auth.collection !== '_admins' && auth.id) {
        const freshScopes = await this.authz.getUserPermissions(auth.collection, auth.id);
        auth.scopes = freshScopes;
        effectiveAuth = auth;
      }
      if (effectiveAuth.elevatedByPolicy) {
        const stillAdmin = await this.authz.isAppAdmin({
          ...effectiveAuth,
          isAdmin: false,
          elevatedByPolicy: false,
        });
        if (!stillAdmin) return false;
      }
      return true;
    });
    this.externalAuth = this.createExternalAuthVerifier(app);
    this.logs = new LogService(this.db, {
      config: this.config,
      appName: app.name,
      enableAutoRetention: true,
    });
    this.auth.setLogService(this.logs);
    this.auth.setAuthorizationService(this.authz);
    this.authz.setOnChangeCallback(() => {
      this.auth.invalidateTokenCache();
      this.apiKeys.clearCache();
    });

    this.records = new RecordService(
      this.db,
      this.schema,
      this.ruleEngine,
      this.eventBus,
      this.realtime,
      this.files,
      this.fts,
      this.authz
    );

    this.mockData = new MockDataService(
      this.db,
      this.schema,
      this.files,
      this.eventBus,
      this.realtime,
      { isProduction }
    );

    const isDefaultApp = Boolean(app.isDefault || app.name === 'default');
    const appDbPath = config.getAppDbPath(app.name);
    const appSnapshotDir = config.getAppSnapshotDir(app.name);
    this.snapshots = new SnapshotService(
      this.config,
      this.db,
      this.schema,
      this.files,
      this.eventBus,
      this.realtime,
      this.maintenanceGate,
      {
        dbPath: appDbPath,
        storageDir: appStorageDir,
        snapshotsDir: appSnapshotDir,
        legacySnapshotDir: isDefaultApp ? path.join(this.config.dataDir, '.demo_snapshot') : undefined,
      }
    );
    this.analytics = new AnalyticsService(this.db, this.config, this.schema, this.realtime, {
      dbPath: appDbPath,
      logService: this.logs,
    });
    this.auditLogs = new AuditLogService(this.db);
    this.webhooks = new WebhookService(this.db, this.eventBus);
    this.webhooks.setLogService(this.logs);
    this.functions = new FunctionService(
      this.db,
      this.schema,
      this.records,
      this.ruleEngine,
      this.eventBus,
      { id: app.id, name: app.name, displayName: app.displayName },
      { authService: this.auth, apiKeyService: this.apiKeys, authorizationService: this.authz, logService: this.logs, isProduction }
    );
    this.queue = new QueueService(
      new SqliteQueueDriver(this.db),
      this.config,
      this.functions,
      this.db,
      { eventBus: this.eventBus, appName: app.name }
    );
    this.queue.setLogService(this.logs);
    this.queue.setAuthorizationService(this.authz);
    this.functions.setQueueService(this.queue);
    this.flows = new FlowService(
      this.db,
      this.functions,
      this.eventBus,
      { id: app.id, name: app.name, displayName: app.displayName },
      { queueService: this.queue, authorizationService: this.authz, logService: this.logs, isProduction }
    );
    this.functions.setFlowService(this.flows);

    this.cron = new CronService(this.db, {
      config: this.config,
      eventBus: this.eventBus,
      functionService: this.functions,
      flowService: this.flows,
      snapshotService: this.snapshots,
      authorizationService: this.authz,
      appName: app.name,
      isProduction,
    });
    this.cron.setLogService(this.logs);
    this.cron.setAuthorizationService(this.authz);
    this.functions.setCronService(this.cron);
    this.flows.setCronService(this.cron);

    this.templates = new TemplateService(
      this.db,
      this.schema,
      this.files,
      this.eventBus,
      this.realtime,
      this.functions,
      this.flows,
      this.authz
    );

    // Resync queues, cron, flow queues, policies, and external identities after a snapshot restore / demo reset
    this.eventBus.on('snapshot:restore', async () => {
      try {
        this.authz.clearCache();
        this.identities.clearCache();
        if (this.app.authMode !== 'local') {
          await this.identities.ensureCollection();
        }
        this.flows.initTables();
        await this.queue.resetAfterRestore();
        this.flows.syncAllFlowQueues();
        await this.cron.resetAfterRestore();
      } catch (err: any) {
        console.warn(`[AppScope] Failed to reconcile after snapshot:restore: ${err.message}`);
      }
    });

    // Wire up audit logs listeners for this app
    this.eventBus.onRecordAfterCreate(async (ctx) => {
      await this.auditLogs.handleRecordEvent('create', ctx);
    });
    this.eventBus.onRecordAfterUpdate(async (ctx) => {
      if (ctx.collection === EXTERNAL_IDENTITIES_COLLECTION) {
        this.identities.invalidateByRecord(ctx.record);
      }
      await this.auditLogs.handleRecordEvent('update', ctx);
    });
    this.eventBus.onRecordAfterDelete(async (ctx) => {
      if (ctx.collection === EXTERNAL_IDENTITIES_COLLECTION) {
        this.identities.invalidateByRecord(ctx.record);
      }
      await this.auditLogs.handleRecordEvent('delete', ctx);
    });

    // Wire up webhooks listeners for this app
    this.eventBus.onRecordAfterCreate(async (ctx) => {
      await this.webhooks.handleRecordEvent('create', ctx);
    });
    this.eventBus.onRecordAfterUpdate(async (ctx) => {
      await this.webhooks.handleRecordEvent('update', ctx);
    });
    this.eventBus.onRecordAfterDelete(async (ctx) => {
      await this.webhooks.handleRecordEvent('delete', ctx);
    });

    // Wire up functions lifecycle hooks for this app
    this.eventBus.onRecordBeforeCreate(async (ctx) => {
      await this.functions.handleRecordEvent('create', { ...ctx, isBefore: true });
    });
    this.eventBus.onRecordAfterCreate(async (ctx) => {
      await this.functions.handleRecordEvent('create', { ...ctx, isBefore: false });
    });
    this.eventBus.onRecordBeforeUpdate(async (ctx) => {
      await this.functions.handleRecordEvent('update', { ...ctx, isBefore: true });
    });
    this.eventBus.onRecordAfterUpdate(async (ctx) => {
      await this.functions.handleRecordEvent('update', { ...ctx, isBefore: false });
    });
    this.eventBus.onRecordBeforeDelete(async (ctx) => {
      await this.functions.handleRecordEvent('delete', { ...ctx, isBefore: true });
    });
    this.eventBus.onRecordAfterDelete(async (ctx) => {
      await this.functions.handleRecordEvent('delete', { ...ctx, isBefore: false });
    });
  }

  private createExternalAuthVerifier(app: AppModel): ExternalOidcVerifier | undefined {
    if (app.authMode !== 'local' && app.authConfig?.oidc) {
      return new ExternalOidcVerifier(app, app.authConfig.oidc, {
        config: this.config,
      });
    }
    return undefined;
  }

  public async reloadAuthConfig(updatedApp: AppModel): Promise<void> {
    const prevAuthMode = this.app.authMode || 'local';
    const prevOidcJson = JSON.stringify(this.app.authConfig?.oidc || null);
    const nextAuthMode = updatedApp.authMode || 'local';
    const nextOidcJson = JSON.stringify(updatedApp.authConfig?.oidc || null);

    this.app = updatedApp;
    this.externalAuth?.dispose();
    this.externalAuth = this.createExternalAuthVerifier(updatedApp);

    if (prevAuthMode !== nextAuthMode || prevOidcJson !== nextOidcJson) {
      this.identities.clearCache();
      this.realtime.revokeClientsByIdentity({ authProvider: 'external_oidc' });
    }

    if (nextAuthMode !== 'local') {
      await this.ensureInitialized();
      await this.identities.ensureCollection();
    }
  }

  public async init(force = false): Promise<void> {
    if (!this.initPromise || force) {
      this.initPromise = this.doInit();
      this.initPromise.catch(() => {});
    }
    return this.initPromise;
  }

  public async ensureInitialized(): Promise<void> {
    return this.init();
  }

  private async doInit(): Promise<void> {
    if (this.app.name !== 'default' && this.db.getRootDriver()?.withSchema) {
      const cleanSchema = `app_${this.app.name.replace(/[^a-zA-Z0-9_]/g, '_')}`;
      const currentSchema = (this.db.getRootDriver() as any).getSchemaName?.();
      if (currentSchema && currentSchema !== cleanSchema) {
        const schemaDriver = await this.db.getRootDriver().withSchema(this.app.name);
        await this.db.switchDriver(schemaDriver);
      }
    }
    await this.db.init();
    this.fts.refreshDriver();
    this.cron?.onDriverSwitched(this.db);
    this.authz.clearCache();
    this.identities.clearCache();
    if (this.app.authMode !== 'local') {
      await this.identities.ensureCollection();
    }
    await this.logs.getRetentionService()?.ensurePoliciesLoaded(true);
    const cols = await this.schema.getAllCollections();
    await this.fts.syncAll(cols);
  }

  public static create(
    app: AppModel,
    config: ConfigService,
    registry?: AppRegistry,
    customDriver?: IDatabaseDriver,
    driverFactory?: (app: AppModel, defaultDbPath: string) => IDatabaseDriver
  ): AppScope {
    const appDir = config.getAppDir(app.name);
    if (!fs.existsSync(appDir)) {
      fs.mkdirSync(appDir, { recursive: true });
    }

    const appDbPath = config.getAppDbPath(app.name);

    let db: DatabaseService;
    const factoryDriver = driverFactory ? driverFactory(app, appDbPath) : undefined;
    if (factoryDriver) {
      db = new DatabaseService(config, factoryDriver, appDbPath);
    } else if (customDriver) {
      if (app.name === 'default' || app.isDefault) {
        db = new DatabaseService(config, customDriver, appDbPath);
      } else if (customDriver.dialect.name !== 'sqlite') {
        if (customDriver.dialect.name === 'postgres' && (customDriver as any).pool) {
          const schemaDriver = new PostgresDriver({
            pool: (customDriver as any).pool,
            replicaPools: (customDriver as any).replicaPools,
            connectionString: (customDriver as any).connectionString,
            schemaName: `app_${app.name.replace(/[^a-zA-Z0-9_]/g, '_')}`,
            isSharedPool: true,
          });
          db = new DatabaseService(config, schemaDriver, appDbPath);
        } else if (customDriver.dialect.name === 'mssql' && (customDriver as any).pool) {
          const schemaDriver = new MssqlDriver({
            connectionPool: (customDriver as any).pool,
            replicaPools: (customDriver as any).replicaPools,
            schemaName: `app_${app.name.replace(/[^a-zA-Z0-9_]/g, '_')}`,
            isSharedPool: true,
          });
          db = new DatabaseService(config, schemaDriver, appDbPath);
        } else {
          db = new DatabaseService(config, customDriver, appDbPath);
        }
      } else {
        db = new DatabaseService(config, undefined, appDbPath);
      }
    } else {
      if (app.name === 'default') {
        AppScope.migrateLegacyDefault(config, registry);
      }
      db = new DatabaseService(config, undefined, appDbPath);
    }

    return new AppScope(app, config, db, registry);
  }

  private static migrateLegacyDefault(config: ConfigService, registry?: AppRegistry): void {
    const legacyDbPath = config.dbPath;
    const defaultDbPath = config.getAppDbPath('default');
    const marker = path.join(config.appsDir, '.legacy_migrated');

    if (fs.existsSync(marker) || !fs.existsSync(legacyDbPath)) {
      return;
    }

    try {
      if (!fs.existsSync(defaultDbPath)) {
        fs.copyFileSync(legacyDbPath, defaultDbPath);
      } else {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(defaultDbPath);
        db.exec(`ATTACH DATABASE '${legacyDbPath.replace(/'/g, "''")}' AS legacy;`);
        const legacyTables = db.prepare(`
          SELECT name, type, sql FROM legacy.sqlite_master
          WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_fts_%'
        `).all() as any[];

        db.exec('BEGIN TRANSACTION;');
        for (const table of legacyTables) {
          const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`).get(table.name);
          if (!exists && table.sql) {
            db.exec(table.sql);
          }
          try {
            db.exec(`INSERT OR REPLACE INTO main."${table.name}" SELECT * FROM legacy."${table.name}";`);
          } catch {}
        }
        db.exec('COMMIT;');
        db.close();
      }

      // Copy legacy storage files
      const legacyStorage = config.storageDir;
      const defaultStorage = config.getAppStorageDir('default');
      if (fs.existsSync(legacyStorage) && legacyStorage !== defaultStorage) {
        fs.cpSync(legacyStorage, defaultStorage, { recursive: true, force: false });
      }

      // Sync admins from legacy into system.db if registry provided
      if (registry) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { DatabaseSync } = require('node:sqlite');
          const dataDb = new DatabaseSync(defaultDbPath);
          const legacyAdmins = dataDb.prepare('SELECT * FROM _admins').all() as any[];
          dataDb.close();
          const sysDriver = registry.getDriver();
          for (const admin of legacyAdmins) {
            const existing = sysDriver.prepare('SELECT id FROM _admins WHERE email = ?').get(admin.email);
            if (!existing) {
              sysDriver.prepare(`
                INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
                VALUES (?, ?, ?, ?, ?, ?, ?)
              `).run(admin.id, admin.email, admin.passwordHash, admin.tokenKey, admin.avatar || null, admin.created, admin.updated);
            } else {
              sysDriver.prepare(`
                UPDATE _admins SET passwordHash = ?, tokenKey = ? WHERE email = ?
              `).run(admin.passwordHash, admin.tokenKey, admin.email);
            }
          }
        } catch {}
      }

      fs.writeFileSync(marker, new Date().toISOString(), 'utf-8');
    } catch (err: any) {
      console.warn(`[AppScope] Legacy migration warning: ${err.message}`);
    }
  }

  private _isClosed = false;
  private onCloseHandlers: Array<() => void> = [];

  public get isClosed(): boolean {
    return this._isClosed;
  }

  public onClose(handler: () => void): () => void {
    this.onCloseHandlers.push(handler);
    return () => {
      this.onCloseHandlers = this.onCloseHandlers.filter((h) => h !== handler);
    };
  }

  public async closeAsync(): Promise<void> {
    if (this._isClosed) return;
    this._isClosed = true;

    // 0. Notify onClose handlers
    for (const handler of this.onCloseHandlers) {
      try {
        handler();
      } catch {
        // ignore
      }
    }
    this.onCloseHandlers = [];

    // 0.4 Dispose CronService
    try {
      await this.cron.dispose();
    } catch {
      // ignore
    }

    // 0.5 Dispose QueueService
    try {
      await this.queue.dispose();
    } catch {
      // ignore
    }

    // 1. Dispose RealtimeService (clears heartbeat interval and disconnects all SSE clients)
    try {
      this.realtime.dispose();
    } catch {
      // ignore
    }

    try {
      await this.logs.dispose();
    } catch {
      // ignore
    }

    try {
      this.externalAuth?.dispose();
      this.externalAuth = undefined;
      this.identities.clearCache();
    } catch {
      // ignore
    }

    try {
      this.apiKeys.dispose();
    } catch {
      // ignore
    }

    // 2. Clear all hook handlers on EventBus
    try {
      this.eventBus.clear();
    } catch {
      // ignore
    }

    // 3. Reset MaintenanceGate to drain and clear queue timers
    try {
      this.maintenanceGate.reset();
    } catch {
      // ignore
    }

    // 4. Checkpoint and close database driver
    try {
      await this.db.checkpoint();
      await this.db.close();
    } catch {
      // ignore
    }
  }
}
