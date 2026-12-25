import type { RuntimeRole } from '@nodestackapp/contracts';
import type { QueueService } from '../messaging/queue/QueueService';
import type { QueueMessage } from '../messaging/queue/types';
import type { BackupService } from './BackupService';
import type {
  BackupRetentionPolicy,
  BackupTargetName,
  CreateBackupOptions,
} from './types';

export type BackupQueueJobPayload =
  | {
      readonly action: 'create';
      readonly options: CreateBackupOptions;
    }
  | {
      readonly action: 'compact';
      readonly scope: 'tenant' | 'host' | 'system';
      readonly tenant?: string;
      readonly backupId?: string;
      readonly targets?: readonly BackupTargetName[];
    }
  | {
      readonly action: 'gc';
      readonly scope: 'tenant' | 'host' | 'system';
      readonly tenant?: string;
      readonly targets?: readonly BackupTargetName[];
      readonly policy?: BackupRetentionPolicy;
    }
  | {
      readonly action: 'scrub';
      readonly tenantSlug: string;
      readonly targets?: readonly BackupTargetName[];
    }
  | {
      readonly action: 'purge-tenant';
      readonly tenantSlug: string;
      readonly requestedBy: string;
      readonly reason: string;
      readonly targets?: readonly BackupTargetName[];
    };

export interface EnqueueBackupJobOptions {
  readonly wait?: boolean;
  readonly waitTimeoutMs?: number;
}

export interface BackupJobStatusView {
  readonly jobId: string;
  readonly queue: string;
  readonly status: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly payload: BackupQueueJobPayload;
  readonly result: any;
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

/**
 * Programmatic `_system:backup` (tenant) and `_system:backup:host` (host) queue worker
 * built directly on NodeStack's durable `QueueService` (CRD §8.3).
 *
 * - Hidden system queues (`isSystem: true`, `concurrency: 1`, `strictOrder: true`)
 * - Role-gated worker execution (`all-in-one` and `worker` ONLY; gateways/schedulers enqueue only)
 * - Heartbeat visibility extension via `queue.touch()` during long Zstd/S3/compaction jobs
 * - Zero bespoke job table: `getJobStatus()` reads `queue.getMessage(jobId)` directly
 */
export class BackupQueueWorker {
  public static readonly TENANT_QUEUE_NAME = '_system:backup';
  public static readonly HOST_QUEUE_NAME = '_system:backup:host';
  private static readonly VISIBILITY_TIMEOUT_SECONDS = 300;
  private static readonly TOUCH_INTERVAL_MS = 60_000;

  constructor(
    private readonly backupService: BackupService,
    private readonly role: RuntimeRole = 'all-in-one'
  ) {}

  public shouldExecuteJobs(): boolean {
    return this.role === 'all-in-one' || this.role === 'worker';
  }

  /**
   * Provisions the hidden `_system:backup` queue on a tenant's `QueueService` and
   * registers its worker handler when running in `all-in-one` or `worker` role.
   */
  public async bindTenantQueue(queue: QueueService): Promise<void> {
    await this.ensureQueueConfig(queue, BackupQueueWorker.TENANT_QUEUE_NAME);
    if (this.shouldExecuteJobs()) {
      queue.registerWorker(BackupQueueWorker.TENANT_QUEUE_NAME, async (job) => {
        return await this.executeWithHeartbeat(queue, job);
      });
    }
  }

  /**
   * Provisions the hidden `_system:backup:host` queue on `defaultApp.queue` and
   * registers its worker handler when running in `all-in-one` or `worker` role.
   */
  public async bindHostQueue(queue: QueueService): Promise<void> {
    await this.ensureQueueConfig(queue, BackupQueueWorker.HOST_QUEUE_NAME);
    if (this.shouldExecuteJobs()) {
      queue.registerWorker(BackupQueueWorker.HOST_QUEUE_NAME, async (job) => {
        return await this.executeWithHeartbeat(queue, job);
      });
    }
  }

  public async enqueueTenantJob(
    queue: QueueService,
    payload: BackupQueueJobPayload,
    options?: EnqueueBackupJobOptions
  ): Promise<BackupJobStatusView> {
    await this.ensureQueueConfig(queue, BackupQueueWorker.TENANT_QUEUE_NAME);
    const msg = await queue.send<BackupQueueJobPayload>({
      queue: BackupQueueWorker.TENANT_QUEUE_NAME,
      payload,
      maxAttempts: 1,
    });
    if (options?.wait) {
      return await this.awaitJobCompletion(queue, msg.id, options.waitTimeoutMs ?? 30_000);
    }
    return BackupQueueWorker.toStatusView(msg);
  }

