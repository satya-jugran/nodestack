import type { DatabaseService } from '../datastore/database/DatabaseService';
import type { CreateFlowDto, FlowConfig, FlowDefinition, FlowState, UpdateFlowDto } from './flows/types';
import { FlowValidator } from './flows/FlowValidator';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../kernel/errors/AppError';
import { generateId } from '../../kernel/id';
import { formatResourceId, slugifyResourceName, validateResourceKey } from '../../kernel/resourceId';

export class FlowRepository {
  constructor(
    private readonly db: DatabaseService,
    private readonly appName: string = 'default',
    private readonly isProduction?: () => boolean
  ) {}

  public async getAll(options?: { search?: string; enabled?: boolean }): Promise<FlowConfig[]> {
    let sql = 'SELECT * FROM _flows WHERE 1=1';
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

    sql += ' ORDER BY created DESC';
    const rows = await this.db.all<any>(sql, ...params);
    return (rows || []).map((row) => this.mapRowToConfig(row));
  }

  public async getById(id: string): Promise<FlowConfig | null> {
    const row = await this.db.get<any>('SELECT * FROM _flows WHERE id = ?', id);
    return row ? this.mapRowToConfig(row) : null;
  }

  public async getByName(name: string): Promise<FlowConfig | null> {
    const row = await this.db.get<any>('SELECT * FROM _flows WHERE LOWER(name) = LOWER(?)', name);
    return row ? this.mapRowToConfig(row) : null;
  }

  public async getByIdOrName(idOrName: string): Promise<FlowConfig | null> {
    return (await this.getById(idOrName)) || (await this.getByName(idOrName));
  }

  public async getFlowsReferencingFunction(functionName: string, functionId?: string): Promise<FlowConfig[]> {
    const allFlows = await this.getAll();
    const matched: FlowConfig[] = [];
    const targetName = functionName ? functionName.trim() : '';
    const targetId = functionId ? functionId.trim() : '';

    for (const flow of allFlows) {
      if (!flow.definition || typeof flow.definition !== 'object' || Array.isArray(flow.definition)) {
        throw new AppError(
          `Failed to inspect flow dependencies: malformed definition in flow '${flow.name || flow.id}'`,
          500
        );
      }
      const referenced = FlowValidator.extractReferencedFunctions(flow.definition);
      if ((targetName && referenced.has(targetName)) || (targetId && referenced.has(targetId))) {
        matched.push(flow);
      }
    }
    return matched;
  }

  public static extractReferencedFunctions(
    defOrStates: FlowDefinition | Record<string, FlowState> | null | undefined
  ): Set<string> {
    return FlowValidator.extractReferencedFunctions(defOrStates);
  }

