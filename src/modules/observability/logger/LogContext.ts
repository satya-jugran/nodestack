import { AsyncLocalStorage } from 'node:async_hooks';
import { generateId } from '../../../kernel/id';

export interface LogTraceContext {
  traceId: string;
  requestId?: string;
  actorId?: string;
  actorCollection?: string;
  appName?: string;
}

const logStorage = new AsyncLocalStorage<LogTraceContext>();

export function generateTraceId(): string {
  return generateId('trc');
}

export function getLogContext(): LogTraceContext | undefined {
  return logStorage.getStore();
}

export function runWithLogContext<T>(ctx: LogTraceContext, fn: () => T): T {
  return logStorage.run(ctx, fn);
}

export function ensureTraceId(explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const active = logStorage.getStore();
  if (active?.traceId) return active.traceId;
  return generateTraceId();
}
