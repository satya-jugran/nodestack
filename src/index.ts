// Main application
export { NodeStack, NodeStackOptions } from './bootstrap/NodeStack';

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
} from './kernel/config/ConfigService';
export { loadEnvFile, getBoolEnv, getIntEnv, getStringEnv } from './kernel/config/EnvLoader';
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
} from './kernel/config/ProjectConfig';
export { EventBus } from './kernel/events/EventBus';
export * from './kernel/events/types';
export * from './kernel/errors/AppError';
export {
  IdPrefix,
  ID_PREFIXES,
  generateUlid,
  generateId,
  isPrefixedUlid,
} from './kernel/id';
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
} from './kernel/resourceId';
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
} from './kernel/crypto/secret';

// Database
export { DatabaseService } from './modules/datastore/database/DatabaseService';
export { IDatabaseDriver, IPreparedStatement, RunResult, TransactionOptions } from './modules/datastore/database/drivers/IDatabaseDriver';
export { NodeSqliteDriver } from './modules/datastore/database/drivers/NodeSqliteDriver';
export {
  PostgresDriver,
  PostgresDriverOptions,
  PostgresSslOptions,
} from './modules/datastore/database/drivers/PostgresDriver';
export { PostgresDialect } from './modules/datastore/database/dialects/PostgresDialect';
export {
  MssqlDriver,
  MssqlDriverOptions,
} from './modules/datastore/database/drivers/MssqlDriver';
export { MssqlDialect } from './modules/datastore/database/dialects/MssqlDialect';
export {
  DriverRegistry,
  DriverRegistryOptions,
  DatabaseConfig,
  DriverFactory,
} from './modules/datastore/database/drivers/DriverRegistry';
export { DatabaseMigrationService, Migration, MigrationSummary, MigrationProgress } from './modules/datastore/database/migration/DatabaseMigrationService';

// Schema
export { SchemaService } from './modules/datastore/schema/SchemaService';
export {
  SchemaInferenceService,
  inferFieldType,
  isDateString,
  sanitizeFieldName,
  parsePayload,
  InferredSchemaResult,
  ImportJsonOptions,
  ImportJsonResult,
} from './modules/datastore/schema/SchemaInferenceService';
export { TypeGenerator } from './modules/datastore/schema/TypeGenerator';
export { OpenApiGenerator, OpenApiGeneratorOptions } from './modules/datastore/schema/OpenApiGenerator';
export { ViewQueryValidator } from './modules/datastore/schema/ViewQueryValidator';
export { ViewSchemaInferrer, ViewInferenceParams, ViewSchemaDiff } from './modules/datastore/schema/ViewSchemaInferrer';
export * from './modules/datastore/schema/models/Collection';
export * from './modules/datastore/schema/models/Field';

// Records
export { RecordService, ListResult, QueryOptions, ExportResult, ImportOptions, ImportResult } from './modules/datastore/records/RecordService';
export { MockDataService, MockGenerateOptions, MockGenerateResult } from './modules/datastore/records/MockDataService';
export { FakerEngine, FakerContext, GeneratedFilePayload } from './modules/datastore/records/FakerEngine';
export { QueryFilterParser, ParsedFilter, ParsedSort } from './modules/datastore/records/QueryFilterParser';
export { CsvHelper } from './modules/datastore/records/CsvHelper';
export {
  FtsService,
  FtsQueryOptions,
  sanitizeFtsQuery,
  isFtsField,
  getFtsFields,
  getFtsTableName,
} from './modules/datastore/records/FtsService';

// Rules
export { RuleEngine, RuleEvaluationContext } from './modules/datastore/rules/RuleEngine';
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
} from './modules/datastore/rules/RuleBuilder';

// Auth, Users, Identities, API Keys & OAuth2
export { AuthService, AuthClaims, AuthResult, UserAuthResult, OAuthAuthResult } from './modules/iam/auth/AuthService';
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
} from './modules/iam/auth/UserService';
export {
  IdentityService,
  IdentityProviderType,
  ResolveIdentityInput,
  ResolvedIdentityResult,
} from './modules/iam/auth/IdentityService';
export { COMMON_WEAK_PASSWORDS, validatePasswordStrength } from './modules/iam/auth/passwordPolicy';
export {
  ExternalOidcVerifier,
  ExternalOidcVerifierOptions,
  DEFAULT_ALLOWED_OIDC_ALGORITHMS,
  peekUnverifiedJwt,
} from './modules/iam/auth/ExternalOidcVerifier';
export {
  AuthorizationService,
} from './modules/iam/authz/AuthorizationService';
export * from './modules/iam/authz/types';
export * from './modules/iam/authz/canonicalScopes';
export {
  ApiKeyService,
  ApiKeyModel,
  SafeApiKeyModel,
  CreateApiKeyDto,
  UpdateApiKeyDto,
} from './modules/iam/auth/ApiKeyService';
export { OAuthProviderRegistry, BUILTIN_OAUTH_PROVIDERS, RegisterOAuthOptions } from './modules/iam/auth/oauth/OAuthProviderRegistry';
export { BaseOAuthProvider, AuthorizationUrlResult } from './modules/iam/auth/oauth/BaseOAuthProvider';
export * from './modules/iam/auth/oauth/types';
export { FileStorageService, SavedFileMeta } from './modules/storage/files/FileStorageService';

