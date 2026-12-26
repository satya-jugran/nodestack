import type { BaseAuthStore } from './auth/BaseAuthStore';
import type { LogClientOptions } from './services/LogService';
export {
  ResourceName,
  ErrorCode,
  DomainEventTypes,
  type ResourceNameParts,
  type CreateResourceNameInput,
  type ErrorCodeValue,
  type CloudErrorBody,
  type CloudErrorResponse,
  type EventEnvelope,
  type EventEnvelopeHandler,
  type PolicyEffect,
  type PrincipalMatcher,
  type PolicyCondition,
  type PolicyStatement,
  type PolicyDocument,
  type PolicyEvaluationRequest,
  type PolicyEvaluationDecision,
  type TenantMetadata,
  type RuntimeRole,
} from '@nodestackapp/contracts';

export interface BaseSystemFields {
  id: string;
  created: string;
  updated: string;
}

export type IamUserAuthSource = 'local' | 'oauth2' | 'external_oidc';

export interface IamIdentityModel extends BaseSystemFields {
  userId: string;
  provider: string;
  providerUserId: string;
  issuer: string | null;
  email: string | null;
  emailVerified: boolean;
  lastSeenAt: string | null;
}

export interface IamUserModel extends BaseSystemFields {
  email: string | null;
  displayName: string | null;
  avatar: string | null;
  verified: boolean;
  disabled?: boolean;
  authSource: IamUserAuthSource;
  metadata: Record<string, any>;
  hasPassword?: boolean;
  lastLoginAt: string | null;
  scopes?: string[];
  roles?: LocalRoleModel[];
  roleIds?: string[];
  permissions?: string[];
  effectivePermissions?: string[];
  identities?: IamIdentityModel[];
  identitiesCount?: number;
}

export interface RecordModel extends BaseSystemFields {
  [key: string]: any;
}

export interface AdminModel extends BaseSystemFields {
  email: string;
  displayName?: string | null;
  avatar?: string | null;
  verified?: boolean;
  disabled?: boolean;
  lastLoginAt?: string | null;
  isSuperAdmin?: boolean;
  [key: string]: any;
}

export interface AdminListResponse {
  items: AdminModel[];
  totalItems: number;
}

export interface CreateAdminDto {
  email: string;
  password: string;
  displayName?: string;
  avatar?: string;
}

export interface UpdateAdminDto {
  displayName?: string | null;
  avatar?: string | null;
  password?: string;
  disabled?: boolean;
}

export interface UpdateAdminMeDto {
  displayName?: string | null;
  avatar?: string | null;
  oldPassword?: string;
  password?: string;
}

export interface AdminMeUpdateResponse extends AdminModel {
  token?: string;
}

export interface ListResult<T = any> {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: T[];
}

export interface ChaosOptions {
  delay?: number | string;
  failRate?: number;
  errorStatus?: number | string;
  errorMessage?: string;
  jitter?: number;
}

export interface QueryOptions {
  page?: number;
  perPage?: number;
  sort?: string;
  filter?: string;
  search?: string;
  snippetTag?: string;
  snippetLength?: number;
  snippetEllipsis?: string;
  expand?: string;
  fields?: string;
  mock_delay?: number | string;
  mock_error?: number | string;
  mock_fail_rate?: number;
  mock_jitter?: number;
  mock_error_message?: string;
  mockDelay?: number | string;
  mockError?: number | string;
  mockFailRate?: number;
  mockJitter?: number;
  mockErrorMessage?: string;
  [key: string]: any;
}

export interface AuthResponse {
  token: string;
  user: IamUserModel;
  roles?: string[];
}

export interface RegisterOptions {
  email: string;
  password: string;
  displayName?: string;
  avatar?: string;
}

export interface UpdateMeOptions {
  displayName?: string;
  avatar?: string | null;
  oldPassword?: string;
  password?: string;
}

export interface ListIamUsersOptions {
  page?: number;
  perPage?: number;
  search?: string;
  authSource?: IamUserAuthSource;
  disabled?: boolean;
  verified?: boolean;
  roleId?: string;
  sort?: string;
}

export interface CreateIamUserDto {
  email?: string | null;
  password?: string;
  displayName?: string;
  avatar?: string | null;
  verified?: boolean;
  disabled?: boolean;
  authSource?: IamUserAuthSource;
  metadata?: Record<string, any>;
  roleIds?: string[];
  permissions?: string[];
}

