import { BaseService, ClientInterface } from './BaseService';
import type { ListResult } from '../types';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface LogIngestEntry {
  message: string;
  level?: LogLevel;
  category?: string;
  stream?: string;
  traceId?: string;
  requestId?: string;
  metadata?: Record<string, any>;
  timestamp?: string;
}

export interface LogEntryModel {
  id: string;
  category: string;
  stream: string;
  level: LogLevel;
  message: string | null;
  traceId: string | null;
  requestId: string | null;
  appSlug: string | null;
  method: string;
  url: string;
  status: number;
  duration: number;
  ip: string | null;
  authId: string | null;
  authCollection: string | null;
  userAgent: string | null;
  data: any;
  created: string;
  source?: 'hot' | 'archive';
  archivedAt?: string | null;
}

export interface LogQueryOptions {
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
  source?: 'hot' | 'archive' | 'both';
  statusMin?: number;
  statusMax?: number;
  durationOp?: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq' | string;
  durationMs?: number;
}

export interface LogStreamSummary {
  stream: string;
  count: number;
  errorCount: number;
  lastSeen: string;
}

export interface LogGroupSummary {
  category: string;
  count: number;
  errorCount: number;
  lastSeen: string;
  streams: LogStreamSummary[];
}

export interface LogHistogramBucket {
  timestamp: string;
  label: string;
  debug: number;
  info: number;
  warn: number;
  error: number;
  fatal: number;
  total: number;
}

export interface LogRetentionPolicy {
  category: string;
  enabled: boolean;
  minLevel: LogLevel;
  hotRetentionDays: number;
  archiveEnabled: boolean;
  archiveRetentionDays: number;
  sampleRate: number;
  maxHotRows: number | null;
  maxArchiveRows: number | null;
  coldExportEnabled: boolean;
  updated: string;
}

export interface UpdateLogRetentionPolicyDto {
  category: string;
  enabled?: boolean;
  minLevel?: LogLevel;
  hotRetentionDays?: number;
  archiveEnabled?: boolean;
  archiveRetentionDays?: number;
  sampleRate?: number;
  maxHotRows?: number | null;
  maxArchiveRows?: number | null;
  coldExportEnabled?: boolean;
}

export interface LogRetentionRunResult {
  archivedCount: number;
  purgedHotCount: number;
  purgedArchiveCount: number;
  exportedCount: number;
  cappedHotCount: number;
  durationMs: number;
  coldExportFiles: string[];
}

export interface LogHealthStats {
  hotCount: number;
  archiveCount: number;
  bufferSize: number;
  hardBufferLimit: number;
  droppedCount: number;
  sampledOutCount: number;
  truncatedCount: number;
  lastSweepAt: string | null;
  lastSweepResult: LogRetentionRunResult | null;
}

export interface LogClientOptions {
  category?: string;
  stream?: string;
  traceId?: string;
  metadata?: Record<string, any>;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  autoFlush?: boolean;
  EventSource?: any;
}

export interface LogTailOptions {
  category?: string;
  stream?: string;
  level?: string;
  traceId?: string;
  search?: string;
  durationOp?: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq' | string;
  durationMs?: number;
  onError?: (error: Error) => void;
}

const MAX_SERVER_BATCH = 100;

export class LogService extends BaseService {
  private queue: LogIngestEntry[] = [];
  private flushTimer?: any;
  private activeFlush?: Promise<{ accepted: number; rejected: number }>;
  private defaultContext: {
    category?: string;
    stream?: string;
    traceId?: string;
    metadata?: Record<string, any>;
  };
  private readonly maxBatchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private eventSourceImpl?: any;
  private unloadHandler?: () => void;

  constructor(client: ClientInterface, options: LogClientOptions = {}) {
    super(client);
    this.defaultContext = {
      category: options.category || 'sdk',
      stream: options.stream || 'client',
      traceId: options.traceId,
      metadata: options.metadata,
    };
    this.maxBatchSize = Math.max(1, Math.min(MAX_SERVER_BATCH, options.maxBatchSize ?? 25));
    this.flushIntervalMs = Math.max(100, options.flushIntervalMs ?? 2000);
    this.maxQueueSize = Math.max(this.maxBatchSize, options.maxQueueSize ?? 500);
    this.eventSourceImpl = options.EventSource;

    if (options.autoFlush !== false) {
      this.startTimer();
      this.attachUnloadListener();
    }
  }

