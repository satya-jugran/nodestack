import * as crypto from 'node:crypto';
import type { ILeaseManager, LeaseHandle } from '../../contracts/distributed';

/**
 * Default single-node in-memory implementation of ILeaseManager.
 * Swappable via DI (`TOKENS.LeaseManager`) for distributed lock backends.
 */
export class InMemoryLeaseManager implements ILeaseManager {
  private readonly leases = new Map<string, LeaseHandle>();

  private purgeIfExpired(key: string, now = Date.now()): void {
    const existing = this.leases.get(key);
    if (existing && existing.expiresAt <= now) {
      this.leases.delete(key);
    }
  }

  public async acquire(
    key: string,
    ttlMs: number,
    ownerId = `pid:${process.pid}`
  ): Promise<LeaseHandle | null> {
    const now = Date.now();
    this.purgeIfExpired(key, now);

    if (this.leases.has(key)) {
      return null;
    }

    const lease: LeaseHandle = Object.freeze({
      key,
      token: crypto.randomBytes(16).toString('hex'),
      ownerId,
      expiresAt: now + Math.max(1, ttlMs),
    });
    this.leases.set(key, lease);
    return lease;
  }

  public async renew(lease: LeaseHandle, ttlMs: number): Promise<LeaseHandle | null> {
    const now = Date.now();
    this.purgeIfExpired(lease.key, now);
    const current = this.leases.get(lease.key);
    if (!current || current.token !== lease.token) {
      return null;
    }
    const renewed: LeaseHandle = Object.freeze({
      ...current,
      expiresAt: now + Math.max(1, ttlMs),
    });
    this.leases.set(lease.key, renewed);
    return renewed;
  }

  public async release(lease: LeaseHandle): Promise<boolean> {
    const current = this.leases.get(lease.key);
    if (!current || current.token !== lease.token) {
      return false;
    }
    return this.leases.delete(lease.key);
  }

  public async isHeld(key: string): Promise<boolean> {
    this.purgeIfExpired(key);
    return this.leases.has(key);
  }

  public dispose(): void {
    this.leases.clear();
  }
}