export interface UpdateIamUserDto {
  email?: string | null;
  password?: string;
  displayName?: string;
  avatar?: string | null;
  verified?: boolean;
  disabled?: boolean;
  metadata?: Record<string, any>;
  roleIds?: string[];
  permissions?: string[];
}

export interface AdminAuthResponse {
  token: string;
  admin: AdminModel;
}

export type RealtimeAction = 'create' | 'update' | 'delete';

export interface RealtimeEvent<T = RecordModel> {
  action: RealtimeAction;
  record: T;
}

export type RealtimeCallback<T = RecordModel> = (event: RealtimeEvent<T>) => void;

export type UnsubscribeFunc = () => Promise<void> | void;

export interface SendOptions extends Omit<RequestInit, 'body'> {
  query?: Record<string, any>;
  body?: any;
  headers?: Record<string, string>;
  /** Optional Idempotency-Key header for safe retries on mutating /api/v1/* endpoints */
  idempotencyKey?: string;
  /** Skip attaching Authorization header from authStore / apiKey (used by login/bootstrap calls) */
  skipAuth?: boolean;
  autoCancel?: boolean;
  chaos?: ChaosOptions;
  mockDelay?: number | string;
  mockError?: number | string;
  mockFailRate?: number;
  mockJitter?: number;
}

export interface ClientOptions {
  authStore?: BaseAuthStore;
  apiKey?: string;
  fetch?: typeof fetch;
  EventSource?: any;
  headers?: Record<string, string>;
  timeout?: number;
  chaos?: ChaosOptions;
  /** Target tenant slug (defaults to 'default'). */
  tenant?: string;
  /** Alias for `tenant`. */
  app?: string;
  logs?: LogClientOptions;
}

export interface AuthProviderInfo {
  name: string;
  displayName: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  authUrl: string;
}

export interface AuthMethodsList {
  authMode?: AppAuthMode;
  passwordEnabled?: boolean;
  allowSelfRegistration?: boolean;
  authProviders: AuthProviderInfo[];
  oidc?: PublicAppAuthConfig['oidc'];
}

export interface OAuth2AuthOptions {
  provider: string;
  code?: string;
  codeVerifier?: string;
  state?: string;
  redirectUrl?: string;
  urlCallback?: (url: string) => Window | null | void;
  popup?: Window | null;
  user?: any;
  extraData?: any;
}

export interface OAuthAuthResponse extends AuthResponse {
  meta: {
    provider: string;
    isNew: boolean;
    linked: boolean;
    providerUserId: string;
    rawUser: Record<string, any>;
  };
}

export interface ApiKeyModel extends BaseSystemFields {
  name: string;
  description: string;
  keyPrefix: string;
  redactedKey: string;
  role: 'admin' | 'service' | 'custom';
  scopes: string[];
  allowedIps: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  totalRequests: number;
  status: 'active' | 'revoked' | 'expired';
}

export interface CreateApiKeyOptions {
  name: string;
  description?: string;
  role?: 'admin' | 'service' | 'custom';
  scopes?: string[];
  allowedIps?: string[];
  expiresInDays?: number;
  expiresAt?: string;
}

export interface UpdateApiKeyOptions {
  name?: string;
  description?: string;
  role?: 'admin' | 'service' | 'custom';
  scopes?: string[];
  allowedIps?: string[];
  expiresAt?: string | null;
  status?: 'active' | 'revoked';
}

export interface ApiKeyListOptions {
  limit?: number;
  offset?: number;
  status?: 'active' | 'revoked' | 'expired';
}

export interface ApiKeySecretResult {
  apiKey: ApiKeyModel;
  secretKey: string;
}

export interface SimulateApiKeyOptions {
  keyId?: string;
  role?: 'admin' | 'service' | 'custom';
  scopes?: string[];
  allowedIps?: string[];
  subsystem: 'collection' | 'function' | 'flow' | 'queue' | 'cron';
  resource: string;
  action: string;
  clientIp?: string;
  appName?: string;
}

export interface SimulateApiKeyResult {
  allowed: boolean;
  status: number;
  reason: string;
  matchedScope: string | null;
  requiredScope: string;
  subsystem: string;
  resource: string;
  action: string;
  ipCheck: {
    enforced: boolean;
    clientIp?: string;
    allowed: boolean;
  };
  curlExample: string;
}

