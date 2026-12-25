import type { DatabaseService } from '../../datastore/database/DatabaseService';
import type { ILeaseManager } from '../../../contracts/distributed';
import type { ICronTargetExecutor } from '../../../contracts/scheduler';
import type { AuthorizationService } from '../../iam/authz/AuthorizationService';
import type { FunctionConfig } from '../../compute/functions/types';
import type { FlowConfig } from '../../workflows/flows/types';
import { CronParser } from '../../../kernel/time/CronParser';
import {
  CronSchedule,
  CreateCronScheduleDto,
  UpdateCronScheduleDto,
  CronRunLog,
  CronStats,
  CronTargetType,
  CronListRunsOptions,
  CronPreviewResult,
  MissedRunPolicy,
} from './types';
import { NotFoundError } from '../../../kernel/errors/AppError';
import { generateId } from '../../../kernel/id';
import { SchedulerMigrationContributor } from '../../datastore/database/migrations/contributors/SchedulerMigrationContributor';
import { ScheduleRepository } from '../ScheduleRepository';
import { CronSchedulerLoop } from '../CronSchedulerLoop';
import {
  BackupCronTargetExecutor,
  CronTargetExecutorRegistry,
  FlowCronTargetExecutor,
  FunctionCronTargetExecutor,
  HttpCronTargetExecutor,
} from '../executors/CronTargetExecutors';

export interface CronServiceOptions {
  config?: any;
  eventBus?: any;
  functionService?: any;
  flowService?: any;
  backupService?: any;
  backupQueueWorker?: any;
  queueService?: any;
  authorizationService?: AuthorizationService;
  logService?: any;
  leaseManager?: ILeaseManager;
  customExecutors?: readonly ICronTargetExecutor[] | (() => readonly ICronTargetExecutor[]);
  appName?: string;
  isProduction?: () => boolean;
}

/**
 * Scheduler facade composing `ScheduleRepository`, `CronTargetExecutorRegistry`,
 * and `CronSchedulerLoop` (with optional `ILeaseManager` leader election).
 */
export class CronService {
  private db: DatabaseService;
  private functionService?: any;
  private flowService?: any;
  private backupService?: any;
  private backupQueueWorker?: any;
  private queueService?: any;
  private logService?: any;
  private authzService?: AuthorizationService;
  private readonly appName: string;

  private readonly repo: ScheduleRepository;
  private readonly executors: CronTargetExecutorRegistry;
  private readonly loop: CronSchedulerLoop;

  private isDisposed = false;
  private isStarted = false;
  private tablesEnsured = false;
  private startPromise: Promise<void> | null = null;
  private ensureTablesPromise: Promise<void> | null = null;

  constructor(db: DatabaseService, options: CronServiceOptions = {}) {
    this.db = db;
    this.functionService = options.functionService;
    this.flowService = options.flowService;
    this.backupService = options.backupService;
    this.backupQueueWorker = options.backupQueueWorker;
    this.queueService = options.queueService;
    this.authzService = options.authorizationService;
    this.logService = options.logService;

    const appName = options.appName || 'default';
    this.appName = appName;
    this.repo = new ScheduleRepository(db, appName, options.isProduction);

    const executorDeps = {
      getDb: () => this.db,
      getFunctionService: () => this.functionService,
      getFlowService: () => this.flowService,
      getBackupService: () => this.backupService,
      getBackupQueueWorker: () => this.backupQueueWorker,
      getQueueService: () => this.queueService,
      getAppName: () => this.appName,
    };
    const staticCustom = Array.isArray(options.customExecutors) ? options.customExecutors : [];
    const dynamicCustom =
      typeof options.customExecutors === 'function' ? options.customExecutors : undefined;
    this.executors = new CronTargetExecutorRegistry(
      [
        new FunctionCronTargetExecutor(executorDeps),
        new FlowCronTargetExecutor(executorDeps),
        new BackupCronTargetExecutor(executorDeps),
        new HttpCronTargetExecutor(),
        ...staticCustom,
      ],
      dynamicCustom
    );

    this.loop = new CronSchedulerLoop({
      appName,
      repo: this.repo,
      executors: this.executors,
      leaseManager: options.leaseManager,
      eventBus: options.eventBus,
      getLogService: () => this.logService,
      isDbAvailable: () => this.isDbAvailable(),
    });
  }

  public setFunctionService(svc: any): void {
    this.functionService = svc;
  }

  public setFlowService(svc: any): void {
    this.flowService = svc;
  }

  public setBackupService(svc: any): void {
    this.backupService = svc;
  }

  public setBackupQueueWorker(worker: any): void {
    this.backupQueueWorker = worker;
  }

  public setQueueService(svc: any): void {
    this.queueService = svc;
  }

  public setAuthorizationService(authzService: AuthorizationService): void {
    this.authzService = authzService;
  }

  public setLogService(svc: any): void {
    this.logService = svc;
  }

