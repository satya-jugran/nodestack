import type { ICacheStore } from '../../contracts/distributed';

interface CacheEntry {
  value: unknown;
  expiresAt?: number;
}

/**
 * Default single-node in-memory implementation of ICacheStore.
 * Swappable via DI (`TOKENS.CacheStore`) for external/distributed cache backends.
 */
export class InMemoryCacheStore implements ICacheStore {
  private readonly entries = new Map<string, CacheEntry>();

  public async get<T = unknown>(key: string): Promise<T | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  public async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    if (typeof ttlMs === 'number' && ttlMs <= 0) {
      this.entries.delete(key);
      return;
    }
    const expiresAt = typeof ttlMs === 'number' ? Date.now() + ttlMs : undefined;
    this.entries.set(key, { value, expiresAt });
  }

  public async delete(key: string): Promise<boolean> {
    return this.entries.delete(key);
  }

  public async deleteByPrefix(prefix: string): Promise<number> {
    let removed = 0;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  public async clear(): Promise<void> {
    this.entries.clear();
  }

  public dispose(): void {
    this.entries.clear();
  }
}
