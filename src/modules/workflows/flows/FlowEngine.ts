import {
  FlowDefinition,
  FlowState,
  FlowStepLog,
  FlowExecution,
  FlowExecutionOptions,
  FlowStateType,
  FlowRetryPolicy,
  FlowCheckpoint,
  FlowStepTransitionEvent,
  FlowResumeOptions,
} from './types';
import { IStateHandler, FlowStateContext, StateExecutionResult } from './runtime/IStateHandler';
import {
  TaskStateHandler,
  ChoiceStateHandler,
  MapStateHandler,
  LoopStateHandler,
  ParallelStateHandler,
  PassStateHandler,
  WaitStateHandler,
  SucceedStateHandler,
  FailStateHandler,
} from './runtime/StateHandlers';
import { FlowPathMapper } from './utils/FlowPathMapper';
import type { IFunctionInvoker } from '../../../contracts/compute';
import { AppError } from '../../../kernel/errors/AppError';
import { generateId } from '../../../kernel/id';

export interface FlowEngineExecuteOptions {
  actor?: any;
  functionService?: IFunctionInvoker;
  executionId?: string;
  flowId?: string;
  executionOptions?: FlowExecutionOptions;
  onStepTransition?: (event: FlowStepTransitionEvent) => Promise<void> | void;
  resumeFrom?: FlowResumeOptions;
  signal?: AbortSignal;
  sharedStepTracker?: { count: number };
}

interface ActorMetadata {
  readonly actorId: string | null;
  readonly actor: any;
}

function deepClone<T>(val: T): T {
  return val !== undefined ? JSON.parse(JSON.stringify(val)) : val;
}

function isTimeoutError(err: any, deadline?: number): boolean {
  return (
    (err instanceof AppError && err.statusCode === 408) ||
    err?.statusCode === 408 ||
    err?.status === 'timeout' ||
    (deadline !== undefined && Date.now() > deadline)
  );
}

function isCancelledError(err: any): boolean {
  return err?.status === 'cancelled' || err?.statusCode === 499;
}

function resolveActorMetadata(actor: any, auditActorId?: string): ActorMetadata {
  const actorId =
    typeof actor === 'string'
      ? actor
      : actor?.id || actor?.email || auditActorId || null;
  const actorObj =
    typeof actor === 'object' && actor !== null
      ? actor
      : actor
        ? { id: actor }
        : null;
  return { actorId, actor: actorObj };
}

function initLoopCounters(
  source?: Map<string, number> | Record<string, number>
): Map<string, number> {
  if (!source) return new Map<string, number>();
  return source instanceof Map ? new Map(source) : new Map(Object.entries(source));
}

export class FlowEngine {
  private handlers = new Map<FlowStateType, IStateHandler<any>>();

  constructor() {
    this.registerDefaultHandlers();
  }

  public static generateExecutionId(): string {
    return generateId('flx');
  }

  public registerHandler(type: FlowStateType, handler: IStateHandler<any>): void {
    this.handlers.set(type, handler);
  }

  private registerDefaultHandlers(): void {
    this.handlers.set('Task', new TaskStateHandler());
    this.handlers.set('Choice', new ChoiceStateHandler());
    this.handlers.set('Map', new MapStateHandler());
    this.handlers.set('Loop', new LoopStateHandler());
    this.handlers.set('Parallel', new ParallelStateHandler());
    this.handlers.set('Pass', new PassStateHandler());
    this.handlers.set('Wait', new WaitStateHandler());
    this.handlers.set('Succeed', new SucceedStateHandler());
    this.handlers.set('Fail', new FailStateHandler());
  }

