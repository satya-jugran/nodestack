import type { DatabaseService } from '../datastore/database/DatabaseService';
import type { FunctionLog } from './functions/types';
import type { LogService } from '../observability/logger/LogService';
import { generateId } from '../../kernel/id';

export class FunctionLogRepository {
  private logService?: LogService;

  constructor(private readonly db: DatabaseService, logService?: LogService) {
    this.logService = logService;
  }

  public setLogService(logService?: LogService): void {
    this.logService = logService;
  }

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

    const countRow = await this.db.get<any>(
      `SELECT COUNT(*) as count FROM _function_logs ${whereClause}`,
      ...params
    );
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
      this.db.get<any>(
        'SELECT COUNT(*) as total, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) as active FROM _functions'
      ),
      this.db.get<any>(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as success,
          SUM(CASE WHEN status != 'success' THEN 1 ELSE 0 END) as failed
        FROM _function_logs
      `),
    ]);
    const totalExecutions = logs?.total || 0;
    const successExecutions = logs?.success || 0;
    const failedExecutions = logs?.failed || 0;
    const rate =
      totalExecutions > 0 ? `${((successExecutions / totalExecutions) * 100).toFixed(1)}%` : '100%';

    return {
      totalFunctions: fns?.total || 0,
      activeFunctions: fns?.active || 0,
      totalExecutions,
      successExecutions,
      failedExecutions,
      successRate: rate,
    };
  }

  public record(log: Omit<FunctionLog, 'id' | 'timestamp'>): void {
    try {
      const id = generateId('fnl');
      const now = new Date().toISOString();
      this.db
        .prepare(
          `
        INSERT INTO _function_logs (
          id, functionId, functionName, trigger, status, statusCode,
          durationMs, requestPayload, responsePayload, logs, error, actorId, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
        )
        .run(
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
        const msg =
          log.status === 'success'
            ? `Function '${log.functionName}' (${log.trigger}) completed in ${log.durationMs}ms`
            : `Function '${log.functionName}' (${log.trigger}) ${log.status}: ${log.error || 'Unknown error'}`;
        this.logService.emit(
          {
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
          },
          { skipConsole: true }
        );
      }
    } catch (err: any) {
      console.warn(`[FunctionLogRepository] Failed to record log: ${err.message}`);
    }
  }
}
