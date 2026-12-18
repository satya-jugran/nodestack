import * as crypto from 'node:crypto';
import type { IFunctionInvoker } from '../../contracts/compute';
import type { IQueueClient } from '../../contracts/messaging';
import type { FlowEngine } from '../../flows/FlowEngine';
import type {
  FlowCheckpoint,
  FlowConfig,
  FlowExecution,
  FlowExecutionOptions,
  FlowStepTransitionEvent,
} from '../../flows/types';
import { AppError, ConflictError } from '../../core/errors/AppError';
import type { FlowExecutionRepository } from './FlowExecutionRepository';
import type { FlowQueueWorker } from './FlowQueueWorker';
import type { FlowRecoveryManager } from './FlowRecoveryManager';

export interface ExecutionWaiter {
  resolve: (exec: FlowExecution) => void;
  reject: (err: any) => void;
  timer?: NodeJS.Timeout;
}

export interface FlowExecutionDispatcherDeps {
  readonly execRepo: FlowExecutionRepository;
  readonly queueWorker: FlowQueueWorker;
  readonly recovery: FlowRecoveryManager;
  readonly engine: FlowEngine;
  readonly functionService?: IFunctionInvoker;
  readonly getQueueService: () => IQueueClient | undefined;
  readonly activeAbortControllers: Map<string, AbortController>;
  readonly activeExecutionClaims: Set<string>;
  readonly pendingExecutionAdmissions: Set<string>;
  readonly executionWaiters: Map<string, ExecutionWaiter>;
  readonly suppressedExecutionWrites: Set<string>;
  readonly persistCheckpoint: (
    executionId: string,
    event: FlowStepTransitionEvent,
    claimToken?: string
  ) => Promise<void>;
  readonly abortExecution: (executionId: string, reason: string) => Promise<FlowExecution>;
}

/**
 * Dispatches throttled (queued) and unconstrained flow executions and resumes,
 * managing waiter promises, timeouts, and claim/abort bookkeeping.
 */
export class FlowExecutionDispatcher {
  constructor(private readonly deps: FlowExecutionDispatcherDeps) {}

  public async dispatchThrottledExecution(
    flow: FlowConfig,
    executionId: string,
    input: any,
    actor: any,
    authContext: any,
    now: string,
    initialCheckpoint: FlowCheckpoint,
    options: FlowExecutionOptions
  ): Promise<FlowExecution> {
    const queueService = this.deps.getQueueService()!;
    const jobId = `job_${executionId}`;
    const shouldWait = options.wait !== false;
    const queuedExec: FlowExecution = {
      id: executionId,
      flowId: flow.id,
      flowName: flow.name,
      status: 'queued',
      input: input !== undefined ? input : null,
      durationMs: 0,
      stepLogs: [],
      actorId: authContext?.id || (typeof actor === 'string' ? actor : options.auditActorId || null),
      actor: authContext,
      queuedAt: now,
      jobId,
      startedAt: now,
      checkpoint: initialCheckpoint,
      claimToken: null,
    };

    const previousRecord = options.executionId
      ? await this.deps.execRepo.getById(options.executionId)
      : null;
    await this.deps.execRepo.save(queuedExec, this.deps.suppressedExecutionWrites);
    const waitPromise = shouldWait ? this.createExecutionWaiter(executionId, flow, options) : null;

    try {
      const queueName = await this.deps.queueWorker.ensureFlowQueueProvisioned(flow);
      await queueService.send({
        id: jobId,
        queue: queueName,
        groupKey: flow.id,
        maxAttempts: 1,
        payload: {
          executionId,
          flowId: flow.id,
          input,
          actor: authContext || actor,
          executionOptions: options,
        },
      });
    } catch (err: any) {
      this.cleanupWaiter(executionId);
      try {
        if (previousRecord) {
          await this.deps.execRepo.save(previousRecord, this.deps.suppressedExecutionWrites);
        } else {
          await this.deps.execRepo.save(
            {
              ...queuedExec,
              status: 'failed',
              error: `Dispatch failed: ${err.message || String(err)}`,
              finishedAt: new Date().toISOString(),
              claimToken: null,
            },
            this.deps.suppressedExecutionWrites
          );
        }
      } catch {
        // ignore
      }
      throw err;
    } finally {
      this.deps.pendingExecutionAdmissions.delete(executionId);
    }

    if (!shouldWait) {
      return (await this.deps.execRepo.getById(executionId)) || queuedExec;
    }
    return await waitPromise!;
  }

