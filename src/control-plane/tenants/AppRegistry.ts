import * as crypto from 'crypto';
import { ResourceName } from '@nodestackapp/contracts';
import { IDatabaseDriver } from '../../modules/datastore/database/drivers/IDatabaseDriver';
import { BackupJournalManager } from '../../modules/backups/BackupJournalManager';
import { NodeSqliteDriver } from '../../modules/datastore/database/drivers/NodeSqliteDriver';
import { ConfigService } from '../../kernel/config/ConfigService';
import { generateId } from '../../kernel/id';
import { formatResourceId, slugifyTenantName, validateTenantSlug } from '../../kernel/resourceId';
import {
  AppAuthConfig,
  AppAuthMode,
  AppEnvironment,
  AppModel,
  CreateAppDto,
  ExternalOidcConfig,
  REDACTED_SECRET,
  TenantStatus,
  UpdateAppDto,
} from './models/App';
import { AppError, ConflictError, NotFoundError } from '../../kernel/errors/AppError';
import {
  decryptSecretValue,
  deriveEncryptionKey,
  encryptSecretValue,
  isEncryptedSecretValue,
} from '../../kernel/crypto/secret';
import { SsrfGuard } from '../../kernel/security/SsrfGuard';

export class AppRegistry {
  private driver: IDatabaseDriver;
  private secretKey: Buffer;
  private initPromise?: Promise<void>;

  constructor(private config: ConfigService, customDriver?: IDatabaseDriver) {
    this.secretKey = deriveEncryptionKey(config.jwtSecret, 'nodestack-app-auth-secret-salt');
    if (customDriver) {
      this.driver = customDriver;
    } else {
      this.driver = new NodeSqliteDriver(config.systemDbPath);
    }
  }

  public getDriver(): IDatabaseDriver {
    return this.driver;
  }

