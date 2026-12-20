import * as crypto from 'crypto';
import chalk from 'chalk';
import { DatabaseService } from '../../datastore/database/DatabaseService';
import { ConfigService } from '../../../kernel/config/ConfigService';
import { LogRetentionService } from './LogRetentionService';
import { ScopedLogger } from './ScopedLogger';
import { getLogContext } from './LogContext';
import { generateId } from '../../../kernel/id';
import {
  LOG_LEVEL_WEIGHT,
  LogCategory,
  LogDurationOperator,
  LogEntry,
  LogEventInput,
  LogGroupSummary,
  LogHealthStats,
  LogHistogramBucket,
  LogLevel,
  LogLiveTailFilter,
  LogQueryOptions,
  LogQueryResult,
  LogQuerySource,
  LogRetentionPolicy,
  LogRetentionRunResult,
  StoredLogEntry,
  UpdateLogRetentionPolicyDto,
} from './types';

export {
  LogEntry,
  LogEventInput,
  LogLevel,
  LogCategory,
  LogDurationOperator,
  StoredLogEntry,
  LogQueryOptions,
  LogQueryResult,
  LogQuerySource,
  LogGroupSummary,
  LogHistogramBucket,
  LogRetentionPolicy,
  LogRetentionRunResult,
  LogHealthStats,
  LogLiveTailFilter,
};

interface BufferedLogItem {
  id: string;
  category: string;
  stream: string;
  level: LogLevel;
  message: string | null;
  traceId: string | null;
  requestId: string | null;
  appName: string | null;
  method: string;
  url: string;
  status: number;
  duration: number;
  ip: string | null;
  authId: string | null;
  authCollection: string | null;
  userAgent: string | null;
  data: string | null;
  parsedData: any;
  created: string;
}

interface TailSubscriber {
  id: string;
  filter: LogLiveTailFilter;
  listener: (entry: StoredLogEntry) => void;
}

const VALID_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error', 'fatal']);
const DURATION_OPERATORS: Record<string, { sql: string; op: LogDurationOperator }> = {
  gt: { sql: '>', op: 'gt' },
  '>': { sql: '>', op: 'gt' },
  gte: { sql: '>=', op: 'gte' },
  '>=': { sql: '>=', op: 'gte' },
  lt: { sql: '<', op: 'lt' },
  '<': { sql: '<', op: 'lt' },
  lte: { sql: '<=', op: 'lte' },
  '<=': { sql: '<=', op: 'lte' },
  eq: { sql: '=', op: 'eq' },
  '=': { sql: '=', op: 'eq' },
  '==': { sql: '=', op: 'eq' },
  neq: { sql: '!=', op: 'neq' },
  '!=': { sql: '!=', op: 'neq' },
  '<>': { sql: '!=', op: 'neq' },
};

function parseDurationFilter(
  durationOp?: string,
  durationMs?: number
): { sql: string; op: LogDurationOperator; value: number } | null {
  if (durationMs === undefined || durationMs === null) return null;
  const num = Number(durationMs);
  if (!Number.isFinite(num) || num < 0) return null;
  const key = typeof durationOp === 'string' && durationOp.trim() ? durationOp.trim().toLowerCase() : 'gte';
  const mapped = DURATION_OPERATORS[key];
  if (!mapped) return null;
  return { sql: mapped.sql, op: mapped.op, value: num };
}

const REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'tokenkey',
  'secret',
  'apikey',
  'token',
  'authorization',
  'cookie',
  'set-cookie',
]);

const SENSITIVE_URL_PARAMS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'auth',
  'authorization',
  'apikey',
  'api_key',
  'secret',
  'client_secret',
  'password',
  'jwt',
  'session',
  'sessionid',
]);

export function redactUrlCredentials(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;
  const hashIdx = rawUrl.indexOf('#', qIdx);
  const base = rawUrl.slice(0, qIdx);
  const query = hashIdx === -1 ? rawUrl.slice(qIdx + 1) : rawUrl.slice(qIdx + 1, hashIdx);
  const hash = hashIdx === -1 ? '' : rawUrl.slice(hashIdx);
  if (!query) return rawUrl;

  const redactedParts = query.split('&').map((part) => {
    if (!part) return part;
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) return part;
    const rawKey = part.slice(0, eqIdx);
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {}
    if (SENSITIVE_URL_PARAMS.has(decodedKey.trim().toLowerCase())) {
      return `${rawKey}=[REDACTED]`;
    }
    return part;
  });

  return `${base}?${redactedParts.join('&')}${hash}`;
}

