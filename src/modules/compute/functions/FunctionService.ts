import type { DatabaseService } from '../../datastore/database/DatabaseService';
import type { SchemaService } from '../../datastore/schema/SchemaService';
import type { RecordService } from '../../datastore/records/RecordService';
import type { RuleEngine } from '../../datastore/rules/RuleEngine';
import type { EventBus } from '../../../kernel/events/EventBus';
import type { IWorkflowLauncher } from '../../../contracts/workflows';
import type { IQueueClient } from '../../../contracts/messaging';
import type { IQuotaEnforcer } from '../../../contracts/quotas';
import type { AuthService } from '../../iam/auth/AuthService';
import type { ApiKeyService } from '../../iam/auth/ApiKeyService';
import type { LogService } from '../../observability/logger/LogService';
import type { IPolicyEvaluator } from '../../../contracts/iam';
import { FunctionConcurrencyLimitError } from '../../../contracts/compute';
import { SandboxedRunner } from './runtime/SandboxedRunner';
import {
  FunctionConfig,
  CreateFunctionDto,
  UpdateFunctionDto,
  FunctionRequestContext,
  FunctionEventContext,
  FunctionCronContext,
  FunctionExecutionResult,
} from './types';
import {
  AppError,
  NotFoundError,
  ForbiddenError,
  UnauthorizedError,
  ConflictError,
} from '../../../kernel/errors/AppError';
import { validateResourceKey } from '../../../kernel/resourceId';
import { ComputeMigrationContributor } from '../../datastore/database/migrations/contributors/ComputeMigrationContributor';
import { FunctionRepository } from '../FunctionRepository';
import { FunctionLogRepository } from '../FunctionLogRepository';
import { ConcurrencyLimiter } from '../ConcurrencyLimiter';
import { HostBridgeFactory } from '../HostBridgeFactory';

export { FunctionConcurrencyLimitError };

export interface FunctionServiceOptions {
  runner?: SandboxedRunner;
  maxConcurrent?: number;
  maxRecursionDepth?: number;
  flowService?: IWorkflowLauncher;
  queueService?: IQueueClient;
  authService?: AuthService;
  apiKeyService?: ApiKeyService;
  authorizationService?: IPolicyEvaluator;
  quotaEnforcer?: IQuotaEnforcer;
  cronService?: any;
  resolveFlowService?: () => IWorkflowLauncher | undefined;
  resolveQueueService?: () => IQueueClient | undefined;
  resolveCronService?: () => any;
  logService?: LogService;
  isProduction?: () => boolean;
}

/**
 * Compute facade composing `FunctionRepository`, `FunctionLogRepository`,
 * `ConcurrencyLimiter` (with `IQuotaEnforcer`), `HostBridgeFactory`, and `SandboxedRunner`.
 */
export class FunctionService {
  private readonly runner: SandboxedRunner;
  private readonly repo: FunctionRepository;
  private readonly logRepo: FunctionLogRepository;
  private readonly limiter: ConcurrencyLimiter;
  private readonly bridgeFactory: HostBridgeFactory;

  private _flowService?: IWorkflowLauncher;
  private _queueService?: IQueueClient;
  private _cronService?: any;
  private flowServiceExplicit = false;
  private queueServiceExplicit = false;
  private cronServiceExplicit = false;
  private authService?: AuthService;
  private apiKeyService?: ApiKeyService;
  private authzService?: IPolicyEvaluator;
  private logService?: LogService;
  private resolveFlowService?: () => IWorkflowLauncher | undefined;
  private resolveQueueService?: () => IQueueClient | undefined;
  private resolveCronService?: () => any;
  private isProduction?: () => boolean;

  private get flowService(): IWorkflowLauncher | undefined {
    return this.flowServiceExplicit
      ? this._flowService
      : this._flowService ?? this.resolveFlowService?.();
  }
  private set flowService(value: IWorkflowLauncher | undefined) {
    this.flowServiceExplicit = true;
    this._flowService = value;
  }

