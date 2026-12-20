import { DatabaseService } from '../../datastore/database/DatabaseService';
import { RecordAfterEventContext } from '../../../kernel/events/types';
import { generateId } from '../../../kernel/id';

export interface AuditFieldDiff {
  old: any;
  new: any;
}

export type AuditDiffMap = Record<string, AuditFieldDiff>;

export interface AuditLogEntry {
  id: string;
  collection: string;
  recordId: string;
  action: 'create' | 'update' | 'delete';
  diff: AuditDiffMap;
  changedFields: string[];
  authId: string | null;
  authEmail: string | null;
  authCollection: string | null;
  actorId: string | null;
  authProvider: string | null;
  isAdmin: boolean;
  ip: string | null;
  userAgent: string | null;
  created: string;
}

export interface AuditQueryOptions {
  collection?: string;
  recordId?: string;
  action?: string;
  authId?: string;
  actorId?: string;
  search?: string;
  page?: number;
  perPage?: number;
}

export interface AuditListResult {
  items: AuditLogEntry[];
  totalItems: number;
  totalPages: number;
  page: number;
  perPage: number;
}

const REDACTED_FIELDS = new Set([
  'password',
  'passwordHash',
  'tokenKey',
  'secret',
  'apiKey',
  'token',
]);

const IGNORED_UPDATE_FIELDS = new Set(['updated']);

export class AuditLogService {
  constructor(private db: DatabaseService) {}

  /**
   * Generates a field-level JSON diff map comparing original and updated records.
   * Redacts sensitive credentials (passwords, tokens).
   */
  public computeDiff(
    action: 'create' | 'update' | 'delete',
    originalRecord?: Record<string, any> | null,
    currentRecord?: Record<string, any> | null
  ): { diff: AuditDiffMap; changedFields: string[] } {
    const diff: AuditDiffMap = {};
    const changedFields: string[] = [];

    if (action === 'create' && currentRecord) {
      for (const [key, val] of Object.entries(currentRecord)) {
        if (key === 'passwordHash' || key === 'tokenKey') continue;
        const isRedacted = REDACTED_FIELDS.has(key);
        diff[key] = {
          old: null,
          new: isRedacted ? '[REDACTED]' : val,
        };
        changedFields.push(key);
      }
      return { diff, changedFields };
    }

    if (action === 'delete' && originalRecord) {
      for (const [key, val] of Object.entries(originalRecord)) {
        if (key === 'passwordHash' || key === 'tokenKey') continue;
        const isRedacted = REDACTED_FIELDS.has(key);
        diff[key] = {
          old: isRedacted ? '[REDACTED]' : val,
          new: null,
        };
        changedFields.push(key);
      }
      return { diff, changedFields };
    }

    if (action === 'update' && originalRecord && currentRecord) {
      const allKeys = new Set([
        ...Object.keys(originalRecord),
        ...Object.keys(currentRecord),
      ]);

      for (const key of allKeys) {
        if (IGNORED_UPDATE_FIELDS.has(key)) continue;
        if (key === 'passwordHash' || key === 'tokenKey') continue;

        const oldVal = originalRecord[key];
        const newVal = currentRecord[key];

        const isOldUndefined = oldVal === undefined;
        const isNewUndefined = newVal === undefined;

        if (isOldUndefined && isNewUndefined) continue;

        const hasChanged =
          isOldUndefined !== isNewUndefined ||
          JSON.stringify(oldVal) !== JSON.stringify(newVal);

        if (hasChanged) {
          const isRedacted = REDACTED_FIELDS.has(key);
          diff[key] = {
            old: isRedacted ? (oldVal ? '[REDACTED]' : null) : oldVal ?? null,
            new: isRedacted ? (newVal ? '[REDACTED]' : null) : newVal ?? null,
          };
          changedFields.push(key);
        }
      }
    }

    changedFields.sort();
    return { diff, changedFields };
  }

