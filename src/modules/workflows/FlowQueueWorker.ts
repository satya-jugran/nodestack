import * as crypto from 'node:crypto';
import type { IQueueClient } from '../../contracts/messaging';
import type { IFunctionInvoker } from '../../contracts/compute';
import type { QueueMessage } from '../messaging/queue/types';
import type { FlowConfig, FlowExecution, FlowResumeOptions, FlowStepTransitionEvent } from './flows/types';
import type { FlowEngine } from './flows/FlowEngine';
import { AppError } from '../../kernel/errors/AppError';
import type { FlowRepository } from './FlowRepository';
import type { FlowExecutionRepository } from './FlowExecutionRepository';
import type { FlowRecoveryManager } from './FlowRecoveryManager';

export interface FlowQueueWorkerDeps {
  readonly flowRepo: FlowRepository;
  readonly execRepo: FlowExecutionRepository;
  readonly recovery: FlowRecoveryManager;
  readonly engine: FlowEngine;
  readonly functionService?: IFunctionInvoker;
  readonly getQueueService: () => IQueueClient | undefined;
  readonly activeClaims: Set<string>;
  readonly activeAbortControllers: Map<string, AbortController>;
  readonly suppressedWrites: Set<string>;
  readonly hasWaiter: (executionId: string) => boolean;
  readonly settleWaiter: (executionId: string, execution?: FlowExecution, error?: any) => void;
  readonly persistCheckpoint: (executionId: string, event: FlowStepTransitionEvent, claimToken?: string) => Promise<void>;
  readonly abortExecution: (executionId: string, reason: string) => Promise<FlowExecution>;
}

/**
 * Manages per-flow `_system:flow:<id>` concurrency queues, graceful draining,
 * and leased worker execution with heartbeat renewal.
 */
export class FlowQueueWorker {
  constructor(private readonly deps: FlowQueueWorkerDeps) {}

  public static getFlowQueueName(flowId: string): string {
    return `_system:flow:${flowId}`;
  }

  public async syncAllFlowQueues(): Promise<void> {
    const queueService = this.deps.getQueueService();
    if (!queueService) return;

    queueService.registerPrefixWorker('_system:flow:', async (job: QueueMessage) => {
      return await this.processQueuedFlowJob(job);
    });

    try {
      const flows = await this.deps.flowRepo.getAll();
      for (const flow of flows) {
        if (flow.maxConcurrentExecutions && flow.maxConcurrentExecutions >= 1) {
          this.syncFlowQueue(flow);
        }
      }
    } catch {
      // ignore if tables not ready
    }
  }

  public syncFlowQueue(flow: FlowConfig): void {
    const queueService = this.deps.getQueueService();
    if (!queueService) return;
    const queueName = FlowQueueWorker.getFlowQueueName(flow.id);

    if (flow.enabled && flow.maxConcurrentExecutions && flow.maxConcurrentExecutions >= 1) {
      const visibilityTimeoutSeconds = Math.max(60, (flow.definition?.timeoutSeconds || 300) + 30);
      void queueService
        .upsertQueue({
          name: queueName,
          concurrency: flow.maxConcurrentExecutions,
          visibilityTimeoutSeconds,
          maxAttempts: 1,
          backoffDelayMs: 0,
          isSystem: true,
        })
        .catch(() => {});
    } else if (!flow.maxConcurrentExecutions || flow.maxConcurrentExecutions < 1) {
      void this.drainAndRemoveFlowQueue(flow, queueName);
    }
  }

  public async ensureFlowQueueProvisioned(flow: FlowConfig): Promise<string> {
    const queueService = this.deps.getQueueService()!;
    const queueName = FlowQueueWorker.getFlowQueueName(flow.id);
    const existingQueue = await queueService.getQueue(queueName);
    if (!existingQueue || existingQueue.concurrency !== flow.maxConcurrentExecutions) {
      const visibilityTimeoutSeconds = Math.max(60, (flow.definition?.timeoutSeconds || 300) + 30);
      await queueService.upsertQueue({
        name: queueName,
        concurrency: flow.maxConcurrentExecutions!,
        visibilityTimeoutSeconds,
        maxAttempts: 1,
        backoffDelayMs: 0,
        isSystem: true,
      });
    }
    return queueName;
  }

