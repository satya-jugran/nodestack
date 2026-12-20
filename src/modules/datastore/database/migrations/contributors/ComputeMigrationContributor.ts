import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import { addColumnIfMissing, getDialectTypes } from '../MigrationHelpers';

export class ComputeMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'compute';
  public readonly order = 50;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { pk, unq, idx, txt, num, date } = getDialectTypes(driver);

    const statements: string[] = [
      dialect.createTableIfNotExists(
        '_functions',
        `
        id ${pk} PRIMARY KEY,
        name ${unq} UNIQUE NOT NULL,
        displayName ${txt},
        description ${txt} DEFAULT '',
        code ${txt} NOT NULL,
        enabled ${num} NOT NULL DEFAULT 1,
        methods ${txt} NOT NULL DEFAULT 'GET,POST',
        eventTrigger ${txt},
        timeoutMs ${num} NOT NULL DEFAULT 1000,
        memoryLimitMb ${num} NOT NULL DEFAULT 32,
        allowedDomains ${txt} NOT NULL,
        elevated ${num} NOT NULL DEFAULT 0,
        env ${txt} NOT NULL,
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_function_logs',
        `
        id ${pk} PRIMARY KEY,
        functionId ${idx} NOT NULL,
        functionName ${txt} NOT NULL,
        trigger ${txt} NOT NULL,
        status ${idx} NOT NULL,
        statusCode ${num} NOT NULL,
        durationMs ${num} NOT NULL,
        requestPayload ${txt},
        responsePayload ${txt},
        logs ${txt},
        error ${txt},
        actorId ${txt},
        timestamp ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists('idx_fnlogs_fn', '_function_logs', 'functionId, timestamp DESC'),
    ];

    for (const sql of statements) {
      await driver.exec(sql);
    }

    await addColumnIfMissing(driver, '_functions', 'displayName', txt);
    await addColumnIfMissing(driver, '_functions', 'cronSchedule', txt);
    await addColumnIfMissing(driver, '_functions', 'cronTimezone', txt);
    await addColumnIfMissing(driver, '_functions', 'cronMissedPolicy', txt);
    await addColumnIfMissing(driver, '_functions', 'cronPayload', txt);

    try {
      await driver.exec(
        `UPDATE _functions SET displayName = name WHERE displayName IS NULL OR displayName = ''`
      );
    } catch {
      // ignore
    }
  }
}
