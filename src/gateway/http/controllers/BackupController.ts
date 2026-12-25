import type { FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode } from '@nodestackapp/contracts';
import type { AppManager } from '../../../control-plane/tenants/AppManager';
import { AppError } from '../../../kernel/errors/AppError';
import { TOKENS } from '../../../kernel/di/Tokens';
import type { BackupConfigService } from '../../../modules/backups/BackupConfigService';
import type { BackupQueueWorker } from '../../../modules/backups/BackupQueueWorker';
import type { BackupService } from '../../../modules/backups/BackupService';
import type { BackupTargetName, ErasureRule } from '../../../modules/backups/types';
import type { QueueService } from '../../../modules/messaging/queue/QueueService';
import { BaseController } from './BaseController';

/**
 * Dual-Plane Backup & Compliance REST Controller (CRD §8.3).
 *
 * - Control Plane (`/api/v1/control/backups/*`, `requireSuperAdmin()`):
 *   config (3-tier), test-s3, host create/compact/gc (`202 Accepted` via `_system:backup:host`),
 *   job polling (`GET /jobs/:jobId`), delete, host schedules CRUD.
 * - Data Plane (`/api/v1/tenants/:tenantId/datastore/backups/*`, `requireAdmin()`):
 *   tenant list/inspect/create/compact/gc (`202 Accepted` via `_system:backup`),
 *   job polling (`GET /jobs/:jobId`), synchronous single-tenant restore under `MaintenanceGate`,
 *   delete, Tier 1 synchronous erasure (`200 OK`) / Tier 2 queued scrub (`202 Accepted`).
 */
export class BackupController extends BaseController {
  constructor(
    private readonly backupService: BackupService,
    private readonly configService: BackupConfigService,
    private readonly queueWorker: BackupQueueWorker,
    private readonly appManager: AppManager
  ) {
    super();
  }

  // ==========================================
  // Control Plane (/api/v1/control/backups/*)
  // ==========================================