  public async dispatchUnconstrainedExecution(
    flow: FlowConfig,
    executionId: string,
    input: any,
    actor: any,
    authContext: any,
    now: string,
    initialCheckpoint: FlowCheckpoint,
    options: FlowExecutionOptions
  ): Promise<FlowExecution> {
    try {
      const shouldWait = options.wait !== false;
      this.deps.activeExecutionClaims.add(executionId);
      const claimToken = crypto.randomUUID();
      const abortController = new AbortController();
      this.deps.activeAbortControllers.set(executionId, abortController);
      const releaseExecLease = await this.deps.recovery.acquireExecutionLease(executionId);

      const initialRunning: FlowExecution = {
        id: executionId,
        flowId: flow.id,
        flowName: flow.name,
        status: 'running',
        input: input !== undefined ? input : null,
        durationMs: 0,
        stepLogs: [],
        actorId: authContext?.id || (typeof actor === 'string' ? actor : options.auditActorId || null),
        actor: authContext,
        queuedAt: null,
        jobId: null,
        startedAt: now,
        checkpoint: initialCheckpoint,
        claimToken,
      };
      try {
        await this.deps.execRepo.save(initialRunning, this.deps.suppressedExecutionWrites);
      } catch (saveErr) {
        await releaseExecLease();
        this.deps.activeExecutionClaims.delete(executionId);
        this.deps.activeAbortControllers.delete(executionId);
        throw saveErr;
      }

      const runPromise = (async (): Promise<FlowExecution> => {
        try {
          const execution = await this.deps.engine.execute(flow.name, flow.definition, input, {
            actor: authContext || actor,
            functionService: this.deps.functionService,
            executionId,
            flowId: flow.id,
            executionOptions: options,
            signal: abortController.signal,
            onStepTransition: (event) => this.deps.persistCheckpoint(executionId, event, claimToken),
          });
          await this.deps.execRepo.save(execution, this.deps.suppressedExecutionWrites);
          return execution;
        } catch (err: any) {
          await this.recordExecutionFailure(flow, executionId, input, actor, authContext, now, err);
          throw err;
        } finally {
          await releaseExecLease();
          await this.releaseLocalExecution(executionId, claimToken);
        }
      })();

      if (!shouldWait) {
        runPromise.catch((err) => {
          console.error(`[FlowService] Background execution failed for flow '${flow.name}':`, err);
        });
        return initialRunning;
      }
      return await runPromise;
    } finally {
      this.deps.pendingExecutionAdmissions.delete(executionId);
    }
  }

