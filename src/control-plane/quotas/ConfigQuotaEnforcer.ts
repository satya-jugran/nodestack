import { ErrorCode } from '@nodestackapp/contracts';
import type { IQuotaEnforcer, QuotaCheckResult, QuotaMetric } from '../../contracts/quotas';
import { AppError } from '../../kernel/errors/AppError';

export interface QuotaLimitsConfig {
  /**
   * Default limits applied to all tenants unless overridden per tenant.
   * `Infinity`, negative values (`< 0`), or omitted metrics mean unlimited; `0` enforces a hard zero-quota limit; positive values enforce the configured maximum.
   */
  defaults?: Partial<Record<QuotaMetric, number>>;
  /** Per-tenant limit overrides keyed by tenant name/id (same `< 0` / `0` / `> 0` semantics as `defaults`). */
  tenants?: Record<string, Partial<Record<QuotaMetric, number>>>;
}

/**
 * Default configuration-backed implementation of IQuotaEnforcer.
 * Tracks per-tenant usage counters in memory and enforces configured limits.
 * Replaceable via DI (`TOKENS.QuotaEnforcer`) with distributed or externally metered adapters.
 */
export class ConfigQuotaEnforcer implements IQuotaEnforcer {
  private readonly defaultLimits = new Map<string, number>();
  private readonly tenantLimits = new Map<string, Map<string, number>>();
  private readonly usage = new Map<string, Map<string, number>>();

  constructor(config: QuotaLimitsConfig = {}) {
    if (config.defaults) {
      for (const [metric, limit] of Object.entries(config.defaults)) {
        if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) {
          this.defaultLimits.set(metric, limit);
        }
      }
    }
    if (config.tenants) {
      for (const [tenantId, overrides] of Object.entries(config.tenants)) {
        const map = new Map<string, number>();
        for (const [metric, limit] of Object.entries(overrides || {})) {
          if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) {
            map.set(metric, limit);
          }
        }
        this.tenantLimits.set(tenantId, map);
      }
    }
  }

  public setDefaultLimit(metric: QuotaMetric, limit: number): void {
    if (!Number.isFinite(limit) || limit < 0) {
      this.defaultLimits.delete(metric);
      return;
    }
    this.defaultLimits.set(metric, limit);
  }

  public setTenantLimit(tenantId: string, metric: QuotaMetric, limit: number): void {
    let map = this.tenantLimits.get(tenantId);
    if (!map) {
      map = new Map<string, number>();
      this.tenantLimits.set(tenantId, map);
    }
    if (!Number.isFinite(limit) || limit < 0) {
      map.delete(metric);
      return;
    }
    map.set(metric, limit);
  }

  private resolveLimit(tenantId: string, metric: QuotaMetric): number {
    const tenantOverride = this.tenantLimits.get(tenantId)?.get(metric);
    if (tenantOverride !== undefined) {
      return tenantOverride;
    }
    const defaultLimit = this.defaultLimits.get(metric);
    if (defaultLimit !== undefined) {
      return defaultLimit;
    }
    return Number.POSITIVE_INFINITY;
  }

  private getCurrent(tenantId: string, metric: QuotaMetric): number {
    return this.usage.get(tenantId)?.get(metric) ?? 0;
  }

  public async check(tenantId: string, metric: QuotaMetric, amount = 1): Promise<QuotaCheckResult> {
    const limit = this.resolveLimit(tenantId, metric);
    const current = this.getCurrent(tenantId, metric);
    const requested = Math.max(0, amount);
    const allowed = !Number.isFinite(limit) || current + requested <= limit;

    return {
      allowed,
      metric,
      limit,
      current,
      ...(allowed
        ? {}
        : {
            reason: `Quota exceeded for tenant '${tenantId}' on metric '${metric}' (${current + requested}/${limit})`,
          }),
    };
  }

  public async assertAllowed(tenantId: string, metric: QuotaMetric, amount = 1): Promise<void> {
    const result = await this.check(tenantId, metric, amount);
    if (!result.allowed) {
      throw new AppError(
        result.reason || `Quota exceeded for metric '${metric}'`,
        429,
        {
          tenantId,
          metric: result.metric,
          current: result.current,
          limit: result.limit,
        },
        ErrorCode.QUOTA_EXCEEDED
      );
    }
  }

  public async recordUsage(tenantId: string, metric: QuotaMetric, delta: number): Promise<void> {
    let tenantUsage = this.usage.get(tenantId);
    if (!tenantUsage) {
      tenantUsage = new Map<string, number>();
      this.usage.set(tenantId, tenantUsage);
    }
    const next = Math.max(0, (tenantUsage.get(metric) ?? 0) + delta);
    tenantUsage.set(metric, next);
  }

  public async getUsage(tenantId: string): Promise<Record<string, number>> {
    const tenantUsage = this.usage.get(tenantId);
    if (!tenantUsage) {
      return {};
    }
    return Object.fromEntries(tenantUsage.entries());
  }

  public resetTenant(tenantId: string): void {
    this.usage.delete(tenantId);
  }
}
