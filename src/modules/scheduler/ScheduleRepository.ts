import type { DatabaseService } from '../datastore/database/DatabaseService';
import { CronParser } from '../../kernel/time/CronParser';
import type {
  CronListRunsOptions,
  CronRunLog,
  CronRunStatus,
  CronSchedule,
  CronStats,
  CronTargetType,
  CreateCronScheduleDto,
  MissedRunPolicy,
  UpdateCronScheduleDto,
} from './cron/types';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../kernel/errors/AppError';
import { generateId } from '../../kernel/id';
import { formatResourceId, slugifyResourceName, validateResourceKey } from '../../kernel/resourceId';

const VALID_TARGET_TYPES = new Set(['function', 'flow', 'snapshot', 'http']);
const VALID_MISSED_POLICIES = new Set(['skip', 'catch_up_once', 'catch_up_all']);

export function getNextCronOccurrence(expr: string, tz: string, after: Date): Date | null {
  try {
    return CronParser.getNextRun(expr, tz, after)?.date || null;
  } catch {
    return null;
  }
}

function parseBoundedInt(
  raw: unknown,
  fieldName: string,
  min: number,
  max: number
): number {
  const num = Number(raw);
  if (Number.isNaN(num) || !Number.isInteger(num) || num < min || num > max) {
    throw new ValidationError(`${fieldName} must be an integer between ${min} and ${max}`);
  }
  return num;
}

function parseFutureExpiresAt(raw: unknown, now: Date): string | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const expDate = new Date(String(raw));
  if (Number.isNaN(expDate.getTime())) {
    throw new ValidationError('expiresAt must be a valid ISO 8601 date string');
  }
  if (expDate.getTime() <= now.getTime()) {
    throw new ValidationError('expiresAt must be a future date');
  }
  return expDate.toISOString();
}

function parseKeepLast(raw: unknown, targetType: string): number | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const val = Number(raw);
  if (Number.isNaN(val) || !Number.isInteger(val) || val < 1 || val > 1000) {
    throw new ValidationError('keepLast must be a positive integer between 1 and 1000');
  }
  if (targetType !== 'snapshot') {
    throw new ValidationError('keepLast retention is only applicable to snapshot schedules');
  }
  return val;
}

function serializePayload(raw: unknown, fallback?: unknown): string | null {
  const val = raw !== undefined ? raw : fallback;
  if (val === undefined || val === null) return null;
  return typeof val === 'string' ? val : JSON.stringify(val);
}

function computeNextRunAt(
  enabled: boolean,
  cronExpr: string,
  tz: string,
  now: Date,
  expiresAt: string | null
): string | null {
  if (!enabled) return null;
  const nextDate = getNextCronOccurrence(cronExpr, tz, now);
  if (expiresAt && (!nextDate || nextDate.getTime() > new Date(expiresAt).getTime())) {
    return expiresAt;
  }
  return nextDate ? nextDate.toISOString() : null;
}

export class ScheduleRepository {
  private db: DatabaseService;

  constructor(
    db: DatabaseService,
    private readonly appName: string = 'default',
    private readonly isProduction?: () => boolean
  ) {
    this.db = db;
  }

  public setDb(db: DatabaseService): void {
    this.db = db;
  }

  public getDb(): DatabaseService {
    return this.db;
  }

  public async getSchedule(idOrName: string): Promise<CronSchedule | null> {
    const row = await this.db.get<any>(
      'SELECT * FROM _cron_schedules WHERE id = ? OR LOWER(name) = LOWER(?)',
      idOrName,
      idOrName
    );
    return row ? this.mapRowToSchedule(row) : null;
  }

