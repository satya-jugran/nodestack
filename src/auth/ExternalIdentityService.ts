import * as crypto from 'crypto';
import { DatabaseService } from '../database/DatabaseService';
import { SchemaService } from '../schema/SchemaService';
import { CollectionModel } from '../schema/models/Collection';
import type { AuthorizationService } from '../authz/AuthorizationService';

export const EXTERNAL_IDENTITIES_COLLECTION = '_identities';
export const EXTERNAL_IDENTITIES_SELF_READ_POLICY_ID = 'pol_identities_self_read';

export interface ExternalIdentityRecord {
  id: string;
  issuer: string;
  subject: string;
  email: string;
  lastSeenAt: string;
}

interface CachedIdentityEntry {
  record: ExternalIdentityRecord;
  lastSyncedAt: number;
}

/**
 * Maps external OIDC identities `(issuer, subject)` to stable internal NodeStack record IDs
 * stored in the `_identities` system collection so apps can use native `relation` fields
 * and `?expand=` regardless of upstream IdP `sub` formatting.
 */
export class ExternalIdentityService {
  private readonly maxCacheEntries = 10_000;
  private readonly lastSeenThrottleMs = 5 * 60 * 1000;

  private cache = new Map<string, CachedIdentityEntry>();
  private inFlight = new Map<string, Promise<ExternalIdentityRecord>>();
  private ensurePromise?: Promise<CollectionModel>;

  constructor(
    private readonly db: DatabaseService,
    private readonly schema: SchemaService,
    private authz?: AuthorizationService
  ) {}

  public setAuthorizationService(authz: AuthorizationService): void {
    this.authz = authz;
  }

  public static computeIdentityKey(issuer: string, subject: string): string {
    return crypto.createHash('sha256').update(`${issuer}\0${subject}`, 'utf8').digest('hex');
  }

  /**
   * Idempotently registers the `_identities` system collection for apps using External OIDC or Hybrid auth.
   */
  public async ensureCollection(): Promise<CollectionModel> {
    if (this.ensurePromise) {
      return this.ensurePromise;
    }

    const promise = Promise.resolve()
      .then(async () => {
        const col = await Promise.resolve(
          this.schema.registerSystemCollection({
            id: 'c_identities_system',
            name: EXTERNAL_IDENTITIES_COLLECTION,
            type: 'base',
            system: true,
            rlsEnabled: true,
            schema: [
              { id: 'f_ident_key', name: 'identityKey', type: 'text', required: true, unique: true },
              { id: 'f_ident_issuer', name: 'issuer', type: 'text', required: true },
              { id: 'f_ident_subject', name: 'subject', type: 'text', required: true },
              { id: 'f_ident_email', name: 'email', type: 'text', required: false },
              { id: 'f_ident_last_seen', name: 'lastSeenAt', type: 'date', required: false },
            ],
          })
        );
        if (!col.rlsEnabled) {
          await Promise.resolve(this.schema.updateCollection(col.id, { rlsEnabled: true }));
        }
        if (this.authz) {
          await this.authz.ensureSystemPolicy({
            id: EXTERNAL_IDENTITIES_SELF_READ_POLICY_ID,
            name: 'Identities Self Read',
            description: 'Allows authenticated external OIDC users to read their own _identities mapping record.',
            enabled: true,
            subjectType: 'authenticated',
            subjectValue: null,
            resourceType: 'collection',
            resourceName: EXTERNAL_IDENTITIES_COLLECTION,
            actions: ['list', 'view'],
            rowScope: 'filtered',
            condition: 'id = @request.auth.identityId',
          });
        }
        return col;
      })
      .catch((err) => {
        this.ensurePromise = undefined;
        throw err;
      });

    this.ensurePromise = promise;
    return promise;
  }

