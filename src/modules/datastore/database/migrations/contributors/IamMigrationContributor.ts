import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import { addColumnIfMissing, createIndexSafe, execIgnoreError, getDialectTypes } from '../MigrationHelpers';

export class IamMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'iam';
  public readonly order = 20;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    await this.createCoreTables(driver);
    await this.upgradeLegacyIamTables(driver);
    await this.createPostUpgradeIndexes(driver);
  }

  private async createCoreTables(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { pk, unq, idx, txt, bool, num, date } = getDialectTypes(driver);
    const emailCol =
      typeof dialect.quoteIdentifier === 'function' ? dialect.quoteIdentifier('email') : 'email';

    const statements: string[] = [
      dialect.createTableIfNotExists(
        '_resource_access',
        `
        id ${pk} PRIMARY KEY,
        resourceType ${idx} NOT NULL,
        resourceName ${idx} NOT NULL,
        enabled ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        rules ${txt} NOT NULL DEFAULT '[]',
        system ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists(
        'idx_resource_access_unique',
        '_resource_access',
        'resourceType, resourceName',
        true
      ),
      dialect.createTableIfNotExists(
        '_users',
        `
        id ${pk} PRIMARY KEY,
        email ${idx},
        displayName ${txt},
        avatar ${txt},
        passwordHash ${txt},
        tokenKey ${txt} NOT NULL,
        verified ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        disabled ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        authSource ${idx} NOT NULL DEFAULT 'local',
        metadata ${txt} NOT NULL DEFAULT '{}',
        lastLoginAt ${date},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists(
        'idx_users_email_unique',
        '_users',
        'email',
        true,
        `${emailCol} IS NOT NULL`
      ),
      dialect.createIndexIfNotExists('idx_users_auth_source', '_users', 'authSource'),
      dialect.createIndexIfNotExists('idx_users_disabled', '_users', 'disabled'),
      dialect.createTableIfNotExists(
        '_identities',
        `
        id ${pk} PRIMARY KEY,
        userId ${idx} NOT NULL,
        identityKey ${unq} UNIQUE NOT NULL,
        providerType ${idx} NOT NULL,
        provider ${idx} NOT NULL,
        issuer ${idx} NOT NULL,
        subject ${idx} NOT NULL,
        email ${txt},
        lastSeenAt ${date},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_user_permissions',
        `
        id ${pk} PRIMARY KEY,
        userId ${idx} NOT NULL,
        permission ${idx} NOT NULL,
        created ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_roles',
        `
        id ${pk} PRIMARY KEY,
        name ${unq} UNIQUE NOT NULL,
        description ${txt},
        permissions ${txt} NOT NULL DEFAULT '[]',
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_user_roles',
        `
        id ${pk} PRIMARY KEY,
        userId ${idx} NOT NULL,
        roleId ${idx} NOT NULL,
        created ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_admins',
        `
        id ${pk} PRIMARY KEY,
        email ${unq} UNIQUE NOT NULL,
        passwordHash ${txt} NOT NULL,
        tokenKey ${txt} NOT NULL,
        avatar ${txt},
        verified ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_api_keys',
        `
        id ${pk} PRIMARY KEY,
        name ${txt} NOT NULL,
        description ${txt},
        keyPrefix ${unq} NOT NULL,
        secretHash ${txt} NOT NULL,
        redactedKey ${txt} NOT NULL,
        role ${txt} NOT NULL DEFAULT 'service',
        scopes ${txt} NOT NULL DEFAULT '[]',
        allowedIps ${txt} NOT NULL DEFAULT '[]',
        expiresAt ${txt},
        lastUsedAt ${txt},
        lastUsedIp ${txt},
        totalRequests ${num} NOT NULL DEFAULT 0,
        status ${idx} NOT NULL DEFAULT 'active',
        createdBy ${txt},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists('idx_api_keys_prefix', '_api_keys', 'keyPrefix', true),
      dialect.createIndexIfNotExists('idx_api_keys_status', '_api_keys', 'status'),
    ];

    for (const sql of statements) {
      await driver.exec(sql);
    }
  }

  private async upgradeLegacyIamTables(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { idx, bool } = getDialectTypes(driver);

    await addColumnIfMissing(
      driver,
      '_admins',
      'verified',
      `${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)}`
    );
    await addColumnIfMissing(driver, '_identities', 'userId', idx);
    await addColumnIfMissing(
      driver,
      '_identities',
      'providerType',
      `${idx} NOT NULL DEFAULT 'external_oidc'`
    );
    await addColumnIfMissing(
      driver,
      '_identities',
      'provider',
      `${idx} NOT NULL DEFAULT 'external_oidc'`
    );

    if (dialect.name === 'sqlite') {
      await this.upgradeSqliteJoinTable(driver, '_user_permissions', 'permission');
      await this.upgradeSqliteJoinTable(driver, '_user_roles', 'roleId');
    } else if (dialect.name === 'postgres') {
      await this.upgradePostgresJoinTable(driver, '_user_permissions', 'permission', 'idx_user_permissions');
      await this.upgradePostgresJoinTable(driver, '_user_roles', 'roleId', 'idx_user_roles');
    } else {
      await this.upgradeMssqlJoinTable(driver, '_user_permissions', 'permission', 'idx_user_permissions');
      await this.upgradeMssqlJoinTable(driver, '_user_roles', 'roleId', 'idx_user_roles');
    }

    try {
      await driver.prepare('DELETE FROM _collections WHERE name = ?').run('_identities');
    } catch {
      // ignore
    }
  }

  private async upgradeSqliteJoinTable(
    driver: IDatabaseDriver,
    table: string,
    secondCol: string
  ): Promise<void> {
    const { pk, idx, date } = getDialectTypes(driver);
    try {
      const cols = ((await driver.prepare(`PRAGMA table_info(${table})`).all<any>()) || []).map(
        (c: any) => c.name
      );
      if (!cols.includes('userId') || cols.includes('collection') || cols.includes('recordId')) {
        const userIdExpr =
          cols.includes('userId') && cols.includes('recordId')
            ? 'COALESCE(userId, recordId)'
            : cols.includes('recordId')
              ? 'recordId'
              : 'userId';
        await driver.exec(`CREATE TABLE ${table}_new (
          id ${pk} PRIMARY KEY,
          userId ${idx} NOT NULL,
          ${secondCol} ${idx} NOT NULL,
          created ${date} NOT NULL
        )`);
        await driver.exec(`INSERT INTO ${table}_new (id, userId, ${secondCol}, created)
          SELECT MIN(id), ${userIdExpr}, ${secondCol}, MIN(created)
          FROM ${table}
          WHERE ${userIdExpr} IS NOT NULL
          GROUP BY ${userIdExpr}, ${secondCol}`);
        await driver.exec(`DROP TABLE ${table}`);
        await driver.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
      }
    } catch {
      // ignore
    }
  }

  private async upgradePostgresJoinTable(
    driver: IDatabaseDriver,
    table: string,
    secondCol: string,
    indexPrefix: string
  ): Promise<void> {
    const { idx } = getDialectTypes(driver);
    await addColumnIfMissing(driver, table, 'userId', idx);
    try {
      const hasLegacy = await driver
        .prepare(
          `SELECT 1 AS found FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name IN ('collection', 'recordId') LIMIT 1`
        )
        .get(table);
      if (!hasLegacy) return;

      await execIgnoreError(
        driver,
        `UPDATE "${table}" SET "userId" = "recordId" WHERE "userId" IS NULL AND "recordId" IS NOT NULL`
      );
      await execIgnoreError(driver, `DELETE FROM "${table}" WHERE "userId" IS NULL`);
      await execIgnoreError(
        driver,
        `DELETE FROM "${table}" a USING "${table}" b WHERE a."id" > b."id" AND a."userId" = b."userId" AND a."${secondCol}" = b."${secondCol}"`
      );
      await execIgnoreError(driver, `DROP INDEX IF EXISTS "${indexPrefix}_unique"`);
      await execIgnoreError(driver, `DROP INDEX IF EXISTS "${indexPrefix}_user"`);
      await execIgnoreError(driver, `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "collection"`);
      await execIgnoreError(driver, `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "recordId"`);
    } catch {
      // ignore
    }
  }

  private async upgradeMssqlJoinTable(
    driver: IDatabaseDriver,
    table: string,
    secondCol: string,
    indexPrefix: string
  ): Promise<void> {
    const dialect = driver.dialect;
    const { idx } = getDialectTypes(driver);
    await addColumnIfMissing(driver, table, 'userId', idx);
    try {
      const hasLegacy = await driver
        .prepare(
          `SELECT TOP 1 1 AS found FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = SCHEMA_NAME() AND TABLE_NAME = ? AND COLUMN_NAME IN ('collection', 'recordId')`
        )
        .get(table);
      if (!hasLegacy) return;

      await execIgnoreError(
        driver,
        `UPDATE [${table}] SET [userId] = [recordId] WHERE [userId] IS NULL AND [recordId] IS NOT NULL`
      );
      await execIgnoreError(driver, `DELETE FROM [${table}] WHERE [userId] IS NULL`);
      await execIgnoreError(
        driver,
        `WITH dup_rows AS (
          SELECT [id], ROW_NUMBER() OVER (PARTITION BY [userId], [${secondCol}] ORDER BY [id]) AS rn
          FROM [${table}]
        )
        DELETE FROM dup_rows WHERE rn > 1`
      );
      await execIgnoreError(driver, dialect.dropIndexIfExists(`${indexPrefix}_unique`, table));
      await execIgnoreError(driver, dialect.dropIndexIfExists(`${indexPrefix}_user`, table));
      await execIgnoreError(driver, `ALTER TABLE [${table}] DROP COLUMN [collection]`);
      await execIgnoreError(driver, `ALTER TABLE [${table}] DROP COLUMN [recordId]`);
    } catch {
      // ignore
    }
  }

  private async createPostUpgradeIndexes(driver: IDatabaseDriver): Promise<void> {
    await createIndexSafe(driver, 'idx_identities_user', '_identities', 'userId');
    await createIndexSafe(driver, 'idx_identities_lookup', '_identities', 'providerType, issuer, subject');
    await createIndexSafe(driver, 'idx_user_permissions_unique', '_user_permissions', 'userId, permission', true);
    await createIndexSafe(driver, 'idx_user_permissions_user', '_user_permissions', 'userId');
    await createIndexSafe(driver, 'idx_user_roles_unique', '_user_roles', 'userId, roleId', true);
    await createIndexSafe(driver, 'idx_user_roles_user', '_user_roles', 'userId');
    await createIndexSafe(driver, 'idx_user_roles_role', '_user_roles', 'roleId');
  }
}