const MAX_MESSAGE_LENGTH = 4096;
const MAX_DATA_LENGTH = 16384;

export interface LogServiceOptions {
  config?: ConfigService;
  appName?: string;
  retentionService?: LogRetentionService;
  hardBufferLimit?: number;
  enableAutoRetention?: boolean;
}

export class LogService {
  private buffer: BufferedLogItem[] = [];
  private flushTimer?: NodeJS.Timeout;
  private readonly maxBufferSize = 50;
  private readonly hardBufferLimit: number;
  private activeFlush?: Promise<void>;
  private tailSubscribers = new Map<string, TailSubscriber>();
  private retentionService?: LogRetentionService;
  private droppedCount = 0;
  private sampledOutCount = 0;
  private truncatedCount = 0;
  private appName?: string;

  constructor(private db: DatabaseService, options: LogServiceOptions = {}) {
    this.hardBufferLimit = Math.max(100, options.hardBufferLimit ?? 5000);
    this.appName = options.appName;

    if (options.retentionService) {
      this.retentionService = options.retentionService;
    } else if (options.config || options.enableAutoRetention) {
      this.retentionService = new LogRetentionService(db, {
        config: options.config,
        appName: options.appName,
        autoStart: options.enableAutoRetention !== false,
        onBeforeSweep: () => this.flush(),
      });
    }

    this.flushTimer = setInterval(() => {
      try {
        const res = this.flush();
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      } catch {}
    }, 250);
    if (this.flushTimer.unref) {
      this.flushTimer.unref();
    }
  }

  public async init(force = false): Promise<void> {
    if (this.retentionService) {
      await this.retentionService.init(force);
    }
  }

  public getRetentionService(): LogRetentionService | undefined {
    return this.retentionService;
  }

  public setRetentionService(service: LogRetentionService): void {
    this.retentionService = service;
  }

  public child(category: LogCategory, stream: string = 'default', traceId?: string): ScopedLogger {
    return new ScopedLogger(this, category, stream, traceId);
  }

  public logRequest(entry: LogEntry, options: { skipConsole?: boolean } = {}): void {
    const inferredLevel: LogLevel =
      entry.level ||
      (entry.status >= 500 ? 'error' : entry.status >= 400 ? 'warn' : 'info');

    // Prevent self-logging recursion on noisy ingestion/tailing calls unless they error
    const cleanUrl = (entry.url || '').split('?')[0];
    if (
      entry.status < 400 &&
      (cleanUrl.endsWith('/logs/ingest') || cleanUrl.endsWith('/logs/tail'))
    ) {
      return;
    }

    const safeUrl = redactUrlCredentials(entry.url || '');

    this.emit(
      {
        id: entry.id,
        category: entry.category || 'http',
        stream: entry.stream || 'api',
        level: inferredLevel,
        message: entry.message || `${entry.method} ${safeUrl} -> ${entry.status} (${Number(entry.duration || 0).toFixed(1)}ms)`,
        traceId: entry.traceId,
        requestId: entry.requestId,
        appName: entry.appName,
        method: entry.method,
        url: safeUrl,
        status: entry.status,
        duration: entry.duration,
        ip: entry.ip,
        authId: entry.authId,
        authCollection: entry.authCollection,
        userAgent: entry.userAgent,
        data: entry.data,
        created: entry.created,
      },
      options
    );
  }

