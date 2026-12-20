import { AsyncLocalStorage } from 'node:async_hooks';
import type { IQuotaEnforcer } from '../../contracts/quotas';
import { FunctionConcurrencyLimitError } from '../../contracts/compute';
import { AppError } from '../../kernel/errors/AppError';

export { FunctionConcurrencyLimitError };

export interface ConcurrencyLimiterOptions {
  readonly maxConcurrent?: number;
  readonly maxRecursionDepth?: number;
  readonly tenantId?: string;
  readonly quotaEnforcer?: IQuotaEnforcer;
  readonly onReleased?: () => void;
}

/**
 * Enforces in-process concurrency limits, AsyncLocalStorage recursion/cycle guards,
 * and optional per-tenant `IQuotaEnforcer` invocation limits.
 */
export class ConcurrencyLimiter {
  private readonly maxConcurrent: number;
  private readonly maxRecursionDepth: number;
  private readonly tenantId: string;
  private readonly quotaEnforcer?: IQuotaEnforcer;
  private readonly onReleased?: () => void;
  private activeExecutions = 0;
  private quotaAdmissionChain: Promise<void> = Promise.resolve();
  private readonly executionStorage = new AsyncLocalStorage<{
    depth: number;
    activeFns: Set<string>;
  }>();

  constructor(options: ConcurrencyLimiterOptions = {}) {
    this.maxConcurrent = options.maxConcurrent ?? 15;
    this.maxRecursionDepth = options.maxRecursionDepth ?? 5;
    this.tenantId = options.tenantId ?? 'default';
    this.quotaEnforcer = options.quotaEnforcer;
    this.onReleased = options.onReleased;
  }

  public getActiveExecutions(): number {
    return this.activeExecutions;
  }

  public getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  public getAvailableCapacity(): number {
    return Math.max(0, this.maxConcurrent - this.activeExecutions);
  }

  public getMaxRecursionDepth(): number {
    return this.maxRecursionDepth;
  }

  public async runWithGuard<T>(
    fn: { id: string; name: string },
    task: () => Promise<T>,
    options?: {
      triggerSuffix?: string;
      onGuardFailure?: (statusCode: number, message: string) => void;
    }
  ): Promise<T> {
    const parentStore = this.executionStorage.getStore();
    const currentDepth = (parentStore?.depth || 0) + 1;
    const activeFns = parentStore?.activeFns ? new Set(parentStore.activeFns) : new Set<string>();

    const suffix = options?.triggerSuffix ? ` for trigger '${options.triggerSuffix}'` : '';
    if (currentDepth > this.maxRecursionDepth || activeFns.has(fn.id)) {
      const errorMsg = activeFns.has(fn.id)
        ? `Circular recursion detected: function '${fn.name}' already active in call stack${suffix}`
        : `Maximum function recursion depth of ${this.maxRecursionDepth} exceeded${suffix}`;
      options?.onGuardFailure?.(508, errorMsg);
      throw new AppError(errorMsg, 508);
    }

    if (this.activeExecutions >= this.maxConcurrent) {
      const errorMsg = 'Serverless function concurrency limit reached. Please retry shortly.';
      options?.onGuardFailure?.(429, errorMsg);
      throw new FunctionConcurrencyLimitError(errorMsg);
    }

    // Reserve concurrency slot synchronously BEFORE any await to prevent TOCTOU races
    this.activeExecutions++;
    let quotaRecorded = false;
    let admitted = false;

    try {
      if (this.quotaEnforcer) {
        quotaRecorded = await this.admitQuota(options?.onGuardFailure);
      }
      admitted = true;

      const nextActiveFns = new Set(activeFns);
      nextActiveFns.add(fn.id);
      return await this.executionStorage.run({ depth: currentDepth, activeFns: nextActiveFns }, task);
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      if (quotaRecorded && this.quotaEnforcer?.recordUsage) {
        try {
          await this.quotaEnforcer.recordUsage(this.tenantId, 'compute.concurrency', -1);
        } catch {
          // Best-effort quota decrement on release
        }
      }
      if (admitted) {
        this.onReleased?.();
      }
    }
  }

  private async admitQuota(
    onGuardFailure?: (statusCode: number, message: string) => void
  ): Promise<boolean> {
    let recorded = false;
    const prev = this.quotaAdmissionChain;
    let releaseChain!: () => void;
    this.quotaAdmissionChain = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });

    await prev;
    try {
      await this.quotaEnforcer!.assertAllowed(this.tenantId, 'compute.concurrency', 1);
      if (this.quotaEnforcer!.recordUsage) {
        await this.quotaEnforcer!.recordUsage(this.tenantId, 'compute.concurrency', 1);
        recorded = true;
      }
      return recorded;
    } catch (err: any) {
      const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 429;
      const message = err?.message || 'Tenant compute concurrency quota exceeded.';
      onGuardFailure?.(statusCode, message);
      throw err;
    } finally {
      releaseChain();
    }
  }
}
