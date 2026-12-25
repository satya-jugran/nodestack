import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import { addColumnIfMissing, getDialectTypes } from '../MigrationHelpers';

const SYSTEM_USERS_SCHEMA = JSON.stringify([
  { id: 'f_usr_email', name: 'email', type: 'email', required: false, unique: false, isPII: true, options: { authEmail: true } },
  { id: 'f_usr_display_name', name: 'displayName', type: 'text', required: false, unique: false, isPII: true },
  { id: 'f_usr_avatar', name: 'avatar', type: 'text', required: false, unique: false, isPII: true },
  { id: 'f_usr_verified', name: 'verified', type: 'bool', required: false, unique: false },
  { id: 'f_usr_disabled', name: 'disabled', type: 'bool', required: false, unique: false },
  { id: 'f_usr_auth_source', name: 'authSource', type: 'text', required: false, unique: false },
  { id: 'f_usr_metadata', name: 'metadata', type: 'json', required: false, unique: false, isPII: true },
  { id: 'f_usr_last_login', name: 'lastLoginAt', type: 'date', required: false, unique: false },
]);

export class DatastoreMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'datastore';
  public readonly order = 10;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { pk, unq, txt, bool, date } = getDialectTypes(driver);

    await driver.exec(
      dialect.createTableIfNotExists(
        '_collections',
        `
        id ${pk} PRIMARY KEY,
        name ${unq} UNIQUE NOT NULL,
        displayName ${txt},
        type ${txt} NOT NULL DEFAULT 'base',
        system ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        schema ${txt} NOT NULL DEFAULT '[]',
        indexes ${txt} NOT NULL DEFAULT '[]',
        rlsEnabled ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        options ${txt} NOT NULL DEFAULT '{}',
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      )
    );

    await driver.exec(
      dialect.createTableIfNotExists(
        '_params',
        `
        key ${pk} PRIMARY KEY,
        value ${txt} NOT NULL
      `
      )
    );

    await addColumnIfMissing(
      driver,
      '_collections',
      'rlsEnabled',
      `${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)}`
    );
    await addColumnIfMissing(driver, '_collections', 'displayName', txt);

    try {
      await driver.exec(
        `UPDATE _collections SET displayName = name WHERE displayName IS NULL OR displayName = ''`
      );
    } catch {
      // ignore
    }

    await this.ensureSystemUsersCollection(driver);
  }

  private async ensureSystemUsersCollection(driver: IDatabaseDriver): Promise<void> {
    try {
      const existing = await driver
        .prepare('SELECT id FROM _collections WHERE name = ?')
        .get('_users');
      if (existing) return;

      const now = new Date().toISOString();
      const trueVal = driver.dialect.name === 'postgres' ? true : 1;
      const falseVal = driver.dialect.name === 'postgres' ? false : 0;

      await driver
        .prepare(
          `
          INSERT INTO _collections (
            id, name, displayName, type, system, schema, indexes, rlsEnabled, options, created, updated
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        )
        .run(
          'c_users_system',
          '_users',
          'Users',
          'base',
          trueVal,
          SYSTEM_USERS_SCHEMA,
          '[]',
          falseVal,
          '{}',
          now,
          now
        );
    } catch {
      // ignore if concurrent bootstrap already inserted _users
    }
  }
}