  public async getConfig(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const view = await this.configService.getPublicConfig();
      this.ok(reply, view);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async updateConfig(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const updated = await this.configService.updateConfig(body, this.backupService);
      this.ok(reply, updated);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async testConfig(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const target: BackupTargetName = body.target === 'local' ? 'local' : 's3';
      const result = await this.backupService.testStorage(target);
      this.ok(reply, result);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async listHostBackups(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const query = (req.query || {}) as any;
      const source = this.parseSourceFilter(query.source);
      const scope =
        query.scope === 'tenant' || query.scope === 'system' || query.scope === 'host'
          ? query.scope
          : 'host';
      const tenant = typeof query.tenant === 'string' && query.tenant.trim() ? query.tenant.trim() : undefined;
      const items = await this.backupService.listBackups({ source, scope, tenant });
      this.ok(reply, { items, totalItems: items.length });
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async getHostTopology(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const query = (req.query || {}) as any;
      const source = this.parseSourceFilter(query.source);
      const parsedDays =
        query.days !== undefined && String(query.days).trim() !== ''
          ? Number.parseInt(String(query.days), 10)
          : undefined;
      const days = parsedDays && Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : undefined;
      const topology = await this.backupService.getBackupTopology({ source, days });
      this.ok(reply, topology);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async createHostBackup(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const wait = this.isWaitRequested(req);
      const hostQueue = await this.getHostQueue();
      const cfg = await this.configService.getPublicConfig();
      const job = await this.queueWorker.enqueueHostJob(
        hostQueue,
        {
          action: 'create',
          options: {
            scope: 'host',
            targets: this.parseTargets(body.targets),
            includeFiles:
              body.includeFiles !== undefined ? Boolean(body.includeFiles) : cfg.tier3.includeFiles,
            includeEphemeralTables:
              body.includeEphemeralTables !== undefined
                ? Boolean(body.includeEphemeralTables)
                : cfg.tier3.includeEphemeralTables,
            preferReplica:
              body.preferReplica !== undefined
                ? Boolean(body.preferReplica)
                : cfg.tier1.preferReplica,
            pin: Boolean(body.pin),
            label: typeof body.label === 'string' ? body.label : undefined,
            forceFull: Boolean(body.forceFull),
          },
        },
        { wait, waitTimeoutMs: this.parseWaitTimeout(req) }
      );
      this.ok(reply, job, wait && job.status === 'completed' ? 200 : 202);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async getHostJob(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const jobId = String((req.params as any)?.jobId || '').trim();
      const hostQueue = await this.getHostQueue();
      const status = await this.queueWorker.getJobStatus(hostQueue, jobId);
      if (!status) {
        this.error(reply, `Backup job '${jobId}' not found`, 404);
        return;
      }
      this.ok(reply, status);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async compactHostBackups(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const wait = this.isWaitRequested(req);
      const hostQueue = await this.getHostQueue();
      const job = await this.queueWorker.enqueueHostJob(
        hostQueue,
        {
          action: 'compact',
          scope: body.scope === 'system' ? 'system' : 'host',
          backupId: typeof body.backupId === 'string' ? body.backupId : undefined,
          targets: this.parseTargets(body.targets),
        },
        { wait, waitTimeoutMs: this.parseWaitTimeout(req) }
      );
      this.ok(reply, job, wait && job.status === 'completed' ? 200 : 202);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async gcHostBackups(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const wait = this.isWaitRequested(req);
      const hostQueue = await this.getHostQueue();
      const cfg = await this.configService.getPublicConfig();
      const job = await this.queueWorker.enqueueHostJob(
        hostQueue,
        {
          action: 'gc',
          scope: body.scope === 'system' ? 'system' : 'host',
          targets: this.parseTargets(body.targets),
          policy: body.policy ? { ...cfg.tier3.retention, ...body.policy } : cfg.tier3.retention,
        },
        { wait, waitTimeoutMs: this.parseWaitTimeout(req) }
      );
      this.ok(reply, job, wait && job.status === 'completed' ? 200 : 202);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async deleteHostBackup(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const id = String((req.params as any)?.id || '').trim();
      const query = (req.query || {}) as any;
      const force =
        query.force === 'true' ||
        query.force === '1' ||
        query.includePinned === 'true' ||
        query.includePinned === '1';
      const res = await this.backupService.deleteBackup(id, {
        scope: 'host',
        targets: this.parseTargets(query.targets),
        force,
      });
      this.ok(reply, res);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async purgeTenantBackups(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const tenantSlug = String((req.params as any)?.tenantId || body.tenantSlug || '').trim();
      if (!tenantSlug) {
        this.error(reply, 'tenantSlug is required', 400);
        return;
      }
      const wait = this.isWaitRequested(req);
      const hostQueue = await this.getHostQueue();
      const actor = (req as any).auth?.id || (req as any).auth?.email || 'superadmin';
      const job = await this.queueWorker.enqueueHostJob(
        hostQueue,
        {
          action: 'purge-tenant',
          tenantSlug,
          requestedBy: String(actor),
          reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Compliance tenant purge',
          targets: this.parseTargets(body.targets),
        },
        { wait, waitTimeoutMs: this.parseWaitTimeout(req) }
      );
      this.ok(reply, job, wait && job.status === 'completed' ? 200 : 202);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async listHostSchedules(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const items = await this.configService.listHostSchedules();
      this.ok(reply, { items, totalItems: items.length });
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async createHostSchedule(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const created = await this.configService.createHostSchedule(body);
      this.ok(reply, created, 201);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async updateHostSchedule(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const id = String((req.params as any)?.id || '').trim();
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const updated = await this.configService.updateHostSchedule(id, body);
      this.ok(reply, updated);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async deleteHostSchedule(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const id = String((req.params as any)?.id || '').trim();
      await this.configService.deleteHostSchedule(id);
      this.noContent(reply);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  // ==========================================
  // Data Plane (/api/v1/tenants/:tenantId/datastore/backups/*)
  // ==========================================

  public async listTenantBackups(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const query = (req.query || {}) as any;
      const source = this.parseSourceFilter(query.source);
      const items = await this.backupService.listBackups({
        source,
        scope: 'tenant',
        tenant: tenantSlug,
      });
      this.ok(reply, { items, totalItems: items.length });
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async inspectTenantBackup(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const id = String((req.params as any)?.id || '').trim();
      const query = (req.query || {}) as any;
      const source: BackupTargetName = query.source === 's3' ? 's3' : 'local';
      const limit = Number.parseInt(String(query.limit ?? '50'), 10) || 50;
      const result = await this.backupService.inspectBackup(id, {
        source,
        scope: 'tenant',
        tenant: tenantSlug,
        limit: Math.min(Math.max(1, limit), 500),
      });
      this.ok(reply, result);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async createTenantBackup(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const wait = this.isWaitRequested(req);
      const tenantQueue = await this.getTenantQueue(req, tenantSlug);
      const cfg = await this.configService.getPublicConfig();
      const job = await this.queueWorker.enqueueTenantJob(
        tenantQueue,
        {
          action: 'create',
          options: {
            scope: 'tenant',
            tenant: tenantSlug,
            targets: this.parseTargets(body.targets),
            includeFiles:
              body.includeFiles !== undefined ? Boolean(body.includeFiles) : cfg.tier3.includeFiles,
            includeEphemeralTables:
              body.includeEphemeralTables !== undefined
                ? Boolean(body.includeEphemeralTables)
                : cfg.tier3.includeEphemeralTables,
            preferReplica:
              body.preferReplica !== undefined
                ? Boolean(body.preferReplica)
                : cfg.tier1.preferReplica,
            pin: Boolean(body.pin),
            label: typeof body.label === 'string' ? body.label : undefined,
            forceFull: Boolean(body.forceFull),
          },
        },
        { wait, waitTimeoutMs: this.parseWaitTimeout(req) }
      );
      this.ok(reply, job, wait && job.status === 'completed' ? 200 : 202);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async getTenantJob(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const jobId = String((req.params as any)?.jobId || '').trim();
      const tenantQueue = await this.getTenantQueue(req, tenantSlug);
      const status = await this.queueWorker.getJobStatus(tenantQueue, jobId);
      if (!status) {
        this.error(reply, `Backup job '${jobId}' not found`, 404);
        return;
      }
      this.ok(reply, status);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async compactTenantBackups(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const wait = this.isWaitRequested(req);
      const tenantQueue = await this.getTenantQueue(req, tenantSlug);
      const job = await this.queueWorker.enqueueTenantJob(
        tenantQueue,
        {
          action: 'compact',
          scope: 'tenant',
          tenant: tenantSlug,
          backupId: typeof body.backupId === 'string' ? body.backupId : undefined,
          targets: this.parseTargets(body.targets),
        },
        { wait, waitTimeoutMs: this.parseWaitTimeout(req) }
      );
      this.ok(reply, job, wait && job.status === 'completed' ? 200 : 202);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async gcTenantBackups(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const wait = this.isWaitRequested(req);
      const tenantQueue = await this.getTenantQueue(req, tenantSlug);
      const cfg = await this.configService.getPublicConfig();
      const job = await this.queueWorker.enqueueTenantJob(
        tenantQueue,
        {
          action: 'gc',
          scope: 'tenant',
          tenant: tenantSlug,
          targets: this.parseTargets(body.targets),
          policy: body.policy ? { ...cfg.tier3.retention, ...body.policy } : cfg.tier3.retention,
        },
        { wait, waitTimeoutMs: this.parseWaitTimeout(req) }
      );
      this.ok(reply, job, wait && job.status === 'completed' ? 200 : 202);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async restoreTenantBackup(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const id = String((req.params as any)?.id || '').trim();
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const source: BackupTargetName = body.source === 's3' ? 's3' : 'local';

      // Synchronous single-tenant restore (MaintenanceGate handled inside BackupService.resolveTenantAdapter)
      const result = await this.backupService.restoreBackup({
        scope: 'tenant',
        tenant: tenantSlug,
        backupId: id,
        source,
        includeFiles: body.includeFiles !== false,
      });
      this.ok(reply, result);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async deleteTenantBackup(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const id = String((req.params as any)?.id || '').trim();
      const query = (req.query || {}) as any;
      const force =
        query.force === 'true' ||
        query.force === '1' ||
        query.includePinned === 'true' ||
        query.includePinned === '1';
      const res = await this.backupService.deleteBackup(id, {
        scope: 'tenant',
        tenant: tenantSlug,
        targets: this.parseTargets(query.targets),
        force,
      });
      this.ok(reply, res);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async listTenantErasures(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const query = (req.query || {}) as any;
      const source: BackupTargetName = query.source === 's3' ? 's3' : 'local';
      const items = await this.backupService.listErasures(tenantSlug, source);
      this.ok(reply, { items, totalItems: items.length });
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  public async createTenantErasure(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const tenantSlug = this.resolveTenantSlug(req);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
      const subjectCollection = String(body.subjectCollection || body.collection || '').trim();
      const subjectId = String(body.subjectId || body.recordId || '').trim();
      if (!subjectCollection || !subjectId) {
        this.error(reply, 'subjectCollection and subjectId are required', 400);
        return;
      }

      const rawMode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : undefined;
      if (rawMode !== undefined && rawMode !== 'delete' && rawMode !== 'anonymize') {
        this.error(reply, "mode must be 'delete' or 'anonymize'", 400);
        return;
      }
      const primaryMode: 'delete' | 'anonymize' = rawMode === 'anonymize' ? 'anonymize' : 'delete';
      const explicitRules: ErasureRule[] | undefined =
        Array.isArray(body.rules) && body.rules.length > 0 ? [...body.rules] : undefined;
      let rules: ErasureRule[];
      if (explicitRules) {
        const hasPrimary = explicitRules.some(
          (r) => r.collection === subjectCollection && r.matchField === 'id'
        );
        rules = hasPrimary
          ? explicitRules
          : [{ collection: subjectCollection, matchField: 'id', mode: primaryMode }, ...explicitRules];
      } else {
        rules = [{ collection: subjectCollection, matchField: 'id', mode: primaryMode }];
      }
      const targets = this.parseTargets(body.targets);
      const actor = (req as any).auth?.id || (req as any).auth?.email || 'admin';
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : 'GDPR Art. 17 erasure';

      // Tier 1 is ALWAYS synchronous before HTTP response so the erased subject is unqueryable immediately
      const tier1 = await this.backupService.eraseSubject({
        tenantSlug,
        subjectCollection,
        subjectId,
        rules,
        requestedBy: String(actor),
        reason,
        targets,
        scrubArchives: false,
      });

      // Tier 2 deep archive scrubbing is dispatched asynchronously onto `_system:backup` (`202 Accepted`)
      if (body.scrubArchives === true) {
        const wait = this.isWaitRequested(req);
        const tenantQueue = await this.getTenantQueue(req, tenantSlug);
        const scrubJob = await this.queueWorker.enqueueTenantJob(
          tenantQueue,
          {
            action: 'scrub',
            tenantSlug,
            targets,
          },
          { wait, waitTimeoutMs: this.parseWaitTimeout(req) }
        );
        this.ok(
          reply,
          {
            ...tier1,
            scrubJob,
            scrubJobId: scrubJob.jobId,
          },
          wait && scrubJob.status === 'completed' ? 200 : 202
        );
        return;
      }

      this.ok(reply, tier1, 200);
    } catch (err: any) {
      this.sendError(reply, err);
    }
  }

  // --- Helpers ---

  private resolveTenantSlug(req: FastifyRequest): string {
    const app = this.getTenantApp(req);
    if (app?.name) return app.name;
    const fromParam = (req.params as any)?.tenantId || (req.params as any)?.appId;
    return String(fromParam || 'default').trim() || 'default';
  }

  private async getHostQueue(): Promise<QueueService> {
    const defaultScope = await this.appManager.get('default');
    return defaultScope.queue;
  }

  private async getTenantQueue(req: FastifyRequest, tenantSlug: string): Promise<QueueService> {
    const fromReq = this.resolveTenantService<QueueService | undefined>(
      req,
      TOKENS.QueueService,
      undefined,
      'queue'
    );
    if (fromReq) return fromReq;
    const scope = await this.appManager.get(tenantSlug);
    return scope.queue;
  }

  private parseSourceFilter(raw: unknown): BackupTargetName | 'all' {
    const s = String(raw || 'all').trim().toLowerCase();
    if (s === 'local' || s === 's3') return s;
    return 'all';
  }

  private parseTargets(raw: unknown): BackupTargetName[] | undefined {
    if (!raw) return undefined;
    const arr = Array.isArray(raw) ? raw : String(raw).split(',');
    const cleaned = arr
      .map((s) => String(s).trim().toLowerCase())
      .filter((s): s is BackupTargetName => s === 'local' || s === 's3');
    return cleaned.length > 0 ? Array.from(new Set(cleaned)) : undefined;
  }

  private isWaitRequested(req: FastifyRequest): boolean {
    const q = (req.query || {}) as any;
    const v = String(q.wait ?? '').trim().toLowerCase();
    return v === 'true' || v === '1';
  }

  private parseWaitTimeout(req: FastifyRequest): number {
    const q = (req.query || {}) as any;
    const parsed = Number.parseInt(String(q.waitTimeoutMs ?? '30000'), 10);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 120_000) : 30_000;
  }

  private sendError(reply: FastifyReply, err: any): void {
    const statusCode =
      err instanceof AppError ? err.statusCode : Number(err?.statusCode || 500);
    const message = err?.message || 'Backup operation failed';
    this.error(reply, message, statusCode, err instanceof AppError ? err.data : undefined);
  }
}