export type AppAuthMode = 'local' | 'external_oidc' | 'hybrid';

export interface ExternalOidcClaimsConfig {
  subject?: string;
  email?: string;
  scopes?: string;
  actor?: string;
}

export interface ExternalOidcIntrospectionConfig {
  enabled: boolean;
  endpoint: string;
  clientId: string;
  /** Encrypted at rest; returned as '[REDACTED]' in API responses */
  clientSecret?: string | null;
  cacheTtlSec?: number;
}

export interface ExternalOidcConfig {
  issuer: string;
  jwksUri?: string;
  audience: string | string[];
  allowedClientIds?: string[];
  acceptedTokenTypes?: string[];
  algorithms?: string[];
  claims?: ExternalOidcClaimsConfig;
  clockToleranceSec?: number;
  jwksCacheTtlSec?: number;
  requireDpop?: boolean;
  introspection?: ExternalOidcIntrospectionConfig;
}

export interface AppAuthConfig {
  oidc?: ExternalOidcConfig;
  allowSuperAdminBypass?: boolean;
  allowSelfRegistration?: boolean;
  autoLinkVerifiedEmail?: boolean;
  requireVerifiedEmail?: boolean;
  minPasswordLength?: number;
  defaultRoleIds?: string[];
}

export interface UpdateAppAuthConfigDto {
  allowSelfRegistration?: boolean;
  autoLinkVerifiedEmail?: boolean;
  requireVerifiedEmail?: boolean;
  minPasswordLength?: number;
  defaultRoleIds?: string[];
  allowSuperAdminBypass?: boolean;
  oidc?: ExternalOidcConfig;
}

export interface PublicAppAuthConfig {
  authMode: AppAuthMode;
  allowSelfRegistration?: boolean;
  requireVerifiedEmail?: boolean;
  minPasswordLength?: number;
  oidc?: {
    issuer: string;
    audience: string | string[];
  };
}

export type AppEnvironment = 'development' | 'production';

export interface AppModel extends BaseSystemFields {
  name: string;
  displayName: string;
  environment: AppEnvironment;
  resourceId?: string;
  description: string;
  icon: string;
  isDefault: boolean;
  authMode?: AppAuthMode;
  authConfig?: AppAuthConfig | null;
  stats?: {
    collectionsCount: number;
    recordsCount: number;
    storageSizeBytes: number;
    dbSizeBytes: number;
  };
}

export interface AppCreateOptions {
  name?: string;
  displayName?: string;
  environment?: AppEnvironment;
  description?: string;
  icon?: string;
  template?: string;
  authMode?: AppAuthMode;
  authConfig?: AppAuthConfig | null;
}

export interface AppUpdateOptions {
  displayName?: string;
  environment?: AppEnvironment;
  description?: string;
  icon?: string;
  authMode?: AppAuthMode;
  authConfig?: AppAuthConfig | null;
}

export interface ImportOptions {
  continueOnError?: boolean;
  [key: string]: any;
}

export interface ImportResult {
  success: boolean;
  total: number;
  imported: number;
  failed: number;
  errors: Array<{ row: number; error: string }>;
}

export interface BackupRetentionPolicy {
  keepLast?: number;
  maxAgeDays?: number;
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
  compactEveryDeltas?: number;
}

export interface BackupCreateOptions {
  label?: string;
  targets?: Array<'local' | 's3'>;
  includeFiles?: boolean;
  includeEphemeralTables?: boolean;
  forceFull?: boolean;
  pin?: boolean;
}

export interface BackupJobResponse {
  jobId: string;
  queue?: string;
  status: string;
  attempts?: number;
  maxAttempts?: number;
  result?: any;
  error?: string | null;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
}

export interface BackupListResponse {
  items: any[];
  totalItems: number;
}

export interface BackupRestoreResult {
  backupId: string;
  scope: 'tenant' | 'host' | 'system';
  tenant?: string;
  restoredAt: string;
  durationMs: number;
  warnings?: string[];
  [key: string]: any;
}

