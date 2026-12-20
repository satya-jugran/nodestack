import type { DatabaseService } from '../../datastore/database/DatabaseService';
import type { EventBus } from '../../../kernel/events/EventBus';
import type { RecordAfterEventContext } from '../../../kernel/events/types';
import type { IFunctionInvoker } from '../../../contracts/compute';
import type { IQueueClient } from '../../../contracts/messaging';
import type { ILeaseManager, IPubSubBus } from '../../../contracts/distributed';
import type { AuthorizationService } from '../../iam/authz/AuthorizationService';
import type { LogService } from '../../observability/logger/LogService';
import { FlowEngine } from './FlowEngine';
import {
  FlowConfig,
  FlowDefinition,
  FlowState,
  CreateFlowDto,
  UpdateFlowDto,
  FlowExecution,
  FlowExecutionOptions,
  FlowCheckpoint,
  FlowStepTransitionEvent,
} from './types';
import {
  AppError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
} from '../../../kernel/errors/AppError';
import { WorkflowsMigrationContributor } from '../../datastore/database/migrations/contributors/WorkflowsMigrationContributor';
import { FlowRepository } from '../FlowRepository';
import { FlowExecutionRepository } from '../FlowExecutionRepository';
import { FlowRecoveryManager } from '../FlowRecoveryManager';
import { FlowQueueWorker } from '../FlowQueueWorker';
import {
  ExecutionWaiter,
  FlowExecutionDispatcher,
} from '../FlowExecutionDispatcher';

export interface FlowServiceOptions {
  engine?: FlowEngine;
  authorizationService?: AuthorizationService;
  recoveryStrategy?: 'abort' | 'resume';
  autoRecoverOnStartup?: boolean;
  queueService?: IQueueClient;
  leaseManager?: ILeaseManager;
  pubSub?: IPubSubBus;
  cronService?: any;
  resolveCronService?: () => any;
  logService?: LogService;
  isProduction?: () => boolean;
}

function normalizeActorContext(actor: any): any {
  if (typeof actor === 'object' && actor !== null) {
    const { tokenKey: _tk, exp: _exp, iat: _iat, ...actorRest } = actor;
    return {
      ...actorRest,
      id: actor.id || actor.email || null,
      email: actor.email,
      isAdmin: Boolean(actor.isAdmin),
      isApiKey: Boolean(actor.isApiKey),
      scopes: Array.isArray(actor.scopes) ? actor.scopes : undefined,
      role: actor.role,
      principalType:
        actor.principalType ||
        (actor.isApiKey
          ? 'api_key'
          : actor.isAdmin && !actor.elevatedByPolicy
            ? 'admin'
            : 'user'),
    };
  }
  return typeof actor === 'string' ? { id: actor } : null;
}

/**
 * Workflow orchestrator facade composing `FlowRepository`, `FlowExecutionRepository`,
 * `FlowQueueWorker`, `FlowExecutionDispatcher`, `FlowRecoveryManager`
 * (backed by `ILeaseManager` & `IPubSubBus`), and `FlowEngine`.
 */
export class FlowService {
  private readonly engine: FlowEngine;
  private readonly flowRepo: FlowRepository;
  private readonly execRepo: FlowExecutionRepository;
  private readonly recovery: FlowRecoveryManager;
  private readonly queueWorker: FlowQueueWorker;
  private readonly dispatcher: FlowExecutionDispatcher;

  private authzService?: AuthorizationService;
  private readonly recoveryStrategy: 'abort' | 'resume';
  private readonly autoRecoverOnStartup: boolean;
  private queueService?: IQueueClient;
  private _cronService?: any;
  private cronServiceExplicit = false;
  private resolveCronService?: () => any;
  private eventsBound = false;

  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly activeExecutionClaims = new Set<string>();
  private readonly pendingExecutionAdmissions = new Set<string>();
  private readonly executionWaiters = new Map<string, ExecutionWaiter>();
  private readonly suppressedExecutionWrites = new Set<string>();

