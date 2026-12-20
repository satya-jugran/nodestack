import { AppError } from '../../kernel/errors/AppError';
import type {
  INodeStackPlugin,
  PluginConfigField,
  PluginConfigResult,
  PluginConfigSource,
  ResolvedPluginConfigField,
} from './types';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import { getPluginAlias } from './PluginRegistry';

/**
 * Persistence, in-memory cache, environment precedence resolution, secret masking,
 * and validation/coercion for `_plugin_settings`.
 */
export class PluginSettingsRepository {
  private readonly settingsCache = new Map<string, Record<string, any>>();
  private readonly enabledPluginsCache = new Map<string, boolean>();
  private readonly loadedSettingsDbs = new Set<string>();

  constructor(private readonly getDefaultDb: () => DatabaseService) {}

  public getDbKey(db?: DatabaseService): string {
    const targetDb = db || this.getDefaultDb();
    return (targetDb as any)?.customDbPath || (targetDb as any)?.config?.dbPath || 'root';
  }

  public updateMemorySettings(
    db: DatabaseService | undefined,
    pluginName: string,
    settings: Record<string, any>
  ): void {
    const dbKey = this.getDbKey(db);
    this.settingsCache.set(`${dbKey}:${pluginName}`, settings);
    if (settings && settings._enabled !== undefined) {
      this.enabledPluginsCache.set(`${dbKey}:${pluginName}`, Boolean(settings._enabled));
    }
  }

  public getCachedEnabled(db: DatabaseService | undefined, pluginName: string): boolean | undefined {
    const dbKey = this.getDbKey(db);
    return this.enabledPluginsCache.get(`${dbKey}:${pluginName}`);
  }

  public isPluginEnabledInDb(
    pluginName: string,
    db: DatabaseService | undefined,
    isDefaultCodeRegistered: (name: string) => boolean
  ): boolean {
    const targetDb = db || this.getDefaultDb();
    const cached = this.getCachedEnabled(targetDb, pluginName);
    if (cached !== undefined) {
      return cached;
    }
    if (targetDb === this.getDefaultDb()) {
      return isDefaultCodeRegistered(pluginName);
    }
    return false;
  }

  public async initSettingsTable(db?: DatabaseService): Promise<void> {
    const targetDb = db || this.getDefaultDb();
    try {
      if (targetDb && typeof targetDb.run === 'function') {
        const textType = targetDb.dialect ? targetDb.dialect.textType() : 'TEXT';
        const ddl = targetDb.dialect
          ? targetDb.dialect.createTableIfNotExists(
              '_plugin_settings',
              `pluginName VARCHAR(255) PRIMARY KEY, settings ${textType} NOT NULL, updatedAt VARCHAR(50) NOT NULL`
            )
          : `CREATE TABLE IF NOT EXISTS _plugin_settings (pluginName VARCHAR(255) PRIMARY KEY, settings ${textType} NOT NULL, updatedAt VARCHAR(50) NOT NULL)`;
        await targetDb.run(ddl);
      }
    } catch {
      // Ignore during mock or container tests
    }
  }

  public async ensureSettingsLoaded(db?: DatabaseService, force = false): Promise<void> {
    const targetDb = db || this.getDefaultDb();
    if (!targetDb || typeof targetDb.all !== 'function') return;
    const dbKey = this.getDbKey(targetDb);
    if (!force && this.loadedSettingsDbs.has(dbKey)) return;

    await this.initSettingsTable(targetDb);
    try {
      const rows = await targetDb.all<{ pluginName: string; settings: string }>(
        'SELECT pluginName, settings FROM _plugin_settings'
      );
      for (const row of rows || []) {
        try {
          const parsed = JSON.parse(row.settings);
          this.updateMemorySettings(targetDb, row.pluginName, parsed);
        } catch {}
      }
      this.loadedSettingsDbs.add(dbKey);
    } catch {
      // Ignore during uninitialized or mock state
    }
  }

