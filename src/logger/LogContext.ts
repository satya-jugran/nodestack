import { AsyncLocalStorage } from 'node:async_hooks';
import * as crypto from 'crypto';

export interface LogTraceContext {
  traceId: string;
  requestId?: string;
  actorId?: string;
  actorCollection?: string;
  appSlug?: string;
}

const logStorage = new AsyncLocalStorage<LogTraceContext>();

export function generateTraceId(): string {
  return `tr_${crypto.randomBytes(8).toString('hex')}`;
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