  public async init(force = false): Promise<void> {
    if (!this.initPromise || force) {
      this.initPromise = this.doInit().catch((err) => {
        this.initPromise = undefined;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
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
        name ${unq} UNIQUE NOT NULL,
        displayName ${txt} NOT NULL DEFAULT '',
        orgId ${txt} NOT NULL DEFAULT 'org_default',
        region ${txt} NOT NULL DEFAULT 'local',
        status ${txt} NOT NULL DEFAULT 'active',
        environment ${txt} NOT NULL DEFAULT 'development',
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
        await this.driver.exec(dialect.createIndexIfNotExists('idx_apps_name', '_apps', 'name'));
      } catch {}
      if (dialect.name === 'postgres') {
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "displayName" ${txt} NOT NULL DEFAULT ''`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "orgId" ${txt} NOT NULL DEFAULT 'org_default'`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "region" ${txt} NOT NULL DEFAULT 'local'`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "status" ${txt} NOT NULL DEFAULT 'active'`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "environment" ${txt} NOT NULL DEFAULT 'development'`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "authMode" ${txt} NOT NULL DEFAULT 'local'`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_apps" ADD COLUMN IF NOT EXISTS "authConfig" ${txt}`); } catch {}
      } else {
        try { await this.driver.exec(dialect.addColumnSql('_apps', `displayName ${txt} NOT NULL DEFAULT ''`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_apps', `orgId ${txt} NOT NULL DEFAULT 'org_default'`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_apps', `region ${txt} NOT NULL DEFAULT 'local'`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_apps', `status ${txt} NOT NULL DEFAULT 'active'`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_apps', `environment ${txt} NOT NULL DEFAULT 'development'`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_apps', `authMode ${txt} NOT NULL DEFAULT 'local'`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_apps', `authConfig ${txt}`)); } catch {}
      }

      await this.driver.exec(
        dialect.createTableIfNotExists(
          '_admins',
          `
        id ${pk} PRIMARY KEY,
        email ${unq} UNIQUE NOT NULL,
        displayName ${txt},
        passwordHash ${txt} NOT NULL,
        tokenKey ${txt} NOT NULL,
        avatar ${txt},
        verified ${bool} NOT NULL DEFAULT ${boolFalse},
        disabled ${bool} NOT NULL DEFAULT ${boolFalse},
        lastLoginAt ${txt},
        created ${txt} NOT NULL,
        updated ${txt} NOT NULL
      `
        )
      );
      if (dialect.name === 'postgres') {
        try { await this.driver.exec(`ALTER TABLE "_admins" ADD COLUMN IF NOT EXISTS "displayName" ${txt}`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_admins" ADD COLUMN IF NOT EXISTS "verified" ${bool} NOT NULL DEFAULT ${boolFalse}`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_admins" ADD COLUMN IF NOT EXISTS "disabled" ${bool} NOT NULL DEFAULT ${boolFalse}`); } catch {}
        try { await this.driver.exec(`ALTER TABLE "_admins" ADD COLUMN IF NOT EXISTS "lastLoginAt" ${txt}`); } catch {}
      } else {
        try { await this.driver.exec(dialect.addColumnSql('_admins', `displayName ${txt}`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_admins', `verified ${bool} NOT NULL DEFAULT ${boolFalse}`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_admins', `disabled ${bool} NOT NULL DEFAULT ${boolFalse}`)); } catch {}
        try { await this.driver.exec(dialect.addColumnSql('_admins', `lastLoginAt ${txt}`)); } catch {}
      }
    } else {
      await this.driver.exec(`
        CREATE TABLE IF NOT EXISTS _apps (
          id TEXT PRIMARY KEY,
          name TEXT UNIQUE NOT NULL,
          displayName TEXT NOT NULL DEFAULT '',
          orgId TEXT NOT NULL DEFAULT 'org_default',
          region TEXT NOT NULL DEFAULT 'local',
          status TEXT NOT NULL DEFAULT 'active',
          environment TEXT NOT NULL DEFAULT 'development',
          description TEXT NOT NULL DEFAULT '',
          icon TEXT NOT NULL DEFAULT 'cube',
          isDefault INTEGER NOT NULL DEFAULT 0,
          authMode TEXT NOT NULL DEFAULT 'local',
          authConfig TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_apps_name ON _apps(name);

        CREATE TABLE IF NOT EXISTS _admins (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE NOT NULL,
          displayName TEXT,
          passwordHash TEXT NOT NULL,
          tokenKey TEXT NOT NULL,
          avatar TEXT,
          verified INTEGER NOT NULL DEFAULT 0,
          disabled INTEGER NOT NULL DEFAULT 0,
          lastLoginAt TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);
      try {
        await this.driver.exec("ALTER TABLE _apps ADD COLUMN displayName TEXT NOT NULL DEFAULT '';");
      } catch {}
      try {
        await this.driver.exec("ALTER TABLE _apps ADD COLUMN orgId TEXT NOT NULL DEFAULT 'org_default';");
      } catch {}
      try {
        await this.driver.exec("ALTER TABLE _apps ADD COLUMN region TEXT NOT NULL DEFAULT 'local';");
      } catch {}
      try {
        await this.driver.exec("ALTER TABLE _apps ADD COLUMN status TEXT NOT NULL DEFAULT 'active';");
      } catch {}
      try {
        await this.driver.exec("ALTER TABLE _apps ADD COLUMN environment TEXT NOT NULL DEFAULT 'development';");
      } catch {}
      try {
        await this.driver.exec("ALTER TABLE _apps ADD COLUMN authMode TEXT NOT NULL DEFAULT 'local';");
      } catch {}
      try {
        await this.driver.exec('ALTER TABLE _apps ADD COLUMN authConfig TEXT;');
      } catch {}
      try {
        await this.driver.exec('ALTER TABLE _admins ADD COLUMN displayName TEXT;');
      } catch {}
      try {
        await this.driver.exec('ALTER TABLE _admins ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;');
      } catch {}
      try {
        await this.driver.exec('ALTER TABLE _admins ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;');
      } catch {}
      try {
        await this.driver.exec('ALTER TABLE _admins ADD COLUMN lastLoginAt TEXT;');
      } catch {}
    }

    // Upgrade any pre-existing SQLite _apps table that still carries a legacy NOT NULL `slug` column
    if (!dialect || dialect.name === 'sqlite') {
      try {
        const appCols = ((await this.driver.prepare('PRAGMA table_info(_apps)').all<any>()) || []).map((c: any) => c.name);
        if (appCols.includes('slug')) {
          await this.driver.exec(`
            CREATE TABLE _apps_v2 (
              id TEXT PRIMARY KEY,
              name TEXT UNIQUE NOT NULL,
              displayName TEXT NOT NULL DEFAULT '',
              environment TEXT NOT NULL DEFAULT 'development',
              description TEXT NOT NULL DEFAULT '',
              icon TEXT NOT NULL DEFAULT 'cube',
              isDefault INTEGER NOT NULL DEFAULT 0,
              authMode TEXT NOT NULL DEFAULT 'local',
              authConfig TEXT,
              created TEXT NOT NULL,
              updated TEXT NOT NULL
            );
            INSERT INTO _apps_v2 (id, name, displayName, environment, description, icon, isDefault, authMode, authConfig, created, updated)
            SELECT
              id,
              slug,
              CASE WHEN displayName IS NOT NULL AND displayName != '' THEN displayName ELSE name END,
              COALESCE(NULLIF(environment, ''), 'development'),
              COALESCE(description, ''),
              COALESCE(icon, 'cube'),
              COALESCE(isDefault, 0),
              COALESCE(authMode, 'local'),
              authConfig,
              created,
              updated
            FROM _apps;
            DROP TABLE _apps;
            ALTER TABLE _apps_v2 RENAME TO _apps;
            CREATE INDEX IF NOT EXISTS idx_apps_name ON _apps(name);
          `);
        }
      } catch {}
    }

    const isDefaultTrue = (dialect && dialect.name === 'postgres') ? true : 1;
    const isDefaultFalse = (dialect && dialect.name === 'postgres') ? false : 0;
    const defaultExists = await this.driver
      .prepare('SELECT id FROM _apps WHERE name = ? OR isDefault = ?')
      .get('default', isDefaultTrue);
    if (!defaultExists) {
      const now = new Date().toISOString();
      await this.driver.prepare(`
        INSERT INTO _apps (id, name, displayName, environment, description, icon, isDefault, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('app_default', 'default', 'Default App', 'development', 'Default system application', 'zap', isDefaultTrue, now, now);
    }

    const demoExists = await this.driver.prepare('SELECT id FROM _apps WHERE name = ?').get('ecommerce-demo');
    if (!demoExists) {
      const now = new Date().toISOString();
      await this.driver.prepare(`
        INSERT INTO _apps (id, name, displayName, environment, description, icon, isDefault, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'app_ecommerce_demo',
        'ecommerce-demo',
        'E-Commerce Demo',
        'development',
        'Retail storefront showcase pre-seeded with catalog, serverless lambdas, and event-driven flows',
        'shopping-bag',
        isDefaultFalse,
        now,
        now
      );
    }

    await BackupJournalManager.ensureSystemJournal(this.driver);
  }

  public getDefaultAppModel(): AppModel {
    const now = new Date().toISOString();
    return {
      id: 'app_default',
      name: 'default',
      displayName: 'Default App',
      orgId: 'org_default',
      region: 'local',
      status: 'active',
      environment: 'development',
      nrn: ResourceName.create({
        service: 'control',
        region: 'local',
        tenant: 'default',
        resource: 'tenant/default',
      }).toString(),
      resourceId: formatResourceId('default', 'app', '*'),
      description: 'Default system application',
      icon: 'zap',
      isDefault: true,
      authMode: 'local',
      authConfig: null,
      created: now,
      updated: now,
    };
  }

  public async getAllApps(): Promise<AppModel[]> {
    const rows = await this.driver.prepare('SELECT * FROM _apps ORDER BY isDefault DESC, name ASC').all<any>();
    return (rows || []).map((r: any) => this.mapRow(r));
  }

  public async getApp(nameOrId: string): Promise<AppModel | undefined> {
    const row = await this.driver.prepare('SELECT * FROM _apps WHERE id = ? OR name = ?').get<any>(nameOrId, nameOrId);
    if (!row) return undefined;
    return this.mapRow(row);
  }

  public async getAppOrThrow(nameOrId: string): Promise<AppModel> {
    const app = await this.getApp(nameOrId);
    if (!app) {
      throw new NotFoundError(`Application '${nameOrId}' not found`);
    }
    return app;
  }

  private normalizeEnvironment(raw: unknown, fallback: AppEnvironment = 'development'): AppEnvironment {
    if (raw === undefined || raw === null || raw === '') {
      return fallback;
    }
    const clean = String(raw).trim().toLowerCase();
    if (clean !== 'development' && clean !== 'staging' && clean !== 'production') {
      throw new AppError(`Invalid application environment '${raw}'. Allowed: development, staging, production`, 400);
    }
    return clean;
  }

  private normalizeStatus(raw: unknown, fallback: TenantStatus = 'active'): TenantStatus {
    if (raw === undefined || raw === null || raw === '') {
      return fallback;
    }
    const clean = String(raw).trim().toLowerCase();
    if (clean !== 'active' && clean !== 'suspended' && clean !== 'provisioning' && clean !== 'deleting') {
      throw new AppError(`Invalid tenant status '${raw}'. Allowed: active, suspended, provisioning, deleting`, 400);
    }
    return clean;
  }

  private normalizeOrgOrRegion(raw: unknown, fallback: string, fieldName: string): string {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      return fallback;
    }
    const clean = String(raw).trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(clean)) {
      throw new AppError(
        `Invalid ${fieldName} '${raw}'. Must be 1–63 characters using alphanumeric characters, '-' or '_'`,
        400
      );
    }
    return clean;
  }

  public async createApp(dto: CreateAppDto): Promise<AppModel> {
    const rawName = dto.name !== undefined && dto.name !== null ? String(dto.name).trim() : '';
    const rawDisplay = dto.displayName !== undefined && dto.displayName !== null ? String(dto.displayName).trim() : '';
    if (!rawName && !rawDisplay) {
      throw new AppError('Application name or displayName is required', 400);
    }

    const name = rawName
      ? validateTenantSlug(rawName, 'Application name')
      : validateTenantSlug(slugifyTenantName(rawDisplay, 'app'), 'Application name');
    const displayName = rawDisplay || name;
    const orgId = this.normalizeOrgOrRegion(dto.orgId, 'org_default', 'orgId');
    const region = this.normalizeOrgOrRegion(dto.region, 'local', 'region');
    const status = this.normalizeStatus(dto.status, 'active');
    const environment = this.normalizeEnvironment(dto.environment, 'development');

    const existing = await this.getApp(name);
    if (existing) {
      throw new ConflictError(`Application with name '${name}' already exists`);
    }

    const id = name === 'ecommerce-demo' ? 'app_ecommerce_demo' : generateId('app');
    const now = new Date().toISOString();
    const description = (dto.description || '').trim();
    const icon = (dto.icon || 'cube').trim();
    const authMode: AppAuthMode = dto.authMode || 'local';
    const serializedAuthConfig = this.validateAndSerializeAuthConfig(authMode, dto.authConfig);

    await this.driver.prepare(`
      INSERT INTO _apps (id, name, displayName, orgId, region, status, environment, description, icon, isDefault, authMode, authConfig, created, updated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    `).run(id, name, displayName, orgId, region, status, environment, description, icon, authMode, serializedAuthConfig, now, now);

    return await this.getAppOrThrow(id);
  }

  public async updateApp(nameOrId: string, dto: UpdateAppDto): Promise<AppModel> {
    const current = await this.getAppOrThrow(nameOrId);
    if ((dto as any).name !== undefined && String((dto as any).name).trim() !== current.name) {
      throw new AppError('Application name is immutable and cannot be changed', 400);
    }
    const displayName = dto.displayName !== undefined ? dto.displayName.trim() : current.displayName;
    const orgId = dto.orgId !== undefined ? this.normalizeOrgOrRegion(dto.orgId, current.orgId, 'orgId') : current.orgId;
    const region = dto.region !== undefined ? this.normalizeOrgOrRegion(dto.region, current.region, 'region') : current.region;
    const status = dto.status !== undefined ? this.normalizeStatus(dto.status, current.status) : current.status;
    const environment =
      dto.environment !== undefined
        ? this.normalizeEnvironment(dto.environment, current.environment)
        : current.environment;
    const description = dto.description !== undefined ? dto.description.trim() : current.description;
    const icon = dto.icon !== undefined ? dto.icon.trim() : current.icon;
    const authMode: AppAuthMode = dto.authMode !== undefined ? dto.authMode : (current.authMode || 'local');
    const nextAuthConfigInput = dto.authConfig !== undefined ? dto.authConfig : current.authConfig;
    const serializedAuthConfig = this.validateAndSerializeAuthConfig(authMode, nextAuthConfigInput, current);
    const now = new Date().toISOString();

    if (!displayName) {
      throw new AppError('Application displayName cannot be empty', 400);
    }

    await this.driver.prepare(`
      UPDATE _apps
      SET displayName = ?, orgId = ?, region = ?, status = ?, environment = ?, description = ?, icon = ?, authMode = ?, authConfig = ?, updated = ?
      WHERE id = ?
    `).run(displayName, orgId, region, status, environment, description, icon, authMode, serializedAuthConfig, now, current.id);

    return await this.getAppOrThrow(current.id);
  }

  public async deleteApp(nameOrId: string): Promise<AppModel> {
    if (nameOrId === 'default') {
      throw new AppError('Cannot delete the default application', 400);
    }
    const app = await this.getAppOrThrow(nameOrId);
    if (app.isDefault || app.name === 'default') {
      throw new AppError('Cannot delete the default application', 400);
    }
    await this.driver.prepare('DELETE FROM _apps WHERE id = ?').run(app.id);
    return app;
  }

  // ==========================================
  // Super-Admin Methods (Global Control Plane)
  // ==========================================

  private adminBoolDbVal(val: boolean): boolean | number {
    return this.driver.dialect?.name === 'postgres' ? Boolean(val) : val ? 1 : 0;
  }

  public async hasAdmins(): Promise<boolean> {
    const row = await this.driver.prepare('SELECT COUNT(*) as count FROM _admins').get<any>();
    return Boolean(row && Number(row.count) > 0);
  }

  public async countActiveAdmins(): Promise<number> {
    const boolFalse = this.driver.dialect ? this.driver.dialect.booleanLiteral(false) : '0';
    const row = await this.driver
      .prepare(`SELECT COUNT(*) as count FROM _admins WHERE disabled = ${boolFalse} OR disabled IS NULL`)
      .get<any>();
    return Number(row?.count || 0);
  }

  public async getAdminByEmail(email: string): Promise<any> {
    return await this.driver
      .prepare('SELECT * FROM _admins WHERE LOWER(email) = ?')
      .get<any>(email.toLowerCase().trim());
  }

  public async getAdminById(id: string): Promise<any> {
    return await this.driver.prepare('SELECT * FROM _admins WHERE id = ?').get<any>(id);
  }

  public async getAllAdmins(): Promise<any[]> {
    return await this.driver
      .prepare(
        'SELECT id, email, displayName, avatar, verified, disabled, lastLoginAt, created, updated FROM _admins ORDER BY created ASC'
      )
      .all<any>();
  }

  public async createInitialAdminAtomic(row: {
    id: string;
    email: string;
    displayName?: string | null;
    passwordHash: string;
    tokenKey: string;
    avatar?: string | null;
    verified?: boolean;
    disabled?: boolean;
    created: string;
    updated: string;
  }): Promise<boolean> {
    const cleanEmail = row.email.toLowerCase().trim();
    const res = await this.driver
      .prepare(
        `INSERT INTO _admins (id, email, displayName, passwordHash, tokenKey, avatar, verified, disabled, lastLoginAt, created, updated)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM _admins)`
      )
      .run(
        row.id,
        cleanEmail,
        row.displayName ?? null,
        row.passwordHash,
        row.tokenKey,
        row.avatar ?? null,
        this.adminBoolDbVal(Boolean(row.verified)),
        this.adminBoolDbVal(Boolean(row.disabled)),
        row.created,
        row.updated
      );
    return Number(res?.changes || 0) > 0;
  }

  public async createAdminAtomic(row: {
    id: string;
    email: string;
    displayName?: string | null;
    passwordHash: string;
    tokenKey: string;
    avatar?: string | null;
    verified?: boolean;
    disabled?: boolean;
    created: string;
    updated: string;
  }): Promise<boolean> {
    const cleanEmail = row.email.toLowerCase().trim();
    const res = await this.driver
      .prepare(
        `INSERT INTO _admins (id, email, displayName, passwordHash, tokenKey, avatar, verified, disabled, lastLoginAt, created, updated)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM _admins WHERE LOWER(email) = ?)`
      )
      .run(
        row.id,
        cleanEmail,
        row.displayName ?? null,
        row.passwordHash,
        row.tokenKey,
        row.avatar ?? null,
        this.adminBoolDbVal(Boolean(row.verified)),
        this.adminBoolDbVal(Boolean(row.disabled)),
        row.created,
        row.updated,
        cleanEmail
      );
    return Number(res?.changes || 0) > 0;
  }

  public async createAdmin(
    email: string,
    passwordHash: string,
    tokenKey: string,
    extra?: { displayName?: string | null; avatar?: string | null }
  ): Promise<any> {
    const cleanEmail = email.toLowerCase().trim();
    const existing = await this.getAdminByEmail(cleanEmail);
    if (existing) {
      throw new ConflictError(`Admin with email '${cleanEmail}' already exists`);
    }

    const id = generateId('adm');
    const now = new Date().toISOString();

    await this.driver.prepare(`
      INSERT INTO _admins (id, email, displayName, passwordHash, tokenKey, avatar, verified, disabled, lastLoginAt, created, updated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      id,
      cleanEmail,
      extra?.displayName ?? null,
      passwordHash,
      tokenKey,
      extra?.avatar ?? null,
      this.adminBoolDbVal(false),
      this.adminBoolDbVal(false),
      now,
      now
    );

    return await this.getAdminById(id);
  }

  public async updateAdmin(
    id: string,
    patch: {
      displayName?: string | null;
      avatar?: string | null;
      disabled?: boolean;
      passwordHash?: string;
      tokenKey?: string;
      verified?: boolean;
      lastLoginAt?: string | null;
      updated?: string;
    },
    options?: { requireAnotherActiveAdmin?: boolean }
  ): Promise<boolean> {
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
    if (patch.verified !== undefined) {
      sets.push('verified = ?');
      params.push(this.adminBoolDbVal(patch.verified));
    }
    if (patch.lastLoginAt !== undefined) {
      sets.push('lastLoginAt = ?');
      params.push(patch.lastLoginAt);
    }

    if (sets.length === 0) {
      return false;
    }

    sets.push('updated = ?');
    params.push(patch.updated || new Date().toISOString());
    params.push(id);

    let whereSql = 'WHERE id = ?';
    if (options?.requireAnotherActiveAdmin) {
      const boolFalse = this.driver.dialect ? this.driver.dialect.booleanLiteral(false) : '0';
      whereSql += ` AND (SELECT COUNT(*) FROM _admins WHERE (disabled = ${boolFalse} OR disabled IS NULL) AND id != ?) >= 1`;
      params.push(id);
    }

    const res = await this.driver
      .prepare(`UPDATE _admins SET ${sets.join(', ')} ${whereSql}`)
      .run(...params);
    return Number(res?.changes || 0) > 0;
  }

  public async touchAdminLastLogin(id: string, isoTimestamp: string): Promise<void> {
    try {
      await this.driver
        .prepare('UPDATE _admins SET lastLoginAt = ? WHERE id = ?')
        .run(isoTimestamp, id);
    } catch {
      // non-fatal
    }
  }

  public async deleteAdmin(
    id: string,
    options?: { requireAnotherActiveAdmin?: boolean }
  ): Promise<boolean> {
    if (options?.requireAnotherActiveAdmin) {
      const boolFalse = this.driver.dialect ? this.driver.dialect.booleanLiteral(false) : '0';
      const boolTrue = this.driver.dialect ? this.driver.dialect.booleanLiteral(true) : '1';
      const res = await this.driver
        .prepare(
          `DELETE FROM _admins
           WHERE id = ?
             AND (disabled = ${boolTrue}
               OR (SELECT COUNT(*) FROM _admins WHERE (disabled = ${boolFalse} OR disabled IS NULL) AND id != ?) >= 1)`
        )
        .run(id, id);
      return Number(res?.changes || 0) > 0;
    }
    const res = await this.driver.prepare('DELETE FROM _admins WHERE id = ?').run(id);
    return Number(res?.changes || 0) > 0;
  }

  public async updateAdminTokenKey(id: string, tokenKey: string): Promise<any> {
    const now = new Date().toISOString();
    return await this.driver.prepare('UPDATE _admins SET tokenKey = ?, updated = ? WHERE id = ?').run(tokenKey, now, id);
  }

  public async updateAdminPassword(emailOrId: string, passwordHash: string, tokenKey: string): Promise<any> {
    const clean = emailOrId.toLowerCase().trim();
    const now = new Date().toISOString();
    return await this.driver.prepare(
      'UPDATE _admins SET passwordHash = ?, tokenKey = ?, updated = ? WHERE LOWER(email) = ? OR id = ?'
    ).run(passwordHash, tokenKey, now, clean, emailOrId);
  }

  public async revokeAdminSessions(idOrEmail: string, tokenKey: string): Promise<any> {
    const clean = idOrEmail.toLowerCase().trim();
    const now = new Date().toISOString();
    return await this.driver.prepare(
      'UPDATE _admins SET tokenKey = ?, updated = ? WHERE id = ? OR LOWER(email) = ?'
    ).run(tokenKey, now, idOrEmail, clean);
  }

  public async updateAdminVerified(id: string, verified: boolean): Promise<any> {
    const now = new Date().toISOString();
    const verifiedVal = this.adminBoolDbVal(verified);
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
    if (authConfig.allowSelfRegistration !== undefined) {
      sanitized.allowSelfRegistration = Boolean(authConfig.allowSelfRegistration);
    }
    if (authConfig.autoLinkVerifiedEmail !== undefined) {
      sanitized.autoLinkVerifiedEmail = Boolean(authConfig.autoLinkVerifiedEmail);
    }
    if (authConfig.minPasswordLength !== undefined) {
      const len = Number(authConfig.minPasswordLength);
      if (!Number.isFinite(len) || len < 8 || len > 128) {
        throw new AppError('authConfig.minPasswordLength must be a number between 8 and 128', 400);
      }
      sanitized.minPasswordLength = Math.floor(len);
    }
    if (authConfig.requireVerifiedEmail !== undefined) {
      sanitized.requireVerifiedEmail = Boolean(authConfig.requireVerifiedEmail);
    }
    if (authConfig.defaultRoleIds !== undefined) {
      if (!Array.isArray(authConfig.defaultRoleIds)) {
        throw new AppError('authConfig.defaultRoleIds must be an array of role IDs', 400);
      }
      const cleanRoles = Array.from(
        new Set(authConfig.defaultRoleIds.map((r) => String(r || '').trim()).filter(Boolean))
      );
      sanitized.defaultRoleIds = cleanRoles;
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

    const environment: AppEnvironment =
      r.environment === 'production' || r.environment === 'staging' ? r.environment : 'development';
    const status: TenantStatus =
      r.status === 'suspended' || r.status === 'provisioning' || r.status === 'deleting' ? r.status : 'active';
    const orgId = String(r.orgId || '').trim() || 'org_default';
    const region = String(r.region || '').trim() || 'local';
    const canonicalName = String(r.name || 'default');
    const displayName = String(r.displayName || '').trim() || canonicalName;

    return {
      id: r.id,
      name: canonicalName,
      displayName,
      orgId,
      region,
      status,
      environment,
      nrn: ResourceName.create({
        service: 'control',
        region,
        tenant: canonicalName,
        resource: `tenant/${canonicalName}`,
      }).toString(),
      resourceId: formatResourceId(canonicalName, 'app', '*'),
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
