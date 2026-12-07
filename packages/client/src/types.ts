import type { BaseAuthStore } from './auth/BaseAuthStore';
import type { LogClientOptions } from './services/LogService';

export interface BaseSystemFields {
  id: string;
  created: string;
  updated: string;
}

export interface AuthSystemFields extends BaseSystemFields {
  email: string;
  emailVisibility: boolean;
  verified: boolean;
}

export interface RecordModel extends BaseSystemFields {
  [key: string]: any;
}

export interface AdminModel extends BaseSystemFields {
  email: string;
  avatar?: string;
  [key: string]: any;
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

export interface RecordAuthResponse<T = RecordModel> {
  token: string;
  record: T;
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
  authProviders: AuthProviderInfo[];
}

export interface OAuth2AuthOptions {
  provider: string;
  code?: string;
  codeVerifier?: string;
  state?: string;
  redirectUrl?: string;
  createData?: Record<string, any>;
  urlCallback?: (url: string) => Window | null | void;
  popup?: Window | null;
  user?: any;
  extraData?: any;
}

export interface RecordOAuthResponse<T = RecordModel> extends RecordAuthResponse<T> {
  meta: {
    provider: string;
    isNew: boolean;
    providerUserId: string;
    rawUser: Record<string, any>;
  };
}

export interface ExternalAuthModel {
  id: string;
  collection: string;
  recordId: string;
  provider: string;
  providerUserId: string;
  email?: string;
  created: string;
  updated: string;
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
  subsystem: 'collections' | 'functions' | 'flows' | 'queues';
  resource: string;
  action: string;
  clientIp?: string;
  appSlug?: string;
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

export interface AppModel extends BaseSystemFields {
  name: string;
  slug: string;
  description: string;
  icon: string;
  isDefault: boolean;
  stats?: {
    collectionsCount: number;
    recordsCount: number;
    storageSizeBytes: number;
    dbSizeBytes: number;
  };
}

export interface AppCreateOptions {
  name: string;
  slug?: string;
  description?: string;
  icon?: string;
  template?: string;
}

export interface AppUpdateOptions {
  name?: string;
  description?: string;
  icon?: string;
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

export interface SnapshotCollectionSummary {
  name: string;
  type: string;
  recordsCount: number;
  schemaFieldsCount: number;
}

export interface SnapshotMetadata {
  id: string;
  name: string;
  description?: string;
  createdAt: string;
  collections: SnapshotCollectionSummary[];
  totalCollections: number;
  totalRecords: number;
  totalFiles: number;
  storageSizeBytes: number;
  dbSizeBytes: number;
  contentHash?: string;
  isActive?: boolean;
}

export interface SnapshotRestoreResult {
  success: boolean;
  message: string;
  durationMs: number;
  snapshot: SnapshotMetadata;
  restoredAt: string;
}

// ==========================================
// Webhook Types & Models
// ==========================================

export interface SnapshotStatus {
  hasSnapshot: boolean;
  total: number;
  maxLimit: number;
  snapshots: SnapshotMetadata[];
  activeSnapshot: SnapshotMetadata | null;
  snapshot: SnapshotMetadata | null;
  liveStats?: {
    totalCollections: number;
    totalRecords: number;
    totalFiles: number;
    contentHash?: string;
    drift: {
      collectionsDelta: number;
      recordsDelta: number;
      filesDelta: number;
      contentChanged?: boolean;
      isModified: boolean;
    };
  };
}

export interface SnapshotCreateOptions {
  name?: string;
  description?: string;
  evictOldest?: boolean;
}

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