  public emit(entry: LogEventInput, options: { skipConsole?: boolean; skipTail?: boolean } = {}): boolean {
    try {
      const ctx = getLogContext();
      const category = String(entry.category || 'system').trim().toLowerCase() || 'system';
      const stream = String(entry.stream || category).trim() || category;
      const level: LogLevel = VALID_LEVELS.has(entry.level as LogLevel) ? (entry.level as LogLevel) : 'info';

      // Policy gate (min level, category enabled, sampling)
      if (this.retentionService) {
        const decision = this.retentionService.shouldAccept(category, level);
        if (!decision.accepted) {
          if (decision.reason === 'sampled') {
            this.sampledOutCount++;
          }
          return false;
        }
      }

      // Buffer backpressure protection (shed debug/info before warn/error/fatal)
      if (this.buffer.length >= this.hardBufferLimit) {
        const incomingWeight = LOG_LEVEL_WEIGHT[level];
        if (incomingWeight <= LOG_LEVEL_WEIGHT.info) {
          this.droppedCount++;
          return false;
        }
        const evictIdx = this.buffer.findIndex((b) => LOG_LEVEL_WEIGHT[b.level] <= LOG_LEVEL_WEIGHT.info);
        if (evictIdx >= 0) {
          this.buffer.splice(evictIdx, 1);
          this.droppedCount++;
        } else {
          this.droppedCount++;
          return false;
        }
      }

      const id = entry.id || generateId('log');
      const now = entry.created || new Date().toISOString();

      let message = entry.message !== undefined && entry.message !== null ? String(entry.message) : null;
      if (message && message.length > MAX_MESSAGE_LENGTH) {
        message = `${message.slice(0, MAX_MESSAGE_LENGTH - 15)}...[truncated]`;
        this.truncatedCount++;
      }

      const { serializedData, parsedData, wasTruncated } = this.serializeData(entry.data);
      if (wasTruncated) {
        this.truncatedCount++;
      }

      const safeUrl = entry.url ? redactUrlCredentials(entry.url) : '';

      const item: BufferedLogItem = {
        id,
        category,
        stream,
        level,
        message,
        traceId: entry.traceId || ctx?.traceId || null,
        requestId: entry.requestId || ctx?.requestId || null,
        appName: entry.appName || ctx?.appName || this.appName || null,
        method: entry.method ?? '',
        url: safeUrl,
        status: Number.isFinite(entry.status) ? Number(entry.status) : 0,
        duration: Number.isFinite(entry.duration) ? Number(entry.duration) : 0,
        ip: entry.ip || null,
        authId: entry.authId || ctx?.actorId || null,
        authCollection: entry.authCollection || ctx?.actorCollection || null,
        userAgent: entry.userAgent || null,
        data: serializedData,
        parsedData,
        created: now,
      };

      this.buffer.push(item);

      if (!options.skipTail && this.tailSubscribers.size > 0) {
        this.notifyTailSubscribers({
          id: item.id,
          category: item.category,
          stream: item.stream,
          level: item.level,
          message: item.message,
          traceId: item.traceId,
          requestId: item.requestId,
          appName: item.appName,
          method: item.method,
          url: item.url,
          status: item.status,
          duration: item.duration,
          ip: item.ip,
          authId: item.authId,
          authCollection: item.authCollection,
          userAgent: item.userAgent,
          data: item.parsedData,
          created: item.created,
          source: 'hot',
          archivedAt: null,
        });
      }

      if (this.buffer.length >= this.maxBufferSize) {
        this.flush().catch(() => {});
      }

      if (!options.skipConsole && category === 'http') {
        this.printToConsole({
          method: item.method,
          url: item.url,
          status: item.status,
          duration: item.duration,
        });
      }
      return true;
    } catch {
      // Don't let log write errors break application flow
      return false;
    }
  }

