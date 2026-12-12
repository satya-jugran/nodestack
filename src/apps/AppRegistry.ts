import * as crypto from 'crypto';
import { IDatabaseDriver } from '../database/drivers/IDatabaseDriver';
import { NodeSqliteDriver } from '../database/drivers/NodeSqliteDriver';
import { ConfigService } from '../core/config/ConfigService';
import {
  AppAuthConfig,
  AppAuthMode,
  AppModel,
  CreateAppDto,
  ExternalOidcConfig,
  REDACTED_SECRET,
  UpdateAppDto,
} from './models/App';
import { AppError, ConflictError, NotFoundError } from '../core/errors/AppError';
import {
  decryptSecretValue,
  deriveEncryptionKey,
  encryptSecretValue,
  isEncryptedSecretValue,
} from '../core/crypto/secret';
import { SsrfGuard } from '../functions/security/SsrfGuard';

export class AppRegistry {
  private driver: IDatabaseDriver;
  private secretKey: Buffer;

  constructor(private config: ConfigService, customDriver?: IDatabaseDriver) {
    this.secretKey = deriveEncryptionKey(config.jwtSecret, 'nodestack-app-auth-secret-salt');
    if (customDriver) {
      this.driver = customDriver;
    } else {
      this.driver = new NodeSqliteDriver(config.systemDbPath);
    }
    this.initSync();
  }

  public getDriver(): IDatabaseDriver {
    return this.driver;
  }

