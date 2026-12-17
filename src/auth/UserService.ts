import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import { DatabaseService } from '../database/DatabaseService';
import { SchemaService } from '../schema/SchemaService';
import { CollectionModel } from '../schema/models/Collection';
import { FileStorageService } from '../files/FileStorageService';
import { RealtimeService, RealtimeIdentityFilter } from '../realtime/RealtimeService';
import type { AuthorizationService } from '../authz/AuthorizationService';
import type { LocalRoleModel } from '../authz/types';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../core/errors/AppError';
import { generateId } from '../core/id';
import { validatePasswordStrength } from './passwordPolicy';

export const SYSTEM_USERS_COLLECTION = '_users';
export const SYSTEM_USERS_COLLECTION_ID = 'c_users_system';

export type UserAuthSource = 'local' | 'oauth2' | 'external_oidc';

export interface RawUserRow {
  id: string;
  email: string | null;
  displayName: string | null;
  avatar: string | null;
  passwordHash: string | null;
  tokenKey: string;
  verified: boolean | number;
  disabled: boolean | number;
  authSource: UserAuthSource | string;
  metadata: string | Record<string, any> | null;
  lastLoginAt: string | null;
  created: string;
  updated: string;
}

export interface UserIdentitySummary {
  id: string;
  userId: string;
  providerType: 'oauth2' | 'external_oidc';
  provider: string;
  issuer: string;
  subject: string;
  email: string | null;
  lastSeenAt: string | null;
  created: string;
  updated: string;
}

/**
 * Safe public/profile projection returned when expanding a `relation -> _users` field.
 * `email` is included ONLY when the caller is an Admin or the user themselves.
 */
export interface ExpandedUserDto {
  id: string;
  displayName: string | null;
  avatar: string | null;
  verified: boolean;
  created: string;
  email?: string | null;
}

/**
 * End-user self profile DTO returned by /api/auth/login, /register, /refresh, /me.
 */
export interface SelfUserDto {
  id: string;
  email: string | null;
  displayName: string | null;
  avatar: string | null;
  verified: boolean;
  authSource: UserAuthSource;
  metadata: Record<string, any>;
  hasPassword: boolean;
  lastLoginAt: string | null;
  created: string;
  updated: string;
  scopes?: string[];
  identities?: UserIdentitySummary[];
}

/**
 * Full administrative user DTO returned by /api/auth/users/* (never exposes passwordHash or tokenKey).
 */
export interface AdminUserDto extends SelfUserDto {
  disabled: boolean;
  roles?: LocalRoleModel[];
  roleIds?: string[];
  permissions?: string[];
  effectivePermissions?: string[];
  identitiesCount?: number;
}

export interface UserAuthSnapshot {
  id: string;
  email: string | null;
  displayName: string | null;
  avatar: string | null;
  tokenKey: string;
  verified: boolean;
  disabled: boolean;
  authSource: UserAuthSource;
}

export interface CreateUserDto {
  id?: string;
  email?: string | null;
  password?: string | null;
  displayName?: string | null;
  avatar?: string | null;
  verified?: boolean;
  disabled?: boolean;
  authSource?: UserAuthSource;
  metadata?: Record<string, any> | string;
  roleIds?: string[];
  permissions?: string[];
}

export interface UpdateUserDto {
  email?: string | null;
  password?: string;
  oldPassword?: string;
  displayName?: string | null;
  avatar?: string | null;
  verified?: boolean;
  disabled?: boolean;
  metadata?: Record<string, any> | string;
  roleIds?: string[];
  permissions?: string[];
}

export interface ListUsersOptions {
  page?: number;
  perPage?: number;
  search?: string;
  authSource?: string;
  status?: 'all' | 'active' | 'disabled' | 'verified' | 'unverified';
  roleId?: string;
  sort?: string;
}

export interface ListUsersResult {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: AdminUserDto[];
}

interface CachedSnapshotEntry {
  snapshot: UserAuthSnapshot;
  expiresAt: number;
}

function isUniqueConstraintError(err: any): boolean {
  const msg = String(err?.message || '');
  return (
    err instanceof ConflictError ||
    msg.includes('UNIQUE constraint failed') ||
    msg.includes('duplicate key') ||
    msg.includes('Cannot insert duplicate key') ||
    err?.code === '23505' ||
    err?.number === 2627 ||
    err?.number === 2601
  );
}

