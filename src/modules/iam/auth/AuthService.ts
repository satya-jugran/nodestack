import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import { DatabaseService } from '../../datastore/database/DatabaseService';
import { ConfigService } from '../../../kernel/config/ConfigService';
import { AppError, ConflictError, NotFoundError, UnauthorizedError, ForbiddenError } from '../../../kernel/errors/AppError';
import { generateId } from '../../../kernel/id';
import { AppRegistry } from '../../../control-plane/tenants/AppRegistry';
import { AppAuthConfig } from '../../../control-plane/tenants/models/App';
import { OAuthProviderRegistry } from './oauth/OAuthProviderRegistry';
import { AuthMethodProviderInfo } from './oauth/types';
import type { IFileStorageService } from '../../../contracts/storage';
import { EventBus } from '../../../kernel/events/EventBus';
import type { ICacheStore, IPubSubBus } from '../../../contracts/distributed';
import type { IRealtimePublisher, RealtimeIdentityFilter } from '../../../contracts/messaging';
import { SsrfGuard } from '../../../kernel/security/SsrfGuard';
import type { LogService } from '../../observability/logger/LogService';
import type { AuthClaims, IPolicyEvaluator } from '../../../contracts/iam';
import { TokenService } from '../TokenService';
import { SessionService } from '../SessionService';
import { UserService, SelfUserDto, SYSTEM_USERS_COLLECTION_ID } from './UserService';
import { IdentityService } from './IdentityService';
import { COMMON_WEAK_PASSWORDS, validatePasswordStrength } from './passwordPolicy';

export { COMMON_WEAK_PASSWORDS, validatePasswordStrength };
export type { AuthClaims };

export interface AuthServiceOptions {
  appId?: string;
  appName?: string;
  isControlPlane?: boolean;
  authzService?: IPolicyEvaluator;
  logService?: LogService;
  cache?: ICacheStore;
  pubSub?: IPubSubBus;
  tokenService?: TokenService;
  sessionService?: SessionService;
}

export interface AuthResult {
  token: string;
  record: Record<string, any>;
}

export interface UserAuthResult {
  token: string;
  user: SelfUserDto;
}

export interface OAuthAuthResult extends UserAuthResult {
  meta: {
    provider: string;
    isNew: boolean;
    providerUserId: string;
    rawUser: Record<string, any>;
  };
}

export interface RegisterUserInput {
  email: string;
  password: string;
  displayName?: string;
}

export interface OAuth2LoginInput {
  provider: string;
  code: string;
  codeVerifier: string;
  state: string;
  redirectUri?: string;
  extraData?: any;
}

export class AuthService {
  private oauthRegistry: OAuthProviderRegistry;
  private authzService?: IPolicyEvaluator;
  private eventBus?: EventBus;
  private realtimeService?: IRealtimePublisher;
  private readonly tokenService: TokenService;
  private readonly sessionService: SessionService;
  private registrationLocks = new Map<string, Promise<void>>();
  private verificationCooldowns = new Map<string, number>();
  private logService?: LogService;
  public readonly isControlPlane: boolean;

  constructor(
    private db: DatabaseService,
    private config: ConfigService,
    private userService: UserService,
    private identityService: IdentityService,
    private registry?: AppRegistry,
    oauthRegistry?: OAuthProviderRegistry,
    eventBus?: EventBus,
    realtimeService?: IRealtimePublisher,
    private options?: AuthServiceOptions
  ) {
    this.isControlPlane =
      options?.isControlPlane !== undefined
        ? Boolean(options.isControlPlane)
        : Boolean(this.registry && (!options?.appName || options.appName === 'default'));
    this.oauthRegistry =
      oauthRegistry || new OAuthProviderRegistry(undefined, this.options?.appId, this.options?.cache);
    if (this.options?.appId && !this.oauthRegistry.appId) {
      this.oauthRegistry.setAppId(this.options.appId);
    }
    if (this.options?.cache && !this.oauthRegistry.getCacheStore()) {
      this.oauthRegistry.setCacheStore(this.options.cache);
    }
    this.eventBus = eventBus;
    this.realtimeService = realtimeService;
    this.authzService = options?.authzService;
    this.logService = options?.logService;
    this.tokenService =
      options?.tokenService ??
      new TokenService(this.config, {
        appName: options?.appName || 'default',
        cache: options?.cache,
      });
    this.sessionService =
      options?.sessionService ??
      new SessionService({
        appName: options?.appName || 'default',
        pubSub: options?.pubSub,
        realtimeService: this.realtimeService,
      });

    // Evict local token/user caches when remote peer nodes broadcast session revocations
    this.sessionService.onSessionRevoked((filter, isRemote) => {
      if (!isRemote) return;
      const isAdminFilter =
        filter.collection === '_admins' ||
        filter.principalType === 'admin' ||
        filter.onlySuperAdmin ||
        (!filter.collection && !filter.principalType);
      const isUserFilter =
        filter.collection === '_users' ||
        filter.principalType === 'user' ||
        (!filter.collection && !filter.principalType);

      if (isAdminFilter) {
        this.tokenService.evictLocalAdminCache(filter.id);
      }
      if (isUserFilter) {
        this.userService.invalidateCache(filter.id);
      }
    });
  }

  public async init(): Promise<void> {
    await this.sessionService.subscribe();
  }

  public async dispose(): Promise<void> {
    await this.sessionService.dispose();
    this.tokenService.evictLocalAdminCache();
  }

  public getTokenService(): TokenService {
    return this.tokenService;
  }

  public getSessionService(): SessionService {
    return this.sessionService;
  }

  public setEventBus(eventBus: EventBus): void {
    this.eventBus = eventBus;
  }

  public setLogService(logService: LogService): void {
    this.logService = logService;
  }

  public setAuthorizationService(authzService: IPolicyEvaluator): void {
    this.authzService = authzService;
  }

  public setRealtimeService(realtimeService: IRealtimePublisher): void {
    this.realtimeService = realtimeService;
    this.sessionService.setRealtimeService(realtimeService);
  }

  public getOAuthRegistry(): OAuthProviderRegistry {
    return this.oauthRegistry;
  }

  public onSessionRevoked(listener: (filter: RealtimeIdentityFilter) => void): void {
    this.sessionService.onSessionRevoked(listener);
  }

  private notifySessionRevoked(filter: RealtimeIdentityFilter): void {
    this.sessionService.notifySessionRevoked(filter);
  }

  public invalidateTokenCache(scope?: 'admin' | 'user' | string, id?: string): void {
    if (!scope && !id) {
      this.tokenService.invalidateAdminCache();
      this.userService.invalidateCache();
      return;
    }
    if (scope === 'admin' || scope === '_admins') {
      this.tokenService.invalidateAdminCache(id);
      return;
    }
    if (scope === 'user' || scope === '_users') {
      this.userService.invalidateCache(id);
      return;
    }
    if (id) {
      this.tokenService.invalidateAdminCache(id);
      this.userService.invalidateCache(id);
    } else {
      this.tokenService.invalidateAdminCache();
      this.userService.invalidateCache();
    }
  }

