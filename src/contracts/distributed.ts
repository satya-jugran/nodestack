import type { EventEnvelope, EventEnvelopeHandler } from '@nodestackapp/contracts';

/**
 * Represents an acquired distributed lease / lock handle.
 */
export interface LeaseHandle {
  readonly key: string;
  readonly token: string;
  readonly ownerId: string;
  readonly expiresAt: number;
}

/**
 * Distributed lock / leader-election lease port.
 * Default adapter: InMemoryLeaseManager (swappable via DI for distributed backends).
 */
export interface ILeaseManager {
  acquire(key: string, ttlMs: number, ownerId?: string): Promise<LeaseHandle | null>;
  renew(lease: LeaseHandle, ttlMs: number): Promise<LeaseHandle | null>;
  release(lease: LeaseHandle): Promise<boolean>;
  isHeld(key: string): Promise<boolean>;
  dispose?(): Promise<void> | void;
}

/**
 * Cache port for IAM policies, tokens, schemas, and plugin settings.
 * Default adapter: InMemoryCacheStore (swappable via DI for distributed caches).
 */
export interface ICacheStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteByPrefix(prefix: string): Promise<number>;
  clear(): Promise<void>;
  dispose?(): Promise<void> | void;
}

export type PubSubHandler<T = unknown> = (payload: T, channel: string) => Promise<void> | void;

/**
 * Pub/sub bus port for cross-node cache invalidation,
 * flow cancellation signaling, and realtime SSE fan-out.
 * Default adapter: InMemoryPubSubBus (swappable via DI for distributed brokers).
 */
export interface IPubSubBus {
  publish<T = unknown>(channel: string, payload: T): Promise<void>;
  subscribe<T = unknown>(channel: string, handler: PubSubHandler<T>): () => void;
  dispose?(): Promise<void> | void;
}

export interface IdempotencyRecord {
  readonly key: string;
  readonly requestHash: string;
  readonly statusCode: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/**
 * Idempotency-Key store port for safe mutation retries.
 * Default adapter: InMemoryIdempotencyStore (swappable via DI for durable/shared stores).
 */
export interface IIdempotencyStore {
  get(scopeKey: string): Promise<IdempotencyRecord | undefined>;
  tryBegin(scopeKey: string, requestHash: string, ttlMs: number): Promise<'acquired' | 'in_progress' | 'completed' | 'conflict'>;
  complete(scopeKey: string, record: Omit<IdempotencyRecord, 'key' | 'createdAt' | 'expiresAt'>, ttlMs: number): Promise<void>;
  release(scopeKey: string): Promise<void>;
  dispose?(): Promise<void> | void;
}

/**
 * CloudEvents 1.0 asynchronous EventRouter port.
 * Default adapter: InMemoryEventRouter (swappable via DI for external event brokers).
 */
export interface IEventRouter {
  publish<T = unknown>(event: EventEnvelope<T>): Promise<void>;
  subscribe<T = unknown>(eventTypePattern: string, handler: EventEnvelopeHandler<T>): () => void;
  clear(): void;
}

export interface InterceptorContext<TPayload = unknown> {
  readonly operation: string;
  readonly target: string;
  payload: TPayload;
  readonly cancel: (reason?: string) => void;
  readonly isCanceled: boolean;
  readonly cancelReason?: string;
}

export type PipelineInterceptor<TPayload = unknown> = (
  ctx: InterceptorContext<TPayload>
) => Promise<void> | void;

/**
 * Synchronous / in-transaction pre-mutation interceptor pipeline.
 */
export interface IPipelineInterceptorChain {
  register<TPayload = unknown>(
    operation: string,
    targetOrHandler: string | PipelineInterceptor<TPayload>,
    handler?: PipelineInterceptor<TPayload>
  ): () => void;
  execute<TPayload = unknown>(
    operation: string,
    target: string,
    payload: TPayload
  ): Promise<InterceptorContext<TPayload>>;
  clear(): void;
}
