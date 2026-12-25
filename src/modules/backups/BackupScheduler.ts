import type { RuntimeRole } from '@nodestackapp/contracts';
import type { ILeaseManager } from '../../contracts/distributed';
import type { ILifecycleParticipant } from '../../kernel/di/IServiceModule';
import { CronParser } from '../../kernel/time/CronParser';
import type { QueueService } from '../messaging/queue/QueueService';
import type { BackupConfigService, HostBackupSchedule } from './BackupConfigService';
import type { BackupQueueWorker } from './BackupQueueWorker';

/**
 * Role-gated host backup scheduler (CRD §8.3 & §9).
 *
 * Runs ONLY on `all-in-one` and `scheduler` nodes. Acquires leader lease
 * `backup:lock:scheduler` before evaluating due host backup schedules and
 * enqueuing jobs onto `_system:backup:host` for `worker` / `all-in-one` execution.
 */
export class BackupScheduler implements ILifecycleParticipant {
  public readonly name = 'BackupScheduler';
  private static readonly LEASE_KEY = 'backup:lock:scheduler';
  private static readonly POLL_INTERVAL_MS = 30_000;

  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly role: RuntimeRole,
    private readonly configService: BackupConfigService,
    private readonly worker: BackupQueueWorker,
    private readonly getHostQueue: () => QueueService | undefined,
    private readonly leaseManager?: ILeaseManager
  ) {}

  public shouldRun(): boolean {
    return this.role === 'all-in-one' || this.role === 'scheduler';
  }

  public async start(): Promise<void> {
    if (!this.shouldRun() || this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        console.warn(`[BackupScheduler] tick error: ${err?.message || err}`);
      });
    }, BackupScheduler.POLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Evaluates due host backup schedules under leader election and enqueues due
   * host backup jobs onto `_system:backup:host`.
   */
  public async tick(now: Date = new Date()): Promise<string[]> {
    if (!this.shouldRun()) return [];
    const hostQueue = this.getHostQueue();
    if (!hostQueue) return [];

    let lease: any = null;
    if (this.leaseManager) {
      lease = await this.leaseManager.acquire(BackupScheduler.LEASE_KEY, 25_000);
      if (!lease) return [];
    }

    const enqueuedJobIds: string[] = [];
    try {
      const schedules = await this.configService.listHostSchedules();
      const nowMs = now.getTime();

      for (const sched of schedules) {
        if (!sched.enabled || !sched.nextRunAt) continue;
        const dueMs = Date.parse(sched.nextRunAt);
        if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

        const nextOccurrence = CronParser.getNextRun(sched.cronExpression, sched.timezone, now);
        const nextRunAt = nextOccurrence ? nextOccurrence.date.toISOString() : null;

        try {
          const job = await this.enqueueScheduledBackup(hostQueue, sched);
          enqueuedJobIds.push(job.jobId);
          await this.configService.recordHostScheduleRun(sched.id, {
            status: 'succeeded',
            jobId: job.jobId,
            error: null,
            nextRunAt,
          });
        } catch (err: any) {
          await this.configService.recordHostScheduleRun(sched.id, {
            status: 'failed',
            error: err?.message || String(err),
            nextRunAt,
          });
        }
      }
    } finally {
      if (lease && this.leaseManager) {
        await this.leaseManager.release(lease).catch(() => {});
      }
    }

    return enqueuedJobIds;
  }

  private async enqueueScheduledBackup(
    hostQueue: QueueService,
    sched: HostBackupSchedule
  ): Promise<{ jobId: string }> {
    const cfg = await this.configService.getPublicConfig();
    const job = await this.worker.enqueueHostJob(hostQueue, {
      action: 'create',
      options: {
        scope: 'host',
        targets: sched.targets,
        includeFiles: sched.includeFiles ?? cfg.tier3.includeFiles,
        includeEphemeralTables: sched.includeEphemeralTables ?? cfg.tier3.includeEphemeralTables,
        preferReplica: cfg.tier1.preferReplica,
        pin: sched.pin,
        label: sched.label || `schedule:${sched.name}`,
      },
    });
    // Always enforce the global Tier 3 retention policy right after each scheduled host backup
    await this.worker.enqueueHostJob(hostQueue, {
      action: 'gc',
      scope: 'host',
      targets: sched.targets,
      policy: cfg.tier3.retention,
    });
    return { jobId: job.jobId };
  }
}
