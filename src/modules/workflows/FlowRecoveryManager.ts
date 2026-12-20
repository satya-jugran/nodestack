import * as crypto from 'node:crypto';
import type { DatabaseService } from '../datastore/database/DatabaseService';
import type { ILeaseManager, IPubSubBus } from '../../contracts/distributed';
import type { IQueueClient } from '../../contracts/messaging';
import type { FlowConfig, FlowExecution, FlowExecutionOptions, FlowResumeOptions } from './flows/types';
import { ChoiceEvaluator } from './flows/runtime/ChoiceEvaluator';
import { AppError, ConflictError } from '../../kernel/errors/AppError';
import type { FlowRepository } from './FlowRepository';
import type { FlowExecutionRepository } from './FlowExecutionRepository';

export interface FlowRecoveryDeps {
  readonly db: DatabaseService;
  readonly appName: string;
  readonly flowRepo: FlowRepository;
  readonly execRepo: FlowExecutionRepository;
  readonly leaseManager?: ILeaseManager;
  readonly pubSub?: IPubSubBus;
  readonly getQueueService: () => IQueueClient | undefined;
  readonly getActiveExecutionIds: () => string[];
  readonly getFlowQueueName: (flowId: string) => string;
  readonly syncAllFlowQueues: () => Promise<void>;
  readonly syncFlowQueue: (flow: FlowConfig) => void;
  readonly abortExecution: (executionId: string, reason: string) => Promise<FlowExecution>;
  readonly resumeExecution: (executionId: string, options?: FlowExecutionOptions) => Promise<FlowExecution>;
  readonly onRemoteAbort: (executionId: string, reason: string) => void;
}

/**
 * Coordinates checkpoint resolution, lease-guarded startup orphan recovery,
 * and cross-node execution abort signaling via `IPubSubBus`.
 */
export class FlowRecoveryManager {
  private readonly originId = crypto.randomUUID();
  private abortUnsubscribe?: () => void;

  constructor(private readonly deps: FlowRecoveryDeps) {}

  public async init(): Promise<void> {
    if (!this.deps.pubSub || this.abortUnsubscribe) return;
    const channel = this.getAbortChannel();
    this.abortUnsubscribe = this.deps.pubSub.subscribe(channel, (payload: any) => {
      if (!payload || payload.originId === this.originId) return;
      if (typeof payload.executionId === 'string') {
        this.deps.onRemoteAbort(
          payload.executionId,
          String(payload.reason || 'Execution aborted by peer node')
        );
      }
    });
  }

  public async dispose(): Promise<void> {
    if (this.abortUnsubscribe) {
      try {
        this.abortUnsubscribe();
      } catch {
        // ignore
      }
      this.abortUnsubscribe = undefined;
    }
  }

  public async publishAbortSignal(executionId: string, reason: string): Promise<void> {
    if (!this.deps.pubSub) return;
    try {
      await this.deps.pubSub.publish(this.getAbortChannel(), {
        originId: this.originId,
        executionId,
        reason,
      });
    } catch {
      // best-effort cross-node signaling
    }
  }

  public resolveResumeState(
    exec: FlowExecution,
    flow: FlowConfig
  ):
    | { completed: FlowExecution }
    | { resumeFrom: FlowResumeOptions; nextStateName: string; resumePayload: any } {
    let nextStateName: string | undefined = exec.checkpoint?.currentStateName ?? undefined;
    let resumePayload =
      exec.checkpoint?.currentPayload !== undefined
        ? exec.checkpoint.currentPayload
        : exec.output ?? exec.input ?? {};

    if (!nextStateName) {
      if (!exec.stepLogs || exec.stepLogs.length === 0) {
        nextStateName = flow.definition.startAt;
        resumePayload = exec.input !== undefined ? exec.input : {};
      } else {
        const lastStep = exec.stepLogs[exec.stepLogs.length - 1];
        const lastState = flow.definition.states[lastStep.step];

        if (lastStep.status === 'failed') {
          nextStateName = lastStep.step;
          resumePayload = lastStep.input !== undefined ? lastStep.input : {};
        } else if (lastStep.nextState) {
          nextStateName = lastStep.nextState;
          resumePayload = lastStep.output !== undefined ? lastStep.output : {};
        } else if (lastState && (lastState.end || lastState.type === 'Succeed')) {
          return {
            completed: {
              ...exec,
              status: 'succeeded',
              finishedAt: new Date().toISOString(),
              checkpoint: null,
              claimToken: null,
            },
          };
        } else if (lastState?.type === 'Choice') {
          const payload = lastStep.output !== undefined ? lastStep.output : lastStep.input ?? {};
          const chosenNext = ChoiceEvaluator.findNextState(
            lastState.choices,
            lastState.default,
            payload
          );
          if (!chosenNext) {
            void this.deps.abortExecution(
              exec.id,
              `Cannot reconstruct Choice branch for state '${lastStep.step}' (no matching choice and no default)`
            );
            throw new AppError(
              `Cannot reconstruct Choice branch for state '${lastStep.step}' for execution '${exec.id}'`,
              400
            );
          }
          nextStateName = chosenNext;
          resumePayload = payload;
        } else if (lastState && typeof (lastState as any).next === 'string' && (lastState as any).next) {
          nextStateName = (lastState as any).next;
          resumePayload = lastStep.output !== undefined ? lastStep.output : {};
        } else {
          const reason = !lastState
            ? `State '${lastStep.step}' no longer exists in flow definition`
            : `Cannot reconstruct next state following '${lastStep.step}' (type '${lastState.type}')`;
          void this.deps.abortExecution(exec.id, reason);
          throw new AppError(
            `Cannot reconstruct next state following '${lastStep.step}' for execution '${exec.id}': ${reason}`,
            400
          );
        }
      }
    }

    if (!nextStateName || !flow.definition.states[nextStateName]) {
      void this.deps.abortExecution(
        exec.id,
        `Checkpoint state '${nextStateName || 'unknown'}' not found in flow definition`
      );
      throw new AppError(
        `Checkpoint state '${nextStateName || 'unknown'}' not found in flow definition`,
        400
      );
    }

    return {
      resumeFrom: {
        stateName: nextStateName,
        payload: resumePayload,
        stepLogs: exec.stepLogs || [],
        loopCounters: exec.checkpoint?.loopCounters,
        stepCount: exec.checkpoint?.stepCount || (exec.stepLogs || []).length,
        startedAt: exec.startedAt,
        durationMs: exec.durationMs,
      },
      nextStateName,
      resumePayload,
    };
  }

