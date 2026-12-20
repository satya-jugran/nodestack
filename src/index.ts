// Main application
export { NodeStack, NodeStackOptions } from './NodeStack';

// Shared v3 Cloud Contracts (@nodestackapp/contracts)
export * from '@nodestackapp/contracts';

// IoC & Kernel
export { Container, Factory, Decorator } from './kernel/di/Container';
export { Token, ServiceIdentifier, createToken } from './kernel/di/Token';
export { TOKENS, MULTI_TOKENS } from './kernel/di/Tokens';
export { IServiceModule, ILifecycleParticipant } from './kernel/di/IServiceModule';
export { ExecutionContext, ExecutionContextData } from './kernel/context/ExecutionContext';
export { InMemoryLeaseManager } from './kernel/distributed/InMemoryLeaseManager';
export { InMemoryCacheStore } from './kernel/distributed/InMemoryCacheStore';
export { InMemoryPubSubBus } from './kernel/distributed/InMemoryPubSubBus';
export { InMemoryIdempotencyStore } from './kernel/distributed/InMemoryIdempotencyStore';
export { InMemoryEventRouter } from './kernel/events/InMemoryEventRouter';
export { PipelineInterceptorChain } from './kernel/events/PipelineInterceptorChain';
export { AesGcmCryptoService, ICryptoService, ISecretVault } from './kernel/crypto/AesGcmCryptoService';
export { IConfigSource, EnvConfigSource, ProjectFileConfigSource } from './kernel/config/ConfigSources';
export * from './contracts';

export {
  ConfigService,
  NodeStackConfigOptions,
  CorsConfigOptions,
  CorsOrigin,
} from './core/config/ConfigService';
export { loadEnvFile, getBoolEnv, getIntEnv, getStringEnv } from './core/config/EnvLoader';
export {
  PROJECT_CONFIG_DIR,
  PROJECT_CONFIG_FILE,
  PROJECT_DATA_DIR,
  SUPPORTED_CONFIG_KEYS,
  ProjectConfigKey,
  NodeStackProjectConfig,
  LoadedProjectConfig,
  InitProjectConfigOptions,
  getGlobalDefaultDataDir,
  isSupportedConfigKey,
  findProjectConfigPath,
  loadProjectConfig,
  tryLoadProjectConfig,
  initProjectConfig,
  setProjectConfigValue,
  unsetProjectConfigValue,
} from './core/config/ProjectConfig';
export { EventBus } from './core/events/EventBus';
export * from './core/events/types';
export * from './core/errors/AppError';
export {
  IdPrefix,
  ID_PREFIXES,
  generateUlid,
  generateId,
  isPrefixedUlid,
} from './core/id';
export {
  COLLECTION_NAME_REGEX,
  SYSTEM_COLLECTION_NAME_REGEX,
  RESOURCE_SLUG_REGEX,
  TENANT_SLUG_REGEX,
  slugifyResourceName,
  slugifyTenantName,
  validateCollectionName,
  validateResourceKey,
  validateTenantSlug,
  formatResourceId,
  parseResourceId,
  ParsedResourceId,
} from './core/resourceId';
export {
  hashSecret,
  hmacSecret,
  verifySecret,
  timingSafeEqualStrings,
  loadOrCreateSecret,
  deriveEncryptionKey,
  encryptSecretValue,
  decryptSecretValue,
  isEncryptedSecretValue,
} from './core/crypto/secret';

// Database
export { DatabaseService } from './database/DatabaseService';
export { IDatabaseDriver, IPreparedStatement, RunResult } from './database/drivers/IDatabaseDriver';
export { NodeSqliteDriver } from './database/drivers/NodeSqliteDriver';
export { DatabaseMigrationService, Migration, MigrationSummary, MigrationProgress } from './database/migration/DatabaseMigrationService';

// Schema
export { SchemaService } from './schema/SchemaService';
export {
  SchemaInferenceService,
  inferFieldType,
  isDateString,
  sanitizeFieldName,
  parsePayload,
  InferredSchemaResult,
  ImportJsonOptions,
  ImportJsonResult,
} from './schema/SchemaInferenceService';
export { TypeGenerator } from './schema/TypeGenerator';
export { OpenApiGenerator, OpenApiGeneratorOptions } from './schema/OpenApiGenerator';
export { ViewQueryValidator } from './schema/ViewQueryValidator';
export { ViewSchemaInferrer, ViewInferenceParams, ViewSchemaDiff } from './schema/ViewSchemaInferrer';
export * from './schema/models/Collection';
export * from './schema/models/Field';

