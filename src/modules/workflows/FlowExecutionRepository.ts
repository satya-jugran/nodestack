import type { DatabaseService } from '../datastore/database/DatabaseService';
import type { LogService } from '../observability/logger/LogService';
import type { FlowExecution, FlowStepTransitionEvent } from './flows/types';
import { AppError } from '../../kernel/errors/AppError';

export class FlowExecutionRepository {
  private logService?: LogService;

  constructor(private readonly db: DatabaseService, logService?: LogService) {
    this.logService = logService;
  }

  public setLogService(logService?: LogService): void {
    this.logService = logService;
  }

  public async getById(id: string): Promise<FlowExecution | null> {
    const row = await this.db.get<any>('SELECT * FROM _flow_executions WHERE id = ?', id);
    return row ? this.mapRowToExecution(row) : null;
  }

  public async getExecutions(options?: {
    flowId?: string;
    status?: string;
    page?: number;
    perPage?: number;
  }): Promise<{ items: FlowExecution[]; totalItems: number; page: number; perPage: number }> {
    const page = Math.max(1, options?.page || 1);
    const perPage = Math.max(1, Math.min(options?.perPage || 20, 100));
    const offset = (page - 1) * perPage;

    let whereClause = 'WHERE 1=1';
    const params: any[] = [];
    if (options?.flowId) {
      whereClause += ' AND flowId = ?';
      params.push(options.flowId);
    }
    if (options?.status && options.status !== 'all') {
      whereClause += ' AND status = ?';
      params.push(options.status);
    }

    const countRow = await this.db.get<any>(
      `SELECT COUNT(*) as total FROM _flow_executions ${whereClause}`,
      ...params
    );
    const baseSql = `SELECT * FROM _flow_executions ${whereClause} ORDER BY startedAt DESC, id DESC`;
    const paginatedSql = this.db.dialect.paginate(baseSql, perPage, offset);
    const rows = await this.db.all<any>(paginatedSql, ...params);

    return {
      items: (rows || []).map((r) => this.mapRowToExecution(r)),
      totalItems: countRow?.total || 0,
      page,
      perPage,
    };
  }

  public async countRunning(flowId: string): Promise<number> {
    const row = await this.db.get<any>(
      "SELECT COUNT(*) as count FROM _flow_executions WHERE flowId = ? AND status = 'running'",
      flowId
    );
    return Number(row?.count || 0);
  }

  public async countQueued(flowId: string): Promise<number> {
    const row = await this.db.get<any>(
      "SELECT COUNT(*) as count FROM _flow_executions WHERE flowId = ? AND status = 'queued'",
      flowId
    );
    return Number(row?.count || 0);
  }

  public async findActiveIds(flowId?: string): Promise<string[]> {
    const rows = flowId
      ? await this.db.all<any>(
          "SELECT id FROM _flow_executions WHERE flowId = ? AND status IN ('running', 'queued')",
          flowId
        )
      : await this.db.all<any>(
          "SELECT id FROM _flow_executions WHERE status IN ('running', 'queued')"
        );
    return (rows || []).map((r) => String(r.id));
  }

  public async findQueuedByFlow(flowId: string): Promise<FlowExecution[]> {
    const rows = await this.db.all<any>(
      "SELECT * FROM _flow_executions WHERE flowId = ? AND status = 'queued' ORDER BY queuedAt ASC, startedAt ASC",
      flowId
    );
    return (rows || []).map((r) => this.mapRowToExecution(r));
  }