  private get queueService(): IQueueClient | undefined {
    return this.queueServiceExplicit
      ? this._queueService
      : this._queueService ?? this.resolveQueueService?.();
  }
  private set queueService(value: IQueueClient | undefined) {
    this.queueServiceExplicit = true;
    this._queueService = value;
  }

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
    schemaService?: SchemaService,
    recordService?: RecordService,
    _ruleEngine?: RuleEngine,
    _eventBus?: EventBus,
    appScope: { id: string; name: string; displayName?: string } = { id: 'default', name: 'default' },
    options: FunctionServiceOptions = {}
  ) {
    this.runner = options.runner || new SandboxedRunner();
    this._flowService = options.flowService;
    this._queueService = options.queueService;
    this._cronService = options.cronService;
    this.authService = options.authService;
    this.apiKeyService = options.apiKeyService;
    this.authzService = options.authorizationService;
    this.logService = options.logService;
    this.resolveFlowService = options.resolveFlowService;
    this.resolveQueueService = options.resolveQueueService;
    this.resolveCronService = options.resolveCronService;
    this.isProduction = options.isProduction;

    this.repo = new FunctionRepository(db, appScope.name || 'default');
    this.logRepo = new FunctionLogRepository(db, this.logService);
    this.limiter = new ConcurrencyLimiter({
      maxConcurrent: options.maxConcurrent ?? 15,
      maxRecursionDepth: options.maxRecursionDepth ?? 5,
      tenantId: appScope.name || 'default',
      quotaEnforcer: options.quotaEnforcer,
      onReleased: () => this.queueService?.wakeAllWorkers(),
    });
    this.bridgeFactory = new HostBridgeFactory({
      db,
      appScope,
      schemaService,
      recordService,
      getQueueService: () => this.queueService,
      getAuthzService: () => this.authzService,
      getAuthService: () => this.authService,
      getApiKeyService: () => this.apiKeyService,
      getLogService: () => this.logService,
    });
  }

  public setAuthorizationService(authzService: IPolicyEvaluator): void {
    this.authzService = authzService;
  }

  public setLogService(logService: LogService): void {
    this.logService = logService;
    this.logRepo.setLogService(logService);
  }

  public setCronService(cronService: any): void {
    this.cronService = cronService;
  }

  public setFlowService(flowService: IWorkflowLauncher): void {
    this.flowService = flowService;
  }

  public getFlowService(): IWorkflowLauncher | undefined {
    return this.flowService;
  }

  public setQueueService(queueService: IQueueClient): void {
    this.queueService = queueService;
  }

  public getQueueService(): IQueueClient | undefined {
    return this.queueService;
  }

  public setAuthServices(authService?: AuthService, apiKeyService?: ApiKeyService): void {
    if (authService) this.authService = authService;
    if (apiKeyService) this.apiKeyService = apiKeyService;
  }

  public hasAuthServices(): boolean {
    return Boolean(this.authService || this.apiKeyService);
  }

  public getActiveExecutions(): number {
    return this.limiter.getActiveExecutions();
  }

  public getMaxConcurrent(): number {
    return this.limiter.getMaxConcurrent();
  }

  public getAvailableCapacity(): number {
    return this.limiter.getAvailableCapacity();
  }

  public getMaxRecursionDepth(): number {
    return this.limiter.getMaxRecursionDepth();
  }

  public getConcurrencyLimiter(): ConcurrencyLimiter {
    return this.limiter;
  }

  public getRunner(): SandboxedRunner {
    return this.runner;
  }

  public async init(): Promise<void> {
    await this.initTables();
  }

  public async initTables(): Promise<void> {
    try {
      await new ComputeMigrationContributor().migrate(this.db.getRootDriver());
    } catch (err: any) {
      console.warn(`[FunctionService] initTables warning: ${err.message}`);
    }
  }

  // ==========================================
  // Function CRUD
  // ==========================================

  public async getAllFunctions(options?: { search?: string; enabled?: boolean }): Promise<FunctionConfig[]> {
    return this.repo.getAll(options);
  }

  public async getFunctionById(id: string): Promise<FunctionConfig | null> {
    return this.repo.getById(id);
  }

  public async getFunctionByName(name: string): Promise<FunctionConfig | null> {
    return this.repo.getByName(name);
  }

  public async createFunction(dto: CreateFunctionDto, _actor?: any): Promise<FunctionConfig> {
    const created = await this.repo.insert(dto);
    if (this.cronService) {
      await this.cronService.syncFunctionSchedule(created);
    }
    return created;
  }

  public async updateFunction(id: string, dto: UpdateFunctionDto, _actor?: any): Promise<FunctionConfig> {
    this.repo.validateCronFields(dto.cronSchedule, dto.cronTimezone, dto.cronMissedPolicy);

    const current = (await this.getFunctionById(id)) || (await this.getFunctionByName(id));
    if (!current) {
      throw new NotFoundError(`Function '${id}' not found`);
    }

    let name = current.name;
    if (dto.name !== undefined) {
      if (typeof dto.name !== 'string') {
        throw new AppError('Function name must be a non-empty string', 400);
      }
      if (dto.name.trim() !== current.name) {
        if (this.isProduction?.()) {
          throw new ForbiddenError(
            `Cannot rename function '${current.name}' while the application is in production mode. Update displayName or switch the application to development mode.`,
            { code: 'PRODUCTION_IMMUTABLE' }
          );
        }
        const cleanName = validateResourceKey(dto.name, 'Function name');
        const conflict = await this.getFunctionByName(cleanName);
        if (conflict && conflict.id !== current.id) {
          throw new ConflictError(`Function with name '${cleanName}' already exists`);
        }
        name = cleanName;
      }
    }

    const { updated } = await this.repo.update(current.id, current, name, dto);
    if (name !== current.name && this.authzService) {
      await this.authzService.renameResourceAccess('function', current.name, name);
    }
    if (this.cronService) {
      await this.cronService.syncFunctionSchedule(updated);
    }
    return updated;
  }

  public async getDependentFlows(functionName: string, functionId?: string): Promise<Array<{ id: string; name: string }>> {
    if (this.flowService) {
      const flows = await this.flowService.getFlowsReferencingFunction(functionName, functionId);
      return (flows || []).map((f: any) => ({ id: f.id, name: f.name }));
    }
    return this.repo.getDependentFlowsDirect(functionName, functionId);
  }

  public async getDependentQueues(functionName: string, functionId?: string): Promise<Array<{ name: string }>> {
    return this.repo.getDependentQueues(functionName, functionId);
  }

  public async deleteFunction(id: string, _actor?: any, options?: { force?: boolean }): Promise<boolean> {
    const current = (await this.getFunctionById(id)) || (await this.getFunctionByName(id));
    if (!current) {
      throw new NotFoundError(`Function '${id}' not found`);
    }

    if (!options?.force) {
      const [dependentFlows, dependentQueues] = await Promise.all([
        this.getDependentFlows(current.name, current.id),
        this.getDependentQueues(current.name, current.id),
      ]);
      if (dependentFlows.length > 0) {
        const flowList = dependentFlows.map((f) => `'${f.name}'`).join(', ');
        throw new ConflictError(
          `Cannot delete function '${current.name}': referenced by ${dependentFlows.length} flow(s) (${flowList})`
        );
      }
      if (dependentQueues.length > 0) {
        const queueList = dependentQueues.map((q) => `'${q.name}'`).join(', ');
        throw new ConflictError(
          `Cannot delete function '${current.name}': bound as targetFunction by ${dependentQueues.length} queue(s) (${queueList})`
        );
      }
    }

    if (this.cronService) {
      try {
        await this.cronService.removeTargetSchedules('function', current.id);
      } catch {
        // ignore
      }
    }
    await this.repo.delete(current.id);
    if (this.authzService) {
      await this.authzService.deleteResourceAccess('function', current.name);
    }
    return true;
  }

  // ==========================================
  // Authorization & Execution
  // ==========================================

  public async authorizeInvoke(fn: FunctionConfig, auth?: any): Promise<void> {
    if (auth?.isAdmin) return;
    if (!this.authzService) {
      if (!auth || !auth.id) {
        throw new UnauthorizedError(`Authentication required to invoke function '${fn.name}'`);
      }
      throw new ForbiddenError(`Access denied to invoke function '${fn.name}'`);
    }
    const decision = await this.authzService.authorizeEntity(auth, 'function', fn.name, 'invoke');
    if (!decision.allowed) {
      if (!auth || !auth.id) {
        throw new UnauthorizedError(decision.reason || `Authentication required to invoke function '${fn.name}'`);
      }
      throw new ForbiddenError(decision.reason || `You are not allowed to invoke function '${fn.name}'`);
    }
  }

  public async resolveAuthFromHeaders(
    headers: Record<string, any> = {}
  ): Promise<{ hasAuthHeader: boolean; resolvedAuth: any }> {
    return this.bridgeFactory.resolveAuthFromHeaders(headers);
  }

  public async executeFunction(
    functionIdOrName: string,
    requestCtx?: FunctionRequestContext,
    actor?: any
  ): Promise<FunctionExecutionResult> {
    const fn = await this.resolveEnabledFunction(functionIdOrName);

    if (requestCtx?.method && fn.methods.length > 0 && !fn.methods.includes('*')) {
      const allowedMethods = fn.methods.map((m) => m.toUpperCase());
      if (!allowedMethods.includes(requestCtx.method.toUpperCase())) {
        throw new AppError(`HTTP method '${requestCtx.method}' is not allowed for this function`, 405);
      }
    }

    const result = await this.limiter.runWithGuard(fn, () => {
      const context = this.bridgeFactory.buildHostServices(fn, requestCtx, undefined, actor);
      return this.runner.execute(fn.code, context, {
        timeoutMs: fn.timeoutMs,
        memoryLimitMb: fn.memoryLimitMb,
      });
    });

    this.logRepo.record({
      functionId: fn.id,
      functionName: fn.name,
      trigger: 'http',
      status: result.status,
      statusCode: result.statusCode,
      durationMs: result.durationMs,
      requestPayload: requestCtx ? JSON.stringify(requestCtx.body ?? null) : undefined,
      responsePayload: JSON.stringify(result.body ?? null),
      logs: result.logs.join('\n'),
      error: result.error,
      actorId: actor?.id || requestCtx?.auth?.id || undefined,
    });

    return result;
  }

  public async executeQueueMessage(
    functionIdOrName: string,
    message: { id: string; queue: string; payload: any; attempts: number; maxAttempts: number; groupKey?: string | null },
    actor?: any
  ): Promise<FunctionExecutionResult> {
    const fn = await this.resolveEnabledFunction(functionIdOrName);
    const requestCtx: FunctionRequestContext = {
      method: 'POST',
      path: `/api/queues/${message.queue}`,
      query: {},
      headers: {
        'content-type': 'application/json',
        'x-queue-name': message.queue,
        'x-message-id': message.id,
        'x-queue-message-id': message.id,
        'x-job-id': message.id,
        'x-queue-job-id': message.id,
        'x-message-attempts': String(message.attempts),
        'x-job-attempts': String(message.attempts),
      },
      body: message.payload,
      params: { queue: message.queue, messageId: message.id, jobId: message.id },
      auth: actor ? { id: actor.id, role: actor.isAdmin ? 'admin' : 'user' } : null,
    };

    const result = await this.limiter.runWithGuard(fn, () => {
      const context = this.bridgeFactory.buildHostServices(fn, requestCtx, undefined, actor);
      return this.runner.execute(fn.code, context, {
        timeoutMs: fn.timeoutMs,
        memoryLimitMb: fn.memoryLimitMb,
      });
    });

    this.logRepo.record({
      functionId: fn.id,
      functionName: fn.name,
      trigger: `queue:${message.queue}`,
      status: result.status,
      statusCode: result.statusCode,
      durationMs: result.durationMs,
      requestPayload: JSON.stringify(message.payload ?? null),
      responsePayload: JSON.stringify(result.body ?? null),
      logs: result.logs.join('\n'),
      error: result.error,
      actorId: actor?.id || `msg:${message.id}`,
    });

    return result;
  }

  public async executeScheduledFunction(
    functionIdOrName: string,
    cronCtx: FunctionCronContext,
    payload?: any
  ): Promise<FunctionExecutionResult> {
    const fn = await this.resolveEnabledFunction(functionIdOrName);
    const cronActor = { id: `cron:${cronCtx.scheduleId}`, isAdmin: true };
    const requestCtx: FunctionRequestContext = {
      method: 'POST',
      path: `/api/cron/${cronCtx.scheduleId}`,
      query: {},
      headers: { 'x-nodestack-trigger': 'cron' },
      body: payload,
      auth: { ...cronActor, role: 'admin' },
    };

    const result = await this.limiter.runWithGuard(fn, () => {
      const context = this.bridgeFactory.buildHostServices(fn, requestCtx, undefined, cronActor, cronCtx);
      return this.runner.execute(fn.code, context, {
        timeoutMs: fn.timeoutMs,
        memoryLimitMb: fn.memoryLimitMb,
      });
    });

    this.logRepo.record({
      functionId: fn.id,
      functionName: fn.name,
      trigger: 'cron',
      status: result.status,
      statusCode: result.statusCode,
      durationMs: result.durationMs,
      requestPayload: payload !== undefined ? JSON.stringify(payload) : undefined,
      responsePayload: JSON.stringify(result.body ?? null),
      logs: result.logs.join('\n'),
      error: result.error,
      actorId: cronActor.id,
    });

    return result;
  }

  public async testFunction(
    id: string,
    mockRequest: Partial<FunctionRequestContext> = {},
    actor?: any
  ): Promise<FunctionExecutionResult> {
    const fn = await this.getFunctionById(id);
    if (!fn) {
      throw new NotFoundError(`Function '${id}' not found`);
    }

    const { hasAuthHeader, resolvedAuth } = await this.resolveAuthFromHeaders(mockRequest.headers || {});
    let effectiveAuth: any;
    let effectiveActor: any;

    if (hasAuthHeader) {
      effectiveAuth = resolvedAuth;
      effectiveActor = resolvedAuth;
    } else if (mockRequest.auth !== undefined) {
      effectiveAuth = mockRequest.auth;
      effectiveActor = mockRequest.auth;
    } else {
      if (actor) {
        const { tokenKey: _tk, ...actorRest } = actor;
        effectiveAuth = {
          ...actorRest,
          id: actor.id,
          email: actor.email,
          role: actor.isAdmin ? 'admin' : actor.isApiKey ? 'apiKey' : actor.role || 'user',
        };
      } else {
        effectiveAuth = null;
      }
      effectiveActor = actor;
    }

    const requestCtx: FunctionRequestContext = {
      method: mockRequest.method || 'POST',
      path: mockRequest.path || `/api/functions/${fn.name}`,
      query: mockRequest.query || {},
      headers: mockRequest.headers || { 'content-type': 'application/json' },
      body: mockRequest.body || {},
      params: mockRequest.params || {},
      auth: effectiveAuth,
    };

    try {
      await this.authorizeInvoke(fn, effectiveActor);
    } catch (err: any) {
      return {
        status: 'error',
        statusCode: err.statusCode || 401,
        error: err.message,
        durationMs: 0,
        logs: [`[AuthError] ${err.message}`],
        memoryUsedMb: 0,
      };
    }

    const result = await this.limiter.runWithGuard(fn, () => {
      const context = this.bridgeFactory.buildHostServices(fn, requestCtx, undefined, effectiveActor);
      return this.runner.execute(fn.code, context, {
        timeoutMs: fn.timeoutMs,
        memoryLimitMb: fn.memoryLimitMb,
      });
    });

    this.logRepo.record({
      functionId: fn.id,
      functionName: fn.name,
      trigger: 'test',
      status: result.status,
      statusCode: result.statusCode,
      durationMs: result.durationMs,
      requestPayload: JSON.stringify(requestCtx.body ?? null),
      responsePayload: JSON.stringify(result.body ?? null),
      logs: result.logs.join('\n'),
      error: result.error,
      actorId: effectiveActor?.id || undefined,
    });

    return result;
  }

  public async handleRecordEvent(
    action: 'create' | 'update' | 'delete',
    eventCtx: { collection: string; record: Record<string, any>; auth?: any; isBefore?: boolean }
  ): Promise<Record<string, any> | void> {
    const hookSuffix = `${eventCtx.isBefore ? 'before' : 'after'}${action.charAt(0).toUpperCase() + action.slice(1)}`;
    const hookTrigger = `${eventCtx.collection}:${hookSuffix}`;
    const wildcardTrigger = `*:${hookSuffix}`;

    const matchingFunctions = await this.repo.getEnabledByTriggers([hookTrigger, wildcardTrigger]);
    if (matchingFunctions.length === 0) return;

    for (const fn of matchingFunctions) {
      const fnEventCtx: FunctionEventContext = {
        collection: eventCtx.collection,
        action,
        record: eventCtx.record,
        isBefore: eventCtx.isBefore,
      };

      const result = await this.limiter.runWithGuard(
        fn,
        () => {
          const context = this.bridgeFactory.buildHostServices(fn, undefined, fnEventCtx, eventCtx.auth);
          return this.runner.execute(fn.code, context, {
            timeoutMs: fn.timeoutMs,
            memoryLimitMb: fn.memoryLimitMb,
          });
        },
        {
          triggerSuffix: hookTrigger,
          onGuardFailure: (statusCode, errorMsg) => {
            this.logRepo.record({
              functionId: fn.id,
              functionName: fn.name,
              trigger: `hook:${hookTrigger}`,
              status: 'error',
              statusCode,
              durationMs: 0,
              requestPayload: JSON.stringify(eventCtx.record),
              responsePayload: undefined,
              logs: `[${statusCode === 508 ? 'RecursionGuard' : 'ConcurrencyGuard'}] ${errorMsg}`,
              error: errorMsg,
              actorId: eventCtx.auth?.id || undefined,
            });
          },
        }
      );

      this.logRepo.record({
        functionId: fn.id,
        functionName: fn.name,
        trigger: `hook:${hookTrigger}`,
        status: result.status,
        statusCode: result.statusCode,
        durationMs: result.durationMs,
        requestPayload: JSON.stringify(eventCtx.record),
        responsePayload: JSON.stringify(result.body ?? null),
        logs: result.logs.join('\n'),
        error: result.error,
        actorId: eventCtx.auth?.id || undefined,
      });

      if (result.status === 'timeout' && eventCtx.isBefore) {
        throw new AppError(result.error || `Before-hook function '${fn.name}' timed out`, 504);
      }
      if (result.status === 'error' && eventCtx.isBefore) {
        const isRecursion = result.error?.includes('recursion');
        throw new AppError(result.error || `Function '${fn.name}' failed`, isRecursion ? 508 : 500);
      }
      if (eventCtx.isBefore && result.status === 'success' && result.body && typeof result.body === 'object') {
        if (result.body.cancel === true) {
          throw new AppError(result.body.reason || `Cancelled by function '${fn.name}'`, 400);
        }
        if (result.body.record && typeof result.body.record === 'object') {
          Object.assign(eventCtx.record, result.body.record);
        }
      }
    }

    return eventCtx.record;
  }

  // ==========================================
  // Logs & Statistics
  // ==========================================

  public async getLogs(
    functionId?: string,
    options: { page?: number; perPage?: number; status?: string } = {}
  ): Promise<{ items: any[]; totalItems: number; totalPages: number; page: number; perPage: number }> {
    return this.logRepo.getLogs(functionId, options);
  }

  public async clearLogs(functionId?: string): Promise<void> {
    return this.logRepo.clearLogs(functionId);
  }

  public async getStats(): Promise<any> {
    return this.logRepo.getStats();
  }

  private async resolveEnabledFunction(functionIdOrName: string): Promise<FunctionConfig> {
    const fn =
      (await this.getFunctionById(functionIdOrName)) || (await this.getFunctionByName(functionIdOrName));
    if (!fn) {
      throw new NotFoundError(`Function '${functionIdOrName}' not found`);
    }
    if (!fn.enabled) {
      throw new AppError(`Function '${fn.name}' is currently disabled`, 403);
    }
    return fn;
  }
}
