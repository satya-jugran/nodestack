import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import { addColumnIfMissing, createIndexSafe, getDialectTypes } from '../MigrationHelpers';

export class ObservabilityMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'observability';
  public readonly order = 30;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { pk, idx, txt, bool, num, date } = getDialectTypes(driver);

    const statements: string[] = [
      dialect.createTableIfNotExists(
        '_logs',
        `
        id ${pk} PRIMARY KEY,
        category ${idx} NOT NULL DEFAULT 'http',
        stream ${idx} NOT NULL DEFAULT 'http',
        level ${idx} NOT NULL DEFAULT 'info',
        message ${txt},
        traceId ${idx},
        requestId ${txt},
        appName ${txt},
        method ${txt} NOT NULL DEFAULT '',
        url ${txt} NOT NULL DEFAULT '',
        status ${num} NOT NULL DEFAULT 0,
        duration ${num} NOT NULL DEFAULT 0,
        ip ${txt},
        authId ${txt},
        authCollection ${txt},
        userAgent ${txt},
        data ${txt},
        created ${idx} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists('idx_logs_created', '_logs', 'created DESC'),
      dialect.createTableIfNotExists(
        '_logs_archive',
        `
        id ${pk} PRIMARY KEY,
        category ${idx} NOT NULL DEFAULT 'http',
        stream ${idx} NOT NULL DEFAULT 'http',
        level ${idx} NOT NULL DEFAULT 'info',
        message ${txt},
        traceId ${idx},
        requestId ${txt},
        appName ${txt},
        method ${txt} NOT NULL DEFAULT '',
        url ${txt} NOT NULL DEFAULT '',
        status ${num} NOT NULL DEFAULT 0,
        duration ${num} NOT NULL DEFAULT 0,
        ip ${txt},
        authId ${txt},
        authCollection ${txt},
        userAgent ${txt},
        data ${txt},
        created ${idx} NOT NULL,
        archivedAt ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists('idx_logs_arch_created', '_logs_archive', 'created DESC'),
      dialect.createIndexIfNotExists('idx_logs_arch_cat_created', '_logs_archive', 'category, created DESC'),
      dialect.createIndexIfNotExists('idx_logs_arch_trace', '_logs_archive', 'traceId'),
      dialect.createTableIfNotExists(
        '_log_policies',
        `
        category ${pk} PRIMARY KEY,
        enabled ${num} NOT NULL DEFAULT 1,
        minLevel ${txt} NOT NULL DEFAULT 'info',
        hotRetentionDays ${num} NOT NULL DEFAULT 7,
        archiveEnabled ${num} NOT NULL DEFAULT 1,
        archiveRetentionDays ${num} NOT NULL DEFAULT 30,
        sampleRate ${num} NOT NULL DEFAULT 1,
        maxHotRows ${num},
        maxArchiveRows ${num},
        coldExportEnabled ${num} NOT NULL DEFAULT 0,
        updated ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_audit_logs',
        `
        id ${pk} PRIMARY KEY,
        collection ${idx} NOT NULL,
        recordId ${idx} NOT NULL,
        action ${idx} NOT NULL,
        diff ${txt} NOT NULL,
        changedFields ${txt} NOT NULL,
        authId ${txt},
        authEmail ${txt},
        authCollection ${txt},
        actorId ${txt},
        authProvider ${txt},
        isAdmin ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        ip ${txt},
        userAgent ${txt},
        created ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists('idx_audit_record', '_audit_logs', 'collection, recordId, created DESC'),
      dialect.createIndexIfNotExists('idx_audit_created', '_audit_logs', 'created DESC'),
      dialect.createIndexIfNotExists('idx_audit_action', '_audit_logs', 'action'),
    ];

    for (const sql of statements) {
      await driver.exec(sql);
    }

    await addColumnIfMissing(driver, '_logs', 'category', `${idx} NOT NULL DEFAULT 'http'`);
    await addColumnIfMissing(driver, '_logs', 'stream', `${idx} NOT NULL DEFAULT 'http'`);
    await addColumnIfMissing(driver, '_logs', 'level', `${idx} NOT NULL DEFAULT 'info'`);
    await addColumnIfMissing(driver, '_logs', 'message', txt);
    await addColumnIfMissing(driver, '_logs', 'traceId', idx);
    await addColumnIfMissing(driver, '_logs', 'requestId', txt);
    await addColumnIfMissing(driver, '_logs', 'appName', txt);
    await addColumnIfMissing(driver, '_logs_archive', 'appName', txt);
    await addColumnIfMissing(driver, '_audit_logs', 'actorId', txt);
    await addColumnIfMissing(driver, '_audit_logs', 'authProvider', txt);

    await createIndexSafe(driver, 'idx_logs_cat_level_created', '_logs', 'category, level, created DESC');
    await createIndexSafe(driver, 'idx_logs_stream_created', '_logs', 'stream, created DESC');
    await createIndexSafe(driver, 'idx_logs_trace', '_logs', 'traceId');
    await createIndexSafe(driver, 'idx_audit_actor', '_audit_logs', 'actorId');
  }
}