  public async hashPassword(password: string): Promise<string> {
    const salt = await bcrypt.genSalt(10);
    return bcrypt.hash(password, salt);
  }

  public async verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  public generateToken(claims: AuthClaims, expiresIn: string | number = '7d'): string {
    return this.tokenService.sign(claims, expiresIn);
  }

  public verifyToken(token: string): AuthClaims;
  public verifyToken(token: string): Promise<AuthClaims>;
  public verifyToken(token: string): any {
    const decoded = this.tokenService.verify(token);
    return this.verifyDecodedClaims(decoded);
  }

  /**
   * Re-verifies previously issued JWT claims against token expiration,
   * stored `tokenKey`, and account status (`disabled`).
   */
  public verifyClaims(claims: AuthClaims | null | undefined): boolean | Promise<boolean> {
    if (!claims || !claims.id) {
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

  private isAdminPrincipal(decoded: AuthClaims): boolean {
    if (decoded.principalType === 'admin') return true;
    if (decoded.isAdmin && !decoded.elevatedByPolicy) return true;
    if (typeof decoded.id === 'string' && decoded.id.startsWith('adm_')) return true;
    return false;
  }

  private verifyDecodedClaims(decoded: AuthClaims): Promise<AuthClaims> {
    if (!decoded || !decoded.id) {
      throw new UnauthorizedError('Invalid authentication token payload');
    }

    if (this.isAdminPrincipal(decoded)) {
      return this.verifyAdminDecodedClaims(decoded);
    }
    return this.verifyUserDecodedClaims(decoded);
  }

  private get useRegistryAdminStore(): boolean {
    return Boolean(this.registry && this.isControlPlane);
  }

  private get isTenantNonControlPlane(): boolean {
    return this.options?.isControlPlane === false && !this.registry;
  }

  private assertControlPlaneAdminStore(): void {
    if (this.isTenantNonControlPlane) {
      throw new ForbiddenError(
        'Super-admins are managed exclusively on the host control plane (system.db). Use IAM users (app:admin) or API keys for tenant-scoped administration.'
      );
    }
  }

  private async verifyAdminDecodedClaims(decoded: AuthClaims): Promise<AuthClaims> {
    if (this.isTenantNonControlPlane) {
      throw new UnauthorizedError('Authentication token has been revoked or expired');
    }

    const isTenantBound = Boolean(
      decoded.isTenantScoped ||
        (decoded.appName && decoded.appName !== 'default') ||
        (decoded.appId && decoded.appId !== 'default' && decoded.appId !== 'app_default')
    );

    const cachedEntry = await this.tokenService.getCachedAdminEntry(decoded.id);
    if (cachedEntry !== null) {
      if (cachedEntry.tokenKey !== decoded.tokenKey) {
        throw new UnauthorizedError('Authentication token has been revoked or expired');
      }
      if (cachedEntry.disabled) {
        throw new ForbiddenError('Admin account is disabled', { code: 'ACCOUNT_DISABLED' });
      }
      decoded.principalType = 'admin';
      decoded.isSuperAdmin =
        cachedEntry.isSuperAdmin !== undefined
          ? Boolean(cachedEntry.isSuperAdmin)
          : !isTenantBound && Boolean(this.isControlPlane);
      decoded.isTenantScoped = isTenantBound || !this.isControlPlane;
      return decoded;
    }

    // Control plane reads exclusively from system.db (AppRegistry) — never falls back to default tenant DB.
    let admin: any;
    let verifiedInRegistry = false;
    if (this.useRegistryAdminStore) {
      try {
        admin = await this.registry!.getAdminById(decoded.id);
        verifiedInRegistry = Boolean(admin);
      } catch {
        verifiedInRegistry = false;
      }
    } else {
      admin = await this.db.get<any>('SELECT * FROM _admins WHERE id = ?', decoded.id);
    }

    if (!admin || !admin.tokenKey || admin.tokenKey !== decoded.tokenKey) {
      throw new UnauthorizedError('Authentication token has been revoked or expired');
    }

    if (UserService.toBoolean(admin.disabled)) {
      throw new ForbiddenError('Admin account is disabled', { code: 'ACCOUNT_DISABLED' });
    }

    const isSuperAdmin = !isTenantBound && Boolean(this.isControlPlane && verifiedInRegistry);
    this.tokenService.setCachedAdminEntry(admin.id, admin.tokenKey, isSuperAdmin, false);
    decoded.principalType = 'admin';
    decoded.isSuperAdmin = isSuperAdmin;
    decoded.isTenantScoped = isTenantBound || !this.isControlPlane;
    return decoded;
  }

  private async verifyUserDecodedClaims(decoded: AuthClaims): Promise<AuthClaims> {
    const snap = await this.userService.getAuthSnapshot(decoded.id);
    if (!snap || !snap.tokenKey || snap.tokenKey !== decoded.tokenKey) {
      throw new UnauthorizedError('Authentication token has been revoked or expired');
    }
    if (snap.disabled) {
      throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
    }

    const scopes = this.authzService
      ? await this.authzService.getUserPermissions(snap.id)
      : [];

    return {
      ...decoded,
      id: snap.id,
      email: snap.email || '',
      verified: snap.verified,
      displayName: snap.displayName,
      avatar: snap.avatar,
      principalType: 'user',
      authProvider: 'local',
      isAdmin: false,
      isSuperAdmin: false,
      scopes,
    };
  }

  // ==========================================
  // Admin Authentication (_admins)
  // ==========================================

  private adminBoolDbVal(val: boolean): boolean | number {
    return this.db.dialect?.name === 'postgres' ? Boolean(val) : val ? 1 : 0;
  }

  private async countActiveAdmins(): Promise<number> {
    if (this.useRegistryAdminStore) {
      return await this.registry!.countActiveAdmins();
    }
    const boolFalse = this.db.dialect ? this.db.dialect.booleanLiteral(false) : '0';
    const row = await this.db.get<any>(
      `SELECT COUNT(*) as count FROM _admins WHERE disabled = ${boolFalse} OR disabled IS NULL`
    );
    return Number(row?.count || 0);
  }

  private async getRawAdminByIdOrEmail(idOrEmail: string): Promise<any | undefined> {
    const raw = String(idOrEmail || '').trim();
    if (!raw) return undefined;
    const clean = raw.toLowerCase();
    if (this.useRegistryAdminStore) {
      return (await this.registry!.getAdminById(raw)) || (await this.registry!.getAdminByEmail(clean));
    }
    return await this.db.get<any>('SELECT * FROM _admins WHERE id = ? OR LOWER(email) = ?', raw, clean);
  }

  public async hasAdmins(): Promise<boolean> {
    if (this.isTenantNonControlPlane) {
      return false;
    }
    if (this.useRegistryAdminStore) {
      return await this.registry!.hasAdmins();
    }
    const row = await this.db.get<any>('SELECT COUNT(*) as count FROM _admins');
    return (row?.count || 0) > 0;
  }

  public async listAdmins(): Promise<Record<string, any>[]> {
    if (this.isTenantNonControlPlane) {
      return [];
    }
    const rows = this.useRegistryAdminStore
      ? await this.registry!.getAllAdmins()
      : await this.db.all<any>('SELECT * FROM _admins ORDER BY created ASC');
    return (rows || []).map((r) => this.sanitizeAdminRecord(r));
  }

  public async createInitialAdmin(
    email: string,
    password: string,
    avatar?: string,
    displayName?: string
  ): Promise<Record<string, any>> {
    this.assertControlPlaneAdminStore();
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new AppError('Valid email is required', 400);
    }
    validatePasswordStrength(password);

    if (await this.hasAdmins()) {
      throw new AppError('Initial admin setup is already complete', 400);
    }

    const id = generateId('adm');
    const passwordHash = await this.hashPassword(password);
    const tokenKey = crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();
    const cleanDisplayName =
      displayName !== undefined && displayName !== null && String(displayName).trim() !== ''
        ? String(displayName).trim()
        : null;
    const cleanAvatar =
      avatar !== undefined && avatar !== null && String(avatar).trim() !== ''
        ? String(avatar).trim()
        : null;

    if (this.useRegistryAdminStore) {
      const created = await this.registry!.createInitialAdminAtomic({
        id,
        email: cleanEmail,
        displayName: cleanDisplayName,
        passwordHash,
        tokenKey,
        avatar: cleanAvatar,
        verified: false,
        disabled: false,
        created: now,
        updated: now,
      });
      if (!created) {
        throw new AppError('Initial admin setup is already complete', 400);
      }
    } else {
      const insertSql = `
        INSERT INTO _admins (id, email, displayName, passwordHash, tokenKey, avatar, verified, disabled, lastLoginAt, created, updated)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM _admins)
      `;

      const result = await this.db.run(
        insertSql,
        id,
        cleanEmail,
        cleanDisplayName,
        passwordHash,
        tokenKey,
        cleanAvatar,
        this.adminBoolDbVal(false),
        this.adminBoolDbVal(false),
        now,
        now
      );

      if (result && Number(result.changes || 0) === 0) {
        throw new AppError('Initial admin setup is already complete', 400);
      }
    }

    this.logService?.emit(
      {
        category: 'auth',
        stream: 'admin-auth',
        level: 'info',
        message: `Initial admin '${cleanEmail}' created`,
        authId: id,
        authCollection: '_admins',
        data: { adminId: id, email: cleanEmail, action: 'admin.create_initial' },
      },
      { skipConsole: true }
    );

    return {
      id,
      email: cleanEmail,
      displayName: cleanDisplayName,
      avatar: cleanAvatar,
      verified: false,
      disabled: false,
      lastLoginAt: null,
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

  public async createAdmin(
    email: string,
    password: string,
    avatar?: string,
    displayName?: string
  ): Promise<Record<string, any>> {
    this.assertControlPlaneAdminStore();
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new AppError('Valid email is required', 400);
    }
    validatePasswordStrength(password);

    return this.withRegistrationLock(`_admins:${cleanEmail}`, async () => {
      if (this.useRegistryAdminStore) {
        const regExisting = await this.registry!.getAdminByEmail(cleanEmail);
        if (regExisting) {
          throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
        }
      } else {
        const existing = await this.db.get<any>('SELECT id FROM _admins WHERE LOWER(email) = ?', cleanEmail);
        if (existing) {
          throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
        }
      }

      const id = generateId('adm');
      const passwordHash = await this.hashPassword(password);
      const tokenKey = crypto.randomBytes(16).toString('hex');
      const now = new Date().toISOString();
      const cleanDisplayName =
        displayName !== undefined && displayName !== null && String(displayName).trim() !== ''
          ? String(displayName).trim()
          : null;
      const cleanAvatar =
        avatar !== undefined && avatar !== null && String(avatar).trim() !== ''
          ? String(avatar).trim()
          : null;

      try {
        if (this.useRegistryAdminStore) {
          const created = await this.registry!.createAdminAtomic({
            id,
            email: cleanEmail,
            displayName: cleanDisplayName,
            passwordHash,
            tokenKey,
            avatar: cleanAvatar,
            verified: false,
            disabled: false,
            created: now,
            updated: now,
          });
          if (!created) {
            throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
          }
        } else {
          const insertSql = `
            INSERT INTO _admins (id, email, displayName, passwordHash, tokenKey, avatar, verified, disabled, lastLoginAt, created, updated)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM _admins WHERE LOWER(email) = ?)
          `;
          const result = await this.db.run(
            insertSql,
            id,
            cleanEmail,
            cleanDisplayName,
            passwordHash,
            tokenKey,
            cleanAvatar,
            this.adminBoolDbVal(false),
            this.adminBoolDbVal(false),
            now,
            now,
            cleanEmail
          );
          if (result && Number(result.changes || 0) === 0) {
            throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
          }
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

      this.logService?.emit(
        {
          category: 'auth',
          stream: 'admin-auth',
          level: 'info',
          message: `Admin '${cleanEmail}' created`,
          authId: id,
          authCollection: '_admins',
          data: { adminId: id, email: cleanEmail, action: 'admin.create' },
        },
        { skipConsole: true }
      );

      return {
        id,
        email: cleanEmail,
        displayName: cleanDisplayName,
        avatar: cleanAvatar,
        verified: false,
        disabled: false,
        lastLoginAt: null,
        created: now,
        updated: now,
      };
    });
  }

  public async authenticateAdmin(email: string, password: string): Promise<AuthResult> {
    if (this.isTenantNonControlPlane) {
      throw new UnauthorizedError('Invalid admin credentials');
    }
    const cleanEmail = email.trim().toLowerCase();
    const admin = this.useRegistryAdminStore
      ? await this.registry!.getAdminByEmail(cleanEmail)
      : await this.db.get<any>('SELECT * FROM _admins WHERE LOWER(email) = ?', cleanEmail);

    if (!admin) {
      this.logService?.emit(
        {
          category: 'auth',
          stream: 'admin-auth',
          level: 'warn',
          message: `Failed admin login attempt for '${cleanEmail}' (account not found)`,
          data: { email: cleanEmail },
        },
        { skipConsole: true }
      );
      throw new UnauthorizedError('Invalid admin credentials');
    }

    // Verify password BEFORE checking disabled status to prevent unauthenticated account-status enumeration
    const valid = await this.verifyPassword(password, admin.passwordHash);
    if (!valid) {
      this.logService?.emit(
        {
          category: 'auth',
          stream: 'admin-auth',
          level: 'warn',
          message: `Failed admin login attempt for '${cleanEmail}' (invalid password)`,
          authId: admin.id,
          authCollection: '_admins',
          data: { email: cleanEmail },
        },
        { skipConsole: true }
      );
      throw new UnauthorizedError('Invalid admin credentials');
    }

    if (UserService.toBoolean(admin.disabled)) {
      this.logService?.emit(
        {
          category: 'auth',
          stream: 'admin-auth',
          level: 'warn',
          message: `Blocked admin login attempt for disabled account '${cleanEmail}'`,
          authId: admin.id,
          authCollection: '_admins',
          data: { email: cleanEmail },
        },
        { skipConsole: true }
      );
      throw new ForbiddenError('Admin account is disabled', { code: 'ACCOUNT_DISABLED' });
    }

    const now = new Date().toISOString();
    if (this.useRegistryAdminStore) {
      await this.registry!.touchAdminLastLogin(admin.id, now);
    } else {
      try {
        await this.db.run('UPDATE _admins SET lastLoginAt = ? WHERE id = ?', now, admin.id);
      } catch {
        // non-fatal
      }
    }

    const isSuper = Boolean(this.isControlPlane && (!this.options?.appName || this.options.appName === 'default'));
    const claims: AuthClaims = {
      id: admin.id,
      email: admin.email,
      displayName: admin.displayName ?? null,
      principalType: 'admin',
      tokenKey: admin.tokenKey,
      isAdmin: true,
      isSuperAdmin: isSuper,
      isTenantScoped: !isSuper,
      appId: this.options?.appId || (isSuper ? 'default' : undefined),
      appName: this.options?.appName || (isSuper ? 'default' : undefined),
    };

    const token = this.generateToken(claims, '14d');
    const adminSafe = this.sanitizeAdminRecord({ ...admin, lastLoginAt: now });

    return {
      token,
      record: adminSafe,
    };
  }

  public sanitizeAdminRecord(admin: Record<string, any>): Record<string, any> {
    return {
      id: admin.id,
      email: admin.email,
      displayName: admin.displayName ?? null,
      avatar: admin.avatar || null,
      created: admin.created,
      updated: admin.updated,
      verified: admin.verified !== undefined ? UserService.toBoolean(admin.verified) : true,
      disabled: UserService.toBoolean(admin.disabled),
      lastLoginAt: admin.lastLoginAt ?? null,
    };
  }

  public async getAdminById(id: string): Promise<Record<string, any> | undefined> {
    if (this.isTenantNonControlPlane) {
      return undefined;
    }
    const admin = this.useRegistryAdminStore
      ? await this.registry!.getAdminById(id)
      : await this.db.get<any>('SELECT * FROM _admins WHERE id = ?', id);
    if (!admin) return undefined;
    return this.sanitizeAdminRecord(admin);
  }

  public async updateAdmin(
    idOrEmail: string,
    dto: {
      displayName?: string | null;
      avatar?: string | null;
      password?: string;
      disabled?: boolean;
    },
    actorId?: string
  ): Promise<Record<string, any>> {
    this.assertControlPlaneAdminStore();

    return this.withRegistrationLock('_admins:lifecycle', async () => {
      const existing = await this.getRawAdminByIdOrEmail(idOrEmail);
      if (!existing) {
        throw new NotFoundError(`Admin '${idOrEmail}' not found`);
      }

      const patch: {
        displayName?: string | null;
        avatar?: string | null;
        disabled?: boolean;
        passwordHash?: string;
        tokenKey?: string;
        updated?: string;
      } = {};

      let shouldRevokeSessions = false;
      let requireAnotherActiveAdmin = false;

      if (dto.displayName !== undefined) {
        patch.displayName =
          dto.displayName !== null && String(dto.displayName).trim() !== ''
            ? String(dto.displayName).trim()
            : null;
      }

      if (dto.avatar !== undefined) {
        patch.avatar =
          dto.avatar !== null && String(dto.avatar).trim() !== ''
            ? String(dto.avatar).trim()
            : null;
      }

      if (dto.disabled !== undefined) {
        const nextDisabled = Boolean(dto.disabled);
        const currentlyDisabled = UserService.toBoolean(existing.disabled);
        if (nextDisabled && actorId && existing.id === actorId) {
          throw new AppError('You cannot disable your own admin account', 400);
        }
        if (nextDisabled && !currentlyDisabled) {
          const activeCount = await this.countActiveAdmins();
          if (activeCount <= 1) {
            throw new AppError('Cannot disable the last active super-admin account', 400);
          }
          requireAnotherActiveAdmin = true;
          patch.tokenKey = crypto.randomBytes(16).toString('hex');
          shouldRevokeSessions = true;
        }
        patch.disabled = nextDisabled;
      }

      if (dto.password !== undefined && dto.password !== '') {
        validatePasswordStrength(String(dto.password));
        patch.passwordHash = await this.hashPassword(String(dto.password));
        patch.tokenKey = crypto.randomBytes(16).toString('hex');
        shouldRevokeSessions = true;
      }

      const now = new Date().toISOString();
      patch.updated = now;

      if (Object.keys(patch).length > 1) {
        if (this.useRegistryAdminStore) {
          const updatedOk = await this.registry!.updateAdmin(existing.id, patch, {
            requireAnotherActiveAdmin,
          });
          if (!updatedOk && requireAnotherActiveAdmin) {
            throw new AppError('Cannot disable the last active super-admin account', 400);
          }
        } else {
          const sets: string[] = [];
          const params: any[] = [];
          if (patch.displayName !== undefined) {
            sets.push('displayName = ?');
            params.push(patch.displayName);
          }
          if (patch.avatar !== undefined) {
            sets.push('avatar = ?');
            params.push(patch.avatar);
          }
          if (patch.disabled !== undefined) {
            sets.push('disabled = ?');
            params.push(this.adminBoolDbVal(patch.disabled));
          }
          if (patch.passwordHash !== undefined) {
            sets.push('passwordHash = ?');
            params.push(patch.passwordHash);
          }
          if (patch.tokenKey !== undefined) {
            sets.push('tokenKey = ?');
            params.push(patch.tokenKey);
          }
          sets.push('updated = ?');
          params.push(now);
          params.push(existing.id);

          let whereSql = 'WHERE id = ?';
          if (requireAnotherActiveAdmin) {
            const boolFalse = this.db.dialect ? this.db.dialect.booleanLiteral(false) : '0';
            whereSql += ` AND (SELECT COUNT(*) FROM _admins WHERE (disabled = ${boolFalse} OR disabled IS NULL) AND id != ?) >= 1`;
            params.push(existing.id);
          }
          const res = await this.db.run(`UPDATE _admins SET ${sets.join(', ')} ${whereSql}`, ...params);
          if (Number(res?.changes || 0) === 0 && requireAnotherActiveAdmin) {
            throw new AppError('Cannot disable the last active super-admin account', 400);
          }
        }
      }

      if (shouldRevokeSessions || dto.disabled !== undefined) {
        this.invalidateTokenCache('admin', existing.id);
        if (shouldRevokeSessions) {
          this.notifySessionRevoked({
            principalType: 'admin',
            id: existing.id,
            email: existing.email,
          });
        }
      }

      this.logService?.emit(
        {
          category: 'auth',
          stream: 'admin-auth',
          level: 'info',
          message: `Admin '${existing.email}' updated`,
          authId: actorId || existing.id,
          authCollection: '_admins',
          data: {
            targetAdminId: existing.id,
            email: existing.email,
            disabled: patch.disabled,
            passwordChanged: Boolean(patch.passwordHash),
            action: 'admin.update',
          },
        },
        { skipConsole: true }
      );

      const updated = await this.getAdminById(existing.id);
      if (!updated) {
        throw new NotFoundError(`Admin '${idOrEmail}' not found`);
      }
      return updated;
    });
  }

  public async updateAdminMe(
    claims: AuthClaims,
    dto: Record<string, any>
  ): Promise<{ admin: Record<string, any>; token?: string }> {
    this.assertControlPlaneAdminStore();
    if (!claims || !claims.id || !this.isAdminPrincipal(claims)) {
      throw new UnauthorizedError('Admin authentication required');
    }

    const allowedSelfFields = new Set(['displayName', 'avatar', 'password', 'oldPassword']);
    for (const key of Object.keys(dto || {})) {
      if (!allowedSelfFields.has(key)) {
        throw new ForbiddenError(`Field '${key}' cannot be modified via /admins/me`);
      }
    }

    const existing = await this.getRawAdminByIdOrEmail(claims.id);
    if (!existing) {
      throw new NotFoundError('Admin not found');
    }

    let passwordChanged = false;
    if (dto.password !== undefined && dto.password !== '') {
      if (!dto.oldPassword) {
        throw new AppError('Current password (oldPassword) is required to change password', 400);
      }
      const valid = await this.verifyPassword(String(dto.oldPassword), existing.passwordHash);
      if (!valid) {
        throw new AppError('Current password is incorrect', 400);
      }
      passwordChanged = true;
    }

    const updated = await this.updateAdmin(
      existing.id,
      {
        ...(dto.displayName !== undefined ? { displayName: dto.displayName } : {}),
        ...(dto.avatar !== undefined ? { avatar: dto.avatar } : {}),
        ...(passwordChanged ? { password: String(dto.password) } : {}),
      },
      existing.id
    );

    let token: string | undefined;
    if (passwordChanged) {
      const refreshed = await this.getRawAdminByIdOrEmail(existing.id);
      if (refreshed) {
        const isSuper = Boolean(claims.isSuperAdmin && this.isControlPlane);
        token = this.generateToken(
          {
            id: refreshed.id,
            email: refreshed.email,
            displayName: refreshed.displayName ?? null,
            principalType: 'admin',
            tokenKey: refreshed.tokenKey,
            isAdmin: true,
            isSuperAdmin: isSuper,
            isTenantScoped: !isSuper,
            appId: this.options?.appId || (isSuper ? 'default' : undefined),
            appName: this.options?.appName || (isSuper ? 'default' : undefined),
          },
          '14d'
        );
      }
    }

    return { admin: updated, ...(token ? { token } : {}) };
  }

  public async deleteAdmin(idOrEmail: string, actorId?: string): Promise<void> {
    this.assertControlPlaneAdminStore();

    return this.withRegistrationLock('_admins:lifecycle', async () => {
      const existing = await this.getRawAdminByIdOrEmail(idOrEmail);
      if (!existing) {
        throw new NotFoundError(`Admin '${idOrEmail}' not found`);
      }

      if (actorId && existing.id === actorId) {
        throw new AppError('You cannot delete your own admin account', 400);
      }

      const isActive = !UserService.toBoolean(existing.disabled);
      if (isActive) {
        const activeCount = await this.countActiveAdmins();
        if (activeCount <= 1) {
          throw new AppError('Cannot delete the last active super-admin account', 400);
        }
      }

      if (this.useRegistryAdminStore) {
        const deleted = await this.registry!.deleteAdmin(existing.id, {
          requireAnotherActiveAdmin: true,
        });
        if (!deleted) {
          throw new AppError('Cannot delete the last active super-admin account', 400);
        }
      } else {
        const boolFalse = this.db.dialect ? this.db.dialect.booleanLiteral(false) : '0';
        const boolTrue = this.db.dialect ? this.db.dialect.booleanLiteral(true) : '1';
        const res = await this.db.run(
          `DELETE FROM _admins
           WHERE id = ?
             AND (disabled = ${boolTrue}
               OR (SELECT COUNT(*) FROM _admins WHERE (disabled = ${boolFalse} OR disabled IS NULL) AND id != ?) >= 1)`,
          existing.id,
          existing.id
        );
        if (Number(res?.changes || 0) === 0) {
          throw new AppError('Cannot delete the last active super-admin account', 400);
        }
      }

      this.invalidateTokenCache('admin', existing.id);
      this.notifySessionRevoked({
        principalType: 'admin',
        id: existing.id,
        email: existing.email,
      });

      this.logService?.emit(
        {
          category: 'auth',
          stream: 'admin-auth',
          level: 'info',
          message: `Admin '${existing.email}' deleted`,
          authId: actorId || existing.id,
          authCollection: '_admins',
          data: { targetAdminId: existing.id, email: existing.email, action: 'admin.delete' },
        },
        { skipConsole: true }
      );
    });
  }

  public async updateAdminPassword(emailOrId: string, newPassword: string): Promise<void> {
    this.assertControlPlaneAdminStore();
    const existing = await this.getRawAdminByIdOrEmail(emailOrId);
    if (!existing) {
      throw new NotFoundError(`Admin '${emailOrId.trim().toLowerCase()}' not found`);
    }
    validatePasswordStrength(newPassword);
    const passwordHash = await this.hashPassword(newPassword);
    const tokenKey = crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();

    if (this.useRegistryAdminStore) {
      await this.registry!.updateAdminPassword(existing.id, passwordHash, tokenKey);
    } else {
      await this.db.run(
        'UPDATE _admins SET passwordHash = ?, tokenKey = ?, updated = ? WHERE id = ?',
        passwordHash,
        tokenKey,
        now,
        existing.id
      );
    }

    this.invalidateTokenCache('admin', existing.id);
    this.notifySessionRevoked({
      principalType: 'admin',
      id: existing.id,
      email: existing.email,
    });

    this.logService?.emit(
      {
        category: 'auth',
        stream: 'admin-auth',
        level: 'info',
        message: `Password reset for admin '${existing.email}'`,
        authId: existing.id,
        authCollection: '_admins',
        data: { targetAdminId: existing.id, email: existing.email, action: 'admin.reset_password' },
      },
      { skipConsole: true }
    );
  }

  public async revokeAdminSessions(idOrEmail: string): Promise<void> {
    this.assertControlPlaneAdminStore();
    const existing = await this.getRawAdminByIdOrEmail(idOrEmail);
    if (!existing) {
      throw new NotFoundError(`Admin '${idOrEmail}' not found`);
    }

    const tokenKey = crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();

    if (this.useRegistryAdminStore) {
      await this.registry!.revokeAdminSessions(existing.id, tokenKey);
    } else {
      await this.db.run(
        'UPDATE _admins SET tokenKey = ?, updated = ? WHERE id = ?',
        tokenKey,
        now,
        existing.id
      );
    }

    this.invalidateTokenCache('admin', existing.id);
    this.notifySessionRevoked({
      principalType: 'admin',
      id: existing.id,
      email: existing.email,
    });

    this.logService?.emit(
      {
        category: 'auth',
        stream: 'admin-auth',
        level: 'info',
        message: `Sessions revoked for admin '${existing.email}'`,
        authId: existing.id,
        authCollection: '_admins',
        data: { targetAdminId: existing.id, email: existing.email, action: 'admin.revoke_sessions' },
      },
      { skipConsole: true }
    );
  }

  // ==========================================
  // Unified End-User Authentication (_users + _identities)
  // ==========================================

  private buildUserClaims(user: {
    id: string;
    email: string | null;
    tokenKey: string;
    verified: boolean | number;
    displayName?: string | null;
    avatar?: string | null;
  }): AuthClaims {
    return {
      id: user.id,
      email: user.email || '',
      verified: UserService.toBoolean(user.verified),
      displayName: user.displayName ?? null,
      avatar: user.avatar ?? null,
      principalType: 'user',
      authProvider: 'local',
      tokenKey: user.tokenKey,
      isAdmin: false,
      isSuperAdmin: false,
      appId: this.options?.appId,
      appName: this.options?.appName,
    };
  }

  public async register(
    input: RegisterUserInput,
    appAuthConfig?: AppAuthConfig | null
  ): Promise<UserAuthResult> {
    if (appAuthConfig?.allowSelfRegistration === false) {
      throw new ForbiddenError('Self-registration is disabled for this application.', {
        code: 'SELF_REGISTRATION_DISABLED',
      });
    }

    const cleanEmail = UserService.normalizeEmail(input?.email, true)!;
    const minPasswordLength = appAuthConfig?.minPasswordLength ?? 8;
    const defaultRoleIds = Array.isArray(appAuthConfig?.defaultRoleIds)
      ? appAuthConfig!.defaultRoleIds
      : undefined;

    return this.withRegistrationLock(`_users:${cleanEmail}`, async () => {
      const created = await this.userService.createUser(
        {
          email: cleanEmail,
          password: input?.password,
          displayName: input?.displayName,
          authSource: 'local',
          verified: false,
          disabled: false,
          roleIds: defaultRoleIds,
        },
        { isAdmin: false, minPasswordLength }
      );

      const raw = await this.userService.getRawById(created.id);
      if (!raw) {
        throw new AppError('Failed to load newly created user', 500);
      }

      const now = new Date().toISOString();
      await this.userService.recordLastLogin(raw.id, now);
      const scopes = this.authzService ? await this.authzService.getUserPermissions(raw.id) : [];
      const token = this.generateToken(this.buildUserClaims(raw), '7d');
      const user = UserService.toSelfUser({ ...raw, lastLoginAt: now }, { scopes });

      try {
        this.eventBus?.emit('user:registered', {
          userId: user.id,
          email: user.email,
          appId: this.options?.appId,
          appName: this.options?.appName,
        });
      } catch {
        // non-fatal
      }

      return { token, user };
    });
  }

  public async loginWithPassword(
    email: string,
    password: string,
    appAuthConfig?: AppAuthConfig | null
  ): Promise<UserAuthResult> {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !password) {
      throw new AppError('Email and password are required', 400);
    }

    const raw = await this.userService.getRawByEmail(cleanEmail);
    if (!raw || !raw.passwordHash) {
      this.logService?.emit(
        {
          category: 'auth',
          stream: 'user-auth',
          level: 'warn',
          message: `Failed login attempt for '${cleanEmail}'`,
          data: { email: cleanEmail },
        },
        { skipConsole: true }
      );
      throw new UnauthorizedError('Invalid authentication credentials');
    }

    const valid = await this.verifyPassword(password, raw.passwordHash);
    if (!valid) {
      this.logService?.emit(
        {
          category: 'auth',
          stream: 'user-auth',
          level: 'warn',
          message: `Failed login attempt for '${cleanEmail}' (invalid password)`,
          authId: raw.id,
          authCollection: '_users',
          data: { email: cleanEmail },
        },
        { skipConsole: true }
      );
      throw new UnauthorizedError('Invalid authentication credentials');
    }

    if (UserService.toBoolean(raw.disabled)) {
      throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
    }

    if (appAuthConfig?.requireVerifiedEmail === true && !UserService.toBoolean(raw.verified)) {
      throw new ForbiddenError('Please verify your email address before logging in', {
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    const now = new Date().toISOString();
    await this.userService.recordLastLogin(raw.id, now);
    const scopes = this.authzService ? await this.authzService.getUserPermissions(raw.id) : [];
    const token = this.generateToken(this.buildUserClaims(raw), '7d');
    const user = UserService.toSelfUser({ ...raw, lastLoginAt: now }, { scopes });

    return { token, user };
  }

  public async refreshToken(claims: AuthClaims): Promise<UserAuthResult> {
    if (!claims || !claims.id || claims.isApiKey || this.isAdminPrincipal(claims)) {
      throw new UnauthorizedError('User session token is required to refresh');
    }
    if (claims.authProvider === 'external_oidc') {
      throw new ForbiddenError('External OIDC tokens must be refreshed through your Identity Provider', {
        code: 'EXTERNAL_AUTH_ENFORCED',
      });
    }

    const raw = await this.userService.getRawById(claims.id);
    if (!raw || raw.tokenKey !== claims.tokenKey) {
      throw new UnauthorizedError('Authentication token has been revoked or expired');
    }
    if (UserService.toBoolean(raw.disabled)) {
      throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
    }

    const scopes = this.authzService ? await this.authzService.getUserPermissions(raw.id) : [];
    const token = this.generateToken(this.buildUserClaims(raw), '7d');
    const user = UserService.toSelfUser(raw, { scopes });

    return { token, user };
  }

  public async logout(claims: AuthClaims): Promise<void> {
    if (!claims || !claims.id || claims.isApiKey) {
      throw new UnauthorizedError('Authentication required');
    }
    if (this.isAdminPrincipal(claims)) {
      await this.revokeAdminSessions(claims.id);
      return;
    }
    if (claims.authProvider === 'external_oidc') {
      this.notifySessionRevoked({ principalType: 'user', id: claims.id, authProvider: 'external_oidc' });
      return;
    }
    await this.userService.revokeSessions(claims.id);
  }

  public async getMe(claims: AuthClaims): Promise<SelfUserDto> {
    if (!claims || !claims.id || claims.isApiKey || this.isAdminPrincipal(claims)) {
      throw new UnauthorizedError('User authentication required');
    }
    const raw = await this.userService.getRawById(claims.id);
    if (!raw) {
      throw new NotFoundError('User not found');
    }
    if (UserService.toBoolean(raw.disabled)) {
      throw new ForbiddenError('User account is disabled', { code: 'ACCOUNT_DISABLED' });
    }

    const [identities, scopes] = await Promise.all([
      this.identityService.listUserIdentities(raw.id),
      claims.authProvider === 'external_oidc'
        ? Promise.resolve(Array.isArray(claims.scopes) ? [...claims.scopes] : [])
        : this.authzService
          ? this.authzService.getUserPermissions(raw.id)
          : Promise.resolve([]),
    ]);

    return UserService.toSelfUser(raw, { scopes, identities });
  }

  public async updateMe(
    claims: AuthClaims,
    dto: Record<string, any>,
    appAuthConfig?: AppAuthConfig | null
  ): Promise<SelfUserDto> {
    if (!claims || !claims.id || claims.isApiKey || this.isAdminPrincipal(claims)) {
      throw new UnauthorizedError('User authentication required');
    }

    // Explicitly reject any attempt to mutate non-self-editable fields
    const allowedSelfFields = new Set(['displayName', 'avatar', 'password', 'oldPassword']);
    for (const key of Object.keys(dto || {})) {
      if (!allowedSelfFields.has(key)) {
        throw new ForbiddenError(`Field '${key}' cannot be modified via /api/auth/me`);
      }
    }

    if (claims.authProvider === 'external_oidc' && (dto.password !== undefined || dto.oldPassword !== undefined)) {
      throw new ForbiddenError('External OIDC accounts cannot set a local password via /api/auth/me', {
        code: 'EXTERNAL_AUTH_ENFORCED',
      });
    }

    await this.userService.updateUser(claims.id, dto, {
      isAdmin: false,
      minPasswordLength: appAuthConfig?.minPasswordLength ?? 8,
    });

    return await this.getMe(claims);
  }

  public async revokeUserSessions(userId: string): Promise<void> {
    await this.userService.revokeSessions(userId);
  }

  // ==========================================
  // Social OAuth2 Authentication (_users + _identities)
  // ==========================================

  public async listAuthMethods(redirectUri?: string): Promise<{ authProviders: AuthMethodProviderInfo[] }> {
    const providers = await this.oauthRegistry.listAuthMethodsAsync(redirectUri);
    return { authProviders: providers };
  }

  public async authWithOAuth2(
    input: OAuth2LoginInput,
    appAuthConfig?: AppAuthConfig | null,
    fileStorageService?: IFileStorageService
  ): Promise<OAuthAuthResult> {
    const cleanProviderName = String(input.provider || '').trim().toLowerCase();
    const provider = this.oauthRegistry.getProvider(cleanProviderName);
    if (!provider) {
      throw new AppError(`OAuth2 provider '${cleanProviderName}' is not configured or enabled`, 400);
    }

    if (!input.state) {
      throw new AppError('OAuth state parameter is required', 400);
    }

    const session = await this.oauthRegistry.validateAndConsumeStateAsync(
      input.state,
      cleanProviderName,
      input.codeVerifier,
      input.redirectUri,
      this.options?.appId
    );

    const effectiveRedirectUri = input.redirectUri || session.redirectUri;
    const exchange = await provider.exchangeCode(
      input.code,
      input.codeVerifier,
      effectiveRedirectUri,
      input.extraData
    );
    const { id: providerUserId, email: rawEmail, name, avatarUrl, isEmailVerified, rawUser } = exchange.profile;

    const resolved = await this.identityService.resolveOrProvision({
      providerType: 'oauth2',
      provider: cleanProviderName,
      issuer: cleanProviderName,
      subject: String(providerUserId),
      email: rawEmail || null,
      emailVerified: Boolean(isEmailVerified),
      displayName: name || null,
      avatar: avatarUrl || null,
      autoLinkVerifiedEmail: appAuthConfig?.autoLinkVerifiedEmail !== false,
      defaultRoleIds: appAuthConfig?.defaultRoleIds,
    });

    // Always read the authoritative _users row so cached identity resolutions never return
    // synthetic defaults (hasPassword: false, empty metadata, or identity timestamps).
    let freshUser = await this.userService.getRawById(resolved.user.id);
    if (!freshUser) {
      throw new NotFoundError(`User '${resolved.user.id}' not found`);
    }

    // Download & store external avatar only after successful provisioning (and only for new users or
    // users without an existing locally stored avatar), keyed by freshUser.id so deleteUser cleans it up.
    if (
      avatarUrl &&
      fileStorageService &&
      (resolved.isNew || !freshUser.avatar || freshUser.avatar === avatarUrl)
    ) {
      try {
        const guardedFetch = SsrfGuard.createGuardedFetch();
        const avatarRes = await guardedFetch(avatarUrl);
        if (avatarRes.ok) {
          const buffer = Buffer.from(await avatarRes.arrayBuffer());
          const rawContentType =
            typeof (avatarRes.headers as any)?.get === 'function'
              ? (avatarRes.headers as any).get('content-type')
              : (avatarRes.headers as any)?.['content-type'];
          const mimeType =
            (rawContentType ? String(rawContentType).split(';')[0].trim().toLowerCase() : '') || 'image/png';
          const ext = mimeType.includes('jpeg')
            ? '.jpg'
            : mimeType.includes('gif')
              ? '.gif'
              : mimeType.includes('webp')
                ? '.webp'
                : '.png';
          const savedMeta = await fileStorageService.saveFile(
            SYSTEM_USERS_COLLECTION_ID,
            freshUser.id,
            `avatar_${cleanProviderName}${ext}`,
            buffer,
            mimeType,
            { maxSize: 5 * 1024 * 1024, mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] }
          );
          await this.userService.updateUser(freshUser.id, { avatar: savedMeta.filename }, { isAdmin: true });
          const reloaded = await this.userService.getRawById(freshUser.id);
          if (reloaded) {
            freshUser = reloaded;
          }
        }
      } catch {
        // Non-fatal: retain remote URL if download fails or is blocked by SsrfGuard
      }
    }

    const scopes = this.authzService ? await this.authzService.getUserPermissions(freshUser.id) : [];
    const token = this.generateToken(this.buildUserClaims(freshUser), '7d');
    const user = UserService.toSelfUser(freshUser, { scopes });

    return {
      token,
      user,
      meta: {
        provider: cleanProviderName,
        isNew: resolved.isNew,
        providerUserId: String(providerUserId),
        rawUser,
      },
    };
  }

  // ==========================================
  // Email Verification (_users & _admins)
  // ==========================================

  public createVerificationToken(
    targetType: 'admin' | 'user',
    id: string,
    email: string,
    tokenKey?: string,
    expiresIn: string | number = '24h'
  ): string {
    const currentAppName = (
      this.options?.appName ||
      (this.isControlPlane ? 'default' : undefined) ||
      'default'
    )
      .trim()
      .toLowerCase();
    const currentAppId = this.options?.appId || (currentAppName === 'default' ? 'app_default' : undefined);

    const payload = {
      id,
      email: email.trim().toLowerCase(),
      targetType,
      tokenKey: tokenKey || '',
      type: 'verification',
      action: 'verify-email',
      appId: currentAppId,
      appName: currentAppName,
    };
    return this.tokenService.signRaw(payload, expiresIn);
  }

  public async verifyVerificationToken(token: string): Promise<{
    id: string;
    email: string;
    targetType: 'admin' | 'user';
    tokenKey: string;
    appId?: string;
    appName?: string;
  }> {
    const decoded = this.tokenService.verifyRaw<any>(token, 'Invalid or expired verification token');

    if (
      !decoded ||
      !decoded.id ||
      (decoded.targetType !== 'admin' && decoded.targetType !== 'user') ||
      decoded.type !== 'verification' ||
      decoded.action !== 'verify-email'
    ) {
      throw new UnauthorizedError('Invalid verification token payload');
    }

    const expectedAppName = (
      this.options?.appName ||
      (this.isControlPlane ? 'default' : undefined) ||
      'default'
    )
      .trim()
      .toLowerCase();
    const tokenAppName = (decoded.appName || '').trim().toLowerCase();

    if (!tokenAppName || tokenAppName !== expectedAppName) {
      throw new UnauthorizedError('Verification token was issued for a different application');
    }

    if (decoded.appId && this.options?.appId) {
      const isDefaultMatch =
        expectedAppName === 'default' &&
        (decoded.appId === 'default' || decoded.appId === 'app_default') &&
        (this.options.appId === 'default' || this.options.appId === 'app_default');
      if (!isDefaultMatch && decoded.appId !== this.options.appId) {
        throw new UnauthorizedError('Verification token was issued for a different application');
      }
    }

    if (decoded.targetType === 'admin') {
      const admin = this.useRegistryAdminStore
        ? await this.registry!.getAdminById(decoded.id)
        : await this.db.get<any>('SELECT * FROM _admins WHERE id = ?', decoded.id);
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
      return {
        id: admin.id,
        email: adminEmail,
        targetType: 'admin',
        tokenKey: admin.tokenKey,
        appId: decoded.appId,
        appName: decoded.appName,
      };
    }

    const user = await this.userService.getRawById(decoded.id);
    if (!user) {
      throw new NotFoundError(`User '${decoded.id}' not found`);
    }
    const userEmail = (user.email || '').trim().toLowerCase();
    const tokenEmail = (decoded.email || '').trim().toLowerCase();
    if (!tokenEmail || tokenEmail !== userEmail) {
      throw new UnauthorizedError('Verification token does not match the current account email');
    }
    if (decoded.tokenKey && user.tokenKey && decoded.tokenKey !== user.tokenKey) {
      throw new UnauthorizedError('Verification token has been invalidated');
    }
    return {
      id: user.id,
      email: userEmail,
      targetType: 'user',
      tokenKey: user.tokenKey,
      appId: decoded.appId,
      appName: decoded.appName,
    };
  }

  public async requestVerification(
    targetType: 'admin' | 'user',
    email: string
  ): Promise<{ token: string; email: string }> {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new AppError('Valid email is required', 400);
    }

    let targetId: string;
    let targetTokenKey: string;

    if (targetType === 'admin') {
      const admin = this.useRegistryAdminStore
        ? await this.registry!.getAdminByEmail(cleanEmail)
        : await this.db.get<any>('SELECT id, tokenKey, verified FROM _admins WHERE LOWER(email) = ?', cleanEmail);
      if (!admin) {
        throw new NotFoundError(`Admin with email '${cleanEmail}' not found`);
      }
      if (UserService.toBoolean(admin.verified)) {
        throw new AppError(`Admin '${cleanEmail}' is already verified`, 400);
      }
      targetId = admin.id;
      targetTokenKey = admin.tokenKey;
    } else {
      const user = await this.userService.getRawByEmail(cleanEmail);
      if (!user) {
        throw new NotFoundError(`User with email '${cleanEmail}' not found`);
      }
      if (UserService.toBoolean(user.verified)) {
        throw new AppError(`Account '${cleanEmail}' is already verified`, 400);
      }
      targetId = user.id;
      targetTokenKey = user.tokenKey;
    }

    const cooldownKey = `${targetType}:${cleanEmail}`;
    const lastSent = this.verificationCooldowns.get(cooldownKey);
    const nowMs = Date.now();
    const cooldownMs = 60_000;
    if (lastSent && nowMs - lastSent < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - (nowMs - lastSent)) / 1000);
      throw new AppError(
        `A verification email was recently requested for '${cleanEmail}'. Please wait ${waitSec} seconds before requesting again.`,
        429
      );
    }

    this.verificationCooldowns.set(cooldownKey, nowMs);
    if (this.verificationCooldowns.size > 2000) {
      for (const [k, timestamp] of this.verificationCooldowns.entries()) {
        if (nowMs - timestamp > cooldownMs) {
          this.verificationCooldowns.delete(k);
        }
      }
    }

    const token = this.createVerificationToken(targetType, targetId, cleanEmail, targetTokenKey);

    try {
      this.eventBus?.emit('email:verification', {
        targetType,
        id: targetId,
        email: cleanEmail,
        token,
        appId: this.options?.appId,
        appName: this.options?.appName,
      });
    } catch {
      // non-fatal
    }

    return { token, email: cleanEmail };
  }

  public async confirmVerification(token: string): Promise<Record<string, any>> {
    const claims = await this.verifyVerificationToken(token);
    this.verificationCooldowns.delete(`${claims.targetType}:${claims.email.toLowerCase()}`);
    const now = new Date().toISOString();
    const isPg = this.db.dialect?.name === 'postgres';
    const verifiedVal = isPg ? true : 1;

    if (claims.targetType === 'admin') {
      if (this.useRegistryAdminStore) {
        const res = await this.registry!.updateAdminVerified(claims.id, true);
        if (res && Number(res.changes || 0) === 0) {
          throw new NotFoundError(`Admin '${claims.id}' not found`);
        }
      } else {
        const result = await this.db.run(
          'UPDATE _admins SET verified = ?, updated = ? WHERE id = ?',
          verifiedVal,
          now,
          claims.id
        );
        if (result && Number(result.changes || 0) === 0) {
          throw new NotFoundError(`Admin '${claims.id}' not found`);
        }
      }
      const admin = await this.getAdminById(claims.id);
      if (!admin) {
        throw new NotFoundError(`Admin '${claims.id}' not found`);
      }
      return { ...admin, verified: true };
    }

    const updated = await this.userService.setVerified(claims.id, true);
    const safeUser = UserService.toSelfUser(updated);

    try {
      this.eventBus?.emit('email:verified', {
        targetType: 'user',
        id: claims.id,
        email: claims.email,
        appId: this.options?.appId,
        appName: this.options?.appName,
      });
    } catch {
      // non-fatal
    }

    return { ...safeUser, verified: true };
  }
}
