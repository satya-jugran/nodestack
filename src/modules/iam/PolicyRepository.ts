import * as crypto from 'crypto';
import type { DatabaseService } from '../datastore/database/DatabaseService';
import type { ICacheStore, IPubSubBus } from '../../contracts/distributed';
import type { AccessSubjectMode, PolicyResourceType, ResourceAccessModel, ResourceAccessRule } from './authz/types';
import { deriveScopesForRules } from './authz/canonicalScopes';
import { generateId } from '../../kernel/id';

export interface PolicyRepositoryOptions {
  readonly appName?: string;
  readonly cache?: ICacheStore;
  readonly pubSub?: IPubSubBus;
  readonly cacheTtlMs?: number;
  readonly originId?: string;
}

const DEFAULT_CACHE_TTL_MS = 30_000;

/**
 * Persistence & cache repository for `_resource_access` policies.
 * Coordinates local memoization with optional distributed `ICacheStore` and `IPubSubBus`.
 */
export class PolicyRepository {
  private readonly appName: string;
  private readonly cache?: ICacheStore;
  private readonly pubSub?: IPubSubBus;
  private readonly cacheTtlMs: number;
  private readonly originId: string;
  private accessCache: Map<string, ResourceAccessModel> | null = null;
  private loadPromise: Promise<Map<string, ResourceAccessModel>> | null = null;
  private pendingCacheDelete: Promise<unknown> | null = null;
  private cacheVersion = 0;

  constructor(
    private readonly db: DatabaseService,
    options: PolicyRepositoryOptions = {}
  ) {
    this.appName = options.appName || 'default';
    this.cache = options.cache;
    this.pubSub = options.pubSub;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.originId = options.originId || crypto.randomUUID();
  }

  public getOriginId(): string {
    return this.originId;
  }

  public getInvalidationChannel(): string {
    return `iam:policy:invalidate:${this.appName}`;
  }

  private getDistributedCacheKey(): string {
    return `iam:resource_access:${this.appName}`;
  }

  public makeCacheKey(resourceType: PolicyResourceType, resourceName: string): string {
    const normName = resourceType === 'app' ? '*' : String(resourceName || '').trim().toLowerCase();
    return `${resourceType}:${normName}`;
  }

  public clearLocalCache(): void {
    this.cacheVersion++;
    this.accessCache = null;
    this.loadPromise = null;
  }

  public clearCache(): void {
    this.clearLocalCache();
    if (this.cache) {
      const delPromise = Promise.resolve(this.cache.delete(this.getDistributedCacheKey())).catch(() => {});
      this.pendingCacheDelete = delPromise;
      void delPromise.finally(() => {
        if (this.pendingCacheDelete === delPromise) {
          this.pendingCacheDelete = null;
        }
      });
    }
  }

  public async invalidate(broadcast = true): Promise<void> {
    this.clearLocalCache();
    if (this.cache) {
      const delPromise = Promise.resolve(this.cache.delete(this.getDistributedCacheKey())).catch(() => {});
      this.pendingCacheDelete = delPromise;
      try {
        await delPromise;
      } finally {
        if (this.pendingCacheDelete === delPromise) {
          this.pendingCacheDelete = null;
        }
      }
    }
    if (broadcast && this.pubSub) {
      await Promise.resolve(
        this.pubSub.publish(this.getInvalidationChannel(), {
          type: 'policy_invalidated',
          originId: this.originId,
          appName: this.appName,
          timestamp: Date.now(),
        })
      ).catch(() => {});
    }
  }

  public mapRow(row: any): ResourceAccessModel {
    let parsedRules: ResourceAccessRule[] = [];
    if (Array.isArray(row.rules)) {
      parsedRules = row.rules;
    } else if (typeof row.rules === 'string') {
      try {
        const raw = JSON.parse(row.rules || '[]');
        if (Array.isArray(raw)) {
          parsedRules = raw.map((r: any) => ({
            id: String(r.id || generateId('rul')),
            subject: r.subject as AccessSubjectMode,
            actions: Array.isArray(r.actions) ? r.actions : [],
            rowScope: r.rowScope === 'filtered' ? 'filtered' : 'all',
            condition:
              typeof r.condition === 'string' && r.condition.trim().length > 0 ? r.condition.trim() : null,
          }));
        }
      } catch {
        parsedRules = [];
      }
    }

    const resourceType = row.resourceType as PolicyResourceType;
    const resourceName = resourceType === 'app' ? '*' : String(row.resourceName || '').trim();
    const enabled = Boolean(row.enabled);

    return {
      id: String(row.id),
      resourceType,
      resourceName,
      enabled,
      rules: parsedRules,
      canonicalScopes: enabled ? deriveScopesForRules(resourceType, resourceName, parsedRules) : [],
      system: Boolean(row.system),
      created: String(row.created || ''),
      updated: String(row.updated || ''),
    };
  }