  /**
   * Executes a complete flow definition from startAt (or resume checkpoint) to completion.
   */
  public async execute(
    flowName: string,
    definition: FlowDefinition,
    input: any,
    options: FlowEngineExecuteOptions = {}
  ): Promise<FlowExecution> {
    const startedAt = options.resumeFrom?.startedAt || new Date().toISOString();
    const startTime = Date.now();
    const baseDurationMs = options.resumeFrom?.durationMs || 0;
    const executionId =
      options.executionId || options.executionOptions?.executionId || FlowEngine.generateExecutionId();
    const stepLogs: FlowStepLog[] = options.resumeFrom?.stepLogs ? [...options.resumeFrom.stepLogs] : [];
    const loopCounters = initLoopCounters(options.resumeFrom?.loopCounters);
    const timeoutMs =
      options.executionOptions?.timeoutMs ||
      (definition.timeoutSeconds ? definition.timeoutSeconds * 1000 : 30000);
    const deadline = startTime + timeoutMs;
    const maxStepTransitions = 500;
    let stepCount = options.resumeFrom?.stepCount || stepLogs.length;
    const stepTracker = options.sharedStepTracker || { count: stepCount };

    let currentStateName: string | undefined = options.resumeFrom
      ? options.resumeFrom.stateName
      : definition.startAt;
    let currentPayload =
      options.resumeFrom?.payload !== undefined
        ? deepClone(options.resumeFrom.payload)
        : input !== undefined
          ? deepClone(input)
          : {};
    let lastStepInputSnapshot: any = deepClone(currentPayload);

    const subFlowExecutor = this.createSubFlowExecutor(
      flowName,
      definition,
      deadline,
      stepTracker,
      options
    );

    try {
      while (currentStateName) {
        this.assertExecutionCanProceed(
          flowName,
          timeoutMs,
          deadline,
          options.signal,
          ++stepCount,
          ++stepTracker.count,
          maxStepTransitions
        );

        const state = this.resolveStateOrThrow(definition, currentStateName, flowName);
        const handler = this.resolveHandlerOrThrow(state.type);
        const stepStartTime = Date.now();
        const stepInputSnapshot = deepClone(currentPayload);
        lastStepInputSnapshot = stepInputSnapshot;

        const stateContext: FlowStateContext = {
          flowName,
          stateName: currentStateName,
          payload: currentPayload,
          actor: options.actor,
          functionService: options.functionService,
          loopCounters,
          executeSubFlow: subFlowExecutor,
          signal: options.signal,
        };

        let stepResult: StateExecutionResult;
        try {
          stepResult = await this.executeStateWithTimeout(
            handler,
            state,
            stateContext,
            flowName,
            timeoutMs,
            deadline
          );
        } catch (err: any) {
          const caughtNext = await this.handleStepException({
            err,
            state,
            currentStateName,
            currentPayload,
            stepInputSnapshot,
            stepStartTime,
            stepCount,
            loopCounters,
            stepLogs,
            executionId,
            flowName,
            baseDurationMs,
            startTime,
            deadline,
            options,
          });
          currentPayload = caughtNext.payload;
          currentStateName = caughtNext.nextState;
          continue;
        }

        const transition = await this.recordStepOutcome({
          state,
          currentStateName,
          stepInputSnapshot,
          stepResult,
          stepStartTime,
          stepCount,
          loopCounters,
          stepLogs,
          executionId,
          flowName,
          timeoutMs,
          deadline,
          baseDurationMs,
          startTime,
          options,
        });

        currentPayload = transition.payload;
        if (transition.isEnd) break;
        currentStateName = transition.nextState;
      }

      if (Date.now() > deadline) {
        throw new AppError(`Flow '${flowName}' execution timed out after ${timeoutMs}ms`, 408);
      }

      const actorMeta = resolveActorMetadata(options.actor, options.executionOptions?.auditActorId);
      return {
        id: executionId,
        flowId: options.flowId || 'inline',
        flowName,
        status: 'succeeded',
        input,
        output: currentPayload,
        durationMs: baseDurationMs + (Date.now() - startTime),
        stepLogs,
        actorId: actorMeta.actorId,
        actor: actorMeta.actor,
        startedAt,
        finishedAt: new Date().toISOString(),
        checkpoint: null,
      };
    } catch (err: any) {
      return this.buildErrorExecution({
        err,
        executionId,
        flowName,
        input,
        currentPayload,
        currentStateName,
        lastStepInputSnapshot,
        stepCount,
        loopCounters,
        stepLogs,
        startedAt,
        baseDurationMs,
        startTime,
        options,
      });
    }
  }

