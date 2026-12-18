import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseService } from '../database/DatabaseService';
import { SchemaService } from '../schema/SchemaService';
import { RecordService } from '../records/RecordService';
import { RuleEngine } from '../rules/RuleEngine';
import { EventBus } from '../core/events/EventBus';
import { generateId } from '../core/id';
import { formatResourceId, validateResourceKey } from '../core/resourceId';
import { SandboxedRunner } from './runtime/SandboxedRunner';
import { SsrfGuard } from './security/SsrfGuard';
import {
  FunctionConfig,
  CreateFunctionDto,
  UpdateFunctionDto,
  FunctionRequestContext,
  FunctionEventContext,
  FunctionCronContext,
  FunctionHostServices,
  FunctionExecutionResult,
  FunctionLog,
  FunctionRecordQueryOptions,
} from './types';

import { AppError, NotFoundError, ForbiddenError, UnauthorizedError, ValidationError, ConflictError } from '../core/errors/AppError';
import { FlowValidator } from '../flows/FlowValidator';
import { CronParser } from '../cron/CronParser';
import type { IWorkflowLauncher } from '../contracts/workflows';
import type { IQueueClient } from '../contracts/messaging';
import { FunctionConcurrencyLimitError } from '../contracts/compute';
import type { AuthService } from '../auth/AuthService';
import type { AuthClaims } from '../contracts/iam';
import type { ApiKeyService } from '../auth/ApiKeyService';
import type { LogService } from '../logger/LogService';
import type { IPolicyEvaluator } from '../contracts/iam';
import { getLogContext } from '../logger/LogContext';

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
  cronService?: any;
  resolveFlowService?: () => IWorkflowLauncher | undefined;
  resolveQueueService?: () => IQueueClient | undefined;
  resolveCronService?: () => any;
  logService?: LogService;
  isProduction?: () => boolean;
}

export class FunctionService {
  private runner: SandboxedRunner;
  private maxConcurrent: number;
  private maxRecursionDepth: number;
  private activeExecutions = 0;
  private executionStorage = new AsyncLocalStorage<{ depth: number; activeFns: Set<string> }>();
  private _flowService?: IWorkflowLauncher;
  private _queueService?: IQueueClient;
  private flowServiceExplicit = false;
  private queueServiceExplicit = false;
  private authService?: AuthService;
  private apiKeyService?: ApiKeyService;
  private authzService?: IPolicyEvaluator;
  private _cronService?: any;
  private cronServiceExplicit = false;
  private resolveFlowService?: () => IWorkflowLauncher | undefined;
  private resolveQueueService?: () => IQueueClient | undefined;
  private resolveCronService?: () => any;
  private logService?: LogService;
  private isProduction?: () => boolean;

  private get flowService(): IWorkflowLauncher | undefined {
    return this.flowServiceExplicit ? this._flowService : (this._flowService ?? this.resolveFlowService?.());
  }
  private set flowService(value: IWorkflowLauncher | undefined) {
    this.flowServiceExplicit = true;
    this._flowService = value;
  }

  private get queueService(): IQueueClient | undefined {
    return this.queueServiceExplicit ? this._queueService : (this._queueService ?? this.resolveQueueService?.());
  }
  private set queueService(value: IQueueClient | undefined) {
    this.queueServiceExplicit = true;
    this._queueService = value;
  }

  private get cronService(): any {
    return this.cronServiceExplicit ? this._cronService : (this._cronService ?? this.resolveCronService?.());
  }
  private set cronService(value: any) {
    this.cronServiceExplicit = true;
    this._cronService = value;
  }

  constructor(
    private db: DatabaseService,
    private schemaService?: SchemaService,
    private recordService?: RecordService,
    private ruleEngine?: RuleEngine,
    private eventBus?: EventBus,
    private appScope: { id: string; name: string; displayName?: string } = { id: 'default', name: 'default' },
    options: FunctionServiceOptions = {}
  ) {
    this.runner = options.runner || new SandboxedRunner();
    this.maxConcurrent = options.maxConcurrent || 15;
    this.maxRecursionDepth = options.maxRecursionDepth || 5;
    this._flowService = options.flowService;
    this._queueService = options.queueService;
    this.authService = options.authService;
    this.apiKeyService = options.apiKeyService;
    this.authzService = options.authorizationService;
    this._cronService = options.cronService;
    this.resolveFlowService = options.resolveFlowService;
    this.resolveQueueService = options.resolveQueueService;
    this.resolveCronService = options.resolveCronService;
    this.logService = options.logService;
    this.isProduction = options.isProduction;
  }

  public setAuthorizationService(authzService: IPolicyEvaluator): void {
    this.authzService = authzService;
  }

  public setLogService(logService: LogService): void {
    this.logService = logService;
  }

  public setCronService(cronService: any): void {
    this.cronService = cronService;
  }

  public getActiveExecutions(): number {
    return this.activeExecutions;
  }

  public getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  public getAvailableCapacity(): number {
    return Math.max(0, this.maxConcurrent - this.activeExecutions);
  }

  public getMaxRecursionDepth(): number {
    return this.maxRecursionDepth;
  }

  private getRuleEngine(): RuleEngine {
    if (!this.ruleEngine) {
      this.ruleEngine = new RuleEngine();
    }
    return this.ruleEngine;
  }

  public getRunner(): SandboxedRunner {
    return this.runner;
  }

  public async init(): Promise<void> {
    await this.initTables();
  }

