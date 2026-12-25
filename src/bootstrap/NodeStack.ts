import chalk from 'chalk';
import { FastifyInstance, RouteHandlerMethod } from 'fastify';
import type { RuntimeRole } from '@nodestackapp/contracts';
import { Container } from '../kernel/di/Container';
import { MULTI_TOKENS, TOKENS } from '../kernel/di/Tokens';
import type { ILifecycleParticipant, IServiceModule } from '../kernel/di/IServiceModule';
import { AppError } from '../kernel/errors/AppError';
import { ConfigService, NodeStackConfigOptions } from '../kernel/config/ConfigService';
import { DatabaseService } from '../modules/datastore/database/DatabaseService';
import { SchemaService } from '../modules/datastore/schema/SchemaService';
import { SchemaInferenceService } from '../modules/datastore/schema/SchemaInferenceService';
import { TypeGenerator } from '../modules/datastore/schema/TypeGenerator';
import { OpenApiGenerator } from '../modules/datastore/schema/OpenApiGenerator';
import { DocsService } from '../gateway/admin/DocsService';
import { AuthService } from '../modules/iam/auth/AuthService';
import { UserService } from '../modules/iam/auth/UserService';
import { IdentityService } from '../modules/iam/auth/IdentityService';
import { ApiKeyService } from '../modules/iam/auth/ApiKeyService';
import { AuthorizationService } from '../modules/iam/authz/AuthorizationService';
import { PolicyController } from '../gateway/http/controllers/PolicyController';
import { RecordService } from '../modules/datastore/records/RecordService';
import { FtsService } from '../modules/datastore/records/FtsService';
import { MockDataService } from '../modules/datastore/records/MockDataService';
import { FileStorageService } from '../modules/storage/files/FileStorageService';
import { RealtimeService } from '../modules/messaging/realtime/RealtimeService';
import { LogService } from '../modules/observability/logger/LogService';
import { EventBus } from '../kernel/events/EventBus';
import { HttpGateway } from '../gateway/HttpGateway';
import { AdminUIService } from '../gateway/admin/AdminUIService';
import { AuthMiddleware } from '../gateway/http/middleware/AuthMiddleware';
import { ChaosMiddleware } from '../gateway/http/middleware/ChaosMiddleware';
import { AuthController } from '../gateway/http/controllers/AuthController';
import { IamUserController } from '../gateway/http/controllers/IamUserController';
import { ApiKeyController } from '../gateway/http/controllers/ApiKeyController';
import { CollectionController } from '../gateway/http/controllers/CollectionController';
import { RecordController } from '../gateway/http/controllers/RecordController';
import { FileController } from '../gateway/http/controllers/FileController';
import { RealtimeController } from '../gateway/http/controllers/RealtimeController';
import { LogController } from '../gateway/http/controllers/LogController';
import { HealthController } from '../gateway/http/controllers/HealthController';
import { AnalyticsController } from '../gateway/http/controllers/AnalyticsController';
import { AnalyticsService } from '../modules/observability/analytics/AnalyticsService';
import { TemplateService } from '../control-plane/templates/TemplateService';
import { TemplateController } from '../gateway/http/controllers/TemplateController';
import { SnapshotService } from '../modules/datastore/snapshots/SnapshotService';
import { SnapshotController } from '../gateway/http/controllers/SnapshotController';
import { AuditLogService } from '../modules/observability/audit/AuditLogService';
import { AuditLogController } from '../gateway/http/controllers/AuditLogController';
import { WebhookService } from '../modules/messaging/webhooks/WebhookService';
import { WebhookController } from '../gateway/http/controllers/WebhookController';
import { FunctionService } from '../modules/compute/functions/FunctionService';
import { FunctionController } from '../gateway/http/controllers/FunctionController';
import { FlowService } from '../modules/workflows/flows/FlowService';
import { FlowController } from '../gateway/http/controllers/FlowController';
import { QueueService } from '../modules/messaging/queue/QueueService';
import { QueueController } from '../gateway/http/controllers/QueueController';
import { CronService } from '../modules/scheduler/cron/CronService';
import { CronController } from '../gateway/http/controllers/CronController';
import { DatabaseConfigService } from '../modules/datastore/database/config/DatabaseConfigService';
import { DatabaseController } from '../gateway/http/controllers/DatabaseController';
import { BackupService } from '../modules/backups/BackupService';
import { DriverRegistry } from '../modules/datastore/database/drivers/DriverRegistry';
import { AppRegistry } from '../control-plane/tenants/AppRegistry';
import { AppManager, DatabaseDriverFactory } from '../control-plane/tenants/AppManager';
import { AppScope } from '../control-plane/tenants/AppScope';
import { AppController } from '../gateway/http/controllers/AppController';
import { AppResolutionMiddleware } from '../gateway/http/middleware/AppResolutionMiddleware';
import { MaintenanceGate } from '../kernel/maintenance/MaintenanceGate';
import { PluginManager } from '../control-plane/plugins/PluginManager';
import { INodeStackPlugin, NodeStackPlugin } from '../control-plane/plugins/types';
import {
  HookHandler,
  RecordBeforeEventContext,
  RecordAfterEventContext,
  ServeEventContext,
} from '../kernel/events/types';
import { IDatabaseDriver } from '../modules/datastore/database/drivers/IDatabaseDriver';
import { ModuleRegistry } from './ModuleRegistry';
import { createBuiltInModules } from './modules';
import type { TenantConfigurator } from '../control-plane/tenants/TenantContainerBuilder';
import { DemoProvisioner } from '../control-plane/templates/DemoProvisioner';
import type { QuotaLimitsConfig } from '../control-plane/quotas/ConfigQuotaEnforcer';
import type { IPermissionContributor } from '../contracts/iam';
import type { PermissionCatalogRegistry } from '../modules/iam/PermissionCatalogRegistry';

