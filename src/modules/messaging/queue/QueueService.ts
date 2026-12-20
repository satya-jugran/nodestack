import * as crypto from 'crypto';
import { IQueueDriver } from './drivers/IQueueDriver';
import {
  QueueConfig,
  CreateQueueDto,
  QueueMessage,
  EnqueueMessageDto,
  MessageFailResult,
  MessageHandler,
  QueueStats,
  GetMessagesOptions,
  ReclaimOrphanedOptions,
} from './types';
import { ConfigService } from '../../../kernel/config/ConfigService';
import { FunctionConcurrencyLimitError, type IFunctionInvoker } from '../../../contracts/compute';
import { DatabaseService } from '../../datastore/database/DatabaseService';
import { AppError } from '../../../kernel/errors/AppError';
import { formatResourceId, validateResourceKey } from '../../../kernel/resourceId';
import { EventBus } from '../../../kernel/events/EventBus';
import type { IPolicyEvaluator } from '../../../contracts/iam';

export interface QueueServiceOptions {
  reclaimIntervalMs?: number;
  cleanupIntervalMs?: number;
  workerId?: string;
  eventBus?: EventBus;
  appName?: string;
  logService?: any;
  authorizationService?: IPolicyEvaluator;
}

/**
 * Stateless, DB-Driven Generic Queue Orchestrator.
 *
 * All durable state (queue configs, concurrency limits, targetFunction bindings,
 * active processing counts, and job leases) lives in the underlying IQueueDriver (SQLite).
 *
 * In-memory state is strictly limited to:
 * 1. Optional programmatic callbacks (`handlers` / `prefixHandlers`) for embedded TypeScript consumers
 *    and the single `_system:flow:` system prefix handler.
 * 2. Transient coordination sets (`drainingQueues`, `pendingWake`) that are empty when idle.
 */
export class QueueService {
  private handlers = new Map<string, MessageHandler<any, any>>();
  private prefixHandlers = new Map<string, MessageHandler<any, any>>();
  private drainingQueues = new Set<string>();
  private pendingWake = new Set<string>();

  private workerId: string;
  private isDisposed = false;
  private authzService?: IPolicyEvaluator;

  public setAuthorizationService(authzService: IPolicyEvaluator): void {
    this.authzService = authzService;
  }
  private isClosing = false;
  private inFlightJobs = new Set<Promise<any>>();
  private closePromise?: Promise<void>;
  private startPromise?: Promise<void>;
  private resetPromise?: Promise<void>;
  private delayedTimer: NodeJS.Timeout | null = null;
  private nextDelayedTargetMs: number | null = null;
  private reclaimTimer: NodeJS.Timeout | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private reclaimIntervalMs: number;
  private cleanupIntervalMs: number;
  private eventBus?: EventBus;
  private logService?: any;
  private appName: string;

  private resolvedDriver?: IQueueDriver;
  private readonly driverProvider: () => IQueueDriver;

  private get driver(): IQueueDriver {
    if (!this.resolvedDriver) {
      this.resolvedDriver = this.driverProvider();
    }
    return this.resolvedDriver;
  }

  public get inFlightJobCount(): number {
    return this.inFlightJobs.size;
  }

  constructor(
    driverOrFactory: IQueueDriver | (() => IQueueDriver),
    private config?: ConfigService,
    private functionService?: IFunctionInvoker,
    private db?: DatabaseService,
    options: QueueServiceOptions = {}
  ) {
    if (typeof driverOrFactory === 'function') {
      this.driverProvider = driverOrFactory;
    } else {
      this.resolvedDriver = driverOrFactory;
      this.driverProvider = () => driverOrFactory;
    }
    this.workerId = options.workerId || `worker_${crypto.randomBytes(4).toString('hex')}`;
    this.reclaimIntervalMs = options.reclaimIntervalMs ?? 15000;
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? 24 * 60 * 60 * 1000;
    this.eventBus = options.eventBus;
    this.appName = options.appName || 'default';
    this.logService = options.logService;
    this.authzService = options.authorizationService;
  }

  private attachResourceId(q: QueueConfig): QueueConfig {
    if (!q || q.isSystem || q.name.startsWith('_system:')) return q;
    return {
      ...q,
      resourceId: formatResourceId(this.appName, 'queue', q.name),
    };
  }

  public setEventBus(bus: EventBus): void {
    this.eventBus = bus;
  }

  public setLogService(logService: any): void {
    this.logService = logService;
  }

  public async init(): Promise<void> {
    await this.driver.init();
  }

