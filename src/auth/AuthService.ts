import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { DatabaseService } from '../database/DatabaseService';
import { ConfigService } from '../core/config/ConfigService';
import { SchemaService } from '../schema/SchemaService';
import { AppError, ConflictError, NotFoundError, UnauthorizedError, ForbiddenError } from '../core/errors/AppError';
import { AppRegistry } from '../apps/AppRegistry';
import { OAuthProviderRegistry } from './oauth/OAuthProviderRegistry';
import { AuthMethodProviderInfo, ExternalAuthModel, OAuthProfile } from './oauth/types';
import { FileStorageService } from '../files/FileStorageService';
import { RuleEngine } from '../rules/RuleEngine';
import { RecordValidator } from '../records/RecordValidator';
import { RecordSanitizer } from '../records/RecordSanitizer';
import { CollectionModel } from '../schema/models/Collection';
import { EventBus } from '../core/events/EventBus';
import { RealtimeService, RealtimeIdentityFilter } from '../realtime/RealtimeService';
import { SsrfGuard } from '../functions/security/SsrfGuard';
import type { LogService } from '../logger/LogService';
import { AuthorizationService } from '../authz/AuthorizationService';

export interface AuthClaims {
  id: string;
  email: string;
  collection: string;
  tokenKey: string;
  isAdmin: boolean;
  elevatedByPolicy?: boolean;
  isSuperAdmin?: boolean;
  isTenantScoped?: boolean;
  isApiKey?: boolean;
  apiKeyId?: string;
  apiKeyName?: string;
  scopes?: string[];
  allowedIps?: string[];
  appId?: string;
  appSlug?: string;
  authProvider?: 'local' | 'external_oidc' | 'api_key';
  identityId?: string;
  issuer?: string;
  subject?: string;
  clientId?: string;
  jti?: string;
  amr?: string[];
  actor?: {
    sub: string;
    ticket_ref?: string;
    act?: any;
  };
  exp?: number;
  iat?: number;
  [key: string]: any;
}

const RESERVED_AUTH_CLAIM_KEYS = new Set([
  'id',
  'email',
  'collection',
  'tokenKey',
  'isAdmin',
  'elevatedByPolicy',
  'isSuperAdmin',
  'isTenantScoped',
  'isApiKey',
  'apiKeyId',
  'apiKeyName',
  'scopes',
  'allowedIps',
  'appId',
  'appSlug',
  'authProvider',
  'identityId',
  'issuer',
  'subject',
  'roles',
  'clientId',
  'jti',
  'amr',
  'actor',
  'exp',
  'iat',
]);

export interface AuthServiceOptions {
  appId?: string;
  appSlug?: string;
  isControlPlane?: boolean;
}

export interface AuthResult {
  token: string;
  record: Record<string, any>;
}

export interface OAuthAuthResult extends AuthResult {
  meta: {
    provider: string;
    isNew: boolean;
    providerUserId: string;
    rawUser: Record<string, any>;
  };
}

export const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  '12345678',
  '123456789',
  '1234567890',
  'qwertyuiop',
  'asdfghjkl',
  'adminadmin',
  'letmein123',
  'welcome123',
  'iloveyou1',
]);

/**
 * Validates password strength, length bounds, and common weak passwords.
 */
