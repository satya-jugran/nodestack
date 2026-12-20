import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { TOKENS } from '../../../kernel/di/Tokens';
import {
  LogLevel,
  LogQueryOptions,
  LogQuerySource,
  LogService,
} from '../../../modules/observability/logger/LogService';
import { ConfigService } from '../../../kernel/config/ConfigService';

const VALID_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error', 'fatal']);
const MAX_INGEST_BATCH_SIZE = 100;

export class LogController extends BaseController {
  constructor(
    private logService: LogService,
    private config?: ConfigService
  ) {
    super();
  }

  private getLogsService(req: FastifyRequest): LogService {
    return this.resolveTenantService(req, TOKENS.LogService, this.logService, 'logs');
  }

  public async getLogs(
    req: FastifyRequest<{
      Querystring: {
        page?: number;
        perPage?: number;
        category?: string;
        stream?: string;
        level?: string;
        traceId?: string;
        actorId?: string;
        search?: string;
        from?: string;
        to?: string;
        source?: LogQuerySource;
        statusMin?: number;
        statusMax?: number;
        durationOp?: string;
        durationMs?: number | string;
      };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const logs = this.getLogsService(req);
    const q = req.query || {};
    const page = Math.max(1, Number(q.page) || 1);
    const perPage = Math.min(200, Math.max(1, Number(q.perPage) || 50));
    const parsedDurationMs =
      q.durationMs !== undefined && String(q.durationMs).trim() !== '' && Number.isFinite(Number(q.durationMs))
        ? Number(q.durationMs)
        : undefined;

    const hasFilters = Boolean(
      q.category ||
        q.stream ||
        q.level ||
        q.traceId ||
        q.actorId ||
        q.search ||
        q.from ||
        q.to ||
        (q.source && q.source !== 'hot') ||
        q.statusMin !== undefined ||
        q.statusMax !== undefined ||
        parsedDurationMs !== undefined
    );

    if (!hasFilters) {
      const result = await logs.getLogs(page, perPage);
      this.ok(reply, result);
      return;
    }

    const queryOpts: LogQueryOptions = {
      page,
      perPage,
      category: q.category,
      stream: q.stream,
      level: q.level,
      traceId: q.traceId,
      actorId: q.actorId,
      search: q.search,
      from: q.from,
      to: q.to,
      source: q.source === 'archive' || q.source === 'both' ? q.source : 'hot',
      statusMin: q.statusMin !== undefined ? Number(q.statusMin) : undefined,
      statusMax: q.statusMax !== undefined ? Number(q.statusMax) : undefined,
      durationOp: q.durationOp,
      durationMs: parsedDurationMs,
    };

    const result = await logs.queryLogs(queryOpts);
    this.ok(reply, result);
  }

  public async getGroups(
    req: FastifyRequest<{ Querystring: { from?: string; to?: string; source?: LogQuerySource } }>,
    reply: FastifyReply
  ): Promise<void> {
    const logs = this.getLogsService(req);
    const q = req.query || {};
    const groups = await logs.getLogGroups({
      from: q.from,
      to: q.to,
      source: q.source === 'archive' || q.source === 'both' ? q.source : 'hot',
    });
    this.ok(reply, { groups });
  }

  public async getHistogram(
    req: FastifyRequest<{
      Querystring: {
        category?: string;
        stream?: string;
        level?: string;
        traceId?: string;
        search?: string;
        from?: string;
        to?: string;
        source?: LogQuerySource;
        buckets?: number;
        durationOp?: string;
        durationMs?: number | string;
      };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const logs = this.getLogsService(req);
    const q = req.query || {};
    const parsedDurationMs =
      q.durationMs !== undefined && String(q.durationMs).trim() !== '' && Number.isFinite(Number(q.durationMs))
        ? Number(q.durationMs)
        : undefined;
    const buckets = await logs.getHistogram({
      category: q.category,
      stream: q.stream,
      level: q.level,
      traceId: q.traceId,
      search: q.search,
      from: q.from,
      to: q.to,
      source: q.source === 'archive' || q.source === 'both' ? q.source : 'hot',
      buckets: q.buckets ? Number(q.buckets) : 24,
      durationOp: q.durationOp,
      durationMs: parsedDurationMs,
    });
    let from = q.from || null;
    let to = q.to || null;
    let intervalMs = 0;
    let spanMs = 0;
    if (buckets.length >= 2) {
      const t0 = Date.parse(buckets[0].timestamp);
      const t1 = Date.parse(buckets[1].timestamp);
      intervalMs = Math.max(0, t1 - t0);
      spanMs = intervalMs * buckets.length;
      if (!from) from = buckets[0].timestamp;
      if (!to) to = new Date(t0 + spanMs).toISOString();
    }
    this.ok(reply, { buckets, from, to, intervalMs, spanMs });
  }

  public async getStats(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const logs = this.getLogsService(req);
    const stats = await logs.getHealthStats();
    this.ok(reply, stats);
  }

  public async getPolicies(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const logs = this.getLogsService(req);
    const policies = await logs.getPolicies();
    this.ok(reply, { policies });
  }

  public async updatePolicy(req: FastifyRequest<any>, reply: FastifyReply): Promise<void> {
    const logs = this.getLogsService(req);
    const body = (req.body || {}) as any;
    if (!body.category || typeof body.category !== 'string') {
      this.error(reply, 'Policy category is required', 400);
      return;
    }

    try {
      const policy = await logs.upsertPolicy({
        category: body.category,
        enabled: body.enabled,
        minLevel: body.minLevel,
        hotRetentionDays: body.hotRetentionDays,
        archiveEnabled: body.archiveEnabled,
        archiveRetentionDays: body.archiveRetentionDays,
        sampleRate: body.sampleRate,
        maxHotRows: body.maxHotRows,
        maxArchiveRows: body.maxArchiveRows,
        coldExportEnabled: body.coldExportEnabled,
      });
      this.ok(reply, { policy });
    } catch (err: any) {
      this.error(reply, err.message || 'Failed to update retention policy', 400);
    }
  }

  public async runArchive(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const logs = this.getLogsService(req);
    const result = await logs.runRetentionSweep();
    this.ok(reply, result);
  }

  public async tail(
    req: FastifyRequest<{
      Querystring: {
        category?: string;
        stream?: string;
        level?: string;
        traceId?: string;
        search?: string;
        durationOp?: string;
        durationMs?: number | string;
      };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const logs = this.getLogsService(req);
    const q = req.query || {};
    const parsedDurationMs =
      q.durationMs !== undefined && String(q.durationMs).trim() !== '' && Number.isFinite(Number(q.durationMs))
        ? Number(q.durationMs)
        : undefined;

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const writeEvent = (event: string, data: any) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent('connected', { ok: true, timestamp: new Date().toISOString() });

    const unsubscribe = logs.subscribeTail(
      {
        category: q.category,
        stream: q.stream,
        level: q.level,
        traceId: q.traceId,
        search: q.search,
        durationOp: q.durationOp,
        durationMs: parsedDurationMs,
      },
      (entry) => {
        writeEvent('log', entry);
      }
    );

    const keepalive = setInterval(() => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      reply.raw.write(': keepalive\n\n');
    }, 20000);
    if (keepalive.unref) {
      keepalive.unref();
    }

    const cleanup = () => {
      clearInterval(keepalive);
      unsubscribe();
    };

    req.raw.on('close', cleanup);
    reply.raw.on('close', cleanup);
  }

  public async ingest(req: FastifyRequest<any>, reply: FastifyReply): Promise<void> {
    const logs = this.getLogsService(req);
    const cfg: ConfigService | undefined = this.resolveTenantService(req, TOKENS.ConfigService, this.config, 'config');
    const allowPublic = Boolean(cfg?.logAllowPublicIngest);
    const auth = req.auth;

    if (!auth) {
      if (!allowPublic) {
        this.error(reply, 'Authentication or logs:write API key is required to ingest logs', 401);
        return;
      }
    } else if (auth.isApiKey && !auth.isAdmin) {
      const scopes = Array.isArray(auth.scopes) ? auth.scopes.map((s: string) => s.toLowerCase()) : [];
      const canIngest =
        scopes.includes('logs:*') ||
        scopes.includes('logs:write') ||
        scopes.includes('logs:ingest');
      if (!canIngest) {
        this.error(reply, 'API key lacks logs:write scope', 403);
        return;
      }
    }

    const rawBody = req.body;
    if (!rawBody || typeof rawBody !== 'object') {
      this.error(reply, 'Request body must be a JSON object or { entries: [...] }', 400);
      return;
    }

    const entries: any[] = Array.isArray((rawBody as any).entries)
      ? (rawBody as any).entries
      : [rawBody];

    if (entries.length === 0) {
      this.error(reply, 'At least one log entry is required', 400);
      return;
    }

    if (entries.length > MAX_INGEST_BATCH_SIZE) {
      this.error(reply, `Batch size exceeds maximum limit of ${MAX_INGEST_BATCH_SIZE} entries`, 400);
      return;
    }

    let accepted = 0;
    let rejected = 0;
    const appName = this.getTenantApp(req)?.name || 'default';
    const reqIp = req.ip || null;
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;

    for (const item of entries) {
      if (!item || typeof item !== 'object') {
        rejected++;
        continue;
      }
      const message = item.message !== undefined && item.message !== null ? String(item.message) : '';
      if (!message.trim()) {
        rejected++;
        continue;
      }

      const rawLevel = String(item.level || 'info').trim().toLowerCase() as LogLevel;
      const level: LogLevel = VALID_LEVELS.has(rawLevel) ? rawLevel : 'info';
      const category = item.category ? String(item.category).trim().toLowerCase().slice(0, 64) : 'sdk';
      const stream = item.stream ? String(item.stream).trim().slice(0, 128) : 'sdk';

      const wasAccepted = logs.emit(
        {
          category: category || 'sdk',
          stream: stream || 'sdk',
          level,
          message,
          traceId: item.traceId ? String(item.traceId).slice(0, 128) : undefined,
          requestId: item.requestId ? String(item.requestId).slice(0, 128) : undefined,
          appName,
          ip: reqIp || undefined,
          authId: auth?.id,
          authCollection: auth?.isApiKey ? '_api_keys' : auth?.isAdmin && !auth?.elevatedByPolicy ? '_admins' : auth ? '_users' : undefined,
          userAgent,
          data: item.metadata !== undefined ? item.metadata : item.data,
          created: typeof item.timestamp === 'string' && !Number.isNaN(Date.parse(item.timestamp))
            ? new Date(item.timestamp).toISOString()
            : undefined,
        },
        { skipConsole: true }
      );
      if (wasAccepted) {
        accepted++;
      } else {
        rejected++;
      }
    }

    reply.status(202).send({
      accepted,
      rejected,
    });
  }

  public async clearLogs(
    req: FastifyRequest<any>,
    reply: FastifyReply
  ): Promise<void> {
    const logs = this.getLogsService(req);
    const rawOlderThan = (req.query as any)?.olderThanDays;
    const rawTarget = String((req.query as any)?.target || 'hot').toLowerCase();
    const target: 'hot' | 'archive' | 'both' =
      rawTarget === 'archive' || rawTarget === 'both' ? rawTarget : 'hot';
    let olderThanDays: number | undefined = undefined;

    if (rawOlderThan !== undefined && rawOlderThan !== null && String(rawOlderThan).trim() !== '') {
      const parsed = Number(rawOlderThan);
      if (!Number.isFinite(parsed) || parsed < 0) {
        this.error(reply, 'Invalid olderThanDays parameter. Must be a non-negative number.', 400);
        return;
      }
      olderThanDays = parsed;
    }

    try {
      const deletedCount = await logs.clearLogs(olderThanDays, target);
      if (olderThanDays !== undefined) {
        const payload: Record<string, any> = { success: true, deletedCount, olderThanDays };
        if ((req.query as any)?.target !== undefined) {
          payload.target = target;
        }
        this.ok(reply, payload);
      } else {
        this.noContent(reply);
      }
    } catch (err: any) {
      this.error(reply, err.message || 'Failed to clear logs', 400);
    }
  }
}