  public async getAllSchedules(filter?: {
    targetType?: CronTargetType;
    enabled?: boolean;
    targetId?: string;
  }): Promise<CronSchedule[]> {
    let sql = 'SELECT * FROM _cron_schedules WHERE 1=1';
    const params: any[] = [];
    if (filter?.targetType) {
      sql += ' AND targetType = ?';
      params.push(filter.targetType);
    }
    if (filter?.enabled !== undefined) {
      sql += ' AND enabled = ?';
      params.push(filter.enabled ? 1 : 0);
    }
    if (filter?.targetId) {
      sql += ' AND targetId = ?';
      params.push(filter.targetId);
    }
    sql += ' ORDER BY created DESC';
    const rows = await this.db.all<any>(sql, ...params);
    return (rows || []).map((r) => this.mapRowToSchedule(r));
  }

  public async createSchedule(
    dto: CreateCronScheduleDto,
    snapshotSupported = true,
    isTargetTypeSupported?: (targetType: string) => boolean
  ): Promise<CronSchedule> {
    const rawName = dto.name !== undefined && dto.name !== null ? String(dto.name).trim() : '';
    const rawDisplay =
      dto.displayName !== undefined && dto.displayName !== null ? String(dto.displayName).trim() : '';
    if (!rawName && !rawDisplay) {
      throw new ValidationError('Schedule name or displayName is required');
    }
    const targetSupported =
      dto.targetType &&
      (VALID_TARGET_TYPES.has(dto.targetType) || Boolean(isTargetTypeSupported?.(dto.targetType)));
    if (!targetSupported) {
      throw new ValidationError("Valid targetType ('function', 'flow', 'snapshot') is required");
    }
    if (!dto.targetId || !dto.targetId.trim()) {
      throw new ValidationError('targetId is required');
    }
    if (dto.targetType === 'snapshot' && !snapshotSupported) {
      throw new AppError('Scheduled snapshots are only supported on SQLite databases', 400);
    }

    const tz = dto.timezone?.trim() || 'UTC';
    const validation = CronParser.validate(dto.cronExpression, tz);
    if (!validation.valid) {
      throw new ValidationError(validation.error || 'Invalid cron expression');
    }

    const missedPolicy: MissedRunPolicy =
      dto.missedRunPolicy || (dto.targetType === 'snapshot' ? 'catch_up_once' : 'skip');
    if (!VALID_MISSED_POLICIES.has(missedPolicy)) {
      throw new ValidationError(`Invalid missedRunPolicy '${missedPolicy}'`);
    }

    const maxRetries =
      dto.maxRetries !== undefined ? parseBoundedInt(dto.maxRetries, 'maxRetries', 0, 5) : 0;
    const autoPauseAfterFailures =
      dto.autoPauseAfterFailures !== undefined
        ? parseBoundedInt(dto.autoPauseAfterFailures, 'autoPauseAfterFailures', 0, 50)
        : 0;

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = parseFutureExpiresAt(dto.expiresAt, now);
    const keepLast = parseKeepLast(dto.keepLast, dto.targetType);

    const id = dto.id || generateId('crn');
    const name = await this.resolveUniqueName(rawName || undefined, rawDisplay || rawName);
    const displayName = rawDisplay || name;
    const enabled = dto.enabled !== false;
    const nextRunAt = computeNextRunAt(enabled, dto.cronExpression, tz, now, expiresAt);

    await this.db.run(
      `INSERT INTO _cron_schedules (
        id, name, displayName, targetType, targetId, cronExpression, timezone, missedRunPolicy,
        payload, isSystemBound, enabled, nextRunAt, lastRunAt, lastStatus, lastError,
        leaseOwner, leaseExpiresAt, claimToken, maxRetries, autoPauseAfterFailures,
        consecutiveFailures, expiresAt, keepLast, created, updated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, 0, ?, ?, ?, ?)`,
      id,
      name,
      displayName,
      dto.targetType,
      dto.targetId.trim(),
      dto.cronExpression.trim(),
      tz,
      missedPolicy,
      serializePayload(dto.payload),
      dto.isSystemBound ? 1 : 0,
      enabled ? 1 : 0,
      nextRunAt,
      maxRetries,
      autoPauseAfterFailures,
      expiresAt,
      keepLast,
      nowIso,
      nowIso
    );

    const created = await this.getSchedule(id);
    if (!created) throw new AppError('Failed to create schedule', 500);
    return created;
  }