  private get appPrefix(): string {
    return this.client.appSlug ? `/api/apps/${encodeURIComponent(this.client.appSlug)}` : '/api';
  }

  private startTimer(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      if (this.queue.length > 0) {
        void this.flush().catch(() => {});
      }
    }, this.flushIntervalMs);
    if (this.flushTimer && typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  private attachUnloadListener(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    this.unloadHandler = () => {
      void this.flush().catch(() => {});
    };
    window.addEventListener('pagehide', this.unloadHandler);
  }

  public setDefaultContext(context: {
    category?: string;
    stream?: string;
    traceId?: string;
    metadata?: Record<string, any>;
  }): void {
    this.defaultContext = {
      ...this.defaultContext,
      ...context,
    };
  }

  public getPendingCount(): number {
    return this.queue.length;
  }

  public log(entry: LogIngestEntry): void {
    if (!entry || !entry.message) return;
    const level: LogLevel = entry.level || 'info';

    if (this.queue.length >= this.maxQueueSize) {
      if (level === 'debug' || level === 'info') {
        return;
      }
      const dropIdx = this.queue.findIndex((q) => (q.level || 'info') === 'debug' || (q.level || 'info') === 'info');
      if (dropIdx >= 0) {
        this.queue.splice(dropIdx, 1);
      } else {
        this.queue.shift();
      }
    }

    const mergedMeta =
      this.defaultContext.metadata || entry.metadata
        ? { ...(this.defaultContext.metadata || {}), ...(entry.metadata || {}) }
        : undefined;

    this.queue.push({
      message: String(entry.message),
      level,
      category: entry.category || this.defaultContext.category || 'sdk',
      stream: entry.stream || this.defaultContext.stream || 'client',
      traceId: entry.traceId || this.defaultContext.traceId,
      requestId: entry.requestId,
      metadata: mergedMeta,
      timestamp: entry.timestamp || new Date().toISOString(),
    });

    if (this.queue.length >= this.maxBatchSize) {
      void this.flush().catch(() => {});
    }
  }

  public debug(message: string, opts: Omit<LogIngestEntry, 'message' | 'level'> = {}): void {
    this.log({ ...opts, message, level: 'debug' });
  }

  public info(message: string, opts: Omit<LogIngestEntry, 'message' | 'level'> = {}): void {
    this.log({ ...opts, message, level: 'info' });
  }

  public warn(message: string, opts: Omit<LogIngestEntry, 'message' | 'level'> = {}): void {
    this.log({ ...opts, message, level: 'warn' });
  }

  public error(message: string, opts: Omit<LogIngestEntry, 'message' | 'level'> = {}): void {
    this.log({ ...opts, message, level: 'error' });
  }

  public fatal(message: string, opts: Omit<LogIngestEntry, 'message' | 'level'> = {}): void {
    this.log({ ...opts, message, level: 'fatal' });
  }

  public async flush(): Promise<{ accepted: number; rejected: number }> {
    if (this.activeFlush) {
      return await this.activeFlush;
    }

    if (this.queue.length === 0) {
      return { accepted: 0, rejected: 0 };
    }

    const task = (async () => {
      let accepted = 0;
      let rejected = 0;

      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, MAX_SERVER_BATCH);
        try {
          const res = await this.send<{ accepted: number; rejected: number }>(`${this.appPrefix}/logs/ingest`, {
            method: 'POST',
            body: { entries: batch },
            keepalive: true,
          });
          accepted += Number(res?.accepted || 0);
          rejected += Number(res?.rejected || 0);
        } catch (err) {
          // Re-queue up to maxQueueSize on transient error
          const available = Math.max(0, this.maxQueueSize - this.queue.length);
          if (available > 0) {
            this.queue.unshift(...batch.slice(0, available));
          }
          throw err;
        }
      }

      return { accepted, rejected };
    })();

    this.activeFlush = task;
    try {
      return await task;
    } finally {
      if (this.activeFlush === task) {
        this.activeFlush = undefined;
      }
    }
  }

  public async dispose(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.unloadHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', this.unloadHandler);
      this.unloadHandler = undefined;
    }
    try {
      await this.flush();
    } catch {
      // ignore on dispose
    }
  }

  // ==========================================
  // Admin Query & Management API
  // ==========================================

  public async query(options: LogQueryOptions = {}): Promise<ListResult<LogEntryModel>> {
    return await this.send<ListResult<LogEntryModel>>(`${this.appPrefix}/logs`, {
      method: 'GET',
      query: options,
    });
  }

  public async getGroups(options: { from?: string; to?: string; source?: 'hot' | 'archive' | 'both' } = {}): Promise<LogGroupSummary[]> {
    const res = await this.send<{ groups: LogGroupSummary[] }>(`${this.appPrefix}/logs/groups`, {
      method: 'GET',
      query: options,
    });
    return res?.groups || [];
  }

  public async getHistogram(options: LogQueryOptions & { buckets?: number } = {}): Promise<LogHistogramBucket[]> {
    const res = await this.send<{ buckets: LogHistogramBucket[] }>(`${this.appPrefix}/logs/histogram`, {
      method: 'GET',
      query: options,
    });
    return res?.buckets || [];
  }

  public async getStats(): Promise<LogHealthStats> {
    return await this.send<LogHealthStats>(`${this.appPrefix}/logs/stats`, {
      method: 'GET',
    });
  }

  public async getPolicies(): Promise<LogRetentionPolicy[]> {
    const res = await this.send<{ policies: LogRetentionPolicy[] }>(`${this.appPrefix}/logs/policies`, {
      method: 'GET',
    });
    return res?.policies || [];
  }

  public async updatePolicy(policy: UpdateLogRetentionPolicyDto): Promise<LogRetentionPolicy> {
    const res = await this.send<{ policy: LogRetentionPolicy }>(`${this.appPrefix}/logs/policies`, {
      method: 'PUT',
      body: policy,
    });
    return res.policy;
  }

  public async runRetention(): Promise<LogRetentionRunResult> {
    return await this.send<LogRetentionRunResult>(`${this.appPrefix}/logs/archive`, {
      method: 'POST',
    });
  }

  public async prune(olderThanDays: number, target: 'hot' | 'archive' | 'both' = 'hot'): Promise<{ success: boolean; deletedCount: number }> {
    return await this.send<{ success: boolean; deletedCount: number }>(`${this.appPrefix}/logs`, {
      method: 'DELETE',
      query: { olderThanDays, target },
    });
  }

  public async clear(target: 'hot' | 'archive' | 'both' = 'hot'): Promise<void> {
    await this.send(`${this.appPrefix}/logs`, {
      method: 'DELETE',
      query: { target },
    });
  }

  /**
   * Streams live logs via SSE (`GET /api/logs/tail` or `/api/apps/:appId/logs/tail`).
   * Uses streaming `fetch` with `Authorization` headers when available so both `apiKey`
   * and admin JWTs (`authStore.token`) work without exposing credentials in the URL.
   */
  public tail(
    options: LogTailOptions = {},
    onEvent: (entry: LogEntryModel) => void = () => {}
  ): () => void {
    const params = new URLSearchParams();
    if (options.category) params.set('category', options.category);
    if (options.stream) params.set('stream', options.stream);
    if (options.level) params.set('level', options.level);
    if (options.traceId) params.set('traceId', options.traceId);
    if (options.search) params.set('search', options.search);
    if (
      options.durationMs !== undefined &&
      options.durationMs !== null &&
      Number.isFinite(Number(options.durationMs)) &&
      Number(options.durationMs) >= 0
    ) {
      params.set('durationOp', options.durationOp || 'gte');
      params.set('durationMs', String(Number(options.durationMs)));
    }

    const queryStr = params.toString();
    const url = `${this.client.baseUrl}${this.appPrefix}/logs/tail${queryStr ? `?${queryStr}` : ''}`;

    const fetchFn =
      typeof this.client.getFetch === 'function'
        ? this.client.getFetch()
        : typeof fetch !== 'undefined'
          ? fetch
          : null;

    if (fetchFn && !this.eventSourceImpl) {
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
      };
      if (this.client.apiKey) {
        headers['Authorization'] = `Bearer ${this.client.apiKey}`;
      } else if (this.client.authStore?.token) {
        headers['Authorization'] = `Bearer ${this.client.authStore.token}`;
      }
      if (this.client.appSlug) {
        headers['x-nodestack-app'] = this.client.appSlug;
      }

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let closed = false;

      const handleFrame = (rawEvent: string) => {
        let eventType = 'message';
        const dataLines: string[] = [];
        for (const line of rawEvent.split('\n')) {
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) {
            eventType = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (eventType === 'log' && dataLines.length > 0 && !closed) {
          try {
            const parsed = JSON.parse(dataLines.join('\n'));
            onEvent(parsed);
          } catch {
            // ignore malformed event payload
          }
        }
      };

      void (async () => {
        try {
          const res = await fetchFn(url, {
            method: 'GET',
            headers,
            signal: controller ? controller.signal : undefined,
          });
          if (closed) return;
          if (!res.ok || !res.body || typeof res.body.getReader !== 'function') {
            throw new Error(`[LogService] Live tail failed with status ${res.status}`);
          }

          const reader = res.body.getReader();
          const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;
          const decodeChunk = (chunk: any): string => {
            if (typeof chunk === 'string') return chunk;
            if (!chunk) return '';
            if (decoder) return decoder.decode(chunk, { stream: true });
            let out = '';
            for (let i = 0; i < chunk.length; i++) {
              out += String.fromCharCode(chunk[i]);
            }
            return out;
          };

          let buffer = '';
          while (!closed) {
            const { value, done } = await reader.read();
            if (done || closed) break;
            buffer += decodeChunk(value).replace(/\r\n/g, '\n');
            let sepIdx: number;
            while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
              const rawEvent = buffer.slice(0, sepIdx);
              buffer = buffer.slice(sepIdx + 2);
              handleFrame(rawEvent);
            }
          }
          if (buffer.trim() && !closed) {
            handleFrame(buffer.replace(/\r\n/g, '\n'));
          }
        } catch (err: any) {
          if (closed || err?.name === 'AbortError') return;
          if (typeof options.onError === 'function') {
            options.onError(err instanceof Error ? err : new Error(String(err)));
          }
        }
      })();

      return () => {
        closed = true;
        try {
          controller?.abort();
        } catch {
          // ignore
        }
      };
    }

    const EventSourceCtor =
      this.eventSourceImpl || (typeof EventSource !== 'undefined' ? EventSource : null);
    if (!EventSourceCtor) {
      throw new Error(
        '[NodeStackClient] Neither streaming fetch nor EventSource is available in this environment.'
      );
    }

    if (this.client.apiKey && !this.client.authStore?.token) {
      throw new Error(
        '[LogService] EventSource does not support API key headers. Omit custom EventSource and provide streaming fetch to use client.logs.tail() with apiKey.'
      );
    }

    if (this.client.authStore?.token) {
      params.set('token', this.client.authStore.token);
    }
    const esQueryStr = params.toString();
    const esUrl = `${this.client.baseUrl}${this.appPrefix}/logs/tail${esQueryStr ? `?${esQueryStr}` : ''}`;
    const es = new EventSourceCtor(esUrl);

    const listener = (evt: any) => {
      try {
        const parsed = JSON.parse(evt.data);
        onEvent(parsed);
      } catch {
        // ignore malformed event payload
      }
    };

    es.addEventListener('log', listener);

    return () => {
      try {
        es.removeEventListener('log', listener);
        es.close();
      } catch {
        // ignore
      }
    };
  }
}
