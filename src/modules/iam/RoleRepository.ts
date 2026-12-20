import * as crypto from 'crypto';
import type { DatabaseService } from '../datastore/database/DatabaseService';
import type { ICacheStore, IPubSubBus } from '../../contracts/distributed';
import type { LocalRoleModel } from './authz/types';
import { generateId } from '../../kernel/id';

export interface RoleRepositoryOptions {
  readonly appName?: string;
  readonly cache?: ICacheStore;
  readonly pubSub?: IPubSubBus;
  readonly cacheTtlMs?: number;
  readonly originId?: string;
}

const DEFAULT_CACHE_TTL_MS = 30_000;

/**
 * Persistence & cache repository for `_roles`, `_user_roles`, and `_user_permissions`.
 */
export class RoleRepository {
  private readonly appName: string;
  private readonly cache?: ICacheStore;
  private readonly pubSub?: IPubSubBus;
  private readonly cacheTtlMs: number;
  private readonly originId: string;
  private readonly userPermCache = new Map<string, string[]>();
  private pendingCacheClear: Promise<unknown> | null = null;
  private cacheVersion = 0;

  constructor(
    private readonly db: DatabaseService,
    options: RoleRepositoryOptions = {}
  ) {
    this.appName = options.appName || 'default';
    this.cache = options.cache;
    this.pubSub = options.pubSub;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.originId = options.originId || crypto.randomUUID();
  }

  public getInvalidationChannel(): string {
    return `iam:policy:invalidate:${this.appName}`;
  }

  private makeUserPermCacheKey(userId: string): string {
    return `iam:user_perms:${this.appName}:${String(userId || '').trim()}`;
  }

  /**
   * Clears ONLY the in-process user permission cache and bumps cacheVersion.
   * Does not delete keys from the shared distributed ICacheStore.
   */
  public clearLocalCache(userId?: string): void {
    this.cacheVersion++;
    if (!userId) {
      this.userPermCache.clear();
      return;
    }
    this.userPermCache.delete(String(userId).trim());
  }

  public clearCache(): void {
    this.clearLocalCache();
    if (this.cache) {
      const p = Promise.resolve(this.cache.deleteByPrefix(`iam:user_perms:${this.appName}:`)).catch(() => {});
      this.pendingCacheClear = p;
      void p.finally(() => {
        if (this.pendingCacheClear === p) this.pendingCacheClear = null;
      });
    }
  }

  public invalidateUserPermissionsCache(userId?: string, broadcast = true): void {
    if (!userId) {
      this.clearCache();
      if (broadcast && this.pubSub) {
        void Promise.resolve(
          this.pubSub.publish(this.getInvalidationChannel(), {
            type: 'user_perms_invalidated',
            originId: this.originId,
            appName: this.appName,
            timestamp: Date.now(),
          })
        ).catch(() => {});
      }
      return;
    }
    const cleanId = String(userId).trim();
    this.clearLocalCache(cleanId);
    if (this.cache) {
      const p = Promise.resolve(this.cache.delete(this.makeUserPermCacheKey(cleanId))).catch(() => {});
      this.pendingCacheClear = p;
      void p.finally(() => {
        if (this.pendingCacheClear === p) this.pendingCacheClear = null;
      });
    }
    if (broadcast && this.pubSub) {
      void Promise.resolve(
        this.pubSub.publish(this.getInvalidationChannel(), {
          type: 'user_perms_invalidated',
          originId: this.originId,
          userId: cleanId,
          appName: this.appName,
          timestamp: Date.now(),
        })
      ).catch(() => {});
    }
  }

  public mapRoleRow(row: any, memberCount?: number): LocalRoleModel {
    let perms: string[] = [];
    if (Array.isArray(row.permissions)) {
      perms = row.permissions.map((p: any) => String(p).trim()).filter(Boolean);
    } else if (typeof row.permissions === 'string') {
      try {
        const parsed = JSON.parse(row.permissions || '[]');
        if (Array.isArray(parsed)) {
          perms = parsed.map((p: any) => String(p).trim()).filter(Boolean);
        }
      } catch {
        perms = [];
      }
    }
    return {
      id: String(row.id),
      name: String(row.name),
      description: row.description !== undefined && row.description !== null ? String(row.description) : null,
      permissions: perms,
      ...(memberCount !== undefined ? { memberCount } : {}),
      created: String(row.created || ''),
      updated: String(row.updated || ''),
    };
  }

