import { randomUUID } from 'node:crypto';
import type { ILeaseManager, LeaseHandle } from '../../contracts/distributed';
import type { CronRunLog, CronRunStatus, CronSchedule } from './cron/types';
import { generateId } from '../../kernel/id';
import { getNextCronOccurrence, type ScheduleRepository } from './ScheduleRepository';
import type {
  CronTargetExecutorRegistry,
  ExtendedCronExecutionResult,
  ExtendedCronTargetContext,
} from './executors/CronTargetExecutors';

export interface CronSchedulerLoopDeps {
  readonly appName: string;
  readonly repo: ScheduleRepository;
  readonly executors: CronTargetExecutorRegistry;
  readonly leaseManager?: ILeaseManager;
  readonly eventBus?: any;
  readonly getLogService: () => any;
  readonly isDbAvailable: () => boolean;
}

/**
 * Coordinates the cron wake timer, optional distributed leader election via `ILeaseManager`,
 * CAS DB schedule leases, misfire policies, retry backoff, and circuit-breaker auto-pausing.
 */
export class CronSchedulerLoop {
  private readonly instanceId = generateId('trc');
  private loopTimer: NodeJS.Timeout | null = null;
  private isTicking = false;
  private isDisposed = false;
  private consecutiveErrors = 0;
  private lastScheduledDelayMs = 0;
  private readonly activeRenewals = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: CronSchedulerLoopDeps) {}

  public getLastScheduledDelayMs(): number {
    return this.lastScheduledDelayMs;
  }

  public getActiveRenewals(): Map<string, NodeJS.Timeout> {
    return this.activeRenewals;
  }

  public resetDisposed(): void {
    this.isDisposed = false;
    this.consecutiveErrors = 0;
  }

  public dispose(): void {
    this.isDisposed = true;
    this.clearTimers();
  }

  public clearTimers(): void {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    for (const timer of this.activeRenewals.values()) {
      clearInterval(timer);
    }
    this.activeRenewals.clear();
  }

  public scheduleNextWake(minDelayMs = 50): void {
    if (this.isDisposed || !this.deps.isDbAvailable()) return;

    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }

    const boundedMin = Math.max(50, Math.min(minDelayMs, 15_000));
    this.lastScheduledDelayMs = boundedMin;

    void (async () => {
      try {
        const row = await this.deps.repo
          .getDb()
          .get<any>(
            'SELECT nextRunAt FROM _cron_schedules WHERE enabled = 1 AND nextRunAt IS NOT NULL ORDER BY nextRunAt ASC LIMIT 1'
          );
        let delayMs = 15_000;
        if (row?.nextRunAt) {
          delayMs = Math.min(Math.max(boundedMin, new Date(row.nextRunAt).getTime() - Date.now()), 15_000);
        } else if (boundedMin > 50) {
          delayMs = Math.max(boundedMin, delayMs);
        }
        this.lastScheduledDelayMs = delayMs;
        if (!this.isDisposed) {
          this.loopTimer = setTimeout(() => void this.tick(), delayMs);
        }
      } catch {
        const fallbackDelay = Math.max(boundedMin, 15_000);
        this.lastScheduledDelayMs = fallbackDelay;
        if (!this.isDisposed) {
          this.loopTimer = setTimeout(() => void this.tick(), fallbackDelay);
        }
      }
    })();
  }

  public async tick(): Promise<void> {
    if (this.isTicking || this.isDisposed || !this.deps.isDbAvailable()) return;
    this.isTicking = true;

    let minWakeDelayMs = 50;
    try {
      let claimed: Array<{ schedule: CronSchedule; claimToken: string }> = [];
      let leaderLease: LeaseHandle | null = null;
      const claimNow = new Date();

      try {
        if (this.deps.leaseManager) {
          leaderLease = await this.deps.leaseManager.acquire(
            `scheduler:leader:${this.deps.appName}`,
            30_000
          );
          if (!leaderLease) {
            // Another cluster node holds the leader lease: back off instead of hot-spinning at 50ms
            minWakeDelayMs = 1_000 + Math.floor(Math.random() * 250);
            return;
          }
        }

        const nowIso = claimNow.toISOString();
        await this.deps.repo.cleanStaleLeases();

        const dueRows = await this.deps.repo
          .getDb()
          .all<any>(
            'SELECT * FROM _cron_schedules WHERE enabled = 1 AND nextRunAt IS NOT NULL AND nextRunAt <= ? ORDER BY nextRunAt ASC LIMIT 50',
            nowIso
          );

        claimed = await this.claimDueSchedules(dueRows || [], claimNow, nowIso);
        this.consecutiveErrors = 0;
      } finally {
        // Release leader lease immediately after CAS claiming; per-row claimToken + renewal guards execution
        if (leaderLease && this.deps.leaseManager) {
          try {
            await this.deps.leaseManager.release(leaderLease);
          } catch {
            // ignore
          }
        }
      }

      if (claimed.length > 0) {
        await this.dispatchClaimedSchedules(claimed, claimNow);
      }
    } catch {
      this.consecutiveErrors = Math.min(this.consecutiveErrors + 1, 5);
      minWakeDelayMs = Math.min(5_000, 1_000 * 2 ** (this.consecutiveErrors - 1));
    } finally {
      this.isTicking = false;
      this.scheduleNextWake(minWakeDelayMs);
    }
  }

  public async executeTarget(
    schedule: CronSchedule,
    scheduledAt: Date,
    isCatchUp: boolean,
    claimToken: string,
    isManual = false
  ): Promise<CronRunLog> {
    const db = this.deps.repo.getDb();
    const runId = generateId('crr');
    const startedAt = new Date();
    const startedAtIso = startedAt.toISOString();
    const scheduledAtIso = scheduledAt.toISOString();

    await db.run(
      `INSERT INTO _cron_runs (
        id, scheduleId, scheduleName, targetType, targetId, scheduledAt, startedAt,
        finishedAt, durationMs, status, isCatchUp, attempt, executionRefId, output, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 'running', ?, 1, NULL, NULL, NULL)`,
      runId,
      schedule.id,
      schedule.name,
      schedule.targetType,
      schedule.targetId,
      scheduledAtIso,
      startedAtIso,
      isCatchUp ? 1 : 0
    );

    const renewalTimer = this.startRenewalTimer(runId, schedule.id, claimToken);
    const execOutcome = await this.runWithRetries(
      schedule,
      scheduledAtIso,
      startedAtIso,
      isCatchUp,
      isManual,
      renewalTimer,
      runId
    );

    const finishedAt = new Date();
    const finishedAtIso = finishedAt.toISOString();
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());

    await db.run(
      `UPDATE _cron_runs
       SET finishedAt = ?, durationMs = ?, status = ?, isCatchUp = ?, attempt = ?, executionRefId = ?, output = ?, error = ?
       WHERE id = ?`,
      finishedAtIso,
      durationMs,
      execOutcome.status,
      isCatchUp ? 1 : 0,
      execOutcome.attemptNumber,
      execOutcome.executionRefId,
      execOutcome.output,
      execOutcome.error,
      runId
    );

    this.emitCronLog(schedule, runId, execOutcome, durationMs, isCatchUp);
    await this.updateSchedulePostRun(
      schedule.id,
      startedAtIso,
      execOutcome.status,
      execOutcome.error,
      claimToken,
      isManual
    );
    await this.deps.repo.pruneRunHistory(schedule.id, 100);

    const runLog: CronRunLog = {
      id: runId,
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      targetType: schedule.targetType,
      targetId: schedule.targetId,
      scheduledAt: scheduledAtIso,
      startedAt: startedAtIso,
      finishedAt: finishedAtIso,
      durationMs,
      status: execOutcome.status,
      isCatchUp,
      attempt: execOutcome.attemptNumber,
      executionRefId: execOutcome.executionRefId,
      output: execOutcome.output,
      error: execOutcome.error,
    };

    try {
      this.deps.eventBus?.emit('cron:run', runLog);
    } catch {
      // ignore
    }

    return runLog;
  }

  private async claimDueSchedules(
    rows: readonly any[],
    now: Date,
    nowIso: string
  ): Promise<Array<{ schedule: CronSchedule; claimToken: string }>> {
    const db = this.deps.repo.getDb();
    const claimed: Array<{ schedule: CronSchedule; claimToken: string }> = [];

    for (const row of rows) {
      if (this.isDisposed) break;
      const schedule = this.deps.repo.mapRowToSchedule(row);

      if (schedule.expiresAt && new Date(schedule.expiresAt).getTime() <= now.getTime()) {
        await db.run(
          `UPDATE _cron_schedules
           SET enabled = 0, nextRunAt = NULL, lastError = 'Schedule expired',
               leaseOwner = NULL, leaseExpiresAt = NULL, claimToken = NULL
           WHERE id = ?`,
          schedule.id
        );
        try {
          this.deps.eventBus?.emit('cron:expired', {
            scheduleId: schedule.id,
            scheduleName: schedule.name,
          });
        } catch {
          // ignore
        }
        continue;
      }

      const claimToken = randomUUID();
      const leaseExpiry = new Date(Date.now() + 60_000).toISOString();
      const leaseRes = await db.run(
        `UPDATE _cron_schedules
         SET leaseOwner = ?, leaseExpiresAt = ?, claimToken = ?
         WHERE id = ? AND nextRunAt = ? AND (leaseExpiresAt IS NULL OR leaseExpiresAt <= ?)`,
        this.instanceId,
        leaseExpiry,
        claimToken,
        schedule.id,
        schedule.nextRunAt,
        nowIso
      );
      if (Number(leaseRes?.changes || 0) > 0) {
        claimed.push({ schedule, claimToken });
      }
    }
    return claimed;
  }

  private async dispatchClaimedSchedules(
    claimed: readonly { schedule: CronSchedule; claimToken: string }[],
    now: Date
  ): Promise<void> {
    if (claimed.length === 0) return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < claimed.length && !this.isDisposed) {
        const item = claimed[cursor++];
        if (!item) break;
        try {
          await this.processDueSchedule(item.schedule, now, item.claimToken);
        } catch {
          // Guarded inside processDueSchedule
        }
      }
    };
    const workerCount = Math.min(10, claimed.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  private async processDueSchedule(
    schedule: CronSchedule,
    now: Date,
    claimToken: string
  ): Promise<void> {
    const scheduledTime = schedule.nextRunAt ? new Date(schedule.nextRunAt).getTime() : now.getTime();
    try {
      const diffMs = now.getTime() - scheduledTime;
      const nowIso = now.toISOString();

      if (diffMs > 60_000) {
        if (schedule.missedRunPolicy === 'skip') {
          await this.recordSkippedRun(schedule, nowIso);
          await this.advanceNextRun(schedule, claimToken, now.getTime(), nowIso, 'skipped', 'Skipped missed window');
          return;
        }
        if (schedule.missedRunPolicy === 'catch_up_once') {
          await this.executeTarget(schedule, new Date(scheduledTime), true, claimToken, false);
          await this.advanceNextRun(schedule, claimToken, scheduledTime);
          return;
        }
        if (schedule.missedRunPolicy === 'catch_up_all') {
          const slots = this.collectCatchUpSlots(schedule, scheduledTime, now.getTime());
          for (const slot of slots) {
            await this.executeTarget(schedule, slot, true, claimToken, false);
          }
          await this.advanceNextRun(schedule, claimToken, slots[slots.length - 1].getTime());
          return;
        }
      }

      await this.executeTarget(schedule, new Date(scheduledTime), false, claimToken, false);
      await this.advanceNextRun(schedule, claimToken, scheduledTime);
    } catch (err: any) {
      try {
        await this.advanceNextRun(
          schedule,
          claimToken,
          scheduledTime,
          undefined,
          'failed',
          err?.message || 'Unexpected execution failure'
        );
      } catch {
        // ignore
      }
    }
  }

  private async recordSkippedRun(schedule: CronSchedule, nowIso: string): Promise<void> {
    await this.deps.repo.getDb().run(
      `INSERT INTO _cron_runs (
        id, scheduleId, scheduleName, targetType, targetId, scheduledAt, startedAt,
        finishedAt, durationMs, status, isCatchUp, attempt, executionRefId, output, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'skipped', 0, 1, NULL, NULL, ?)`,
      generateId('crr'),
      schedule.id,
      schedule.name,
      schedule.targetType,
      schedule.targetId,
      schedule.nextRunAt || nowIso,
      nowIso,
      nowIso,
      'Missed schedule window (>60s) - skipped per policy'
    );
  }

  private collectCatchUpSlots(schedule: CronSchedule, scheduledTime: number, nowMs: number): Date[] {
    const slots: Date[] = [new Date(scheduledTime)];
    let cursor = new Date(scheduledTime + 1000);
    while (slots.length < 10) {
      const next = getNextCronOccurrence(schedule.cronExpression, schedule.timezone, cursor);
      if (!next || next.getTime() > nowMs) break;
      slots.push(next);
      cursor = new Date(next.getTime() + 1000);
    }
    return slots;
  }

  private async advanceNextRun(
    schedule: CronSchedule,
    claimToken: string,
    afterTime: number,
    lastRunAtIso?: string,
    lastStatus?: CronRunStatus,
    lastError?: string | null
  ): Promise<void> {
    const db = this.deps.repo.getDb();
    const current = await this.deps.repo.getSchedule(schedule.id);
    if (!current || !current.enabled) {
      await db.run(
        `UPDATE _cron_schedules
         SET nextRunAt = NULL, leaseOwner = NULL, leaseExpiresAt = NULL, claimToken = NULL
         WHERE id = ? AND (claimToken = ? OR claimToken IS NULL)`,
        schedule.id,
        claimToken
      );
      return;
    }

    const nextOccurrence = getNextCronOccurrence(
      current.cronExpression,
      current.timezone,
      new Date(Math.max(Date.now(), afterTime) + 1000)
    );
    const isExpired = Boolean(
      current.expiresAt &&
        (!nextOccurrence || nextOccurrence.getTime() > new Date(current.expiresAt).getTime())
    );

    if (isExpired) {
      await db.run(
        `UPDATE _cron_schedules
         SET enabled = 0, nextRunAt = NULL, lastError = 'Schedule expired',
             leaseOwner = NULL, leaseExpiresAt = NULL, claimToken = NULL
         WHERE id = ? AND claimToken = ?`,
        schedule.id,
        claimToken
      );
      try {
        this.deps.eventBus?.emit('cron:expired', {
          scheduleId: current.id,
          scheduleName: current.name,
        });
      } catch {
        // ignore
      }
      return;
    }

    const nextRunAt = nextOccurrence ? nextOccurrence.toISOString() : null;
    if (lastRunAtIso && lastStatus) {
      await db.run(
        `UPDATE _cron_schedules
         SET lastRunAt = ?, lastStatus = ?, lastError = ?,
             nextRunAt = ?, leaseOwner = NULL, leaseExpiresAt = NULL, claimToken = NULL
         WHERE id = ? AND claimToken = ?`,
        lastRunAtIso,
        lastStatus,
        lastError || null,
        nextRunAt,
        schedule.id,
        claimToken
      );
    } else {
      await db.run(
        `UPDATE _cron_schedules
         SET nextRunAt = ?, leaseOwner = NULL, leaseExpiresAt = NULL, claimToken = NULL
         WHERE id = ? AND claimToken = ?`,
        nextRunAt,
        schedule.id,
        claimToken
      );
    }
  }

  private startRenewalTimer(runId: string, scheduleId: string, claimToken: string): NodeJS.Timeout {
    const timer = setInterval(() => {
      if (this.isDisposed) {
        clearInterval(timer);
        return;
      }
      const newExpiry = new Date(Date.now() + 60_000).toISOString();
      void this.deps.repo
        .getDb()
        .run(
          'UPDATE _cron_schedules SET leaseExpiresAt = ? WHERE id = ? AND claimToken = ?',
          newExpiry,
          scheduleId,
          claimToken
        );
    }, 15_000);
    this.activeRenewals.set(runId, timer);
    return timer;
  }

  private async runWithRetries(
    schedule: CronSchedule,
    scheduledAtIso: string,
    startedAtIso: string,
    isCatchUp: boolean,
    isManual: boolean,
    renewalTimer: NodeJS.Timeout,
    runId: string
  ): Promise<{
    status: CronRunStatus;
    output: string | null;
    error: string | null;
    executionRefId: string | null;
    attemptNumber: number;
  }> {
    const maxRetries = Math.max(0, Math.min(schedule.maxRetries || 0, 5));
    const totalAttempts = 1 + maxRetries;
    let status: CronRunStatus = 'succeeded';
    let output: string | null = null;
    let error: string | null = null;
    let executionRefId: string | null = null;
    let attemptNumber = 1;

    try {
      for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        attemptNumber = attempt;
        status = 'succeeded';
        output = null;
        error = null;
        executionRefId = null;

        try {
          const executor = this.deps.executors.get(schedule.targetType);
          if (!executor) {
            status = 'failed';
            error = `Unsupported targetType '${schedule.targetType}'`;
          } else {
            const ctx: ExtendedCronTargetContext = {
              scheduleId: schedule.id,
              scheduleName: schedule.name,
              targetType: schedule.targetType,
              targetRef: schedule.targetId,
              payload: schedule.payload,
              triggeredAt: startedAtIso,
              triggerMode: isManual ? 'manual' : 'scheduled',
              cronExpression: schedule.cronExpression,
              timezone: schedule.timezone,
              scheduledAt: scheduledAtIso,
              isCatchUp,
              keepLast: schedule.keepLast,
            };
            const res = (await executor.execute(ctx)) as ExtendedCronExecutionResult;
            if (!res.success) {
              status = 'failed';
              error = res.error || 'Target execution failed';
            }
            output =
              res.output === undefined || res.output === null
                ? null
                : typeof res.output === 'string'
                  ? res.output
                  : JSON.stringify(res.output);
            executionRefId = res.executionRefId ?? null;
          }
        } catch (err: any) {
          status = 'failed';
          error = err?.message || String(err);
        }

        if (status === 'succeeded') break;
        if (attempt < totalAttempts && !this.isDisposed) {
          const backoffMs = Math.min(300 * Math.pow(2, attempt - 1), 3000);
          await new Promise((r) => setTimeout(r, backoffMs));
        }
      }
    } finally {
      clearInterval(renewalTimer);
      this.activeRenewals.delete(runId);
    }

    return { status, output, error, executionRefId, attemptNumber };
  }

  private emitCronLog(
    schedule: CronSchedule,
    runId: string,
    outcome: { status: CronRunStatus; error: string | null; attemptNumber: number },
    durationMs: number,
    isCatchUp: boolean
  ): void {
    const logService = this.deps.getLogService();
    if (!logService) return;
    const level =
      outcome.status === 'failed'
        ? 'error'
        : (outcome.status as string) === 'skipped'
          ? 'warn'
          : 'info';
    logService.emit(
      {
        category: 'cron',
        stream: `cron:${schedule.name}`,
        level,
        message:
          outcome.status === 'failed'
            ? `Cron '${schedule.name}' failed: ${outcome.error || 'Unknown error'}`
            : `Cron '${schedule.name}' ${outcome.status} in ${durationMs}ms`,
        duration: durationMs,
        data: {
          scheduleId: schedule.id,
          scheduleName: schedule.name,
          targetType: schedule.targetType,
          targetId: schedule.targetId,
          runId,
          status: outcome.status,
          attempt: outcome.attemptNumber,
          isCatchUp,
          error: outcome.error,
        },
      },
      { skipConsole: true }
    );
  }

  private async updateSchedulePostRun(
    scheduleId: string,
    startedAtIso: string,
    status: CronRunStatus,
    error: string | null,
    claimToken: string,
    isManual: boolean
  ): Promise<void> {
    const current = await this.deps.repo.getSchedule(scheduleId);
    if (!current) return;

    let consecutiveFailures = status === 'succeeded' ? 0 : (current.consecutiveFailures || 0) + 1;
    let scheduleEnabled = current.enabled;
    let scheduleError = error;

    const pauseThreshold = current.autoPauseAfterFailures || 0;
    if (status !== 'succeeded' && pauseThreshold > 0 && consecutiveFailures >= pauseThreshold) {
      scheduleEnabled = false;
      scheduleError = `Auto-paused: reached ${pauseThreshold} consecutive failures (${error || 'Unknown error'})`;
      try {
        this.deps.eventBus?.emit('cron:autopause', {
          scheduleId: current.id,
          scheduleName: current.name,
          consecutiveFailures,
          error: scheduleError,
        });
      } catch {
        // ignore
      }
    }

    const db = this.deps.repo.getDb();
    if (isManual) {
      await db.run(
        `UPDATE _cron_schedules
         SET lastRunAt = ?, lastStatus = ?, lastError = ?, consecutiveFailures = ?, enabled = ?
         WHERE id = ?`,
        startedAtIso,
        status,
        scheduleError,
        consecutiveFailures,
        scheduleEnabled ? 1 : 0,
        current.id
      );
    } else {
      await db.run(
        `UPDATE _cron_schedules
         SET lastRunAt = ?, lastStatus = ?, lastError = ?, consecutiveFailures = ?, enabled = ?
         WHERE id = ? AND claimToken = ?`,
        startedAtIso,
        status,
        scheduleError,
        consecutiveFailures,
        scheduleEnabled ? 1 : 0,
        current.id,
        claimToken
      );
    }
  }
}
