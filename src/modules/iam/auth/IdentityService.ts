import * as crypto from 'crypto';
import { DatabaseService } from '../../datastore/database/DatabaseService';
import { UserService, RawUserRow, UserIdentitySummary } from './UserService';
import type { IPolicyEvaluator } from '../../../contracts/iam';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../../kernel/errors/AppError';
import { generateId } from '../../../kernel/id';

export type IdentityProviderType = 'oauth2' | 'external_oidc';

export interface ResolveIdentityInput {
  providerType: IdentityProviderType;
  provider: string;
  issuer: string;
  subject: string;
  email?: string | null;
  emailVerified?: boolean;
  displayName?: string | null;
  avatar?: string | null;
  autoLinkVerifiedEmail?: boolean;
  defaultRoleIds?: string[];
}

export interface ResolvedIdentityResult {
  user: RawUserRow;
  identity: UserIdentitySummary;
  isNew: boolean;
}

interface CachedIdentityEntry {
  identity: UserIdentitySummary;
  lastSyncedAt: number;
}

/**
 * Unified External Identity Link Service (`_identities` -> `_users`).
 * Resolves and atomically JIT-provisions OAuth2 and External OIDC principals into `_users`
 * with LRU caching, per-identityKey in-flight deduplication, throttled `lastSeenAt` writes,
 * and fail-closed verified-email-only cross-provider account linking.
 */
export class IdentityService {
  private readonly maxCacheEntries = 10_000;
  private readonly lastSeenThrottleMs = 5 * 60 * 1000;

  private readonly cache = new Map<string, CachedIdentityEntry>();
  private readonly inFlight = new Map<string, Promise<ResolvedIdentityResult>>();

  constructor(
    private readonly db: DatabaseService,
    private readonly users: UserService,
    private authz?: IPolicyEvaluator
  ) {
    this.users.onUserDeleted((userId) => {
      this.invalidateByUserId(userId);
    });
  }

  public setAuthorizationService(authz: IPolicyEvaluator): void {
    this.authz = authz;
  }

  public static computeIdentityKey(
    providerType: IdentityProviderType,
    issuer: string,
    subject: string
  ): string {
    return crypto
      .createHash('sha256')
      .update(`${providerType}\0${issuer}\0${subject}`, 'utf8')
      .digest('hex');
  }

  private boolDbVal(val: boolean): boolean | number {
    return this.db.dialect?.name === 'postgres' ? Boolean(val) : val ? 1 : 0;
  }