  public async updateSchedule(
    id: string,
    dto: UpdateCronScheduleDto,
    snapshotSupported = true,
    isTargetTypeSupported?: (targetType: string) => boolean
  ): Promise<{ existing: CronSchedule; updated: CronSchedule }> {
    const existing = await this.getSchedule(id);
    if (!existing) throw new NotFoundError(`Schedule '${id}' not found`);

    const name = await this.resolveUpdatedName(existing, dto.name);
    const displayName =
      dto.displayName !== undefined
        ? String(dto.displayName || '').trim() || name
        : existing.displayName === existing.name && name !== existing.name
          ? name
          : existing.displayName;

    if (
      dto.targetType !== undefined &&
      (!dto.targetType ||
        (!VALID_TARGET_TYPES.has(dto.targetType) && !isTargetTypeSupported?.(dto.targetType)))
    ) {
      throw new ValidationError("Valid targetType ('function', 'flow', 'snapshot') is required");
    }
    const targetType = dto.targetType || existing.targetType;

    if (dto.targetId !== undefined && (!dto.targetId || !dto.targetId.trim())) {
      throw new ValidationError('targetId is required and cannot be empty');
    }
    const targetId = dto.targetId !== undefined ? dto.targetId.trim() : existing.targetId;
    const enabled = dto.enabled !== undefined ? dto.enabled : existing.enabled;

    if (targetType === 'snapshot' && !snapshotSupported && enabled) {
      const providerName =
        this.db.dialect.name === 'sqlite'
          ? 'SQLite'
          : this.db.dialect.name === 'postgres'
            ? 'PostgreSQL'
            : 'SQL Server';
      throw new AppError(
        `Scheduled snapshots are exclusive to embedded SQLite applications and cannot be enabled on ${providerName}`,
        400
      );
    }

    const tz = dto.timezone !== undefined ? dto.timezone.trim() : existing.timezone;
    const cronExpr =
      dto.cronExpression !== undefined ? dto.cronExpression.trim() : existing.cronExpression;
    const validation = CronParser.validate(cronExpr, tz);
    if (!validation.valid) {
      throw new ValidationError(validation.error || 'Invalid cron expression');
    }

    if (dto.missedRunPolicy !== undefined && !VALID_MISSED_POLICIES.has(dto.missedRunPolicy)) {
      throw new ValidationError(`Invalid missedRunPolicy '${dto.missedRunPolicy}'`);
    }
    const missedPolicy = dto.missedRunPolicy || existing.missedRunPolicy;
    const maxRetries =
      dto.maxRetries !== undefined
        ? parseBoundedInt(dto.maxRetries, 'maxRetries', 0, 5)
        : existing.maxRetries || 0;
    const autoPauseAfterFailures =
      dto.autoPauseAfterFailures !== undefined
        ? parseBoundedInt(dto.autoPauseAfterFailures, 'autoPauseAfterFailures', 0, 50)
        : existing.autoPauseAfterFailures || 0;

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt =
      dto.expiresAt !== undefined ? parseFutureExpiresAt(dto.expiresAt, now) : existing.expiresAt;
    const keepLast =
      dto.keepLast !== undefined ? parseKeepLast(dto.keepLast, targetType) : existing.keepLast;
    const consecutiveFailures =
      dto.enabled === true && !existing.enabled ? 0 : existing.consecutiveFailures || 0;
    const payloadStr = serializePayload(dto.payload, existing.payload);

    const needsNextRecalc =
      enabled &&
      (dto.cronExpression !== undefined ||
        dto.timezone !== undefined ||
        !existing.enabled ||
        dto.expiresAt !== undefined);
    const nextRunAt = !enabled
      ? null
      : needsNextRecalc
        ? computeNextRunAt(true, cronExpr, tz, now, expiresAt ?? null)
        : existing.nextRunAt;

    await this.db.run(
      `UPDATE _cron_schedules SET
        name = ?, displayName = ?, targetType = ?, targetId = ?, cronExpression = ?, timezone = ?,
        missedRunPolicy = ?, payload = ?, enabled = ?, nextRunAt = ?,
        maxRetries = ?, autoPauseAfterFailures = ?, consecutiveFailures = ?,
        expiresAt = ?, keepLast = ?, updated = ?,
        leaseOwner = CASE WHEN ? = 0 THEN NULL ELSE leaseOwner END,
        leaseExpiresAt = CASE WHEN ? = 0 THEN NULL ELSE leaseExpiresAt END,
        claimToken = CASE WHEN ? = 0 THEN NULL ELSE claimToken END
      WHERE id = ?`,
      name,
      displayName,
      targetType,
      targetId,
      cronExpr,
      tz,
      missedPolicy,
      payloadStr,
      enabled ? 1 : 0,
      nextRunAt,
      maxRetries,
      autoPauseAfterFailures,
      consecutiveFailures,
      expiresAt,
      keepLast,
      nowIso,
      enabled ? 1 : 0,
      enabled ? 1 : 0,
      enabled ? 1 : 0,
      existing.id
    );

    if (existing.isSystemBound) {
      await this.syncBoundParentRecord(
        existing.id,
        targetType,
        targetId,
        enabled,
        cronExpr,
        tz,
        missedPolicy,
        payloadStr,
        nowIso
      );
    }

    const updated = (await this.getSchedule(existing.id))!;
    return { existing, updated };
  }

