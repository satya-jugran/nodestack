import type { RuntimeRole } from '@nodestackapp/contracts';
import { createToken } from './Token';
import type {
  ICacheStore,
  IEventRouter,
  IIdempotencyStore,
  ILeaseManager,
  IPipelineInterceptorChain,
  IPubSubBus,
} from '../../contracts/distributed';
import type { ILifecycleParticipant } from './IServiceModule';

const httpGatewayToken = createToken<any>('HttpGateway');

/**
 * Core single-binding service tokens.
 * Note: Token values are phantom-typed `Token<T>` objects whose underlying `id` is a unique symbol.
 */
export const TOKENS = {
  // Kernel & Distributed Primitives
  ConfigService: createToken<any>('ConfigService'),
  CryptoService: createToken<any>('CryptoService'),
  LeaseManager: createToken<ILeaseManager>('LeaseManager'),
  CacheStore: createToken<ICacheStore>('CacheStore'),
  PubSubBus: createToken<IPubSubBus>('PubSubBus'),
  IdempotencyStore: createToken<IIdempotencyStore>('IdempotencyStore'),
  EventRouter: createToken<IEventRouter>('EventRouter'),
  PipelineInterceptors: createToken<IPipelineInterceptorChain>('PipelineInterceptors'),
  QuotaEnforcer: createToken<any>('QuotaEnforcer'),
  SecretVault: createToken<any>('SecretVault'),
  RuntimeRole: createToken<RuntimeRole>('RuntimeRole'),

  // Control Plane
  AppRegistry: createToken<any>('AppRegistry'),
  AppManager: createToken<any>('AppManager'),
  DemoProvisioner: createToken<any>('DemoProvisioner'),
  DriverRegistry: createToken<any>('DriverRegistry'),
  DatabaseConfigService: createToken<any>('DatabaseConfigService'),
  DatabaseController: createToken<any>('DatabaseController'),
  BackupService: createToken<any>('BackupService'),
  BackupConfigService: createToken<any>('BackupConfigService'),
  BackupQueueWorker: createToken<any>('BackupQueueWorker'),
  BackupScheduler: createToken<any>('BackupScheduler'),
  BackupController: createToken<any>('BackupController'),
  PluginRegistry: createToken<any>('PluginRegistry'),
  HttpGateway: httpGatewayToken,
  /** @deprecated Prefer `TOKENS.HttpGateway`. Shares the same underlying token symbol. */
  HttpServer: httpGatewayToken,
  AdminUIService: createToken<any>('AdminUIService'),
  DocsService: createToken<any>('DocsService'),
  ChaosMiddleware: createToken<any>('ChaosMiddleware'),
  AuthMiddleware: createToken<any>('AuthMiddleware'),

  // Tenant Data Plane Services
  TenantContext: createToken<any>('TenantContext'),
  MaintenanceGate: createToken<any>('MaintenanceGate'),
  DatabaseDriver: createToken<any>('DatabaseDriver'),
  DatabaseService: createToken<any>('DatabaseService'),
  SchemaService: createToken<any>('SchemaService'),
  SchemaInferenceService: createToken<any>('SchemaInferenceService'),
  TypeGenerator: createToken<any>('TypeGenerator'),
  OpenApiGenerator: createToken<any>('OpenApiGenerator'),
  RuleEngine: createToken<any>('RuleEngine'),
  PermissionCatalogRegistry: createToken<any>('PermissionCatalogRegistry'),
  PolicyEvaluator: createToken<any>('PolicyEvaluator'),
  AuthorizationService: createToken<any>('AuthorizationService'),
  AuthService: createToken<any>('AuthService'),
  UserService: createToken<any>('UserService'),
  IdentityService: createToken<any>('IdentityService'),
  ApiKeyService: createToken<any>('ApiKeyService'),
  RecordService: createToken<any>('RecordService'),
  FtsService: createToken<any>('FtsService'),
  MockDataService: createToken<any>('MockDataService'),
  FileStorageService: createToken<any>('FileStorageService'),
  ObjectStorageDriver: createToken<any>('ObjectStorageDriver'),
  ObjectStorageDriverFactory: createToken<any>('ObjectStorageDriverFactory'),
  RealtimeService: createToken<any>('RealtimeService'),
  RealtimeBroker: createToken<any>('RealtimeBroker'),
  LogService: createToken<any>('LogService'),
  EventBus: createToken<any>('EventBus'),
  AnalyticsService: createToken<any>('AnalyticsService'),
  TemplateService: createToken<any>('TemplateService'),
  TemplateController: createToken<any>('TemplateController'),
  AuditLogService: createToken<any>('AuditLogService'),
  AuditLogController: createToken<any>('AuditLogController'),
  WebhookService: createToken<any>('WebhookService'),
  WebhookController: createToken<any>('WebhookController'),
  FunctionService: createToken<any>('FunctionService'),
  FunctionController: createToken<any>('FunctionController'),
  FlowService: createToken<any>('FlowService'),
  FlowController: createToken<any>('FlowController'),
  QueueService: createToken<any>('QueueService'),
  QueueDriverFactory: createToken<any>('QueueDriverFactory'),
  QueueController: createToken<any>('QueueController'),
  CronService: createToken<any>('CronService'),
  CronController: createToken<any>('CronController'),
} as const;

/**
 * Multi-binding extension tokens for Open/Closed module extensibility.
 */
export const MULTI_TOKENS = {
  MigrationContributor: createToken<any>('MigrationContributor'),
  RouteRegistrar: createToken<any>('RouteRegistrar'),
  OpenApiContributor: createToken<any>('OpenApiContributor'),
  PermissionContributor: createToken<any>('PermissionContributor'),
  CronTargetExecutor: createToken<any>('CronTargetExecutor'),
  LifecycleParticipant: createToken<ILifecycleParticipant>('LifecycleParticipant'),
  AdminNavContributor: createToken<any>('AdminNavContributor'),
  CliCommandContributor: createToken<any>('CliCommandContributor'),
} as const;