  private assertExecutionCanProceed(
    flowName: string,
    timeoutMs: number,
    deadline: number,
    signal: AbortSignal | undefined,
    stepCount: number,
    sharedCount: number,
    maxStepTransitions: number
  ): void {
    if (signal?.aborted) {
      const cancelErr = new AppError(
        signal.reason || `Flow '${flowName}' execution was cancelled`,
        499
      );
      (cancelErr as any).status = 'cancelled';
      throw cancelErr;
    }
    if (Date.now() > deadline) {
      throw new AppError(`Flow '${flowName}' execution timed out after ${timeoutMs}ms`, 408);
    }
    if (stepCount > maxStepTransitions || sharedCount > maxStepTransitions) {
      throw new AppError(
        `Flow '${flowName}' exceeded maximum step transitions (${maxStepTransitions})`,
        400
      );
    }
  }

  private resolveStateOrThrow(
    definition: FlowDefinition,
    stateName: string,
    flowName: string
  ): FlowState {
    const state = definition.states[stateName];
    if (!state) {
      throw new AppError(`State '${stateName}' not found in flow '${flowName}'`);
    }
    return state;
  }

  private resolveHandlerOrThrow(type: FlowStateType): IStateHandler<any> {
    const handler = this.handlers.get(type);
    if (!handler) {
      throw new AppError(`No handler registered for state type '${type}'`);
    }
    return handler;
  }

  private createSubFlowExecutor(
    flowName: string,
    definition: FlowDefinition,
    deadline: number,
    stepTracker: { count: number },
    options: FlowEngineExecuteOptions
  ): (states: Record<string, FlowState>, startAt: string, subInput: any) => Promise<any> {
    return async (states, startAt, subInput) => {
      const remainingMs = Math.max(1, deadline - Date.now());
      const subOptions: FlowEngineExecuteOptions = {
        ...options,
        executionId: undefined,
        onStepTransition: undefined,
        resumeFrom: undefined,
        signal: options.signal,
        sharedStepTracker: stepTracker,
        executionOptions: {
          ...options.executionOptions,
          executionId: undefined,
          timeoutMs: options.executionOptions?.timeoutMs
            ? Math.min(options.executionOptions.timeoutMs, remainingMs)
            : remainingMs,
        },
      };
      const subDef: FlowDefinition = {
        startAt,
        states,
        timeoutSeconds: definition.timeoutSeconds,
      };
      const subExec = await this.execute(flowName, subDef, subInput, subOptions);
      if (subExec.status === 'succeeded') {
        return subExec.output;
      }
      if (subExec.status === 'timeout') {
        const timeoutErr = new AppError(subExec.error || `Sub-flow in '${flowName}' timed out`, 408);
        (timeoutErr as any).status = 'timeout';
        throw timeoutErr;
      }
      if (subExec.status === 'cancelled') {
        const cancelErr = new AppError(
          subExec.error || `Sub-flow in '${flowName}' was cancelled`,
          499
        );
        (cancelErr as any).status = 'cancelled';
        throw cancelErr;
      }
      const err = new Error(subExec.error || `Sub-flow execution ${subExec.status}`);
      err.name = subExec.errorName || 'Error';
      if (subExec.errorCode) (err as any).code = subExec.errorCode;
      throw err;
    };
  }