const VALID_RUNTIME_ROLES: readonly RuntimeRole[] = [
  'all-in-one',
  'control-plane',
  'api-gateway',
  'worker',
  'scheduler',
];

function resolveRuntimeRole(explicit?: RuntimeRole): RuntimeRole {
  const candidate = String(explicit || process.env.NODESTACK_ROLE || 'all-in-one').trim().toLowerCase();
  if (!VALID_RUNTIME_ROLES.includes(candidate as RuntimeRole)) {
    throw new AppError(
      `Invalid RuntimeRole '${candidate}'. Must be one of: ${VALID_RUNTIME_ROLES.join(', ')}`,
      400
    );
  }
  return candidate as RuntimeRole;
}

export interface NodeStackOptions extends NodeStackConfigOptions {
  customDriver?: IDatabaseDriver;
  systemDriver?: IDatabaseDriver;
  driverFactory?: DatabaseDriverFactory;
  role?: RuntimeRole;
  /** Opt-in to deprecated transitional unversioned `/api/*` routes (defaults to `false`; v3 serves `/api/v1/*` exclusively). */
  enableTransitionalLegacyRoutes?: boolean;
  quotaLimits?: QuotaLimitsConfig;
  modules?: readonly IServiceModule[];
  configureHost?: (root: Container) => void;
  configureTenant?: TenantConfigurator;
}

export class NodeStack {
  public readonly role: RuntimeRole;
  public readonly container: Container;
  public readonly moduleRegistry: ModuleRegistry;
  public readonly config: ConfigService;
  public readonly maintenanceGate: MaintenanceGate;
  public readonly eventBus: EventBus;
  public readonly db: DatabaseService;
  public readonly schema: SchemaService;
  public readonly records: RecordService;
  public readonly mockData: MockDataService;
  public readonly templates: TemplateService;
  public readonly auth: AuthService;
  public readonly users: UserService;
  public readonly identities: IdentityService;
  public readonly authz: AuthorizationService;
  public readonly policyController: PolicyController;
  public readonly iamUserController: IamUserController;
  public readonly apiKeys: ApiKeyService;
  public readonly apiKeyController: ApiKeyController;
  public readonly snapshots: SnapshotService;
  public readonly files: FileStorageService;
  public readonly realtime: RealtimeService;
  public readonly logs: LogService;
  public readonly analytics: AnalyticsService;
  public readonly schemaInference: SchemaInferenceService;
  public readonly typegen: TypeGenerator;
  public readonly openapi: OpenApiGenerator;
  public readonly docs: DocsService;
  public readonly adminUi: AdminUIService;
  public readonly chaos: ChaosMiddleware;
  public readonly authMiddleware: AuthMiddleware;
  public readonly server: HttpGateway;
  public readonly pluginManager: PluginManager;
  public get plugins(): PluginManager {
    return this.pluginManager;
  }
  public readonly auditLogs: AuditLogService;
  public readonly fts: FtsService;
  public readonly webhooks: WebhookService;
  public readonly functions: FunctionService;
  public readonly functionController: FunctionController;
  public readonly queue: QueueService;
  public readonly queueController: QueueController;
  public readonly flows: FlowService;
  public readonly flowController: FlowController;
  public readonly cron: CronService;
  public readonly cronController: CronController;
  public readonly registry: AppRegistry;
  public readonly apps: AppManager;
  public readonly defaultApp: AppScope;
  public readonly appController: AppController;
  public readonly appResolution: AppResolutionMiddleware;
  public readonly driverRegistry: DriverRegistry;
  public readonly databaseConfig: DatabaseConfigService;
  public readonly databaseController: DatabaseController;
  public readonly backups: BackupService;
  private readonly tenantConfigurators: TenantConfigurator[] = [];
  private initStarted = false;
  private initPromise?: Promise<void>;

