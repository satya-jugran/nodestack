import * as jwt from 'jsonwebtoken';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { ICacheStore } from '../../contracts/distributed';
import type { AuthClaims } from '../../contracts/iam';
import { UnauthorizedError } from '../../kernel/errors/AppError';

export interface CachedAdminTokenKey {
  readonly tokenKey: string;
  readonly isSuperAdmin?: boolean;
  readonly disabled?: boolean;
  readonly expiresAt: number;
}

export interface TokenServiceOptions {
  readonly appName?: string;
  readonly cache?: ICacheStore;
  readonly cacheTtlMs?: number;
  readonly maxLocalEntries?: number;
}

/**
 * Handles JWT issuance, cryptographic verification, and admin token-key caching
 * (with optional distributed `ICacheStore` backing for multi-node deployments).
 */
export class TokenService {
  private readonly appName: string;
  private readonly cache?: ICacheStore;
  private readonly cacheTtlMs: number;
  private readonly maxLocalEntries: number;
  private readonly localAdminCache = new Map<string, CachedAdminTokenKey>();
  private pendingCacheClear: Promise<unknown> | null = null;

  constructor(
    private readonly config: ConfigService,
    options: TokenServiceOptions = {}
  ) {
    this.appName = options.appName || 'default';
    this.cache = options.cache;
    this.cacheTtlMs = options.cacheTtlMs ?? 30_000;
    this.maxLocalEntries = options.maxLocalEntries ?? 5_000;
  }

  private getDistributedKey(adminId: string): string {
    return `iam:admin_tk:${this.appName}:${adminId}`;
  }

  public sign(claims: AuthClaims, expiresIn: string | number = '7d'): string {
    return jwt.sign(claims, this.config.jwtSecret, { expiresIn: expiresIn as any });
  }

  public signRaw(payload: Record<string, any>, expiresIn: string | number = '24h'): string {
    return jwt.sign(payload, this.config.jwtSecret, { expiresIn: expiresIn as any });
  }

  public verify(token: string): AuthClaims {
    try {
      return jwt.verify(token, this.config.jwtSecret) as AuthClaims;
    } catch {
      throw new UnauthorizedError('Invalid or expired authentication token');
    }
  }

  public verifyRaw<T = Record<string, any>>(token: string, errorMessage = 'Invalid or expired token'): T {
    try {
      return jwt.verify(token, this.config.jwtSecret) as T;
    } catch {
      throw new UnauthorizedError(errorMessage);
    }
  }

  public async getCachedAdminEntry(adminId: string): Promise<CachedAdminTokenKey | null> {
    const local = this.localAdminCache.get(adminId);
    if (local) {
      if (Date.now() > local.expiresAt) {
        this.localAdminCache.delete(adminId);
      } else {
        this.localAdminCache.delete(adminId);
        this.localAdminCache.set(adminId, local);
        return local;
      }
    }

    if (this.pendingCacheClear) {
      await this.pendingCacheClear;
    }
    if (this.cache) {
      const dist = await this.cache.get<CachedAdminTokenKey>(this.getDistributedKey(adminId));
      if (dist && Date.now() <= dist.expiresAt) {
        this.setLocalAdminEntry(adminId, dist);
        return dist;
      }
    }

    return null;
  }

  private setLocalAdminEntry(adminId: string, entry: CachedAdminTokenKey): void {
    this.localAdminCache.delete(adminId);
    if (this.localAdminCache.size >= this.maxLocalEntries) {
      const oldest = this.localAdminCache.keys().next().value;
      if (oldest) this.localAdminCache.delete(oldest);
    }
    this.localAdminCache.set(adminId, entry);
  }

  public setCachedAdminEntry(adminId: string, tokenKey: string, isSuperAdmin?: boolean, disabled = false): void {
    const entry: CachedAdminTokenKey = {
      tokenKey,
      isSuperAdmin,
      disabled,
      expiresAt: Date.now() + this.cacheTtlMs,
    };
    this.setLocalAdminEntry(adminId, entry);
    if (this.cache) {
      void Promise.resolve(this.cache.set(this.getDistributedKey(adminId), entry, this.cacheTtlMs)).catch(() => {});
    }
  }

  /**
   * Evicts ONLY the in-process LRU admin token-key cache without touching the shared ICacheStore.
   * Used for remote pub/sub revocation delivery and single-node shutdown.
   */
  public evictLocalAdminCache(adminId?: string): void {
    if (adminId) {
      this.localAdminCache.delete(adminId);
      return;
    }
    this.localAdminCache.clear();
  }

  public invalidateAdminCache(adminId?: string): void {
    if (adminId) {
      this.localAdminCache.delete(adminId);
      if (this.cache) {
        const p = Promise.resolve(this.cache.delete(this.getDistributedKey(adminId))).catch(() => {});
        this.pendingCacheClear = p;
        void p.finally(() => {
          if (this.pendingCacheClear === p) this.pendingCacheClear = null;
        });
      }
      return;
    }
    this.localAdminCache.clear();
    if (this.cache) {
      const p = Promise.resolve(this.cache.deleteByPrefix(`iam:admin_tk:${this.appName}:`)).catch(() => {});
      this.pendingCacheClear = p;
      void p.finally(() => {
        if (this.pendingCacheClear === p) this.pendingCacheClear = null;
      });
    }
  }
}