  private async safeQueryRows(sql: string): Promise<any[]> {
    try {
      return (await this.db.all<any>(sql)) || [];
    } catch {
      return [];
    }
  }

  public async listRoles(): Promise<LocalRoleModel[]> {
    try {
      const rows = await this.db.all<any>('SELECT * FROM _roles ORDER BY LOWER(name) ASC');
      const countRows = await this.safeQueryRows(
        'SELECT roleId, COUNT(*) AS cnt FROM _user_roles GROUP BY roleId'
      );
      const countMap = new Map<string, number>();
      for (const c of countRows) {
        countMap.set(String(c.roleId), Number(c.cnt || 0));
      }
      return (rows || []).map((r) => this.mapRoleRow(r, countMap.get(String(r.id)) || 0));
    } catch (err: any) {
      const msg = String(err?.message || '').toLowerCase();
      if (msg.includes('no such table') || msg.includes('does not exist') || msg.includes('invalid object name')) {
        return [];
      }
      throw err;
    }
  }

  public async getRole(idOrName: string): Promise<LocalRoleModel | null> {
    const clean = String(idOrName || '').trim();
    if (!clean) return null;
    try {
      const row = await this.db.get<any>(
        'SELECT * FROM _roles WHERE id = ? OR LOWER(name) = LOWER(?)',
        clean,
        clean
      );
      if (!row) return null;
      const cntRow = await this.db.get<any>(
        'SELECT COUNT(*) AS cnt FROM _user_roles WHERE roleId = ?',
        row.id
      );
      return this.mapRoleRow(row, Number(cntRow?.cnt || 0));
    } catch (err: any) {
      const msg = String(err?.message || '').toLowerCase();
      if (msg.includes('no such table') || msg.includes('does not exist') || msg.includes('invalid object name')) {
        return null;
      }
      throw err;
    }
  }

  public async findRoleByName(name: string, excludeId?: string): Promise<{ id: string } | undefined> {
    if (excludeId) {
      return this.db.get<{ id: string }>(
        'SELECT id FROM _roles WHERE LOWER(name) = LOWER(?) AND id != ?',
        name,
        excludeId
      );
    }
    return this.db.get<{ id: string }>('SELECT id FROM _roles WHERE LOWER(name) = LOWER(?)', name);
  }