  public async enqueueHostJob(
    queue: QueueService,
    payload: BackupQueueJobPayload,
    options?: EnqueueBackupJobOptions
  ): Promise<BackupJobStatusView> {
    await this.ensureQueueConfig(queue, BackupQueueWorker.HOST_QUEUE_NAME);
    const msg = await queue.send<BackupQueueJobPayload>({
      queue: BackupQueueWorker.HOST_QUEUE_NAME,
      payload,
      maxAttempts: 1,
    });
    if (options?.wait) {
      return await this.awaitJobCompletion(queue, msg.id, options.waitTimeoutMs ?? 30_000);
    }
    return BackupQueueWorker.toStatusView(msg);
  }

  public async getJobStatus(queue: QueueService, jobId: string): Promise<BackupJobStatusView | null> {
    const msg = await queue.getMessage<BackupQueueJobPayload>(jobId);
    if (!msg) return null;
    if (
      msg.queue !== BackupQueueWorker.TENANT_QUEUE_NAME &&
      msg.queue !== BackupQueueWorker.HOST_QUEUE_NAME
    ) {
      return null;
    }
    return BackupQueueWorker.toStatusView(msg);
  }

  private async ensureQueueConfig(queue: QueueService, queueName: string): Promise<void> {
    const existing = await queue.getQueue(queueName).catch(() => null);
    if (!existing) {
      await queue.upsertQueue({
        name: queueName,
        concurrency: 1,
        visibilityTimeoutSeconds: BackupQueueWorker.VISIBILITY_TIMEOUT_SECONDS,
        maxAttempts: 1,
        backoffDelayMs: 0,
        isSystem: true,
        strictOrder: true,
      });
    }
  }

  private async executeWithHeartbeat(
    queue: QueueService,
    job: QueueMessage<BackupQueueJobPayload>
  ): Promise<any> {
    const timer = setInterval(() => {
      void queue
        .touch(job.id, BackupQueueWorker.VISIBILITY_TIMEOUT_SECONDS, job.claimToken)
        .catch(() => {});
    }, BackupQueueWorker.TOUCH_INTERVAL_MS);
    timer.unref?.();

    try {
      const payload = job.payload;
      if (!payload || typeof payload !== 'object') {
        throw new Error('Invalid backup queue job payload');
      }

      switch (payload.action) {
        case 'create':
          return await this.backupService.createBackup(payload.options);
        case 'compact':
          return await this.backupService.compactBackup({
            scope: payload.scope,
            tenant: payload.tenant,
            backupId: payload.backupId,
            targets: payload.targets,
          });
        case 'gc':
          return await this.backupService.runRetentionGc({
            scope: payload.scope,
            tenant: payload.tenant,
            targets: payload.targets,
            policy: payload.policy,
          });
        case 'scrub':
          return await this.backupService.scrubBackups({
            tenantSlug: payload.tenantSlug,
            targets: payload.targets,
          });
        case 'purge-tenant':
          return await this.backupService.purgeTenant({
            tenantSlug: payload.tenantSlug,
            requestedBy: payload.requestedBy,
            reason: payload.reason,
            targets: payload.targets,
          });
        default:
          throw new Error(`Unsupported backup queue action '${String((payload as any).action)}'`);
      }
    } finally {
      clearInterval(timer);
    }
  }

  private async awaitJobCompletion(
    queue: QueueService,
    jobId: string,
    timeoutMs: number
  ): Promise<BackupJobStatusView> {
    const deadline = Date.now() + Math.max(500, timeoutMs);
    while (Date.now() < deadline) {
      const view = await this.getJobStatus(queue, jobId);
      if (
        view &&
        (view.status === 'completed' || view.status === 'failed' || view.status === 'dead_letter')
      ) {
        return view;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const finalView = await this.getJobStatus(queue, jobId);
    if (!finalView) {
      throw new Error(`Backup job '${jobId}' not found`);
    }
    return finalView;
  }

  private static toStatusView(msg: QueueMessage<BackupQueueJobPayload>): BackupJobStatusView {
    return {
      jobId: msg.id,
      queue: msg.queue,
      status: msg.status,
      attempts: msg.attempts,
      maxAttempts: msg.maxAttempts,
      payload: msg.payload,
      result: msg.result ?? null,
      error: msg.error ?? null,
      createdAt: msg.created,
      updatedAt: msg.updated,
      completedAt: msg.status === 'completed' ? msg.updated : null,
    };
  }
}
