import type { IIdempotencyStore, IdempotencyRecord } from '../../contracts/distributed';

interface Slot {
  status: 'in_progress' | 'completed';
  requestHash: string;
  expiresAt: number;
  record?: IdempotencyRecord;
}

/**
 * Default single-node in-memory implementation of IIdempotencyStore.
 * Swappable via DI (`TOKENS.IdempotencyStore`) for durable or shared backends.
 */
export class InMemoryIdempotencyStore implements IIdempotencyStore {
  private readonly slots = new Map<string, Slot>();

  private purgeIfExpired(key: string, now = Date.now()): void {
    const existing = this.slots.get(key);
    if (existing && existing.expiresAt <= now) {
      this.slots.delete(key);
    }
  }

  public async get(scopeKey: string): Promise<IdempotencyRecord | undefined> {
    this.purgeIfExpired(scopeKey);
    const slot = this.slots.get(scopeKey);
    return slot?.status === 'completed' ? slot.record : undefined;
  }

  public async tryBegin(
    scopeKey: string,
    requestHash: string,
    ttlMs: number
  ): Promise<'acquired' | 'in_progress' | 'completed' | 'conflict'> {
    const now = Date.now();
    this.purgeIfExpired(scopeKey, now);
    const existing = this.slots.get(scopeKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return 'conflict';
      }
      return existing.status === 'completed' ? 'completed' : 'in_progress';
    }
    this.slots.set(scopeKey, {
      status: 'in_progress',
      requestHash,
      expiresAt: now + Math.max(1, ttlMs),
    });
    return 'acquired';
  }

  public async complete(
    scopeKey: string,
    record: Omit<IdempotencyRecord, 'key' | 'createdAt' | 'expiresAt'>,
    ttlMs: number
  ): Promise<void> {
    const now = Date.now();
    const expiresAt = now + Math.max(1, ttlMs);
    const fullRecord: IdempotencyRecord = {
      key: scopeKey,
      ...record,
      createdAt: now,
      expiresAt,
    };
    this.slots.set(scopeKey, {
      status: 'completed',
      requestHash: record.requestHash,
      expiresAt,
      record: fullRecord,
    });
  }

  public async release(scopeKey: string): Promise<void> {
    this.slots.delete(scopeKey);
  }

  public dispose(): void {
    this.slots.clear();
  }
}