  public async resolveOrProvision(input: ResolveIdentityInput): Promise<ResolvedIdentityResult> {
    const providerType: IdentityProviderType =
      input.providerType === 'oauth2' ? 'oauth2' : 'external_oidc';
    const provider = String(input.provider || providerType).trim().toLowerCase();
    const issuer = String(input.issuer || '').trim();
    const subject = String(input.subject || '').trim();

    if (!issuer || !subject) {
      throw new AppError('External identity requires both issuer and subject', 400);
    }

    const rawEmail = input.email ? String(input.email).trim().toLowerCase() : null;
    const cleanEmail = rawEmail && rawEmail.includes('@') ? rawEmail : null;
    const emailVerified = input.emailVerified === true;
    const displayName =
      input.displayName && String(input.displayName).trim()
        ? String(input.displayName).trim()
        : null;
    const avatar =
      input.avatar && String(input.avatar).trim() ? String(input.avatar).trim() : null;
    const autoLinkVerifiedEmail = input.autoLinkVerifiedEmail !== false;

    const identityKey = IdentityService.computeIdentityKey(providerType, issuer, subject);
    const nowMs = Date.now();

    // Fast path: LRU cache hit + short-TTL user snapshot check (zero DB writes on hot OIDC path)
    const cached = this.cache.get(identityKey);
    if (cached) {
      this.setCachedEntry(identityKey, cached);
      const emailChanged = Boolean(cleanEmail && cleanEmail !== (cached.identity.email || null));
      const withinThrottle = nowMs - cached.lastSyncedAt < this.lastSeenThrottleMs;

      if (!emailChanged && withinThrottle) {
        const snap = await this.users.getAuthSnapshot(cached.identity.userId);
        if (snap) {
          if (snap.disabled) {
            throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
          }
          return {
            user: {
              id: snap.id,
              email: snap.email,
              displayName: snap.displayName,
              avatar: snap.avatar,
              passwordHash: null,
              tokenKey: snap.tokenKey,
              verified: snap.verified,
              disabled: snap.disabled,
              authSource: snap.authSource,
              metadata: '{}',
              lastLoginAt: cached.identity.lastSeenAt,
              created: cached.identity.created,
              updated: cached.identity.updated,
            },
            identity: cached.identity,
            isNew: false,
          };
        }
        // User was deleted out-of-band; evict stale entry and fall through to DB resolution
        this.cache.delete(identityKey);
      }
    }

    const existingInFlight = this.inFlight.get(identityKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const work = this.resolveOrProvisionInternal({
      identityKey,
      providerType,
      provider,
      issuer,
      subject,
      cleanEmail,
      emailVerified,
      displayName,
      avatar,
      autoLinkVerifiedEmail,
      defaultRoleIds: input.defaultRoleIds,
      cached: this.cache.get(identityKey),
    }).finally(() => {
      if (this.inFlight.get(identityKey) === work) {
        this.inFlight.delete(identityKey);
      }
    });

    this.inFlight.set(identityKey, work);
    return work;
  }

  private async resolveOrProvisionInternal(params: {
    identityKey: string;
    providerType: IdentityProviderType;
    provider: string;
    issuer: string;
    subject: string;
    cleanEmail: string | null;
    emailVerified: boolean;
    displayName: string | null;
    avatar: string | null;
    autoLinkVerifiedEmail: boolean;
    defaultRoleIds?: string[];
    cached?: CachedIdentityEntry;
  }): Promise<ResolvedIdentityResult> {
    const {
      identityKey,
      providerType,
      provider,
      issuer,
      subject,
      cleanEmail,
      emailVerified,
      displayName,
      avatar,
      autoLinkVerifiedEmail,
      defaultRoleIds,
      cached,
    } = params;

    const nowIso = new Date().toISOString();

    // 1. Refresh existing cached identity if email changed or throttle window elapsed
    if (cached) {
      const user = await this.users.getRawById(cached.identity.userId);
      if (user) {
        if (UserService.toBoolean(user.disabled)) {
          throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
        }
        const nextEmail = cleanEmail || cached.identity.email;
        const updateRes = await this.db.run(
          'UPDATE _identities SET email = ?, lastSeenAt = ?, updated = ? WHERE id = ?',
          nextEmail,
          nowIso,
          nowIso,
          cached.identity.id
        );
        if (updateRes && Number(updateRes.changes) > 0) {
          await this.users.recordLastLogin(user.id, nowIso);
          const refreshed: UserIdentitySummary = {
            ...cached.identity,
            email: nextEmail,
            lastSeenAt: nowIso,
            updated: nowIso,
          };
          this.setCachedEntry(identityKey, { identity: refreshed, lastSyncedAt: Date.now() });
          return { user: { ...user, lastLoginAt: nowIso }, identity: refreshed, isNew: false };
        }
      }
      this.cache.delete(identityKey);
    }

    // 2. Lookup by strict identityKey in DB
    const existingIdentity = await this.findByIdentityKey(identityKey);
    if (existingIdentity) {
      const user = await this.users.getRawById(existingIdentity.userId);
      if (user) {
        if (UserService.toBoolean(user.disabled)) {
          throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
        }
        const nextEmail = cleanEmail || existingIdentity.email;
        const shouldTouch =
          Boolean(cleanEmail && cleanEmail !== existingIdentity.email) ||
          !existingIdentity.lastSeenAt ||
          Date.now() - Date.parse(existingIdentity.lastSeenAt) >= this.lastSeenThrottleMs;

        if (shouldTouch) {
          await this.db.run(
            'UPDATE _identities SET email = ?, lastSeenAt = ?, updated = ? WHERE id = ?',
            nextEmail,
            nowIso,
            nowIso,
            existingIdentity.id
          );
          await this.users.recordLastLogin(user.id, nowIso);
        }

        const refreshed: UserIdentitySummary = {
          ...existingIdentity,
          email: nextEmail,
          lastSeenAt: shouldTouch ? nowIso : existingIdentity.lastSeenAt,
          updated: shouldTouch ? nowIso : existingIdentity.updated,
        };
        this.setCachedEntry(identityKey, { identity: refreshed, lastSyncedAt: Date.now() });
        return {
          user: shouldTouch ? { ...user, lastLoginAt: nowIso } : user,
          identity: refreshed,
          isNew: false,
        };
      }
      // Orphaned identity row pointing to a deleted user — clean up before re-provisioning
      await this.db.run('DELETE FROM _identities WHERE id = ?', existingIdentity.id);
    }

    // 3. Not found: link to existing verified _users account OR JIT-provision atomically
    let resolvedRolesToAssign: string[] = [];
    if (providerType === 'oauth2' && Array.isArray(defaultRoleIds) && defaultRoleIds.length > 0 && this.authz) {
      const roles = await this.authz.resolveRoleIdsOrThrow(defaultRoleIds);
      resolvedRolesToAssign = roles.map((r) => r.id);
    }

    try {
      const result = await this.db.transaction(async (tx) => {
        // Re-check inside transaction in case of concurrent insert
        const racedIdentity = await tx
          .prepare('SELECT * FROM _identities WHERE identityKey = ?')
          .get<any>(identityKey);
        if (racedIdentity) {
          const racedUser = await tx
            .prepare('SELECT * FROM _users WHERE id = ?')
            .get<RawUserRow>(racedIdentity.userId);
          if (racedUser) {
            if (UserService.toBoolean(racedUser.disabled)) {
              throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
            }
            return {
              user: racedUser,
              identity: this.mapIdentityRow(racedIdentity),
              isNew: false,
            };
          }
        }

        // Check for existing _users row with matching normalized email
        if (cleanEmail) {
          const existingUser = await tx
            .prepare('SELECT * FROM _users WHERE email = ?')
            .get<RawUserRow>(cleanEmail);

          if (existingUser) {
            if (UserService.toBoolean(existingUser.disabled)) {
              throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
            }
            const existingVerified = UserService.toBoolean(existingUser.verified);
            if (!autoLinkVerifiedEmail || !emailVerified || !existingVerified) {
              throw new ConflictError(
                `An account with email '${cleanEmail}' already exists and cannot be automatically linked. Both sides must be verified and auto-linking must be enabled.`,
                { code: 'ACCOUNT_LINK_REQUIRED' }
              );
            }

            // Auto-link verified external identity to existing verified user
            const newIdentityId = generateId('ext');
            await tx
              .prepare(
                `INSERT INTO _identities (
                  id, userId, identityKey, providerType, provider, issuer, subject, email, lastSeenAt, created, updated
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(
                newIdentityId,
                existingUser.id,
                identityKey,
                providerType,
                provider,
                issuer,
                subject,
                cleanEmail,
                nowIso,
                nowIso,
                nowIso
              );

            await tx.prepare('UPDATE _users SET lastLoginAt = ? WHERE id = ?').run(nowIso, existingUser.id);

            const linkedIdentity: UserIdentitySummary = {
              id: newIdentityId,
              userId: existingUser.id,
              providerType,
              provider,
              issuer,
              subject,
              email: cleanEmail,
              lastSeenAt: nowIso,
              created: nowIso,
              updated: nowIso,
            };
            return {
              user: { ...existingUser, lastLoginAt: nowIso },
              identity: linkedIdentity,
              isNew: false,
            };
          }
        }

        // Provision brand new _users + _identities rows atomically
        const newUserId = generateId('usr');
        const newIdentityId = generateId('ext');
        const tokenKey = crypto.randomBytes(16).toString('hex');

        await tx
          .prepare(
            `INSERT INTO _users (
              id, email, displayName, avatar, passwordHash, tokenKey,
              verified, disabled, authSource, metadata, lastLoginAt, created, updated
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            newUserId,
            cleanEmail,
            displayName,
            avatar,
            null,
            tokenKey,
            this.boolDbVal(emailVerified),
            this.boolDbVal(false),
            providerType,
            '{}',
            nowIso,
            nowIso,
            nowIso
          );

        await tx
          .prepare(
            `INSERT INTO _identities (
              id, userId, identityKey, providerType, provider, issuer, subject, email, lastSeenAt, created, updated
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            newIdentityId,
            newUserId,
            identityKey,
            providerType,
            provider,
            issuer,
            subject,
            cleanEmail,
            nowIso,
            nowIso,
            nowIso
          );

        for (const roleId of resolvedRolesToAssign) {
          await tx
            .prepare('INSERT INTO _user_roles (id, userId, roleId, created) VALUES (?, ?, ?, ?)')
            .run(generateId('uro'), newUserId, roleId, nowIso);
        }

        const newUser: RawUserRow = {
          id: newUserId,
          email: cleanEmail,
          displayName,
          avatar,
          passwordHash: null,
          tokenKey,
          verified: emailVerified,
          disabled: false,
          authSource: providerType,
          metadata: '{}',
          lastLoginAt: nowIso,
          created: nowIso,
          updated: nowIso,
        };
        const newIdentity: UserIdentitySummary = {
          id: newIdentityId,
          userId: newUserId,
          providerType,
          provider,
          issuer,
          subject,
          email: cleanEmail,
          lastSeenAt: nowIso,
          created: nowIso,
          updated: nowIso,
        };

        return { user: newUser, identity: newIdentity, isNew: true };
      });

      this.setCachedEntry(identityKey, { identity: result.identity, lastSyncedAt: Date.now() });
      this.users.invalidateCache(result.user.id);
      if (result.isNew && resolvedRolesToAssign.length > 0) {
        this.authz?.invalidateUserPermissionsCache(result.user.id);
      }
      return result;
    } catch (err: any) {
      if (err instanceof ForbiddenError || err instanceof ConflictError) {
        throw err;
      }
      // Handle concurrent unique-key insert races by re-selecting the winning row
      const raced = await this.findByIdentityKey(identityKey);
      if (raced) {
        const user = await this.users.getRawById(raced.userId);
        if (user) {
          if (UserService.toBoolean(user.disabled)) {
            throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
          }
          this.setCachedEntry(identityKey, { identity: raced, lastSyncedAt: Date.now() });
          return { user, identity: raced, isNew: false };
        }
      }
      throw err;
    }
  }

  public async listUserIdentities(userId: string): Promise<UserIdentitySummary[]> {
    return await this.users.listIdentitiesRaw(userId);
  }

  public async unlinkIdentity(
    userId: string,
    identityIdOrProvider: string,
    options?: { isAdmin?: boolean }
  ): Promise<void> {
    const user = await this.users.getRawById(userId);
    if (!user) {
      throw new NotFoundError(`User '${userId}' not found`);
    }
    const identities = await this.users.listIdentitiesRaw(userId);
    const cleanRef = String(identityIdOrProvider || '').trim();
    const target = identities.find(
      (i) => i.id === cleanRef || i.provider.toLowerCase() === cleanRef.toLowerCase()
    );
    if (!target) {
      throw new NotFoundError(`Linked identity '${identityIdOrProvider}' not found for user '${userId}'`);
    }

    // Prevent non-admin users from locking themselves out by unlinking their sole login method
    if (!options?.isAdmin && !user.passwordHash && identities.length <= 1) {
      throw new AppError(
        'Cannot unlink your only authentication method when no password is set.',
        400,
        { code: 'CANNOT_UNLINK_LAST_IDENTITY' }
      );
    }

    await this.db.run('DELETE FROM _identities WHERE id = ? AND userId = ?', target.id, userId);
    const key = IdentityService.computeIdentityKey(target.providerType, target.issuer, target.subject);
    this.cache.delete(key);
  }

  private async findByIdentityKey(identityKey: string): Promise<UserIdentitySummary | undefined> {
    const row = await this.db.get<any>(
      'SELECT id, userId, providerType, provider, issuer, subject, email, lastSeenAt, created, updated FROM _identities WHERE identityKey = ?',
      identityKey
    );
    return row ? this.mapIdentityRow(row) : undefined;
  }

  private mapIdentityRow(row: any): UserIdentitySummary {
    return {
      id: String(row.id),
      userId: String(row.userId),
      providerType: row.providerType === 'external_oidc' ? 'external_oidc' : 'oauth2',
      provider: String(row.provider || ''),
      issuer: String(row.issuer || ''),
      subject: String(row.subject || ''),
      email: row.email ?? null,
      lastSeenAt: row.lastSeenAt ?? null,
      created: String(row.created || ''),
      updated: String(row.updated || ''),
    };
  }

  public invalidateByUserId(userId: string): void {
    for (const [k, v] of this.cache.entries()) {
      if (v.identity.userId === userId) {
        this.cache.delete(k);
      }
    }
  }

  public clearCache(): void {
    this.cache.clear();
    this.inFlight.clear();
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