  public registerTargetExecutor(executor: ICronTargetExecutor): void {
    this.executors.register(executor);
  }

  public onDriverSwitched(newDb: DatabaseService): void {
    this.db = newDb;
    this.repo.setDb(newDb);
    this.tablesEnsured = false;
    if (this.isDbAvailable()) {
      void this.ensureTables()
        .then(() => {
          if (this.isDbAvailable()) {
            this.repo.cleanStaleLeases().catch(() => {});
            this.loop.scheduleNextWake();
            this.isStarted = true;
          }
        })
        .catch(() => {});
    }
  }

  public isDbAvailable(): boolean {
    if (this.isDisposed) return false;
    if (this.db) {
      if (this.db.isDatabaseLocked?.() || (this.db.isOpen && !this.db.isOpen())) {
        return false;
      }
    }
    return true;
  }

  public isRunning(): boolean {
    return this.isStarted && !this.isDisposed;
  }

  // ==========================================
  // Lifecycle
  // ==========================================

  public async start(): Promise<void> {
    if (this.isStarted && !this.isDisposed) return;
    if (this.startPromise) return this.startPromise;

    this.isDisposed = false;
    this.loop.resetDisposed();

    this.startPromise = (async () => {
      try {
        if (!this.isDbAvailable() && this.db && !this.db.isOpen()) {
          try {
            await this.db.init();
          } catch {
            // DB driver may still be pending initialization
          }
        }
        if (this.isDbAvailable()) {
          await this.ensureTables();
          await this.repo.cleanStaleLeases();
          this.loop.scheduleNextWake();
          this.isStarted = true;
        }
      } catch {
        // guarded
      } finally {
        this.startPromise = null;
      }
    })();

    return this.startPromise;
  }

  public async dispose(): Promise<void> {
    this.isDisposed = true;
    this.isStarted = false;
    this.tablesEnsured = false;
    this.loop.dispose();
    this.startPromise = null;
    this.ensureTablesPromise = null;
  }

  public async resetAfterRestore(): Promise<void> {
    this.loop.clearTimers();
    this.tablesEnsured = false;
    if (this.isDbAvailable()) {
      await this.ensureTables();
      await this.repo.cleanStaleLeases();
      this.loop.scheduleNextWake();
      this.isStarted = true;
    }
  }

  public async ensureTables(): Promise<void> {
    if (this.tablesEnsured || !this.isDbAvailable()) return;
    if (this.ensureTablesPromise) return this.ensureTablesPromise;

    this.ensureTablesPromise = (async () => {
      try {
        if (!this.isDbAvailable()) return;
        await new SchedulerMigrationContributor().migrate(this.db.getRootDriver());
        this.tablesEnsured = true;
      } catch {
        // guarded
      } finally {
        this.ensureTablesPromise = null;
      }
    })();

    return this.ensureTablesPromise;
  }

  // ==========================================
  // Schedule CRUD & Inline Sync
  // ==========================================

  public async createSchedule(dto: CreateCronScheduleDto, _actor?: any): Promise<CronSchedule> {
    await this.ensureTablesIfNeeded();
    if (dto.targetType && dto.targetId) {
      const executor = this.executors.get(dto.targetType);
      if (executor?.validateTarget) {
        await executor.validateTarget(dto.targetId, dto.payload as any);
      }
    }
    const created = await this.repo.createSchedule(dto, (t) => this.executors.has(t));
    this.loop.scheduleNextWake();
    return created;
  }

  public async getSchedule(idOrName: string): Promise<CronSchedule | null> {
    await this.ensureTablesIfNeeded();
    return this.repo.getSchedule(idOrName);
  }

  public async getAllSchedules(filter?: {
    targetType?: CronTargetType;
    enabled?: boolean;
    targetId?: string;
  }): Promise<CronSchedule[]> {
    await this.ensureTablesIfNeeded();
    return this.repo.getAllSchedules(filter);
  }

  public async updateSchedule(
    id: string,
    dto: UpdateCronScheduleDto,
    _actor?: any
  ): Promise<CronSchedule> {
    await this.ensureTablesIfNeeded();
    const existingPre = dto.targetType !== undefined || dto.targetId !== undefined
      ? await this.repo.getSchedule(id)
      : null;
    const effectiveType = dto.targetType ?? existingPre?.targetType;
    const effectiveTargetId = dto.targetId !== undefined ? dto.targetId : existingPre?.targetId;
    if (effectiveType && effectiveTargetId && (dto.targetType !== undefined || dto.targetId !== undefined)) {
      const executor = this.executors.get(effectiveType);
      if (executor?.validateTarget) {
        await executor.validateTarget(effectiveTargetId, (dto.payload ?? existingPre?.payload) as any);
      }
    }
    const { existing, updated } = await this.repo.updateSchedule(id, dto, (t) =>
      this.executors.has(t)
    );
    if (updated.name !== existing.name && this.authzService) {
      await this.authzService.renameResourceAccess('cron', existing.name, updated.name);
    }
    this.loop.scheduleNextWake();
    return updated;
  }