  public async deleteSchedule(idOrName: string): Promise<{ deleted: boolean; row?: any }> {
    const row = await this.db.get<any>(
      'SELECT * FROM _cron_schedules WHERE id = ? OR LOWER(name) = LOWER(?)',
      idOrName,
      idOrName
    );
    if (!row) return { deleted: false };

    const id = String(row.id);
    if (row.isSystemBound || id.startsWith('inline_fn_') || id.startsWith('inline_flow_')) {
      const nowIso = new Date().toISOString();
      if (row.targetType === 'function') {
        await this.db.run(
          'UPDATE _functions SET cronSchedule = NULL, updated = ? WHERE id = ?',
          nowIso,
          row.targetId
        );
      } else if (row.targetType === 'flow') {
        await this.db.run(
          "UPDATE _flows SET triggerType = 'manual', cronSchedule = NULL, updated = ? WHERE id = ?",
          nowIso,
          row.targetId
        );
      }
    }

    await this.db.run('DELETE FROM _cron_runs WHERE scheduleId = ?', id);
    const res = await this.db.run('DELETE FROM _cron_schedules WHERE id = ?', id);
    return { deleted: Number(res?.changes || 0) > 0, row };
  }

  public async upsertInlineSchedule(params: {
    scheduleId: string;
    targetType: 'function' | 'flow';
    targetId: string;
    nameSlugSeed: string;
    displayName: string;
    cronExpression: string;
    timezone: string;
    missedPolicy: MissedRunPolicy;
    payload: unknown;
  }): Promise<{ existing: CronSchedule | null; nextName: string }> {
    const validation = CronParser.validate(params.cronExpression, params.timezone);
    if (!validation.valid) {
      throw new ValidationError(validation.error || 'Invalid cron expression');
    }
    if (!VALID_MISSED_POLICIES.has(params.missedPolicy)) {
      throw new ValidationError(`Invalid missedRunPolicy '${params.missedPolicy}'`);
    }

    const existing = await this.getSchedule(params.scheduleId);
    const now = new Date();
    const nowIso = now.toISOString();
    const nextDate = getNextCronOccurrence(params.cronExpression, params.timezone, now);
    const nextRunAt = nextDate ? nextDate.toISOString() : null;
    const payloadStr = serializePayload(params.payload);
    const nextName = await this.resolveUniqueName(undefined, params.nameSlugSeed, params.scheduleId);

    if (existing) {
      await this.db.run(
        `UPDATE _cron_schedules SET
          name = ?, displayName = ?, cronExpression = ?, timezone = ?, missedRunPolicy = ?,
          payload = ?, enabled = 1, nextRunAt = ?, updated = ?
         WHERE id = ?`,
        nextName,
        params.displayName,
        params.cronExpression,
        params.timezone,
        params.missedPolicy,
        payloadStr,
        nextRunAt,
        nowIso,
        params.scheduleId
      );
    } else {
      await this.db.run(
        `INSERT INTO _cron_schedules (
          id, name, displayName, targetType, targetId, cronExpression, timezone, missedRunPolicy,
          payload, isSystemBound, enabled, nextRunAt, lastRunAt, lastStatus, lastError,
          leaseOwner, leaseExpiresAt, claimToken, created, updated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
        params.scheduleId,
        nextName,
        params.displayName,
        params.targetType,
        params.targetId,
        params.cronExpression,
        params.timezone,
        params.missedPolicy,
        payloadStr,
        nextRunAt,
        nowIso,
        nowIso
      );
    }

    return { existing, nextName };
  }

  public async getTargetScheduleIds(targetType: CronTargetType, targetId: string): Promise<string[]> {
    const rows = await this.db.all<any>(
      'SELECT id FROM _cron_schedules WHERE targetType = ? AND targetId = ?',
      targetType,
      targetId
    );
    return (rows || []).map((r) => String(r.id));
  }

  public async getRuns(options: CronListRunsOptions = {}): Promise<{
    items: CronRunLog[];
    total: number;
    page: number;
    perPage: number;
  }> {
    const page = Math.max(1, options.page || 1);
    const perPage = Math.max(1, Math.min(options.perPage || 30, 100));
    const offset = (page - 1) * perPage;

    let whereSql = 'WHERE 1=1';
    const params: any[] = [];
    if (options.scheduleId) {
      const resolved = await this.getSchedule(options.scheduleId);
      whereSql += ' AND scheduleId = ?';
      params.push(resolved ? resolved.id : options.scheduleId);
    }
    if (options.targetType) {
      whereSql += ' AND targetType = ?';
      params.push(options.targetType);
    }
    if (options.status) {
      whereSql += ' AND status = ?';
      params.push(options.status);
    }

    const countRow = await this.db.get<any>(
      `SELECT COUNT(*) as total FROM _cron_runs ${whereSql}`,
      ...params
    );
    const total = Number(countRow?.total || 0);
    const rows = await this.db.all<any>(
      `SELECT * FROM _cron_runs ${whereSql} ORDER BY startedAt DESC LIMIT ? OFFSET ?`,
      ...params,
      perPage,
      offset
    );
    return {
      items: (rows || []).map((r) => this.mapRowToRun(r)),
      total,
      page,
      perPage,
    };
  }

  public async clearRuns(scheduleId?: string): Promise<number> {
    if (scheduleId) {
      const resolved = await this.getSchedule(scheduleId);
      const res = await this.db.run(
        'DELETE FROM _cron_runs WHERE scheduleId = ?',
        resolved ? resolved.id : scheduleId
      );
      return Number(res?.changes || 0);
    }
    const res = await this.db.run('DELETE FROM _cron_runs');
    return Number(res?.changes || 0);
  }

  public async getStats(): Promise<CronStats> {
    const [
      totalSchedulesRow,
      activeSchedulesRow,
      totalRunsRow,
      successRunsRow,
      failedRunsRow,
      skippedRunsRow,
      fnRow,
      flowRow,
      snapRow,
    ] = await Promise.all([
      this.db.get<any>('SELECT COUNT(*) as cnt FROM _cron_schedules'),
      this.db.get<any>('SELECT COUNT(*) as cnt FROM _cron_schedules WHERE enabled = 1'),
      this.db.get<any>('SELECT COUNT(*) as cnt FROM _cron_runs'),
      this.db.get<any>("SELECT COUNT(*) as cnt FROM _cron_runs WHERE status = 'succeeded'"),
      this.db.get<any>("SELECT COUNT(*) as cnt FROM _cron_runs WHERE status = 'failed'"),
      this.db.get<any>("SELECT COUNT(*) as cnt FROM _cron_runs WHERE status = 'skipped'"),
      this.db.get<any>("SELECT COUNT(*) as cnt FROM _cron_schedules WHERE targetType = 'function'"),
      this.db.get<any>("SELECT COUNT(*) as cnt FROM _cron_schedules WHERE targetType = 'flow'"),
      this.db.get<any>("SELECT COUNT(*) as cnt FROM _cron_schedules WHERE targetType = 'snapshot'"),
    ]);

    return {
      totalSchedules: Number(totalSchedulesRow?.cnt || 0),
      activeSchedules: Number(activeSchedulesRow?.cnt || 0),
      totalRuns: Number(totalRunsRow?.cnt || 0),
      successfulRuns: Number(successRunsRow?.cnt || 0),
      failedRuns: Number(failedRunsRow?.cnt || 0),
      skippedRuns: Number(skippedRunsRow?.cnt || 0),
      byTarget: {
        function: Number(fnRow?.cnt || 0),
        flow: Number(flowRow?.cnt || 0),
        snapshot: Number(snapRow?.cnt || 0),
      },
    };
  }

  public async cleanStaleLeases(): Promise<void> {
    try {
      await this.db.run(
        `UPDATE _cron_schedules
         SET leaseOwner = NULL, leaseExpiresAt = NULL, claimToken = NULL
         WHERE leaseExpiresAt IS NOT NULL AND leaseExpiresAt <= ?`,
        new Date().toISOString()
      );
    } catch {
      // ignore
    }
  }

  public async pruneRunHistory(scheduleId: string, keepCount = 100): Promise<void> {
    try {
      const cutRow = await this.db.get<any>(
        'SELECT startedAt FROM _cron_runs WHERE scheduleId = ? ORDER BY startedAt DESC LIMIT 1 OFFSET ?',
        scheduleId,
        keepCount
      );
      if (cutRow?.startedAt) {
        await this.db.run(
          'DELETE FROM _cron_runs WHERE scheduleId = ? AND startedAt < ?',
          scheduleId,
          cutRow.startedAt
        );
      }
    } catch {
      // ignore
    }
  }

  private async resolveUpdatedName(existing: CronSchedule, rawName: unknown): Promise<string> {
    if (rawName === undefined) return existing.name;
    const nextRaw = String(rawName || '').trim();
    if (!nextRaw) throw new ValidationError('Schedule name cannot be empty');
    if (nextRaw === existing.name) return existing.name;
    if (this.isProduction?.()) {
      throw new ForbiddenError(
        `Cannot rename cron schedule '${existing.name}' while the application is in production mode. Update displayName or switch the application to development mode.`,
        { code: 'PRODUCTION_IMMUTABLE' }
      );
    }
    return this.resolveUniqueName(nextRaw, existing.displayName, existing.id);
  }

  private async resolveUniqueName(
    explicitName: string | undefined,
    fallbackDisplayName: string,
    excludeId?: string
  ): Promise<string> {
    if (explicitName !== undefined && explicitName !== null && String(explicitName).trim() !== '') {
      const validated = validateResourceKey(explicitName, 'Cron schedule name');
      const existing = await this.db.get<any>(
        'SELECT id FROM _cron_schedules WHERE LOWER(name) = LOWER(?)',
        validated
      );
      if (existing && existing.id !== excludeId) {
        throw new ConflictError(`Cron schedule with name '${validated}' already exists`);
      }
      return validated;
    }

    const base = slugifyResourceName(fallbackDisplayName, 'cron');
    let candidate = base;
    let suffix = 2;
    while (true) {
      const existing = await this.db.get<any>(
        'SELECT id FROM _cron_schedules WHERE LOWER(name) = LOWER(?)',
        candidate
      );
      if (!existing || existing.id === excludeId) return candidate;
      candidate = `${base.slice(0, 58)}-${suffix++}`;
    }
  }

  private async syncBoundParentRecord(
    id: string,
    targetType: string,
    targetId: string,
    enabled: boolean,
    cronExpr: string,
    tz: string,
    missedPolicy: string,
    payloadStr: string | null,
    nowIso: string
  ): Promise<void> {
    try {
      if (targetType === 'function') {
        await this.db.run(
          `UPDATE _functions SET
            cronSchedule = ?, cronTimezone = ?, cronMissedPolicy = ?, cronPayload = ?, updated = ?
           WHERE id = ?`,
          enabled ? cronExpr : null,
          tz,
          missedPolicy,
          payloadStr,
          nowIso,
          targetId
        );
      } else if (targetType === 'flow') {
        await this.db.run(
          `UPDATE _flows SET
            triggerType = ?, cronSchedule = ?, cronTimezone = ?, cronMissedPolicy = ?, cronInput = ?, updated = ?
           WHERE id = ?`,
          enabled ? 'cron' : 'manual',
          enabled ? cronExpr : null,
          tz,
          missedPolicy,
          payloadStr,
          nowIso,
          targetId
        );
      }
    } catch (syncErr) {
      console.warn(`[ScheduleRepository] Failed to sync bound schedule '${id}' to ${targetType}:`, syncErr);
    }
  }

  public mapRowToSchedule(row: any): CronSchedule {
    let payload: any = undefined;
    if (row.payload !== null && row.payload !== undefined) {
      if (typeof row.payload === 'string') {
        try {
          payload = JSON.parse(row.payload);
        } catch {
          payload = row.payload;
        }
      } else {
        payload = row.payload;
      }
    }

    const canonicalName = String(row.name || '');
    const displayName = String(row.displayName || '').trim() || canonicalName;
    return {
      id: String(row.id),
      name: canonicalName,
      displayName,
      resourceId: formatResourceId(this.appName, 'cron', canonicalName),
      targetType: row.targetType as CronTargetType,
      targetId: String(row.targetId),
      cronExpression: String(row.cronExpression),
      humanDescription: CronParser.humanize(String(row.cronExpression)),
      timezone: String(row.timezone || 'UTC'),
      missedRunPolicy: (row.missedRunPolicy || 'skip') as MissedRunPolicy,
      payload,
      isSystemBound: Boolean(row.isSystemBound),
      enabled: Boolean(row.enabled),
      nextRunAt: row.nextRunAt ? String(row.nextRunAt) : null,
      lastRunAt: row.lastRunAt ? String(row.lastRunAt) : null,
      lastStatus: row.lastStatus ? (row.lastStatus as CronRunStatus) : null,
      lastError: row.lastError ? String(row.lastError) : null,
      leaseOwner: row.leaseOwner ? String(row.leaseOwner) : null,
      leaseExpiresAt: row.leaseExpiresAt ? String(row.leaseExpiresAt) : null,
      claimToken: row.claimToken ? String(row.claimToken) : null,
      maxRetries: Number(row.maxRetries || 0),
      autoPauseAfterFailures: Number(row.autoPauseAfterFailures || 0),
      consecutiveFailures: Number(row.consecutiveFailures || 0),
      expiresAt: row.expiresAt ? String(row.expiresAt) : null,
      keepLast: row.keepLast !== null && row.keepLast !== undefined ? Number(row.keepLast) : null,
      created: String(row.created),
      updated: String(row.updated),
    };
  }

  public mapRowToRun(row: any): CronRunLog {
    return {
      id: String(row.id),
      scheduleId: String(row.scheduleId),
      scheduleName: String(row.scheduleName),
      targetType: row.targetType as CronTargetType,
      targetId: String(row.targetId),
      scheduledAt: String(row.scheduledAt),
      startedAt: String(row.startedAt),
      finishedAt: row.finishedAt ? String(row.finishedAt) : null,
      durationMs: Number(row.durationMs || 0),
      status: row.status as CronRunStatus,
      isCatchUp: Boolean(row.isCatchUp),
      attempt: Number(row.attempt || 1),
      executionRefId: row.executionRefId ? String(row.executionRefId) : null,
      output: row.output ? String(row.output) : null,
      error: row.error ? String(row.error) : null,
    };
  }
}
