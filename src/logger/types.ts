export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

export type LogCategory =
  | 'http'
  | 'auth'
  | 'functions'
  | 'flows'
  | 'queue'
  | 'cron'
  | 'webhooks'
  | 'database'
  | 'plugins'
  | 'system'
  | 'sdk'
  | (string & {});

export interface LogEntry {
  id?: string;
  category?: LogCategory;
  stream?: string;
  level?: LogLevel;
  message?: string;
  traceId?: string;
  requestId?: string;
  appSlug?: string;
  method: string;
  url: string;
  status: number;
  duration: number;
  ip?: string;
  authId?: string;
  authCollection?: string;
  userAgent?: string;
  data?: any;
  created?: string;
}

export interface LogEventInput {
  id?: string;
  category?: LogCategory;
  stream?: string;
  level?: LogLevel;
  message: string;
  traceId?: string;
  requestId?: string;
  appSlug?: string;
  method?: string;
  url?: string;
  status?: number;
  duration?: number;
  ip?: string;
  authId?: string;
  authCollection?: string;
  userAgent?: string;
  data?: any;
  created?: string;
}

export interface StoredLogEntry {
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

export type LogQuerySource = 'hot' | 'archive' | 'both';

export type LogDurationOperator = 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq';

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
  source?: LogQuerySource;
  statusMin?: number;
  statusMax?: number;
  durationOp?: LogDurationOperator | string;
  durationMs?: number;
}

export interface LogQueryResult {
  items: StoredLogEntry[];
  totalItems: number;
  totalPages: number;
  page: number;
  perPage: number;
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

export interface LogLiveTailFilter {
  category?: string;
  stream?: string;
  level?: string;
  traceId?: string;
  search?: string;
  durationOp?: LogDurationOperator | string;
  durationMs?: number;
}