  private async executeStateWithTimeout(
    handler: IStateHandler<any>,
    state: FlowState,
    stateContext: FlowStateContext,
    flowName: string,
    timeoutMs: number,
    deadline: number
  ): Promise<StateExecutionResult> {
    const remainingMs = Math.max(1, deadline - Date.now());
    let stepTimer: any;
    const stepTimeoutPromise = new Promise<never>((_, reject) => {
      stepTimer = setTimeout(() => {
        const timeoutErr = new AppError(
          `Flow '${flowName}' execution timed out after ${timeoutMs}ms`,
          408
        );
        (timeoutErr as any).status = 'timeout';
        reject(timeoutErr);
      }, remainingMs);
    });

    try {
      return await Promise.race([
        this.executeWithRetry(handler, state, stateContext),
        stepTimeoutPromise,
      ]);
    } finally {
      clearTimeout(stepTimer);
    }
  }

  private async handleStepException(params: {
    err: any;
    state: FlowState;
    currentStateName: string;
    currentPayload: any;
    stepInputSnapshot: any;
    stepStartTime: number;
    stepCount: number;
    loopCounters: Map<string, number>;
    stepLogs: FlowStepLog[];
    executionId: string;
    flowName: string;
    baseDurationMs: number;
    startTime: number;
    deadline: number;
    options: FlowEngineExecuteOptions;
  }): Promise<{ nextState: string; payload: any }> {
    const { err, state, currentStateName, stepInputSnapshot, stepLogs, options } = params;
    const durationMs = params.baseDurationMs + (Date.now() - params.startTime);

    if (!isTimeoutError(err, params.deadline) && !isCancelledError(err)) {
      const caught = this.tryCatchTransition(state, err, params.currentPayload);
      if (caught) {
        const stepLog: FlowStepLog = {
          step: currentStateName,
          type: state.type,
          input: stepInputSnapshot,
          output: caught.payload,
          status: 'failed',
          durationMs: Date.now() - params.stepStartTime,
          error: err.message || String(err),
          timestamp: new Date().toISOString(),
          nextState: caught.nextState,
        };
        stepLogs.push(stepLog);
        await this.emitStepTransition(options, {
          executionId: params.executionId,
          flowId: options.flowId,
          flowName: params.flowName,
          step: stepLog.step,
          stepLog,
          stepLogs,
          nextState: caught.nextState,
          payload: caught.payload,
          durationMs,
          isEnd: false,
          status: 'running',
          checkpointStateName: caught.nextState,
          stepCount: params.stepCount,
          loopCounters: params.loopCounters,
        });
        return caught;
      }
    }

    const failedStepLog: FlowStepLog = {
      step: currentStateName,
      type: state.type,
      input: stepInputSnapshot,
      status: 'failed',
      durationMs: Date.now() - params.stepStartTime,
      error: err.message || String(err),
      timestamp: new Date().toISOString(),
    };
    stepLogs.push(failedStepLog);
    await this.emitStepTransition(options, {
      executionId: params.executionId,
      flowId: options.flowId,
      flowName: params.flowName,
      step: currentStateName,
      stepLog: failedStepLog,
      stepLogs,
      nextState: undefined,
      payload: stepInputSnapshot,
      durationMs,
      isEnd: true,
      status: 'failed',
      checkpointStateName: currentStateName,
      stepCount: params.stepCount,
      loopCounters: params.loopCounters,
    });
    throw err;
  }