  public async insertRole(params: {
    id: string;
    name: string;
    description: string | null;
    permissions: string[];
    now: string;
  }): Promise<void> {
    await this.db
      .prepare(
        'INSERT INTO _roles (id, name, description, permissions, created, updated) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(params.id, params.name, params.description, JSON.stringify(params.permissions), params.now, params.now);
  }

  public async updateRole(params: {
    id: string;
    name: string;
    description: string | null;
    permissions: string[];
    now: string;
  }): Promise<void> {
    await this.db
      .prepare('UPDATE _roles SET name = ?, description = ?, permissions = ?, updated = ? WHERE id = ?')
      .run(params.name, params.description, JSON.stringify(params.permissions), params.now, params.id);
  }

  public async deleteRole(roleId: string): Promise<void> {
    await this.db.prepare('DELETE FROM _user_roles WHERE roleId = ?').run(roleId);
    await this.db.prepare('DELETE FROM _roles WHERE id = ?').run(roleId);
  }

  public async getUserRoles(userId: string): Promise<LocalRoleModel[]> {
    try {
      const rows = await this.db.all<any>(
        `SELECT r.*
         FROM _user_roles ur
         INNER JOIN _roles r ON r.id = ur.roleId
         WHERE ur.userId = ?
         ORDER BY LOWER(r.name) ASC`,
        userId
      );
      return (rows || []).map((r) => this.mapRoleRow(r));
    } catch (err: any) {
      const msg = String(err?.message || '').toLowerCase();
      if (msg.includes('no such table') || msg.includes('does not exist') || msg.includes('invalid object name')) {
        return [];
      }
      throw err;
    }
  }

  public async getUserDirectPermissions(userId: string): Promise<string[]> {
    try {
      const rows = await this.db.all<{ permission: string }>(
        'SELECT permission FROM _user_permissions WHERE userId = ? ORDER BY permission ASC',
        userId
      );
      return (rows || []).map((r) => String(r.permission).trim()).filter(Boolean);
    } catch (err: any) {
      const msg = String(err?.message || '').toLowerCase();
      if (msg.includes('no such table') || msg.includes('does not exist') || msg.includes('invalid object name')) {
        return [];
      }
      throw err;
    }
  }

  public async replaceUserAccess(
    userId: string,
    resolvedRoles: LocalRoleModel[] | undefined,
    cleanPerms: string[] | undefined,
    now: string
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (resolvedRoles !== undefined) {
        await tx.prepare('DELETE FROM _user_roles WHERE userId = ?').run(userId);
        for (const role of resolvedRoles) {
          const id = generateId('uro');
          await tx
            .prepare('INSERT INTO _user_roles (id, userId, roleId, created) VALUES (?, ?, ?, ?)')
            .run(id, userId, role.id, now);
        }
      }

      if (cleanPerms !== undefined) {
        await tx.prepare('DELETE FROM _user_permissions WHERE userId = ?').run(userId);
        for (const perm of cleanPerms) {
          const id = generateId('upr');
          await tx
            .prepare('INSERT INTO _user_permissions (id, userId, permission, created) VALUES (?, ?, ?, ?)')
            .run(id, userId, perm, now);
        }
      }
    });
  }

  public async getEffectiveUserPermissions(userId: string): Promise<string[]> {
    const key = String(userId || '').trim();
    const cached = this.userPermCache.get(key);
    if (cached !== undefined) {
      return [...cached];
    }

    const loadVersion = this.cacheVersion;
    if (this.pendingCacheClear) {
      await this.pendingCacheClear;
    }
    if (this.cache && this.cacheVersion === loadVersion) {
      const distCached = await this.cache.get<string[]>(this.makeUserPermCacheKey(key));
      if (Array.isArray(distCached) && this.cacheVersion === loadVersion) {
        this.userPermCache.set(key, distCached);
        return [...distCached];
      }
    }

    const merged = new Set<string>();
    try {
      const rows = await this.db.all<{ permission: string }>(
        'SELECT permission FROM _user_permissions WHERE userId = ? ORDER BY permission ASC',
        userId
      );
      for (const r of rows || []) {
        const p = String(r.permission || '').trim();
        if (p) merged.add(p);
      }
    } catch (err: any) {
      const msg = String(err?.message || '').toLowerCase();
      if (!msg.includes('no such table') && !msg.includes('does not exist') && !msg.includes('invalid object name')) {
        throw err;
      }
    }
    try {
      const roleRows = await this.db.all<{ permissions: string }>(
        `SELECT r.permissions
         FROM _user_roles ur
         INNER JOIN _roles r ON r.id = ur.roleId
         WHERE ur.userId = ?`,
        userId
      );
      for (const row of roleRows || []) {
        const mapped = this.mapRoleRow(row);
        for (const p of mapped.permissions) {
          if (p) merged.add(p);
        }
      }
    } catch (err: any) {
      const msg = String(err?.message || '').toLowerCase();
      if (!msg.includes('no such table') && !msg.includes('does not exist') && !msg.includes('invalid object name')) {
        throw err;
      }
    }
    const perms = Array.from(merged).sort();
    if (this.cacheVersion === loadVersion) {
      this.userPermCache.set(key, perms);
      if (this.cache) {
        await this.cache.set(this.makeUserPermCacheKey(key), perms, this.cacheTtlMs).catch(() => {});
      }
    }
    return [...perms];
  }

  public async deleteUserPermissions(userId: string): Promise<void> {
    try {
      await this.db.prepare('DELETE FROM _user_permissions WHERE userId = ?').run(userId);
    } catch {
      // ignore if table not initialized
    }
    try {
      await this.db.prepare('DELETE FROM _user_roles WHERE userId = ?').run(userId);
    } catch {
      // ignore if table not initialized
    }
  }
}
