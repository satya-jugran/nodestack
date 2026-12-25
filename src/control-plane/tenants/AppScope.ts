import * as fs from 'fs';
import {
  DomainEventTypes,
  ErrorCode,
  ResourceName,
  type RuntimeRole,
} from '@nodestackapp/contracts';
import { AppModel, type TenantModel } from './models/App';
import { AppError } from '../../kernel/errors/AppError';
import { generateId } from '../../kernel/id';
import { ExecutionContext } from '../../kernel/context/ExecutionContext';
import type { IEventRouter, IPipelineInterceptorChain, IPubSubBus } from '../../contracts/distributed';
import { ConfigService } from '../../kernel/config/ConfigService';
import { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import { MaintenanceGate } from '../../kernel/maintenance/MaintenanceGate';
import { EventBus } from '../../kernel/events/EventBus';
import { FtsService } from '../../modules/datastore/records/FtsService';
import { SchemaService } from '../../modules/datastore/schema/SchemaService';
import { TypeGenerator } from '../../modules/datastore/schema/TypeGenerator';
import { OpenApiGenerator } from '../../modules/datastore/schema/OpenApiGenerator';
import { RuleEngine } from '../../modules/datastore/rules/RuleEngine';
import { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import { AuthService } from '../../modules/iam/auth/AuthService';
import { UserService } from '../../modules/iam/auth/UserService';
import { IdentityService } from '../../modules/iam/auth/IdentityService';
import { ApiKeyService } from '../../modules/iam/auth/ApiKeyService';
import { ExternalOidcVerifier } from '../../modules/iam/auth/ExternalOidcVerifier';
import { FileStorageService } from '../../modules/storage/files/FileStorageService';
import { RealtimeService } from '../../modules/messaging/realtime/RealtimeService';
import { LogService } from '../../modules/observability/logger/LogService';
import { RecordService } from '../../modules/datastore/records/RecordService';
import { MockDataService } from '../../modules/datastore/records/MockDataService';
import { TemplateService } from '../templates/TemplateService';
import { AnalyticsService } from '../../modules/observability/analytics/AnalyticsService';
import { AuditLogService } from '../../modules/observability/audit/AuditLogService';
import { WebhookService } from '../../modules/messaging/webhooks/WebhookService';
import { FunctionService } from '../../modules/compute/functions/FunctionService';
import { FlowService } from '../../modules/workflows/flows/FlowService';
import { QueueService } from '../../modules/messaging/queue/QueueService';
import { CronService } from '../../modules/scheduler/cron/CronService';
import { AppRegistry } from './AppRegistry';
import { IDatabaseDriver } from '../../modules/datastore/database/drivers/IDatabaseDriver';
import { PostgresDriver } from '../../modules/datastore/database/drivers/PostgresDriver';
import { MssqlDriver } from '../../modules/datastore/database/drivers/MssqlDriver';
import { Container } from '../../kernel/di/Container';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { ILifecycleParticipant } from '../../kernel/di/IServiceModule';
import type { IMigrationContributor } from '../../contracts/datastore';
import type { ILeaseManager } from '../../contracts/distributed';
import { MigrationRunner } from '../../modules/datastore/database/migrations/MigrationRunner';
import type { IPolicyEvaluator } from '../../contracts/iam';
import { ModuleRegistry } from '../../bootstrap/ModuleRegistry';
import { KernelModule } from '../../bootstrap/modules/KernelModule';
import { createBuiltInTenantModules } from '../../bootstrap/modules/tenantModules';
import {
  TenantContainerBuilder,
  type TenantConfigurator,
} from './TenantContainerBuilder';
import type { TenantRuntimeContext } from './TenantContext';

export interface AppScopeRuntimeOptions {
  readonly rootContainer?: Container;
  readonly moduleRegistry?: ModuleRegistry;
  readonly role?: RuntimeRole;
  readonly tenantConfigurators?: readonly TenantConfigurator[];
}

export class AppScope {
  public app: AppModel;
  public readonly container: Container;
  public readonly tenantContext: TenantRuntimeContext;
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
  public readonly users: UserService;
  public readonly apiKeys: ApiKeyService;
  public readonly identities: IdentityService;
  public externalAuth?: ExternalOidcVerifier;
  public readonly files: FileStorageService;
  public readonly realtime: RealtimeService;
  public readonly logs: LogService;
  public readonly records: RecordService;
  public readonly mockData: MockDataService;
  public readonly templates: TemplateService;
  public readonly analytics: AnalyticsService;
  public readonly auditLogs: AuditLogService;
  public readonly webhooks: WebhookService;
  public readonly functions: FunctionService;
  public readonly queue: QueueService;
  public readonly flows: FlowService;
  public readonly cron: CronService;
  private initPromise?: Promise<void>;
  private ownsRootContainer = false;
  private standaloneRoot?: Container;
  private readonly restorePubSubOrigin = generateId('evt');
  private backupRestoreUnsubscribe?: () => Promise<void> | void;

  public get policyEvaluator(): IPolicyEvaluator {
    return this.container.get<IPolicyEvaluator>(TOKENS.PolicyEvaluator);
  }

  constructor(
    app: TenantModel,
    config: ConfigService,
    db: DatabaseService,
    registry?: AppRegistry,
    runtimeOptions: AppScopeRuntimeOptions = {}
  ) {
    this.app = app;
    this.config = config;
    this.db = db;

    const role: RuntimeRole = runtimeOptions.role ?? 'all-in-one';
    let rootContainer = runtimeOptions.rootContainer;
    let moduleRegistry = runtimeOptions.moduleRegistry;

    if (!rootContainer) {
      this.ownsRootContainer = true;
      rootContainer = new Container(undefined, 'standalone-host');
      rootContainer.bindInstance(TOKENS.ConfigService, config);
      if (registry) {
        rootContainer.bindInstance(TOKENS.AppRegistry, registry);
      }
      const kernelMod = new KernelModule();
      kernelMod.registerHost(rootContainer, role);
      this.standaloneRoot = rootContainer;
    }

    if (!moduleRegistry) {
      moduleRegistry = new ModuleRegistry(createBuiltInTenantModules());
    }

    const built = TenantContainerBuilder.build({
      rootContainer,
      app,
      config,
      db,
      moduleRegistry,
      role,
      registry,
      tenantConfigurators: runtimeOptions.tenantConfigurators,
    });

    this.container = built.container;
    this.tenantContext = built.context;

    // Resolve all tenant services cleanly through the hierarchical child DI container (zero setter-injection)
    this.maintenanceGate = this.container.get<MaintenanceGate>(TOKENS.MaintenanceGate);
    this.eventBus = this.container.get<EventBus>(TOKENS.EventBus);
    this.fts = this.container.get<FtsService>(TOKENS.FtsService);
    this.schema = this.container.get<SchemaService>(TOKENS.SchemaService);
    this.ruleEngine = this.container.get<RuleEngine>(TOKENS.RuleEngine);
    this.authz = this.container.get<AuthorizationService>(TOKENS.AuthorizationService);
    this.files = this.container.get<FileStorageService>(TOKENS.FileStorageService);
    this.logs = this.container.get<LogService>(TOKENS.LogService);
    this.realtime = this.container.get<RealtimeService>(TOKENS.RealtimeService);
    this.users = this.container.get<UserService>(TOKENS.UserService);
    this.identities = this.container.get<IdentityService>(TOKENS.IdentityService);
    this.apiKeys = this.container.get<ApiKeyService>(TOKENS.ApiKeyService);
    this.auth = this.container.get<AuthService>(TOKENS.AuthService);
    this.typegen = this.container.get<TypeGenerator>(TOKENS.TypeGenerator);
    this.openapi = this.container.get<OpenApiGenerator>(TOKENS.OpenApiGenerator);
    this.records = this.container.get<RecordService>(TOKENS.RecordService);
    this.mockData = this.container.get<MockDataService>(TOKENS.MockDataService);
    this.analytics = this.container.get<AnalyticsService>(TOKENS.AnalyticsService);
    this.auditLogs = this.container.get<AuditLogService>(TOKENS.AuditLogService);
    this.webhooks = this.container.get<WebhookService>(TOKENS.WebhookService);
    this.functions = this.container.get<FunctionService>(TOKENS.FunctionService);
    this.queue = this.container.get<QueueService>(TOKENS.QueueService);
    this.flows = this.container.get<FlowService>(TOKENS.FlowService);
    this.cron = this.container.get<CronService>(TOKENS.CronService);
    this.templates = this.container.get<TemplateService>(TOKENS.TemplateService);

    this.externalAuth = this.createExternalAuthVerifier(app);
    this.tenantContext.setExternalAuth(this.externalAuth);

    // Resync queues, cron, flow queues, policies, and IAM caches after a backup restore / demo reset
    this.eventBus.on('backup:restore', async (payload) => {
      await this.reconcileAfterRestore(true);
      await this.publishDomainEvent(DomainEventTypes.BACKUP_RESTORED, 'backup/restore', payload);
    });

    // Bridge synchronous pre-mutation pipeline interceptors (can mutate payload or cancel writes)
    const runPreMutationInterceptor = async (operation: string, ctx: any) => {
      const interceptors = this.container.tryGet<IPipelineInterceptorChain>(TOKENS.PipelineInterceptors);
      if (!interceptors) return;
      const target = typeof ctx?.collection === 'string' ? ctx.collection : ctx?.collection?.name || '*';
      const result = await interceptors.execute(operation, target, ctx);
      if (result.isCanceled) {
        throw new AppError(
          result.cancelReason || `Operation '${operation}' rejected by pipeline interceptor`,
          400,
          undefined,
          ErrorCode.VALIDATION_ERROR
        );
      }
    };

    this.eventBus.onRecordBeforeCreate(async (ctx) => {
      await runPreMutationInterceptor('record:beforeCreate', ctx);
    });
    this.eventBus.onRecordBeforeUpdate(async (ctx) => {
      await runPreMutationInterceptor('record:beforeUpdate', ctx);
    });
    this.eventBus.onRecordBeforeDelete(async (ctx) => {
      await runPreMutationInterceptor('record:beforeDelete', ctx);
    });

    // Bridge asynchronous CloudEvents 1.0 domain events onto IEventRouter
    this.eventBus.onRecordAfterCreate(async (ctx) => {
      await this.publishDomainEvent(
        DomainEventTypes.RECORD_CREATED,
        `collection/${ctx.collection}`,
        { collection: ctx.collection, record: ctx.record },
        ctx.auth?.id
      );
    });
    this.eventBus.onRecordAfterUpdate(async (ctx) => {
      await this.publishDomainEvent(
        DomainEventTypes.RECORD_UPDATED,
        `collection/${ctx.collection}`,
        { collection: ctx.collection, record: ctx.record },
        ctx.auth?.id
      );
    });
    this.eventBus.onRecordAfterDelete(async (ctx) => {
      await this.publishDomainEvent(
        DomainEventTypes.RECORD_DELETED,
        `collection/${ctx.collection}`,
        { collection: ctx.collection, record: ctx.record },
        ctx.auth?.id
      );
    });

    // Wire up audit logs listeners for this app
    this.eventBus.onRecordAfterCreate(async (ctx) => {
      await this.auditLogs.handleRecordEvent('create', ctx);
    });
    this.eventBus.onRecordAfterUpdate(async (ctx) => {
      await this.auditLogs.handleRecordEvent('update', ctx);
    });
    this.eventBus.onRecordAfterDelete(async (ctx) => {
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

  private async publishDomainEvent<T>(
    type: string,
    resourcePath: string,
    data: T,
    actorId?: string
  ): Promise<void> {
    const router = this.container.tryGet<IEventRouter>(TOKENS.EventRouter);
    if (!router) return;
    const execCtx = ExecutionContext.current();
    const tenantName = this.app.name || 'default';
    const region = this.app.region || 'local';
    let source: string;
    try {
      source = ResourceName.create({
        service: 'datastore',
        region,
        tenant: tenantName,
        resource: resourcePath,
      }).toString();
    } catch {
      source = `nrn:ns:datastore:${region}:${tenantName}:resource/unknown`;
    }
    try {
      await router.publish({
        specversion: '1.0',
        id: generateId('evt'),
        source,
        type,
        tenantId: tenantName,
        region,
        time: new Date().toISOString(),
        ...(execCtx?.traceId ? { traceId: execCtx.traceId } : {}),
        ...(actorId || execCtx?.actorId ? { actorId: actorId || execCtx?.actorId } : {}),
        data,
      });
    } catch {
      // non-fatal event fan-out
    }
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
    this.tenantContext.setApp(updatedApp);
    this.externalAuth?.dispose();
    this.externalAuth = this.createExternalAuthVerifier(updatedApp);
    this.tenantContext.setExternalAuth(this.externalAuth);

    if (prevAuthMode !== nextAuthMode || prevOidcJson !== nextOidcJson) {
      this.users.invalidateCache();
      this.identities.clearCache();
      this.realtime.revokeClientsByIdentity({ authProvider: 'external_oidc' });
    }
  }

  public async init(force = false): Promise<void> {
    if (!this.initPromise || force) {
      this.initPromise = this.doInit().catch((err) => {
        this.initPromise = undefined;
        throw err;
      });
    }
    return this.initPromise;
  }

  public async ensureInitialized(): Promise<void> {
    return this.init();
  }

  private async doInit(): Promise<void> {
    const appDir = this.config.getAppDir(this.app.name);
    const appStorageDir = this.config.getAppStorageDir(this.app.name);
    await fs.promises.mkdir(appDir, { recursive: true });
    await fs.promises.mkdir(appStorageDir, { recursive: true });

    const migrationContributors = this.container.getAll<IMigrationContributor>(
      MULTI_TOKENS.MigrationContributor
    );
    const leaseManager = this.container.tryGet<ILeaseManager>(TOKENS.LeaseManager);
    if (migrationContributors.length > 0 && typeof this.db.setMigrationRunner === 'function') {
      this.db.setMigrationRunner(
        new MigrationRunner(migrationContributors, { leaseManager }),
        this.app.name
      );
    }

    let switchedDriver = false;
    if (this.app.name !== 'default' && this.db.getRootDriver()?.withSchema) {
      const cleanSchema = `app_${this.app.name.replace(/[^a-zA-Z0-9_]/g, '_')}`;
      const currentSchema = (this.db.getRootDriver() as any).getSchemaName?.();
      if (currentSchema && currentSchema !== cleanSchema) {
        const schemaDriver = await this.db.getRootDriver().withSchema(this.app.name);
        await this.db.switchDriver(schemaDriver);
        switchedDriver = true;
      }
    }
    if (!switchedDriver) {
      await this.db.init();
    }
    this.fts.refreshDriver();
    this.cron?.onDriverSwitched(this.db);
    this.authz.clearCache();
    this.users.invalidateCache();
    this.identities.clearCache();
    await this.authz.init();
    await this.auth.init();
    await this.users.ensureSystemCollection();
    await this.functions.init();
    await this.queue.init();
    await this.flows.init();
    this.realtime.init();
    await this.webhooks.init();
    await this.logs.init(true);
    const cols = await this.schema.getAllCollections();
    await this.fts.syncAll(cols);

    // Initialize tenant-scoped custom lifecycle participants contributed by modules
    const participants = this.container.getAllOwn<ILifecycleParticipant>(MULTI_TOKENS.LifecycleParticipant);
    for (const participant of participants) {
      if (participant?.init) {
        await participant.init();
      }
    }

    // Subscribe to cross-node backup restore cache invalidations over PubSubBus
    if (!this.backupRestoreUnsubscribe) {
      const pubSub = this.container.tryGet<IPubSubBus>(TOKENS.PubSubBus);
      if (pubSub) {
        try {
          this.backupRestoreUnsubscribe = await pubSub.subscribe<{
            tenant?: string;
            origin?: string;
          }>('nodestack:backup:restore', async (msg) => {
            if (!msg || msg.origin === this.restorePubSubOrigin) return;
            if (msg.tenant && msg.tenant !== this.app.name) return;
            await this.reconcileAfterRestore(false);
          });
        } catch {
          // non-fatal if pubsub is unavailable during standalone init
        }
      }
    }
  }

  /**
   * Flushes in-memory IAM/authz/user/identity caches and resyncs queue/flow/cron state
   * after a local backup restore (`broadcast = true`) or a remote node restore notification.
   */
  public async reconcileAfterRestore(broadcast = false): Promise<void> {
    try {
      this.authz.clearCache();
      this.users.invalidateCache();
      this.identities.clearCache();
      this.apiKeys.clearCache();
      if (broadcast) {
        await this.users.ensureSystemCollection();
        await this.flows.initTables();
        await this.queue.resetAfterRestore();
        await this.flows.syncAllFlowQueues();
        await this.cron.resetAfterRestore();
      }
    } catch (err: any) {
      console.warn(`[AppScope] Failed to reconcile after backup:restore: ${err.message}`);
    }

    if (broadcast) {
      const pubSub = this.container.tryGet<IPubSubBus>(TOKENS.PubSubBus);
      if (pubSub) {
        try {
          await pubSub.publish('nodestack:backup:restore', {
            tenant: this.app.name,
            origin: this.restorePubSubOrigin,
            timestamp: new Date().toISOString(),
          });
        } catch {
          // non-fatal
        }
      }
    }
  }

  public static create(
    app: AppModel,
    config: ConfigService,
    registry?: AppRegistry,
    customDriver?: IDatabaseDriver,
    driverFactory?: (app: AppModel, defaultDbPath: string) => IDatabaseDriver,
    runtimeOptions?: AppScopeRuntimeOptions
  ): AppScope {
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
      db = new DatabaseService(config, undefined, appDbPath);
    }

    return new AppScope(app, config, db, registry, runtimeOptions);
  }

  private _isClosed = false;
  private participantsStarted = false;
  private onCloseHandlers: Array<() => void> = [];

  public get isClosed(): boolean {
    return this._isClosed;
  }

  /**
   * Starts tenant-scoped `MULTI_TOKENS.LifecycleParticipant`s idempotently.
   * Invoked by `NodeStack.start()` for startup tenants and `AppManager.create()` for runtime-created tenants.
   */
  public async startParticipants(): Promise<void> {
    if (this.participantsStarted || this._isClosed) return;
    this.participantsStarted = true;
    try {
      const participants = this.container.getAllOwn<ILifecycleParticipant>(MULTI_TOKENS.LifecycleParticipant);
      for (const participant of participants) {
        if (participant?.start) {
          await participant.start();
        }
      }
    } catch (err) {
      this.participantsStarted = false;
      throw err;
    }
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

    // 0.1 Unsubscribe cross-node backup restore listener
    if (this.backupRestoreUnsubscribe) {
      try {
        await this.backupRestoreUnsubscribe();
      } catch {
        // ignore
      }
      this.backupRestoreUnsubscribe = undefined;
    }

    // 0.2 Stop tenant-scoped lifecycle participants in reverse registration order
    try {
      const participants = this.container.getAllOwn<ILifecycleParticipant>(MULTI_TOKENS.LifecycleParticipant);
      for (let i = participants.length - 1; i >= 0; i--) {
        try {
          await participants[i]?.stop?.();
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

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
      await this.auth.dispose();
      await this.authz.dispose();
    } catch {
      // ignore
    }

    try {
      this.externalAuth?.dispose();
      this.externalAuth = undefined;
      this.tenantContext.setExternalAuth(undefined);
      this.users.invalidateCache();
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

    // 3.5 Dispose child DI container (disposes custom lifecycle participants & tracked instances in LIFO order;
    // DatabaseService.dispose() checkpoints SQLite WAL while still open and closes the driver cleanly once)
    try {
      await this.container.dispose();
    } catch {
      // ignore
    }

    if (this.ownsRootContainer && this.standaloneRoot) {
      try {
        await this.standaloneRoot.dispose();
      } catch {
        // ignore
      }
    }

    // 4. Fallback guard: if the database driver is still open, checkpoint and close it once
    try {
      if (this.db.getDriver().isOpen()) {
        await this.db.checkpoint();
        await this.db.close();
      }
    } catch {
      // ignore
    }
  }
}

export { AppScope as TenantRuntime };
