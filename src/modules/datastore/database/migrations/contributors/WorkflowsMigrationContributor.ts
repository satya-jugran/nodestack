import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import {
  addColumnIfMissing,
  createIndexSafe,
  getDialectTypes,
  normalizeCanonicalResourceNames,
} from '../MigrationHelpers';

export class WorkflowsMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'workflows';
  public readonly order = 60;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { pk, unq, idx, txt, num, date } = getDialectTypes(driver);

    const statements: string[] = [
      dialect.createTableIfNotExists(
        '_flows',
        `
        id ${pk} PRIMARY KEY,
        name ${unq} UNIQUE NOT NULL,
        displayName ${txt},
        description ${txt} DEFAULT '',
        enabled ${num} NOT NULL DEFAULT 1,
        triggerType ${txt} NOT NULL DEFAULT 'http',
        eventTrigger ${txt},
        maxConcurrentExecutions ${num},
        definition ${txt} NOT NULL,
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_flow_executions',
        `
        id ${pk} PRIMARY KEY,
        flowId ${idx} NOT NULL,
        flowName ${txt} NOT NULL,
        status ${idx} NOT NULL,
        input ${txt},
        output ${txt},
        error ${txt},
        errorName ${txt},
        errorCode ${txt},
        durationMs ${num} NOT NULL,
        stepLogs ${txt},
        actorId ${txt},
        actor ${txt},
        queuedAt ${date},
        jobId ${txt},
        startedAt ${date} NOT NULL,
        finishedAt ${date},
        checkpoint ${txt},
        claimToken ${txt}
      `
      ),
      dialect.createIndexIfNotExists('idx_flow_exec_flow', '_flow_executions', 'flowId, startedAt DESC'),
      dialect.createIndexIfNotExists('idx_flow_exec_status', '_flow_executions', 'status'),
    ];

    for (const sql of statements) {
      await driver.exec(sql);
    }

    await addColumnIfMissing(driver, '_flows', 'displayName', txt);
    await addColumnIfMissing(driver, '_flows', 'cronSchedule', txt);
    await addColumnIfMissing(driver, '_flows', 'cronTimezone', txt);
    await addColumnIfMissing(driver, '_flows', 'cronMissedPolicy', txt);
    await addColumnIfMissing(driver, '_flows', 'cronInput', txt);

    await normalizeCanonicalResourceNames(driver, '_flows', 'flow');
    await createIndexSafe(driver, 'idx_flows_name', '_flows', 'name', true);
  }
}
