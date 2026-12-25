import type { DatabaseProvider } from '../datastore/database/dialects/ISqlDialect';
import type { SchemaField } from '../datastore/schema/models/Field';

/**
 * Authoritative catalog of system/tenant tables, non-`id` primary keys,
 * exclusion rules, and cross-dialect value normalization/coercion for backups.
 */
export class TableCatalog {
  /** Control-plane (`system`) tables tracked by host/system backups. */
  public static readonly SYSTEM_TRACKED_TABLES: readonly string[] = [
    '_apps',
    '_admins',
    '_db_configs',
    '_params',
    '_migrations',
  ] as const;

  /** Tenant Data-Plane built-in tables always tracked by backups (including `_audit_logs` and `_log_policies`). */
  public static readonly TENANT_TRACKED_SYSTEM_TABLES: readonly string[] = [
    '_collections',
    '_users',
    '_identities',
    '_roles',
    '_user_roles',
    '_user_permissions',
    '_resource_access',
    '_api_keys',
    '_audit_logs',
    '_log_policies',
    '_params',
    '_functions',
    '_flows',
    '_queues',
    '_webhooks',
    '_cron_schedules',
    '_plugin_settings',
    '_migrations',
  ] as const;

  /** High-churn / transient telemetry & async-execution tables excluded by default. Opt-in via `includeEphemeralTables: true`. */
  public static readonly TENANT_EPHEMERAL_TABLES: readonly string[] = [
    '_logs',
    '_logs_archive',
    '_function_logs',
    '_cron_runs',
    '_webhook_deliveries',
    '_queue_messages',
    '_flow_executions',
  ] as const;

  /** All built-in tenant system tables (tracked + ephemeral + `_users`), distinct from plugin `system: true` collections. */
  public static readonly BUILTIN_TENANT_TABLES: ReadonlySet<string> = new Set<string>([
    '_users',
    ...TableCatalog.TENANT_TRACKED_SYSTEM_TABLES,
    ...TableCatalog.TENANT_EPHEMERAL_TABLES,
  ]);

  /** Primary key column registry for built-in tables whose PK is NOT `id`. */
  public static readonly SYSTEM_TABLE_PRIMARY_KEYS: Readonly<Record<string, readonly string[]>> = {
    _params: ['key'],
    _queues: ['name'],
    _plugin_settings: ['pluginName'],
    _log_policies: ['category'],
  };

  /** Known boolean columns on built-in system tables for lossless cross-dialect coercion. */
  public static readonly SYSTEM_BOOLEAN_COLUMNS: Readonly<Record<string, ReadonlySet<string>>> = {
    _apps: new Set(['isDefault']),
    _admins: new Set(['verified', 'disabled']),
    _collections: new Set(['system', 'rlsEnabled']),
    _users: new Set(['verified', 'disabled']),
    _resource_access: new Set(['enabled', 'system']),
    _webhooks: new Set(['enabled']),
    _audit_logs: new Set(['isAdmin']),
  };

  /** Known integer-flag columns on built-in system tables (always integer across dialects). */
  public static readonly SYSTEM_INTEGER_COLUMNS: Readonly<Record<string, ReadonlySet<string>>> = {
    _db_configs: new Set(['is_active']),
    _log_policies: new Set([
      'enabled',
      'hotRetentionDays',
      'archiveEnabled',
      'archiveRetentionDays',
      'sampleRate',
      'maxHotRows',
      'maxArchiveRows',
      'coldExportEnabled',
    ]),
    _functions: new Set(['enabled', 'timeoutMs', 'memoryLimitMb', 'elevated']),
    _flows: new Set(['enabled', 'maxConcurrentExecutions']),
    _queues: new Set([
      'concurrency',
      'visibilityTimeoutSeconds',
      'maxAttempts',
      'backoffDelayMs',
      'isSystem',
      'strictOrder',
    ]),
    _cron_schedules: new Set([
      'isSystemBound',
      'enabled',
      'maxRetries',
      'autoPauseAfterFailures',
      'consecutiveFailures',
      'keepLast',
    ]),
    _api_keys: new Set(['totalRequests']),
  };

