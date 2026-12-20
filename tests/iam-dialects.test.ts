import { describe, it, expect } from 'vitest';
import { SqliteDialect } from '../src/modules/datastore/database/dialects/SqliteDialect';
import { PostgresDialect } from '../src/modules/datastore/database/dialects/PostgresDialect';
import { MssqlDialect } from '../src/modules/datastore/database/dialects/MssqlDialect';
import { NodeSqliteDriver } from '../src/modules/datastore/database/drivers/NodeSqliteDriver';
import { SystemMigrations } from '../src/modules/datastore/database/migrations/SystemMigrations';

describe('Unified IAM — Cross-Dialect Filtered Unique Index DDL & Legacy Upgrade Migrations', () => {
  it('generates filtered UNIQUE index SQL for _users(email) WHERE email IS NOT NULL across SQLite, PostgreSQL, and MSSQL', () => {
    const sqlite = new SqliteDialect();
    const pg = new PostgresDialect();
    const mssql = new MssqlDialect();

    const sqliteSql = sqlite.createIndexIfNotExists('idx_users_email_unique', '_users', 'email', true, 'email IS NOT NULL');
    expect(sqliteSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS');
    expect(sqliteSql).toContain('"_users"');
    expect(sqliteSql).toContain('WHERE email IS NOT NULL');

    const pgSql = pg.createIndexIfNotExists('idx_users_email_unique', '_users', 'email', true, 'email IS NOT NULL');
    expect(pgSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS');
    expect(pgSql).toContain('"_users"');
    expect(pgSql).toContain('WHERE email IS NOT NULL');

    const mssqlSql = mssql.createIndexIfNotExists('idx_users_email_unique', '_users', 'email', true, 'email IS NOT NULL');
    expect(mssqlSql).toContain('CREATE UNIQUE INDEX');
    expect(mssqlSql).toContain('[_users]');
    expect(mssqlSql).toContain('WHERE email IS NOT NULL');
  });

  it('upgrades a legacy pre-IAM SQLite database (_identities, _user_permissions, _user_roles without userId) cleanly', async () => {
    const driver = new NodeSqliteDriver(':memory:');
    try {
      // Seed legacy pre-IAM tables
      await driver.exec(`
        CREATE TABLE _collections (
          id TEXT PRIMARY KEY,
          name TEXT UNIQUE NOT NULL,
          type TEXT NOT NULL DEFAULT 'base',
          system INTEGER NOT NULL DEFAULT 0,
          schema TEXT NOT NULL DEFAULT '[]',
          indexes TEXT NOT NULL DEFAULT '[]',
          options TEXT NOT NULL DEFAULT '{}',
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
        INSERT INTO _collections (id, name, type, system, schema, indexes, options, created, updated)
        VALUES ('c_identities_legacy', '_identities', 'base', 1, '[]', '[]', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

        CREATE TABLE _identities (
          id TEXT PRIMARY KEY,
          identityKey TEXT UNIQUE NOT NULL,
          issuer TEXT NOT NULL,
          subject TEXT NOT NULL,
          email TEXT,
          lastSeenAt TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
        CREATE TABLE _user_permissions (
          id TEXT PRIMARY KEY,
          collection TEXT NOT NULL,
          recordId TEXT NOT NULL,
          permission TEXT NOT NULL,
          created TEXT NOT NULL
        );
        INSERT INTO _user_permissions (id, collection, recordId, permission, created)
        VALUES ('up_1', 'users', 'usr_legacy_1', 'collection:orders:list', '2026-01-01T00:00:00Z');
        INSERT INTO _user_permissions (id, collection, recordId, permission, created)
        VALUES ('up_dup', 'members', 'usr_legacy_1', 'collection:orders:list', '2026-01-02T00:00:00Z');

        CREATE TABLE _user_roles (
          id TEXT PRIMARY KEY,
          collection TEXT NOT NULL,
          recordId TEXT NOT NULL,
          roleId TEXT NOT NULL,
          created TEXT NOT NULL
        );
        INSERT INTO _user_roles (id, collection, recordId, roleId, created)
        VALUES ('ur_1', 'users', 'usr_legacy_1', 'role_editor', '2026-01-01T00:00:00Z');
        INSERT INTO _user_roles (id, collection, recordId, roleId, created)
        VALUES ('ur_dup', 'members', 'usr_legacy_1', 'role_editor', '2026-01-02T00:00:00Z');
      `);

      await SystemMigrations.run(driver);

      // Verify duplicate legacy rows were deduplicated and unique indexes actually exist
      const perms = await driver.prepare('SELECT userId, permission FROM _user_permissions').all();
      expect(perms).toEqual([{ userId: 'usr_legacy_1', permission: 'collection:orders:list' }]);

      const permIndexes = ((await driver.prepare("PRAGMA index_list('_user_permissions')").all()) as any[]).map((i) => i.name);
      expect(permIndexes).toContain('idx_user_permissions_unique');

      // Inserting duplicate (userId, permission) must now fail UNIQUE constraint
      await expect(
        driver.prepare(
          'INSERT INTO _user_permissions (id, userId, permission, created) VALUES (?, ?, ?, ?)'
        ).run('up_dup_fail', 'usr_legacy_1', 'collection:orders:list', '2026-02-01T00:00:00Z')
      ).rejects.toThrow(/UNIQUE/i);

      await driver.prepare(
        'INSERT INTO _user_permissions (id, userId, permission, created) VALUES (?, ?, ?, ?)'
      ).run('up_2', 'usr_new_1', 'collection:posts:view', '2026-02-01T00:00:00Z');

      const roles = await driver.prepare('SELECT userId, roleId FROM _user_roles').all();
      expect(roles).toEqual([{ userId: 'usr_legacy_1', roleId: 'role_editor' }]);

      const roleIndexes = ((await driver.prepare("PRAGMA index_list('_user_roles')").all()) as any[]).map((i) => i.name);
      expect(roleIndexes).toContain('idx_user_roles_unique');

      await expect(
        driver.prepare(
          'INSERT INTO _user_roles (id, userId, roleId, created) VALUES (?, ?, ?, ?)'
        ).run('ur_dup_fail', 'usr_legacy_1', 'role_editor', '2026-02-01T00:00:00Z')
      ).rejects.toThrow(/UNIQUE/i);

      await driver.prepare(
        'INSERT INTO _user_roles (id, userId, roleId, created) VALUES (?, ?, ?, ?)'
      ).run('ur_2', 'usr_new_1', 'role_admin', '2026-02-01T00:00:00Z');

      const identityCols = ((await driver.prepare('PRAGMA table_info(_identities)').all()) as any[]).map((c) => c.name);
      expect(identityCols).toContain('userId');
      expect(identityCols).toContain('providerType');
      expect(identityCols).toContain('provider');

      // Legacy _identities collection row removed; _users system collection registered
      const legacyCol = await driver.prepare('SELECT id FROM _collections WHERE name = ?').get('_identities');
      expect(legacyCol).toBeUndefined();
      const usersCol = await driver.prepare('SELECT id FROM _collections WHERE name = ?').get('_users');
      expect(usersCol).toBeDefined();
    } finally {
      await driver.close();
    }
  });

  it('upgrades a legacy pre-IAM PostgreSQL database without failing on column "userId" does not exist during CREATE INDEX', async () => {
    const pgDialect = new PostgresDialect();
    const executedSql: string[] = [];
    // Simulate a legacy Postgres schema where _identities, _user_permissions, and _user_roles already exist WITHOUT "userId"
    const addedColumns = new Set<string>();
    const droppedColumns = new Set<string>();

    const mockPgDriver: any = {
      dialect: pgDialect,
      exec: async (sql: string) => {
        executedSql.push(sql);
        const addColMatch = sql.match(/ALTER TABLE "([^"]+)" ADD COLUMN IF NOT EXISTS "([^"]+)"/i);
        if (addColMatch) {
          addedColumns.add(`${addColMatch[1]}.${addColMatch[2]}`);
          return;
        }
        const dropColMatch = sql.match(/ALTER TABLE "([^"]+)" DROP COLUMN IF EXISTS "([^"]+)"/i);
        if (dropColMatch) {
          droppedColumns.add(`${dropColMatch[1]}.${dropColMatch[2]}`);
          return;
        }
        // Fail loudly if CREATE INDEX references "userId" on legacy tables BEFORE ALTER TABLE added "userId"
        const idxMatch = sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+"[^"]+"\s+ON\s+"(_identities|_user_permissions|_user_roles)"\(([^)]+)\)/i);
        if (idxMatch) {
          const table = idxMatch[1];
          const cols = idxMatch[2];
          if (cols.includes('"userId"') && !addedColumns.has(`${table}.userId`)) {
            throw new Error(`column "userId" does not exist`);
          }
        }
      },
      prepare: (sql: string) => ({
        get: async (..._params: any[]) => {
          if (sql.includes('information_schema.columns')) {
            return { found: 1 };
          }
          return undefined;
        },
        all: async () => [],
        run: async () => ({ changes: 1 }),
      }),
      transaction: async (fn: (tx: any) => Promise<void>) => {
        await fn(mockPgDriver);
      },
    };

    await expect(SystemMigrations.run(mockPgDriver)).resolves.toBeUndefined();

    expect(addedColumns.has('_identities.userId')).toBe(true);
    expect(addedColumns.has('_identities.providerType')).toBe(true);
    expect(addedColumns.has('_identities.provider')).toBe(true);
    expect(addedColumns.has('_user_permissions.userId')).toBe(true);
    expect(addedColumns.has('_user_roles.userId')).toBe(true);
    expect(droppedColumns.has('_user_permissions.collection')).toBe(true);
    expect(droppedColumns.has('_user_permissions.recordId')).toBe(true);
    expect(droppedColumns.has('_user_roles.collection')).toBe(true);
    expect(droppedColumns.has('_user_roles.recordId')).toBe(true);

    // Ensure post-upgrade indexes were created AFTER the column upgrades
    expect(executedSql.some((s) => s.includes('idx_identities_user'))).toBe(true);
    expect(executedSql.some((s) => s.includes('idx_user_permissions_unique'))).toBe(true);
    expect(executedSql.some((s) => s.includes('idx_user_roles_unique'))).toBe(true);
  });

  it('gates MSSQL legacy drops on INFORMATION_SCHEMA.COLUMNS (never dropping valid indexes on fresh/upgraded DBs) and deduplicates legacy rows', async () => {
    const mssqlDialect = new MssqlDialect();

    // 1. Fresh/already-upgraded MSSQL DB -> INFORMATION_SCHEMA returns undefined -> MUST NOT execute DROP INDEX or DROP COLUMN
    const freshSql: string[] = [];
    const freshDriver: any = {
      dialect: mssqlDialect,
      exec: async (sql: string) => {
        freshSql.push(sql);
      },
      prepare: (_sql: string) => ({
        get: async () => undefined,
        all: async () => [],
        run: async () => ({ changes: 0 }),
      }),
      transaction: async (fn: (tx: any) => Promise<void>) => {
        await fn(freshDriver);
      },
    };
    await SystemMigrations.run(freshDriver);
    expect(freshSql.some((s) => /DROP INDEX.*idx_user_permissions_unique/i.test(s))).toBe(false);
    expect(freshSql.some((s) => /DROP INDEX.*idx_user_roles_unique/i.test(s))).toBe(false);
    expect(freshSql.some((s) => /DROP COLUMN \[collection\]/i.test(s))).toBe(false);

    // 2. Legacy MSSQL DB -> INFORMATION_SCHEMA reports legacy columns -> runs dedupe + drop + index creation
    const legacySql: string[] = [];
    const legacyDriver: any = {
      dialect: mssqlDialect,
      exec: async (sql: string) => {
        legacySql.push(sql);
      },
      prepare: (sql: string) => ({
        get: async () => (sql.includes('INFORMATION_SCHEMA.COLUMNS') ? { found: 1 } : undefined),
        all: async () => [],
        run: async () => ({ changes: 1 }),
      }),
      transaction: async (fn: (tx: any) => Promise<void>) => {
        await fn(legacyDriver);
      },
    };
    await SystemMigrations.run(legacyDriver);
    expect(legacySql.some((s) => /DELETE FROM \[_user_permissions\] WHERE \[userId\] IS NULL/i.test(s))).toBe(true);
    expect(legacySql.some((s) => /ROW_NUMBER\(\) OVER \(PARTITION BY \[userId\], \[permission\]/i.test(s))).toBe(true);
    expect(legacySql.some((s) => /ROW_NUMBER\(\) OVER \(PARTITION BY \[userId\], \[roleId\]/i.test(s))).toBe(true);
    expect(legacySql.some((s) => /DROP INDEX.*idx_user_permissions_unique/i.test(s))).toBe(true);
    expect(legacySql.some((s) => /DROP COLUMN \[collection\]/i.test(s))).toBe(true);
  });
});