export function parseUserMetadata(raw: unknown): Record<string, any> {
  if (raw === undefined || raw === null || raw === '') {
    return {};
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // fall through
    }
    return {};
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, any>) };
  }
  return {};
}

export function validateUserMetadataInput(raw: unknown): Record<string, any> {
  if (raw === undefined) {
    return {};
  }
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      obj = JSON.parse(trimmed);
    } catch {
      throw new AppError('metadata must be a valid JSON object', 400);
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new AppError('metadata must be a plain JSON object', 400);
  }
  return { ...(obj as Record<string, any>) };
}

export class UserService {
  private readonly snapshotCache = new Map<string, CachedSnapshotEntry>();
  private readonly snapshotCacheTtlMs = 30_000;
  private readonly maxCacheSize = 5_000;
  private ensurePromise?: Promise<CollectionModel>;
  private userDeletedListeners: Array<(userId: string) => void> = [];
  private sessionRevokedListeners: Array<(filter: RealtimeIdentityFilter) => void> = [];

  constructor(
    private readonly db: DatabaseService,
    private readonly schema: SchemaService,
    private authz?: AuthorizationService,
    private files?: FileStorageService,
    private realtime?: RealtimeService
  ) {}

  public setAuthorizationService(authz: AuthorizationService): void {
    this.authz = authz;
  }

  public setRealtimeService(realtime: RealtimeService): void {
    this.realtime = realtime;
  }

  public onUserDeleted(listener: (userId: string) => void): void {
    this.userDeletedListeners.push(listener);
  }

  public onSessionRevoked(listener: (filter: RealtimeIdentityFilter) => void): void {
    this.sessionRevokedListeners.push(listener);
  }

  private notifySessionRevoked(userId: string, email?: string | null): void {
    const filter: RealtimeIdentityFilter = {
      principalType: 'user',
      id: userId,
      ...(email ? { email } : {}),
    };
    try {
      this.realtime?.revokeClientsByIdentity(filter);
    } catch {
      // non-fatal
    }
    for (const listener of this.sessionRevokedListeners) {
      try {
        listener(filter);
      } catch {
        // non-fatal
      }
    }
  }