  private get cronService(): any {
    return this.cronServiceExplicit
      ? this._cronService
      : this._cronService ?? this.resolveCronService?.();
  }
  private set cronService(value: any) {
    this.cronServiceExplicit = true;
    this._cronService = value;
  }

  constructor(
    private readonly db: DatabaseService,
    private readonly functionService?: IFunctionInvoker,
    private readonly eventBus?: EventBus,
    appScope: { id: string; name: string; displayName?: string } = { id: 'default', name: 'default' },
    options: FlowServiceOptions = {}
  ) {
    this.engine = options.engine || new FlowEngine();
    this.authzService = options.authorizationService;
    this.recoveryStrategy =
      options.recoveryStrategy || (process.env.FLOW_RECOVERY_STRATEGY as any) || 'abort';
    this.queueService = options.queueService;
    this._cronService = options.cronService;
    this.resolveCronService = options.resolveCronService;
    this.autoRecoverOnStartup = options.autoRecoverOnStartup !== false;

    const appName = appScope?.name || 'default';
    this.flowRepo = new FlowRepository(db, appName, options.isProduction);
    this.execRepo = new FlowExecutionRepository(db, options.logService);

    this.recovery = new FlowRecoveryManager({
      db,
      appName,
      flowRepo: this.flowRepo,
      execRepo: this.execRepo,
      leaseManager: options.leaseManager,
      pubSub: options.pubSub,
      getQueueService: () => this.queueService,
      getActiveExecutionIds: () =>
        Array.from(new Set([...this.activeExecutionClaims, ...this.pendingExecutionAdmissions])),
      getFlowQueueName: (flowId) => FlowService.getFlowQueueName(flowId),
      syncAllFlowQueues: () => this.syncAllFlowQueues(),
      syncFlowQueue: (flow) => this.syncFlowQueue(flow),
      abortExecution: (id, reason) => this.abortExecution(id, reason),
      resumeExecution: (id, opts) => this.resumeExecution(id, opts),
      onRemoteAbort: (id, reason) => this.handleRemoteAbort(id, reason),
    });

    this.queueWorker = new FlowQueueWorker({
      flowRepo: this.flowRepo,
      execRepo: this.execRepo,
      recovery: this.recovery,
      engine: this.engine,
      functionService: this.functionService,
      getQueueService: () => this.queueService,
      activeClaims: this.activeExecutionClaims,
      activeAbortControllers: this.activeAbortControllers,
      suppressedWrites: this.suppressedExecutionWrites,
      hasWaiter: (id) => this.executionWaiters.has(id),
      settleWaiter: (id, exec, err) => this.dispatcher.settleWaiter(id, exec, err),
      persistCheckpoint: (id, evt, claim) => this.persistCheckpoint(id, evt, claim),
      abortExecution: (id, reason) => this.abortExecution(id, reason),
    });

    this.dispatcher = new FlowExecutionDispatcher({
      execRepo: this.execRepo,
      queueWorker: this.queueWorker,
      recovery: this.recovery,
      engine: this.engine,
      functionService: this.functionService,
      getQueueService: () => this.queueService,
      activeAbortControllers: this.activeAbortControllers,
      activeExecutionClaims: this.activeExecutionClaims,
      pendingExecutionAdmissions: this.pendingExecutionAdmissions,
      executionWaiters: this.executionWaiters,
      suppressedExecutionWrites: this.suppressedExecutionWrites,
      persistCheckpoint: (id, evt, claim) => this.persistCheckpoint(id, evt, claim),
      abortExecution: (id, reason) => this.abortExecution(id, reason),
    });
  }

  public async init(): Promise<void> {
    await this.initTables();
    await this.recovery.init();
    if (!this.eventsBound) {
      this.eventsBound = true;
      this.bindEvents();
    }
    await this.syncAllFlowQueues();
    if (this.autoRecoverOnStartup) {
      try {
        await this.handleStartupRecovery();
      } catch (err: any) {
        console.warn(`[FlowService] Startup recovery warning: ${err.message}`);
      }
    }
  }