  /**
   * Initializes database tables for functions and execution logs if not already created.
   */
  public async initTables(): Promise<void> {
    try {
      const textType = this.db.dialect.textType();
      const ddlFunctions = this.db.dialect.createTableIfNotExists('_functions', `
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(255) UNIQUE NOT NULL,
        description ${textType} DEFAULT '',
        code ${textType} NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        methods VARCHAR(100) NOT NULL DEFAULT 'GET,POST',
        eventTrigger VARCHAR(255),
        timeoutMs INTEGER NOT NULL DEFAULT 1000,
        memoryLimitMb INTEGER NOT NULL DEFAULT 32,
        allowedDomains ${textType} NOT NULL,
        elevated INTEGER NOT NULL DEFAULT 0,
        env ${textType} NOT NULL,
        created VARCHAR(50) NOT NULL,
        updated VARCHAR(50) NOT NULL
      `);
      await this.db.exec(ddlFunctions);

      const cols = [
        `cronSchedule ${this.db.dialect.name === 'sqlite' ? 'TEXT' : 'VARCHAR(255)'}`,
        `cronTimezone ${this.db.dialect.name === 'sqlite' ? 'TEXT' : 'VARCHAR(100)'}`,
        `cronMissedPolicy ${this.db.dialect.name === 'sqlite' ? 'TEXT' : 'VARCHAR(50)'}`,
        `cronPayload ${textType}`,
      ];
      for (const col of cols) {
        const cName = col.split(' ')[0];
        const sql =
          this.db.dialect.name === 'postgres'
            ? `ALTER TABLE "_functions" ADD COLUMN IF NOT EXISTS "${cName}" ${col.substring(cName.length + 1)}`
            : this.db.dialect.addColumnSql('_functions', col);
        try {
          await this.db.exec(sql);
        } catch {
          // column already exists
        }
      }

      const ddlLogs = this.db.dialect.createTableIfNotExists('_function_logs', `
        id VARCHAR(255) PRIMARY KEY,
        functionId VARCHAR(255) NOT NULL,
        functionName VARCHAR(255) NOT NULL,
        trigger VARCHAR(50) NOT NULL,
        status VARCHAR(50) NOT NULL,
        statusCode INTEGER NOT NULL,
        durationMs INTEGER NOT NULL,
        requestPayload ${textType},
        responsePayload ${textType},
        logs ${textType},
        error ${textType},
        actorId VARCHAR(255),
        timestamp VARCHAR(50) NOT NULL
      `);
      await this.db.exec(ddlLogs);
    } catch (err: any) {
      console.warn(`[FunctionService] initTables warning: ${err.message}`);
    }
  }

  // ==========================================
  // Function CRUD
  // ==========================================

  public async getAllFunctions(options?: { search?: string; enabled?: boolean }): Promise<FunctionConfig[]> {
    let sql = 'SELECT * FROM _functions WHERE 1=1';
    const params: any[] = [];

    if (options?.enabled !== undefined) {
      sql += ' AND enabled = ?';
      params.push(options.enabled ? 1 : 0);
    }

    if (options?.search) {
      sql += ' AND (name LIKE ? OR description LIKE ?)';
      const term = `%${options.search}%`;
      params.push(term, term);
    }

    sql += ' ORDER BY name ASC';

    const rows = await this.db.all<any>(sql, ...params);
    return (rows || []).map((row: any) => this.mapRowToConfig(row));
  }

  public async getFunctionById(id: string): Promise<FunctionConfig | null> {
    const row = await this.db.get<any>('SELECT * FROM _functions WHERE id = ?', id);
    return row ? this.mapRowToConfig(row) : null;
  }

  public async getFunctionByName(name: string): Promise<FunctionConfig | null> {
    const row = await this.db.get<any>('SELECT * FROM _functions WHERE name = ?', name);
    return row ? this.mapRowToConfig(row) : null;
  }

  public async createFunction(dto: CreateFunctionDto, actor?: any): Promise<FunctionConfig> {
    if (!dto.name || !dto.name.trim()) {
      throw new ValidationError('Function name cannot be blank');
    }

    if (dto.cronSchedule !== undefined && dto.cronSchedule !== null && String(dto.cronSchedule).trim() !== '') {
      const tz = dto.cronTimezone?.trim() || 'UTC';
      const validation = CronParser.validate(dto.cronSchedule.trim(), tz);
      if (!validation.valid) {
        throw new ValidationError(validation.error || 'Invalid cron expression');
      }
      if (dto.cronMissedPolicy !== undefined && dto.cronMissedPolicy !== null && !['skip', 'catch_up_once', 'catch_up_all'].includes(dto.cronMissedPolicy as any)) {
        throw new ValidationError(`Invalid missedRunPolicy '${dto.cronMissedPolicy}'`);
      }
    }

    const cleanName = validateResourceKey(dto.name, 'Function name');
    const existing = await this.getFunctionByName(cleanName);
    if (existing) {
      throw new ConflictError(`Function with name '${cleanName}' already exists`);
    }
    return await this.finishCreateFunction(cleanName, dto, actor);
  }

