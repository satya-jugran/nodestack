import type { DatabaseService } from '../datastore/database/DatabaseService';
import type { FunctionConfig, CreateFunctionDto, UpdateFunctionDto } from './functions/types';
import { AppError, ConflictError, ValidationError } from '../../kernel/errors/AppError';
import { generateId } from '../../kernel/id';
import { formatResourceId, validateResourceKey } from '../../kernel/resourceId';
import { CronParser } from '../../kernel/time/CronParser';
import {
  extractReferencedFunctionsFromFlow,
  renameReferencedFunctionInFlow,
} from '../../contracts/workflows';

const VALID_MISSED_POLICIES = new Set(['skip', 'catch_up_once', 'catch_up_all']);

export class FunctionRepository {
  constructor(
    private readonly db: DatabaseService,
    private readonly appName: string = 'default'
  ) {}

  public async getAll(options?: { search?: string; enabled?: boolean }): Promise<FunctionConfig[]> {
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
    return (rows || []).map((row) => this.mapRowToConfig(row));
  }

  public async getById(id: string): Promise<FunctionConfig | null> {
    const row = await this.db.get<any>('SELECT * FROM _functions WHERE id = ?', id);
    return row ? this.mapRowToConfig(row) : null;
  }

  public async getByName(name: string): Promise<FunctionConfig | null> {
    const row = await this.db.get<any>('SELECT * FROM _functions WHERE name = ?', name);
    return row ? this.mapRowToConfig(row) : null;
  }

  public async getEnabledByTriggers(triggers: readonly string[]): Promise<FunctionConfig[]> {
    if (triggers.length === 0) return [];
    const rows = await this.db.all<any>(
      `
      SELECT * FROM _functions
      WHERE enabled = 1
        AND (eventTrigger = ? OR eventTrigger = ? OR eventTrigger = '*:*' OR eventTrigger = '*')
    `,
      triggers[0],
      triggers[1] ?? triggers[0]
    );
    return (rows || []).map((row) => this.mapRowToConfig(row));
  }

  public validateCronFields(
    cronSchedule?: string | null,
    cronTimezone?: string | null,
    cronMissedPolicy?: string | null
  ): void {
    if (cronSchedule !== undefined && cronSchedule !== null && String(cronSchedule).trim() !== '') {
      const tz = cronTimezone?.trim() || 'UTC';
      const validation = CronParser.validate(cronSchedule.trim(), tz);
      if (!validation.valid) {
        throw new ValidationError(validation.error || 'Invalid cron expression');
      }
      if (cronMissedPolicy !== undefined && cronMissedPolicy !== null && !VALID_MISSED_POLICIES.has(cronMissedPolicy)) {
        throw new ValidationError(`Invalid missedRunPolicy '${cronMissedPolicy}'`);
      }
    } else if (cronMissedPolicy && !VALID_MISSED_POLICIES.has(cronMissedPolicy)) {
      throw new ValidationError(`Invalid missedRunPolicy '${cronMissedPolicy}'`);
    }
  }