  public getExecutionLeaseKey(executionId: string): string {
    return `workflows:exec:${this.deps.appName}:${executionId}`;
  }

  /**
   * Acquires a per-execution distributed liveness lease (with periodic heartbeat renewal)
   * so other cluster nodes running startup recovery never mistake a healthy peer execution
   * for an orphan.
   */
  public async acquireExecutionLease(
    executionId: string,
    ttlMs = 30_000
  ): Promise<() => Promise<void>> {
    const leaseManager = this.deps.leaseManager;
    if (!leaseManager) {
      return async () => {};
    }

    const leaseKey = this.getExecutionLeaseKey(executionId);
    const handle = await leaseManager.acquire(leaseKey, ttlMs);
    if (!handle) {
      return async () => {};
    }

    const renewIntervalMs = Math.max(1000, Math.floor(ttlMs / 3));
    const timer = setInterval(() => {
      void leaseManager.renew(handle, ttlMs).catch(() => {});
    }, renewIntervalMs);
    timer.unref?.();

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      try {
        await leaseManager.release(handle);
      } catch {
        // Best-effort lease release
      }
    };
  }

  public async isExecutionHeldByPeer(executionId: string): Promise<boolean> {
    if (!this.deps.leaseManager) return false;
    try {
      return await this.deps.leaseManager.isHeld(this.getExecutionLeaseKey(executionId));
    } catch {
      return false;
    }
  }

  public async recoverOrphanedExecutions(
    strategy: 'abort' | 'resume'
  ): Promise<FlowExecution[]> {
    if (strategy !== 'abort' && strategy !== 'resume') {
      throw new AppError(
        `Invalid recovery strategy '${strategy}'. Must be 'abort' or 'resume'.`,
        400
      );
    }

    const leaseKey = `workflows:recovery:${this.deps.appName}`;
    const leaseTtlMs = 30_000;
    const lease = this.deps.leaseManager
      ? await this.deps.leaseManager.acquire(leaseKey, leaseTtlMs)
      : null;

    if (this.deps.leaseManager && !lease) {
      // Another cluster node is actively running startup orphan recovery for this tenant
      return [];
    }

    let renewTimer: NodeJS.Timeout | undefined;
    if (lease && this.deps.leaseManager) {
      renewTimer = setInterval(() => {
        void this.deps.leaseManager?.renew(lease, leaseTtlMs).catch(() => {});
      }, Math.floor(leaseTtlMs / 3));
      renewTimer.unref?.();
    }

    try {
      return await this.runRecoveryPass(strategy);
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      if (lease && this.deps.leaseManager) {
        try {
          await this.deps.leaseManager.release(lease);
        } catch {
          // ignore
        }
      }
    }
  }

  private async runRecoveryPass(strategy: 'abort' | 'resume'): Promise<FlowExecution[]> {
    const activeIds = this.deps.getActiveExecutionIds();
    const candidates = await this.deps.execRepo.findOrphanedRunning(activeIds);

    // Filter out executions actively held by healthy peer cluster nodes via per-execution leases
    const orphaned: FlowExecution[] = [];
    for (const exec of candidates) {
      if (await this.isExecutionHeldByPeer(exec.id)) {
        continue;
      }
      orphaned.push(exec);
    }

    // Clear stale claimTokens ONLY for truly orphaned executions
    await this.deps.execRepo.clearStaleClaimsForIds(orphaned.map((e) => e.id));

    const recovered: FlowExecution[] = [];
    const queueService = this.deps.getQueueService();

    for (const exec of orphaned) {
      if (exec.jobId && queueService) {
        try {
          await queueService.cancel(exec.jobId);
        } catch {
          // ignore
        }
      }

      try {
        if (strategy === 'resume') {
          const flow =
            (await this.deps.flowRepo.getById(exec.flowId)) ||
            (await this.deps.flowRepo.getByName(exec.flowName));
          const isThrottled = Boolean(
            flow?.maxConcurrentExecutions && flow.maxConcurrentExecutions >= 1 && queueService
          );
          const resumed = await this.deps.resumeExecution(
            exec.id,
            isThrottled ? { wait: false } : undefined
          );
          recovered.push(resumed);
        } else {
          const aborted = await this.deps.abortExecution(
            exec.id,
            'Execution aborted due to server restart'
          );
          recovered.push(aborted);
        }
      } catch (err: any) {
        console.warn(`[FlowRecoveryManager] Failed to recover execution '${exec.id}': ${err.message}`);
        if (err instanceof ConflictError || (err as any)?.statusCode === 409) {
          continue;
        }
        if (strategy === 'resume') {
          try {
            const aborted = await this.deps.abortExecution(exec.id, `Recovery failed: ${err.message}`);
            recovered.push(aborted);
          } catch {
            // ignore
          }
        }
      }
    }

    if (queueService) {
      await this.reconcileQueuedExecutions(activeIds, queueService);
    }

    return recovered;
  }

  private async reconcileQueuedExecutions(
    activeIds: readonly string[],
    queueService: IQueueClient
  ): Promise<void> {
    await this.deps.syncAllFlowQueues();
    const queuedExecs = await this.deps.execRepo.findOrphanedQueued(activeIds);

    for (const exec of queuedExecs) {
      if (await this.isExecutionHeldByPeer(exec.id)) {
        continue;
      }
      const flow = await this.deps.flowRepo.getById(exec.flowId);
      if (!flow || !flow.enabled) {
        await this.deps.abortExecution(
          exec.id,
          !flow ? `Flow '${exec.flowName}' no longer exists` : `Flow '${flow.name}' is disabled`
        );
        continue;
      }

      this.deps.syncFlowQueue(flow);
      const queueName = this.deps.getFlowQueueName(flow.id);
      const jobId = exec.jobId || `job_${exec.id}`;
      if (!exec.jobId) {
        await this.deps.execRepo.setJobId(exec.id, jobId);
      }

      const existingJob = await queueService.getMessage(jobId);
      const isResume = Boolean(
        (exec.checkpoint &&
          ((exec.checkpoint.stepCount ?? 0) > 0 ||
            exec.checkpoint.currentStateName !== flow.definition.startAt)) ||
          (exec.stepLogs && exec.stepLogs.length > 0)
      );
      const jobPayload = {
        executionId: exec.id,
        flowId: flow.id,
        input: exec.input,
        actor: exec.actor ?? null,
        isResume,
      };

      if (!existingJob) {
        await queueService.send({
          id: jobId,
          queue: queueName,
          groupKey: flow.id,
          maxAttempts: 1,
          payload: jobPayload,
        });
      } else if (existingJob.status !== 'queued') {
        await this.restoreStaleQueueJob(queueService, queueName, jobId, flow.id, jobPayload);
      } else {
        queueService.wakeWorker(queueName);
      }
    }
  }

  private async restoreStaleQueueJob(
    queueService: IQueueClient,
    queueName: string,
    jobId: string,
    flowId: string,
    jobPayload: Record<string, unknown>
  ): Promise<void> {
    const now = new Date().toISOString();
    let restored = false;
    try {
      const res = await this.deps.db.run(
        `
        UPDATE _queue_messages
        SET status = 'queued',
            claimedBy = NULL,
            leaseExpiresAt = NULL,
            attempts = 0,
            error = NULL,
            finishedAt = NULL,
            availableAt = ?,
            updated = ?,
            payload = ?
        WHERE id = ?
      `,
        now,
        now,
        JSON.stringify(jobPayload),
        jobId
      );
      restored = Number(res.changes) > 0;
    } catch {
      // ignore
    }

    if (!restored) {
      try {
        await queueService.cancel(jobId);
      } catch {
        // ignore
      }
      await queueService.send({
        id: jobId,
        queue: queueName,
        groupKey: flowId,
        maxAttempts: 1,
        payload: jobPayload,
      });
    } else {
      queueService.wakeWorker(queueName);
    }
  }

  private getAbortChannel(): string {
    return `workflows:execution:abort:${this.deps.appName}`;
  }
}