// Records
export { RecordService, ListResult, QueryOptions, ExportResult, ImportOptions, ImportResult } from './records/RecordService';
export { MockDataService, MockGenerateOptions, MockGenerateResult } from './records/MockDataService';
export { FakerEngine, FakerContext, GeneratedFilePayload } from './records/FakerEngine';
export { QueryFilterParser, ParsedFilter, ParsedSort } from './records/QueryFilterParser';
export { CsvHelper } from './records/CsvHelper';
export {
  FtsService,
  FtsQueryOptions,
  sanitizeFtsQuery,
  isFtsField,
  getFtsFields,
  getFtsTableName,
} from './records/FtsService';

// Rules
export { RuleEngine, RuleEvaluationContext } from './rules/RuleEngine';
export {
  RuleBuilder,
  RuleClause,
  ParsedRule,
  RuleOperator,
  RuleMode,
  RuleOperation,
  RuleJoinOp,
  SUPPORTED_OPERATORS,
  COMMON_AUTH_FIELDS,
} from './rules/RuleBuilder';

// Auth, Users, Identities, API Keys & OAuth2
export { AuthService, AuthClaims, AuthResult, UserAuthResult, OAuthAuthResult } from './auth/AuthService';
export {
  UserService,
  SYSTEM_USERS_COLLECTION,
  SYSTEM_USERS_COLLECTION_ID,
  UserAuthSource,
  RawUserRow,
  UserIdentitySummary,
  ExpandedUserDto,
  SelfUserDto,
  AdminUserDto,
  UserAuthSnapshot,
  ListUsersOptions,
  ListUsersResult,
  CreateUserDto,
  UpdateUserDto,
} from './auth/UserService';
export {
  IdentityService,
  IdentityProviderType,
  ResolveIdentityInput,
  ResolvedIdentityResult,
} from './auth/IdentityService';
export { COMMON_WEAK_PASSWORDS, validatePasswordStrength } from './auth/passwordPolicy';
export {
  ExternalOidcVerifier,
  ExternalOidcVerifierOptions,
  DEFAULT_ALLOWED_OIDC_ALGORITHMS,
  peekUnverifiedJwt,
} from './auth/ExternalOidcVerifier';
export {
  AuthorizationService,
} from './authz/AuthorizationService';
export * from './authz/types';
export * from './authz/canonicalScopes';
export {
  ApiKeyService,
  ApiKeyModel,
  SafeApiKeyModel,
  CreateApiKeyDto,
  UpdateApiKeyDto,
} from './auth/ApiKeyService';
export { OAuthProviderRegistry, BUILTIN_OAUTH_PROVIDERS, RegisterOAuthOptions } from './auth/oauth/OAuthProviderRegistry';
export { BaseOAuthProvider, AuthorizationUrlResult } from './auth/oauth/BaseOAuthProvider';
export * from './auth/oauth/types';
export { FileStorageService, SavedFileMeta } from './files/FileStorageService';

// Realtime & Logging
export {
  RealtimeService,
  RealtimeAction,
  RealtimeClient,
  RealtimeAuthRevalidator,
  RealtimeIdentityFilter,
} from './realtime/RealtimeService';
export {
  LogService,
  LogEntry,
  LogEventInput,
  LogLevel,
  LogCategory,
  StoredLogEntry,
  LogQueryOptions,
  LogQueryResult,
  LogGroupSummary,
  LogHistogramBucket,
  LogRetentionPolicy,
  LogRetentionRunResult,
  LogHealthStats,
  LogLiveTailFilter,
} from './logger/LogService';
export { LogRetentionService } from './logger/LogRetentionService';
export { ScopedLogger } from './logger/ScopedLogger';
export { runWithLogContext, getLogContext, generateTraceId, ensureTraceId } from './logger/LogContext';
export {
  AuditLogService,
  AuditLogEntry,
  AuditDiffMap,
  AuditFieldDiff,
  AuditQueryOptions,
  AuditListResult,
} from './audit/AuditLogService';

// Webhooks
export {
  WebhookService,
  WebhookConfig,
  WebhookDeliveryLog,
  WebhookQueryOptions,
  DeliveryQueryOptions,
  DeliveryListResult,
  WebhookStatsResult,
} from './webhooks/WebhookService';