  private async drainAndRemoveFlowQueue(flow: FlowConfig, queueName: string): Promise<void> {
    const queueService = this.deps.getQueueService();
    if (!queueService) return;

    try {
      const existingQueue = await queueService.getQueue(queueName);
      if (!existingQueue) {
        await this.migrateQueuedExecutionsToUnconstrained(flow);
        return;
      }

      const stats = await queueService.getStats(queueName, true);
      const hasPendingJobs = stats.queued > 0 || stats.processing > 0;
      const queuedExecCount = await this.deps.execRepo.countQueued(flow.id);

      if (hasPendingJobs || queuedExecCount > 0) {
        const drainConcurrency = Math.max(50, stats.queued + stats.processing + queuedExecCount);
        const visibilityTimeoutSeconds = Math.max(60, (flow.definition?.timeoutSeconds || 300) + 30);
        await queueService.upsertQueue({
          name: queueName,
          concurrency: drainConcurrency,
          visibilityTimeoutSeconds,
          maxAttempts: 1,
          backoffDelayMs: 0,
          isSystem: true,
        });

        if (queuedExecCount > 0) {
          const queuedExecs = await this.deps.execRepo.findQueuedByFlow(flow.id);
          for (const exec of queuedExecs) {
            const jobId = exec.jobId || `job_${exec.id}`;
            if (!(await queueService.getMessage(jobId))) {
              await queueService.send({
                id: jobId,
                queue: queueName,
                groupKey: flow.id,
                maxAttempts: 1,
                payload: {
                  executionId: exec.id,
                  flowId: flow.id,
                  input: exec.input,
                  actor: exec.actor || (exec.actorId ? { id: exec.actorId } : null),
                },
              });
            }
          }
        }
        queueService.wakeWorker(queueName);
      } else {
        await queueService.deleteQueue(queueName);
      }
    } catch (err: any) {
      console.warn(
        `[FlowQueueWorker] drainAndRemoveFlowQueue error for flow '${flow.name}': ${err.message}`
      );
    }
  }

  private async migrateQueuedExecutionsToUnconstrained(flow: FlowConfig): Promise<number> {
    const queuedExecs = await this.deps.execRepo.findQueuedByFlow(flow.id);
    for (const exec of queuedExecs) {
      void this.dispatchUnconstrainedQueuedExecution(exec, flow);
    }
    return queuedExecs.length;
  }

  private async dispatchUnconstrainedQueuedExecution(
    exec: FlowExecution,
    flow: FlowConfig
  ): Promise<void> {
    if (this.deps.activeClaims.has(exec.id)) return;
    this.deps.activeClaims.add(exec.id);

    const claimToken = crypto.randomUUID();
    const abortController = new AbortController();
    this.deps.activeAbortControllers.set(exec.id, abortController);
    const now = new Date().toISOString();

    const claimed = await this.deps.execRepo.claimQueuedToRunning(exec.id, now, claimToken, false);
    if (!claimed) {
      this.deps.activeClaims.delete(exec.id);
      this.deps.activeAbortControllers.delete(exec.id);
      return;
    }

    const releaseExecLease = await this.deps.recovery.acquireExecutionLease(exec.id);
    try {
      const isResume = this.needsResume(exec, flow);
      let resumeFrom: FlowResumeOptions | undefined;
      if (isResume) {
        const resumeInfo = this.deps.recovery.resolveResumeState(exec, flow);
        if ('completed' in resumeInfo) {
          await this.deps.execRepo.save(resumeInfo.completed, this.deps.suppressedWrites);
          this.deps.settleWaiter(exec.id, resumeInfo.completed);
          return;
        }
        resumeFrom = resumeInfo.resumeFrom;
      }

      const execution = await this.deps.engine.execute(flow.name, flow.definition, exec.input, {
        actor: exec.actor || (exec.actorId ? { id: exec.actorId } : null),
        functionService: this.deps.functionService,
        executionId: exec.id,
        flowId: flow.id,
        executionOptions: {},
        signal: abortController.signal,
        resumeFrom,
        onStepTransition: (event) => this.deps.persistCheckpoint(exec.id, event, claimToken),
      });

      const finalExecution: FlowExecution = {
        ...execution,
        queuedAt: exec.queuedAt ?? null,
        jobId: exec.jobId ?? null,
      };
      await this.deps.execRepo.save(finalExecution, this.deps.suppressedWrites);
      this.deps.settleWaiter(exec.id, finalExecution);
    } catch (err: any) {
      await this.handleWorkerFailure(exec, flow, now, err, undefined, false, null);
    } finally {
      await releaseExecLease();
      await this.deps.execRepo.releaseClaim(exec.id, claimToken);
      this.deps.activeClaims.delete(exec.id);
      this.deps.activeAbortControllers.delete(exec.id);
      this.deps.suppressedWrites.delete(exec.id);
    }
  }