export function validatePasswordStrength(password: string): void {
  if (!password || typeof password !== 'string' || password.length < 8) {
    throw new AppError('Password must be at least 8 characters long', 400);
  }
  if (password.length > 128) {
    throw new AppError('Password must not exceed 128 characters', 400);
  }
  if (COMMON_WEAK_PASSWORDS.has(password.toLowerCase())) {
    throw new AppError('Password is too common and easily guessed. Please choose a stronger password.', 400);
  }
  if (/^(.)\1+$/.test(password)) {
    throw new AppError('Password cannot be composed of a single repeated character', 400);
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumberOrSymbol = /[0-9!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]/.test(password);
  if (!hasLetter || !hasNumberOrSymbol) {
    throw new AppError('Password must contain both letters and at least one number or special character', 400);
  }
}

export class AuthService {
  private oauthRegistry: OAuthProviderRegistry;
  private ruleEngine: RuleEngine;
  private authzService?: AuthorizationService;
  private eventBus?: EventBus;
  private realtimeService?: RealtimeService;
  private sessionRevokedListeners: Array<(filter: RealtimeIdentityFilter) => void> = [];
  private tokenKeyCache = new Map<string, { tokenKey: string; profile?: Record<string, any>; expiresAt: number }>();
  private readonly tokenKeyCacheTtlMs = 30000; // 30 seconds TTL
  private readonly maxTokenKeyCacheSize = 5000;
  private registrationLocks = new Map<string, Promise<void>>();
  private verificationCooldowns = new Map<string, number>();
  private logService?: LogService;
  public readonly isControlPlane: boolean;

  constructor(
    private db: DatabaseService,
    private config: ConfigService,
    private schemaService: SchemaService,
    private registry?: AppRegistry,
    oauthRegistry?: OAuthProviderRegistry,
    ruleEngine?: RuleEngine,
    eventBus?: EventBus,
    realtimeService?: RealtimeService,
    private options?: AuthServiceOptions
  ) {
    this.isControlPlane = options?.isControlPlane !== undefined
      ? Boolean(options.isControlPlane)
      : Boolean(this.registry && (!options?.appSlug || options.appSlug === 'default'));
    this.oauthRegistry = oauthRegistry || new OAuthProviderRegistry(undefined, this.options?.appId);
    if (this.options?.appId && !this.oauthRegistry.appId) {
      this.oauthRegistry.setAppId(this.options.appId);
    }
    this.ruleEngine = ruleEngine || new RuleEngine();
    this.eventBus = eventBus;
    this.realtimeService = realtimeService;
    if (this.eventBus) {
      this.initEventBusSubscriptions();
    }
  }

  public setEventBus(eventBus: EventBus): void {
    this.eventBus = eventBus;
    this.initEventBusSubscriptions();
  }

  public setLogService(logService: LogService): void {
    this.logService = logService;
  }

  public setAuthorizationService(authzService: AuthorizationService): void {
    this.authzService = authzService;
  }

  private initEventBusSubscriptions(): void {
    if (!this.eventBus) return;
    this.eventBus.onRecordAfterUpdate(async (ctx) => {
      const colName = typeof ctx.collection === 'string' ? ctx.collection : (ctx.collection as any)?.name;
      const col = colName ? await this.schemaService.getCollection(colName) : undefined;
      if (col && col.type === 'auth') {
        this.invalidateTokenCache(col.name, ctx.record.id);
        await this.realtimeService?.revalidateClientsByIdentity({
          collection: col.name,
          id: ctx.record.id,
        });
      }
    });
    this.eventBus.onRecordAfterDelete(async (ctx) => {
      const colName = typeof ctx.collection === 'string' ? ctx.collection : (ctx.collection as any)?.name;
      const col = colName ? await this.schemaService.getCollection(colName) : undefined;
      if (col && col.type === 'auth') {
        this.invalidateTokenCache(col.name, ctx.record.id);
        this.notifySessionRevoked({
          collection: col.name,
          id: ctx.record.id,
        });
      }
    });
  }

  public onSessionRevoked(listener: (filter: RealtimeIdentityFilter) => void): void {
    this.sessionRevokedListeners.push(listener);
  }

  private notifySessionRevoked(filter: RealtimeIdentityFilter): void {
    try {
      this.realtimeService?.revokeClientsByIdentity(filter);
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

  private getCachedAuthEntry(
    cacheKey: string
  ): { tokenKey: string; profile?: Record<string, any>; expiresAt: number } | null {
    const entry = this.tokenKeyCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.tokenKeyCache.delete(cacheKey);
      return null;
    }
    // Re-insert entry to move to the most-recently-used end in Map iteration order
    this.tokenKeyCache.delete(cacheKey);
    this.tokenKeyCache.set(cacheKey, entry);
    return entry;
  }

  private setCachedAuthEntry(cacheKey: string, tokenKey: string, profile?: Record<string, any>): void {
    this.tokenKeyCache.delete(cacheKey);
    if (this.tokenKeyCache.size >= this.maxTokenKeyCacheSize) {
      const firstKey = this.tokenKeyCache.keys().next().value;
      if (firstKey) this.tokenKeyCache.delete(firstKey);
    }
    this.tokenKeyCache.set(cacheKey, {
      tokenKey,
      profile,
      expiresAt: Date.now() + this.tokenKeyCacheTtlMs,
    });
  }

  private mergeHydratedProfile(
    decoded: AuthClaims,
    profile?: Record<string, any>,
    _col?: CollectionModel,
    assignedScopes?: string[]
  ): AuthClaims {
    const merged: AuthClaims = { ...decoded };
    if (profile) {
      for (const [key, val] of Object.entries(profile)) {
        if (!RESERVED_AUTH_CLAIM_KEYS.has(key)) {
          merged[key] = val;
        }
      }
    }
    if (Array.isArray(assignedScopes)) {
      merged.scopes = [...assignedScopes];
    } else if (!Array.isArray(merged.scopes)) {
      merged.scopes = [];
    }
    return merged;
  }

  public getCachedTokenKey(cacheKey: string): string | null {
    const entry = this.getCachedAuthEntry(cacheKey);
    return entry ? entry.tokenKey : null;
  }

  public setCachedTokenKey(cacheKey: string, tokenKey: string): void {
    this.setCachedAuthEntry(cacheKey, tokenKey);
  }

  public invalidateTokenCache(collection?: string, idOrEmail?: string): void {
    if (!collection && !idOrEmail) {
      this.tokenKeyCache.clear();
      return;
    }
    if (collection && idOrEmail) {
      this.tokenKeyCache.delete(`${collection}:${idOrEmail}`);
      return;
    }
    if (collection) {
      const prefix = `${collection}:`;
      for (const k of this.tokenKeyCache.keys()) {
        if (k.startsWith(prefix)) {
          this.tokenKeyCache.delete(k);
        }
      }
    }
  }

  public setRealtimeService(realtimeService: RealtimeService): void {
    this.realtimeService = realtimeService;
  }

  public getOAuthRegistry(): OAuthProviderRegistry {
    return this.oauthRegistry;
  }

  public async hashPassword(password: string): Promise<string> {
    const salt = await bcrypt.genSalt(10);
    return bcrypt.hash(password, salt);
  }

  public async verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  public generateToken(claims: AuthClaims, expiresIn: string | number = '7d'): string {
    return jwt.sign(claims, this.config.jwtSecret, { expiresIn: expiresIn as any });
  }

  public verifyToken(token: string): AuthClaims;
  public verifyToken(token: string): Promise<AuthClaims>;
  public verifyToken(token: string): any {
    let decoded: AuthClaims;
    try {
      decoded = jwt.verify(token, this.config.jwtSecret) as AuthClaims;
    } catch {
      throw new UnauthorizedError('Invalid or expired authentication token');
    }

    return this.verifyDecodedClaims(decoded);
  }

  /**
   * Re-verifies previously issued JWT claims against token expiration
   * and stored `tokenKey` / record existence.
   */
  public verifyClaims(claims: AuthClaims | null | undefined): boolean | Promise<boolean> {
    if (!claims || !claims.id || !claims.collection) {
      return false;
    }

    if (typeof claims.exp === 'number' && Math.floor(Date.now() / 1000) >= claims.exp) {
      return false;
    }

    try {
      const result = this.verifyDecodedClaims({ ...claims });
      if (result && typeof (result as any).then === 'function') {
        return (result as Promise<AuthClaims>).then(
          () => true,
          () => false
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Synchronizes an admin record into the control-plane registry using dialect-aware upsert SQL.
   */
  private syncAdminToRegistry(admin: any): Promise<void> | void {
    if (!admin || !this.registry || !this.isControlPlane) {
      return;
    }

    try {
      const driver = this.registry.getDriver();
      const columns = ['id', 'email', 'passwordHash', 'tokenKey', 'avatar', 'verified', 'created', 'updated'];
      const updateColumns = ['email', 'passwordHash', 'tokenKey', 'avatar', 'verified', 'created', 'updated'];
      const upsertSql = driver.dialect.upsertSql('_admins', columns, 'id', updateColumns);
      const isVerifiedVal = (admin.verified === true || admin.verified === 1 || String(admin.verified) === 'true' || String(admin.verified) === '1') ? 1 : 0;
      const runRes = driver
        .prepare(upsertSql)
        .run(
          admin.id,
          admin.email,
          admin.passwordHash,
          admin.tokenKey,
          admin.avatar || null,
          isVerifiedVal,
          admin.created,
          admin.updated
        );

      if (runRes && typeof (runRes as any).then === 'function') {
        return (runRes as Promise<any>).then(
          () => undefined,
          () => undefined
        );
      }
    } catch {
      // non-fatal registry sync
    }
  }

  private verifyDecodedClaims(decoded: AuthClaims): any {
    if (!decoded || !decoded.id || !decoded.collection) {
      throw new UnauthorizedError('Invalid authentication token payload');
    }

    // Verify tokenKey against stored tokenKey to ensure revoked / rotated sessions are rejected
    // Only route to _admins when the underlying credential is a real admin (not a policy-promoted local user)
    if (decoded.collection === '_admins' || (decoded.isAdmin && !decoded.elevatedByPolicy)) {
      const isTenantBound = Boolean(
        decoded.isTenantScoped ||
        (decoded.appSlug && decoded.appSlug !== 'default') ||
        (decoded.appId && decoded.appId !== 'default' && decoded.appId !== 'app_default')
      );

      const cacheKey = `_admins:${decoded.id}`;
      const cachedEntry = this.getCachedAuthEntry(cacheKey);
      if (cachedEntry !== null) {
        if (cachedEntry.tokenKey !== decoded.tokenKey) {
          throw new UnauthorizedError('Authentication token has been revoked or expired');
        }
        decoded.isSuperAdmin = cachedEntry.profile?.isSuperAdmin !== undefined
          ? Boolean(cachedEntry.profile.isSuperAdmin)
          : (!isTenantBound && Boolean(this.isControlPlane));
        decoded.isTenantScoped = isTenantBound || !this.isControlPlane;
        return decoded;
      }

      const adminRaw = (this.registry && this.isControlPlane)
        ? this.registry.getAdminById(decoded.id)
        : undefined;

      const finalizeAdmin = async (admin: any) => {
        if (!admin || !admin.tokenKey || admin.tokenKey !== decoded.tokenKey) {
          throw new UnauthorizedError('Authentication token has been revoked or expired');
        }
        let verifiedInRegistry = false;
        if (this.registry && this.isControlPlane) {
          try {
            const regAdmin = await this.registry.getAdminById(admin.id);
            verifiedInRegistry = Boolean(regAdmin);
          } catch {
            verifiedInRegistry = false;
          }
        }
        const isSuperAdmin = !isTenantBound && Boolean(this.isControlPlane && verifiedInRegistry);
        this.setCachedAuthEntry(cacheKey, admin.tokenKey, { isSuperAdmin });
        decoded.isSuperAdmin = isSuperAdmin;
        decoded.isTenantScoped = isTenantBound || !this.isControlPlane;
        return decoded;
      };

      const checkAndSaveAdmin = async (admin: any) => {
        const syncRes = this.syncAdminToRegistry(admin);
        if (syncRes && typeof (syncRes as any).then === 'function') {
          await syncRes;
        }
        return await finalizeAdmin(admin);
      };

      const resolveAdmin = async (admin: any) => {
        if (!admin) {
          const dbAdmin = await this.db.get<any>('SELECT * FROM _admins WHERE id = ?', decoded.id);
          return await checkAndSaveAdmin(dbAdmin);
        }
        return await checkAndSaveAdmin(admin);
      };

      if (adminRaw && typeof (adminRaw as any).then === 'function') {
        return (adminRaw as any).then((resolvedAdmin: any) => resolveAdmin(resolvedAdmin));
      }
      return resolveAdmin(adminRaw);
    } else {
      const colRaw = this.schemaService.getCollection(decoded.collection);

      const resolveCol = (col: any) => {
        if (!col || col.type !== 'auth') {
          throw new UnauthorizedError('Authentication token collection not found');
        }

        const attachUserScopes = (profile: Record<string, any>) => {
          if (!this.authzService) {
            return this.mergeHydratedProfile(decoded, profile, col, []);
          }
          if (typeof (this.db as any).getDriver === 'function' && typeof ((this.db as any).getDriver() as any)?.prepareSync === 'function') {
            const perms = this.authzService.getUserPermissionsSync(col.name, decoded.id);
            return this.mergeHydratedProfile(decoded, profile, col, perms);
          }
          return this.authzService
            .getUserPermissions(col.name, decoded.id)
            .then((perms) => this.mergeHydratedProfile(decoded, profile, col, perms));
        };

        const cacheKey = `${col.name}:${decoded.id}`;
        const cachedEntry = this.getCachedAuthEntry(cacheKey);
        if (cachedEntry !== null) {
          if (cachedEntry.tokenKey !== decoded.tokenKey) {
            throw new UnauthorizedError('Authentication token has been revoked or expired');
          }
          if (cachedEntry.profile) {
            return attachUserScopes(cachedEntry.profile);
          }
        }

        const qTable = this.db.dialect.quoteIdentifier(col.name);
        const recordRaw = this.db.get<any>(
          `SELECT * FROM ${qTable} WHERE id = ?`,
          decoded.id
        );

        const finalizeRecord = (record: any) => {
          if (!record || !record.tokenKey || record.tokenKey !== decoded.tokenKey) {
            throw new UnauthorizedError('Authentication token has been revoked or expired');
          }
          const profile = this.sanitizeAuthRecord(record, col);
          this.setCachedAuthEntry(cacheKey, record.tokenKey, profile);
          return attachUserScopes(profile);
        };

        if (recordRaw && typeof (recordRaw as any).then === 'function') {
          return (recordRaw as any).then((resolvedRecord: any) => finalizeRecord(resolvedRecord));
        }
        return finalizeRecord(recordRaw);
      };

      if (colRaw && typeof (colRaw as any).then === 'function') {
        return (colRaw as any).then((resolvedCol: any) => resolveCol(resolvedCol));
      }
      return resolveCol(colRaw);
    }
  }

  // --- Admin Auth ---

  public async hasAdmins(): Promise<boolean> {
    const registryHas = (this.registry && this.isControlPlane) ? await this.registry.hasAdmins() : false;
    if (registryHas) return true;
    const row = await this.db.get<any>('SELECT COUNT(*) as count FROM _admins');
    return (row?.count || 0) > 0;
  }

  public async createInitialAdmin(email: string, password: string, avatar?: string): Promise<Record<string, any>> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new AppError('Valid email is required', 400);
    }
    validatePasswordStrength(password);

    if (await this.hasAdmins()) {
      throw new AppError('Initial admin setup is already complete', 400);
    }

    const id = `adm_${crypto.randomBytes(6).toString('hex')}`;
    const passwordHash = await this.hashPassword(password);
    const tokenKey = crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();

    const insertSql = `
      INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM _admins)
    `;

    const result = await this.db.run(
      insertSql,
      id, cleanEmail, passwordHash, tokenKey, avatar || null, now, now
    );

    if (result && Number(result.changes || 0) === 0) {
      throw new AppError('Initial admin setup is already complete', 400);
    }

    if (this.registry && this.isControlPlane) {
      try {
        const regStmt = this.registry.getDriver().prepare(`
          INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
          SELECT ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM _admins)
        `);
        const regRes = regStmt.run(id, cleanEmail, passwordHash, tokenKey, avatar || null, now, now);
        if (regRes && typeof (regRes as any).then === 'function') {
          await regRes;
        }
      } catch {
        // ignore duplicate in system DB
      }
    }

    return {
      id,
      email: cleanEmail,
      avatar: avatar || null,
      created: now,
      updated: now,
    };
  }

  public async withRegistrationLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const cleanKey = key.trim().toLowerCase();
    const previous = this.registrationLocks.get(cleanKey) || Promise.resolve();
    let release: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.registrationLocks.set(cleanKey, current);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      if (this.registrationLocks.get(cleanKey) === current) {
        this.registrationLocks.delete(cleanKey);
      }
      release!();
    }
  }

  public async createAdmin(email: string, password: string, avatar?: string): Promise<Record<string, any>> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new AppError('Valid email is required', 400);
    }
    validatePasswordStrength(password);

    return this.withRegistrationLock(`_admins:${cleanEmail}`, async () => {
      if (this.registry && this.isControlPlane) {
        const regExisting = await this.registry.getAdminByEmail(cleanEmail);
        if (regExisting) {
          throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
        }
      }
      const existing = await this.db.get<any>('SELECT id FROM _admins WHERE LOWER(email) = ?', cleanEmail);
      if (existing) {
        throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
      }

      const id = `adm_${crypto.randomBytes(6).toString('hex')}`;
      const passwordHash = await this.hashPassword(password);
      const tokenKey = crypto.randomBytes(16).toString('hex');
      const now = new Date().toISOString();

      const insertSql = `
        INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM _admins WHERE LOWER(email) = ?)
      `;

      try {
        const result = await this.db.run(
          insertSql,
          id, cleanEmail, passwordHash, tokenKey, avatar || null, now, now, cleanEmail
        );

        if (result && Number(result.changes || 0) === 0) {
          throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
        }
      } catch (err: any) {
        if (
          err instanceof ConflictError ||
          err?.message?.includes('UNIQUE constraint failed') ||
          err?.message?.includes('duplicate key') ||
          err?.code === '23505' ||
          err?.number === 2627 ||
          err?.number === 2601
        ) {
          throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
        }
        throw err;
      }

      if (this.registry && this.isControlPlane) {
        try {
          const regStmt = this.registry.getDriver().prepare(`
            INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
            SELECT ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM _admins WHERE LOWER(email) = ?)
          `);
          const regRes = regStmt.run(id, cleanEmail, passwordHash, tokenKey, avatar || null, now, now, cleanEmail);
          if (regRes && typeof (regRes as any).then === 'function') {
            await regRes;
          }
        } catch {
          // ignore duplicate in system DB
        }
      }

      return {
        id,
        email: cleanEmail,
        avatar: avatar || null,
        created: now,
        updated: now,
      };
    });
  }

  public async authenticateAdmin(email: string, password: string): Promise<AuthResult> {
    const cleanEmail = email.trim().toLowerCase();
    let admin = (this.registry && this.isControlPlane)
      ? await this.registry.getAdminByEmail(cleanEmail)
      : undefined;
    if (!admin) {
      admin = await this.db.get<any>('SELECT * FROM _admins WHERE email = ?', cleanEmail);
      if (admin && this.registry && this.isControlPlane) {
        await this.syncAdminToRegistry(admin);
      }
    }
    if (!admin) {
      this.logService?.emit({
        category: 'auth',
        stream: 'admin-auth',
        level: 'warn',
        message: `Failed admin login attempt for '${cleanEmail}' (account not found)`,
        data: { email: cleanEmail },
      }, { skipConsole: true });
      throw new UnauthorizedError('Invalid admin credentials');
    }

    const valid = await this.verifyPassword(password, admin.passwordHash);
    if (!valid) {
      this.logService?.emit({
        category: 'auth',
        stream: 'admin-auth',
        level: 'warn',
        message: `Failed admin login attempt for '${cleanEmail}' (invalid password)`,
        authId: admin.id,
        authCollection: '_admins',
        data: { email: cleanEmail },
      }, { skipConsole: true });
      throw new UnauthorizedError('Invalid admin credentials');
    }

    const isSuper = Boolean(this.isControlPlane && (!this.options?.appSlug || this.options.appSlug === 'default'));
    const claims: AuthClaims = {
      id: admin.id,
      email: admin.email,
      collection: '_admins',
      tokenKey: admin.tokenKey,
      isAdmin: true,
      isSuperAdmin: isSuper,
      isTenantScoped: !isSuper,
      appId: this.options?.appId || (isSuper ? 'default' : undefined),
      appSlug: this.options?.appSlug || (isSuper ? 'default' : undefined),
    };

    const token = this.generateToken(claims, '14d');
    const adminSafe = this.sanitizeAdminRecord(admin);

    return {
      token,
      record: adminSafe,
    };
  }

  public sanitizeAdminRecord(admin: Record<string, any>): Record<string, any> {
    return {
      id: admin.id,
      email: admin.email,
      avatar: admin.avatar || null,
      created: admin.created,
      updated: admin.updated,
      verified: admin.verified !== undefined ? Boolean(admin.verified) : true,
    };
  }

  public sanitizeAuthRecord(
    record: Record<string, any>,
    col?: CollectionModel,
    isOwner = true
  ): Record<string, any> {
    const rawVerified = record.verified;
    let clean: Record<string, any>;
    if (col) {
      clean = RecordSanitizer.sanitize(record, col, undefined, isOwner);
    } else {
      clean = { ...record };
      const sensitive = [
        'passwordHash',
        'password_hash',
        'tokenKey',
        'token_key',
        'password',
        'resetToken',
        'reset_token',
        'verificationToken',
        'verification_token',
        'totpSecret',
        'totp_secret',
        'twoFactorSecret',
        'two_factor_secret',
        'backupCodes',
        'backup_codes',
        'recoveryCodes',
        'recovery_codes',
        'securityAnswers',
        'security_answers',
        'internalNotes',
        'internal_notes',
        'failedLoginAttempts',
        'failed_login_attempts',
      ];
      for (const key of sensitive) {
        delete clean[key];
      }
      if (clean.verified !== undefined) clean.verified = Boolean(clean.verified);
      if (clean.emailVisibility !== undefined) clean.emailVisibility = Boolean(clean.emailVisibility);
      if (!isOwner && !clean.emailVisibility) {
        delete clean.email;
      }
    }
    if (typeof rawVerified === 'number') {
      clean.verified = rawVerified;
    }
    return clean;
  }

  public async getAdminById(id: string): Promise<Record<string, any> | undefined> {
    let admin = (this.registry && this.isControlPlane)
      ? await this.registry.getAdminById(id)
      : undefined;
    if (!admin) {
      admin = await this.db.get<any>('SELECT * FROM _admins WHERE id = ?', id);
    }
    if (!admin) return undefined;
    return this.sanitizeAdminRecord(admin);
  }

  public async updateAdminPassword(email: string, newPassword: string): Promise<void> {
    const cleanEmail = email.trim().toLowerCase();
    const admin = (this.registry && this.isControlPlane)
      ? await this.registry.getAdminByEmail(cleanEmail)
      : await this.db.get<any>('SELECT id FROM _admins WHERE email = ?', cleanEmail);
    if (!admin) {
      throw new NotFoundError(`Admin with email '${cleanEmail}' not found`);
    }
    validatePasswordStrength(newPassword);
    const passwordHash = await this.hashPassword(newPassword);
    const tokenKey = crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();

    if (this.registry && this.isControlPlane) {
      await this.registry.updateAdminPassword(cleanEmail, passwordHash, tokenKey);
    }

    try {
      await this.db.run(
        'UPDATE _admins SET passwordHash = ?, tokenKey = ?, updated = ? WHERE email = ?',
        passwordHash, tokenKey, now, cleanEmail
      );
    } catch {
      // non-fatal if table doesn't exist in app database
    }

    this.invalidateTokenCache('_admins', admin.id);
    this.notifySessionRevoked({
      collection: '_admins',
      id: admin.id,
      email: cleanEmail,
    });
  }

  public async revokeAdminSessions(idOrEmail: string): Promise<void> {
    const clean = idOrEmail.trim().toLowerCase();
    const tokenKey = crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();

    let registryFound = false;
    let targetId: string | undefined = undefined;
    if (this.registry && this.isControlPlane) {
      const regAdmin = (await this.registry.getAdminById(idOrEmail)) || (await this.registry.getAdminByEmail(clean));
      if (regAdmin) {
        await this.registry.revokeAdminSessions(idOrEmail, tokenKey);
        registryFound = true;
        targetId = regAdmin.id;
      }
    }

    // Resolve canonical admin id from _admins table if not already resolved
    if (!targetId) {
      const dbAdmin = await this.db.get<{ id: string }>(
        'SELECT id FROM _admins WHERE id = ? OR email = ?',
        idOrEmail, clean
      );
      if (dbAdmin) {
        targetId = dbAdmin.id;
      }
    }

    let dbChanges = 0;
    try {
      const result = await this.db.run(
        'UPDATE _admins SET tokenKey = ?, updated = ? WHERE id = ? OR email = ?',
        tokenKey, now, idOrEmail, clean
      );
      dbChanges = Number(result.changes);
    } catch {
      // non-fatal if table doesn't exist in app database
    }

    if (dbChanges === 0 && !registryFound) {
      throw new NotFoundError(`Admin '${idOrEmail}' not found`);
    }

    if (targetId) {
      this.invalidateTokenCache('_admins', targetId);
    } else {
      this.invalidateTokenCache('_admins');
    }
    this.notifySessionRevoked({
      collection: '_admins',
      id: targetId,
      email: clean,
    });
  }

  public revokeRecordSessions(collectionName: string, idOrEmail: string): void | Promise<void> {
    const colRes = this.schemaService.getCollectionOrThrow(collectionName);

    const executeRevoke = (col: any) => {
      if (col.type !== 'auth') {
        throw new AppError(`Collection '${collectionName}' is not an auth collection`, 400);
      }
      const clean = idOrEmail.trim().toLowerCase();
      const qTable = this.db.dialect.quoteIdentifier(col.name);

      const handleExisting = (existing: any) => {
        const tokenKey = crypto.randomBytes(16).toString('hex');
        const now = new Date().toISOString();
        const resultRaw = this.db.run(
          `UPDATE ${qTable} SET tokenKey = ?, updated = ? WHERE id = ? OR email = ?`,
          tokenKey, now, idOrEmail, clean
        );

        const handleResult = (result: any) => {
          if (Number(result?.changes || 0) === 0) {
            throw new NotFoundError(`Record '${idOrEmail}' not found in '${collectionName}'`);
          }
          if (existing?.id) {
            this.invalidateTokenCache(col.name, existing.id);
            this.notifySessionRevoked({
              collection: col.name,
              id: existing.id,
              email: clean,
            });
          } else {
            this.invalidateTokenCache(col.name);
            this.notifySessionRevoked({
              collection: col.name,
              id: idOrEmail,
              email: clean,
            });
          }
        };

        if (resultRaw && typeof (resultRaw as any).then === 'function') {
          return (resultRaw as any).then(handleResult);
        }
        return handleResult(resultRaw);
      };

      const existingRaw = this.db.get<{ id: string }>(
        `SELECT id FROM ${qTable} WHERE id = ? OR email = ?`,
        idOrEmail, clean
      );
      if (existingRaw && typeof (existingRaw as any).then === 'function') {
        return (existingRaw as any).then(handleExisting);
      }
      return handleExisting(existingRaw);
    };

    if (colRes && typeof (colRes as any).then === 'function') {
      return (colRes as any).then(executeRevoke);
    }
    return executeRevoke(colRes);
  }

  // --- Collection Auth (Users / Customers etc.) ---

  public async authenticateRecord(
    collectionName: string,
    identity: string,
    password: string
  ): Promise<AuthResult> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    if (col.type !== 'auth') {
      throw new AppError(`Collection '${collectionName}' is not an auth collection`, 400);
    }

    const cleanIdentity = identity.trim().toLowerCase();
    const qTable = this.db.dialect.quoteIdentifier(col.name);
    const record = await this.db.get<any>(
      `SELECT * FROM ${qTable} WHERE email = ?`,
      cleanIdentity
    );

    if (!record) {
      this.logService?.emit({
        category: 'auth',
        stream: `auth:${col.name}`,
        level: 'warn',
        message: `Failed login attempt on '${col.name}' for '${cleanIdentity}'`,
        data: { collection: col.name, identity: cleanIdentity },
      }, { skipConsole: true });
      throw new UnauthorizedError('Invalid authentication credentials');
    }

    const valid = await this.verifyPassword(password, record.passwordHash);
    if (!valid) {
      this.logService?.emit({
        category: 'auth',
        stream: `auth:${col.name}`,
        level: 'warn',
        message: `Failed login attempt on '${col.name}' for '${cleanIdentity}' (invalid password)`,
        authId: record.id,
        authCollection: col.name,
        data: { collection: col.name, identity: cleanIdentity },
      }, { skipConsole: true });
      throw new UnauthorizedError('Invalid authentication credentials');
    }

    if (col.options?.requireEmailVerification === true) {
      const isVerified = Boolean(record.verified);
      if (!isVerified) {
        throw new ForbiddenError('Please verify your email address before logging in');
      }
    }

    const claims: AuthClaims = {
      id: record.id,
      email: record.email,
      collection: col.name,
      tokenKey: record.tokenKey,
      isAdmin: false,
    };

    const token = this.generateToken(claims, '7d');
    const recordSafe = this.sanitizeAuthRecord(record, col);

    return {
      token,
      record: recordSafe,
    };
  }

  // --- Email Verification ---

  public createVerificationToken(
    collectionName: string,
    recordId: string,
    email: string,
    tokenKey?: string,
    expiresIn: string | number = '24h'
  ): string {
    const currentAppSlug = (this.options?.appSlug || (this.isControlPlane ? 'default' : undefined) || 'default').trim().toLowerCase();
    const currentAppId = this.options?.appId || (currentAppSlug === 'default' ? 'app_default' : undefined);

    const payload = {
      id: recordId,
      email: email.trim().toLowerCase(),
      collection: collectionName,
      tokenKey: tokenKey || '',
      type: 'verification',
      action: 'verify-email',
      appId: currentAppId,
      appSlug: currentAppSlug,
    };
    return jwt.sign(payload, this.config.jwtSecret, { expiresIn: expiresIn as any });
  }

  public async verifyVerificationToken(token: string): Promise<{
    id: string;
    email: string;
    collection: string;
    tokenKey: string;
    appId?: string;
    appSlug?: string;
  }> {
    let decoded: any;
    try {
      decoded = jwt.verify(token, this.config.jwtSecret);
    } catch {
      throw new UnauthorizedError('Invalid or expired verification token');
    }

    if (!decoded || !decoded.id || !decoded.collection || decoded.type !== 'verification' || decoded.action !== 'verify-email') {
      throw new UnauthorizedError('Invalid verification token payload');
    }

    // Tenant / Application binding verification:
    // Reject tokens issued for another application to prevent cross-tenant token replay attacks
    const expectedAppSlug = (this.options?.appSlug || (this.isControlPlane ? 'default' : undefined) || 'default').trim().toLowerCase();
    const tokenAppSlug = (decoded.appSlug || '').trim().toLowerCase();

    if (!tokenAppSlug || tokenAppSlug !== expectedAppSlug) {
      throw new UnauthorizedError('Verification token was issued for a different application');
    }

    if (decoded.appId && this.options?.appId) {
      const isDefaultMatch = expectedAppSlug === 'default' &&
        (decoded.appId === 'default' || decoded.appId === 'app_default') &&
        (this.options.appId === 'default' || this.options.appId === 'app_default');

      if (!isDefaultMatch && decoded.appId !== this.options.appId) {
        throw new UnauthorizedError('Verification token was issued for a different application');
      }
    }

    if (decoded.collection === '_admins') {
      let admin = (this.registry && this.isControlPlane)
        ? await this.registry.getAdminById(decoded.id)
        : undefined;
      if (!admin) {
        admin = await this.db.get<any>('SELECT * FROM _admins WHERE id = ?', decoded.id);
      }
      if (!admin) {
        throw new NotFoundError('Admin account for verification not found');
      }
      const adminEmail = (admin.email || '').trim().toLowerCase();
      const tokenEmail = (decoded.email || '').trim().toLowerCase();
      if (!tokenEmail || tokenEmail !== adminEmail) {
        throw new UnauthorizedError('Verification token does not match the current account email');
      }
      if (decoded.tokenKey && admin.tokenKey && decoded.tokenKey !== admin.tokenKey) {
        throw new UnauthorizedError('Verification token has been invalidated');
      }
      return { id: admin.id, email: adminEmail, collection: '_admins', tokenKey: admin.tokenKey, appId: decoded.appId, appSlug: decoded.appSlug };
    } else {
      const col = await this.schemaService.getCollectionOrThrow(decoded.collection);
      if (col.type !== 'auth') {
        throw new AppError(`Collection '${decoded.collection}' is not an auth collection`, 400);
      }
      const qTable = this.db.dialect.quoteIdentifier(col.name);
      const record = await this.db.get<any>(`SELECT * FROM ${qTable} WHERE id = ?`, decoded.id);
      if (!record) {
        throw new NotFoundError(`Record '${decoded.id}' not found in '${col.name}'`);
      }
      const recordEmail = (record.email || '').trim().toLowerCase();
      const tokenEmail = (decoded.email || '').trim().toLowerCase();
      if (!tokenEmail || tokenEmail !== recordEmail) {
        throw new UnauthorizedError('Verification token does not match the current account email');
      }
      if (decoded.tokenKey && record.tokenKey && decoded.tokenKey !== record.tokenKey) {
        throw new UnauthorizedError('Verification token has been invalidated');
      }
      return { id: record.id, email: recordEmail, collection: col.name, tokenKey: record.tokenKey, appId: decoded.appId, appSlug: decoded.appSlug };
    }
  }

  public async requestVerification(collectionName: string, email: string): Promise<{ token: string; email: string }> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new AppError('Valid email is required', 400);
    }

    let targetId: string | undefined;
    let targetTokenKey: string | undefined;

    if (collectionName === '_admins') {
      let admin = await this.db.get<any>('SELECT id, tokenKey, verified FROM _admins WHERE LOWER(email) = ?', cleanEmail);
      if (!admin && this.registry && this.isControlPlane) {
        admin = await this.registry.getAdminByEmail(cleanEmail);
      }
      if (!admin) {
        throw new NotFoundError(`Admin with email '${cleanEmail}' not found`);
      }
      const isVerified = admin.verified === true || admin.verified === 1 || String(admin.verified) === 'true' || String(admin.verified) === '1';
      if (isVerified) {
        throw new AppError(`Admin '${cleanEmail}' is already verified`, 400);
      }
      targetId = admin.id;
      targetTokenKey = admin.tokenKey;
    } else {
      const col = await this.schemaService.getCollectionOrThrow(collectionName);
      if (col.type !== 'auth') {
        throw new AppError(`Collection '${collectionName}' is not an auth collection`, 400);
      }
      const qTable = this.db.dialect.quoteIdentifier(col.name);
      const record = await this.db.get<any>(`SELECT id, tokenKey, verified FROM ${qTable} WHERE LOWER(email) = ?`, cleanEmail);
      if (!record) {
        throw new NotFoundError(`Record with email '${cleanEmail}' not found in '${collectionName}'`);
      }
      const isVerified = record.verified === true || record.verified === 1 || String(record.verified) === 'true' || String(record.verified) === '1';
      if (isVerified) {
        throw new AppError(`Account '${cleanEmail}' is already verified`, 400);
      }
      targetId = record.id;
      targetTokenKey = record.tokenKey;
    }

    const cooldownKey = `${collectionName}:${cleanEmail}`;
    const lastSent = this.verificationCooldowns.get(cooldownKey);
    const nowMs = Date.now();
    const cooldownMs = 60000;
    if (lastSent && nowMs - lastSent < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - (nowMs - lastSent)) / 1000);
      throw new AppError(`A verification email was recently requested for '${cleanEmail}'. Please wait ${waitSec} seconds before requesting again.`, 429);
    }

    this.verificationCooldowns.set(cooldownKey, nowMs);
    if (this.verificationCooldowns.size > 2000) {
      for (const [k, timestamp] of this.verificationCooldowns.entries()) {
        if (nowMs - timestamp > cooldownMs) {
          this.verificationCooldowns.delete(k);
        }
      }
    }

    const token = this.createVerificationToken(collectionName, targetId!, cleanEmail, targetTokenKey);

    // Emit event on EventBus for email delivery plugins/mailers
    try {
      this.eventBus?.emit('email:verification', {
        collection: collectionName,
        id: targetId,
        email: cleanEmail,
        token,
        appId: this.options?.appId,
        appSlug: this.options?.appSlug,
      });
    } catch {
      // non-fatal
    }

    return { token, email: cleanEmail };
  }

  public async confirmVerification(token: string): Promise<Record<string, any>> {
    const claims = await this.verifyVerificationToken(token);
    this.verificationCooldowns.delete(`${claims.collection}:${claims.email.toLowerCase()}`);
    const now = new Date().toISOString();
    const isPg = this.db.dialect?.name === 'postgres';
    const verifiedVal = isPg ? true : 1;

    if (claims.collection === '_admins') {
      const result = await this.db.run(
        'UPDATE _admins SET verified = ?, updated = ? WHERE id = ?',
        verifiedVal, now, claims.id
      );
      if (result && Number(result.changes || 0) === 0) {
        throw new NotFoundError(`Admin '${claims.id}' not found`);
      }

      if (this.registry && this.isControlPlane) {
        try {
          const res = this.registry.updateAdminVerified(claims.id, true);
          if (res && typeof (res as any).then === 'function') {
            await res;
          }
        } catch {
          // non-fatal secondary registry sync
        }
      }
      const admin = await this.getAdminById(claims.id);
      if (!admin) {
        throw new NotFoundError(`Admin '${claims.id}' not found`);
      }
      return { ...admin, verified: true };
    } else {
      const col = await this.schemaService.getCollectionOrThrow(claims.collection);
      const qTable = this.db.dialect.quoteIdentifier(col.name);
      const result = await this.db.run(
        `UPDATE ${qTable} SET verified = ?, updated = ? WHERE id = ?`,
        verifiedVal, now, claims.id
      );
      if (result && Number(result.changes || 0) === 0) {
        throw new NotFoundError(`Record '${claims.id}' not found in '${col.name}'`);
      }

      const record = await this.db.get<any>(`SELECT * FROM ${qTable} WHERE id = ?`, claims.id);
      if (!record) {
        throw new NotFoundError(`Record '${claims.id}' not found in '${col.name}'`);
      }
      const safeRecord = this.sanitizeAuthRecord(record || {}, col);

      try {
        this.eventBus?.emit('email:verified', {
          collection: col.name,
          id: claims.id,
          email: claims.email,
          appId: this.options?.appId,
          appSlug: this.options?.appSlug,
        });
      } catch {
        // non-fatal
      }

      return { ...safeRecord, verified: true };
    }
  }

  // --- OAuth2 / Social Logins ---

  public async listAuthMethods(collectionName: string, redirectUri?: string): Promise<{ authProviders: AuthMethodProviderInfo[] }> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    if (col.type !== 'auth') {
      throw new AppError(`Collection '${collectionName}' is not an auth collection`, 400);
    }
    const providers = this.oauthRegistry.listAuthMethods(redirectUri, col.name);
    return {
      authProviders: providers,
    };
  }

  public async authenticateOAuth2(
    collectionName: string,
    providerName: string,
    code: string,
    codeVerifier: string,
    redirectUri?: string,
    createData?: Record<string, any>,
    fileStorageService?: FileStorageService,
    callerAuth?: any,
    state?: string,
    httpContext?: any,
    extraData?: any
  ): Promise<OAuthAuthResult> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    if (col.type !== 'auth') {
      throw new AppError(`Collection '${collectionName}' is not an auth collection`, 400);
    }

    const cleanProviderName = providerName.trim().toLowerCase();
    const provider = this.oauthRegistry.getProvider(cleanProviderName);
    if (!provider) {
      throw new AppError(`OAuth2 provider '${cleanProviderName}' is not configured or enabled`, 400);
    }

    if (!state) {
      throw new AppError('OAuth state parameter is required', 400);
    }

    // Validate and consume state before exchanging the code
    const session = this.oauthRegistry.validateAndConsumeState(
      state,
      cleanProviderName,
      col.name,
      codeVerifier,
      redirectUri,
      this.options?.appId
    );

    const effectiveRedirectUri = redirectUri || session.redirectUri;
    const effectiveExtraData =
      extraData ||
      (httpContext?.body?.extraData ? httpContext.body.extraData : undefined) ||
      (httpContext?.body?.user !== undefined ? { user: httpContext.body.user } : undefined) ||
      (createData?.extraData ? createData.extraData : undefined) ||
      (createData?.user !== undefined ? { user: createData.user } : undefined);

    // 1. Exchange authorization code and code_verifier with provider
    const exchange = await provider.exchangeCode(code, codeVerifier, effectiveRedirectUri, effectiveExtraData);
    const { id: providerUserId, email: rawEmail, name, avatarUrl, isEmailVerified, rawUser } = exchange.profile;
    const cleanEmail = (rawEmail || '').toLowerCase().trim();

    // 2. Check if external auth identity is already linked
    const existingLink = await this.db.get<any>(
      'SELECT * FROM _external_auths WHERE collection = ? AND provider = ? AND providerUserId = ?',
      col.name, cleanProviderName, providerUserId
    );

    let targetRecord: Record<string, any> | undefined;
    let isNewUser = false;
    const now = new Date().toISOString();
    const qTable = this.db.dialect.quoteIdentifier(col.name);

    if (existingLink) {
      targetRecord = await this.db.get<any>(`SELECT * FROM ${qTable} WHERE id = ?`, existingLink.recordId);
      if (targetRecord) {
        await this.db.run('UPDATE _external_auths SET updated = ? WHERE id = ?', now, existingLink.id);
      } else {
        await this.db.run('DELETE FROM _external_auths WHERE id = ?', existingLink.id);
      }
    }

    if (!targetRecord) {
      // 3. Check if account with same email already exists
      if (cleanEmail) {
        const existingByEmail = await this.db.get<any>(
          `SELECT * FROM ${qTable} WHERE email = ?`,
          cleanEmail
        );

        if (existingByEmail) {
          // Strict policy: provider email MUST be verified to prevent account takeover
          if (!isEmailVerified) {
            throw new AppError(
              `Cannot automatically link ${provider.displayName} account: provider email '${cleanEmail}' is not verified`,
              400
            );
          }

          targetRecord = existingByEmail;
          // Link this external auth to the existing user
          const linkId = `ea_${crypto.randomBytes(6).toString('hex')}`;
          await this.db.run(
            `INSERT INTO _external_auths (id, collection, recordId, provider, providerUserId, email, created, updated)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            linkId, col.name, existingByEmail.id, cleanProviderName, providerUserId, cleanEmail || null, now, now
          );
        }
      }
    }

    // 4. Provision new user if not found
    if (!targetRecord) {
      isNewUser = true;
      const newId = `r_${crypto.randomBytes(6).toString('hex')}`;
      const randomPassword = crypto.randomBytes(32).toString('hex');
      const passwordHash = await this.hashPassword(randomPassword);
      const tokenKey = crypto.randomBytes(16).toString('hex');

      const isPg = this.db.dialect?.name === 'postgres';
      let insertRecord: Record<string, any> = {
        id: newId,
        email: cleanEmail || `${cleanProviderName}_${providerUserId}@oauth.nodestack.local`,
        emailVisibility: isPg ? false : 0,
        verified: isPg ? Boolean(isEmailVerified) : (isEmailVerified ? 1 : 0),
        passwordHash,
        tokenKey,
        created: now,
        updated: now,
      };

      const hasNameField = col.schema.some((f) => f.name === 'name');
      if (hasNameField && name) {
        insertRecord.name = name;
      }

      const avatarField = col.schema.find((f) => f.name === 'avatar');
      if (avatarField && avatarUrl) {
        if (avatarField.type === 'file' && fileStorageService) {
          try {
            const guardedFetch = SsrfGuard.createGuardedFetch();
            const avatarRes = await guardedFetch(avatarUrl);
            if (avatarRes.ok) {
              const arrayBuf = await avatarRes.arrayBuffer();
              const buffer = Buffer.from(arrayBuf);
              const rawContentType = typeof (avatarRes.headers as any)?.get === 'function'
                ? (avatarRes.headers as any).get('content-type')
                : avatarRes.headers?.['content-type'];
              const mimeType = (rawContentType ? String(rawContentType).split(';')[0].trim().toLowerCase() : '') || 'image/png';
              const ext = mimeType.includes('jpeg') ? '.jpg' : mimeType.includes('gif') ? '.gif' : mimeType.includes('webp') ? '.webp' : '.png';
              const savedMeta = await fileStorageService.saveFile(
                col.id,
                newId,
                `avatar_${cleanProviderName}${ext}`,
                buffer,
                mimeType,
                avatarField.options
              );
              insertRecord.avatar = savedMeta.filename;
            }
          } catch {
            // Non-fatal if avatar download fails
          }
        } else if (avatarField.type === 'text' || avatarField.type === 'url') {
          insertRecord.avatar = avatarUrl;
        }
      }

      if (createData && typeof createData === 'object') {
        RecordValidator.assertProtectedFieldsOnCreate(col.schema, createData, Boolean(callerAuth?.isAdmin));
        const reservedFields = new Set(['id', 'passwordHash', 'tokenKey', 'created', 'updated']);
        for (const [key, val] of Object.entries(createData)) {
          if (reservedFields.has(key)) continue;
          if ((key === 'user' || key === 'extraData') && !col.schema.some((f) => f.name === key)) {
            continue;
          }
          insertRecord[key] = val;
        }
      }

      // 1. Trigger lifecycle hook: onRecordBeforeCreate
      const effectiveEventBus = this.eventBus || (httpContext as any)?.appScope?.eventBus;
      if (effectiveEventBus) {
        insertRecord = await effectiveEventBus.triggerRecordBeforeCreate(
          col.name,
          insertRecord,
          callerAuth,
          httpContext
        );
      }

      // 2. Enforce collection schema validation semantics before insertion
      for (const field of col.schema) {
        const val = insertRecord[field.name];
        const effectiveVal = val === undefined && field.defaultValue !== undefined ? field.defaultValue : val;
        RecordValidator.validateField(field, effectiveVal);
        insertRecord[field.name] = RecordValidator.normalizeFieldValue(field, val);
      }

      // 3. Enforce collection create authorization via central AuthorizationService
      const authz = this.authzService || new AuthorizationService(this.db, this.schemaService, this.ruleEngine);
      const createDecision = await authz.authorizeCollectionRecord(callerAuth, col, 'create', {
        data: insertRecord,
      });

      if (!createDecision.allowed) {
        if (!col.rlsEnabled) {
          throw new ForbiddenError(`Public registration is disabled for collection '${collectionName}'`);
        }
        throw new ForbiddenError(createDecision.reason || `You are not allowed to create records in '${collectionName}'`);
      }

      // 4. Insert into database
      const columns = Object.keys(insertRecord).map((k) => this.db.dialect.quoteIdentifier(k));
      const placeholders = Object.keys(insertRecord).map(() => '?');
      const values = Object.values(insertRecord);

      await this.db.run(
        `INSERT INTO ${qTable} (${columns.join(', ')})
        VALUES (${placeholders.join(', ')})`,
        ...values
      );

      // 5. Link external social identity
      const linkId = `ea_${crypto.randomBytes(6).toString('hex')}`;
      await this.db.run(
        `INSERT INTO _external_auths (id, collection, recordId, provider, providerUserId, email, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        linkId, col.name, newId, cleanProviderName, providerUserId, cleanEmail || null, now, now
      );

      targetRecord = insertRecord;

      // 6. Trigger lifecycle hook: onRecordAfterCreate
      if (effectiveEventBus) {
        const hookRecord = { ...insertRecord, password: '[SET]' };
        await effectiveEventBus.triggerRecordAfterCreate(
          col.name,
          hookRecord,
          callerAuth,
          httpContext
        );
      }

      // 7. Broadcast realtime event (pass raw record so RealtimeService sanitizes per client based on subscriber identity)
      const effectiveRealtime = this.realtimeService || (httpContext as any)?.appScope?.realtime;
      if (effectiveRealtime) {
        effectiveRealtime.broadcast('create', col.name, insertRecord);
      }
    }

    if (!targetRecord) {
      throw new AppError('Failed to resolve authenticated user', 500);
    }

    // 5. Issue JWT session token
    const claims: AuthClaims = {
      id: targetRecord.id,
      email: targetRecord.email,
      collection: col.name,
      tokenKey: targetRecord.tokenKey,
      isAdmin: false,
    };

    const token = this.generateToken(claims, '7d');
    const recordSafe = this.sanitizeAuthRecord(targetRecord, col);

    return {
      token,
      record: recordSafe,
      meta: {
        provider: cleanProviderName,
        isNew: isNewUser,
        providerUserId,
        rawUser,
      },
    };
  }

  public async getExternalAuths(collectionName: string, recordId: string): Promise<ExternalAuthModel[]> {
    const rows = await this.db.all<any>(
      'SELECT * FROM _external_auths WHERE collection = ? AND recordId = ? ORDER BY created ASC',
      collectionName, recordId
    );
    return rows;
  }

  public async unlinkExternalAuth(collectionName: string, recordId: string, provider: string): Promise<void> {
    const result = await this.db.run(
      'DELETE FROM _external_auths WHERE collection = ? AND recordId = ? AND provider = ?',
      collectionName, recordId, provider.toLowerCase()
    );
    if (Number(result.changes) === 0) {
      throw new NotFoundError(`External auth '${provider}' not linked to record '${recordId}'`);
    }
  }
}
