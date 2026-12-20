import type { IMigrationContributor } from '../../../../contracts/datastore';
import type { ILeaseManager, LeaseHandle } from '../../../../contracts/distributed';
import type { IDatabaseDriver } from '../drivers/IDatabaseDriver';
import { createBuiltInMigrationContributors } from './contributors';

export interface MigrationRunnerOptions {
  /** Optional distributed lease manager serializing concurrent multi-node DDL execution */
  readonly leaseManager?: ILeaseManager;
  /** Lease TTL in ms (default: 30_000) */
  readonly leaseTtlMs?: number;
  /** Maximum time in ms to wait when another node holds the migration lease (default: 35_000) */
  readonly acquireTimeoutMs?: number;
  /** Poll interval in ms while waiting for an active migration lease (default: 50) */
  readonly pollIntervalMs?: number;
}

/**
 * Decentralized, lease-guarded schema migration runner.
 * Composes ordered `IMigrationContributor` instances contributed by built-in and custom `IServiceModule`s.
 */
export class MigrationRunner {
  private readonly contributors: readonly IMigrationContributor[];
  private readonly leaseManager?: ILeaseManager;
  private readonly leaseTtlMs: number;
  private readonly acquireTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(
    contributors: readonly IMigrationContributor[] = createBuiltInMigrationContributors(),
    options: MigrationRunnerOptions = {}
  ) {
    this.contributors = [...contributors].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    this.leaseManager = options.leaseManager;
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? Math.max(35_000, this.leaseTtlMs + 5_000);
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
  }

  public getContributors(): readonly IMigrationContributor[] {
    return this.contributors;
  }

  public async run(driver: IDatabaseDriver, scopeKey = 'default'): Promise<void> {
    const lease = await this.acquireMigrationLease(scopeKey);
    let renewTimer: NodeJS.Timeout | undefined;
    if (lease && this.leaseManager) {
      const renewIntervalMs = Math.max(1000, Math.floor(this.leaseTtlMs / 3));
      renewTimer = setInterval(() => {
        void this.leaseManager?.renew(lease, this.leaseTtlMs).catch(() => {});
      }, renewIntervalMs);
      renewTimer.unref?.();
    }

    try {
      await this.executeContributors(driver);
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      if (lease && this.leaseManager) {
        try {
          await this.leaseManager.release(lease);
        } catch {
          // Best-effort lease release
        }
      }
    }
  }

  private async executeContributors(driver: IDatabaseDriver): Promise<void> {
    if (driver.dialect.name === 'sqlite') {
      await driver.transaction(async (txDriver) => {
        const target = txDriver || driver;
        for (const contributor of this.contributors) {
          await contributor.migrate(target);
        }
      });
      return;
    }

    const runAll = async () => {
      for (const contributor of this.contributors) {
        await contributor.migrate(driver);
      }
    };

    if (typeof (driver as any).withPrimary === 'function') {
      await (driver as any).withPrimary(runAll);
      return;
    }

    await runAll();
  }

  private async acquireMigrationLease(scopeKey: string): Promise<LeaseHandle | null> {
    if (!this.leaseManager) return null;
    const leaseKey = `migrations:${scopeKey}`;
    const deadline = Date.now() + this.acquireTimeoutMs;

    while (true) {
      const handle = await this.leaseManager.acquire(leaseKey, this.leaseTtlMs);
      if (handle) {
        return handle;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out after ${this.acquireTimeoutMs}ms waiting for migration lease '${leaseKey}'`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
  }

  public static async runBuiltIn(
    driver: IDatabaseDriver,
    options?: MigrationRunnerOptions,
    scopeKey = 'default'
  ): Promise<void> {
    const runner = new MigrationRunner(createBuiltInMigrationContributors(), options);
    await runner.run(driver, scopeKey);
  }
}