  public async create(dto: CreateFlowDto): Promise<FlowConfig> {
    const rawName = dto.name !== undefined && dto.name !== null ? String(dto.name).trim() : '';
    const rawDisplay = dto.displayName !== undefined && dto.displayName !== null ? String(dto.displayName).trim() : '';
    if (!rawName && !rawDisplay) {
      throw new AppError('Flow name or displayName is required', 400);
    }
    if (!dto.definition) {
      throw new AppError('Flow definition is required', 400);
    }

    FlowValidator.validate(dto.definition);
    FlowValidator.validateConcurrency(dto.maxConcurrentExecutions);

    const triggerType = dto.triggerType || 'http';
    const eventTrigger = triggerType === 'event' ? (dto.eventTrigger ? dto.eventTrigger.trim() : null) : null;
    const cronSchedule = triggerType === 'cron' ? (dto.cronSchedule ? dto.cronSchedule.trim() : null) : null;
    const cronTimezone = triggerType === 'cron' ? (dto.cronTimezone ? dto.cronTimezone.trim() : 'UTC') : 'UTC';
    FlowValidator.validateTrigger(triggerType, eventTrigger, cronSchedule, cronTimezone);

    const name = await this.resolveUniqueName(rawName || undefined, rawDisplay || rawName);
    const displayName = rawDisplay || name;
    const id = dto.id || generateId('flw');
    const now = new Date().toISOString();
    const cronMissedPolicy = triggerType === 'cron' ? dto.cronMissedPolicy || 'skip' : 'skip';
    const cronInputStr =
      triggerType === 'cron' && dto.cronInput !== undefined && dto.cronInput !== null
        ? typeof dto.cronInput === 'string'
          ? dto.cronInput
          : JSON.stringify(dto.cronInput)
        : null;

    await this.db.run(
      `
      INSERT INTO _flows (
        id, name, displayName, description, enabled, triggerType, eventTrigger,
        cronSchedule, cronTimezone, cronMissedPolicy, cronInput,
        maxConcurrentExecutions, definition, created, updated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      id,
      name,
      displayName,
      dto.description || '',
      dto.enabled !== undefined ? (dto.enabled ? 1 : 0) : 1,
      triggerType,
      eventTrigger,
      cronSchedule,
      cronTimezone,
      cronMissedPolicy,
      cronInputStr,
      dto.maxConcurrentExecutions ?? null,
      JSON.stringify(dto.definition),
      now,
      now
    );

    return (await this.getById(id))!;
  }

  public async update(idOrName: string, dto: UpdateFlowDto): Promise<{ current: FlowConfig; updated: FlowConfig }> {
    if (dto.definition !== undefined) FlowValidator.validate(dto.definition);
    if (dto.maxConcurrentExecutions !== undefined) FlowValidator.validateConcurrency(dto.maxConcurrentExecutions);

    const current = await this.getByIdOrName(idOrName);
    if (!current) {
      throw new NotFoundError(`Flow '${idOrName}' not found`);
    }

    let name = current.name;
    if (dto.name !== undefined) {
      if (typeof dto.name !== 'string' || !dto.name.trim()) {
        throw new AppError('Flow name cannot be blank', 400);
      }
      const nextName = dto.name.trim();
      if (nextName !== current.name) {
        if (this.isProduction?.()) {
          throw new ForbiddenError(
            `Cannot rename flow '${current.name}' while the application is in production mode. Update displayName or switch the application to development mode.`,
            { code: 'PRODUCTION_IMMUTABLE' }
          );
        }
        name = await this.resolveUniqueName(nextName, current.displayName, current.id);
      }
    }

    const displayName =
      dto.displayName !== undefined
        ? String(dto.displayName || '').trim() || name
        : current.displayName === current.name && name !== current.name
          ? name
          : current.displayName;

    const triggerType = dto.triggerType ?? current.triggerType;
    const rawEventTrigger = dto.eventTrigger !== undefined ? dto.eventTrigger : current.eventTrigger;
    const eventTrigger = triggerType === 'event' ? (rawEventTrigger ? rawEventTrigger.trim() : null) : null;
    const rawCron = dto.cronSchedule !== undefined ? dto.cronSchedule : current.cronSchedule ?? null;
    const cronSchedule = triggerType === 'cron' ? (rawCron ? rawCron.trim() : null) : null;
    const rawTz = dto.cronTimezone !== undefined ? dto.cronTimezone : current.cronTimezone ?? 'UTC';
    const cronTimezone = triggerType === 'cron' ? (rawTz ? rawTz.trim() : 'UTC') : 'UTC';
    const cronMissedPolicy =
      triggerType === 'cron' ? (dto.cronMissedPolicy ?? current.cronMissedPolicy ?? 'skip') : 'skip';

    let cronInputStr: string | null = null;
    if (triggerType === 'cron') {
      const nextInput = dto.cronInput !== undefined ? dto.cronInput : current.cronInput;
      if (nextInput !== undefined && nextInput !== null) {
        cronInputStr = typeof nextInput === 'string' ? nextInput : JSON.stringify(nextInput);
      }
    }

    FlowValidator.validateTrigger(triggerType, eventTrigger, cronSchedule, cronTimezone);

    const now = new Date().toISOString();
    await this.db.run(
      `
      UPDATE _flows SET
        name = ?, displayName = ?, description = ?, enabled = ?, triggerType = ?,
        eventTrigger = ?, cronSchedule = ?, cronTimezone = ?, cronMissedPolicy = ?, cronInput = ?,
        maxConcurrentExecutions = ?, definition = ?, updated = ?
      WHERE id = ?
    `,
      name,
      displayName,
      dto.description ?? current.description,
      (dto.enabled ?? current.enabled) ? 1 : 0,
      triggerType,
      eventTrigger,
      cronSchedule,
      cronTimezone,
      cronMissedPolicy,
      cronInputStr,
      dto.maxConcurrentExecutions !== undefined
        ? dto.maxConcurrentExecutions
        : current.maxConcurrentExecutions ?? null,
      JSON.stringify(dto.definition ?? current.definition),
      now,
      current.id
    );

    const updated = (await this.getById(current.id))!;
    return { current, updated };
  }

  public async deleteRow(flowId: string): Promise<void> {
    await this.db.run('DELETE FROM _flow_executions WHERE flowId = ?', flowId);
    await this.db.run('DELETE FROM _flows WHERE id = ?', flowId);
  }

  private async resolveUniqueName(
    explicitName: string | undefined,
    fallbackDisplayName: string,
    excludeId?: string
  ): Promise<string> {
    if (explicitName !== undefined && explicitName !== null && String(explicitName).trim() !== '') {
      const validated = validateResourceKey(explicitName, 'Flow name');
      const existing = await this.getByName(validated);
      if (existing && existing.id !== excludeId) {
        throw new ConflictError(`Flow with name '${validated}' already exists`);
      }
      return validated;
    }

    const base = slugifyResourceName(fallbackDisplayName, 'flow');
    let candidate = base;
    let suffix = 2;
    while (true) {
      const existing = await this.getByName(candidate);
      if (!existing || existing.id === excludeId) return candidate;
      candidate = `${base.slice(0, 58)}-${suffix++}`;
    }
  }

  public mapRowToConfig(row: any): FlowConfig {
    let cronInput: any = undefined;
    if (row.cronInput !== null && row.cronInput !== undefined) {
      try {
        cronInput = typeof row.cronInput === 'string' ? JSON.parse(row.cronInput) : row.cronInput;
      } catch {
        cronInput = row.cronInput;
      }
    }

    const canonicalName = String(row.name || '');
    const displayName = String(row.displayName || '').trim() || canonicalName;
    return {
      id: row.id,
      name: canonicalName,
      displayName,
      resourceId: formatResourceId(this.appName, 'flow', canonicalName),
      description: row.description || '',
      enabled: row.enabled === 1,
      triggerType: row.triggerType,
      eventTrigger: row.eventTrigger,
      cronSchedule: row.cronSchedule ?? null,
      cronTimezone: row.cronTimezone ?? null,
      cronMissedPolicy: row.cronMissedPolicy ?? null,
      cronInput,
      maxConcurrentExecutions:
        row.maxConcurrentExecutions !== null && row.maxConcurrentExecutions !== undefined
          ? Number(row.maxConcurrentExecutions)
          : null,
      definition: JSON.parse(row.definition),
      created: row.created,
      updated: row.updated,
    };
  }
}