  public static async create(options: NodeStackOptions = {}): Promise<NodeStack> {
    const app = new NodeStack(options);
    await app.init();
    return app;
  }

  constructor(options: NodeStackOptions = {}) {
    this.role = resolveRuntimeRole(options.role);
    this.container = new Container(undefined, 'host');

    // 1. Config Service & Built-in + Custom Service Modules
    this.config = new ConfigService(options);
    this.container.bindInstance(TOKENS.ConfigService, this.config);
    if (options.secretVault) {
      this.container.bindInstance(TOKENS.SecretVault, options.secretVault);
    }

    this.moduleRegistry = new ModuleRegistry(
      createBuiltInModules({
        kernel: { quotaLimits: options.quotaLimits },
        controlPlane: { systemDriver: options.systemDriver },
      })
    );
    if (options.modules && options.modules.length > 0) {
      this.moduleRegistry.registerMany(options.modules);
    }

    // Register all host-level kernel, control-plane, and custom module bindings
    this.moduleRegistry.registerHost(this.container, this.role);

    // Apply caller-supplied host container overrides before control-plane / default scope resolution
    if (options.configureHost) {
      options.configureHost(this.container);
    }
    if (options.configureTenant) {
      this.tenantConfigurators.push(options.configureTenant);
    }

    // 1.1 Resolve Host Infrastructure & Control-Plane Services from root container
    this.driverRegistry = this.container.get<DriverRegistry>(TOKENS.DriverRegistry);
    this.registry = this.container.get<AppRegistry>(TOKENS.AppRegistry);
    this.databaseConfig = this.container.get<DatabaseConfigService>(TOKENS.DatabaseConfigService);

    const demoProvisioner = new DemoProvisioner(this.registry);
    this.container.bindInstance(TOKENS.DemoProvisioner, demoProvisioner);

    this.apps = new AppManager(
      this.registry,
      this.config,
      options.customDriver,
      options.driverFactory,
      {
        rootContainer: this.container,
        moduleRegistry: this.moduleRegistry,
        role: this.role,
        tenantConfigurators: this.tenantConfigurators,
      },
      demoProvisioner
    );
    this.container.bindInstance(TOKENS.AppManager, this.apps);
    this.backups = this.container.get<BackupService>(TOKENS.BackupService);

    // 1.3 Prepare Default App Scope in memory via TenantContainerBuilder (zero DB I/O until init()/start())
    this.defaultApp = this.apps.prepareDefaultScope();

    // 1.5 Bind default-tenant facades onto root container for host-level controllers & plugin sandbox lookups
    this.maintenanceGate = this.defaultApp.maintenanceGate;
    this.container.bindInstance(TOKENS.MaintenanceGate, this.maintenanceGate);

    this.db = this.defaultApp.db;
    this.container.bindInstance(TOKENS.DatabaseService, this.db);

    this.eventBus = this.defaultApp.eventBus;
    this.container.bindInstance(TOKENS.EventBus, this.eventBus);

    this.fts = this.defaultApp.fts;
    this.container.bindInstance(TOKENS.FtsService, this.fts);

    this.schema = this.defaultApp.schema;
    this.container.bindInstance(TOKENS.SchemaService, this.schema);

    this.typegen = this.defaultApp.typegen;
    this.container.bindInstance(TOKENS.TypeGenerator, this.typegen);

    this.openapi = this.defaultApp.openapi;
    this.container.bindInstance(TOKENS.OpenApiGenerator, this.openapi);

    const ruleEngine = this.defaultApp.ruleEngine;
    this.container.bindInstance(TOKENS.RuleEngine, ruleEngine);

    this.auth = this.defaultApp.auth;
    this.users = this.defaultApp.users;
    this.identities = this.defaultApp.identities;
    this.container.bindInstance(TOKENS.AuthService, this.auth);
    this.container.bindInstance(TOKENS.UserService, this.users);
    this.container.bindInstance(TOKENS.IdentityService, this.identities);

    this.authz = this.defaultApp.authz;
    this.apiKeys = this.defaultApp.apiKeys;
    this.container.bindInstance(TOKENS.AuthorizationService, this.authz);
    this.container.bindFactory(TOKENS.PolicyEvaluator, () => this.defaultApp.policyEvaluator, false);
    this.container.bindInstance(TOKENS.ApiKeyService, this.apiKeys);

    this.files = this.defaultApp.files;
    this.container.bindInstance(TOKENS.FileStorageService, this.files);

    this.realtime = this.defaultApp.realtime;
    this.container.bindInstance(TOKENS.RealtimeService, this.realtime);

    this.logs = this.defaultApp.logs;
    this.container.bindInstance(TOKENS.LogService, this.logs);

    this.records = this.defaultApp.records;
    this.container.bindInstance(TOKENS.RecordService, this.records);

    this.mockData = this.defaultApp.mockData;
    this.container.bindInstance(TOKENS.MockDataService, this.mockData);

    this.templates = this.defaultApp.templates;
    this.container.bindInstance(TOKENS.TemplateService, this.templates);

    this.snapshots = this.defaultApp.snapshots;
    this.container.bindInstance(TOKENS.SnapshotService, this.snapshots);

    this.analytics = this.defaultApp.analytics;
    this.container.bindInstance(TOKENS.AnalyticsService, this.analytics);

    // Admin UI, Docs & Schema Inference Services
    this.adminUi = new AdminUIService();
    this.container.bindInstance(TOKENS.AdminUIService, this.adminUi);

    this.docs = new DocsService(this.openapi, this.config, this.apps);
    this.container.bindInstance(TOKENS.DocsService, this.docs);

    this.schemaInference = new SchemaInferenceService(this.db, this.schema, this.realtime);
    this.container.bindInstance(TOKENS.SchemaInferenceService, this.schemaInference);

    // Controllers & Middleware
    this.chaos = new ChaosMiddleware(this.config);
    this.container.bindInstance(TOKENS.ChaosMiddleware, this.chaos);

    this.policyController = new PolicyController(this.authz, this.apiKeys);
    this.iamUserController = new IamUserController(this.users, this.identities, this.auth);
    this.apiKeyController = new ApiKeyController(this.apiKeys);
    this.authMiddleware = new AuthMiddleware(this.auth, this.apiKeys, this.authz);
    this.container.bindInstance(TOKENS.AuthMiddleware, this.authMiddleware);
    const authCtrl = new AuthController(this.auth, this.files, this.apps);
    const collectionCtrl = new CollectionController(this.schema, this.schemaInference, this.files);
    const recordCtrl = new RecordController(this.records, this.schema, this.files, this.mockData);
    const fileCtrl = new FileController(this.files, this.schema, ruleEngine, this.db, this.authz);
    const realtimeCtrl = new RealtimeController(this.realtime, this.apps);
    const logCtrl = new LogController(this.logs, this.config);
    const healthCtrl = new HealthController(this.config, this.role);
    const analyticsCtrl = new AnalyticsController(this.analytics);
    const templateCtrl = new TemplateController(this.templates);
    this.container.bindInstance(TOKENS.TemplateController, templateCtrl);
    const snapshotCtrl = new SnapshotController(this.snapshots);
    this.container.bindInstance(TOKENS.SnapshotController, snapshotCtrl);

    this.auditLogs = this.defaultApp.auditLogs;
    this.container.bindInstance(TOKENS.AuditLogService, this.auditLogs);

    const auditLogCtrl = new AuditLogController(this.auditLogs);
    this.container.bindInstance(TOKENS.AuditLogController, auditLogCtrl);

    this.webhooks = this.defaultApp.webhooks;
    this.container.bindInstance(TOKENS.WebhookService, this.webhooks);

    const webhookCtrl = new WebhookController(this.webhooks);
    this.container.bindInstance(TOKENS.WebhookController, webhookCtrl);

    this.functions = this.defaultApp.functions;
    this.container.bindInstance(TOKENS.FunctionService, this.functions);

    this.functionController = new FunctionController(this.functions, this.auth, this.apiKeys);
    this.container.bindInstance(TOKENS.FunctionController, this.functionController);

    this.queue = this.defaultApp.queue;
    this.container.bindInstance(TOKENS.QueueService, this.queue);

    this.queueController = new QueueController(this.queue);
    this.container.bindInstance(TOKENS.QueueController, this.queueController);

    this.flows = this.defaultApp.flows;
    this.container.bindInstance(TOKENS.FlowService, this.flows);

    this.flowController = new FlowController(this.flows);
    this.container.bindInstance(TOKENS.FlowController, this.flowController);

    this.cron = this.defaultApp.cron;
    this.container.bindInstance(TOKENS.CronService, this.cron);

    this.cronController = new CronController(this.cron);
    this.container.bindInstance(TOKENS.CronController, this.cronController);

    this.appController = new AppController(this.apps);
    this.appResolution = new AppResolutionMiddleware(this.apps);

    this.databaseController = new DatabaseController(
      this.databaseConfig,
      this.apps,
      this.db,
      this.maintenanceGate,
      this.driverRegistry
    );
    this.container.bindInstance(TOKENS.DatabaseController, this.databaseController);

    // Versioned Control/Data Plane HTTP Gateway
    this.server = new HttpGateway({
      rootContainer: this.container,
      config: this.config,
      logService: this.logs,
      adminUiService: this.adminUi,
      docsService: this.docs,
      chaosMiddleware: this.chaos,
      maintenanceGate: this.maintenanceGate,
      appManager: this.apps,
      appResolutionMiddleware: this.appResolution,
      role: this.role,
      enableTransitionalLegacyRoutes: options.enableTransitionalLegacyRoutes,
      controllers: {
        authMiddleware: this.authMiddleware,
        authController: authCtrl,
        iamUserController: this.iamUserController,
        policyController: this.policyController,
        apiKeyController: this.apiKeyController,
        collectionController: collectionCtrl,
        recordController: recordCtrl,
        fileController: fileCtrl,
        realtimeController: realtimeCtrl,
        logController: logCtrl,
        healthController: healthCtrl,
        analyticsController: analyticsCtrl,
        templateController: templateCtrl,
        snapshotController: snapshotCtrl,
        auditLogController: auditLogCtrl,
        webhookController: webhookCtrl,
        functionController: this.functionController,
        flowController: this.flowController,
        queueController: this.queueController,
        cronController: this.cronController,
        databaseController: this.databaseController,
        appController: this.appController,
        typeGenerator: this.typegen,
      },
    });
    this.container.bindInstance(TOKENS.HttpServer, this.server);

    // Plugin Manager (blocks CORE_TOKEN_KEYS unconditionally in bindService even before lockTokens())
    this.pluginManager = new PluginManager(this, this.container);
    this.container.bindInstance(TOKENS.PluginRegistry, this.pluginManager);
  }