  /**
   * Resolves or lazily provisions a `_identities` record for a verified `(issuer, subject)` pair.
   */
  public async resolveOrCreate(
    issuer: string,
    subject: string,
    email?: string
  ): Promise<ExternalIdentityRecord> {
    const cleanIssuer = String(issuer || '').trim();
    const cleanSubject = String(subject || '').trim();
    const cleanEmail = String(email || '').trim();
    const identityKey = ExternalIdentityService.computeIdentityKey(cleanIssuer, cleanSubject);
    const nowMs = Date.now();

    const cached = this.cache.get(identityKey);
    if (cached) {
      // Refresh LRU position
      this.setCachedEntry(identityKey, cached);
      const emailChanged = Boolean(cleanEmail && cleanEmail !== cached.record.email);
      const shouldThrottleTouch = nowMs - cached.lastSyncedAt < this.lastSeenThrottleMs;
      if (!emailChanged && shouldThrottleTouch) {
        return cached.record;
      }
    }

    const existingInFlight = this.inFlight.get(identityKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const work = this.resolveOrCreateInternal(
      identityKey,
      cleanIssuer,
      cleanSubject,
      cleanEmail,
      cached
    ).finally(() => {
      if (this.inFlight.get(identityKey) === work) {
        this.inFlight.delete(identityKey);
      }
    });

    this.inFlight.set(identityKey, work);
    return work;
  }

  private async resolveOrCreateInternal(
    identityKey: string,
    issuer: string,
    subject: string,
    email: string,
    cached?: CachedIdentityEntry
  ): Promise<ExternalIdentityRecord> {
    await this.ensureCollection();

    const dialect = this.db.dialect;
    const tbl = dialect.quoteIdentifier(EXTERNAL_IDENTITIES_COLLECTION);
    const colId = dialect.quoteIdentifier('id');
    const colKey = dialect.quoteIdentifier('identityKey');
    const colIssuer = dialect.quoteIdentifier('issuer');
    const colSubject = dialect.quoteIdentifier('subject');
    const colEmail = dialect.quoteIdentifier('email');
    const colLastSeen = dialect.quoteIdentifier('lastSeenAt');
    const colCreated = dialect.quoteIdentifier('created');
    const colUpdated = dialect.quoteIdentifier('updated');

    const nowIso = new Date().toISOString();

    if (cached) {
      const nextEmail = email || cached.record.email;
      const updateRes = await this.db.run(
        `UPDATE ${tbl} SET ${colEmail} = ?, ${colLastSeen} = ?, ${colUpdated} = ? WHERE ${colId} = ?`,
        nextEmail,
        nowIso,
        nowIso,
        cached.record.id
      );
      if (updateRes && Number(updateRes.changes) > 0) {
        const refreshed: ExternalIdentityRecord = {
          ...cached.record,
          email: nextEmail,
          lastSeenAt: nowIso,
        };
        this.setCachedEntry(identityKey, { record: refreshed, lastSyncedAt: Date.now() });
        return refreshed;
      }
      // Row was removed out-of-band (e.g. direct SQL delete or restore); evict stale entry and re-resolve
      this.cache.delete(identityKey);
    }

    const existingRow = await this.findByIdentityKey(identityKey);
    if (existingRow) {
      const nextEmail = email || existingRow.email;
      const shouldUpdate =
        Boolean(email && email !== existingRow.email) ||
        !existingRow.lastSeenAt ||
        Date.now() - Date.parse(existingRow.lastSeenAt) >= this.lastSeenThrottleMs;

      if (shouldUpdate) {
        await this.db.run(
          `UPDATE ${tbl} SET ${colEmail} = ?, ${colLastSeen} = ?, ${colUpdated} = ? WHERE ${colId} = ?`,
          nextEmail,
          nowIso,
          nowIso,
          existingRow.id
        );
      }

      const record: ExternalIdentityRecord = {
        id: existingRow.id,
        issuer: existingRow.issuer,
        subject: existingRow.subject,
        email: nextEmail,
        lastSeenAt: shouldUpdate ? nowIso : existingRow.lastSeenAt || nowIso,
      };
      this.setCachedEntry(identityKey, { record, lastSyncedAt: Date.now() });
      return record;
    }

    const newId = `id_${crypto.randomBytes(6).toString('hex')}`;
    try {
      await this.db.run(
        `INSERT INTO ${tbl} (${colId}, ${colKey}, ${colIssuer}, ${colSubject}, ${colEmail}, ${colLastSeen}, ${colCreated}, ${colUpdated}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        newId,
        identityKey,
        issuer,
        subject,
        email,
        nowIso,
        nowIso,
        nowIso
      );

      const created: ExternalIdentityRecord = {
        id: newId,
        issuer,
        subject,
        email,
        lastSeenAt: nowIso,
      };
      this.setCachedEntry(identityKey, { record: created, lastSyncedAt: Date.now() });
      return created;
    } catch (err) {
      // Handle concurrent unique-key insert races by re-selecting the winning row
      const raced = await this.findByIdentityKey(identityKey);
      if (raced) {
        this.setCachedEntry(identityKey, { record: raced, lastSyncedAt: Date.now() });
        return raced;
      }
      throw err;
    }
  }

  private async findByIdentityKey(identityKey: string): Promise<ExternalIdentityRecord | undefined> {
    const dialect = this.db.dialect;
    const tbl = dialect.quoteIdentifier(EXTERNAL_IDENTITIES_COLLECTION);
    const colId = dialect.quoteIdentifier('id');
    const colIssuer = dialect.quoteIdentifier('issuer');
    const colSubject = dialect.quoteIdentifier('subject');
    const colEmail = dialect.quoteIdentifier('email');
    const colLastSeen = dialect.quoteIdentifier('lastSeenAt');
    const colKey = dialect.quoteIdentifier('identityKey');
    const row = await this.db.get<any>(
      `SELECT ${colId}, ${colIssuer}, ${colSubject}, ${colEmail}, ${colLastSeen} FROM ${tbl} WHERE ${colKey} = ?`,
      identityKey
    );
    if (!row) return undefined;
    return {
      id: String(row.id),
      issuer: String(row.issuer || ''),
      subject: String(row.subject || ''),
      email: String(row.email || ''),
      lastSeenAt: String(row.lastSeenAt || ''),
    };
  }

  public invalidateByRecord(record?: Record<string, any>): void {
    if (!record) {
      this.cache.clear();
      return;
    }
    if (typeof record.identityKey === 'string' && record.identityKey) {
      this.cache.delete(record.identityKey);
    }
    if (typeof record.issuer === 'string' && typeof record.subject === 'string') {
      const key = ExternalIdentityService.computeIdentityKey(record.issuer, record.subject);
      this.cache.delete(key);
    }
    if (typeof record.id === 'string' && record.id) {
      for (const [k, v] of this.cache.entries()) {
        if (v.record.id === record.id) {
          this.cache.delete(k);
        }
      }
    }
  }

  public clearCache(): void {
    this.cache.clear();
    this.inFlight.clear();
    this.ensurePromise = undefined;
  }

  private setCachedEntry(key: string, entry: CachedIdentityEntry): void {
    this.cache.delete(key);
    if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(key, entry);
  }
}