  /**
   * Hydrate `_plugin_settings` for a scope DB and return all plugin names with `_enabled === true`.
   */
  public async loadScopeSettings(db: DatabaseService): Promise<string[]> {
    await this.initSettingsTable(db);
    const enabledPluginNames: string[] = [];
    try {
      if (typeof db.all === 'function') {
        const rows = await db.all<{ pluginName: string; settings: string }>(
          'SELECT pluginName, settings FROM _plugin_settings'
        );
        this.loadedSettingsDbs.add(this.getDbKey(db));
        for (const row of rows || []) {
          try {
            const parsed = JSON.parse(row.settings);
            this.updateMemorySettings(db, row.pluginName, parsed);
            if (parsed && parsed._enabled === true) {
              enabledPluginNames.push(row.pluginName);
            }
          } catch {}
        }
      }
    } catch {
      // Ignore during uninitialized state
    }
    return enabledPluginNames;
  }

  public async readRawDbSettings(
    targetDb: DatabaseService,
    name: string,
    allowAlias = true
  ): Promise<Record<string, any>> {
    try {
      let row = await targetDb.get<{ settings: string }>(
        'SELECT settings FROM _plugin_settings WHERE pluginName = ?',
        name
      );
      if (!row && allowAlias) {
        const altName = getPluginAlias(name);
        if (altName) {
          row = await targetDb.get<{ settings: string }>(
            'SELECT settings FROM _plugin_settings WHERE pluginName = ?',
            altName
          );
        }
      }
      if (row?.settings) {
        return JSON.parse(row.settings);
      }
    } catch {}
    return {};
  }

  public async savePluginSettings(
    targetDb: DatabaseService,
    name: string,
    dbSettings: Record<string, any>
  ): Promise<void> {
    const now = new Date().toISOString();
    const upsertSql = targetDb.dialect.upsertSql(
      '_plugin_settings',
      ['pluginName', 'settings', 'updatedAt'],
      'pluginName',
      ['settings', 'updatedAt']
    );
    await targetDb.run(upsertSql, name, JSON.stringify(dbSettings), now);
    this.updateMemorySettings(targetDb, name, dbSettings);
  }

  public getCachedSettingsWithAlias(targetDb: DatabaseService, name: string): Record<string, any> {
    const dbKey = this.getDbKey(targetDb);
    let dbSettings = this.settingsCache.get(`${dbKey}:${name}`) || {};
    if (Object.keys(dbSettings).length === 0) {
      const altName = getPluginAlias(name);
      if (altName) {
        dbSettings = this.settingsCache.get(`${dbKey}:${altName}`) || {};
      }
    }
    return dbSettings;
  }

  public resolveEffectiveConfig(
    plugin: INodeStackPlugin,
    name: string,
    db?: DatabaseService
  ): Record<string, any> {
    if (!plugin.configSchema?.fields || plugin.configSchema.fields.length === 0) {
      return {};
    }

    const targetDb = db || this.getDefaultDb();
    const dbSettings = this.getCachedSettingsWithAlias(targetDb, name);
    const effective: Record<string, any> = {};

    for (const field of plugin.configSchema.fields) {
      const { rawValue } = this.resolveFieldValue(field, dbSettings, plugin.codeOptions);
      if (rawValue !== undefined && rawValue !== '') {
        effective[field.name] = rawValue;
      }
    }

    return effective;
  }

  public resolvePluginConfig(
    plugin: INodeStackPlugin,
    name: string,
    db?: DatabaseService
  ): PluginConfigResult {
    if (!plugin.configSchema?.fields || plugin.configSchema.fields.length === 0) {
      return { plugin: name, hasConfig: false, fields: [] };
    }

    const targetDb = db || this.getDefaultDb();
    const dbSettings = this.getCachedSettingsWithAlias(targetDb, name);

    const fields: ResolvedPluginConfigField[] = plugin.configSchema.fields.map((field) => {
      const { rawValue, isLocked, source, lockReason } = this.resolveFieldValue(
        field,
        dbSettings,
        plugin.codeOptions
      );

      if (field.type === 'password') {
        const hasValue = rawValue !== undefined && rawValue !== '' && rawValue !== null;
        return {
          ...field,
          value: undefined,
          hasValue,
          maskedValue: hasValue ? '••••••••' : undefined,
          isLocked,
          source,
          lockReason,
        };
      }

      return { ...field, value: rawValue, isLocked, source, lockReason };
    });

    return { plugin: name, hasConfig: true, fields };
  }