  private assertConfigurable(operation: string): void {
    if (this.initStarted) {
      throw new AppError(
        `Cannot call ${operation}() after NodeStack.init() has started and core tokens are sealed.`,
        400
      );
    }
  }

  /**
   * Customize host-level DI bindings (e.g. `ILeaseManager`, `ICacheStore`, `IPubSubBus`, `IQuotaEnforcer`)
   * prior to `init()`. Throws after `init()` has started.
   */
  public configureHost(configure: (root: Container) => void): this {
    this.assertConfigurable('configureHost');
    configure(this.container);
    return this;
  }

  /**
   * Customize or decorate per-tenant DI bindings (e.g. `tenant.decorate(TOKENS.PolicyEvaluator, ...)`)
   * prior to `init()`. Applied to all prepared and future tenant runtimes.
   */
  public configureTenant(configure: TenantConfigurator): this {
    this.assertConfigurable('configureTenant');
    this.tenantConfigurators.push(configure);
    for (const scope of this.apps.getCachedScopes()) {
      configure(scope.container, scope.app);
    }
    return this;
  }

  /**
   * Register a custom `IServiceModule` prior to `init()`.
   * Runs `registerHost()` on the root container and `registerTenant()` on all prepared and future tenants.
   */
  public useModule(module: IServiceModule): this {
    this.assertConfigurable('useModule');
    this.moduleRegistry.register(module);
    module.registerHost?.(this.container, this.role);
    for (const scope of this.apps.getCachedScopes()) {
      module.registerTenant?.(scope.container, this.role);
      const catalog = scope.container.tryGet<PermissionCatalogRegistry>(TOKENS.PermissionCatalogRegistry);
      if (catalog) {
        for (const contributor of scope.container.getAll<IPermissionContributor>(MULTI_TOKENS.PermissionContributor)) {
          catalog.register(contributor);
        }
      }
    }
    return this;
  }