  public async processQueuedFlowJob(job: QueueMessage): Promise<FlowExecution | null> {
    const payload = job.payload || {};
    const { executionId, flowId, input, actor, executionOptions } = payload;
    if (!executionId || !flowId) return null;

    const existing = await this.deps.execRepo.getById(executionId);
    if (
      !existing ||
      existing.status === 'aborted' ||
      existing.status === 'cancelled' ||
      existing.status === 'succeeded'
    ) {
      return existing;
    }

    const flow = await this.deps.flowRepo.getById(flowId);
    if (!flow || !flow.enabled) {
      const reason = !flow
        ? `Flow '${flowId}' no longer exists`
        : `Flow '${flow.name}' is currently disabled`;
      const aborted = await this.deps.abortExecution(executionId, reason);
      this.deps.settleWaiter(executionId, undefined, new AppError(reason, !flow ? 404 : 403));
      return aborted;
    }

    if (this.deps.activeClaims.has(executionId)) return existing;
    this.deps.activeClaims.add(executionId);

    const claimToken = crypto.randomUUID();
    const abortController = new AbortController();
    this.deps.activeAbortControllers.set(executionId, abortController);
    const startedAt = new Date().toISOString();

    const claimed = await this.deps.execRepo.claimQueuedToRunning(
      executionId,
      startedAt,
      claimToken,
      true
    );
    if (!claimed) {
      this.deps.activeClaims.delete(executionId);
      this.deps.activeAbortControllers.delete(executionId);
      return await this.deps.execRepo.getById(executionId);
    }

    const queueService = this.deps.getQueueService();
    const releaseExecLease = await this.deps.recovery.acquireExecutionLease(executionId);
    let heartbeatTimer: NodeJS.Timeout | null = null;
    const resumeRequired = Boolean(payload.isResume) || this.needsResume(existing, flow);
    let resumeFrom: FlowResumeOptions | undefined;
    let resumePayload: any;

    try {
      if (resumeRequired) {
        const resumeInfo = this.deps.recovery.resolveResumeState(existing, flow);
        if ('completed' in resumeInfo) {
          await this.deps.execRepo.save(resumeInfo.completed, this.deps.suppressedWrites);
          this.deps.settleWaiter(executionId, resumeInfo.completed);
          return resumeInfo.completed;
        }
        resumeFrom = resumeInfo.resumeFrom;
        resumePayload = resumeInfo.resumePayload;
      }

      const effectiveTimeoutMs =
        executionOptions?.timeoutMs ||
        (flow.definition.timeoutSeconds ? flow.definition.timeoutSeconds * 1000 : 30000);
      const leaseBudgetMs = Math.max(60000, effectiveTimeoutMs + 30000);
      const executionStartTime = Date.now();
      const getRemainingBudgetSeconds = () =>
        Math.max(60, Math.ceil((executionStartTime + leaseBudgetMs - Date.now()) / 1000));

      heartbeatTimer = this.startLeaseHeartbeat(
        queueService,
        job,
        abortController,
        getRemainingBudgetSeconds
      );

      const authContext =
        existing.actor ||
        (typeof actor === 'object' && actor !== null
          ? actor
          : typeof actor === 'string'
            ? { id: actor }
            : null);

      const execution = await this.deps.engine.execute(
        flow.name,
        flow.definition,
        resumeRequired ? (existing.input !== undefined ? existing.input : input) : input,
        {
          actor: authContext || actor,
          functionService: this.deps.functionService,
          executionId,
          flowId: flow.id,
          executionOptions: executionOptions || {},
          signal: abortController.signal,
          resumeFrom,
          onStepTransition: async (event) => {
            await this.deps.persistCheckpoint(executionId, event, claimToken);
            if (queueService && !abortController.signal.aborted) {
              void queueService.touch(job.id, getRemainingBudgetSeconds(), job.claimToken).catch(() => {});
            }
          },
        }
      );

      const finalExecution: FlowExecution = {
        ...execution,
        queuedAt: existing.queuedAt ?? null,
        jobId: job.id,
      };
      await this.deps.execRepo.save(finalExecution, this.deps.suppressedWrites);
      this.deps.settleWaiter(executionId, finalExecution);
      return finalExecution;
    } catch (err: any) {
      return await this.handleWorkerFailure(
        existing,
        flow,
        startedAt,
        err,
        job.id,
        resumeRequired,
        resumePayload,
        input,
        existing.actor ||
          (typeof actor === 'object' && actor !== null
            ? actor
            : typeof actor === 'string'
              ? { id: actor }
              : null)
      );
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      await releaseExecLease();
      await this.deps.execRepo.releaseClaim(executionId, claimToken);
      this.deps.activeClaims.delete(executionId);
      this.deps.activeAbortControllers.delete(executionId);
      this.deps.suppressedWrites.delete(executionId);
      if (queueService) {
        void this.checkAndCleanupDrainedFlowQueue(flow.id, job.queue);
      }
    }
  }