  public async mergeAndPersistConfigUpdates(
    name: string,
    currentConfig: PluginConfigResult,
    updates: Record<string, any>,
    targetDb: DatabaseService
  ): Promise<void> {
    let dbSettings: Record<string, any> = { ...this.getCachedSettingsWithAlias(targetDb, name) };
    if (Object.keys(dbSettings).length === 0) {
      const loaded = await this.readRawDbSettings(targetDb, name, true);
      if (Object.keys(loaded).length > 0) {
        dbSettings = loaded;
        this.updateMemorySettings(targetDb, name, dbSettings);
      }
    }

    for (const [key, val] of Object.entries(updates)) {
      const field = currentConfig.fields.find((f) => f.name === key);
      if (!field) continue;
      this.applyFieldUpdate(dbSettings, field, key, val);
    }

    await this.savePluginSettings(targetDb, name, dbSettings);
  }

  private resolveFieldValue(
    field: PluginConfigField,
    dbSettings: Record<string, any>,
    codeOptions?: Record<string, any>
  ): {
    rawValue: any;
    isLocked: boolean;
    source: PluginConfigSource;
    lockReason?: string;
  } {
    if (field.envKey && process.env[field.envKey] !== undefined && process.env[field.envKey] !== '') {
      return {
        rawValue: process.env[field.envKey],
        isLocked: true,
        source: 'env',
        lockReason: `Managed by environment variable (${field.envKey})`,
      };
    }

    if (dbSettings[field.name] !== undefined) {
      return { rawValue: dbSettings[field.name], isLocked: false, source: 'db' };
    }

    if (codeOptions && codeOptions[field.name] !== undefined && codeOptions[field.name] !== '') {
      return { rawValue: codeOptions[field.name], isLocked: false, source: 'code' };
    }

    return {
      rawValue: this.resolveFieldDefault(field),
      isLocked: false,
      source: 'default',
    };
  }

  private resolveFieldDefault(field: PluginConfigField): any {
    if (field.defaultValue !== undefined) return field.defaultValue;
    if (field.type === 'boolean') return false;
    if (field.type === 'select' && field.required && field.options && field.options.length > 0) {
      return this.extractOptionValue(field.options[0]);
    }
    return undefined;
  }

  private extractOptionValue(opt: any): any {
    return typeof opt === 'object' && opt !== null && 'value' in opt ? opt.value : opt;
  }

  private applyFieldUpdate(
    dbSettings: Record<string, any>,
    field: ResolvedPluginConfigField,
    key: string,
    val: any
  ): void {
    const isUnchangedSentinel = val === undefined || val === '' || val === null || val === '••••••••';

    if (field.isLocked) {
      if (isUnchangedSentinel) return;
      throw new AppError(
        `Field "${key}" is locked by ${field.lockReason || 'production environment'} and cannot be modified via UI.`,
        400
      );
    }

    if (field.type === 'password') {
      if (isUnchangedSentinel) return;
      dbSettings[key] = String(val).trim();
      return;
    }

    const cleanedVal = this.coerceFieldValue(field, key, val);
    if (cleanedVal === undefined) {
      delete dbSettings[key];
    } else {
      dbSettings[key] = cleanedVal;
    }
  }

  private coerceFieldValue(field: ResolvedPluginConfigField, key: string, val: any): any {
    if (field.type === 'number') {
      return val === '' ? undefined : Number(val);
    }
    if (field.type === 'boolean') {
      return Boolean(val);
    }
    if (field.type === 'select' && field.options && field.options.length > 0) {
      return this.coerceSelectValue(field, key, val);
    }
    return val;
  }

  private coerceSelectValue(field: ResolvedPluginConfigField, key: string, val: any): any {
    const options = field.options || [];
    const matched = options.find((opt) => String(this.extractOptionValue(opt)) === String(val));
    if (matched !== undefined) {
      return this.extractOptionValue(matched);
    }
    if (val === '' || val === undefined || val === null) {
      if (field.required) {
        throw new AppError(`Field "${key}" is required.`, 400);
      }
      return undefined;
    }
    const allowedLabels = options.map((opt) => JSON.stringify(this.extractOptionValue(opt)));
    throw new AppError(
      `Invalid value "${val}" for select field "${key}". Allowed choices: ${allowedLabels.join(', ')}`,
      400
    );
  }
}