  public async insert(dto: CreateFunctionDto): Promise<FunctionConfig> {
    if (!dto.name || !dto.name.trim()) {
      throw new ValidationError('Function name cannot be blank');
    }
    this.validateCronFields(dto.cronSchedule, dto.cronTimezone, dto.cronMissedPolicy);

    const cleanName = validateResourceKey(dto.name, 'Function name');
    if (await this.getByName(cleanName)) {
      throw new ConflictError(`Function with name '${cleanName}' already exists`);
    }

    const id = dto.id || generateId('fnc');
    const now = new Date().toISOString();
    const methods = Array.isArray(dto.methods) && dto.methods.length > 0 ? dto.methods.join(',') : 'GET,POST';
    const cronPayloadStr =
      dto.cronPayload !== undefined && dto.cronPayload !== null
        ? typeof dto.cronPayload === 'string'
          ? dto.cronPayload
          : JSON.stringify(dto.cronPayload)
        : null;
    const displayName =
      dto.displayName !== undefined && dto.displayName !== null && String(dto.displayName).trim() !== ''
        ? String(dto.displayName).trim()
        : cleanName;

    await this.db.run(
      `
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
      dto.code ||
        'export default async function(core, context) {\n  return { status: 200, body: { message: "Hello from " + context.app.name } };\n}',
      dto.enabled === false ? 0 : 1,
      methods,
      dto.eventTrigger || null,
      dto.cronSchedule || null,
      dto.cronTimezone || 'UTC',
      dto.cronMissedPolicy || 'skip',
      cronPayloadStr,
      dto.timeoutMs || 1000,
      dto.memoryLimitMb || 32,
      JSON.stringify(dto.allowedDomains || []),
      dto.elevated ? 1 : 0,
      JSON.stringify(dto.env || {}),
      now,
      now
    );

    return (await this.getById(id))!;
  }

  public async update(id: string, current: FunctionConfig, name: string, dto: UpdateFunctionDto): Promise<{ updated: FunctionConfig; now: string }> {
    const displayName =
      dto.displayName !== undefined
        ? String(dto.displayName || '').trim() || name
        : current.displayName === current.name && name !== current.name
          ? name
          : current.displayName || name;

    const cronSchedule = dto.cronSchedule !== undefined ? dto.cronSchedule : current.cronSchedule ?? null;
    const cronTimezone = dto.cronTimezone !== undefined ? dto.cronTimezone : current.cronTimezone ?? 'UTC';
    const cronMissedPolicy = dto.cronMissedPolicy !== undefined ? dto.cronMissedPolicy : current.cronMissedPolicy ?? 'skip';
    this.validateCronFields(cronSchedule, cronTimezone, cronMissedPolicy);

    const cronPayloadStr = this.serializeCronPayload(dto.cronPayload, current.cronPayload);
    const now = new Date().toISOString();

    await this.db.run(
      `
      UPDATE _functions SET
        name = ?, displayName = ?, description = ?, code = ?, enabled = ?,
        methods = ?, eventTrigger = ?, cronSchedule = ?, cronTimezone = ?, cronMissedPolicy = ?, cronPayload = ?,
        timeoutMs = ?, memoryLimitMb = ?, allowedDomains = ?, elevated = ?, env = ?, updated = ?
      WHERE id = ?
    `,
      name,
      displayName,
      dto.description ?? current.description,
      dto.code ?? current.code,
      (dto.enabled ?? current.enabled) ? 1 : 0,
      dto.methods ? dto.methods.join(',') : current.methods.join(','),
      dto.eventTrigger !== undefined ? dto.eventTrigger : current.eventTrigger,
      cronSchedule,
      cronTimezone,
      cronMissedPolicy,
      cronPayloadStr,
      dto.timeoutMs ?? current.timeoutMs,
      dto.memoryLimitMb ?? current.memoryLimitMb,
      JSON.stringify(dto.allowedDomains ?? current.allowedDomains),
      (dto.elevated ?? current.elevated) ? 1 : 0,
      JSON.stringify(dto.env ?? current.env),
      now,
      id
    );

    await this.cascadeRenames(current.name, name, now);
    const updated = (await this.getById(id))!;
    return { updated, now };
  }

  public async delete(functionId: string): Promise<void> {
    await this.db.run('DELETE FROM _function_logs WHERE functionId = ?', functionId);
    await this.db.run('DELETE FROM _functions WHERE id = ?', functionId);
  }

  public async getDependentFlowsDirect(functionName: string, functionId?: string): Promise<Array<{ id: string; name: string }>> {
    const rows = await this.db.all<{ id: string; name: string; definition: string }>(
      'SELECT id, name, definition FROM _flows'
    );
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
      const referenced = extractReferencedFunctionsFromFlow(def);
      if ((targetName && referenced.has(targetName)) || (targetId && referenced.has(targetId))) {
        dependent.push({ id: row.id, name: row.name });
      }
    }
    return dependent;
  }

  public async getDependentQueues(functionName: string, functionId?: string): Promise<Array<{ name: string }>> {
    try {
      const rows = await this.db.all<{ name: string; targetFunction: string }>(
        'SELECT name, targetFunction FROM _queues WHERE targetFunction IS NOT NULL'
      );
      const targetName = functionName ? functionName.trim() : '';
      const targetId = functionId ? functionId.trim() : '';
      return (rows || [])
        .filter((r) => (targetName && r.targetFunction === targetName) || (targetId && r.targetFunction === targetId))
        .map((r) => ({ name: r.name }));
    } catch {
      return [];
    }
  }

  private async cascadeRenames(currentName: string, newName: string, now: string): Promise<void> {
    if (newName === currentName) return;

    try {
      await this.db.run('UPDATE _queues SET targetFunction = ? WHERE targetFunction = ?', newName, currentName);
    } catch {
      // ignore
    }

    try {
      const rows = await this.db.all<any>('SELECT id, definition FROM _flows');
      for (const row of rows || []) {
        try {
          const def = JSON.parse(row.definition);
          if (renameReferencedFunctionInFlow(def, currentName, newName)) {
            await this.db.run(
              'UPDATE _flows SET definition = ?, updated = ? WHERE id = ?',
              JSON.stringify(def),
              now,
              row.id
            );
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  private serializeCronPayload(nextVal: unknown, currentVal: unknown): string | null {
    if (nextVal !== undefined) {
      if (nextVal === null) return null;
      return typeof nextVal === 'string' ? nextVal : JSON.stringify(nextVal);
    }
    if (currentVal !== undefined && currentVal !== null) {
      return typeof currentVal === 'string' ? currentVal : JSON.stringify(currentVal);
    }
    return null;
  }

  public mapRowToConfig(row: any): FunctionConfig {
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
      resourceId: formatResourceId(this.appName, 'function', row.name),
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