  private async handleWorkerFailure(
    exec: FlowExecution,
    flow: FlowConfig,
    startedAt: string,
    err: any,
    jobId: string | undefined,
    resumeRequired: boolean,
    resumePayload: any,
    input?: any,
    authContext?: any
  ): Promise<FlowExecution | null> {
    if (this.deps.suppressedWrites.has(exec.id)) {
      this.deps.settleWaiter(exec.id, undefined, err);
      if (jobId) throw err;
      return null;
    }

    const current = await this.deps.execRepo.getById(exec.id);
    if (current?.status === 'aborted') {
      this.deps.settleWaiter(exec.id, undefined, err);
      return current;
    }

    const failedExec: FlowExecution = {
      id: exec.id,
      flowId: flow.id,
      flowName: flow.name,
      status: 'failed',
      input: input !== undefined ? input : exec.input ?? null,
      output: current?.output ?? (resumeRequired ? resumePayload : null),
      error: err?.message || String(err),
      durationMs: current?.durationMs || (resumeRequired ? exec.durationMs : 0),
      stepLogs: current?.stepLogs || (resumeRequired ? exec.stepLogs : []),
      actorId: exec.actorId ?? null,
      actor: authContext !== undefined ? authContext : exec.actor ?? null,
      queuedAt: exec.queuedAt ?? null,
      jobId: jobId ?? exec.jobId ?? null,
      startedAt: current?.startedAt || startedAt,
      finishedAt: new Date().toISOString(),
      checkpoint: current?.checkpoint ?? null,
      claimToken: null,
    };
    await this.deps.execRepo.save(failedExec, this.deps.suppressedWrites);

    if (this.deps.hasWaiter(exec.id)) {
      this.deps.settleWaiter(exec.id, undefined, err);
      return failedExec;
    }
    if (jobId) throw err;
    return failedExec;
  }

  private startLeaseHeartbeat(
    queueService: IQueueClient | undefined,
    job: QueueMessage,
    abortController: AbortController,
    getRemainingSec: () => number
  ): NodeJS.Timeout | null {
    if (!queueService) return null;
    const timer = setInterval(() => {
      if (abortController.signal.aborted) {
        clearInterval(timer);
        return;
      }
      void queueService.touch(job.id, getRemainingSec(), job.claimToken).catch(() => {});
    }, 15000);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  private needsResume(exec: FlowExecution, flow: FlowConfig): boolean {
    return Boolean(
      (exec.checkpoint &&
        ((exec.checkpoint.stepCount ?? 0) > 0 ||
          exec.checkpoint.currentStateName !== flow.definition.startAt)) ||
        (exec.stepLogs && exec.stepLogs.length > 0)
    );
  }

  private async checkAndCleanupDrainedFlowQueue(flowId: string, queueName: string): Promise<void> {
    const queueService = this.deps.getQueueService();
    if (!queueService) return;
    try {
      const flow = await this.deps.flowRepo.getById(flowId);
      if (!flow || !flow.maxConcurrentExecutions || flow.maxConcurrentExecutions < 1) {
        const stats = await queueService.getStats(queueName, true);
        if (stats.queued === 0 && stats.processing <= 1) {
          const remaining = await this.deps.execRepo.countQueued(flowId);
          if (remaining === 0) {
            await queueService.deleteQueue(queueName);
          }
        }
      }
    } catch {
      // ignore
    }
  }
}
