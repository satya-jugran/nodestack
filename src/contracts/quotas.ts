export type QuotaMetric =
  | 'compute.concurrency'
  | 'compute.functions.count'
  | 'storage.bytes'
  | 'messaging.queues.count'
  | 'messaging.messages.depth'
  | 'workflows.flows.count'
  | 'scheduler.schedules.count'
  | 'api.requests.rpm'
  | (string & {});

export interface QuotaCheckResult {
  readonly allowed: boolean;
  readonly metric: QuotaMetric;
  readonly limit: number;
  readonly current: number;
  readonly reason?: string;
}

/**
 * Per-tenant quota enforcement port.
 * Swappable via DI (`TOKENS.QuotaEnforcer`) for custom quota policies.
 */
export interface IQuotaEnforcer {
  check(tenantId: string, metric: QuotaMetric, amount?: number): Promise<QuotaCheckResult>;
  assertAllowed(tenantId: string, metric: QuotaMetric, amount?: number): Promise<void>;
  recordUsage?(tenantId: string, metric: QuotaMetric, delta: number): Promise<void>;
  getUsage?(tenantId: string): Promise<Record<string, number>>;
}