export interface BackupErasureRequest {
  subjectCollection: string;
  subjectId: string;
  mode?: 'delete' | 'anonymize';
  reason?: string;
  relatedRules?: Array<{ collection: string; matchField: string; mode: 'delete' | 'anonymize' }>;
  scrubArchives?: boolean;
  targets?: Array<'local' | 's3'>;
}

export interface BackupConfigView {
  tier1: {
    source: 'env';
    readOnly: true;
    backupDir: string;
    preferReplica: boolean;
    allowedInternalHosts: string[];
  };
  tier2: {
    source: 'env' | 'database';
    targetsLockedByEnv: boolean;
    s3LockedByEnv: boolean;
    targets: Array<'local' | 's3'>;
    s3: {
      configured: boolean;
      bucket?: string;
      region?: string;
      endpoint?: string;
      accessKeyId?: string;
      secretAccessKey?: '[REDACTED]';
      sessionToken?: '[REDACTED]';
      forcePathStyle?: boolean;
      prefix?: string;
    };
  };
  tier3: {
    source: 'database';
    includeFiles: boolean;
    includeEphemeralTables: boolean;
    retention: BackupRetentionPolicy;
  };
}

export interface BackupHostSchedule {
  id: string;
  name: string;
  cronExpression: string;
  timezone?: string;
  enabled: boolean;
  targets?: Array<'local' | 's3'>;
  includeFiles?: boolean;
  includeEphemeralTables?: boolean;
  lastRunAt?: string | null;
  lastStatus?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface BackupTopologyNode {
  id: string;
  scope: 'host' | 'system' | 'tenant';
  tenant?: string;
  sources: Array<'local' | 's3'>;
  kind: 'host' | 'base' | 'delta';
  deltaCount: number;
  timeline?: number;
  highSeq?: number;
  hostBackupId?: string;
  childIds?: string[];
  parentId?: string;
  replayIds: string[];
  dependentCount: number;
  pinned: boolean;
  label?: string;
  createdAt: string;
  dbCompressedBytes: number;
  filesTotalBytes: number;
  totalRecords: number;
  totalFiles: number;
  tenantCount?: number;
}

export interface BackupTopologyView {
  generatedAt: string;
  source: 'local' | 's3' | 'all';
  days: number | null;
  totalNodesUnfiltered: number;
  hasOlderHistory: boolean;
  tenants: string[];
  nodes: BackupTopologyNode[];
}

// ==========================================
// Webhook Types & Models
// ==========================================

export type WebhookMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'GET' | 'HEAD';

export interface WebhookModel extends BaseSystemFields {
  name: string;
  url: string;
  collection: string;
  event: string;
  action: string;
  method: string;
  headers: Record<string, string>;
  secret: string | null;
  enabled: boolean;
}

export interface WebhookCreateOptions {
  name: string;
  url: string;
  collection?: string;
  event?: string;
  action?: string;
  method?: string;
  headers?: Record<string, string> | string;
  secret?: string | null;
  enabled?: boolean;
}

export interface WebhookUpdateOptions {
  name?: string;
  url?: string;
  collection?: string;
  event?: string;
  action?: string;
  method?: string;
  headers?: Record<string, string> | string;
  secret?: string | null;
  enabled?: boolean;
}

export interface WebhookDeliveryLog {
  id: string;
  webhookId: string;
  webhookName: string;
  url: string;
  event: string;
  collection: string;
  recordId: string | null;
  requestHeaders: Record<string, string>;
  requestPayload: any;
  responseStatus: number;
  responseHeaders: Record<string, string>;
  responseBody: string;
  durationMs: number;
  status: 'success' | 'failed';
  error: string | null;
  attempt: number;
  created: string;
}

export interface WebhookQueryOptions {
  collection?: string;
  event?: string;
  enabled?: boolean;
}

export interface DeliveryQueryOptions {
  webhookId?: string;
  collection?: string;
  status?: 'success' | 'failed' | 'all';
  search?: string;
  page?: number;
  perPage?: number;
}

export interface DeliveryListResult {
  items: WebhookDeliveryLog[];
  totalItems: number;
  totalPages: number;
  page: number;
  perPage: number;
}

export interface WebhookStatsResult {
  totalWebhooks: number;
  activeWebhooks: number;
  totalDeliveries: number;
  successDeliveries: number;
  failedDeliveries: number;
  successRate: string;
}

export interface WebhookPayload<T = any> {
  event: string;
  action: string;
  collection: string;
  record: T;
  timestamp: string;
}

export interface WebhookClearDeliveriesResult {
  success: boolean;
  deletedCount: number;
}

// ==========================================
// Unified Access Control, Canonical Scopes & Local Roles
// ==========================================

export type AccessSubjectMode = 'public' | 'authenticated' | 'permissioned';
export type AccessRowScope = 'all' | 'filtered';

export type PolicyResourceType =
  | 'collection'
  | 'function'
  | 'flow'
  | 'queue'
  | 'cron'
  | 'app';

export type CollectionPolicyAction =
  | 'list'
  | 'view'
  | 'create'
  | 'update'
  | 'delete'
  | 'export'
  | 'import';

export type FunctionPolicyAction = 'invoke';
export type FlowPolicyAction = 'execute';
export type QueuePolicyAction = 'send' | 'read' | 'delete';
export type CronPolicyAction = 'read' | 'trigger';
export type AppPolicyAction = 'admin';

export type PolicyAction =
  | CollectionPolicyAction
  | FunctionPolicyAction
  | FlowPolicyAction
  | QueuePolicyAction
  | CronPolicyAction
  | AppPolicyAction;

export interface ResourceAccessRuleInput {
  id?: string;
  subject: AccessSubjectMode;
  actions: PolicyAction[];
  rowScope?: AccessRowScope;
  condition?: string | null;
}

export interface ResourceAccessRule {
  id: string;
  subject: AccessSubjectMode;
  actions: PolicyAction[];
  rowScope: AccessRowScope;
  condition: string | null;
}

export interface ResourceAccessModel {
  id?: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  enabled: boolean;
  rules: ResourceAccessRule[];
  canonicalScopes: string[];
  system: boolean;
  created?: string;
  updated?: string;
}

export interface SetResourceAccessDto {
  enabled: boolean;
  rules: ResourceAccessRuleInput[];
}

export interface SwitchboardFilter {
  resourceType?: PolicyResourceType;
  search?: string;
  status?: 'all' | 'allowed' | 'denied';
}

export interface SwitchboardResourceEntry {
  resourceId: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  displayName: string;
  enabled: boolean;
  rules: ResourceAccessRule[];
  canonicalScopes: string[];
  availableScopes: string[];
  system: boolean;
  meta?: Record<string, any>;
}

export interface PermissionCatalogResource {
  resourceId: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  displayName: string;
  enabled: boolean;
  scopes: string[];
}

export interface PermissionCatalog {
  scopes: string[];
  resources: PermissionCatalogResource[];
  summary: {
    totalResources: number;
    allowedResources: number;
    deniedResources: number;
    activeScopes: number;
  };
}

export interface LocalRoleModel {
  id: string;
  name: string;
  description: string | null;
  permissions: string[];
  memberCount?: number;
  created: string;
  updated: string;
}

export interface CreateLocalRoleDto {
  name: string;
  description?: string | null;
  permissions: string[];
}

export interface UpdateLocalRoleDto {
  name?: string;
  description?: string | null;
  permissions?: string[];
}

export interface UserRolesResult {
  userId: string;
  roleIds: string[];
  roles: LocalRoleModel[];
}

export interface UserAccessDetail {
  userId: string;
  roleIds: string[];
  roles: LocalRoleModel[];
  permissions: string[];
  effectivePermissions: string[];
}

export interface SetUserAccessDto {
  permissions?: string[];
  roleIds?: string[];
}

export interface SimulateAccessInput {
  subjectType?: AccessSubjectMode | 'admin' | 'apiKey' | 'localUser';
  scopes?: string[];
  apiKeyId?: string;
  userId?: string;
  email?: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  action: string;
  record?: Record<string, any>;
  data?: Record<string, any>;
}

export interface SimulateAccessResult {
  allowed: boolean;
  reason: string;
  matchedRules: Array<{
    id: string;
    subject: AccessSubjectMode;
    actions: PolicyAction[];
    rowScope: AccessRowScope;
    condition: string | null;
    canonicalScopes: string[];
  }>;
  effectiveRowFilter?: string | null;
  evaluatedAuth?: {
    id: string | null;
    isAdmin: boolean;
    isSuperAdmin?: boolean;
    scopes?: string[];
  } | null;
}