  public async flush(): Promise<void> {
    while (this.activeFlush) {
      try {
        await this.activeFlush;
      } catch {
        // ignore
      }
    }

    if (this.buffer.length === 0) return;
    const items = [...this.buffer];
    this.buffer = [];

    let flushTask!: Promise<void>;
    flushTask = (async () => {
      try {
        await this.db.transaction(async (tx) => {
          const stmt = tx.prepare(`
            INSERT INTO _logs (
              id, category, stream, level, message, traceId, requestId, appName,
              method, url, status, duration, ip, authId, authCollection, userAgent, data, created
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const item of items) {
            await stmt.run(
              item.id,
              item.category,
              item.stream,
              item.level,
              item.message,
              item.traceId,
              item.requestId,
              item.appName,
              item.method,
              item.url,
              item.status,
              item.duration,
              item.ip,
              item.authId,
              item.authCollection,
              item.userAgent,
              item.data,
              item.created
            );
          }
        });
      } catch {
        // Don't let log write errors break request flow
      } finally {
        if (this.activeFlush === flushTask) {
          this.activeFlush = undefined;
        }
      }
    })();

    this.activeFlush = flushTask;
    await flushTask;
  }

  public async getLogs(page = 1, perPage = 50): Promise<LogQueryResult> {
    return await this.queryLogs({ page, perPage, source: 'hot' });
  }

  public async queryLogs(options: LogQueryOptions = {}): Promise<LogQueryResult> {
    await this.flush();
    const page = Math.max(1, Number(options.page) || 1);
    const perPage = Math.min(200, Math.max(1, Number(options.perPage) || 50));
    const offset = (page - 1) * perPage;
    const source = options.source || 'hot';

    const { whereSql, params } = this.buildWhereClause(options);

    if (source === 'archive') {
      const baseSql = `SELECT *, 'archive' as logSource FROM _logs_archive ${whereSql} ORDER BY created DESC`;
      const paginatedSql = this.db.dialect.paginate(baseSql, perPage, offset);
      const [totalRow, items] = await Promise.all([
        this.db.get<{ count: number }>(`SELECT COUNT(*) as count FROM _logs_archive ${whereSql}`, ...params),
        this.db.all<any>(paginatedSql, ...params),
      ]);
      const totalCount = Number(totalRow?.count || 0);
      return {
        items: (items || []).map((r) => this.mapDbRow(r, 'archive')),
        totalItems: totalCount,
        totalPages: Math.ceil(totalCount / perPage),
        page,
        perPage,
      };
    }

    if (source === 'both') {
      const unionSql = `
        SELECT id, category, stream, level, message, traceId, requestId, appName,
               method, url, status, duration, ip, authId, authCollection, userAgent, data, created,
               NULL as archivedAt, 'hot' as logSource
        FROM _logs ${whereSql}
        UNION ALL
        SELECT id, category, stream, level, message, traceId, requestId, appName,
               method, url, status, duration, ip, authId, authCollection, userAgent, data, created,
               archivedAt, 'archive' as logSource
        FROM _logs_archive ${whereSql}
      `;
      const allParams = [...params, ...params];
      const paginatedSql = this.db.dialect.paginate(
        `SELECT * FROM (${unionSql}) combined_logs ORDER BY created DESC`,
        perPage,
        offset
      );
      const [hotCountRow, archCountRow, items] = await Promise.all([
        this.db.get<{ count: number }>(`SELECT COUNT(*) as count FROM _logs ${whereSql}`, ...params),
        this.db.get<{ count: number }>(`SELECT COUNT(*) as count FROM _logs_archive ${whereSql}`, ...params),
        this.db.all<any>(paginatedSql, ...allParams),
      ]);
      const totalCount = Number(hotCountRow?.count || 0) + Number(archCountRow?.count || 0);
      return {
        items: (items || []).map((r) => this.mapDbRow(r, r.logSource === 'archive' ? 'archive' : 'hot')),
        totalItems: totalCount,
        totalPages: Math.ceil(totalCount / perPage),
        page,
        perPage,
      };
    }

    const baseSql = `SELECT * FROM _logs ${whereSql} ORDER BY created DESC`;
    const paginatedSql = this.db.dialect.paginate(baseSql, perPage, offset);
    const [totalRow, items] = await Promise.all([
      this.db.get<{ count: number }>(`SELECT COUNT(*) as count FROM _logs ${whereSql}`, ...params),
      this.db.all<any>(paginatedSql, ...params),
    ]);

    const totalCount = Number(totalRow?.count || 0);
    return {
      items: (items || []).map((r) => this.mapDbRow(r, 'hot')),
      totalItems: totalCount,
      totalPages: Math.ceil(totalCount / perPage),
      page,
      perPage,
    };
  }

  public async getLogGroups(options: { from?: string; to?: string; source?: 'hot' | 'archive' | 'both' } = {}): Promise<LogGroupSummary[]> {
    await this.flush();
    const whereClauses: string[] = [];
    const params: any[] = [];
    if (options.from) {
      whereClauses.push('created >= ?');
      params.push(options.from);
    }
    if (options.to) {
      whereClauses.push('created <= ?');
      params.push(options.to);
    }
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const source = options.source || 'hot';

    const queryTable = async (table: '_logs' | '_logs_archive', p: any[]) => {
      return await this.db.all<{
        category: string;
        stream: string;
        cnt: number;
        errCnt: number;
        lastSeen: string;
      }>(
        `SELECT
           COALESCE(category, 'http') as category,
           COALESCE(stream, 'http') as stream,
           COUNT(*) as cnt,
           SUM(CASE WHEN level IN ('error', 'fatal') OR status >= 500 THEN 1 ELSE 0 END) as errCnt,
           MAX(created) as lastSeen
         FROM ${table}
         ${whereSql}
         GROUP BY category, stream`,
        ...p
      );
    };

    const rows: any[] = [];
    if (source === 'hot' || source === 'both') {
      rows.push(...((await queryTable('_logs', params)) || []));
    }
    if (source === 'archive' || source === 'both') {
      rows.push(...((await queryTable('_logs_archive', params)) || []));
    }

    const groupMap = new Map<string, LogGroupSummary>();
    for (const r of rows) {
      const cat = String(r.category || 'http');
      const stream = String(r.stream || cat);
      const cnt = Number(r.cnt || 0);
      const errCnt = Number(r.errCnt || 0);
      const lastSeen = String(r.lastSeen || '');

      let group = groupMap.get(cat);
      if (!group) {
        group = { category: cat, count: 0, errorCount: 0, lastSeen: '', streams: [] };
        groupMap.set(cat, group);
      }
      group.count += cnt;
      group.errorCount += errCnt;
      if (!group.lastSeen || lastSeen > group.lastSeen) {
        group.lastSeen = lastSeen;
      }

      const existingStream = group.streams.find((s) => s.stream === stream);
      if (existingStream) {
        existingStream.count += cnt;
        existingStream.errorCount += errCnt;
        if (!existingStream.lastSeen || lastSeen > existingStream.lastSeen) {
          existingStream.lastSeen = lastSeen;
        }
      } else {
        group.streams.push({ stream, count: cnt, errorCount: errCnt, lastSeen });
      }
    }

    return Array.from(groupMap.values())
      .map((g) => ({
        ...g,
        streams: g.streams.sort((a, b) => b.count - a.count),
      }))
      .sort((a, b) => b.count - a.count);
  }

  public async getHistogram(options: LogQueryOptions & { buckets?: number } = {}): Promise<LogHistogramBucket[]> {
    await this.flush();
    const bucketCount = Math.max(6, Math.min(60, Number(options.buckets) || 24));
    const source = options.source || 'hot';

    let toMs = options.to ? Date.parse(options.to) : NaN;
    let fromMs = options.from ? Date.parse(options.from) : NaN;

    // For "All Time" (when from/to are omitted), derive actual min..max log bounds
    if (!Number.isFinite(fromMs) && !Number.isFinite(toMs)) {
      const { whereSql: baseWhereSql, params: baseParams } = this.buildWhereClause({
        ...options,
        from: undefined,
        to: undefined,
      });
      const bounds: Array<{ minTs: string | null; maxTs: string | null }> = [];
      if (source === 'hot' || source === 'both') {
        const row = await this.db.get<{ minTs: string | null; maxTs: string | null }>(
          `SELECT MIN(created) as minTs, MAX(created) as maxTs FROM _logs ${baseWhereSql}`,
          ...baseParams
        );
        if (row) bounds.push(row);
      }
      if (source === 'archive' || source === 'both') {
        const row = await this.db.get<{ minTs: string | null; maxTs: string | null }>(
          `SELECT MIN(created) as minTs, MAX(created) as maxTs FROM _logs_archive ${baseWhereSql}`,
          ...baseParams
        );
        if (row) bounds.push(row);
      }

      const validMins = bounds.map((b) => (b.minTs ? Date.parse(b.minTs) : NaN)).filter(Number.isFinite);
      const validMaxs = bounds.map((b) => (b.maxTs ? Date.parse(b.maxTs) : NaN)).filter(Number.isFinite);
      if (validMins.length > 0 && validMaxs.length > 0) {
        fromMs = Math.min(...validMins);
        toMs = Math.max(...validMaxs);
        if (toMs - fromMs < 60000) {
          fromMs = toMs - 60000;
        }
      }
    }

    const safeTo = Number.isFinite(toMs) ? toMs : Date.now();
    const safeFrom = Number.isFinite(fromMs) && fromMs < safeTo ? fromMs : safeTo - 24 * 60 * 60 * 1000;
    const spanMs = Math.max(60000, safeTo - safeFrom);
    const stepMs = spanMs / bucketCount;

    const buckets: LogHistogramBucket[] = [];
    for (let i = 0; i < bucketCount; i++) {
      const ts = new Date(safeFrom + i * stepMs);
      const iso = ts.toISOString();
      const label = spanMs <= 48 * 3600 * 1000 ? iso.slice(11, 16) : iso.slice(5, 10);
      buckets.push({
        timestamp: iso,
        label,
        debug: 0,
        info: 0,
        warn: 0,
        error: 0,
        fatal: 0,
        total: 0,
      });
    }

    const scopedOpts: LogQueryOptions = {
      ...options,
      from: new Date(safeFrom).toISOString(),
      to: new Date(safeTo).toISOString(),
    };
    const { whereSql, params } = this.buildWhereClause(scopedOpts);

    const fetchRows = async (table: '_logs' | '_logs_archive') => {
      return await this.db.all<{ created: string; level: string }>(
        `SELECT created, level FROM ${table} ${whereSql}`,
        ...params
      );
    };

    const allRows: Array<{ created: string; level: string }> = [];
    if (source === 'hot' || source === 'both') {
      allRows.push(...((await fetchRows('_logs')) || []));
    }
    if (source === 'archive' || source === 'both') {
      allRows.push(...((await fetchRows('_logs_archive')) || []));
    }

    for (const r of allRows) {
      const t = Date.parse(r.created);
      if (!Number.isFinite(t)) continue;
      let idx = Math.floor((t - safeFrom) / stepMs);
      if (idx < 0) idx = 0;
      if (idx >= bucketCount) idx = bucketCount - 1;
      const lvl = (VALID_LEVELS.has(r.level as LogLevel) ? r.level : 'info') as LogLevel;
      buckets[idx][lvl]++;
      buckets[idx].total++;
    }

    return buckets;
  }

  public async getHealthStats(): Promise<LogHealthStats> {
    await this.flush();
    const [hotRow, archRow] = await Promise.all([
      this.db.get<{ count: number }>('SELECT COUNT(*) as count FROM _logs'),
      this.db.get<{ count: number }>('SELECT COUNT(*) as count FROM _logs_archive').catch(() => ({ count: 0 })),
    ]);
    const sweepInfo = this.retentionService?.getLastSweepInfo() || { lastSweepAt: null, lastSweepResult: null };

    return {
      hotCount: Number(hotRow?.count || 0),
      archiveCount: Number(archRow?.count || 0),
      bufferSize: this.buffer.length,
      hardBufferLimit: this.hardBufferLimit,
      droppedCount: this.droppedCount,
      sampledOutCount: this.sampledOutCount,
      truncatedCount: this.truncatedCount,
      lastSweepAt: sweepInfo.lastSweepAt,
      lastSweepResult: sweepInfo.lastSweepResult,
    };
  }

  public async getPolicies(): Promise<LogRetentionPolicy[]> {
    if (!this.retentionService) {
      this.retentionService = new LogRetentionService(this.db, {
        appName: this.appName,
        autoStart: false,
        onBeforeSweep: () => this.flush(),
      });
    }
    return await this.retentionService.getPolicies();
  }

  public async upsertPolicy(dto: UpdateLogRetentionPolicyDto): Promise<LogRetentionPolicy> {
    if (!this.retentionService) {
      this.retentionService = new LogRetentionService(this.db, {
        appName: this.appName,
        autoStart: false,
        onBeforeSweep: () => this.flush(),
      });
    }
    return await this.retentionService.upsertPolicy(dto);
  }

  public async runRetentionSweep(): Promise<LogRetentionRunResult> {
    if (!this.retentionService) {
      this.retentionService = new LogRetentionService(this.db, {
        appName: this.appName,
        autoStart: false,
        onBeforeSweep: () => this.flush(),
      });
    }
    return await this.retentionService.runMaintenanceSweep();
  }

  public subscribeTail(filter: LogLiveTailFilter, listener: (entry: StoredLogEntry) => void): () => void {
    const id = generateId('cli');
    this.tailSubscribers.set(id, { id, filter: { ...filter }, listener });
    return () => {
      this.tailSubscribers.delete(id);
    };
  }

  public async pruneLogs(olderThanDays: number, target: 'hot' | 'archive' | 'both' = 'hot'): Promise<number> {
    const days = Number(olderThanDays);
    if (!Number.isFinite(days) || days < 0) {
      throw new Error('Invalid olderThanDays parameter: must be a non-negative finite number');
    }
    await this.flush();
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    let totalDeleted = 0;

    if (target === 'hot' || target === 'both') {
      const result = await this.db.prepare('DELETE FROM _logs WHERE created < ?').run(cutoff);
      totalDeleted += Number(result.changes || 0);
    }
    if (target === 'archive' || target === 'both') {
      const result = await this.db.prepare('DELETE FROM _logs_archive WHERE created < ?').run(cutoff);
      totalDeleted += Number(result.changes || 0);
    }
    return totalDeleted;
  }

  public async clearLogs(olderThanDays?: number, target: 'hot' | 'archive' | 'both' = 'hot'): Promise<number> {
    await this.flush();
    if (olderThanDays !== undefined && olderThanDays !== null) {
      return await this.pruneLogs(olderThanDays, target);
    }

    let totalDeleted = 0;
    if (target === 'hot' || target === 'both') {
      this.buffer = [];
      const result = await this.db.prepare('DELETE FROM _logs').run();
      totalDeleted += Number(result.changes || 0);
    }
    if (target === 'archive' || target === 'both') {
      const result = await this.db.prepare('DELETE FROM _logs_archive').run();
      totalDeleted += Number(result.changes || 0);
    }
    return totalDeleted;
  }

  public async dispose(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.tailSubscribers.clear();
    if (this.retentionService) {
      try {
        await this.retentionService.dispose();
      } catch {
        // ignore
      }
    }
    while (this.buffer.length > 0 || this.activeFlush) {
      try {
        await this.flush();
      } catch {
        break;
      }
    }
  }

  private buildWhereClause(options: LogQueryOptions): { whereSql: string; params: any[] } {
    const clauses: string[] = [];
    const params: any[] = [];

    if (options.category && options.category !== 'all') {
      const cats = options.category.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (cats.length === 1) {
        clauses.push('category = ?');
        params.push(cats[0]);
      } else if (cats.length > 1) {
        clauses.push(`category IN (${cats.map(() => '?').join(', ')})`);
        params.push(...cats);
      }
    }

    if (options.stream && options.stream !== 'all') {
      clauses.push('stream = ?');
      params.push(options.stream.trim());
    }

    if (options.level && options.level !== 'all') {
      const lvls = options.level
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((l) => VALID_LEVELS.has(l as LogLevel));
      if (lvls.length === 1) {
        clauses.push('level = ?');
        params.push(lvls[0]);
      } else if (lvls.length > 1) {
        clauses.push(`level IN (${lvls.map(() => '?').join(', ')})`);
        params.push(...lvls);
      }
    }

    if (options.traceId && options.traceId.trim()) {
      clauses.push('traceId = ?');
      params.push(options.traceId.trim());
    }

    if (options.actorId && options.actorId.trim()) {
      clauses.push('authId = ?');
      params.push(options.actorId.trim());
    }

    if (options.from) {
      clauses.push('created >= ?');
      params.push(options.from);
    }

    if (options.to) {
      clauses.push('created <= ?');
      params.push(options.to);
    }

    if (options.statusMin !== undefined && Number.isFinite(Number(options.statusMin))) {
      clauses.push('status >= ?');
      params.push(Number(options.statusMin));
    }

    if (options.statusMax !== undefined && Number.isFinite(Number(options.statusMax))) {
      clauses.push('status <= ?');
      params.push(Number(options.statusMax));
    }

    const durFilter = parseDurationFilter(options.durationOp, options.durationMs);
    if (durFilter) {
      clauses.push(`duration ${durFilter.sql} ?`);
      params.push(durFilter.value);
    }

    if (options.search && options.search.trim()) {
      const term = `%${options.search.trim()}%`;
      clauses.push('(message LIKE ? OR url LIKE ? OR stream LIKE ? OR traceId LIKE ? OR data LIKE ?)');
      params.push(term, term, term, term, term);
    }

    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  private mapDbRow(row: any, source: 'hot' | 'archive'): StoredLogEntry {
    let parsedData: any = null;
    if (row.data) {
      if (typeof row.data === 'string') {
        try {
          parsedData = JSON.parse(row.data);
        } catch {
          parsedData = row.data;
        }
      } else {
        parsedData = row.data;
      }
    }

    return {
      id: row.id,
      category: row.category || 'http',
      stream: row.stream || row.category || 'http',
      level: (VALID_LEVELS.has(row.level) ? row.level : 'info') as LogLevel,
      message: row.message ?? null,
      traceId: row.traceId ?? null,
      requestId: row.requestId ?? null,
      appName: row.appName ?? null,
      method: row.method ?? '',
      url: row.url ?? '',
      status: Number(row.status ?? 0),
      duration: Number(row.duration ?? 0),
      ip: row.ip ?? null,
      authId: row.authId ?? null,
      authCollection: row.authCollection ?? null,
      userAgent: row.userAgent ?? null,
      data: parsedData,
      created: row.created,
      source,
      archivedAt: row.archivedAt ?? null,
    };
  }

  private serializeData(raw: any): { serializedData: string | null; parsedData: any; wasTruncated: boolean } {
    if (raw === undefined || raw === null) {
      return { serializedData: null, parsedData: null, wasTruncated: false };
    }

    try {
      const json = JSON.stringify(raw, (key, value) => {
        if (key && REDACTED_KEYS.has(key.toLowerCase())) {
          return '[REDACTED]';
        }
        if (typeof value === 'bigint') {
          return value.toString();
        }
        return value;
      });

      if (json.length > MAX_DATA_LENGTH) {
        const preview = json.slice(0, MAX_DATA_LENGTH - 120);
        const truncatedObj = {
          _truncated: true,
          originalBytes: json.length,
          preview,
        };
        return {
          serializedData: JSON.stringify(truncatedObj),
          parsedData: truncatedObj,
          wasTruncated: true,
        };
      }

      return {
        serializedData: json,
        parsedData: JSON.parse(json),
        wasTruncated: false,
      };
    } catch {
      return { serializedData: null, parsedData: null, wasTruncated: false };
    }
  }

  private notifyTailSubscribers(entry: StoredLogEntry): void {
    for (const sub of this.tailSubscribers.values()) {
      try {
        if (!this.matchesTailFilter(entry, sub.filter)) continue;
        sub.listener(entry);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private matchesTailFilter(entry: StoredLogEntry, filter: LogLiveTailFilter): boolean {
    if (filter.category && filter.category !== 'all') {
      const cats = filter.category.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (cats.length > 0 && !cats.includes(entry.category.toLowerCase())) return false;
    }
    if (filter.stream && filter.stream !== 'all') {
      if (entry.stream !== filter.stream) return false;
    }
    if (filter.level && filter.level !== 'all') {
      const lvls = filter.level.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (lvls.length > 0 && !lvls.includes(entry.level)) return false;
    }
    if (filter.traceId && entry.traceId !== filter.traceId) {
      return false;
    }
    const durFilter = parseDurationFilter(filter.durationOp, filter.durationMs);
    if (durFilter) {
      const d = Number(entry.duration ?? 0);
      if (durFilter.op === 'gt' && !(d > durFilter.value)) return false;
      if (durFilter.op === 'gte' && !(d >= durFilter.value)) return false;
      if (durFilter.op === 'lt' && !(d < durFilter.value)) return false;
      if (durFilter.op === 'lte' && !(d <= durFilter.value)) return false;
      if (durFilter.op === 'eq' && !(d === durFilter.value)) return false;
      if (durFilter.op === 'neq' && !(d !== durFilter.value)) return false;
    }
    if (filter.search && filter.search.trim()) {
      const q = filter.search.trim().toLowerCase();
      const haystack = `${entry.message || ''} ${entry.url || ''} ${entry.stream || ''} ${entry.traceId || ''} ${entry.data ? JSON.stringify(entry.data) : ''}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  }

  private printToConsole(entry: Pick<LogEntry, 'method' | 'url' | 'status' | 'duration'>): void {
    // Avoid logging static asset requests to reduce console noise
    if (entry.url.startsWith('/_/') && !entry.url.includes('/api/')) {
      return;
    }

    let statusColor = chalk.green;
    if (entry.status >= 500) statusColor = chalk.red;
    else if (entry.status >= 400) statusColor = chalk.yellow;
    else if (entry.status >= 300) statusColor = chalk.cyan;

    const method = chalk.bold((entry.method || '').padEnd(6));
    const status = statusColor(String(entry.status || 0).padEnd(4));
    const duration = chalk.gray(`${Number(entry.duration || 0).toFixed(1)}ms`.padStart(8));
    const url = chalk.white(entry.url || '');

    console.log(`${method} ${status} ${duration} ${url}`);
  }
}