  private async recordStepOutcome(params: {
    state: FlowState;
    currentStateName: string;
    stepInputSnapshot: any;
    stepResult: StateExecutionResult;
    stepStartTime: number;
    stepCount: number;
    loopCounters: Map<string, number>;
    stepLogs: FlowStepLog[];
    executionId: string;
    flowName: string;
    timeoutMs: number;
    deadline: number;
    baseDurationMs: number;
    startTime: number;
    options: FlowEngineExecuteOptions;
  }): Promise<{ isEnd: boolean; nextState?: string; payload: any }> {
    const { state, currentStateName, stepInputSnapshot, stepResult, stepLogs, options } = params;
    const isEnd = Boolean(stepResult.isEnd || !stepResult.nextState);
    const nextState = isEnd ? undefined : stepResult.nextState;
    const durationMs = params.baseDurationMs + (Date.now() - params.startTime);

    const stepLog: FlowStepLog = {
      step: currentStateName,
      type: state.type,
      input: stepInputSnapshot,
      output: deepClone(stepResult.payload),
      status: stepResult.status,
      durationMs: Date.now() - params.stepStartTime,
      error: stepResult.error,
      timestamp: new Date().toISOString(),
      nextState,
    };
    stepLogs.push(stepLog);

    if (stepResult.status === 'failed') {
      await this.emitStepTransition(options, {
        executionId: params.executionId,
        flowId: options.flowId,
        flowName: params.flowName,
        step: currentStateName,
        stepLog,
        stepLogs,
        nextState: undefined,
        payload: stepInputSnapshot,
        durationMs,
        isEnd: true,
        status: 'failed',
        checkpointStateName: currentStateName,
        stepCount: params.stepCount,
        loopCounters: params.loopCounters,
      });
      throw new Error(stepResult.error || `Step '${currentStateName}' failed`);
    }

    if (Date.now() > params.deadline) {
      throw new AppError(
        `Flow '${params.flowName}' execution timed out after ${params.timeoutMs}ms`,
        408
      );
    }

    await this.emitStepTransition(options, {
      executionId: params.executionId,
      flowId: options.flowId,
      flowName: params.flowName,
      step: currentStateName,
      stepLog,
      stepLogs,
      nextState,
      payload: stepResult.payload,
      durationMs,
      isEnd,
      status: isEnd ? 'succeeded' : 'running',
      checkpointStateName: nextState || null,
      stepCount: params.stepCount,
      loopCounters: params.loopCounters,
    });

    return { isEnd, nextState, payload: stepResult.payload };
  }

  private async emitStepTransition(
    options: FlowEngineExecuteOptions,
    params: {
      executionId: string;
      flowId?: string;
      flowName: string;
      step: string;
      stepLog: FlowStepLog;
      stepLogs: FlowStepLog[];
      nextState: string | undefined;
      payload: any;
      durationMs: number;
      isEnd: boolean;
      status: 'running' | 'succeeded' | 'failed';
      checkpointStateName: string | null;
      stepCount: number;
      loopCounters: Map<string, number>;
    }
  ): Promise<void> {
    if (!options.onStepTransition) return;
    const checkpoint: FlowCheckpoint = {
      currentStateName: params.checkpointStateName,
      currentPayload: params.payload,
      stepCount: params.stepCount,
      loopCounters: Object.fromEntries(params.loopCounters),
      updatedAt: new Date().toISOString(),
    };
    await options.onStepTransition({
      executionId: params.executionId,
      flowId: params.flowId,
      flowName: params.flowName,
      step: params.step,
      stepLog: params.stepLog,
      stepLogs: params.stepLogs,
      nextState: params.nextState,
      payload: params.payload,
      durationMs: params.durationMs,
      isEnd: params.isEnd,
      status: params.status,
      checkpoint,
    });
  }

  private buildErrorExecution(params: {
    err: any;
    executionId: string;
    flowName: string;
    input: any;
    currentPayload: any;
    currentStateName: string | undefined;
    lastStepInputSnapshot: any;
    stepCount: number;
    loopCounters: Map<string, number>;
    stepLogs: FlowStepLog[];
    startedAt: string;
    baseDurationMs: number;
    startTime: number;
    options: FlowEngineExecuteOptions;
  }): FlowExecution {
    const { err, options } = params;
    const actorMeta = resolveActorMetadata(options.actor, options.executionOptions?.auditActorId);
    const status = isTimeoutError(err)
      ? 'timeout'
      : isCancelledError(err)
        ? 'cancelled'
        : 'failed';

    return {
      id: params.executionId,
      flowId: options.flowId || 'inline',
      flowName: params.flowName,
      status,
      input: params.input,
      output: params.currentPayload,
      error: err?.message || String(err),
      errorName: err?.name || (err instanceof Error ? 'Error' : undefined),
      errorCode: err?.code ? String(err.code) : undefined,
      durationMs: params.baseDurationMs + (Date.now() - params.startTime),
      stepLogs: params.stepLogs,
      actorId: actorMeta.actorId,
      actor: actorMeta.actor,
      startedAt: params.startedAt,
      finishedAt: new Date().toISOString(),
      checkpoint:
        params.currentStateName && !err?.message?.includes('Failed to persist checkpoint')
          ? {
              currentStateName: params.currentStateName,
              currentPayload: params.lastStepInputSnapshot,
              stepCount: params.stepCount,
              loopCounters: Object.fromEntries(params.loopCounters),
              updatedAt: new Date().toISOString(),
            }
          : null,
    };
  }