// Functions & Sandboxed Runtimes
export { FunctionService, FunctionServiceOptions } from './functions/FunctionService';
export { SandboxedRunner } from './functions/runtime/SandboxedRunner';
export { IFunctionRuntime, RuntimeExecutionOptions } from './functions/runtime/IFunctionRuntime';
export { QuickJsWasmRuntime } from './functions/runtime/QuickJsWasmRuntime';
export { SsrfGuard, SsrfGuardError } from './functions/security/SsrfGuard';
export { FunctionController } from './http/controllers/FunctionController';
export * from './functions/types';

// Analytics & Metrics
export {
  AnalyticsService,
  AnalyticsMetrics,
  DatabaseMetrics,
  RealtimeMetrics,
  Traffic24hMetrics,
  HourlyDataPoint,
  CollectionRecordCount,
  formatBytes,
} from './analytics/AnalyticsService';

// HTTP Gateway & Middleware
export { HttpServer } from './http/HttpServer';
export {
  HttpGateway,
  HttpGatewayOptions,
  BaseController,
  CloudErrorSerializer,
  statusCodeToErrorCode,
  ExecutionContextMiddleware,
  CorsConfigurator,
  TenantScopeMiddleware,
  MaintenanceMiddleware,
  HostGuardMiddleware,
  IdempotencyMiddleware,
  RequestLoggerMiddleware,
  ControlPlaneRouteRegistrar,
  IamRouteRegistrar,
  DatastoreRouteRegistrar,
  StorageRouteRegistrar,
  ComputeRouteRegistrar,
  WorkflowsRouteRegistrar,
  MessagingRouteRegistrar,
  SchedulerRouteRegistrar,
  ObservabilityRouteRegistrar,
  createBuiltInRouteRegistrars,
} from './gateway';
export { AuthMiddleware } from './http/middleware/AuthMiddleware';
export {
  ChaosMiddleware,
  ChaosSimulationConfig,
  RequestSimulationParams,
} from './http/middleware/ChaosMiddleware';
export { AdminUIService } from './admin/AdminUIService';
export { AdminUIBundler } from './admin/AdminUIBundler';
export { DocsService } from './admin/DocsService';

// Starter Templates & Recipes
export { TemplateService } from './templates/TemplateService';
export { TemplateImageGenerator } from './templates/TemplateImageGenerator';
export { STARTER_TEMPLATES, ecommerceTemplate, blogTemplate, crmTemplate, getStoreManagerEmail, getStoreManagerRule } from './templates/definitions';
export * from './templates/types';

// Application Snapshots Management
export { SnapshotService } from './snapshots/SnapshotService';
export { SnapshotController } from './http/controllers/SnapshotController';
export * from './snapshots/types';


// Formal Plugin Architecture (nodestack.use(plugin))
export { PluginManager } from './core/plugins/PluginManager';
export * from './core/plugins/types';
export * from './plugins';

// Bootstrap Modules & Control Plane
export { ModuleRegistry } from './bootstrap/ModuleRegistry';
export {
  KernelModule,
  ControlPlaneModule,
  DatastoreModule,
  IamModule,
  ObservabilityModule,
  MessagingModule,
  ComputeModule,
  WorkflowsModule,
  SchedulerModule,
  TemplatesModule,
  createBuiltInTenantModules,
  createBuiltInModules,
  KernelModuleOptions,
  ControlPlaneModuleOptions,
  BuiltInModulesOptions,
} from './bootstrap/modules';
export {
  TenantContainerBuilder,
  TenantConfigurator,
  BuildTenantContainerInput,
  BuiltTenantContainer,
} from './control-plane/tenants/TenantContainerBuilder';
export { TenantRuntimeContext } from './control-plane/tenants/TenantContext';
export { ConfigQuotaEnforcer, QuotaLimitsConfig } from './control-plane/quotas/ConfigQuotaEnforcer';
export { DemoProvisioner, DemoScopeResolver } from './control-plane/templates/DemoProvisioner';

// Universal IAM Engine
export * from './modules/iam';

// Multi-Application Architecture
export { AppManager, DatabaseDriverFactory } from './apps/AppManager';
export { AppRegistry } from './apps/AppRegistry';
export { AppScope, TenantRuntime, AppScopeRuntimeOptions } from './apps/AppScope';
export * from './apps/models/App';