  public async dispose(): Promise<void> {
    const shutdownReason = 'FlowService shutting down';
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort(shutdownReason);
    }
    this.activeAbortControllers.clear();

    const shutdownErr = new AppError(shutdownReason, 503);
    (shutdownErr as any).status = 'aborted';
    for (const id of Array.from(this.executionWaiters.keys())) {
      this.dispatcher.settleWaiter(id, undefined, shutdownErr);
    }
    await this.recovery.dispose();
  }

  public setCronService(cronService: any): void {
    this.cronService = cronService;
  }

  public setLogService(logService: LogService): void {
    this.execRepo.setLogService(logService);
  }

  public setAuthorizationService(authzService: AuthorizationService): void {
    this.authzService = authzService;
  }

  public static generateExecutionId(): string {
    return FlowEngine.generateExecutionId();
  }

  public static getFlowQueueName(flowId: string): string {
    return FlowQueueWorker.getFlowQueueName(flowId);
  }

  public static extractReferencedFunctions(
    defOrStates: FlowDefinition | Record<string, FlowState> | null | undefined
  ): Set<string> {
    return FlowRepository.extractReferencedFunctions(defOrStates);
  }

  public setQueueService(queueService: IQueueClient): void {
    this.queueService = queueService;
    void this.syncAllFlowQueues();
  }

  public getQueueService(): IQueueClient | undefined {
    return this.queueService;
  }

  public getEngine(): FlowEngine {
    return this.engine;
  }

  public getRecoveryStrategy(): 'abort' | 'resume' {
    return this.recoveryStrategy;
  }

  public async initTables(): Promise<void> {
    try {
      await new WorkflowsMigrationContributor().migrate(this.db.getRootDriver());
    } catch (err: any) {
      console.warn(`[FlowService] initTables warning: ${err.message}`);
    }
  }

  public async syncAllFlowQueues(): Promise<void> {
    return this.queueWorker.syncAllFlowQueues();
  }

  public syncFlowQueue(flow: FlowConfig): void {
    this.queueWorker.syncFlowQueue(flow);
  }

  // ==========================================
  // Flow CRUD
  // ==========================================

  public async getAllFlows(options?: { search?: string; enabled?: boolean }): Promise<FlowConfig[]> {
    return this.flowRepo.getAll(options);
  }

  public async getFlowById(id: string): Promise<FlowConfig | null> {
    return this.flowRepo.getById(id);
  }

  public async getFlowByName(name: string): Promise<FlowConfig | null> {
    return this.flowRepo.getByName(name);
  }

  public async getFlow(idOrName: string): Promise<FlowConfig | null> {
    return this.flowRepo.getByIdOrName(idOrName);
  }

  public async getFlowsReferencingFunction(
    functionName: string,
    functionId?: string
  ): Promise<FlowConfig[]> {
    return this.flowRepo.getFlowsReferencingFunction(functionName, functionId);
  }

  public async createFlow(dto: CreateFlowDto, _actor?: any): Promise<FlowConfig> {
    const created = await this.flowRepo.create(dto);
    this.syncFlowQueue(created);
    if (this.cronService) {
      await this.cronService.syncFlowSchedule(created);
    }
    return created;
  }

  public async updateFlow(idOrName: string, dto: UpdateFlowDto, _actor?: any): Promise<FlowConfig> {
    const { current, updated } = await this.flowRepo.update(idOrName, dto);
    if (updated.name !== current.name && this.authzService) {
      await this.authzService.renameResourceAccess('flow', current.name, updated.name);
    }
    this.syncFlowQueue(updated);
    if (this.cronService) {
      await this.cronService.syncFlowSchedule(updated);
    }
    return updated;
  }

  public async deleteFlow(idOrName: string, _actor?: any): Promise<boolean> {
    const current = await this.getFlow(idOrName);
    if (!current) {
      throw new NotFoundError(`Flow '${idOrName}' not found`);
    }

    if (this.cronService) {
      try {
        await this.cronService.removeTargetSchedules('flow', current.id);
      } catch {
        // ignore
      }
    }
    if (this.queueService) {
      try {
        await this.queueService.deleteQueue(FlowService.getFlowQueueName(current.id));
      } catch {
        // ignore
      }
    }

    try {
      const activeIds = await this.execRepo.findActiveIds(current.id);
      for (const execId of activeIds) {
        this.suppressExecutionWrites(execId);
        try {
          await this.abortExecution(execId, `Flow '${current.id}' was deleted`);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    await this.flowRepo.deleteRow(current.id);
    if (this.authzService) {
      await this.authzService.deleteResourceAccess('flow', current.name);
    }
    return true;
  }

  public async countRunningExecutions(flowId: string): Promise<number> {
    return this.execRepo.countRunning(flowId);
  }

  // ==========================================
  // Authorization & Event Triggers
  // ==========================================

  public async authorizeExecute(flow: FlowConfig, auth?: any): Promise<void> {
    if (auth?.isAdmin) return;
    if (!this.authzService) {
      if (!auth || !auth.id) {
        throw new UnauthorizedError(`Authentication required to execute flow '${flow.name}'`);
      }
      throw new ForbiddenError(`Access denied to execute flow '${flow.name}'`);
    }
    const decision = await this.authzService.authorizeEntity(auth, 'flow', flow.name, 'execute');
    if (!decision.allowed) {
      if (!auth || !auth.id) {
        throw new UnauthorizedError(
          decision.reason || `Authentication required to execute flow '${flow.name}'`
        );
      }
      throw new ForbiddenError(
        decision.reason || `You are not allowed to execute flow '${flow.name}'`
      );
    }
  }

  public async handleRecordEvent(
    action: 'create' | 'update' | 'delete',
    collection: string,
    record: any,
    originalRecord?: any,
    actor?: any
  ): Promise<void> {
    const flows = await this.getAllFlows({ enabled: true });
    const afterAction = `after${action.charAt(0).toUpperCase() + action.slice(1)}`;
    const targetPatterns = [
      `${collection}:${action}`,
      `${collection}:${afterAction}`,
      `${collection}:*`,
      `*:${action}`,
      `*:${afterAction}`,
      '*:*',
      '*',
    ];

    const matchingFlows = flows.filter(
      (flow) =>
        flow.triggerType === 'event' &&
        flow.eventTrigger &&
        targetPatterns.includes(flow.eventTrigger)
    );

    for (const flow of matchingFlows) {
      const eventPayload = {
        collection,
        action,
        record,
        originalRecord,
        timestamp: new Date().toISOString(),
      };
      const triggerActorId = flow.eventTrigger ? `event:${flow.eventTrigger}` : 'system:event';
      this.executeFlow(flow.id, eventPayload, actor ?? null, {
        wait: false,
        trusted: true,
        auditActorId: !actor ? triggerActorId : undefined,
      }).catch((err) => {
        console.error(`[FlowService] Event trigger failed for flow '${flow.name}':`, err);
      });
    }
  }

  // ==========================================
  // Execution, Resume & Abort
  // ==========================================

  public async executeFlow(
    flowIdOrName: string,
    input: any,
    actor?: any,
    options: FlowExecutionOptions = {}
  ): Promise<FlowExecution> {
    const flow = await this.getFlow(flowIdOrName);
    if (!flow) throw new NotFoundError(`Flow '${flowIdOrName}' not found`);
    if (!flow.enabled) throw new AppError(`Flow '${flow.name}' is currently disabled`, 403);
    if (!options.trusted && flow.triggerType === 'http') {
      await this.authorizeExecute(flow, actor);
    }

    const executionId = options.executionId || FlowService.generateExecutionId();
    if (
      this.activeExecutionClaims.has(executionId) ||
      this.pendingExecutionAdmissions.has(executionId)
    ) {
      throw new ConflictError(`Flow execution '${executionId}' is currently running`);
    }

    this.pendingExecutionAdmissions.add(executionId);

    if (options.executionId) {
      const existing = await this.getExecutionById(options.executionId);
      if (existing) {
        this.pendingExecutionAdmissions.delete(executionId);
        if (existing.status === 'running' || existing.status === 'queued' || existing.claimToken) {
          throw new ConflictError(`Flow execution '${options.executionId}' is currently running`);
        }
        throw new ConflictError(`Flow execution '${options.executionId}' already exists`);
      }
    }

    const authContext = normalizeActorContext(actor);
    const now = new Date().toISOString();
    const initialCheckpoint: FlowCheckpoint = {
      currentStateName: flow.definition.startAt,
      currentPayload: input !== undefined ? input : {},
      stepCount: 0,
      loopCounters: {},
      updatedAt: now,
    };

    if (flow.maxConcurrentExecutions && flow.maxConcurrentExecutions >= 1 && this.queueService) {
      return await this.dispatcher.dispatchThrottledExecution(
        flow,
        executionId,
        input,
        actor,
        authContext,
        now,
        initialCheckpoint,
        options
      );
    }

    return await this.dispatcher.dispatchUnconstrainedExecution(
      flow,
      executionId,
      input,
      actor,
      authContext,
      now,
      initialCheckpoint,
      options
    );
  }

  public async persistCheckpoint(
    executionId: string,
    event: FlowStepTransitionEvent,
    claimToken?: string
  ): Promise<void> {
    if (
      this.suppressedExecutionWrites.has(executionId) ||
      this.activeAbortControllers.get(executionId)?.signal.aborted
    ) {
      const cancelErr = new AppError('Execution has been aborted', 499);
      (cancelErr as any).status = 'cancelled';
      throw cancelErr;
    }
    await this.execRepo.persistCheckpoint(executionId, event, claimToken);
  }

  public async abortExecution(
    executionId: string,
    reason = 'Execution aborted due to server restart'
  ): Promise<FlowExecution> {
    this.abortLocalController(executionId, reason);

    const exec = await this.getExecutionById(executionId);
    if (!exec) {
      throw new NotFoundError(`Flow execution '${executionId}' not found`);
    }
    if (exec.status !== 'running' && exec.status !== 'queued') {
      return exec;
    }
    if (exec.jobId && this.queueService) {
      void this.queueService.cancel(exec.jobId).catch(() => {});
    }

    const aborted: FlowExecution = {
      ...exec,
      status: 'aborted',
      error: reason,
      finishedAt: new Date().toISOString(),
      checkpoint: null,
      claimToken: null,
    };
    // Persist aborted state BEFORE publishing cross-node signal so peers never overwrite with 'failed'
    await this.execRepo.save(aborted, this.suppressedExecutionWrites);
    await this.recovery.publishAbortSignal(executionId, reason);

    const abortErr = new AppError(reason, 499);
    (abortErr as any).status = 'aborted';
    this.dispatcher.settleWaiter(executionId, undefined, abortErr);
    return aborted;
  }

  public async resumeExecution(
    executionId: string,
    options: FlowExecutionOptions = {}
  ): Promise<FlowExecution> {
    if (
      this.activeExecutionClaims.has(executionId) ||
      this.pendingExecutionAdmissions.has(executionId)
    ) {
      throw new ConflictError(
        `Flow execution '${executionId}' is currently being executed or resumed`
      );
    }

    const exec = await this.getExecutionById(executionId);
    if (!exec) throw new NotFoundError(`Flow execution '${executionId}' not found`);
    if (exec.claimToken) {
      throw new ConflictError(`Flow execution '${executionId}' is already claimed by another runner`);
    }
    if (exec.status !== 'running' && exec.status !== 'failed') {
      throw new AppError(
        `Cannot resume flow execution '${executionId}' with status '${exec.status}'`,
        400
      );
    }

    const flow = (await this.getFlowById(exec.flowId)) || (await this.getFlowByName(exec.flowName));
    if (!flow) {
      await this.abortExecution(executionId, `Flow '${exec.flowName}' no longer exists`);
      throw new NotFoundError(`Flow '${exec.flowName}' no longer exists`);
    }
    if (!flow.enabled) {
      await this.abortExecution(executionId, `Flow '${flow.name}' is currently disabled`);
      throw new AppError(`Flow '${flow.name}' is currently disabled`, 403);
    }

    const resumeInfo = this.recovery.resolveResumeState(exec, flow);
    if ('completed' in resumeInfo) {
      await this.execRepo.save(resumeInfo.completed, this.suppressedExecutionWrites);
      return resumeInfo.completed;
    }

    this.pendingExecutionAdmissions.add(executionId);

    if (flow.maxConcurrentExecutions && flow.maxConcurrentExecutions >= 1 && this.queueService) {
      return await this.dispatcher.dispatchThrottledResume(exec, flow, options);
    }
    return await this.dispatcher.dispatchUnconstrainedResume(exec, flow, resumeInfo, options);
  }

  public async recoverOrphanedExecutions(
    strategy: 'abort' | 'resume' = this.recoveryStrategy
  ): Promise<FlowExecution[]> {
    return this.recovery.recoverOrphanedExecutions(strategy);
  }

  public async handleStartupRecovery(): Promise<FlowExecution[]> {
    return this.recoverOrphanedExecutions(this.recoveryStrategy);
  }

  public async getExecutions(options?: {
    flowId?: string;
    status?: string;
    page?: number;
    perPage?: number;
  }): Promise<{ items: FlowExecution[]; totalItems: number; page: number; perPage: number }> {
    return this.execRepo.getExecutions(options);
  }

  public async getExecutionById(id: string): Promise<FlowExecution | null> {
    return this.execRepo.getById(id);
  }

  public async clearExecutions(flowId?: string): Promise<boolean> {
    let targetFlowId: string | undefined;
    if (flowId) {
      const flow = await this.getFlow(flowId);
      targetFlowId = flow ? flow.id : flowId;
    }

    try {
      const activeIds = await this.execRepo.findActiveIds(targetFlowId);
      for (const execId of activeIds) {
        this.suppressExecutionWrites(execId);
        try {
          await this.abortExecution(
            execId,
            targetFlowId ? `Executions cleared for flow '${targetFlowId}'` : 'Executions cleared'
          );
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    await this.execRepo.deleteExecutions(targetFlowId);
    return true;
  }

  private abortLocalController(executionId: string, reason: string): void {
    const controller = this.activeAbortControllers.get(executionId);
    if (controller && !controller.signal.aborted) {
      controller.abort(reason);
    }
  }

  private handleRemoteAbort(executionId: string, reason: string): void {
    this.abortLocalController(executionId, reason);
    const abortErr = new AppError(reason, 499);
    (abortErr as any).status = 'aborted';
    this.dispatcher.settleWaiter(executionId, undefined, abortErr);
  }

  private suppressExecutionWrites(executionId: string): void {
    this.suppressedExecutionWrites.add(executionId);
    const timer = setTimeout(() => {
      this.suppressedExecutionWrites.delete(executionId);
    }, 60000);
    timer.unref?.();
  }

  private bindEvents(): void {
    if (!this.eventBus) return;
    this.eventBus.onRecordAfterCreate(async (ctx: RecordAfterEventContext) => {
      await this.handleRecordEvent('create', ctx.collection, ctx.record, undefined, ctx.auth);
    });
    this.eventBus.onRecordAfterUpdate(async (ctx: RecordAfterEventContext) => {
      await this.handleRecordEvent(
        'update',
        ctx.collection,
        ctx.record,
        ctx.originalRecord,
        ctx.auth
      );
    });
    this.eventBus.onRecordAfterDelete(async (ctx: RecordAfterEventContext) => {
      await this.handleRecordEvent('delete', ctx.collection, ctx.record, undefined, ctx.auth);
    });
  }
}