  public getDatabase(): DatabaseService | undefined {
    return this.db;
  }

  public getDriver(): IQueueDriver {
    return this.driver;
  }

  public setFunctionService(functionService: IFunctionInvoker): void {
    this.functionService = functionService;
  }

  public getWorkerCount(): number {
    return this.handlers.size + this.prefixHandlers.size;
  }

  public hasWorker(queueName: string): boolean {
    return this.resolveMemoryHandler(queueName) !== undefined;
  }

  private resolveMemoryHandler(queueName: string): MessageHandler<any, any> | undefined {
    if (!queueName || typeof queueName !== 'string') return undefined;
    const exact = this.handlers.get(queueName);
    if (exact) return exact;
    for (const [prefix, handler] of this.prefixHandlers.entries()) {
      if (queueName.startsWith(prefix)) {
        return handler;
      }
    }
    return undefined;
  }

  private isDbAvailable(): boolean {
    if (this.isDisposed) return false;
    if (this.db) {
      if (this.db.isDatabaseLocked() || !this.db.isOpen()) {
        return false;
      }
    }
    return true;
  }

  public async start(): Promise<void> {
    if (this.resetPromise) {
      try {
        await this.resetPromise;
      } catch {}
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.isDisposed = false;
    this.isClosing = false;
    this.startPromise = (async () => {
      try {
        await this.driver.init();

        if (this.isDbAvailable()) {
          // 1. Immediately reclaim any expired orphaned 'processing' jobs left behind by a crash/restart
          // (excluding _system:flow:* jobs which FlowService recovers via step checkpoints)
          try {
            const allQueues = await this.driver.getAllQueues(true);
            for (const q of allQueues) {
              if (!q.name.startsWith('_system:flow:')) {
                await this.reclaimOrphaned(q.name, { reclaimDeadWorkers: true });
              }
            }
          } catch {}

          // 2. Run startup retention cleanup
          const retentionDays = this.config?.queueJobRetentionDays ?? 7;
          try {
            await this.driver.cleanup(retentionDays);
          } catch {}
        }

        this.startBackgroundSweepers();

        // 3. Query DB for any queues with pending 'queued' jobs and wake them
        await this.wakePendingQueuesFromStorage();
        void this.scheduleNextDelayedWake();
      } finally {
        this.startPromise = undefined;
      }
    })();
    return this.startPromise;
  }

  /**
   * Reconciles queue state following a database snapshot restore or demo reset:
   * 1. Invalidates driver schema cache so missing tables in older snapshots are recreated.
   * 2. Re-ensures queue tables and schema on the reconnected database.
   * 3. Clears transient in-memory drain/wake sets from the prior database file.
   * 4. Resets background timers.
   * 5. Atomically reclaims all orphaned 'processing' jobs from the snapshot (forceAll = true).
   * 6. Wakes workers for all queues with pending jobs.
   */
  public async resetAfterRestore(): Promise<void> {
    if (this.resetPromise) {
      return this.resetPromise;
    }
    this.resetPromise = (async () => {
      try {
        if (this.startPromise) {
          try {
            await this.startPromise;
          } catch {}
        }
        this.isDisposed = false;
    this.isClosing = false;
        this.drainingQueues.clear();
        this.pendingWake.clear();
        if (this.delayedTimer) {
          clearTimeout(this.delayedTimer);
          this.delayedTimer = null;
          this.nextDelayedTargetMs = null;
        }

        // 1. Invalidate driver init cache and re-ensure schema in restored DB
        if (typeof this.driver.invalidateInit === 'function') {
          this.driver.invalidateInit();
        } else if ('initialized' in (this.driver as any)) {
          (this.driver as any).initialized = false;
        }
        await this.driver.init();

        // 2. Ensure background sweepers are running
        this.startBackgroundSweepers();

        // 3. Immediately reclaim any orphaned 'processing' jobs in the restored snapshot (forceAll = true)
        if (this.isDbAvailable()) {
          try {
            await this.reclaimOrphaned(undefined, { forceAll: true });
          } catch {}

          // 4. Wake all pending queues and schedule delayed wake
          await this.wakePendingQueuesFromStorage();
          void this.scheduleNextDelayedWake();
        }
      } finally {
        this.resetPromise = undefined;
      }
    })();
    return this.resetPromise;
  }

  /**
   * Queries the storage driver for all queues that currently have due 'queued' jobs
   * and schedules a drain for each one. Zero idle queues are loaded into memory.
   */
  public async wakePendingQueuesFromStorage(): Promise<void> {
    if (this.isClosing || this.isDisposed || !this.isDbAvailable()) return;
    try {
      const pendingQueues = await this.driver.getQueuesWithPendingMessages();
      for (const queueName of pendingQueues) {
        this.wakeWorker(queueName);
      }
    } catch {
      // ignore
    }
  }

  private startBackgroundSweepers(): void {
    if (!this.reclaimTimer && this.reclaimIntervalMs > 0) {
      this.reclaimTimer = setInterval(async () => {
        try {
          if (this.isClosing || this.isDisposed || !this.isDbAvailable()) return;
          await this.reclaimOrphaned();
        } catch (err: any) {
          if (!this.isClosing && !this.isDisposed) {
            console.warn(`[QueueService] Reclaim sweeper error: ${err?.message || err}`);
          }
        }
      }, this.reclaimIntervalMs);
      if (typeof this.reclaimTimer.unref === 'function') {
        this.reclaimTimer.unref();
      }
    }

    if (!this.cleanupTimer && this.cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(async () => {
        try {
          if (this.isClosing || this.isDisposed || !this.isDbAvailable()) return;
          const retentionDays = this.config?.queueJobRetentionDays ?? 7;
          await this.cleanup(retentionDays);
        } catch (err: any) {
          if (!this.isClosing && !this.isDisposed) {
            console.warn(`[QueueService] Cleanup sweeper error: ${err?.message || err}`);
          }
        }
      }, this.cleanupIntervalMs);
      if (typeof this.cleanupTimer.unref === 'function') {
        this.cleanupTimer.unref();
      }
    }
  }

  // ==========================================
  // Queue Configuration CRUD (100% DB-backed)
  // ==========================================

  public async upsertQueue(dto: CreateQueueDto): Promise<QueueConfig> {
    if (!dto.name || typeof dto.name !== 'string' || !dto.name.trim()) {
      throw new AppError('Queue name is required', 400);
    }
    const isSystemQueue = Boolean(dto.isSystem) || dto.name.trim().startsWith('_system:');
    const cleanName = validateResourceKey(dto.name, 'Queue name', { allowSystemPrefix: isSystemQueue });

    // Concurrency normalization: only normalize if explicitly provided; undefined preserves stored values on update
    let normalizedConcurrency: number | undefined = undefined;
    if (dto.concurrency !== undefined && dto.concurrency !== null && (dto.concurrency as any) !== '') {
      const parsed = typeof dto.concurrency === 'number' ? dto.concurrency : parseInt(String(dto.concurrency), 10);
      if (isNaN(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        throw new AppError('Queue concurrency must be an integer >= 0 (0 or blank for unbounded)', 400);
      }
      normalizedConcurrency = parsed;
    }

    let normalizedMaxAttempts: number | undefined = undefined;
    if (dto.maxAttempts !== undefined && dto.maxAttempts !== null && (dto.maxAttempts as any) !== '') {
      const parsed = typeof dto.maxAttempts === 'number' ? dto.maxAttempts : parseInt(String(dto.maxAttempts), 10);
      if (isNaN(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        throw new AppError('Queue maxAttempts must be an integer >= 0 (0 for unlimited retries)', 400);
      }
      normalizedMaxAttempts = parsed;
    }

    let normalizedVisibility: number | undefined = undefined;
    if (dto.visibilityTimeoutSeconds !== undefined && dto.visibilityTimeoutSeconds !== null && (dto.visibilityTimeoutSeconds as any) !== '') {
      const parsed = typeof dto.visibilityTimeoutSeconds === 'number' ? dto.visibilityTimeoutSeconds : parseInt(String(dto.visibilityTimeoutSeconds), 10);
      if (isNaN(parsed) || !Number.isInteger(parsed) || parsed < 1) {
        throw new AppError('Queue visibilityTimeoutSeconds must be an integer >= 1', 400);
      }
      normalizedVisibility = parsed;
    }

    let normalizedBackoff: number | undefined = undefined;
    if (dto.backoffDelayMs !== undefined && dto.backoffDelayMs !== null && (dto.backoffDelayMs as any) !== '') {
      const parsed = typeof dto.backoffDelayMs === 'number' ? dto.backoffDelayMs : parseInt(String(dto.backoffDelayMs), 10);
      if (isNaN(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        throw new AppError('Queue backoffDelayMs must be an integer >= 0', 400);
      }
      normalizedBackoff = parsed;
    }

    const config = await this.driver.upsertQueue({
      ...dto,
      name: cleanName,
      concurrency: normalizedConcurrency,
      maxAttempts: normalizedMaxAttempts,
      visibilityTimeoutSeconds: normalizedVisibility,
      backoffDelayMs: normalizedBackoff,
    });

    if (config.targetFunction || this.resolveMemoryHandler(cleanName)) {
      this.wakeWorker(cleanName);
    }

    return this.attachResourceId(config);
  }

  public async createQueue(dto: CreateQueueDto): Promise<QueueConfig> {
    return this.upsertQueue(dto);
  }

  public async getQueue(nameOrId: string): Promise<QueueConfig | null> {
    const q = await this.driver.getQueue(nameOrId);
    return q ? this.attachResourceId(q) : null;
  }

  public async getAllQueues(includeSystem = false): Promise<Array<QueueConfig & { stats: QueueStats }>> {
    const queues = await this.driver.getAllQueues(includeSystem);
    const results: Array<QueueConfig & { stats: QueueStats }> = [];
    for (const q of queues) {
      const stats = await this.driver.getStats(q.name);
      results.push({ ...this.attachResourceId(q), stats });
    }
    return results;
  }

  public async deleteQueue(nameOrId: string): Promise<boolean> {
    const existing = await this.driver.getQueue(nameOrId);
    const targetName = existing ? existing.name : nameOrId;
    this.handlers.delete(targetName);
    this.pendingWake.delete(targetName);
    this.drainingQueues.delete(targetName);
    const deleted = await this.driver.deleteQueue(targetName);
    if (this.authzService) {
      await this.authzService.deleteResourceAccess('queue', targetName);
    }
    return deleted;
  }

  // ==========================================
  // Worker Registration & Stateless Wakeup
  // ==========================================

  /**
   * Registers a programmatic worker handler for a specific queue.
   */
  public registerWorker<T = any, R = any>(
    queueName: string,
    handler: MessageHandler<T, R>,
    options?: Partial<Omit<CreateQueueDto, 'name'>>
  ): void {
    this.handlers.set(queueName, handler);

    if (options && this.isDbAvailable()) {
      void this.driver
        .upsertQueue({
          name: queueName,
          ...options,
        })
        .then(() => {
          this.wakeWorker(queueName);
        })
        .catch(() => {});
    } else {
      this.wakeWorker(queueName);
    }
  }

  /**
   * Registers a single pattern/prefix worker handler (e.g. `_system:flow:`) so 10,000+ dynamic
   * queues sharing a prefix are handled by 1 handler entry with O(1) memory overhead.
   */
  public registerPrefixWorker<T = any, R = any>(prefix: string, handler: MessageHandler<T, R>): void {
    this.prefixHandlers.set(prefix, handler);
  }

  public unregisterWorker(queueName: string): void {
    this.handlers.delete(queueName);
  }

  public unregisterPrefixWorker(prefix: string): void {
    this.prefixHandlers.delete(prefix);
  }

  /**
   * Coalesces wake requests per queueName via setImmediate() and triggers a DB-driven drain.
   * Holds zero state in memory once the drain completes.
   */
  public wakeWorker(queueName: string): void {
    if (!queueName || typeof queueName !== 'string') return;
    if (this.isClosing || this.isDisposed) return;
    if (this.pendingWake.has(queueName)) {
      return;
    }
    this.pendingWake.add(queueName);

    setImmediate(() => {
      try {
        this.pendingWake.delete(queueName);
        if (this.isClosing || this.isDisposed || !this.isDbAvailable()) return;
        void this.drainQueue(queueName);
      } catch {
        // ignore
      }
    });
  }

  public wakeAllWorkers(): void {
    void this.wakePendingQueuesFromStorage();
  }

  // ==========================================
  // Enqueue & Job Lifecycle Operations
  // ==========================================

  private async resolveAndValidateQueueName(
    rawQueue: string,
    cache?: Map<string, string>
  ): Promise<string> {
    if (!rawQueue || typeof rawQueue !== 'string' || !rawQueue.trim()) {
      throw new AppError('Queue name is required', 400);
    }
    const trimmed = rawQueue.trim();
    if (cache?.has(trimmed)) {
      return cache.get(trimmed)!;
    }
    const existingQueue = await this.driver.getQueue(trimmed);
    const resolved = existingQueue
      ? existingQueue.name
      : validateResourceKey(trimmed, 'Queue name', {
          allowSystemPrefix: trimmed.startsWith('_system:'),
        });
    cache?.set(trimmed, resolved);
    return resolved;
  }

  public async send<T = any>(
    queueOrJob: string | EnqueueMessageDto<T>,
    payload?: T,
    options?: Omit<EnqueueMessageDto<T>, 'queue' | 'payload'>
  ): Promise<QueueMessage<T>> {
    const dto: EnqueueMessageDto<T> =
      typeof queueOrJob === 'string'
        ? {
            ...options,
            queue: queueOrJob,
            payload: payload as T,
          }
        : queueOrJob;

    dto.queue = await this.resolveAndValidateQueueName(dto.queue);

    const job = await this.driver.send(dto);

    if (dto.delaySeconds && dto.delaySeconds > 0) {
      this.scheduleDelayedAt(new Date(job.availableAt).getTime());
    } else {
      this.wakeWorker(dto.queue);
    }

    return job;
  }

  public async sendBatch<T = any>(
    queueOrJobs: string | EnqueueMessageDto<T>[],
    batchDtos?: Array<Omit<EnqueueMessageDto<T>, 'queue'> & { queue?: string }>
  ): Promise<QueueMessage<T>[]> {
    const jobs: EnqueueMessageDto<T>[] =
      typeof queueOrJobs === 'string'
        ? (batchDtos || []).map((item) => ({
            ...item,
            queue: queueOrJobs,
          }))
        : queueOrJobs;

    if (!jobs || jobs.length === 0) return [];
    const resolvedCache = new Map<string, string>();
    const normalizedJobs: EnqueueMessageDto<T>[] = [];
    for (const item of jobs) {
      const resolvedQueue = await this.resolveAndValidateQueueName(item.queue, resolvedCache);
      normalizedJobs.push({ ...item, queue: resolvedQueue });
    }

    const created = await this.driver.sendBatch(normalizedJobs);
    const touchedQueues = new Set<string>();
    let earliestDelayed: number | null = null;

    for (let i = 0; i < created.length; i++) {
      const job = created[i];
      const dto = normalizedJobs[i];
      if (dto?.delaySeconds && dto.delaySeconds > 0) {
        const ts = new Date(job.availableAt).getTime();
        if (earliestDelayed === null || ts < earliestDelayed) {
          earliestDelayed = ts;
        }
      } else {
        touchedQueues.add(job.queue);
      }
    }

    for (const q of touchedQueues) {
      this.wakeWorker(q);
    }
    if (earliestDelayed !== null) {
      this.scheduleDelayedAt(earliestDelayed);
    }

    return created;
  }

  public async claim<T = any>(
    queueName: string,
    visibilityTimeoutSeconds = 30,
    limit = 1,
    claimedBy = this.workerId
  ): Promise<QueueMessage<T>[]> {
    return this.driver.claim<T>(queueName, claimedBy, visibilityTimeoutSeconds, limit);
  }

  public async touch(messageId: string, extensionSeconds = 30, claimToken?: string | null): Promise<boolean> {
    if (!this.isDbAvailable()) return false;
    return this.driver.touch(messageId, extensionSeconds, claimToken);
  }

  public async complete(messageId: string, result?: any, claimToken?: string | null): Promise<boolean> {
    if (!this.isDbAvailable()) return false;
    const job = await this.driver.getMessage(messageId);
    const ok = await this.driver.complete(messageId, result, claimToken);
    if (ok && job) {
      this.wakeWorker(job.queue);
    }
    return ok;
  }

  public async fail(messageId: string, error: string, backoffDelayMs?: number, claimToken?: string | null): Promise<MessageFailResult> {
    if (!this.isDbAvailable()) {
      return { retried: false, deadLettered: false, attempts: 0 };
    }
    const job = await this.driver.getMessage(messageId);
    const res = await this.driver.fail(messageId, error, backoffDelayMs, claimToken);
    if (res.retried) {
      this.logService?.emit({
        category: 'queue',
        stream: `queue:${job?.queue || 'default'}`,
        level: 'warn',
        message: `Queue job '${messageId}' scheduled for retry (attempt ${res.attempts}): ${error}`,
        data: { messageId, queue: job?.queue, attempts: res.attempts, error },
      }, { skipConsole: true });
      const updatedJob = await this.driver.getMessage(messageId);
      if (updatedJob) {
        const availMs = new Date(updatedJob.availableAt).getTime();
        if (availMs <= Date.now()) {
          this.wakeWorker(updatedJob.queue);
        } else {
          this.scheduleDelayedAt(availMs);
        }
      }
    } else if (res.deadLettered && job) {
      console.warn(`[QueueService] Job '${messageId}' in queue '${job.queue}' transitioned to dead_letter after ${res.attempts} attempt(s) (error: ${error})`);
      this.logService?.emit({
        category: 'queue',
        stream: `queue:${job.queue}`,
        level: 'error',
        message: `Queue job '${messageId}' moved to dead_letter after ${res.attempts} attempt(s): ${error}`,
        data: { messageId, queue: job.queue, attempts: res.attempts, error },
      }, { skipConsole: true });
      try {
        this.eventBus?.emit('queue:dead_letter', {
          messageId,
          queue: job.queue,
          error,
          attempts: res.attempts,
          job,
        });
      } catch {}
      const cfg = await this.driver.getQueue(job.queue);
      if (cfg?.deadLetterQueue) {
        this.wakeWorker(cfg.deadLetterQueue);
      }
    }
    return res;
  }

  public async cancel(messageId: string): Promise<boolean> {
    if (!this.isDbAvailable()) return false;
    return this.driver.cancel(messageId);
  }

  public async deleteMessage(messageId: string): Promise<boolean> {
    return this.cancel(messageId);
  }

  public async forceSkipMessage(messageId: string, reason = 'Force-skipped to DLQ by operator'): Promise<boolean> {
    if (!this.isDbAvailable()) return false;
    const msg = await this.driver.getMessage(messageId);
    if (!msg) return false;
    const ok = await this.driver.forceDeadLetter(messageId, reason);
    if (ok) {
      this.wakeWorker(msg.queue);
      const cfg = await this.driver.getQueue(msg.queue);
      if (cfg?.deadLetterQueue) {
        this.wakeWorker(cfg.deadLetterQueue);
      }
    }
    return ok;
  }

  public async forceDeadLetter(messageId: string, reason?: string): Promise<boolean> {
    return this.forceSkipMessage(messageId, reason);
  }

  public async defer(messageId: string, delayMs = 250, reason?: string): Promise<boolean> {
    if (!this.isDbAvailable()) return false;
    return this.driver.defer(messageId, delayMs, reason);
  }

  public async retryDeadLetterJobs(queueName: string, limit = 100): Promise<number> {
    return this.retryDeadLetterMessages(queueName, limit);
  }

  public async retryDeadLetterMessages(queueName: string, limit = 100): Promise<number> {
    const queuesToWake = new Set<string>([queueName]);
    const count = await this.driver.retryDeadLetterMessages(queueName, limit, (q) => {
      queuesToWake.add(q);
    });
    if (count > 0) {
      for (const q of queuesToWake) {
        this.wakeWorker(q);
      }
    }
    return count;
  }

  public async retryJob(jobId: string): Promise<boolean> {
    return this.retryMessage(jobId);
  }

  public async retryMessage(messageId: string): Promise<boolean> {
    if (!this.isDbAvailable()) return false;
    const queuesToWake = new Set<string>();
    const ok = await this.driver.retryMessage(messageId, (queue) => {
      queuesToWake.add(queue);
    });
    if (ok) {
      for (const q of queuesToWake) {
        this.wakeWorker(q);
      }
    }
    return ok;
  }

  public async reclaimOrphaned(
    queueName?: string,
    options: ReclaimOrphanedOptions = {}
  ): Promise<number> {
    if (!this.isDbAvailable()) return 0;
    const dlqsToWake = new Set<string>();
    const count = await this.driver.reclaimOrphaned(queueName, options, (dlq) => {
      dlqsToWake.add(dlq);
    });
    if (count > 0) {
      if (queueName) {
        this.wakeWorker(queueName);
      } else {
        await this.wakePendingQueuesFromStorage();
      }
    }
    for (const dlq of dlqsToWake) {
      this.wakeWorker(dlq);
    }
    return count;
  }

  public async cleanup(retentionDays?: number, queueName?: string): Promise<number> {
    if (!this.isDbAvailable()) return 0;
    const days = retentionDays !== undefined ? retentionDays : (this.config?.queueJobRetentionDays ?? 7);
    return this.driver.cleanup(days, queueName);
  }

  public async purge(queueName: string, status?: string): Promise<number> {
    if (!this.isDbAvailable()) return 0;
    return this.driver.purge(queueName, status);
  }

  public async getJob<T = any>(jobId: string): Promise<QueueMessage<T> | null> { return this.getMessage<T>(jobId); }
  public async getJobs<T = any>(options: GetMessagesOptions = {}): Promise<{ items: QueueMessage<T>[]; total: number }> { return this.getMessages<T>(options); }
  public async getMessage<T = any>(messageId: string): Promise<QueueMessage<T> | null> {
    return this.driver.getMessage<T>(messageId);
  }

  public async getMessages<T = any>(options: GetMessagesOptions = {}): Promise<{ items: QueueMessage<T>[]; total: number }> {
    return this.driver.getMessages<T>(options);
  }

  public async getStats(queueName?: string, includeSystem = false): Promise<QueueStats> {
    return this.driver.getStats(queueName, includeSystem);
  }

  // ==========================================
  // Stateless DB-Driven Worker Execution Loop
  // ==========================================

  private async drainQueue(queueName: string): Promise<void> {
    if (this.isClosing || this.isDisposed || !this.isDbAvailable()) return;
    if (this.drainingQueues.has(queueName)) {
      // Another drain cycle is currently claiming for this queue; mark pendingWake so it re-checks after
      this.pendingWake.add(queueName);
      return;
    }

    this.drainingQueues.add(queueName);
    try {
      // Read queue config directly from driver (single source of truth)
      const config = (await this.driver.getQueue(queueName)) || undefined;
      const memoryHandler = this.resolveMemoryHandler(queueName);
      const hasTargetFunction = Boolean(config?.targetFunction);

      // If no programmatic/prefix handler and no targetFunction in DB, this queue is externally polled only
      if (!memoryHandler && !hasTargetFunction) {
        return;
      }

      const concurrency = config?.concurrency && config.concurrency > 0 ? config.concurrency : 25;
      const visibilityTimeout = config?.visibilityTimeoutSeconds ?? 30;

      // Coordinate claiming with available serverless function capacity
      let effectiveLimit = concurrency;
      if (hasTargetFunction && this.functionService) {
        const availableFunctionCapacity = Math.max(
          0,
          this.functionService.getMaxConcurrent() - this.functionService.getActiveExecutions()
        );
        effectiveLimit = Math.min(concurrency, availableFunctionCapacity);
      }

      if (effectiveLimit <= 0) {
        // Function capacity is temporarily saturated; schedule re-check in 100ms
        this.scheduleDelayedAt(Date.now() + 100);
        return;
      }

      if (this.isClosing || this.isDisposed) {
        return;
      }

      // Driver atomically checks active 'processing' count in SQLite against concurrency limit
      // and claims up to `effectiveLimit` available slots in a single transaction
      const claimed = await this.driver.claim(queueName, this.workerId, visibilityTimeout, effectiveLimit);
      if (!claimed || claimed.length === 0) {
        void this.scheduleNextDelayedWake(queueName);
        return;
      }

      for (const job of claimed) {
        const jobPromise = this.executeClaimedMessage(queueName, job, config, memoryHandler).catch((err) => {
          console.warn(`[QueueService] Unhandled error executing job '${job.id}' in '${queueName}': ${err?.message || err}`);
        });
        this.inFlightJobs.add(jobPromise);
        void jobPromise.finally(() => {
          this.inFlightJobs.delete(jobPromise);
        });
      }
    } catch (err: any) {
      if (!this.isClosing && !this.isDisposed && this.isDbAvailable()) {
        console.warn(`[QueueService] Error draining queue '${queueName}': ${err.message}`);
      }
    } finally {
      this.drainingQueues.delete(queueName);
      if (this.pendingWake.has(queueName) && !this.isClosing && !this.isDisposed) {
        this.pendingWake.delete(queueName);
        this.wakeWorker(queueName);
      }
    }
  }

  private async executeClaimedMessage(
    queueName: string,
    job: QueueMessage,
    config?: QueueConfig,
    memoryHandler?: MessageHandler<any, any>
  ): Promise<void> {
    try {
      const handler = memoryHandler || this.resolveMemoryHandler(queueName);
      if (handler) {
        const result = await handler(job);
        if (!this.isDisposed && this.isDbAvailable()) {
          await this.driver.complete(job.id, result, job.claimToken || undefined);
        }
      } else if (config?.targetFunction) {
        if (!this.functionService) {
          throw new Error(`FunctionService is not available to execute targetFunction '${config.targetFunction}'`);
        }

        const fnResult = await this.functionService.executeQueueMessage(
          config.targetFunction,
          job,
          { id: `job:${job.id}`, isAdmin: false, queue: queueName }
        );

        if (fnResult.status !== 'success' || fnResult.statusCode >= 400) {
          const errMsg =
            fnResult.error ||
            (typeof fnResult.body === 'object' && fnResult.body?.error
              ? String(fnResult.body.error)
              : `Function '${config.targetFunction}' failed with status ${fnResult.statusCode}`);
          const err: any = new Error(errMsg);
          if (fnResult.statusCode === 429) {
            err.statusCode = 429;
          }
          throw err;
        }

        if (!this.isDisposed && this.isDbAvailable()) {
          await this.driver.complete(job.id, fnResult.body, job.claimToken || undefined);
        }
      }
    } catch (err: any) {
      try {
        if (!this.isDisposed && this.isDbAvailable()) {
          const isCapacityLimit =
            (err as any)?.statusCode === 429 ||
            err instanceof FunctionConcurrencyLimitError ||
            /concurrency limit reached/i.test(err?.message || '');

          if (isCapacityLimit) {
            // Defer capacity-rejected jobs without incrementing their execution-attempt budget
            const deferDelayMs = Math.max(50, Math.min(config?.backoffDelayMs ?? 200, 200));
            await this.driver.defer(
              job.id,
              deferDelayMs,
              err.message || 'Serverless function concurrency limit reached (deferred)'
            );
            this.scheduleDelayedAt(Date.now() + deferDelayMs);
          } else {
            const errMsg = err?.message || String(err);
            await this.fail(job.id, errMsg, config?.backoffDelayMs, job.claimToken || undefined);
          }
        }
      } catch (innerErr: any) {
        console.warn(`[QueueService] Error finalizing failed job '${job.id}' in '${queueName}': ${innerErr?.message || innerErr}`);
      }
    } finally {
      // As soon as this job finishes and frees its 'processing' row in SQLite, wake the queue to claim next
      if (!this.isClosing && !this.isDisposed && this.isDbAvailable()) {
        this.wakeWorker(queueName);
      }
    }
  }

  private scheduleDelayedAt(targetMs: number): void {
    if (this.isClosing || this.isDisposed) return;
    if (this.nextDelayedTargetMs !== null && this.nextDelayedTargetMs <= targetMs && this.delayedTimer) {
      return;
    }

    if (this.delayedTimer) {
      clearTimeout(this.delayedTimer);
      this.delayedTimer = null;
    }

    const delayMs = Math.max(5, targetMs - Date.now());
    this.nextDelayedTargetMs = targetMs;

    this.delayedTimer = setTimeout(() => {
      try {
        this.delayedTimer = null;
        this.nextDelayedTargetMs = null;
        if (this.isClosing || this.isDisposed || !this.isDbAvailable()) return;
        void this.wakePendingQueuesFromStorage();
        void this.scheduleNextDelayedWake();
      } catch {
        // ignore
      }
    }, Math.min(delayMs, 2147483647));

    if (typeof this.delayedTimer.unref === 'function') {
      this.delayedTimer.unref();
    }
  }

  private async scheduleNextDelayedWake(queueName?: string): Promise<void> {
    if (this.isClosing || this.isDisposed || !this.isDbAvailable()) return;
    try {
      const nextIso = await this.driver.getNextDelayedTimestamp(queueName);
      if (nextIso) {
        const targetMs = new Date(nextIso).getTime();
        if (!isNaN(targetMs)) {
          this.scheduleDelayedAt(targetMs);
        }
      }
    } catch {
      // ignore
    }
  }

  public async close(): Promise<void> {
    return this.dispose();
  }

  public async dispose(): Promise<void> {
    if (this.isDisposed) return;
    if (this.closePromise) return this.closePromise;

    this.closePromise = (async () => {
      this.isClosing = true;
      this.startPromise = undefined;
      this.resetPromise = undefined;
      this.pendingWake.clear();
      this.drainingQueues.clear();
      if (this.delayedTimer) {
        clearTimeout(this.delayedTimer);
        this.delayedTimer = null;
      }
      if (this.reclaimTimer) {
        clearInterval(this.reclaimTimer);
        this.reclaimTimer = null;
      }
      if (this.cleanupTimer) {
        clearInterval(this.cleanupTimer);
        this.cleanupTimer = null;
      }

      // Await all in-flight job executions and their driver complete/fail calls
      if (this.inFlightJobs.size > 0) {
        await Promise.allSettled(Array.from(this.inFlightJobs));
      }

      this.isDisposed = true;
      this.isClosing = false;

      if (this.resolvedDriver) {
        try {
          await this.resolvedDriver.close();
        } catch {}
      }
    })();

    try {
      await this.closePromise;
    } finally {
      this.closePromise = undefined;
    }
  }
}