  /**
   * Handler invoked by EventBus lifecycle hooks (onRecordAfterCreate/Update/Delete).
   */
  public async handleRecordEvent(
    action: 'create' | 'update' | 'delete',
    ctx: RecordAfterEventContext
  ): Promise<void> {
    try {
      if (this.db.isDatabaseLocked() || !this.db.isOpen()) return;
      const recordId = ctx.record?.id || ctx.originalRecord?.id;
      if (!recordId) return;

      const oldRecord = action === 'delete' ? (ctx.originalRecord || ctx.record) : ctx.originalRecord;
      const currentRecord = action === 'delete' ? null : ctx.record;

      const { diff, changedFields } = this.computeDiff(
        action,
        oldRecord,
        currentRecord
      );

      // Skip logging updates with 0 changed fields
      if (action === 'update' && changedFields.length === 0) {
        return;
      }

      const id = generateId('aud');
      const now = new Date().toISOString();

      const authObj = ctx.auth as any;
      const authId = authObj?.id || null;
      const authEmail = authObj?.email || null;
      const authCollection =
        authObj?.collection ||
        (authObj?.isApiKey
          ? '_api_keys'
          : authObj?.isAdmin && !authObj?.elevatedByPolicy
            ? '_admins'
            : authObj
              ? '_users'
              : null);
      const actorId = authObj?.actor?.sub ?? null;
      const authProvider =
        authObj?.authProvider ?? (authObj?.isApiKey ? 'api_key' : authObj ? 'local' : null);
      const isAdmin = authObj?.isAdmin ? 1 : 0;

      const httpReq = ctx.httpContext;
      const ip = httpReq?.ip || httpReq?.raw?.socket?.remoteAddress || null;
      const userAgent = httpReq?.headers
        ? httpReq.headers['user-agent'] || null
        : null;

      await this.db.prepare(`
        INSERT INTO _audit_logs (
          id, collection, recordId, action, diff, changedFields,
          authId, authEmail, authCollection, actorId, authProvider, isAdmin, ip, userAgent, created
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        ctx.collection,
        recordId,
        action,
        JSON.stringify(diff),
        JSON.stringify(changedFields),
        authId,
        authEmail,
        authCollection,
        actorId,
        authProvider,
        isAdmin,
        ip,
        userAgent,
        now
      );
    } catch (err) {
      // Don't let audit log errors crash record operations
      console.error('[AuditLogService] Error logging change:', err);
    }
  }

  /**
   * Retrieves chronological audit history for a single record.
   */
  public async getRecordHistory(
    collection: string,
    recordId: string,
    page = 1,
    perPage = 25
  ): Promise<AuditListResult> {
    return this.getGlobalLogs({
      collection,
      recordId,
      page,
      perPage,
    });
  }

  /**
   * Retrieves global audit logs across all collections with filtering and pagination.
   */
  public async getGlobalLogs(options: AuditQueryOptions = {}): Promise<AuditListResult> {
    const page = Math.max(1, Number(options.page) || 1);
    const perPage = Math.min(100, Math.max(1, Number(options.perPage) || 25));
    const offset = (page - 1) * perPage;

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (options.collection) {
      whereClauses.push('collection = ?');
      params.push(options.collection);
    }

    if (options.recordId) {
      whereClauses.push('recordId = ?');
      params.push(options.recordId);
    }

    if (options.action && options.action !== 'all') {
      whereClauses.push('action = ?');
      params.push(options.action.toLowerCase());
    }

    if (options.authId) {
      whereClauses.push('authId = ?');
      params.push(options.authId);
    }

    if (options.actorId) {
      whereClauses.push('actorId = ?');
      params.push(options.actorId);
    }

    if (options.search && options.search.trim()) {
      const term = `%${options.search.trim()}%`;
      whereClauses.push('(recordId LIKE ? OR authEmail LIKE ? OR changedFields LIKE ? OR diff LIKE ?)');
      params.push(term, term, term, term);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const baseSql = `SELECT * FROM _audit_logs ${whereSql} ORDER BY created DESC`;
    const paginatedSql = this.db.dialect.paginate(baseSql, perPage, offset);

    const [cRow, rows] = await Promise.all([
      this.db.get<{ count: number }>(`SELECT COUNT(*) as count FROM _audit_logs ${whereSql}`, ...params),
      this.db.all<any>(paginatedSql, ...params)
    ]);

    const totalItems = cRow?.count || 0;
    const totalPages = Math.ceil(totalItems / perPage);
    const items: AuditLogEntry[] = (rows || []).map((r) => ({
      id: r.id,
      collection: r.collection,
      recordId: r.recordId,
      action: r.action,
      diff: this.safeParseJson(r.diff, {}),
      changedFields: this.safeParseJson(r.changedFields, []),
      authId: r.authId || null,
      authEmail: r.authEmail || null,
      authCollection: r.authCollection || null,
      actorId: r.actorId || null,
      authProvider: r.authProvider || null,
      isAdmin: Boolean(r.isAdmin),
      ip: r.ip || null,
      userAgent: r.userAgent || null,
      created: r.created,
    }));

    return {
      items,
      totalItems,
      totalPages,
      page,
      perPage,
    };
  }

  /**
   * Prunes audit logs older than a given number of days.
   */
  public async pruneLogs(olderThanDays: number): Promise<number> {
    const cutoff = new Date(Date.now() - olderThanDays * 86400000).toISOString();
    const result = await this.db.run('DELETE FROM _audit_logs WHERE created < ?', cutoff);
    return Number(result.changes);
  }

  private safeParseJson<T>(raw: string, fallback: T): T {
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }
}