  public async dispatchThrottledResume(
    exec: FlowExecution,
    flow: FlowConfig,
    options: FlowExecutionOptions
  ): Promise<FlowExecution> {
    const queueService = this.deps.getQueueService()!;
    const jobId = `job_${exec.id}_resume_${Date.now()}`;
    const now = new Date().toISOString();
    const shouldWait = options.wait !== false;

    const claimed = await this.deps.execRepo.claimForQueuedResume(exec.id, jobId, now);
    if (!claimed) {
      this.deps.pendingExecutionAdmissions.delete(exec.id);
      const current = await this.deps.execRepo.getById(exec.id);
      if (current?.claimToken) {
        throw new ConflictError(`Flow execution '${exec.id}' is already claimed by another runner`);
      }
      if (current?.status === 'queued') {
        throw new ConflictError(`Flow execution '${exec.id}' is currently being executed or resumed`);
      }
      throw new ConflictError(`Could not claim flow execution '${exec.id}'`);
    }

    const waitPromise = shouldWait ? this.createExecutionWaiter(exec.id, flow, options) : null;

    try {
      const queueName = await this.deps.queueWorker.ensureFlowQueueProvisioned(flow);
      if (exec.jobId) {
        try {
          await queueService.cancel(exec.jobId);
        } catch {
          // ignore
        }
      }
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
          isResume: true,
          executionOptions: options,
        },
      });
    } catch (err: any) {
      this.cleanupWaiter(exec.id);
      try {
        await this.deps.execRepo.save(exec, this.deps.suppressedExecutionWrites);
      } catch {
        // ignore
      }
      throw err;
    } finally {
      this.deps.pendingExecutionAdmissions.delete(exec.id);
    }

    if (!shouldWait) {
      return (await this.deps.execRepo.getById(exec.id))!;
    }
    return await waitPromise!;
  }

  public async dispatchUnconstrainedResume(
    exec: FlowExecution,
    flow: FlowConfig,
    resumeInfo: { resumeFrom: any; resumePayload: any },
    options: FlowExecutionOptions
  ): Promise<FlowExecution> {
    try {
      this.deps.activeExecutionClaims.add(exec.id);
      const claimToken = crypto.randomUUID();
      let claimed = false;

      try {
        claimed = await this.deps.execRepo.claimForDirectResume(exec.id, claimToken);
        if (!claimed) {
          await this.throwResumeClaimConflict(exec.id);
        }

        const abortController = new AbortController();
        this.deps.activeAbortControllers.set(exec.id, abortController);
        const releaseExecLease = await this.deps.recovery.acquireExecutionLease(exec.id);
        const recoveryActor = exec.actor || (exec.actorId ? { id: exec.actorId } : undefined);
        const shouldWait = options.wait !== false;

        const runPromise = (async (): Promise<FlowExecution> => {
          try {
            const execution = await this.deps.engine.execute(flow.name, flow.definition, exec.input, {
              actor: recoveryActor,
              functionService: this.deps.functionService,
              executionId: exec.id,
              flowId: flow.id,
              executionOptions: options,
              signal: abortController.signal,
              onStepTransition: (event) => this.deps.persistCheckpoint(exec.id, event, claimToken),
              resumeFrom: resumeInfo.resumeFrom,
            });
            const merged: FlowExecution = {
              ...execution,
              queuedAt: exec.queuedAt ?? null,
              jobId: exec.jobId ?? null,
            };
            await this.deps.execRepo.save(merged, this.deps.suppressedExecutionWrites);
            return merged;
          } catch (err: any) {
            await this.recordResumeFailure(exec, flow, resumeInfo.resumePayload, err);
            throw err;
          } finally {
            await releaseExecLease();
            await this.releaseLocalExecution(exec.id, claimToken);
          }
        })();

        if (!shouldWait) {
          runPromise.catch((err) => {
            console.error(
              `[FlowService] Background resumed execution failed for flow '${flow.name}':`,
              err
            );
          });
          return (await this.deps.execRepo.getById(exec.id))!;
        }
        return await runPromise;
      } finally {
        if (!claimed) {
          this.deps.activeExecutionClaims.delete(exec.id);
          this.deps.suppressedExecutionWrites.delete(exec.id);
        }
      }
    } finally {
      this.deps.pendingExecutionAdmissions.delete(exec.id);
    }
  }

  public cleanupWaiter(executionId: string): void {
    const waiter = this.deps.executionWaiters.get(executionId);
    if (!waiter) return;
    if (waiter.timer) clearTimeout(waiter.timer);
    this.deps.executionWaiters.delete(executionId);
  }

  public settleWaiter(executionId: string, execution?: FlowExecution, error?: any): void {
    const waiter = this.deps.executionWaiters.get(executionId);
    if (!waiter) return;
    this.deps.executionWaiters.delete(executionId);
    if (waiter.timer) clearTimeout(waiter.timer);
    if (error) waiter.reject(error);
    else if (execution) waiter.resolve(execution);
  }

  private createExecutionWaiter(
    executionId: string,
    flow: FlowConfig,
    options: FlowExecutionOptions
  ): Promise<FlowExecution> {
    const timeoutMs =
      options.timeoutMs ||
      (flow.definition.timeoutSeconds ? flow.definition.timeoutSeconds * 1000 : 30000);

    const waitPromise = new Promise<FlowExecution>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cleanupWaiter(executionId);
        void this.deps
          .abortExecution(executionId, `Flow '${flow.name}' execution timed out after ${timeoutMs}ms`)
          .catch(() => {});
        const timeoutErr = new AppError(
          `Flow '${flow.name}' execution timed out after ${timeoutMs}ms`,
          408
        );
        (timeoutErr as any).status = 'timeout';
        reject(timeoutErr);
      }, timeoutMs);
      this.deps.executionWaiters.set(executionId, { resolve, reject, timer });
    });
    waitPromise.catch(() => {});
    return waitPromise;
  }

  private async throwResumeClaimConflict(executionId: string): Promise<never> {
    const current = await this.deps.execRepo.getById(executionId);
    if (current?.claimToken) {
      throw new ConflictError(`Flow execution '${executionId}' is already claimed by another runner`);
    }
    if (current?.status !== 'running' && current?.status !== 'failed') {
      throw new AppError(
        `Cannot resume flow execution '${executionId}' with status '${current?.status}'`,
        400
      );
    }
    throw new ConflictError(`Could not claim flow execution '${executionId}'`);
  }

  private async recordExecutionFailure(
    flow: FlowConfig,
    executionId: string,
    input: any,
    actor: any,
    authContext: any,
    now: string,
    err: any
  ): Promise<void> {
    if (this.deps.suppressedExecutionWrites.has(executionId)) return;
    const existing = await this.deps.execRepo.getById(executionId);
    if (existing?.status === 'aborted') return;
    await this.deps.execRepo.save(
      {
        id: executionId,
        flowId: flow.id,
        flowName: flow.name,
        status: 'failed',
        input: input !== undefined ? input : null,
        output: existing?.output ?? null,
        error: err.message || String(err),
        durationMs: existing?.durationMs || 0,
        stepLogs: existing?.stepLogs || [],
        actorId: authContext?.id || (typeof actor === 'string' ? actor : null),
        actor: authContext,
        queuedAt: existing?.queuedAt ?? null,
        jobId: existing?.jobId ?? null,
        startedAt: existing?.startedAt || now,
        finishedAt: new Date().toISOString(),
        checkpoint: existing?.checkpoint ?? null,
        claimToken: null,
      },
      this.deps.suppressedExecutionWrites
    );
  }

  private async recordResumeFailure(
    exec: FlowExecution,
    flow: FlowConfig,
    resumePayload: any,
    err: any
  ): Promise<void> {
    if (this.deps.suppressedExecutionWrites.has(exec.id)) return;
    const existing = await this.deps.execRepo.getById(exec.id);
    if (existing?.status === 'aborted') return;
    await this.deps.execRepo.save(
      {
        id: exec.id,
        flowId: flow.id,
        flowName: flow.name,
        status: 'failed',
        input: exec.input,
        output: existing?.output ?? resumePayload,
        error: err.message || String(err),
        durationMs: existing?.durationMs || exec.durationMs,
        stepLogs: existing?.stepLogs || exec.stepLogs,
        actorId: exec.actorId,
        actor: exec.actor,
        queuedAt: exec.queuedAt ?? null,
        jobId: exec.jobId ?? null,
        startedAt: exec.startedAt,
        finishedAt: new Date().toISOString(),
        checkpoint: existing?.checkpoint ?? null,
        claimToken: null,
      },
      this.deps.suppressedExecutionWrites
    );
  }

  private async releaseLocalExecution(executionId: string, claimToken: string): Promise<void> {
    await this.deps.execRepo.releaseClaim(executionId, claimToken);
    this.deps.activeExecutionClaims.delete(executionId);
    this.deps.activeAbortControllers.delete(executionId);
    this.deps.suppressedExecutionWrites.delete(executionId);
  }
}