  /** Telemetry/lease columns ignored by AFTER UPDATE triggers to eliminate write amplification. */
  public static readonly TELEMETRY_IGNORED_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
    _api_keys: ['lastUsedAt', 'lastUsedIp', 'totalRequests', 'updated'],
    _cron_schedules: [
      'leaseOwner',
      'leaseExpiresAt',
      'claimToken',
      'lastRunAt',
      'nextRunAt',
      'lastStatus',
      'lastError',
      'consecutiveFailures',
      'updated',
    ],
  };

  /** Returns the canonical primary key column(s) for any system or collection table. */
  public static getPrimaryKeys(tableName: string): readonly string[] {
    return TableCatalog.SYSTEM_TABLE_PRIMARY_KEYS[tableName] ?? ['id'];
  }

  /**
   * Returns true if a table must NEVER be backed up or have journal triggers installed
   * (`_backup_journal`, FTS tables/shadow tables `_fts_*`, SQLite internal `sqlite_*`).
   */
  public static isAlwaysExcluded(tableName: string): boolean {
    const lower = tableName.toLowerCase();
    return (
      lower === '_backup_journal' ||
      lower === '_backup_replay_state' ||
      lower.startsWith('_fts_') ||
      lower.startsWith('sqlite_') ||
      lower.startsWith('_nodestack_preview_')
    );
  }

  /** Coerces a boolean-like SQL value to boolean. */
  public static toStrictBoolean(value: unknown): boolean {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      const s = value.trim().toLowerCase();
      return s === '1' || s === 'true' || s === 't' || s === 'yes';
    }
    return Boolean(value);
  }

  /**
   * Coerces a row value for target SQL dialect insertion using built-in system metadata
   * or user collection `SchemaField` definitions.
   */
  public static coerceValueForDialect(
    tableName: string,
    columnName: string,
    value: unknown,
    targetDialect: DatabaseProvider,
    fieldMap?: ReadonlyMap<string, SchemaField>
  ): any {
    if (value === undefined || value === null) {
      return null;
    }

    const field = fieldMap?.get(columnName) ?? fieldMap?.get(columnName.toLowerCase());
    const isSystemBool = TableCatalog.SYSTEM_BOOLEAN_COLUMNS[tableName]?.has(columnName) ?? false;
    const isSystemInt = TableCatalog.SYSTEM_INTEGER_COLUMNS[tableName]?.has(columnName) ?? false;

    if (field?.type === 'bool' || isSystemBool) {
      const b = TableCatalog.toStrictBoolean(value);
      return targetDialect === 'postgres' ? b : b ? 1 : 0;
    }

    if (isSystemInt) {
      if (typeof value === 'boolean') return value ? 1 : 0;
      const n = Number(value);
      return Number.isFinite(n) ? n : 0;
    }

    if (field?.type === 'number') {
      if (value === '') return null;
      if (typeof value === 'bigint') return Number(value);
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }

    if (field?.type === 'json') {
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return targetDialect === 'postgres' ? '{}' : '';
        return value;
      }
      return JSON.stringify(value);
    }

    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return Buffer.from(value);
    }

    if (typeof value === 'bigint') {
      if (targetDialect === 'sqlite') {
        if (value >= -9223372036854775808n && value <= 9223372036854775807n) {
          return value;
        }
        return value.toString();
      }
      return value.toString();
    }

    if (value instanceof Date) {
      return value.toISOString();
    }

    if (typeof value === 'boolean') {
      return targetDialect === 'postgres' ? value : value ? 1 : 0;
    }

    if (typeof value === 'object') {
      return JSON.stringify(value);
    }

    return value;
  }

  /**
   * Normalizes a raw row value read from a DB driver before encoding into `.nsb.zst`
   * so cross-dialect representations stay canonical (e.g. booleans as JS booleans).
   */
  public static normalizeExportValue(
    tableName: string,
    columnName: string,
    value: unknown,
    fieldMap?: ReadonlyMap<string, SchemaField>
  ): any {
    if (value === undefined || value === null) return null;
    const field = fieldMap?.get(columnName) ?? fieldMap?.get(columnName.toLowerCase());
    const isSystemBool = TableCatalog.SYSTEM_BOOLEAN_COLUMNS[tableName]?.has(columnName) ?? false;

    if (field?.type === 'bool' || isSystemBool) {
      return TableCatalog.toStrictBoolean(value);
    }

    if (value instanceof Date) {
      return value.toISOString();
    }

    return value;
  }
}