  public async deleteSchedule(idOrName: string, _actor?: any): Promise<boolean> {
    await this.ensureTablesIfNeeded();
    const { deleted, row } = await this.repo.deleteSchedule(idOrName);
    if (deleted) {
      this.loop.scheduleNextWake();
      if (this.authzService && row) {
        if (row.name) await this.authzService.deleteResourceAccess('cron', row.name);
        await this.authzService.deleteResourceAccess('cron', row.id);
      }
    }
    return deleted;
  }

  public async syncFunctionSchedule(fn: FunctionConfig): Promise<void> {
    await this.ensureTablesIfNeeded();
    const scheduleId = `inline_fn_${fn.id}`;
    if (fn.cronSchedule && fn.cronSchedule.trim() && fn.enabled) {
      const { existing, nextName } = await this.repo.upsertInlineSchedule({
        scheduleId,
        targetType: 'function',
        targetId: fn.id,
        nameSlugSeed: `fn-${fn.name}`,
        displayName: `Function: ${fn.displayName || fn.name}`,
        cronExpression: fn.cronSchedule.trim(),
        timezone: fn.cronTimezone?.trim() || 'UTC',
        missedPolicy: (fn.cronMissedPolicy || 'skip') as MissedRunPolicy,
        payload: fn.cronPayload,
      });
      if (existing?.name && nextName !== existing.name && this.authzService) {
        await this.authzService.renameResourceAccess('cron', existing.name, nextName);
      }
      this.loop.scheduleNextWake();
    } else if (await this.repo.getSchedule(scheduleId)) {
      await this.deleteSchedule(scheduleId);
    }
  }

  public async syncFlowSchedule(flow: FlowConfig): Promise<void> {
    await this.ensureTablesIfNeeded();
    const scheduleId = `inline_flow_${flow.id}`;
    if (flow.triggerType === 'cron' && flow.cronSchedule && flow.cronSchedule.trim() && flow.enabled) {
      const { existing, nextName } = await this.repo.upsertInlineSchedule({
        scheduleId,
        targetType: 'flow',
        targetId: flow.id,
        nameSlugSeed: `flow-${flow.name}`,
        displayName: `Flow: ${flow.displayName || flow.name}`,
        cronExpression: flow.cronSchedule.trim(),
        timezone: flow.cronTimezone?.trim() || 'UTC',
        missedPolicy: (flow.cronMissedPolicy || 'skip') as MissedRunPolicy,
        payload: flow.cronInput,
      });
      if (existing?.name && nextName !== existing.name && this.authzService) {
        await this.authzService.renameResourceAccess('cron', existing.name, nextName);
      }
      this.loop.scheduleNextWake();
    } else if (await this.repo.getSchedule(scheduleId)) {
      await this.deleteSchedule(scheduleId);
    }
  }

  public async removeTargetSchedules(targetType: CronTargetType, targetId: string): Promise<void> {
    await this.ensureTablesIfNeeded();
    const ids = await this.repo.getTargetScheduleIds(targetType, targetId);
    for (const id of ids) {
      await this.deleteSchedule(id);
    }
  }

  // ==========================================
  // Trigger, Tick, History & Preview
  // ==========================================

  public async triggerSchedule(idOrSlug: string, _actor?: any): Promise<CronRunLog> {
    const schedule = await this.getSchedule(idOrSlug);
    if (!schedule) {
      throw new NotFoundError(`Schedule '${idOrSlug}' not found`);
    }
    return this.loop.executeTarget(schedule, new Date(), false, generateId('crr'), true);
  }

  public async tick(): Promise<void> {
    return this.loop.tick();
  }

  public async getRuns(options: CronListRunsOptions = {}): Promise<{
    items: CronRunLog[];
    total: number;
    page: number;
    perPage: number;
  }> {
    await this.ensureTablesIfNeeded();
    return this.repo.getRuns(options);
  }

  public getSchedulerLoop(): CronSchedulerLoop {
    return this.loop;
  }

  public get activeRenewals(): Map<string, NodeJS.Timeout> {
    return this.loop.getActiveRenewals();
  }

  public async clearRuns(scheduleId?: string): Promise<number> {
    await this.ensureTablesIfNeeded();
    return this.repo.clearRuns(scheduleId);
  }

  public async getStats(): Promise<CronStats> {
    await this.ensureTablesIfNeeded();
    return this.repo.getStats();
  }

  public preview(cronExpression: string, timezone = 'UTC', count = 5): CronPreviewResult {
    return CronParser.preview(cronExpression, timezone, count);
  }

  private async ensureTablesIfNeeded(): Promise<void> {
    if (!this.tablesEnsured && this.isDbAvailable()) {
      await this.ensureTables();
    }
  }
}