  public initSync(): void {
    if (this.driver instanceof NodeSqliteDriver) {
      this.driver.execSync(`
        CREATE TABLE IF NOT EXISTS _apps (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          slug TEXT UNIQUE NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          icon TEXT NOT NULL DEFAULT 'cube',
          isDefault INTEGER NOT NULL DEFAULT 0,
          authMode TEXT NOT NULL DEFAULT 'local',
          authConfig TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_apps_slug ON _apps(slug);

        CREATE TABLE IF NOT EXISTS _admins (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE NOT NULL,
          passwordHash TEXT NOT NULL,
          tokenKey TEXT NOT NULL,
          avatar TEXT,
          verified INTEGER NOT NULL DEFAULT 0,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);
      try { this.driver.execSync("ALTER TABLE _apps ADD COLUMN authMode TEXT NOT NULL DEFAULT 'local';"); } catch {}
      try { this.driver.execSync('ALTER TABLE _apps ADD COLUMN authConfig TEXT;'); } catch {}
      try { this.driver.execSync('ALTER TABLE _admins ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;'); } catch {}

      const defaultExists = this.driver.prepareSync('SELECT id FROM _apps WHERE slug = ? OR isDefault = 1').get('default');
      if (!defaultExists) {
        const now = new Date().toISOString();
        this.driver.prepareSync(`
          INSERT INTO _apps (id, name, slug, description, icon, isDefault, created, updated)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run('app_default', 'Default App', 'default', 'Default system application', 'zap', 1, now, now);
      }

      const demoExists = this.driver.prepareSync('SELECT id FROM _apps WHERE slug = ?').get('ecommerce-demo');
      if (!demoExists) {
        const now = new Date().toISOString();
        this.driver.prepareSync(`
          INSERT INTO _apps (id, name, slug, description, icon, isDefault, created, updated)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          'app_ecommerce_demo',
          'E-Commerce Demo',
          'ecommerce-demo',
          'Retail storefront showcase pre-seeded with catalog, serverless lambdas, and event-driven flows',
          'shopping-bag',
          0,
          now,
          now
        );
      }
    }
  }

  public async init(): Promise<void> {
    const dialect = this.driver.dialect;
    const pk = dialect ? dialect.mapFieldType('text', { isPrimaryKey: true }) : 'TEXT';
    const unq = dialect ? dialect.mapFieldType('text', { isUnique: true }) : 'TEXT';
    const txt = dialect ? dialect.mapFieldType('text') : 'TEXT';
    const bool = dialect ? dialect.mapFieldType('bool') : 'INTEGER';
    const boolFalse = dialect ? dialect.booleanLiteral(false) : '0';

    if (dialect) {
      await this.driver.exec(
        dialect.createTableIfNotExists(
          '_apps',
          `
        id ${pk} PRIMARY KEY,
        name ${txt} NOT NULL,
        slug ${unq} UNIQUE NOT NULL,
        description ${txt} NOT NULL DEFAULT '',
        icon ${txt} NOT NULL DEFAULT 'cube',
        isDefault ${bool} NOT NULL DEFAULT ${boolFalse},
        authMode ${txt} NOT NULL DEFAULT 'local',
        authConfig ${txt},
        created ${txt} NOT NULL,
        updated ${txt} NOT NULL
      `
        )
      );
      try {
        await this.driver.exec(dialect.createIndexIfNotExists('idx_apps_slug', '_apps', 'slug'));
      } catch {}
      if (dialect.name === 'postgres') {
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "authMode" ${txt} NOT NULL DEFAULT 'local'`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "authConfig" ${txt}`); } catch {}
      } else {
        try { await this.driver.exec(dialect.addColumnSql('_apps', `authMode ${txt} NOT NULL DEFAULT 'local'`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_apps', `authConfig ${txt}`)); } catch {}
      }

      await this.driver.exec(
        dialect.createTableIfNotExists(
          '_admins',
          `
        id ${pk} PRIMARY KEY,
        email ${unq} UNIQUE NOT NULL,
        passwordHash ${txt} NOT NULL,
        tokenKey ${txt} NOT NULL,
        avatar ${txt},
        verified ${bool} NOT NULL DEFAULT ${boolFalse},
        created ${txt} NOT NULL,
        updated ${txt} NOT NULL
      `
        )
      );
      try {
        const alterSql = dialect.addColumnSql('_admins', `verified ${bool} NOT NULL DEFAULT ${boolFalse}`);
        await this.driver.exec(alterSql);
      } catch {}
    } else {
      await this.driver.exec(`
        CREATE TABLE IF NOT EXISTS _apps (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          slug TEXT UNIQUE NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          icon TEXT NOT NULL DEFAULT 'cube',
          isDefault INTEGER NOT NULL DEFAULT 0,
          authMode TEXT NOT NULL DEFAULT 'local',
          authConfig TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_apps_slug ON _apps(slug);

        CREATE TABLE IF NOT EXISTS _admins (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE NOT NULL,
          passwordHash TEXT NOT NULL,
          tokenKey TEXT NOT NULL,
          avatar TEXT,
          verified INTEGER NOT NULL DEFAULT 0,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);
      try {
        await this.driver.exec("ALTER TABLE _apps ADD COLUMN authMode TEXT NOT NULL DEFAULT 'local';");
      } catch {}
      try {
        await this.driver.exec('ALTER TABLE _apps ADD COLUMN authConfig TEXT;');
      } catch {}
      try {
        await this.driver.exec('ALTER TABLE _admins ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;');
      } catch {}
    }

    const isDefaultVal = (dialect && dialect.name === 'postgres') ? true : 1;
    const defaultExists = await this.driver.prepare('SELECT id FROM _apps WHERE slug = ? OR isDefault = 1').get('default');
    if (!defaultExists) {
      const now = new Date().toISOString();
      await this.driver.prepare(`
        INSERT INTO _apps (id, name, slug, description, icon, isDefault, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run('app_default', 'Default App', 'default', 'Default system application', 'zap', isDefaultVal, now, now);
    }
  }

  public getAllAppsSync(): AppModel[] {
    if (this.driver instanceof NodeSqliteDriver) {
      const rows = this.driver.prepareSync('SELECT * FROM _apps ORDER BY isDefault DESC, name ASC').all<any>();
      return rows.map((r) => this.mapRow(r));
    }
    return [this.getDefaultAppModel()];
  }

  public getDefaultAppModel(): AppModel {
    const now = new Date().toISOString();
    return {
      id: 'app_default',
      name: 'Default App',
      slug: 'default',
      description: 'Default system application',
      icon: 'zap',
      isDefault: true,
      authMode: 'local',
      authConfig: null,
      created: now,
      updated: now,
    };
  }

  public getAppSync(slugOrId: string): AppModel | undefined {
    if (this.driver instanceof NodeSqliteDriver) {
      const row = this.driver.prepareSync('SELECT * FROM _apps WHERE id = ? OR slug = ?').get<any>(slugOrId, slugOrId);
      if (!row) return undefined;
      return this.mapRow(row);
    }
    if (slugOrId === 'default' || slugOrId === 'app_default') {
      return this.getDefaultAppModel();
    }
    return undefined;
  }

  public async getAllApps(): Promise<AppModel[]> {
    const rows = await this.driver.prepare('SELECT * FROM _apps ORDER BY isDefault DESC, name ASC').all<any>();
    return (rows || []).map((r: any) => this.mapRow(r));
  }

  public async getApp(slugOrId: string): Promise<AppModel | undefined> {
    const row = await this.driver.prepare('SELECT * FROM _apps WHERE id = ? OR slug = ?').get<any>(slugOrId, slugOrId);
    if (!row) return undefined;
    return this.mapRow(row);
  }

  public async getAppOrThrow(slugOrId: string): Promise<AppModel> {
    const app = await this.getApp(slugOrId);
    if (!app) {
      throw new NotFoundError(`Application '${slugOrId}' not found`);
    }
    return app;
  }

  public async createApp(dto: CreateAppDto): Promise<AppModel> {
    const name = (dto.name || '').trim();
    if (!name) {
      throw new AppError('Application name is required', 400);
    }

    const slug = (dto.slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).trim();
    if (!slug || !/^[a-z0-9-_]+$/.test(slug)) {
      throw new AppError('Application slug must only contain lowercase alphanumeric characters, hyphens, and underscores', 400);
    }

    const existing = await this.getApp(slug);
    if (existing) {
      throw new ConflictError(`Application with slug '${slug}' already exists`);
    }

    const id = dto.slug === 'ecommerce-demo' ? 'app_ecommerce_demo' : `app_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const description = (dto.description || '').trim();
    const icon = (dto.icon || 'cube').trim();
    const authMode: AppAuthMode = dto.authMode || 'local';
    const serializedAuthConfig = this.validateAndSerializeAuthConfig(authMode, dto.authConfig);

    await this.driver.prepare(`
      INSERT INTO _apps (id, name, slug, description, icon, isDefault, authMode, authConfig, created, updated)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    `).run(id, name, slug, description, icon, authMode, serializedAuthConfig, now, now);

    return await this.getAppOrThrow(id);
  }

  public async updateApp(slugOrId: string, dto: UpdateAppDto): Promise<AppModel> {
    const current = await this.getAppOrThrow(slugOrId);
    const name = dto.name !== undefined ? dto.name.trim() : current.name;
    const description = dto.description !== undefined ? dto.description.trim() : current.description;
    const icon = dto.icon !== undefined ? dto.icon.trim() : current.icon;
    const authMode: AppAuthMode = dto.authMode !== undefined ? dto.authMode : (current.authMode || 'local');
    const nextAuthConfigInput = dto.authConfig !== undefined ? dto.authConfig : current.authConfig;
    const serializedAuthConfig = this.validateAndSerializeAuthConfig(authMode, nextAuthConfigInput, current);
    const now = new Date().toISOString();

    if (!name) {
      throw new AppError('Application name cannot be empty', 400);
    }

    await this.driver.prepare(`
      UPDATE _apps
      SET name = ?, description = ?, icon = ?, authMode = ?, authConfig = ?, updated = ?
      WHERE id = ?
    `).run(name, description, icon, authMode, serializedAuthConfig, now, current.id);

    return await this.getAppOrThrow(current.id);
  }

  public async deleteApp(slugOrId: string): Promise<AppModel> {
    if (slugOrId === 'default') {
      throw new AppError('Cannot delete the default application', 400);
    }
    const app = await this.getAppOrThrow(slugOrId);
    if (app.isDefault || app.slug === 'default') {
      throw new AppError('Cannot delete the default application', 400);
    }
    await this.driver.prepare('DELETE FROM _apps WHERE id = ?').run(app.id);
    return app;
  }

  // ==========================================
  // Super-Admin Methods (Global)
  // ==========================================

  public async hasAdmins(): Promise<boolean> {
    const row = await this.driver.prepare('SELECT COUNT(*) as count FROM _admins').get<any>();
    return Boolean(row && Number(row.count) > 0);
  }

  public async getAdminByEmail(email: string): Promise<any> {
    return await this.driver.prepare('SELECT * FROM _admins WHERE email = ?').get<any>(email.toLowerCase().trim());
  }

  public async getAdminById(id: string): Promise<any> {
    return await this.driver.prepare('SELECT * FROM _admins WHERE id = ?').get<any>(id);
  }

  public async getAllAdmins(): Promise<any[]> {
    return await this.driver.prepare('SELECT id, email, avatar, created, updated FROM _admins ORDER BY created ASC').all<any>();
  }

  public async createAdmin(email: string, passwordHash: string, tokenKey: string): Promise<any> {
    const cleanEmail = email.toLowerCase().trim();
    const existing = await this.getAdminByEmail(cleanEmail);
    if (existing) {
      throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
    }

    const id = `adm_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();

    await this.driver.prepare(`
      INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
      VALUES (?, ?, ?, ?, NULL, ?, ?)
    `).run(id, cleanEmail, passwordHash, tokenKey, now, now);

    return await this.getAdminById(id);
  }

  public async updateAdminTokenKey(id: string, tokenKey: string): Promise<any> {
    const now = new Date().toISOString();
    return await this.driver.prepare('UPDATE _admins SET tokenKey = ?, updated = ? WHERE id = ?').run(tokenKey, now, id);
  }

  public async updateAdminPassword(emailOrId: string, passwordHash: string, tokenKey: string): Promise<any> {
    const clean = emailOrId.toLowerCase().trim();
    const now = new Date().toISOString();
    return await this.driver.prepare(
      'UPDATE _admins SET passwordHash = ?, tokenKey = ?, updated = ? WHERE email = ? OR id = ?'
    ).run(passwordHash, tokenKey, now, clean, clean);
  }

  public async revokeAdminSessions(idOrEmail: string, tokenKey: string): Promise<any> {
    const clean = idOrEmail.toLowerCase().trim();
    const now = new Date().toISOString();
    return await this.driver.prepare(
      'UPDATE _admins SET tokenKey = ?, updated = ? WHERE id = ? OR email = ?'
    ).run(tokenKey, now, idOrEmail, clean);
  }

  public async updateAdminVerified(id: string, verified: boolean): Promise<any> {
    const now = new Date().toISOString();
    const verifiedVal = this.driver.dialect?.name === 'postgres' ? Boolean(verified) : (verified ? 1 : 0);
    return await this.driver.prepare('UPDATE _admins SET verified = ?, updated = ? WHERE id = ?').run(verifiedVal, now, id);
  }

  public async close(): Promise<void> {
    try {
      await this.driver.close();
    } catch {
      // ignore
    }
  }

  private validateOidcEndpointUrl(rawUrl: string, fieldName: string): string {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) {
      throw new AppError(`${fieldName} cannot be empty`, 400);
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new AppError(`Invalid URL for ${fieldName}: '${trimmed}'`, 400);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new AppError(`${fieldName} must use http or https protocol`, 400);
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (SsrfGuard.isCloudMetadata(hostname) || SsrfGuard.isLinkLocalIp(hostname)) {
      throw new AppError(`${fieldName} cannot target cloud metadata or link-local addresses`, 400);
    }
    if (parsed.protocol !== 'https:' && !this.config.dev) {
      const allowedInternal =
        this.config.oidcAllowedInternalHosts.length > 0 &&
        SsrfGuard.isAllowedDomain(hostname, this.config.oidcAllowedInternalHosts);
      if (!allowedInternal) {
        throw new AppError(`${fieldName} must use HTTPS in production`, 400);
      }
    }
    return trimmed;
  }

  private validateAndSerializeAuthConfig(
    authMode: AppAuthMode,
    authConfig: AppAuthConfig | null | undefined,
    existingApp?: AppModel
  ): string | null {
    if (authMode !== 'local' && authMode !== 'external_oidc' && authMode !== 'hybrid') {
      throw new AppError(`Invalid authMode '${String(authMode)}'. Expected 'local', 'external_oidc', or 'hybrid'.`, 400);
    }

    if (authConfig === null || authConfig === undefined) {
      if (authMode !== 'local') {
        throw new AppError(`authConfig.oidc (issuer and audience) is required when authMode is '${authMode}'`, 400);
      }
      return null;
    }

    const sanitized: AppAuthConfig = {};
    if (authConfig.allowSuperAdminBypass !== undefined) {
      sanitized.allowSuperAdminBypass = Boolean(authConfig.allowSuperAdminBypass);
    }

    if (authMode !== 'local' && !authConfig.oidc) {
      throw new AppError(`authConfig.oidc (issuer and audience) is required when authMode is '${authMode}'`, 400);
    }

    if (authConfig.oidc) {
      const rawOidc = authConfig.oidc;
      const issuer = this.validateOidcEndpointUrl(rawOidc.issuer, 'authConfig.oidc.issuer');

      const audienceList = Array.isArray(rawOidc.audience)
        ? rawOidc.audience.map((a) => String(a || '').trim()).filter(Boolean)
        : typeof rawOidc.audience === 'string' && rawOidc.audience.trim()
          ? [rawOidc.audience.trim()]
          : [];
      if (audienceList.length === 0) {
        throw new AppError('authConfig.oidc.audience is required and cannot be empty', 400);
      }

      const normalizedOidc: ExternalOidcConfig = {
        issuer,
        audience: Array.isArray(rawOidc.audience) ? audienceList : audienceList[0],
      };

      if (rawOidc.jwksUri !== undefined && rawOidc.jwksUri !== null && String(rawOidc.jwksUri).trim() !== '') {
        normalizedOidc.jwksUri = this.validateOidcEndpointUrl(rawOidc.jwksUri, 'authConfig.oidc.jwksUri');
      }

      if (Array.isArray(rawOidc.allowedClientIds)) {
        normalizedOidc.allowedClientIds = rawOidc.allowedClientIds.map((c) => String(c || '').trim()).filter(Boolean);
      }

      if (Array.isArray(rawOidc.acceptedTokenTypes)) {
        normalizedOidc.acceptedTokenTypes = rawOidc.acceptedTokenTypes.map((t) => String(t || '').trim()).filter(Boolean);
      }

      if (rawOidc.algorithms !== undefined) {
        if (!Array.isArray(rawOidc.algorithms) || rawOidc.algorithms.length === 0) {
          throw new AppError('authConfig.oidc.algorithms must be a non-empty array when specified', 400);
        }
        const cleanedAlgs: string[] = [];
        for (const rawAlg of rawOidc.algorithms) {
          const alg = String(rawAlg || '').trim();
          const upper = alg.toUpperCase();
          if (!alg || upper === 'NONE' || upper.startsWith('HS')) {
            throw new AppError(`Forbidden JWT signing algorithm '${alg}' in authConfig.oidc.algorithms`, 400);
          }
          cleanedAlgs.push(alg);
        }
        normalizedOidc.algorithms = cleanedAlgs;
      }

      if (rawOidc.claims && typeof rawOidc.claims === 'object') {
        normalizedOidc.claims = { ...rawOidc.claims };
      }
      if (Array.isArray(rawOidc.adminRoles)) {
        normalizedOidc.adminRoles = rawOidc.adminRoles.map((r) => String(r || '').trim()).filter(Boolean);
      }
      if (Array.isArray(rawOidc.adminScopes)) {
        normalizedOidc.adminScopes = rawOidc.adminScopes.map((s) => String(s || '').trim()).filter(Boolean);
      }

      if (rawOidc.clockToleranceSec !== undefined) {
        const tol = Number(rawOidc.clockToleranceSec);
        if (!Number.isFinite(tol) || tol < 0) {
          throw new AppError('authConfig.oidc.clockToleranceSec must be a non-negative number', 400);
        }
        normalizedOidc.clockToleranceSec = Math.min(300, Math.floor(tol));
      }

      if (rawOidc.jwksCacheTtlSec !== undefined) {
        const ttl = Number(rawOidc.jwksCacheTtlSec);
        if (!Number.isFinite(ttl) || ttl < 0) {
          throw new AppError('authConfig.oidc.jwksCacheTtlSec must be a non-negative number', 400);
        }
        normalizedOidc.jwksCacheTtlSec = Math.min(86400, Math.max(10, Math.floor(ttl)));
      }

      if (rawOidc.requireDpop !== undefined) {
        normalizedOidc.requireDpop = Boolean(rawOidc.requireDpop);
      }

      if (rawOidc.profileCollection !== undefined && String(rawOidc.profileCollection).trim()) {
        normalizedOidc.profileCollection = String(rawOidc.profileCollection).trim();
      }

      if (rawOidc.introspection && typeof rawOidc.introspection === 'object') {
        const intro = rawOidc.introspection;
        const enabled = Boolean(intro.enabled);
        const endpoint = enabled || intro.endpoint
          ? this.validateOidcEndpointUrl(intro.endpoint, 'authConfig.oidc.introspection.endpoint')
          : '';
        const clientId = String(intro.clientId || '').trim();
        if (enabled && !clientId) {
          throw new AppError('authConfig.oidc.introspection.clientId is required when introspection is enabled', 400);
        }

        let persistedSecret: string | undefined;
        if (intro.clientSecret === null || intro.clientSecret === '') {
          persistedSecret = undefined;
        } else if (intro.clientSecret === undefined || intro.clientSecret === REDACTED_SECRET) {
          const existingPlain = existingApp?.authConfig?.oidc?.introspection?.clientSecret;
          if (typeof existingPlain === 'string' && existingPlain.length > 0) {
            persistedSecret = isEncryptedSecretValue(existingPlain)
              ? existingPlain
              : encryptSecretValue(existingPlain, this.secretKey);
          }
        } else {
          persistedSecret = isEncryptedSecretValue(intro.clientSecret)
            ? intro.clientSecret
            : encryptSecretValue(String(intro.clientSecret), this.secretKey);
        }

        const cacheTtlSec = intro.cacheTtlSec !== undefined
          ? Math.max(0, Math.min(3600, Math.floor(Number(intro.cacheTtlSec) || 0)))
          : undefined;

        normalizedOidc.introspection = {
          enabled,
          endpoint,
          clientId,
          ...(persistedSecret ? { clientSecret: persistedSecret } : {}),
          ...(cacheTtlSec !== undefined ? { cacheTtlSec } : {}),
        };
      }

      sanitized.oidc = normalizedOidc;
    }

    return JSON.stringify(sanitized);
  }

  private mapRow(r: any): AppModel {
    const authMode: AppAuthMode =
      r.authMode === 'external_oidc' || r.authMode === 'hybrid' ? r.authMode : 'local';
    let authConfig: AppAuthConfig | null = null;
    if (r.authConfig && typeof r.authConfig === 'string') {
      try {
        const parsed = JSON.parse(r.authConfig) as AppAuthConfig;
        if (parsed?.oidc?.introspection?.clientSecret && isEncryptedSecretValue(parsed.oidc.introspection.clientSecret)) {
          try {
            parsed.oidc.introspection.clientSecret = decryptSecretValue(
              parsed.oidc.introspection.clientSecret,
              this.secretKey
            );
          } catch {
            parsed.oidc.introspection.clientSecret = undefined;
          }
        }
        authConfig = parsed;
      } catch {
        authConfig = null;
      }
    }

    return {
      id: r.id,
      name: r.name,
      slug: r.slug,
      description: r.description || '',
      icon: r.icon || 'cube',
      isDefault: Boolean(r.isDefault),
      authMode,
      authConfig,
      created: r.created,
      updated: r.updated,
    };
  }
}