  public async loadAll(): Promise<Map<string, ResourceAccessModel>> {
    if (this.accessCache !== null) {
      return this.accessCache;
    }
    if (this.loadPromise) {
      return this.loadPromise;
    }

    const loadVersion = this.cacheVersion;
    let promise: Promise<Map<string, ResourceAccessModel>> | null = null;
    promise = (async () => {
      try {
        if (this.pendingCacheDelete) {
          await this.pendingCacheDelete;
        }
        if (this.cache && this.cacheVersion === loadVersion) {
          const cachedEntries = await this.cache.get<ResourceAccessModel[]>(this.getDistributedCacheKey());
          if (Array.isArray(cachedEntries) && this.cacheVersion === loadVersion) {
            const map = new Map<string, ResourceAccessModel>();
            for (const model of cachedEntries) {
              map.set(this.makeCacheKey(model.resourceType, model.resourceName), model);
            }
            this.accessCache = map;
            return map;
          }
        }

        const rows = await this.db.all<any>(
          'SELECT * FROM _resource_access ORDER BY resourceType ASC, resourceName ASC'
        );
        const map = new Map<string, ResourceAccessModel>();
        const models: ResourceAccessModel[] = [];
        for (const r of rows || []) {
          const model = this.mapRow(r);
          map.set(this.makeCacheKey(model.resourceType, model.resourceName), model);
          models.push(model);
        }
        if (this.cacheVersion === loadVersion) {
          this.accessCache = map;
          if (this.cache) {
            await this.cache.set(this.getDistributedCacheKey(), models, this.cacheTtlMs).catch(() => {});
          }
        }
        return map;
      } catch (err: any) {
        const msg = String(err?.message || '').toLowerCase();
        if (msg.includes('no such table') || msg.includes('does not exist') || msg.includes('invalid object name')) {
          return new Map<string, ResourceAccessModel>();
        }
        throw err;
      } finally {
        if (this.loadPromise === promise) {
          this.loadPromise = null;
        }
      }
    })();

    this.loadPromise = promise;
    return promise;
  }

  public async findRaw(resourceType: PolicyResourceType, resourceName: string): Promise<any | undefined> {
    return this.db
      .prepare('SELECT id, enabled, system FROM _resource_access WHERE resourceType = ? AND LOWER(resourceName) = LOWER(?)')
      .get(resourceType, resourceName);
  }

  public async upsert(params: {
    existingId?: string;
    resourceType: PolicyResourceType;
    resourceName: string;
    enabled: boolean;
    rules: ResourceAccessRule[];
    system: boolean;
    now: string;
  }): Promise<void> {
    if (params.existingId) {
      await this.db
        .prepare(
          `UPDATE _resource_access
           SET resourceName = ?, enabled = ?, rules = ?, updated = ?
           WHERE id = ?`
        )
        .run(
          params.resourceName,
          params.enabled ? 1 : 0,
          JSON.stringify(params.rules),
          params.now,
          params.existingId
        );
    } else {
      const id = generateId('acc');
      await this.db
        .prepare(
          `INSERT INTO _resource_access
           (id, resourceType, resourceName, enabled, rules, system, created, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          params.resourceType,
          params.resourceName,
          params.enabled ? 1 : 0,
          JSON.stringify(params.rules),
          params.system ? 1 : 0,
          params.now,
          params.now
        );
    }
  }

  public async setEnabledById(id: string, enabled: boolean, now: string): Promise<void> {
    await this.db
      .prepare('UPDATE _resource_access SET enabled = ?, updated = ? WHERE id = ?')
      .run(enabled ? 1 : 0, now, id);
  }

  public async delete(resourceType: PolicyResourceType, resourceName: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM _resource_access WHERE resourceType = ? AND LOWER(resourceName) = LOWER(?)')
      .run(resourceType, resourceName);
  }

  public async rename(resourceType: PolicyResourceType, oldName: string, newName: string, now: string): Promise<void> {
    await this.db
      .prepare(
        'UPDATE _resource_access SET resourceName = ?, updated = ? WHERE resourceType = ? AND LOWER(resourceName) = LOWER(?)'
      )
      .run(newName, now, resourceType, oldName);
  }
}
