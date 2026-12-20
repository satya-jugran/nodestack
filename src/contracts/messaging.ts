import type {
  CreateQueueDto,
  GetMessagesOptions,
  MessageHandler,
  QueueConfig,
  QueueMessage,
  QueueStats,
} from '../modules/messaging/queue/types';

export type RealtimeAction = 'create' | 'update' | 'delete';

export interface RealtimeIdentityFilter {
  principalType?: 'user' | 'admin' | 'api_key';
  collection?: string;
  id?: string;
  email?: string;
  isApiKey?: boolean;
  onlySuperAdmin?: boolean;
  authProvider?: 'local' | 'external_oidc' | 'api_key';
}

/**
 * Cross-module Queue client port (breaks QueueService <-> FunctionService <-> FlowService cycles).
 */
export interface IQueueClient {
  createQueue(dto: CreateQueueDto, ...args: any[]): Promise<QueueConfig>;
  upsertQueue(dto: CreateQueueDto): Promise<QueueConfig>;
  getQueue(nameOrId: string): Promise<QueueConfig | null>;
  getAllQueues(includeSystem?: boolean): Promise<Array<QueueConfig & { stats: QueueStats }>>;
  deleteQueue(nameOrId: string, ...args: any[]): Promise<any>;
  getMessages<T = any>(options?: GetMessagesOptions): Promise<{ items: QueueMessage<T>[]; total: number }>;
  getStats(queueName?: string, includeSystem?: boolean): Promise<QueueStats>;
  unregisterWorker(queueName: string): void;
  unregisterPrefixWorker(prefix: string): void;
  wakeWorker(queueName: string): void;
  [key: string]: any;
}

/**
 * Cross-module Realtime publisher & session revocation port
 * (breaks RealtimeService <-> SchemaInferenceService / AuthService / UserService cycles).
 */
export interface IRealtimePublisher {
  broadcast(action: RealtimeAction, collectionName: string, record: Record<string, any>): Promise<void> | void;
  revokeClientsByIdentity(filter: RealtimeIdentityFilter): number;
  broadcastSystemEvent?(event: string, data?: Record<string, any>): void;
  [key: string]: any;
}

import type { IQueueDriver } from '../modules/messaging/queue/drivers/IQueueDriver';
import type { DatabaseService } from '../modules/datastore/database/DatabaseService';
import type { ConfigService } from '../kernel/config/ConfigService';

export interface QueueDriverFactoryContext {
  readonly tenantId: string;
  readonly db: DatabaseService;
  readonly config: ConfigService;
}

/**
 * Pluggable factory creating per-tenant `IQueueDriver` instances.
 */
export interface IQueueDriverFactory {
  createDriver(ctx: QueueDriverFactoryContext): IQueueDriver;
}

export interface IRealtimeBroker {
  publish(topic: string, message: unknown): Promise<void>;
  subscribe(topic: string, handler: (message: unknown) => Promise<void> | void): () => void;
  dispose?(): Promise<void> | void;
}
