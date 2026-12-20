import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import { generateId } from '../../../../../kernel/id';
import { addColumnIfMissing, createIndexSafe, getDialectTypes } from '../MigrationHelpers';

export class MessagingMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'messaging';
  public readonly order = 40;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { pk, unq, idx, txt, bool, num, date } = getDialectTypes(driver);

    const statements: string[] = [
      dialect.createTableIfNotExists(
        '_webhooks',
        `
        id ${pk} PRIMARY KEY,
        name ${txt} NOT NULL,
        url ${txt} NOT NULL,
        event ${txt} NOT NULL,
        collection ${idx} NOT NULL,
        action ${txt} NOT NULL DEFAULT '*',
        method ${txt} NOT NULL DEFAULT 'POST',
        headers ${txt},
        secret ${txt},
        enabled ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(true)},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists('idx_webhooks_collection', '_webhooks', 'collection'),
      dialect.createIndexIfNotExists('idx_webhooks_enabled', '_webhooks', 'enabled'),
      dialect.createTableIfNotExists(
        '_webhook_deliveries',
        `
        id ${pk} PRIMARY KEY,
        webhookId ${idx} NOT NULL,
        webhookName ${txt} NOT NULL,
        url ${txt} NOT NULL,
        event ${txt} NOT NULL,
        collection ${txt} NOT NULL,
        recordId ${txt},
        requestHeaders ${txt} NOT NULL,
        requestPayload ${txt} NOT NULL,
        responseStatus ${num} NOT NULL DEFAULT 0,
        responseHeaders ${txt},
        responseBody ${txt},
        durationMs ${num} NOT NULL DEFAULT 0,
        status ${idx} NOT NULL,
        error ${txt},
        attempt ${num} NOT NULL DEFAULT 1,
        created ${date} NOT NULL
      `
      ),
      dialect.createIndexIfNotExists('idx_webhook_del_wh', '_webhook_deliveries', 'webhookId, created DESC'),
      dialect.createIndexIfNotExists('idx_webhook_del_created', '_webhook_deliveries', 'created DESC'),
      dialect.createIndexIfNotExists('idx_webhook_del_status', '_webhook_deliveries', 'status'),
      dialect.createTableIfNotExists(
        '_queues',
        `
        id ${unq},
        name ${pk} PRIMARY KEY,
        displayName ${txt},
        concurrency ${num} NOT NULL DEFAULT 0,
        visibilityTimeoutSeconds ${num} NOT NULL DEFAULT 30,
        maxAttempts ${num} NOT NULL DEFAULT 3,
        backoffDelayMs ${num} NOT NULL DEFAULT 1000,
        deadLetterQueue ${txt},
        targetFunction ${txt},
        isSystem ${num} NOT NULL DEFAULT 0,
        strictOrder ${num} NOT NULL DEFAULT 0,
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `
      ),
      dialect.createTableIfNotExists(
        '_queue_messages',
        `
        id ${pk} PRIMARY KEY,
        queue ${idx} NOT NULL,
        groupKey ${txt},
        status ${idx} NOT NULL DEFAULT 'queued',
        payload ${txt},
        result ${txt},
        error ${txt},
        attempts ${num} NOT NULL DEFAULT 0,
        maxAttempts ${num} NOT NULL DEFAULT 3,
        priority ${num} NOT NULL DEFAULT 0,
        availableAt ${date} NOT NULL,
        claimedBy ${txt},
        leaseExpiresAt ${date},
        claimToken ${txt},
        deduplicationId ${txt},
        originalMessageId ${txt},
        forwardedToMessageId ${txt},
        created ${date} NOT NULL,
        updated ${date} NOT NULL,
        finishedAt ${date}
      `
      ),
      dialect.createIndexIfNotExists('idx_qmsg_poll', '_queue_messages', 'queue, status, availableAt'),
      dialect.createIndexIfNotExists('idx_qmsg_group', '_queue_messages', 'groupKey, status'),
      dialect.createIndexIfNotExists('idx_qmsg_cleanup', '_queue_messages', 'status, finishedAt'),
      dialect.createIndexIfNotExists('idx_qmsg_dedup', '_queue_messages', 'queue, deduplicationId'),
    ];

    for (const sql of statements) {
      await driver.exec(sql);
    }

    await addColumnIfMissing(driver, '_queues', 'id', unq);
    await addColumnIfMissing(driver, '_queues', 'displayName', txt);

    try {
      const qRows =
        (await driver
          .prepare(
            "SELECT name, id, displayName FROM _queues WHERE id IS NULL OR id = '' OR displayName IS NULL OR displayName = ''"
          )
          .all<any>()) || [];
      for (const q of qRows) {
        const qId = q.id || generateId('que');
        const qDisplay = q.displayName || q.name;
        await driver
          .prepare('UPDATE _queues SET id = ?, displayName = ? WHERE name = ?')
          .run(qId, qDisplay, q.name);
      }
    } catch {
      // ignore
    }

    await createIndexSafe(driver, 'idx_queues_id', '_queues', 'id', true);
  }
}