  public async clearStaleClaimsForIds(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      const placeholders = ids.map(() => '?').join(',');
      await this.db.run(
        `UPDATE _flow_executions SET claimToken = NULL WHERE status IN ('running', 'queued') AND id IN (${placeholders})`,
        ...ids
      );
    } catch {
      // ignore
    }
  }

  public async findOrphanedRunning(excludeIds: readonly string[]): Promise<FlowExecution[]> {
    const rows =
      excludeIds.length > 0
        ? await this.db.all<any>(
            `SELECT * FROM _flow_executions WHERE status = 'running' AND id NOT IN (${excludeIds.map(() => '?').join(',')})`,
            ...excludeIds
          )
        : await this.db.all<any>("SELECT * FROM _flow_executions WHERE status = 'running'");
    return (rows || []).map((r) => this.mapRowToExecution(r));
  }

  public async findOrphanedQueued(excludeIds: readonly string[]): Promise<FlowExecution[]> {
    const rows =
      excludeIds.length > 0
        ? await this.db.all<any>(
            `SELECT * FROM _flow_executions WHERE status = 'queued' AND id NOT IN (${excludeIds.map(() => '?').join(',')}) ORDER BY queuedAt ASC, startedAt ASC`,
            ...excludeIds
          )
        : await this.db.all<any>(
            "SELECT * FROM _flow_executions WHERE status = 'queued' ORDER BY queuedAt ASC, startedAt ASC"
          );
    return (rows || []).map((r) => this.mapRowToExecution(r));
  }

  public async claimQueuedToRunning(
    executionId: string,
    startedAt: string,
    claimToken: string,
    preserveStartedAt = false
  ): Promise<boolean> {
    const sql = preserveStartedAt
      ? `UPDATE _flow_executions SET status = 'running', startedAt = COALESCE(startedAt, ?), claimToken = ? WHERE id = ? AND status = 'queued'`
      : `UPDATE _flow_executions SET status = 'running', startedAt = ?, claimToken = ? WHERE id = ? AND status = 'queued'`;
    const res = await this.db.run(sql, startedAt, claimToken, executionId);
    return Number(res.changes) > 0;
  }

  public async claimForQueuedResume(
    executionId: string,
    jobId: string,
    queuedAt: string
  ): Promise<boolean> {
    const res = await this.db.run(
      `
      UPDATE _flow_executions
      SET status = 'queued',
          claimToken = NULL,
          error = NULL,
          finishedAt = NULL,
          jobId = ?,
          queuedAt = ?
      WHERE id = ?
        AND (status = 'running' OR status = 'failed')
        AND (claimToken IS NULL OR claimToken = '')
    `,
      jobId,
      queuedAt,
      executionId
    );
    return Number(res.changes) > 0;
  }

  public async claimForDirectResume(executionId: string, claimToken: string): Promise<boolean> {
    const res = await this.db.run(
      `
      UPDATE _flow_executions
      SET claimToken = ?, status = 'running', finishedAt = NULL, error = NULL
      WHERE id = ?
        AND (claimToken IS NULL OR claimToken = '')
        AND (status = 'running' OR status = 'failed')
    `,
      claimToken,
      executionId
    );
    return Number(res.changes) > 0;
  }

  public async setJobId(executionId: string, jobId: string): Promise<void> {
    try {
      await this.db.run('UPDATE _flow_executions SET jobId = ? WHERE id = ?', jobId, executionId);
    } catch {
      // ignore
    }
  }

  public async releaseClaim(executionId: string, claimToken: string): Promise<void> {
    try {
      await this.db
        .prepare('UPDATE _flow_executions SET claimToken = NULL WHERE id = ? AND claimToken = ?')
        .run(executionId, claimToken);
    } catch (err: any) {
      console.warn(
        `[FlowExecutionRepository] Failed to release claim for execution '${executionId}': ${err.message}`
      );
    }
  }

  public async deleteExecutions(flowId?: string): Promise<void> {
    if (flowId) {
      await this.db.run('DELETE FROM _flow_executions WHERE flowId = ?', flowId);
    } else {
      await this.db.run('DELETE FROM _flow_executions');
    }
  }

  public async save(exec: FlowExecution, suppressedWrites?: ReadonlySet<string>): Promise<void> {
    try {
      if (suppressedWrites?.has(exec.id)) {
        return;
      }

      const cols = [
        'id',
        'flowId',
        'flowName',
        'status',
        'input',
        'output',
        'error',
        'errorName',
        'errorCode',
        'durationMs',
        'stepLogs',
        'actorId',
        'actor',
        'queuedAt',
        'jobId',
        'startedAt',
        'finishedAt',
        'checkpoint',
        'claimToken',
      ];
      const updateCols = cols.filter((c) => c !== 'id');
      const upsertSql = this.db.dialect.upsertSql('_flow_executions', cols, 'id', updateCols);

      if (exec.status !== 'aborted') {
        const existing = await this.db.get<any>(
          'SELECT status FROM _flow_executions WHERE id = ?',
          exec.id
        );
        if (existing && existing.status === 'aborted') return;
        if (!existing && exec.status !== 'running' && exec.status !== 'queued') return;
      }

      await this.db.run(
        upsertSql,
        exec.id,
        exec.flowId,
        exec.flowName,
        exec.status,
        exec.input !== undefined ? JSON.stringify(exec.input) : null,
        exec.output !== undefined ? JSON.stringify(exec.output) : null,
        exec.error || null,
        exec.errorName || null,
        exec.errorCode || null,
        exec.durationMs,
        JSON.stringify(exec.stepLogs),
        exec.actorId,
        exec.actor ? JSON.stringify(exec.actor) : null,
        exec.queuedAt || null,
        exec.jobId || null,
        exec.startedAt,
        exec.finishedAt || null,
        exec.checkpoint ? JSON.stringify(exec.checkpoint) : null,
        exec.claimToken ?? null
      );
    } catch (err: any) {
      console.warn(`[FlowExecutionRepository] Failed to persist execution log: ${err.message}`);
    }
  }

  public async persistCheckpoint(
    executionId: string,
    event: FlowStepTransitionEvent,
    claimToken?: string
  ): Promise<void> {
    try {
      const isTerminal = event.status !== 'running';
      const finishedAt = isTerminal ? new Date().toISOString() : null;
      const error =
        event.status === 'failed' ? event.stepLog?.error || 'Step execution failed' : null;
      const checkpoint = event.status === 'succeeded' ? null : event.checkpoint;

      const updateResult = await this.db.run(
        `
        UPDATE _flow_executions SET
          status = ?,
          stepLogs = ?,
          output = ?,
          error = COALESCE(?, error),
          durationMs = ?,
          finishedAt = COALESCE(?, finishedAt),
          checkpoint = ?
        WHERE id = ? AND status = 'running' AND (? IS NULL OR claimToken = ? OR claimToken IS NULL)
      `,
        event.status,
        JSON.stringify(event.stepLogs),
        event.payload !== undefined ? JSON.stringify(event.payload) : null,
        error,
        event.durationMs,
        finishedAt,
        checkpoint ? JSON.stringify(checkpoint) : null,
        executionId,
        claimToken || null,
        claimToken || null
      );

      if (Number(updateResult.changes) === 0) {
        const current = await this.db.get<any>(
          'SELECT status, error, claimToken FROM _flow_executions WHERE id = ?',
          executionId
        );
        if (current && (current.status === 'aborted' || current.status === 'cancelled')) {
          const cancelErr = new AppError(
            current.error || `Execution '${executionId}' was aborted`,
            499
          );
          (cancelErr as any).status = 'cancelled';
          throw cancelErr;
        }
        if (current && claimToken && current.claimToken && current.claimToken !== claimToken) {
          const supersededErr = new AppError(
            `Execution '${executionId}' has been claimed by another runner`,
            409
          );
          (supersededErr as any).status = 'superseded';
          throw supersededErr;
        }
      }

      if (isTerminal && this.logService) {
        const level =
          event.status === 'failed' ? 'error' : event.status === 'cancelled' ? 'warn' : 'info';
        this.logService.emit(
          {
            category: 'flows',
            stream: `flow:${executionId}`,
            level,
            message:
              event.status === 'failed'
                ? `Flow execution '${executionId}' failed at step '${event.stepLog?.step || 'unknown'}': ${error}`
                : `Flow execution '${executionId}' finished with status '${event.status}' in ${event.durationMs}ms`,
            duration: event.durationMs,
            data: {
              executionId,
              status: event.status,
              step: event.stepLog?.step,
              error,
            },
          },
          { skipConsole: true }
        );
      }
    } catch (err: any) {
      if (
        (err as any)?.status === 'cancelled' ||
        (err as any)?.statusCode === 499 ||
        (err as any)?.statusCode === 409
      ) {
        throw err;
      }
      console.error(
        `[FlowExecutionRepository] Failed to persist checkpoint for execution '${executionId}': ${err.message}`
      );
      try {
        await this.db.run(
          'UPDATE _flow_executions SET checkpoint = NULL, error = ? WHERE id = ?',
          `Checkpoint persistence failed: ${err.message}`,
          executionId
        );
      } catch {
        // ignore
      }
      throw new AppError(
        `Failed to persist checkpoint for execution '${executionId}': ${err.message}`,
        500
      );
    }
  }

  public mapRowToExecution(row: any): FlowExecution {
    return {
      id: row.id,
      flowId: row.flowId,
      flowName: row.flowName,
      status: row.status,
      input: row.input ? JSON.parse(row.input) : null,
      output: row.output ? JSON.parse(row.output) : null,
      error: row.error || undefined,
      errorName: row.errorName || undefined,
      errorCode: row.errorCode || undefined,
      durationMs: row.durationMs,
      stepLogs: row.stepLogs ? JSON.parse(row.stepLogs) : [],
      actorId: row.actorId,
      actor: row.actor ? JSON.parse(row.actor) : null,
      queuedAt: row.queuedAt || null,
      jobId: row.jobId || null,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      checkpoint: row.checkpoint ? JSON.parse(row.checkpoint) : null,
      claimToken: row.claimToken || null,
    };
  }
}