  private async finishCreateFunction(cleanName: string, dto: CreateFunctionDto, actor?: any): Promise<FunctionConfig> {
    const id = dto.id || generateId('fnc');
    const now = new Date().toISOString();
    const methods = Array.isArray(dto.methods) && dto.methods.length > 0 ? dto.methods.join(',') : 'GET,POST';
    const allowedDomains = JSON.stringify(dto.allowedDomains || []);
    const env = JSON.stringify(dto.env || {});

    const cronSchedule = dto.cronSchedule || null;
    const cronTimezone = dto.cronTimezone || 'UTC';
    const cronMissedPolicy = dto.cronMissedPolicy || 'skip';
    let cronPayloadStr: string | null = null;
    if (dto.cronPayload !== undefined && dto.cronPayload !== null) {
      cronPayloadStr = typeof dto.cronPayload === 'string' ? dto.cronPayload : JSON.stringify(dto.cronPayload);
    }

    const displayName =
      dto.displayName !== undefined && dto.displayName !== null && String(dto.displayName).trim() !== ''
        ? String(dto.displayName).trim()
        : cleanName;

    await this.db.run(`
      INSERT INTO _functions (
        id, name, displayName, description, code, enabled, methods,
        eventTrigger, cronSchedule, cronTimezone, cronMissedPolicy, cronPayload,
        timeoutMs, memoryLimitMb, allowedDomains,
        elevated, env, created, updated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      id,
      cleanName,
      displayName,
      dto.description || '',
      dto.code || 'export default async function(core, context) {\n  return { status: 200, body: { message: "Hello from " + context.app.name } };\n}',
      dto.enabled === false ? 0 : 1,
      methods,
      dto.eventTrigger || null,
      cronSchedule,
      cronTimezone,
      cronMissedPolicy,
      cronPayloadStr,
      dto.timeoutMs || 1000,
      dto.memoryLimitMb || 32,
      allowedDomains,
      dto.elevated ? 1 : 0,
      env,
      now,
      now
    );

    const created = await this.getFunctionById(id);
    if (this.cronService && created) {
      await this.cronService.syncFunctionSchedule(created);
    }
    return created!;
  }

  public async updateFunction(id: string, dto: UpdateFunctionDto, actor?: any): Promise<FunctionConfig> {
    if (dto.cronSchedule !== undefined && dto.cronSchedule !== null && String(dto.cronSchedule).trim() !== '') {
      const tz = dto.cronTimezone?.trim() || 'UTC';
      const validation = CronParser.validate(dto.cronSchedule.trim(), tz);
      if (!validation.valid) {
        throw new ValidationError(validation.error || 'Invalid cron expression');
      }
      if (dto.cronMissedPolicy !== undefined && dto.cronMissedPolicy !== null && !['skip', 'catch_up_once', 'catch_up_all'].includes(dto.cronMissedPolicy as any)) {
        throw new ValidationError(`Invalid missedRunPolicy '${dto.cronMissedPolicy}'`);
      }
    }

    const current = (await this.getFunctionById(id)) || (await this.getFunctionByName(id));
    if (!current) {
      throw new NotFoundError(`Function '${id}' not found`);
    }
    return await this.finishUpdateFunction(current.id, current, dto, actor);
  }

  private async finishUpdateFunction(id: string, current: FunctionConfig, dto: UpdateFunctionDto, actor?: any): Promise<FunctionConfig> {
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
        if (conflict && conflict.id !== id) {
          throw new ConflictError(`Function with name '${cleanName}' already exists`);
        }
        name = cleanName;
      }
    }
    return await this.applyUpdateFunction(id, current, name, dto, actor);
  }

  private async applyUpdateFunction(id: string, current: FunctionConfig, name: string, dto: UpdateFunctionDto, actor?: any): Promise<FunctionConfig> {
    const displayName =
      dto.displayName !== undefined
        ? (String(dto.displayName || '').trim() || name)
        : (current.displayName === current.name && name !== current.name
            ? name
            : (current.displayName || name));
    const description = dto.description !== undefined ? dto.description : current.description;
    const code = dto.code !== undefined ? dto.code : current.code;
    const enabled = dto.enabled !== undefined ? (dto.enabled ? 1 : 0) : (current.enabled ? 1 : 0);
    const methods = dto.methods ? dto.methods.join(',') : current.methods.join(',');
    const eventTrigger = dto.eventTrigger !== undefined ? dto.eventTrigger : current.eventTrigger;
    const cronSchedule = dto.cronSchedule !== undefined ? dto.cronSchedule : (current.cronSchedule ?? null);
    const cronTimezone = dto.cronTimezone !== undefined ? dto.cronTimezone : (current.cronTimezone ?? 'UTC');
    const cronMissedPolicy = dto.cronMissedPolicy !== undefined ? dto.cronMissedPolicy : (current.cronMissedPolicy ?? 'skip');

    if (cronSchedule && cronSchedule.trim() !== '') {
      const tz = (cronTimezone || 'UTC').trim();
      const validation = CronParser.validate(cronSchedule.trim(), tz);
      if (!validation.valid) {
        throw new ValidationError(validation.error || 'Invalid cron expression');
      }
    }
    if (cronMissedPolicy && !['skip', 'catch_up_once', 'catch_up_all'].includes(cronMissedPolicy as any)) {
      throw new ValidationError(`Invalid missedRunPolicy '${cronMissedPolicy}'`);
    }
    let cronPayloadStr: string | null = null;
    if (dto.cronPayload !== undefined) {
      cronPayloadStr = dto.cronPayload !== null ? (typeof dto.cronPayload === 'string' ? dto.cronPayload : JSON.stringify(dto.cronPayload)) : null;
    } else if (current.cronPayload !== undefined && current.cronPayload !== null) {
      cronPayloadStr = typeof current.cronPayload === 'string' ? current.cronPayload : JSON.stringify(current.cronPayload);
    }
    const timeoutMs = dto.timeoutMs !== undefined ? dto.timeoutMs : current.timeoutMs;
    const memoryLimitMb = dto.memoryLimitMb !== undefined ? dto.memoryLimitMb : current.memoryLimitMb;
    const allowedDomains = dto.allowedDomains ? JSON.stringify(dto.allowedDomains) : JSON.stringify(current.allowedDomains);
    const elevated = dto.elevated !== undefined ? (dto.elevated ? 1 : 0) : (current.elevated ? 1 : 0);
    const env = dto.env ? JSON.stringify(dto.env) : JSON.stringify(current.env);
    const now = new Date().toISOString();

    await this.db.run(`
      UPDATE _functions SET
        name = ?, displayName = ?, description = ?, code = ?, enabled = ?,
        methods = ?, eventTrigger = ?, cronSchedule = ?, cronTimezone = ?, cronMissedPolicy = ?, cronPayload = ?,
        timeoutMs = ?, memoryLimitMb = ?, allowedDomains = ?, elevated = ?, env = ?, updated = ?
      WHERE id = ?
    `,
      name,
      displayName,
      description,
      code,
      enabled,
      methods,
      eventTrigger,
      cronSchedule,
      cronTimezone,
      cronMissedPolicy,
      cronPayloadStr,
      timeoutMs,
      memoryLimitMb,
      allowedDomains,
      elevated,
      env,
      now,
      id
    );

    await this.cascadeRenames(current.name, name, now);
    if (name !== current.name && this.authzService) {
      await this.authzService.renameResourceAccess('function', current.name, name);
    }

    const updated = await this.getFunctionById(id);
    if (this.cronService && updated) {
      await this.cronService.syncFunctionSchedule(updated);
    }
    return updated!;
  }

  private async cascadeRenames(currentName: string, newName: string, now: string): Promise<void> {
    if (newName === currentName) return;

    try {
      await this.db.run('UPDATE _queues SET targetFunction = ? WHERE targetFunction = ?', newName, currentName);
    } catch {}

    try {
      const rows = await this.db.all<any>('SELECT id, definition FROM _flows');
      for (const row of rows || []) {
        try {
          const def = JSON.parse(row.definition);
          const renamed = FlowValidator.renameReferencedFunction(def, currentName, newName);
          if (renamed) {
            await this.db.run(
              'UPDATE _flows SET definition = ?, updated = ? WHERE id = ?',
              JSON.stringify(def),
              now,
              row.id
            );
          }
        } catch {}
      }
    } catch {}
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

  /**
   * Finds all flows that reference a function by name or ID.
   * Uses wired FlowService if available, or falls back to direct query on _flows table.
   */
  public async getDependentFlows(functionName: string, functionId?: string): Promise<Array<{ id: string; name: string }>> {
    if (this.flowService) {
      const flows = await this.flowService.getFlowsReferencingFunction(functionName, functionId);
      return (flows || []).map((f: any) => ({ id: f.id, name: f.name }));
    }

    const rows = await this.db.all<{ id: string; name: string; definition: string }>('SELECT id, name, definition FROM _flows');
    return this.filterDependentFlows(rows, functionName, functionId);
  }

  private filterDependentFlows(rows: any[], functionName: string, functionId?: string): Array<{ id: string; name: string }> {
    const targetName = functionName ? functionName.trim() : '';
    const targetId = functionId ? functionId.trim() : '';
    const dependent: Array<{ id: string; name: string }> = [];

    for (const row of rows || []) {
      let def: any;
      try {
        def = typeof row.definition === 'string' ? JSON.parse(row.definition) : row.definition;
      } catch {
        throw new AppError(
          `Failed to inspect flow dependencies: malformed definition in flow '${row.name || row.id}'`,
          500
        );
      }
      if (!def || typeof def !== 'object' || Array.isArray(def)) {
        throw new AppError(
          `Failed to inspect flow dependencies: malformed definition in flow '${row.name || row.id}'`,
          500
        );
      }
      const referenced = FlowValidator.extractReferencedFunctions(def);
      if ((targetName && referenced.has(targetName)) || (targetId && referenced.has(targetId))) {
        dependent.push({ id: row.id, name: row.name });
      }
    }
    return dependent;
  }

  /**
   * Finds all queues that bind this function as their targetFunction worker.
   */
  public async getDependentQueues(functionName: string, functionId?: string): Promise<Array<{ name: string }>> {
    try {
      const rows = await this.db.all<{ name: string; targetFunction: string }>('SELECT name, targetFunction FROM _queues WHERE targetFunction IS NOT NULL');
      return this.filterDependentQueues(rows, functionName, functionId);
    } catch {
      return [];
    }
  }

  private filterDependentQueues(rows: any[], functionName: string, functionId?: string): Array<{ name: string }> {
    const targetName = functionName ? functionName.trim() : '';
    const targetId = functionId ? functionId.trim() : '';
    return (rows || [])
      .filter((r) => (targetName && r.targetFunction === targetName) || (targetId && r.targetFunction === targetId))
      .map((r) => ({ name: r.name }));
  }

  public async deleteFunction(id: string, actor?: any, options?: { force?: boolean }): Promise<boolean> {
    const current = (await this.getFunctionById(id)) || (await this.getFunctionByName(id));
    if (!current) {
      throw new NotFoundError(`Function '${id}' not found`);
    }
    return await this.finishDeleteFunction(current, actor, options);
  }

  private async finishDeleteFunction(current: FunctionConfig, actor?: any, options?: { force?: boolean }): Promise<boolean> {
    if (!options?.force) {
      const [dependent, dependentQueues] = await Promise.all([
        this.getDependentFlows(current.name, current.id),
        this.getDependentQueues(current.name, current.id),
      ]);

      if (dependent.length > 0) {
        const flowList = dependent.map((f: any) => `'${f.name}'`).join(', ');
        throw new ConflictError(
          `Cannot delete function '${current.name}': referenced by ${dependent.length} flow(s) (${flowList})`
        );
      }
      if (dependentQueues.length > 0) {
        const queueList = dependentQueues.map((q: any) => `'${q.name}'`).join(', ');
        throw new ConflictError(
          `Cannot delete function '${current.name}': bound as targetFunction by ${dependentQueues.length} queue(s) (${queueList})`
        );
      }
    }

    if (this.cronService) {
      try {
        await this.cronService.removeTargetSchedules('function', current.id);
      } catch {}
    }
    await this.db.run('DELETE FROM _function_logs WHERE functionId = ?', current.id);
    await this.db.run('DELETE FROM _functions WHERE id = ?', current.id);
    if (this.authzService) {
      await this.authzService.deleteResourceAccess('function', current.name);
    }
    return true;
  }

  // ==========================================
  // Execution & Testing
  // ==========================================

  public async authorizeInvoke(fn: FunctionConfig, auth?: any): Promise<void> {
    if (auth?.isAdmin) {
      return;
    }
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

  public async executeFunction(
    functionIdOrName: string,
    requestCtx?: FunctionRequestContext,
    actor?: any
  ): Promise<FunctionExecutionResult> {
    const fn = (await this.getFunctionById(functionIdOrName)) || (await this.getFunctionByName(functionIdOrName));
    if (!fn) {
      throw new NotFoundError(`Function '${functionIdOrName}' not found`);
    }

    if (!fn.enabled) {
      throw new AppError(`Function '${fn.name}' is currently disabled`, 403);
    }

    // Verify HTTP method permission
    if (requestCtx?.method && fn.methods.length > 0 && !fn.methods.includes('*')) {
      const allowedMethods = fn.methods.map((m: any) => m.toUpperCase());
      if (!allowedMethods.includes(requestCtx.method.toUpperCase())) {
        throw new AppError(`HTTP method '${requestCtx.method}' is not allowed for this function`, 405);
      }
    }

    // Concurrency throttle check
    if (this.activeExecutions >= this.maxConcurrent) {
      throw new FunctionConcurrencyLimitError();
    }

    const parentStore = this.executionStorage.getStore();
    const currentDepth = (parentStore?.depth || 0) + 1;
    const activeFns = parentStore?.activeFns ? new Set(parentStore.activeFns) : new Set<string>();

    if (currentDepth > this.maxRecursionDepth || activeFns.has(fn.id)) {
      const errorMsg = activeFns.has(fn.id)
        ? `Circular recursion detected: function '${fn.name}' already active in call stack`
        : `Maximum function recursion depth of ${this.maxRecursionDepth} exceeded`;
      throw new AppError(errorMsg, 508);
    }

    this.activeExecutions++;
    const nextActiveFns = new Set(activeFns);
    nextActiveFns.add(fn.id);

    try {
      const context = this.buildFunctionContext(fn, requestCtx, undefined, actor);
      const result = await this.executionStorage.run(
        { depth: currentDepth, activeFns: nextActiveFns },
        () =>
          this.runner.execute(fn.code, context, {
            timeoutMs: fn.timeoutMs,
            memoryLimitMb: fn.memoryLimitMb,
          })
      );

      // Record log entry asynchronously
      this.recordLog({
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
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      this.queueService?.wakeAllWorkers();
    }
  }

  /**
   * Executes a serverless function bound as a Queue worker (targetFunction).
   */
  public async executeQueueMessage(
    functionIdOrName: string,
    message: { id: string; queue: string; payload: any; attempts: number; maxAttempts: number; groupKey?: string | null },
    actor?: any
  ): Promise<FunctionExecutionResult> {
    const fn = (await this.getFunctionById(functionIdOrName)) || (await this.getFunctionByName(functionIdOrName));
    if (!fn) {
      throw new NotFoundError(`Function '${functionIdOrName}' not found`);
    }

    if (!fn.enabled) {
      throw new AppError(`Function '${fn.name}' is currently disabled`, 403);
    }

    if (this.activeExecutions >= this.maxConcurrent) {
      throw new FunctionConcurrencyLimitError();
    }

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

    const parentStore = this.executionStorage.getStore();
    const currentDepth = (parentStore?.depth || 0) + 1;
    const activeFns = parentStore?.activeFns ? new Set(parentStore.activeFns) : new Set<string>();

    if (currentDepth > this.maxRecursionDepth || activeFns.has(fn.id)) {
      const errorMsg = activeFns.has(fn.id)
        ? `Circular recursion detected: function '${fn.name}' already active in call stack`
        : `Maximum function recursion depth of ${this.maxRecursionDepth} exceeded`;
      throw new AppError(errorMsg, 508);
    }

    this.activeExecutions++;
    const nextActiveFns = new Set(activeFns);
    nextActiveFns.add(fn.id);

    try {
      const context = this.buildFunctionContext(fn, requestCtx, undefined, actor);
      const result = await this.executionStorage.run(
        { depth: currentDepth, activeFns: nextActiveFns },
        () =>
          this.runner.execute(fn.code, context, {
            timeoutMs: fn.timeoutMs,
            memoryLimitMb: fn.memoryLimitMb,
          })
      );

      this.recordLog({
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
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      this.queueService?.wakeAllWorkers();
    }
  }

  public async executeScheduledFunction(
    functionIdOrName: string,
    cronCtx: FunctionCronContext,
    payload?: any
  ): Promise<FunctionExecutionResult> {
    const fn = (await this.getFunctionById(functionIdOrName)) || (await this.getFunctionByName(functionIdOrName));
    if (!fn) {
      throw new NotFoundError(`Function '${functionIdOrName}' not found`);
    }

    if (!fn.enabled) {
      throw new AppError(`Function '${fn.name}' is currently disabled`, 403);
    }

    if (this.activeExecutions >= this.maxConcurrent) {
      throw new FunctionConcurrencyLimitError();
    }

    const parentStore = this.executionStorage.getStore();
    const currentDepth = (parentStore?.depth || 0) + 1;
    const activeFns = parentStore?.activeFns ? new Set(parentStore.activeFns) : new Set<string>();

    if (currentDepth > this.maxRecursionDepth || activeFns.has(fn.id)) {
      const errorMsg = activeFns.has(fn.id)
        ? `Circular recursion detected: function '${fn.name}' already active in call stack`
        : `Maximum function recursion depth of ${this.maxRecursionDepth} exceeded`;
      throw new AppError(errorMsg, 508);
    }

    this.activeExecutions++;
    const nextActiveFns = new Set(activeFns);
    nextActiveFns.add(fn.id);

    const requestCtx: FunctionRequestContext = {
      method: 'POST',
      path: `/api/cron/${cronCtx.scheduleId}`,
      query: {},
      headers: { 'x-nodestack-trigger': 'cron' },
      body: payload,
      auth: { id: `cron:${cronCtx.scheduleId}`, role: 'admin', isAdmin: true },
    };

    try {
      const context = this.buildFunctionContext(
        fn,
        requestCtx,
        undefined,
        { id: `cron:${cronCtx.scheduleId}`, isAdmin: true },
        cronCtx
      );
      const result = await this.executionStorage.run(
        { depth: currentDepth, activeFns: nextActiveFns },
        () =>
          this.runner.execute(fn.code, context, {
            timeoutMs: fn.timeoutMs,
            memoryLimitMb: fn.memoryLimitMb,
          })
      );

      this.recordLog({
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
        actorId: `cron:${cronCtx.scheduleId}`,
      });

      return result;
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      this.queueService?.wakeAllWorkers();
    }
  }

  public setAuthServices(authService?: AuthService, apiKeyService?: ApiKeyService): void {
    if (authService) this.authService = authService;
    if (apiKeyService) this.apiKeyService = apiKeyService;
  }

  public hasAuthServices(): boolean {
    return Boolean(this.authService || this.apiKeyService);
  }

  public async resolveAuthFromHeaders(headers: Record<string, any> = {}): Promise<{ hasAuthHeader: boolean; resolvedAuth: any }> {
    let authHeader: string | undefined;
    let xApiKey: string | undefined;

    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === 'authorization' && typeof v === 'string') {
        authHeader = v;
      } else if ((lower === 'x-api-key' || lower === 'x-apikey') && typeof v === 'string') {
        xApiKey = v;
      }
    }

    if (xApiKey && xApiKey.trim()) {
      const key = xApiKey.trim();
      if (this.apiKeyService) {
        const result = await this.apiKeyService.verifyKey(key);
        if (result.valid && result.apiKey) {
          const isNativeAdmin = result.apiKey.role === 'admin';
          const resolvedAuth: any = {
            id: result.apiKey.id,
            email: `${result.apiKey.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}@service.nodestack.local`,
            collection: '_api_keys',
            tokenKey: result.apiKey.id,
            authProvider: 'api_key',
            isAdmin: isNativeAdmin,
            isApiKey: true,
            apiKeyId: result.apiKey.id,
            apiKeyName: result.apiKey.name,
            scopes: result.apiKey.scopes,
            allowedIps: result.apiKey.allowedIps,
          };
          if (!resolvedAuth.isAdmin && this.authzService && (await this.authzService.isAppAdmin(resolvedAuth))) {
            resolvedAuth.isAdmin = true;
            resolvedAuth.elevatedByPolicy = true;
          }
          return {
            hasAuthHeader: true,
            resolvedAuth,
          };
        }
      }
      return { hasAuthHeader: true, resolvedAuth: null };
    }

    if (authHeader && authHeader.trim()) {
      const headerVal = authHeader.trim();
      let token: string | undefined;
      let isApiKeyHeader = false;

      if (headerVal.startsWith('Bearer nsk_') || headerVal.startsWith('bearer nsk_') || headerVal.startsWith('ApiKey ') || headerVal.startsWith('apikey ')) {
        token = headerVal.substring(7).trim();
        isApiKeyHeader = true;
      } else if (headerVal.toLowerCase().startsWith('bearer ')) {
        token = headerVal.substring(7).trim();
      } else {
        token = headerVal;
      }

      if (token) {
        if (isApiKeyHeader || token.startsWith('nsk_')) {
          if (this.apiKeyService) {
            const result = await this.apiKeyService.verifyKey(token);
            if (result.valid && result.apiKey) {
              const isNativeAdmin = result.apiKey.role === 'admin';
              const resolvedAuth: any = {
                id: result.apiKey.id,
                email: `${result.apiKey.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}@service.nodestack.local`,
                collection: '_api_keys',
                tokenKey: result.apiKey.id,
                authProvider: 'api_key',
                isAdmin: isNativeAdmin,
                isApiKey: true,
                apiKeyId: result.apiKey.id,
                apiKeyName: result.apiKey.name,
                scopes: result.apiKey.scopes,
                allowedIps: result.apiKey.allowedIps,
              };
              if (!resolvedAuth.isAdmin && this.authzService && (await this.authzService.isAppAdmin(resolvedAuth))) {
                resolvedAuth.isAdmin = true;
                resolvedAuth.elevatedByPolicy = true;
              }
              return {
                hasAuthHeader: true,
                resolvedAuth,
              };
            }
          }
          return { hasAuthHeader: true, resolvedAuth: null };
        }

        if (this.authService) {
          try {
            const claims = await this.authService.verifyToken(token);
            if (!claims.isAdmin && this.authzService && (await this.authzService.isAppAdmin(claims))) {
              claims.isAdmin = true;
              claims.elevatedByPolicy = true;
            }
            return { hasAuthHeader: true, resolvedAuth: claims };
          } catch {
            return { hasAuthHeader: true, resolvedAuth: null };
          }
        }
      }
      return { hasAuthHeader: true, resolvedAuth: null };
    }

    return { hasAuthHeader: false, resolvedAuth: undefined };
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

    const rawHeaders = mockRequest.headers || {};
    const { hasAuthHeader, resolvedAuth } = await this.resolveAuthFromHeaders(rawHeaders);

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
          role: actor.isAdmin ? 'admin' : (actor.isApiKey ? 'apiKey' : (actor.role || 'user')),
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

    if (this.activeExecutions >= this.maxConcurrent) {
      throw new AppError('Serverless function concurrency limit reached. Please retry shortly.', 429);
    }

    const parentStore = this.executionStorage.getStore();
    const currentDepth = (parentStore?.depth || 0) + 1;
    const activeFns = parentStore?.activeFns ? new Set(parentStore.activeFns) : new Set<string>();

    if (currentDepth > this.maxRecursionDepth || activeFns.has(fn.id)) {
      const errorMsg = activeFns.has(fn.id)
        ? `Circular recursion detected: function '${fn.name}' already active in call stack`
        : `Maximum function recursion depth of ${this.maxRecursionDepth} exceeded`;
      throw new AppError(errorMsg, 508);
    }

    this.activeExecutions++;
    const nextActiveFns = new Set(activeFns);
    nextActiveFns.add(fn.id);

    let result: FunctionExecutionResult;
    try {
      const context = this.buildFunctionContext(fn, requestCtx, undefined, effectiveActor);
      result = await this.executionStorage.run(
        { depth: currentDepth, activeFns: nextActiveFns },
        async () => {
          return await this.runner.execute(fn.code, context, {
            timeoutMs: fn.timeoutMs,
            memoryLimitMb: fn.memoryLimitMb,
          });
        }
      );
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      this.queueService?.wakeAllWorkers();
    }

    this.recordLog({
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

  // ==========================================
  // Lifecycle Hook Dispatcher
  // ==========================================

  public async handleRecordEvent(
    action: 'create' | 'update' | 'delete',
    eventCtx: { collection: string; record: Record<string, any>; auth?: any; isBefore?: boolean }
  ): Promise<Record<string, any> | void> {
    const hookTrigger = `${eventCtx.collection}:${eventCtx.isBefore ? 'before' : 'after'}${action.charAt(0).toUpperCase() + action.slice(1)}`;
    const wildcardTrigger = `*:${eventCtx.isBefore ? 'before' : 'after'}${action.charAt(0).toUpperCase() + action.slice(1)}`;

    const matchingFunctions = await this.db.all<any>(`
      SELECT * FROM _functions
      WHERE enabled = 1
        AND (eventTrigger = ? OR eventTrigger = ? OR eventTrigger = '*:*' OR eventTrigger = '*')
    `, hookTrigger, wildcardTrigger);

    if (matchingFunctions.length === 0) return;

    const parentStore = this.executionStorage.getStore();
    const currentDepth = (parentStore?.depth || 0) + 1;
    const activeFns = parentStore?.activeFns ? new Set(parentStore.activeFns) : new Set<string>();

    for (const row of matchingFunctions) {
      const fn = this.mapRowToConfig(row);

      // Recursion protection: check depth and circular invocation of the same function
      if (currentDepth > this.maxRecursionDepth || activeFns.has(fn.id)) {
        const errorMsg = activeFns.has(fn.id)
          ? `Circular recursion detected: function '${fn.name}' already active in call stack for trigger '${hookTrigger}'`
          : `Maximum function recursion depth of ${this.maxRecursionDepth} exceeded for trigger '${hookTrigger}'`;

        this.recordLog({
          functionId: fn.id,
          functionName: fn.name,
          trigger: `hook:${hookTrigger}`,
          status: 'error',
          statusCode: 508,
          durationMs: 0,
          requestPayload: JSON.stringify(eventCtx.record),
          responsePayload: undefined,
          logs: `[RecursionGuard] ${errorMsg}`,
          error: errorMsg,
          actorId: eventCtx.auth?.id || undefined,
        });

        throw new AppError(errorMsg, 508);
      }

      // Concurrency admission control: enforce maxConcurrent limit
      if (this.activeExecutions >= this.maxConcurrent) {
        const errorMsg = 'Serverless function concurrency limit reached. Please retry shortly.';
        this.recordLog({
          functionId: fn.id,
          functionName: fn.name,
          trigger: `hook:${hookTrigger}`,
          status: 'error',
          statusCode: 429,
          durationMs: 0,
          requestPayload: JSON.stringify(eventCtx.record),
          responsePayload: undefined,
          logs: `[ConcurrencyGuard] ${errorMsg}`,
          error: errorMsg,
          actorId: eventCtx.auth?.id || undefined,
        });

        throw new AppError(errorMsg, 429);
      }

      const fnEventCtx: FunctionEventContext = {
        collection: eventCtx.collection,
        action,
        record: eventCtx.record,
        isBefore: eventCtx.isBefore,
      };

      const context = this.buildFunctionContext(fn, undefined, fnEventCtx, eventCtx.auth);

      this.activeExecutions++;
      const nextActiveFns = new Set(activeFns);
      nextActiveFns.add(fn.id);

      let result: FunctionExecutionResult;
      try {
        result = await this.executionStorage.run(
          { depth: currentDepth, activeFns: nextActiveFns },
          () =>
            this.runner.execute(fn.code, context, {
              timeoutMs: fn.timeoutMs,
              memoryLimitMb: fn.memoryLimitMb,
            })
        );
      } finally {
        this.activeExecutions = Math.max(0, this.activeExecutions - 1);
        this.queueService?.wakeAllWorkers();
      }

      this.recordLog({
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

      // If before hook returns an object or mutations, apply them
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
    const page = Math.max(1, options.page || 1);
    const perPage = Math.max(1, Math.min(options.perPage || 25, 100));
    const offset = (page - 1) * perPage;

    let whereClause = 'WHERE 1=1';
    const params: any[] = [];

    if (functionId) {
      whereClause += ' AND functionId = ?';
      params.push(functionId);
    }

    if (options.status && options.status !== 'all') {
      whereClause += ' AND status = ?';
      params.push(options.status);
    }

    const countRow = await this.db.get<any>(`SELECT COUNT(*) as count FROM _function_logs ${whereClause}`, ...params);
    const baseSql = `SELECT * FROM _function_logs ${whereClause} ORDER BY timestamp DESC`;
    const paginatedSql = this.db.dialect.paginate(baseSql, perPage, offset);
    const rows = await this.db.all<any>(paginatedSql, ...params);

    const totalItems = countRow?.count || 0;
    const totalPages = Math.ceil(totalItems / perPage) || 1;
    return { items: rows || [], totalItems, totalPages, page, perPage };
  }

  public async clearLogs(functionId?: string): Promise<void> {
    if (functionId) {
      await this.db.run('DELETE FROM _function_logs WHERE functionId = ?', functionId);
      return;
    }
    await this.db.run('DELETE FROM _function_logs');
  }

  public async getStats(): Promise<any> {
    const [fns, logs] = await Promise.all([
      this.db.get<any>('SELECT COUNT(*) as total, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) as active FROM _functions'),
      this.db.get<any>(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as success,
          SUM(CASE WHEN status != 'success' THEN 1 ELSE 0 END) as failed
        FROM _function_logs
      `)
    ]);
    return this.calculateStatsFromRows(fns, logs);
  }

  private calculateStatsFromRows(fns: any, logs: any) {
    const totalExecutions = logs?.total || 0;
    const successExecutions = logs?.success || 0;
    const failedExecutions = logs?.failed || 0;
    const rate = totalExecutions > 0 ? `${((successExecutions / totalExecutions) * 100).toFixed(1)}%` : '100%';

    return {
      totalFunctions: fns?.total || 0,
      activeFunctions: fns?.active || 0,
      totalExecutions,
      successExecutions,
      failedExecutions,
      successRate: rate,
    };
  }

  // ==========================================
  // Context Builder & Helpers
  // ==========================================

  private buildFunctionContext(
    fn: FunctionConfig,
    requestCtx?: FunctionRequestContext,
    eventCtx?: FunctionEventContext,
    actor?: any,
    cronCtx?: FunctionCronContext
  ): FunctionHostServices {
    // If elevated is true, run as service-role (bypassing user rules)
    const effectiveAuth = fn.elevated
      ? { isAdmin: true, id: 'service-role' }
      : (actor || null);

    const safeFetch = SsrfGuard.createGuardedFetch(fn.allowedDomains, fn.timeoutMs);

    const recordsBridge = {
      get: async (collection: string, id: string) => {
        if (this.recordService) {
          try {
            return await this.recordService.getOne(collection, id, {}, effectiveAuth);
          } catch (err: any) {
            if (err?.name === 'NotFoundError' || err?.statusCode === 404 || (err?.message && err.message.includes('not found'))) {
              return null;
            }
            throw err;
          }
        }
        const quotedCol = this.db.dialect.quoteIdentifier(collection);
        return await this.db.get<any>(`SELECT * FROM ${quotedCol} WHERE id = ?`, id);
      },
      list: async (collection: string, options?: FunctionRecordQueryOptions) => {
        if (this.recordService) {
          try {
            return await this.recordService.getList(
              collection,
              {
                filter: options?.filter,
                sort: options?.sort,
                page: options?.page || 1,
                perPage: options?.perPage || 30,
                search: options?.search,
              },
              effectiveAuth
            );
          } catch (err: any) {
            if (
              (err?.name === 'ForbiddenError' || err?.statusCode === 403) &&
              !effectiveAuth?.isApiKey &&
              err?.message?.includes('not allowed to list records')
            ) {
              const col = await this.schemaService?.getCollection(collection);
              if (col && col.rlsEnabled) {
                const limit = options?.perPage || 30;
                const page = options?.page || 1;
                return { items: [], totalItems: 0, totalPages: 0, page, perPage: limit };
              }
            }
            throw err;
          }
        }
        const quotedCol = this.db.dialect.quoteIdentifier(collection);
        const limit = options?.perPage || 30;
        const page = options?.page || 1;
        const offset = (page - 1) * limit;
        const sql = this.db.dialect.paginate(`SELECT * FROM ${quotedCol}`, limit, offset);
        const rows = await this.db.all<any>(sql);
        return { items: rows, totalItems: rows.length, totalPages: 1, page, perPage: limit };
      },
      create: async (collection: string, data: Record<string, any>) => {
        if (this.recordService) {
          return await this.recordService.create(collection, data, effectiveAuth);
        }
        throw new Error('RecordService not available in function context');
      },
      update: async (collection: string, id: string, data: Record<string, any>) => {
        if (this.recordService) {
          return await this.recordService.update(collection, id, data, effectiveAuth);
        }
        throw new Error('RecordService not available in function context');
      },
      delete: async (collection: string, id: string): Promise<boolean> => {
        if (this.recordService) {
          await this.recordService.delete(collection, id, effectiveAuth);
          return true;
        }
        throw new Error('RecordService not available in function context');
      },
    };

    const queueBridge = {
      send: async (queueName: string, payload: any, options?: any) => {
        if (!this.queueService) {
          throw new Error('QueueService not available in function context');
        }
        if (!queueName || typeof queueName !== 'string' || !queueName.trim()) {
          throw new Error('Queue name is required');
        }
        if (queueName.trim().startsWith('_system:')) {
          throw new Error('Cannot enqueue messages into reserved _system:* queues from user functions');
        }
        if (options && typeof options === 'object' && typeof options.queue === 'string' && options.queue.trim().startsWith('_system:')) {
          throw new Error('Cannot enqueue messages into reserved _system:* queues from user functions');
        }
        if (!effectiveAuth?.isAdmin && this.authzService) {
          const decision = await this.authzService.authorizeEntity(effectiveAuth, 'queue', queueName.trim(), 'send');
          if (!decision.allowed) {
            throw new ForbiddenError(decision.reason || `Access denied to enqueue messages to '${queueName}'`);
          }
        }
        return await this.queueService.send(queueName.trim(), payload, options);
      },
      claim: async (queueName: string, options?: { visibilityTimeoutSeconds?: number; limit?: number }) => {
        if (!this.queueService) {
          throw new Error('QueueService not available in function context');
        }
        if (!queueName || typeof queueName !== 'string' || !queueName.trim()) {
          throw new Error('Queue name is required');
        }
        if (queueName.trim().startsWith('_system:')) {
          throw new Error('Cannot claim messages from reserved _system:* queues from user functions');
        }
        if (!effectiveAuth?.isAdmin && this.authzService) {
          const decision = await this.authzService.authorizeEntity(effectiveAuth, 'queue', queueName.trim(), 'read');
          if (!decision.allowed) {
            throw new ForbiddenError(decision.reason || `Access denied to claim messages from '${queueName}'`);
          }
        }
        const visibility = options?.visibilityTimeoutSeconds ?? 30;
        const limit = Math.max(1, Math.min(options?.limit ?? 1, 50));
        return await this.queueService.claim(queueName.trim(), visibility, limit, `fn_worker_${fn.id}`);
      },
      complete: async (messageId: string, result?: any, claimToken?: string) => {
        if (!this.queueService) {
          throw new Error('QueueService not available in function context');
        }
        if (!messageId || typeof messageId !== 'string') {
          throw new Error('Message ID is required to complete a queue message');
        }
        const msg = await this.queueService.getMessage(messageId);
        if (!msg) {
          return false;
        }
        if (msg.queue.startsWith('_system:')) {
          throw new Error('Cannot complete messages belonging to reserved _system:* queues from user functions');
        }
        return await this.queueService.complete(messageId, result, claimToken);
      },
      fail: async (messageId: string, error?: string, options?: { backoffDelayMs?: number; claimToken?: string }) => {
        if (!this.queueService) {
          throw new Error('QueueService not available in function context');
        }
        if (!messageId || typeof messageId !== 'string') {
          throw new Error('Message ID is required to fail a queue message');
        }
        const msg = await this.queueService.getMessage(messageId);
        if (!msg) {
          return { retried: false, deadLettered: false, attempts: 0 };
        }
        if (msg.queue.startsWith('_system:')) {
          throw new Error('Cannot fail messages belonging to reserved _system:* queues from user functions');
        }
        const errMsg = error || 'Failed by function worker';
        return await this.queueService.fail(messageId, errMsg, options?.backoffDelayMs, options?.claimToken);
      },
      touch: async (messageId: string, extensionSeconds?: number, claimToken?: string) => {
        if (!this.queueService) {
          throw new Error('QueueService not available in function context');
        }
        if (!messageId || typeof messageId !== 'string') {
          throw new Error('Message ID is required to touch a queue message');
        }
        const msg = await this.queueService.getMessage(messageId);
        if (!msg) {
          return false;
        }
        if (msg.queue.startsWith('_system:')) {
          throw new Error('Cannot touch messages belonging to reserved _system:* queues from user functions');
        }
        return await this.queueService.touch(messageId, extensionSeconds ?? 30, claimToken);
      },
      getMessage: async (messageId: string) => {
        if (!this.queueService) {
          throw new Error('QueueService not available in function context');
        }
        if (!messageId || typeof messageId !== 'string') {
          return null;
        }
        const msg = await this.queueService.getMessage(messageId);
        if (msg && msg.queue.startsWith('_system:')) {
          return null;
        }
        return msg;
      },
    };

    const activeCtx = getLogContext();
    const fnLogger = this.logService
      ? this.logService.child('functions', `fn:${fn.name}`, activeCtx?.traceId)
      : undefined;

    return {
      sdk: {
        records: recordsBridge,
        queue: queueBridge,
      },
      network: {
        fetch: safeFetch as any,
      },
      observability: {
        logger: fnLogger
          ? {
              debug: (...args: any[]) => fnLogger.debug(args.map(String).join(' ')),
              log: (...args: any[]) => fnLogger.info(args.map(String).join(' ')),
              info: (...args: any[]) => fnLogger.info(args.map(String).join(' ')),
              warn: (...args: any[]) => fnLogger.warn(args.map(String).join(' ')),
              error: (...args: any[]) => fnLogger.error(args.map(String).join(' ')),
            }
          : undefined,
        log: () => {},
      },
      context: {
        app: this.appScope,
        request: requestCtx,
        event: eventCtx,
        cron: cronCtx,
        env: fn.env || {},
        auth: (requestCtx && requestCtx.auth !== undefined) ? requestCtx.auth : (effectiveAuth || null),
      },
    };
  }

  private recordLog(log: Omit<FunctionLog, 'id' | 'timestamp'>): void {
    try {
      const id = generateId('fnl');
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO _function_logs (
          id, functionId, functionName, trigger, status, statusCode,
          durationMs, requestPayload, responsePayload, logs, error, actorId, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        log.functionId,
        log.functionName,
        log.trigger,
        log.status,
        log.statusCode,
        log.durationMs,
        log.requestPayload || null,
        log.responsePayload || null,
        log.logs || '',
        log.error || null,
        log.actorId || null,
        now
      );

      if (this.logService) {
        const level = log.status === 'success' ? 'info' : 'error';
        const msg = log.status === 'success'
          ? `Function '${log.functionName}' (${log.trigger}) completed in ${log.durationMs}ms`
          : `Function '${log.functionName}' (${log.trigger}) ${log.status}: ${log.error || 'Unknown error'}`;
        this.logService.emit({
          category: 'functions',
          stream: `fn:${log.functionName}`,
          level,
          message: msg,
          duration: log.durationMs,
          status: log.statusCode,
          authId: log.actorId,
          data: {
            functionId: log.functionId,
            functionName: log.functionName,
            trigger: log.trigger,
            status: log.status,
            error: log.error,
          },
        }, { skipConsole: true });
      }
    } catch (err: any) {
      console.warn(`[FunctionService] Failed to record log: ${err.message}`);
    }
  }

  private mapRowToConfig(row: any): FunctionConfig {
    let allowedDomains: string[] = [];
    try {
      allowedDomains = row.allowedDomains ? JSON.parse(row.allowedDomains) : [];
    } catch {}

    let env: Record<string, string> = {};
    try {
      env = row.env ? JSON.parse(row.env) : {};
    } catch {}

    let cronPayload: any = undefined;
    if (row.cronPayload !== null && row.cronPayload !== undefined) {
      try {
        cronPayload = typeof row.cronPayload === 'string' ? JSON.parse(row.cronPayload) : row.cronPayload;
      } catch {
        cronPayload = row.cronPayload;
      }
    }

    const displayName = String(row.displayName || '').trim() || row.name;
    return {
      id: row.id,
      name: row.name,
      displayName,
      resourceId: formatResourceId(this.appScope?.name || 'default', 'function', row.name),
      description: row.description || '',
      code: row.code,
      enabled: Boolean(row.enabled),
      methods: row.methods ? row.methods.split(',').map((m: string) => m.trim()) : ['GET', 'POST'],
      eventTrigger: row.eventTrigger || null,
      cronSchedule: row.cronSchedule ?? null,
      cronTimezone: row.cronTimezone ?? null,
      cronMissedPolicy: row.cronMissedPolicy ?? null,
      cronPayload,
      timeoutMs: row.timeoutMs || 1000,
      memoryLimitMb: row.memoryLimitMb || 32,
      allowedDomains,
      elevated: Boolean(row.elevated),
      env,
      created: row.created,
      updated: row.updated,
    };
  }
}