// Realtime & Logging
export {
  RealtimeService,
  RealtimeAction,
  RealtimeClient,
  RealtimeAuthRevalidator,
  RealtimeIdentityFilter,
} from './modules/messaging/realtime/RealtimeService';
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
} from './modules/observability/logger/LogService';
export { LogRetentionService } from './modules/observability/logger/LogRetentionService';
export { ScopedLogger } from './modules/observability/logger/ScopedLogger';
export { runWithLogContext, getLogContext, generateTraceId, ensureTraceId } from './modules/observability/logger/LogContext';
export {
  AuditLogService,
  AuditLogEntry,
  AuditDiffMap,
  AuditFieldDiff,
  AuditQueryOptions,
  AuditListResult,
} from './modules/observability/audit/AuditLogService';

// Webhooks
export {
  WebhookService,
  WebhookConfig,
  WebhookDeliveryLog,
  WebhookQueryOptions,
  DeliveryQueryOptions,
  DeliveryListResult,
  WebhookStatsResult,
} from './modules/messaging/webhooks/WebhookService';

// Functions & Sandboxed Runtimes
export { FunctionService, FunctionServiceOptions } from './modules/compute/functions/FunctionService';
export { SandboxedRunner } from './modules/compute/functions/runtime/SandboxedRunner';
export { IFunctionRuntime, RuntimeExecutionOptions } from './modules/compute/functions/runtime/IFunctionRuntime';
export { QuickJsWasmRuntime } from './modules/compute/functions/runtime/QuickJsWasmRuntime';
export { SsrfGuard, SsrfGuardError, GuardedStreamRequestOptions, GuardedStreamResponse } from './kernel/security/SsrfGuard';
export { FunctionController } from './gateway/http/controllers/FunctionController';
export * from './modules/compute/functions/types';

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
} from './modules/observability/analytics/AnalyticsService';

// HTTP Gateway & Middleware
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
export { AuthMiddleware } from './gateway/http/middleware/AuthMiddleware';
export {
  ChaosMiddleware,
  ChaosSimulationConfig,
  RequestSimulationParams,
} from './gateway/http/middleware/ChaosMiddleware';
export { AdminUIService } from './gateway/admin/AdminUIService';
export { AdminUIBundler } from './gateway/admin/AdminUIBundler';
export { DocsService } from './gateway/admin/DocsService';

// Starter Templates & Recipes
export { TemplateService } from './control-plane/templates/TemplateService';
export { TemplateImageGenerator } from './control-plane/templates/TemplateImageGenerator';
export { STARTER_TEMPLATES, ecommerceTemplate, blogTemplate, crmTemplate, getStoreManagerEmail, getStoreManagerRule } from './control-plane/templates/definitions';
export * from './control-plane/templates/types';

// Backup Gateway Controllers, Route Registrars & OpenAPI
export { BackupController } from './gateway/http/controllers/BackupController';
export {
  ControlPlaneBackupRouteRegistrar,
  DataPlaneBackupRouteRegistrar,
} from './gateway/registrars/BackupRouteRegistrar';
export { BackupOpenApiContributor } from './gateway/openapi/contributors/BackupOpenApiContributor';


// Formal Plugin Architecture (nodestack.use(plugin))
export { PluginManager } from './control-plane/plugins/PluginManager';
export * from './control-plane/plugins/types';
export * from './control-plane/plugins/official';

// Bootstrap Modules & Control Plane
export { ModuleRegistry } from './bootstrap/ModuleRegistry';
export {
  KernelModule,
  ControlPlaneModule,
  BackupModule,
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
export { AppManager, DatabaseDriverFactory } from './control-plane/tenants/AppManager';
export { AppRegistry } from './control-plane/tenants/AppRegistry';
export { AppScope, TenantRuntime, AppScopeRuntimeOptions } from './control-plane/tenants/AppScope';
export * from './control-plane/tenants/models/App';

// Generic Queue Processor ("NodeStack Queues")
export { QueueService, QueueServiceOptions } from './modules/messaging/queue/QueueService';
export { IQueueDriver } from './modules/messaging/queue/drivers/IQueueDriver';
export { SqliteQueueDriver } from './modules/messaging/queue/drivers/SqliteQueueDriver';
export { QueueController } from './gateway/http/controllers/QueueController';
export * from './modules/messaging/queue/types';

// Functions Flow ("Functions Flow Manager & Engine")
export { FlowService, FlowServiceOptions } from './modules/workflows/flows/FlowService';
export { FlowEngine } from './modules/workflows/flows/FlowEngine';
export { FlowController } from './gateway/http/controllers/FlowController';
export { FlowPathMapper } from './modules/workflows/flows/utils/FlowPathMapper';
export { ConcurrencyPool } from './modules/workflows/flows/utils/ConcurrencyPool';
export * from './modules/workflows/flows/types';
export * from './modules/workflows/flows/runtime/IStateHandler';

// Decentralized Migrations & OpenAPI Aggregation
export { MigrationRunner, MigrationRunnerOptions } from './modules/datastore/database/migrations/MigrationRunner';
export { createBuiltInMigrationContributors } from './modules/datastore/database/migrations/contributors';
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
  BackupCronTargetExecutor,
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

// Incremental-Forever Backup & Restore Engine (CRD-NODESTACK-BACKUP-001)
export * from './modules/backups';
