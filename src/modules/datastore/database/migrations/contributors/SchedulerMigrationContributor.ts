import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import {
  addColumnIfMissing,
  createIndexSafe,
  getDialectTypes,
  normalizeCanonicalResourceNames,
} from '../MigrationHelpers';

export class SchedulerMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'scheduler';
  public readonly order = 70;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { pk, unq, idx, txt, num, date } = getDialectTypes(driver);

    const statements: string[] = [
      dialect.createTableIfNotExists(
        '_cron_schedules',
        `
        id ${pk} PRIMARY KEY,
        name ${unq} UNIQUE NOT NULL,
        displayName ${txt},
        targetType ${idx} NOT NULL,
        targetId ${idx} NOT NULL,
        cronExpression ${txt} NOT NULL,
        timezone ${txt} NOT NULL DEFAULT 'UTC',
        missedRunPolicy ${txt} NOT NULL DEFAULT 'skip',
        payload ${txt},
        isSystemBound ${num} NOT NULL DEFAULT 0,
        enabled ${num} NOT NULL DEFAULT 1,
        nextRunAt ${date},
        lastRunAt ${date},
        lastStatus ${txt},
        lastError ${txt},
        leaseOwner ${txt},
        leaseExpiresAt ${date},
        claimToken ${txt},
        maxRetries ${num} NOT NULL DEFAULT 0,
        autoPauseAfterFailures ${num} NOT NULL DEFAULT 0,
        consecutiveFailures ${num} NOT NULL DEFAULT 0,
        expiresAt ${date},
        keepLast ${num},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists('idx_cron_due', '_cron_schedules', 'enabled, nextRunAt'),
      dialect.createIndexIfNotExists('idx_cron_target', '_cron_schedules', 'targetType, targetId'),
      dialect.createIndexIfNotExists('idx_cron_lease', '_cron_schedules', 'leaseExpiresAt'),
      dialect.createTableIfNotExists(
        '_cron_runs',
        `
        id ${pk} PRIMARY KEY,
        scheduleId ${idx} NOT NULL,
        scheduleName ${txt} NOT NULL,
        targetType ${txt} NOT NULL,
        targetId ${txt} NOT NULL,
        scheduledAt ${date} NOT NULL,
        startedAt ${date} NOT NULL,
        finishedAt ${date},
        durationMs ${num} NOT NULL DEFAULT 0,
        status ${idx} NOT NULL,
        isCatchUp ${num} NOT NULL DEFAULT 0,
        attempt ${num} NOT NULL DEFAULT 1,
        executionRefId ${txt},
        output ${txt},
        error ${txt}
      `
      ),
      dialect.createIndexIfNotExists('idx_cron_runs_sched', '_cron_runs', 'scheduleId, startedAt DESC'),
      dialect.createIndexIfNotExists('idx_cron_runs_status', '_cron_runs', 'status, startedAt DESC'),
    ];

    for (const sql of statements) {
      await driver.exec(sql);
    }

    await addColumnIfMissing(driver, '_cron_schedules', 'displayName', txt);
    await addColumnIfMissing(driver, '_cron_schedules', 'maxRetries', `${num} NOT NULL DEFAULT 0`);
    await addColumnIfMissing(driver, '_cron_schedules', 'autoPauseAfterFailures', `${num} NOT NULL DEFAULT 0`);
    await addColumnIfMissing(driver, '_cron_schedules', 'consecutiveFailures', `${num} NOT NULL DEFAULT 0`);
    await addColumnIfMissing(driver, '_cron_schedules', 'expiresAt', date);
    await addColumnIfMissing(driver, '_cron_schedules', 'keepLast', num);
    await addColumnIfMissing(driver, '_cron_runs', 'attempt', `${num} NOT NULL DEFAULT 1`);
    await normalizeCanonicalResourceNames(driver, '_cron_schedules', 'cron');
    await createIndexSafe(driver, 'idx_cron_name', '_cron_schedules', 'name', true);

    // v3.1.0 hard cutover: migrate any legacy 'snapshot' cron schedules & run logs to 'backup'
    try {
      await driver.exec("UPDATE _cron_schedules SET targetType = 'backup' WHERE targetType = 'snapshot'");
      await driver.exec("UPDATE _cron_runs SET targetType = 'backup' WHERE targetType = 'snapshot'");
    } catch {
      // ignore on minimal mock drivers
    }
  }
}