  private async executeWithRetry(
    handler: IStateHandler<any>,
    state: FlowState,
    context: FlowStateContext
  ): Promise<StateExecutionResult> {
    const retryPolicies = state.retry;
    let attempt = 0;

    while (true) {
      if (context.signal?.aborted) {
        const cancelErr = new AppError('State execution aborted', 499);
        (cancelErr as any).status = 'cancelled';
        throw cancelErr;
      }

      try {
        return await handler.execute(state, context);
      } catch (err: any) {
        attempt++;
        const policy = this.findMatchingRetryPolicy(retryPolicies, err);
        const maxAttempts = policy?.maxAttempts ?? 3;
        if (!policy || attempt >= maxAttempts) {
          throw err;
        }

        const baseInterval = policy.intervalSeconds ?? 1;
        const rate = policy.backoffRate ?? 2;
        const delayMs = baseInterval * Math.pow(rate, attempt - 1) * 1000;
        await this.sleepWithAbort(delayMs, context.signal);
      }
    }
  }

  private sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      const cancelErr = new AppError('State execution aborted during retry backoff', 499);
      (cancelErr as any).status = 'cancelled';
      return Promise.reject(cancelErr);
    }

    return new Promise<void>((resolve, reject) => {
      let timer: any;
      const onAbort = () => {
        clearTimeout(timer);
        const cancelErr = new AppError('State execution aborted during retry backoff', 499);
        (cancelErr as any).status = 'cancelled';
        reject(cancelErr);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
    });
  }

  private findMatchingRetryPolicy(
    policies: FlowRetryPolicy[] | undefined,
    error: any
  ): FlowRetryPolicy | undefined {
    if (!policies || policies.length === 0) return undefined;

    const errName = error.name || 'Error';
    const errCode = error.code ? String(error.code) : undefined;
    const errMsg = error.message || '';

    return policies.find((policy) => {
      if (
        !policy.errorEquals ||
        policy.errorEquals.length === 0 ||
        policy.errorEquals.includes('*') ||
        policy.errorEquals.includes('States.ALL')
      ) {
        return true;
      }
      return policy.errorEquals.some(
        (expected) => expected === errName || (errCode && expected === errCode) || errMsg.includes(expected)
      );
    });
  }

  private tryCatchTransition(
    state: FlowState,
    error: any,
    currentPayload: any
  ): { nextState: string; payload: any } | null {
    const catchPolicies = state.catch;
    if (!catchPolicies || catchPolicies.length === 0) return null;

    const errName = error.name || 'Error';
    const errCode = error.code ? String(error.code) : undefined;
    const errMsg = error.message || '';

    const matchingPolicy = catchPolicies.find((policy) => {
      if (
        !policy.errorEquals ||
        policy.errorEquals.length === 0 ||
        policy.errorEquals.includes('*') ||
        policy.errorEquals.includes('States.ALL')
      ) {
        return true;
      }
      return policy.errorEquals.some(
        (expected) => expected === errName || (errCode && expected === errCode) || errMsg.includes(expected)
      );
    });

    if (!matchingPolicy) return null;

    const errorDetails = {
      error: errName,
      message: errMsg,
      code: errCode,
      statusCode: (error as any).statusCode || 500,
    };

    return {
      nextState: matchingPolicy.next,
      payload: FlowPathMapper.applyResult(currentPayload, errorDetails, matchingPolicy.resultPath),
    };
  }
}