// Generic Queue Processor ("NodeStack Queues")
export { QueueService, QueueServiceOptions } from './queue/QueueService';
export { IQueueDriver } from './queue/drivers/IQueueDriver';
export { SqliteQueueDriver } from './queue/drivers/SqliteQueueDriver';
export { QueueController } from './http/controllers/QueueController';
export * from './queue/types';

// Functions Flow ("Functions Flow Manager & Engine")
export { FlowService, FlowServiceOptions } from './flows/FlowService';
export { FlowEngine } from './flows/FlowEngine';
export { FlowController } from './http/controllers/FlowController';
export { FlowPathMapper } from './flows/utils/FlowPathMapper';
export { ConcurrencyPool } from './flows/utils/ConcurrencyPool';
export * from './flows/types';
export * from './flows/runtime/IStateHandler';

// Decentralized Migrations & OpenAPI Aggregation
export { MigrationRunner, MigrationRunnerOptions } from './database/migrations/MigrationRunner';
export { createBuiltInMigrationContributors } from './database/migrations/contributors';
export { OpenApiAggregator, OpenApiBuildContext } from './gateway/openapi/OpenApiAggregator';
export { createBuiltInOpenApiContributors } from './gateway/openapi/contributors';

// Domain Module Repositories, Executors & Strategies
export { FieldFakerRegistry, IFieldFakerStrategy, FieldFakerResult, FieldFakerHelpers } from './modules/datastore/FieldFakerRegistry';
export { MssqlQueryQualifier } from './modules/datastore/MssqlQueryQualifier';
export { CollectionRepository } from './modules/datastore/CollectionRepository';
export { SchemaDdlExecutor } from './modules/datastore/SchemaDdlExecutor';
export { ViewCollectionManager } from './modules/datastore/ViewCollectionManager';
export { FunctionRepository } from './modules/compute/FunctionRepository';
export { FunctionLogRepository } from './modules/compute/FunctionLogRepository';
export { ConcurrencyLimiter } from './modules/compute/ConcurrencyLimiter';
export { HostBridgeFactory } from './modules/compute/HostBridgeFactory';
export { FlowRepository } from './modules/workflows/FlowRepository';
export { FlowExecutionRepository } from './modules/workflows/FlowExecutionRepository';
export { FlowRecoveryManager } from './modules/workflows/FlowRecoveryManager';
export { FlowQueueWorker } from './modules/workflows/FlowQueueWorker';
export { FlowExecutionDispatcher } from './modules/workflows/FlowExecutionDispatcher';
export { ScheduleRepository } from './modules/scheduler/ScheduleRepository';
export { CronSchedulerLoop } from './modules/scheduler/CronSchedulerLoop';
export {
  CronTargetExecutorRegistry,
  FunctionCronTargetExecutor,
  FlowCronTargetExecutor,
  SnapshotCronTargetExecutor,
  HttpCronTargetExecutor,
} from './modules/scheduler/executors/CronTargetExecutors';
export { DynamicRouteTable } from './control-plane/plugins/DynamicRouteTable';
export { PluginRegistry, OFFICIAL_PLUGINS, OfficialPluginDef, OfficialPluginMetadata } from './control-plane/plugins/PluginRegistry';
export { PluginSettingsRepository } from './control-plane/plugins/PluginSettingsRepository';
export { PluginContextFactory, ALLOWED_CORE_SERVICE_TOKENS } from './control-plane/plugins/PluginContextFactory';
export { PluginConfigRouteRegistrar } from './control-plane/plugins/PluginConfigRouteRegistrar';

// Pluggable Object Storage & Messaging Adapters (Phase 6)
export { SigV4Signer, SigV4Credentials, SigV4EndpointTarget, SigV4PresignInput, SigV4SignRequestInput } from './modules/storage/SigV4Signer';
export { normalizeStorageKey, inferMimeTypeFromKey } from './modules/storage/storageKey';
export { LocalFsStorageDriver } from './modules/storage/drivers/LocalFsStorageDriver';
export { MemoryStorageDriver } from './modules/storage/drivers/MemoryStorageDriver';
export { S3StorageDriver, S3StorageDriverOptions } from './modules/storage/drivers/S3StorageDriver';
export { ObjectStorageService, ObjectStorageServiceOptions } from './modules/storage/ObjectStorageService';
export { SqliteQueueDriverFactory } from './modules/messaging/SqliteQueueDriverFactory';
export { PubSubRealtimeBroker } from './modules/messaging/PubSubRealtimeBroker';