  public static normalizeEmail(raw: string | null | undefined, required = false): string | null {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      if (required) {
        throw new AppError('Valid email address is required', 400);
      }
      return null;
    }
    const clean = String(raw).trim().toLowerCase();
    if (!clean.includes('@') || clean.length > 320 || /\s/.test(clean)) {
      throw new AppError('Valid email address is required', 400);
    }
    return clean;
  }

  public static toBoolean(val: unknown): boolean {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val === 1;
    if (typeof val === 'string') {
      const s = val.trim().toLowerCase();
      return s === '1' || s === 'true';
    }
    return false;
  }

  private boolDbVal(val: boolean): boolean | number {
    return this.db.dialect?.name === 'postgres' ? Boolean(val) : val ? 1 : 0;
  }

  public static toExpandedUser(row: RawUserRow | Record<string, any>, callerAuth?: any): ExpandedUserDto {
    const isAdmin = Boolean(callerAuth?.isAdmin);
    const isSelf = Boolean(!callerAuth?.isApiKey && callerAuth?.id && row.id && callerAuth.id === row.id);
    const dto: ExpandedUserDto = {
      id: String(row.id),
      displayName: row.displayName ?? null,
      avatar: row.avatar ?? null,
      verified: UserService.toBoolean(row.verified),
      created: String(row.created || ''),
    };
    if (isAdmin || isSelf) {
      dto.email = row.email ?? null;
    }
    return dto;
  }

  public static toSelfUser(
    row: RawUserRow,
    extras?: { scopes?: string[]; identities?: UserIdentitySummary[] }
  ): SelfUserDto {
    const authSource: UserAuthSource =
      row.authSource === 'oauth2' || row.authSource === 'external_oidc' ? row.authSource : 'local';
    return {
      id: String(row.id),
      email: row.email ?? null,
      displayName: row.displayName ?? null,
      avatar: row.avatar ?? null,
      verified: UserService.toBoolean(row.verified),
      authSource,
      metadata: parseUserMetadata(row.metadata),
      hasPassword: Boolean(row.passwordHash),
      lastLoginAt: row.lastLoginAt ?? null,
      created: String(row.created || ''),
      updated: String(row.updated || ''),
      ...(extras?.scopes !== undefined ? { scopes: extras.scopes } : {}),
      ...(extras?.identities !== undefined ? { identities: extras.identities } : {}),
    };
  }

  public static toAdminUser(
    row: RawUserRow,
    extras?: {
      roles?: LocalRoleModel[];
      permissions?: string[];
      effectivePermissions?: string[];
      identities?: UserIdentitySummary[];
      identitiesCount?: number;
    }
  ): AdminUserDto {
    const base = UserService.toSelfUser(row, {
      identities: extras?.identities,
    });
    return {
      ...base,
      disabled: UserService.toBoolean(row.disabled),
      ...(extras?.roles !== undefined ? { roles: extras.roles, roleIds: extras.roles.map((r) => r.id) } : {}),
      ...(extras?.permissions !== undefined ? { permissions: extras.permissions } : {}),
      ...(extras?.effectivePermissions !== undefined ? { effectivePermissions: extras.effectivePermissions } : {}),
      ...(extras?.identitiesCount !== undefined ? { identitiesCount: extras.identitiesCount } : {}),
    };
  }

  public static toSnapshot(row: RawUserRow): UserAuthSnapshot {
    const authSource: UserAuthSource =
      row.authSource === 'oauth2' || row.authSource === 'external_oidc' ? row.authSource : 'local';
    return {
      id: String(row.id),
      email: row.email ?? null,
      displayName: row.displayName ?? null,
      avatar: row.avatar ?? null,
      tokenKey: String(row.tokenKey || ''),
      verified: UserService.toBoolean(row.verified),
      disabled: UserService.toBoolean(row.disabled),
      authSource,
    };
  }

  /**
   * Idempotently registers `_users` as a protected system collection so `relation -> _users`
   * and `?expand=` work natively across all auth modes.
   */
  public async ensureSystemCollection(): Promise<CollectionModel> {
    if (this.ensurePromise) {
      return this.ensurePromise;
    }
    const promise = Promise.resolve()
      .then(async () => {
        const col = await Promise.resolve(
          this.schema.registerSystemCollection({
            id: SYSTEM_USERS_COLLECTION_ID,
            name: SYSTEM_USERS_COLLECTION,
            displayName: 'Users',
            type: 'base',
            system: true,
            rlsEnabled: false,
            schema: [
              { id: 'f_usr_email', name: 'email', type: 'email', required: false, unique: false, options: { authEmail: true } },
              { id: 'f_usr_display_name', name: 'displayName', type: 'text', required: false, unique: false },
              { id: 'f_usr_avatar', name: 'avatar', type: 'text', required: false, unique: false },
              { id: 'f_usr_verified', name: 'verified', type: 'bool', required: false, unique: false },
              { id: 'f_usr_disabled', name: 'disabled', type: 'bool', required: false, unique: false },
              { id: 'f_usr_auth_source', name: 'authSource', type: 'text', required: false, unique: false },
              { id: 'f_usr_metadata', name: 'metadata', type: 'json', required: false, unique: false },
              { id: 'f_usr_last_login', name: 'lastLoginAt', type: 'date', required: false, unique: false },
            ],
          })
        );
        return col;
      })
      .catch((err) => {
        this.ensurePromise = undefined;
        throw err;
      });
    this.ensurePromise = promise;
    return promise;
  }

  public async hashPassword(password: string): Promise<string> {
    const salt = await bcrypt.genSalt(10);
    return bcrypt.hash(password, salt);
  }

  public async verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  public invalidateCache(userId?: string): void {
    if (!userId) {
      this.snapshotCache.clear();
      this.ensurePromise = undefined;
      return;
    }
    this.snapshotCache.delete(userId);
  }

  private getCachedSnapshot(userId: string): UserAuthSnapshot | null {
    const entry = this.snapshotCache.get(userId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.snapshotCache.delete(userId);
      return null;
    }
    this.snapshotCache.delete(userId);
    this.snapshotCache.set(userId, entry);
    return entry.snapshot;
  }

  private setCachedSnapshot(snapshot: UserAuthSnapshot): void {
    this.snapshotCache.delete(snapshot.id);
    if (this.snapshotCache.size >= this.maxCacheSize) {
      const oldest = this.snapshotCache.keys().next().value;
      if (oldest) this.snapshotCache.delete(oldest);
    }
    this.snapshotCache.set(snapshot.id, {
      snapshot,
      expiresAt: Date.now() + this.snapshotCacheTtlMs,
    });
  }

  public async getAuthSnapshot(userId: string): Promise<UserAuthSnapshot | null> {
    const cached = this.getCachedSnapshot(userId);
    if (cached) return cached;

    const row = await this.getRawById(userId);
    if (!row) return null;
    const snap = UserService.toSnapshot(row);
    this.setCachedSnapshot(snap);
    return snap;
  }

  public getAuthSnapshotSync(userId: string): UserAuthSnapshot | null {
    const cached = this.getCachedSnapshot(userId);
    if (cached) return cached;

    const row = this.db.prepareSync('SELECT * FROM _users WHERE id = ?').get<RawUserRow>(userId);
    if (!row) return null;
    const snap = UserService.toSnapshot(row);
    this.setCachedSnapshot(snap);
    return snap;
  }

  public async getRawById(userId: string): Promise<RawUserRow | undefined> {
    const clean = String(userId || '').trim();
    if (!clean) return undefined;
    return await this.db.get<RawUserRow>('SELECT * FROM _users WHERE id = ?', clean);
  }

  public async getRawByEmail(email: string): Promise<RawUserRow | undefined> {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean) return undefined;
    return await this.db.get<RawUserRow>('SELECT * FROM _users WHERE email = ?', clean);
  }

  public async getExpandedById(userId: string, callerAuth?: any): Promise<ExpandedUserDto | null> {
    const row = await this.getRawById(userId);
    if (!row) return null;
    return UserService.toExpandedUser(row, callerAuth);
  }

  public async getAdminUser(userId: string): Promise<AdminUserDto> {
    const row = await this.getRawById(userId);
    if (!row) {
      throw new NotFoundError(`User '${userId}' not found`);
    }
    const [access, identities] = await Promise.all([
      this.authz ? this.authz.getUserAccessDetail(row.id) : Promise.resolve(null),
      this.listIdentitiesRaw(row.id),
    ]);
    return UserService.toAdminUser(row, {
      roles: access?.roles ?? [],
      permissions: access?.permissions ?? [],
      effectivePermissions: access?.effectivePermissions ?? [],
      identities,
      identitiesCount: identities.length,
    });
  }

  public async listIdentitiesRaw(userId: string): Promise<UserIdentitySummary[]> {
    try {
      const rows = await this.db.all<any>(
        'SELECT id, userId, providerType, provider, issuer, subject, email, lastSeenAt, created, updated FROM _identities WHERE userId = ? ORDER BY created ASC',
        userId
      );
      return (rows || []).map((r) => ({
        id: String(r.id),
        userId: String(r.userId),
        providerType: r.providerType === 'external_oidc' ? 'external_oidc' : 'oauth2',
        provider: String(r.provider || ''),
        issuer: String(r.issuer || ''),
        subject: String(r.subject || ''),
        email: r.email ?? null,
        lastSeenAt: r.lastSeenAt ?? null,
        created: String(r.created || ''),
        updated: String(r.updated || ''),
      }));
    } catch {
      return [];
    }
  }

  public async listUsers(options: ListUsersOptions = {}): Promise<ListUsersResult> {
    const page = Math.max(1, Number(options.page) || 1);
    const perPage = Math.min(200, Math.max(1, Number(options.perPage) || 30));
    const offset = (page - 1) * perPage;

    const dialect = this.db.dialect;
    const conditions: string[] = [];
    const params: any[] = [];

    if (options.search && options.search.trim()) {
      const pattern = `%${options.search.trim().toLowerCase()}%`;
      conditions.push('(LOWER(COALESCE(u.email, \'\')) LIKE ? OR LOWER(COALESCE(u.displayName, \'\')) LIKE ? OR LOWER(u.id) LIKE ?)');
      params.push(pattern, pattern, pattern);
    }

    if (options.authSource && ['local', 'oauth2', 'external_oidc'].includes(options.authSource)) {
      conditions.push('u.authSource = ?');
      params.push(options.authSource);
    }

    if (options.status === 'active') {
      conditions.push(`u.disabled = ${dialect.booleanLiteral(false)}`);
    } else if (options.status === 'disabled') {
      conditions.push(`u.disabled = ${dialect.booleanLiteral(true)}`);
    } else if (options.status === 'verified') {
      conditions.push(`u.verified = ${dialect.booleanLiteral(true)}`);
    } else if (options.status === 'unverified') {
      conditions.push(`u.verified = ${dialect.booleanLiteral(false)}`);
    }

    if (options.roleId && options.roleId.trim()) {
      conditions.push('EXISTS (SELECT 1 FROM _user_roles ur WHERE ur.userId = u.id AND ur.roleId = ?)');
      params.push(options.roleId.trim());
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const sortMap: Record<string, string> = {
      '-created': 'u.created DESC',
      created: 'u.created ASC',
      email: 'u.email ASC',
      '-email': 'u.email DESC',
      displayName: 'u.displayName ASC',
      '-displayName': 'u.displayName DESC',
      lastLoginAt: 'u.lastLoginAt ASC',
      '-lastLoginAt': 'u.lastLoginAt DESC',
    };
    const orderBy = `ORDER BY ${sortMap[String(options.sort || '-created')] || 'u.created DESC'}`;

    const countRow = await this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM _users u ${whereSql}`,
      ...params
    );
    const totalItems = Number(countRow?.count || 0);
    const totalPages = Math.ceil(totalItems / perPage);

    const pag = dialect.paginationSql('?', '?', true);
    const pagParams = pag.paramOrder === 'limit-first' ? [perPage, offset] : [offset, perPage];
    const rows = await this.db.all<RawUserRow>(
      `SELECT u.* FROM _users u ${whereSql} ${orderBy} ${pag.clause}`,
      ...params,
      ...pagParams
    );

    if (!rows || rows.length === 0) {
      return { page, perPage, totalItems, totalPages, items: [] };
    }

    const userIds = rows.map((r) => r.id);
    const placeholders = userIds.map(() => '?').join(', ');

    // Batch-fetch assigned roles and linked identities counts
    const rolesByUser = new Map<string, LocalRoleModel[]>();
    try {
      const roleRows = await this.db.all<any>(
        `SELECT ur.userId, r.id, r.name, r.description, r.permissions, r.created, r.updated
         FROM _user_roles ur
         INNER JOIN _roles r ON r.id = ur.roleId
         WHERE ur.userId IN (${placeholders})
         ORDER BY LOWER(r.name) ASC`,
        ...userIds
      );
      for (const rr of roleRows || []) {
        const uid = String(rr.userId);
        if (!rolesByUser.has(uid)) rolesByUser.set(uid, []);
        let parsedPerms: string[] = [];
        try {
          parsedPerms = Array.isArray(rr.permissions) ? rr.permissions : JSON.parse(rr.permissions || '[]');
        } catch {
          parsedPerms = [];
        }
        rolesByUser.get(uid)!.push({
          id: String(rr.id),
          name: String(rr.name),
          description: rr.description ?? null,
          permissions: parsedPerms,
          created: String(rr.created || ''),
          updated: String(rr.updated || ''),
        });
      }
    } catch {
      // ignore if roles tables absent
    }

    const identityCountByUser = new Map<string, number>();
    try {
      const idRows = await this.db.all<any>(
        `SELECT userId, COUNT(*) AS cnt FROM _identities WHERE userId IN (${placeholders}) GROUP BY userId`,
        ...userIds
      );
      for (const ir of idRows || []) {
        identityCountByUser.set(String(ir.userId), Number(ir.cnt || 0));
      }
    } catch {
      // ignore
    }

    const items = rows.map((row) =>
      UserService.toAdminUser(row, {
        roles: rolesByUser.get(row.id) || [],
        identitiesCount: identityCountByUser.get(row.id) || 0,
      })
    );

    return { page, perPage, totalItems, totalPages, items };
  }

  public async createUser(
    dto: CreateUserDto,
    options?: { isAdmin?: boolean; minPasswordLength?: number }
  ): Promise<AdminUserDto> {
    const authSource: UserAuthSource =
      dto.authSource === 'oauth2' || dto.authSource === 'external_oidc' ? dto.authSource : 'local';
    const cleanEmail = UserService.normalizeEmail(dto.email, authSource === 'local');

    let passwordHash: string | null = null;
    if (dto.password !== undefined && dto.password !== null && dto.password !== '') {
      validatePasswordStrength(String(dto.password), options?.minPasswordLength ?? 8);
      passwordHash = await this.hashPassword(String(dto.password));
    } else if (authSource === 'local') {
      throw new AppError('Password is required for local users', 400);
    }

    const metadataObj = validateUserMetadataInput(dto.metadata);
    const displayName =
      dto.displayName !== undefined && dto.displayName !== null && String(dto.displayName).trim() !== ''
        ? String(dto.displayName).trim()
        : null;
    const avatar =
      dto.avatar !== undefined && dto.avatar !== null && String(dto.avatar).trim() !== ''
        ? String(dto.avatar).trim()
        : null;
    const verified = options?.isAdmin ? Boolean(dto.verified) : false;
    const disabled = options?.isAdmin ? Boolean(dto.disabled) : false;

    // Validate roles & permissions completely BEFORE any DB writes (NFR-3)
    let resolvedRoles: LocalRoleModel[] = [];
    let cleanPermissions: string[] = [];
    if (this.authz) {
      if (dto.roleIds !== undefined) {
        resolvedRoles = await this.authz.resolveRoleIdsOrThrow(dto.roleIds);
      }
      if (dto.permissions !== undefined) {
        cleanPermissions = this.authz.validateCanonicalPermissions(dto.permissions);
      }
    }

    if (cleanEmail) {
      const existing = await this.getRawByEmail(cleanEmail);
      if (existing) {
        throw new ConflictError(`User with email '${cleanEmail}' already exists`);
      }
    }

    const id = dto.id && String(dto.id).trim() ? String(dto.id).trim() : generateId('usr');
    const tokenKey = crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();

    try {
      await this.db.transaction(async (tx) => {
        await tx
          .prepare(
            `INSERT INTO _users (
              id, email, displayName, avatar, passwordHash, tokenKey,
              verified, disabled, authSource, metadata, lastLoginAt, created, updated
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            cleanEmail,
            displayName,
            avatar,
            passwordHash,
            tokenKey,
            this.boolDbVal(verified),
            this.boolDbVal(disabled),
            authSource,
            JSON.stringify(metadataObj),
            null,
            now,
            now
          );

        for (const role of resolvedRoles) {
          await tx
            .prepare('INSERT INTO _user_roles (id, userId, roleId, created) VALUES (?, ?, ?, ?)')
            .run(generateId('uro'), id, role.id, now);
        }

        for (const perm of cleanPermissions) {
          await tx
            .prepare('INSERT INTO _user_permissions (id, userId, permission, created) VALUES (?, ?, ?, ?)')
            .run(generateId('upr'), id, perm, now);
        }
      });
    } catch (err: any) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError(
          cleanEmail ? `User with email '${cleanEmail}' already exists` : `User '${id}' already exists`
        );
      }
      throw err;
    }

    if (resolvedRoles.length > 0 || cleanPermissions.length > 0) {
      this.authz?.invalidateUserPermissionsCache(id);
    }

    return await this.getAdminUser(id);
  }

  public async updateUser(
    userId: string,
    dto: UpdateUserDto,
    options?: { isAdmin?: boolean; minPasswordLength?: number }
  ): Promise<AdminUserDto> {
    const current = await this.getRawById(userId);
    if (!current) {
      throw new NotFoundError(`User '${userId}' not found`);
    }

    const isAdmin = Boolean(options?.isAdmin);
    if (!isAdmin) {
      const forbiddenKeys = ['email', 'verified', 'disabled', 'metadata', 'authSource', 'roles', 'roleIds', 'permissions', 'tokenKey', 'passwordHash', 'id'];
      for (const key of forbiddenKeys) {
        if ((dto as any)[key] !== undefined) {
          throw new ForbiddenError(`Field '${key}' cannot be modified by non-admin callers`);
        }
      }
    }

    const updates: Record<string, any> = {};
    let shouldRotateTokenKey = false;
    let shouldRevokeSessions = false;

    if (dto.displayName !== undefined) {
      updates.displayName =
        dto.displayName !== null && String(dto.displayName).trim() !== ''
          ? String(dto.displayName).trim()
          : null;
    }

    if (dto.avatar !== undefined) {
      updates.avatar =
        dto.avatar !== null && String(dto.avatar).trim() !== ''
          ? String(dto.avatar).trim()
          : null;
    }

    if (dto.password !== undefined && dto.password !== '') {
      if (!isAdmin && current.passwordHash) {
        if (!dto.oldPassword) {
          throw new AppError('Current password (oldPassword) is required to change password', 400);
        }
        const ok = await this.verifyPassword(String(dto.oldPassword), current.passwordHash);
        if (!ok) {
          throw new AppError('Current password is incorrect', 400);
        }
      }
      validatePasswordStrength(String(dto.password), options?.minPasswordLength ?? 8);
      updates.passwordHash = await this.hashPassword(String(dto.password));
      shouldRotateTokenKey = true;
      shouldRevokeSessions = true;
    }

    if (isAdmin && dto.email !== undefined) {
      const nextEmail = UserService.normalizeEmail(dto.email, current.authSource === 'local');
      if (nextEmail !== current.email) {
        if (nextEmail) {
          const dup = await this.db.get<{ id: string }>(
            'SELECT id FROM _users WHERE email = ? AND id != ?',
            nextEmail,
            current.id
          );
          if (dup) {
            throw new ConflictError(`User with email '${nextEmail}' already exists`);
          }
        }
        updates.email = nextEmail;
        shouldRotateTokenKey = true;
        shouldRevokeSessions = true;
        if (dto.verified === undefined) {
          updates.verified = this.boolDbVal(false);
        }
      }
    }

    if (isAdmin && dto.verified !== undefined) {
      updates.verified = this.boolDbVal(Boolean(dto.verified));
    }

    if (isAdmin && dto.disabled !== undefined) {
      const nextDisabled = Boolean(dto.disabled);
      const prevDisabled = UserService.toBoolean(current.disabled);
      updates.disabled = this.boolDbVal(nextDisabled);
      if (nextDisabled && !prevDisabled) {
        shouldRotateTokenKey = true;
        shouldRevokeSessions = true;
      }
    }

    if (isAdmin && dto.metadata !== undefined) {
      const metaObj = validateUserMetadataInput(dto.metadata);
      updates.metadata = JSON.stringify(metaObj);
    }

    // Validate admin-supplied roleIds & permissions BEFORE writing anything
    const hasRoleIdsUpdate = isAdmin && dto.roleIds !== undefined;
    const hasPermissionsUpdate = isAdmin && dto.permissions !== undefined;
    let resolvedRoles: LocalRoleModel[] = [];
    let cleanPermissions: string[] = [];
    let hadAppAdminBefore = false;

    if (this.authz && (hasRoleIdsUpdate || hasPermissionsUpdate)) {
      if (hasRoleIdsUpdate) {
        resolvedRoles = await this.authz.resolveRoleIdsOrThrow(dto.roleIds!);
      }
      if (hasPermissionsUpdate) {
        cleanPermissions = this.authz.validateCanonicalPermissions(dto.permissions!);
      }
      const prevPerms = await this.authz.getUserPermissions(current.id);
      hadAppAdminBefore = prevPerms.includes('app:admin');
    }

    if (shouldRotateTokenKey) {
      updates.tokenKey = crypto.randomBytes(16).toString('hex');
    }

    const now = new Date().toISOString();
    updates.updated = now;

    const dialect = this.db.dialect;
    const setClauses = Object.keys(updates).map((k) => `${dialect.quoteIdentifier(k)} = ?`);
    const values = [...Object.values(updates), current.id];

    try {
      if (hasRoleIdsUpdate || hasPermissionsUpdate) {
        await this.db.transaction(async (tx) => {
          await tx.prepare(`UPDATE _users SET ${setClauses.join(', ')} WHERE id = ?`).run(...values);

          if (hasRoleIdsUpdate) {
            await tx.prepare('DELETE FROM _user_roles WHERE userId = ?').run(current.id);
            for (const role of resolvedRoles) {
              await tx
                .prepare('INSERT INTO _user_roles (id, userId, roleId, created) VALUES (?, ?, ?, ?)')
                .run(generateId('uro'), current.id, role.id, now);
            }
          }

          if (hasPermissionsUpdate) {
            await tx.prepare('DELETE FROM _user_permissions WHERE userId = ?').run(current.id);
            for (const perm of cleanPermissions) {
              await tx
                .prepare('INSERT INTO _user_permissions (id, userId, permission, created) VALUES (?, ?, ?, ?)')
                .run(generateId('upr'), current.id, perm, now);
            }
          }
        });
      } else {
        await this.db.run(`UPDATE _users SET ${setClauses.join(', ')} WHERE id = ?`, ...values);
      }
    } catch (err: any) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError(`User with email '${updates.email}' already exists`);
      }
      throw err;
    }

    this.invalidateCache(current.id);
    if (hasRoleIdsUpdate || hasPermissionsUpdate) {
      this.authz?.invalidateUserPermissionsCache(current.id);
      if (hadAppAdminBefore && this.authz) {
        const afterPerms = await this.authz.getUserPermissions(current.id);
        if (!afterPerms.includes('app:admin')) {
          shouldRevokeSessions = true;
        }
      }
    }
    if (shouldRevokeSessions) {
      this.authz?.invalidateUserPermissionsCache(current.id);
      this.notifySessionRevoked(current.id, current.email);
    }

    return await this.getAdminUser(current.id);
  }

  public async setVerified(userId: string, verified: boolean): Promise<RawUserRow> {
    const current = await this.getRawById(userId);
    if (!current) {
      throw new NotFoundError(`User '${userId}' not found`);
    }
    const now = new Date().toISOString();
    await this.db.run(
      'UPDATE _users SET verified = ?, updated = ? WHERE id = ?',
      this.boolDbVal(verified),
      now,
      current.id
    );
    this.invalidateCache(current.id);
    const updated = await this.getRawById(current.id);
    if (!updated) throw new NotFoundError(`User '${userId}' not found`);
    return updated;
  }

  public async recordLastLogin(userId: string, timestampIso?: string): Promise<void> {
    const now = timestampIso || new Date().toISOString();
    try {
      await this.db.run('UPDATE _users SET lastLoginAt = ? WHERE id = ?', now, userId);
    } catch {
      // non-fatal
    }
  }

  public async revokeSessions(userId: string): Promise<void> {
    const current = await this.getRawById(userId);
    if (!current) {
      throw new NotFoundError(`User '${userId}' not found`);
    }
    const nextTokenKey = crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();
    await this.db.run(
      'UPDATE _users SET tokenKey = ?, updated = ? WHERE id = ?',
      nextTokenKey,
      now,
      current.id
    );
    this.invalidateCache(current.id);
    this.authz?.invalidateUserPermissionsCache(current.id);
    this.notifySessionRevoked(current.id, current.email);
  }

  public async deleteUser(userId: string): Promise<void> {
    const current = await this.getRawById(userId);
    if (!current) {
      throw new NotFoundError(`User '${userId}' not found`);
    }

    await this.db.transaction(async (tx) => {
      await tx.prepare('DELETE FROM _identities WHERE userId = ?').run(current.id);
      await tx.prepare('DELETE FROM _user_roles WHERE userId = ?').run(current.id);
      await tx.prepare('DELETE FROM _user_permissions WHERE userId = ?').run(current.id);
      await tx.prepare('DELETE FROM _users WHERE id = ?').run(current.id);
    });

    try {
      await this.files?.deleteRecordFiles(SYSTEM_USERS_COLLECTION_ID, current.id);
    } catch {
      // non-fatal file cleanup
    }

    this.invalidateCache(current.id);
    this.authz?.invalidateUserPermissionsCache(current.id);
    for (const listener of this.userDeletedListeners) {
      try {
        listener(current.id);
      } catch {
        // non-fatal
      }
    }
    this.notifySessionRevoked(current.id, current.email);
  }
}