  public shouldRunHttpServer(): boolean {
    return this.role === 'all-in-one' || this.role === 'api-gateway' || this.role === 'control-plane';
  }

  public shouldRunWorkers(): boolean {
    return this.role === 'all-in-one' || this.role === 'worker';
  }

  public shouldRunScheduler(): boolean {
    return this.role === 'all-in-one' || this.role === 'scheduler';
  }

  /**
   * Explicitly seals core DI tokens, initializes system registry, databases,
   * default tenant scope, host lifecycle participants, and plugins.
   * Idempotent: safe to call multiple times or concurrently.
   */
  public async init(): Promise<void> {
    if (!this.initPromise) {
      this.initStarted = true;
      this.initPromise = this.doInit().catch((err) => {
        this.initPromise = undefined;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    // 0.0 Mount any custom MULTI_TOKENS.RouteRegistrar contributions added via useModule()/configureHost()
    this.server.mountRouteRegistrars();

    // 0. Seal all Core Service TOKENS before initializing persistence or untrusted plugins
    const coreTokens = Object.values(TOKENS);
    this.container.lockTokens(coreTokens);
    for (const scope of this.apps.getCachedScopes()) {
      scope.container.lockTokens(coreTokens);
    }

    // 0.1 Ensure system registry & database config tables are initialized
    await this.registry.init();
    await this.databaseConfig.init();

    // 0.2 Restore any configured non-SQLite database drivers
    await this.loadActiveDatabaseDriver();

    // 0.3 Ensure default app scope has completed initialization (migrations, FTS, services)
    if (!this.defaultApp.db.isDatabaseLocked()) {
      await this.apps.init();
    }

    // 0.4 Initialize host-scoped custom lifecycle participants
    const hostParticipants = this.container.getAllOwn<ILifecycleParticipant>(MULTI_TOKENS.LifecycleParticipant);
    for (const participant of hostParticipants) {
      if (participant?.init) {
        await participant.init();
      }
    }

    // 0.5 Initialize plugin settings and auto-enabled plugins
    await this.pluginManager.init();
  }

  // --- Formal Plugin Architecture (app.use) ---
  public use(plugin: NodeStackPlugin): this {
    this.pluginManager.use(plugin);
    return this;
  }

  public async initPlugins(): Promise<void> {
    await this.pluginManager.ensureInitialized();
  }

  public hasPlugin(name: string, db?: DatabaseService): boolean {
    return this.pluginManager.hasPlugin(name, db);
  }

  public getPlugin<T extends INodeStackPlugin = INodeStackPlugin>(name: string): T | undefined {
    return this.pluginManager.getPlugin<T>(name);
  }

  // --- Type & OpenAPI Generation ---
  public async generateTypes(): Promise<string> {
    return this.typegen.generate();
  }

  public async generateOpenApi(): Promise<Record<string, any>> {
    return this.openapi.generate({
      title: `${this.config?.appName || 'NodeStack'} API`,
    });
  }

  public async generateOpenApiJson(pretty = true): Promise<string> {
    return this.openapi.generateJson(pretty, {
      title: `${this.config?.appName || 'NodeStack'} API`,
    });
  }

  // --- Router for custom developer endpoints ---
  public get router(): {
    get: (path: string, handler: RouteHandlerMethod) => void;
    post: (path: string, handler: RouteHandlerMethod) => void;
    patch: (path: string, handler: RouteHandlerMethod) => void;
    delete: (path: string, handler: RouteHandlerMethod) => void;
    raw: FastifyInstance;
  } {
    return {
      get: (path: string, handler: RouteHandlerMethod) => this.server.app.get(path, handler),
      post: (path: string, handler: RouteHandlerMethod) => this.server.app.post(path, handler),
      patch: (path: string, handler: RouteHandlerMethod) => this.server.app.patch(path, handler),
      delete: (path: string, handler: RouteHandlerMethod) => this.server.app.delete(path, handler),
      raw: this.server.app,
    };
  }

  // --- Lifecycle Hooks Registration ---
  public onRecordBeforeCreate(
    collectionOrHandler: string | HookHandler<RecordBeforeEventContext>,
    handler?: HookHandler<RecordBeforeEventContext>
  ): this {
    this.eventBus.onRecordBeforeCreate(collectionOrHandler, handler);
    return this;
  }

  public onRecordAfterCreate(
    collectionOrHandler: string | HookHandler<RecordAfterEventContext>,
    handler?: HookHandler<RecordAfterEventContext>
  ): this {
    this.eventBus.onRecordAfterCreate(collectionOrHandler, handler);
    return this;
  }

  public onRecordBeforeUpdate(
    collectionOrHandler: string | HookHandler<RecordBeforeEventContext>,
    handler?: HookHandler<RecordBeforeEventContext>
  ): this {
    this.eventBus.onRecordBeforeUpdate(collectionOrHandler, handler);
    return this;
  }

  public onRecordAfterUpdate(
    collectionOrHandler: string | HookHandler<RecordAfterEventContext>,
    handler?: HookHandler<RecordAfterEventContext>
  ): this {
    this.eventBus.onRecordAfterUpdate(collectionOrHandler, handler);
    return this;
  }

  public onRecordBeforeDelete(
    collectionOrHandler: string | HookHandler<RecordBeforeEventContext>,
    handler?: HookHandler<RecordBeforeEventContext>
  ): this {
    this.eventBus.onRecordBeforeDelete(collectionOrHandler, handler);
    return this;
  }

  public onRecordAfterDelete(
    collectionOrHandler: string | HookHandler<RecordAfterEventContext>,
    handler?: HookHandler<RecordAfterEventContext>
  ): this {
    this.eventBus.onRecordAfterDelete(collectionOrHandler, handler);
    return this;
  }

  public onBeforeServe(handler: HookHandler<ServeEventContext>): this {
    this.eventBus.onBeforeServe(handler);
    return this;
  }

  public onAfterServe(handler: HookHandler<ServeEventContext>): this {
    this.eventBus.onAfterServe(handler);
    return this;
  }

  public onSnapshotCreate(handler: (metadata: any) => void | Promise<void>): this {
    this.eventBus.on('snapshot:create', handler);
    return this;
  }

  public onSnapshotRestore(handler: (result: any) => void | Promise<void>): this {
    this.eventBus.on('snapshot:restore', handler);
    return this;
  }

  public onSnapshotDelete(handler: (info: any) => void | Promise<void>): this {
    this.eventBus.on('snapshot:delete', handler);
    return this;
  }

  public async loadActiveDatabaseDriver(): Promise<void> {
    try {
      const allApps = await this.registry.getAllApps();
      for (const app of allApps) {
        let activeDbConfig: any;
        try {
          activeDbConfig = await this.databaseConfig.getActiveConfig(app.name);
          if (activeDbConfig && activeDbConfig.provider !== 'sqlite') {
            const activeDriver = await this.driverRegistry.createDriver(activeDbConfig);
            if (activeDriver.ping) {
              const pingOk = await activeDriver.ping();
              if (!pingOk) {
                throw new Error(`Connection test to ${activeDbConfig.provider} failed.`);
              }
            }
            await this.apps.switchAppDriver(app.name, activeDriver);
          }
        } catch (appErr: any) {
          const providerName = activeDbConfig?.provider || 'remote';
          console.error(
            `[NodeStack] Could not restore configured ${providerName} database for app '${app.name}' (${appErr.message}). Failing closed to prevent split-brain data corruption.`
          );
          try {
            const scope = await this.apps.get(app.name);
            const reason = `Configured database '${providerName}' is unreachable: ${appErr.message}. Serving stale local data is blocked to prevent data corruption. Reconnect or switch database in the Admin UI.`;
            scope.db.lock(reason);
          } catch (scopeErr: any) {
            console.error(`[NodeStack] Failed to lock scope for app '${app.name}':`, scopeErr.message);
          }
        }
      }
    } catch (err: any) {
      console.warn(`[NodeStack] Could not restore configured database (${err.message}).`);
    }
  }

  // --- Start & Stop Application ---
  public async start(port = this.config.port, host = this.config.host): Promise<string> {
    // 0. Ensure full asynchronous initialization has completed
    await this.init();

    // 1. Ensure any plugins registered via app.use() after init() have completed initialization
    await this.pluginManager.ensureInitialized();

    // 1.1 Ensure built-in demo app is initialized when serving HTTP or control-plane
    if (this.shouldRunHttpServer()) {
      await this.apps.ensureDemoAppInitialized();
    }

    // 1.2 Mark host as started and launch role-permitted background services across all registered applications
    this.apps.setHostStarted(true);
    const runWorkers = this.shouldRunWorkers();
    const runScheduler = this.shouldRunScheduler();
    const allApps = await this.apps.registry.getAllApps();
    for (const app of allApps) {
      try {
        const scope = await this.apps.get(app.name);
        if (scope.db.isDatabaseLocked()) {
          console.warn(`[NodeStack] Skipping background queue and cron startup for locked app '${app.name}'.`);
          continue;
        }
        if (runWorkers) {
          await scope.queue.start();
        }
        if (runScheduler) {
          await scope.cron.start();
        }
        await scope.startParticipants();
      } catch (err: any) {
        console.warn(`[NodeStack] Failed to start services for app '${app.name}': ${err.message}`);
      }
    }

    // 1.3 Start host-scoped lifecycle participants
    const hostParticipants = this.container.getAllOwn<ILifecycleParticipant>(MULTI_TOKENS.LifecycleParticipant);
    for (const participant of hostParticipants) {
      if (participant?.start) {
        await participant.start();
      }
    }

    if (!this.shouldRunHttpServer()) {
      return `role://${this.role}`;
    }

    const serveContext: ServeEventContext = {
      server: this.server.app,
      port,
      host,
    };

    await this.eventBus.triggerBeforeServe(serveContext);

    const address = await this.server.listen(port, host);

    await this.eventBus.triggerAfterServe(serveContext);

    this.printStartupBanner(address);

    return address;
  }

  public async stop(): Promise<void> {
    this.apps.setHostStarted(false);
    const errors: any[] = [];

    // Phase 1: Stop ingress — close HTTP server so new connections/requests are rejected
    if (this.shouldRunHttpServer()) {
      try {
        await this.server.close();
      } catch (err: any) {
        errors.push(err);
      }
    }

    // Phase 1.5: Stop host-scoped lifecycle participants in reverse order
    try {
      const hostParticipants = this.container.getAllOwn<ILifecycleParticipant>(MULTI_TOKENS.LifecycleParticipant);
      for (let i = hostParticipants.length - 1; i >= 0; i--) {
        try {
          await hostParticipants[i]?.stop?.();
        } catch (err: any) {
          errors.push(err);
        }
      }
    } catch (err: any) {
      errors.push(err);
    }

    // Phase 2: Drain in-flight requests across all loaded scopes
    const gates = new Set<MaintenanceGate>();
    if (this.maintenanceGate) gates.add(this.maintenanceGate);
    if (this.apps?.getLoadedScopes) {
      for (const scope of this.apps.getLoadedScopes()) {
        if (scope.maintenanceGate) {
          gates.add(scope.maintenanceGate);
        }
      }
    }

    for (const gate of gates) {
      gate.gate();
    }

    try {
      await Promise.all(Array.from(gates).map((g) => g.drain(3000)));
    } catch (err: any) {
      const activeCount = Array.from(gates).reduce((acc, g) => acc + g.getActiveRequestsCount(), 0);
      const msg = `In-flight request drain timed out after 3000ms with ${activeCount} active request(s) remaining.`;
      console.warn(`[NodeStack] Warning: ${msg}`, err?.message || err);
      errors.push(new Error(msg));
    }

    // Phase 2.5: Drain & dispose CronService across all app scopes
    try {
      await this.cron.dispose();
    } catch (err: any) {
      errors.push(err);
    }

    // Phase 3: Drain & dispose QueueService across all app scopes
    try {
      await this.queue.dispose();
    } catch (err: any) {
      errors.push(err);
    }

    // Phase 4: Dispose Realtime & PluginManager
    try {
      this.realtime.dispose();
    } catch (err: any) {
      errors.push(err);
    }

    try {
      await this.pluginManager.dispose();
    } catch (err: any) {
      errors.push(err);
    }

    // Phase 5: Guaranteed cleanup of database connections and dependency container
    try {
      await this.apps.closeAllAsync();
    } catch (err: any) {
      errors.push(err);
    } finally {
      try {
        await this.container.dispose();
      } catch (err: any) {
        errors.push(err);
      }
    }

    if (errors.length > 0) {
      console.warn(`[NodeStack] Shutdown completed with ${errors.length} warning(s):`, errors.map((e) => e?.message || e));
    }
  }

  public async close(): Promise<void> {
    await this.stop();
  }

  private printStartupBanner(address: string): void {
    const showControl = this.server.shouldMountPlane('control');
    const showData = this.server.shouldMountPlane('data');
    const lines = [
      `  ${chalk.green('➜')}  ${chalk.bold('Role:')}       ${chalk.cyan(this.role)}`,
      `  ${chalk.green('➜')}  ${chalk.bold('Server:')}     ${chalk.cyan(address)}`,
      `  ${chalk.green('➜')}  ${chalk.bold('Health:')}     ${chalk.cyan(`${address}/api/v1/health`)}`,
    ];
    if (showControl) {
      lines.push(`  ${chalk.green('➜')}  ${chalk.bold('Admin UI:')}   ${chalk.cyan(`${address}/_/`)}`);
      lines.push(`  ${chalk.green('➜')}  ${chalk.bold('API Docs:')}   ${chalk.cyan(`${address}/_/docs`)}`);
      lines.push(`  ${chalk.green('➜')}  ${chalk.bold('Control:')}    ${chalk.cyan(`${address}/api/v1/control/`)}`);
    }
    if (showData) {
      lines.push(`  ${chalk.green('➜')}  ${chalk.bold('Data API:')}   ${chalk.cyan(`${address}/api/v1/tenants/:tenantId/`)}`);
      lines.push(`  ${chalk.green('➜')}  ${chalk.bold('Realtime:')}   ${chalk.cyan(`${address}/api/v1/tenants/default/messaging/realtime`)}`);
    }
    if (this.server.isLegacyRoutesEnabled()) {
      lines.push(`  ${chalk.yellow('➜')}  ${chalk.bold('Legacy API:')} ${chalk.yellow(`${address}/api/ (deprecated, opt-in)`)}`);
    }
    lines.push(`  ${chalk.green('➜')}  ${chalk.bold('Database:')}   ${chalk.gray(this.config.dbPath)}`);
    lines.push(`  ${chalk.green('➜')}  ${chalk.bold('Storage:')}    ${chalk.gray(this.config.storageDir)}`);

    const banner = `
${chalk.bold.cyan('  ╔═════════════════════════════════════════════════════════════╗')}
${chalk.bold.cyan('  ║')}  ${chalk.bold.white('NodeStack')} ${chalk.dim('— The Self-Hosted Cloud Platform for TypeScript')}  ${chalk.bold.cyan('║')}
${chalk.bold.cyan('  ╚═════════════════════════════════════════════════════════════╝')}

${lines.join('\n')}
`;
    console.log(banner);
  }
}
