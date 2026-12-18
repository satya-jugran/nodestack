import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_NRN_REGION } from '@nodestackapp/contracts';

export interface ExecutionContextData {
  requestId?: string;
  traceId?: string;
  tenantId?: string;
  region?: string;
  actorId?: string;
  principal?: unknown;
  abortSignal?: AbortSignal;
}

/**
 * Process-wide AsyncLocalStorage execution context carrier.
 * Automatically propagates traceId, requestId, tenantId, principal, and abortSignal
 * across HTTP requests, queue jobs, cron executions, and workflow steps.
 */
export class ExecutionContext {
  private static readonly storage = new AsyncLocalStorage<ExecutionContextData>();

  public static run<T>(context: ExecutionContextData, fn: () => T): T {
    const normalized: ExecutionContextData = {
      region: DEFAULT_NRN_REGION,
      ...context,
    };
    return ExecutionContext.storage.run(normalized, fn);
  }

  public static current(): ExecutionContextData | undefined {
    return ExecutionContext.storage.getStore();
  }

  public static patch(partial: Partial<ExecutionContextData>): void {
    const store = ExecutionContext.storage.getStore();
    if (store) {
      Object.assign(store, partial);
    }
  }
}
