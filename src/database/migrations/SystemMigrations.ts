import { IDatabaseDriver } from '../drivers/IDatabaseDriver';
import { generateId } from '../../core/id';
import { slugifyResourceName } from '../../core/resourceId';

export class SystemMigrations {
  public static async run(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const pk = dialect.mapFieldType('text', { isPrimaryKey: true });
    const unq = dialect.mapFieldType('text', { isUnique: true });
    const idx = dialect.mapFieldType('text', { isIndexed: true });
    const txt = dialect.mapFieldType('text');
    const bool = dialect.mapFieldType('bool');
    const num = dialect.mapFieldType('number');
    const date = dialect.mapFieldType('date');

    const statements: string[] = [
      dialect.createTableIfNotExists('_collections', `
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
      `),
      dialect.createTableIfNotExists('_resource_access', `
        id ${pk} PRIMARY KEY,
        resourceType ${idx} NOT NULL,
        resourceName ${idx} NOT NULL,
        enabled ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        rules ${txt} NOT NULL DEFAULT '[]',
        system ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `),
      dialect.createIndexIfNotExists('idx_resource_access_unique', '_resource_access', 'resourceType, resourceName', true),
      dialect.createTableIfNotExists('_user_permissions', `
        id ${pk} PRIMARY KEY,
        collection ${idx} NOT NULL,
        recordId ${idx} NOT NULL,
        permission ${idx} NOT NULL,
        created ${date} NOT NULL
      `),
      dialect.createIndexIfNotExists('idx_user_permissions_unique', '_user_permissions', 'collection, recordId, permission', true),
      dialect.createIndexIfNotExists('idx_user_permissions_user', '_user_permissions', 'collection, recordId'),
      dialect.createTableIfNotExists('_roles', `
        id ${pk} PRIMARY KEY,
        name ${unq} UNIQUE NOT NULL,
        description ${txt},
        permissions ${txt} NOT NULL DEFAULT '[]',
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `),
      dialect.createTableIfNotExists('_user_roles', `
        id ${pk} PRIMARY KEY,
        collection ${idx} NOT NULL,
        recordId ${idx} NOT NULL,
        roleId ${idx} NOT NULL,
        created ${date} NOT NULL
      `),
      dialect.createIndexIfNotExists('idx_user_roles_unique', '_user_roles', 'collection, recordId, roleId', true),
      dialect.createIndexIfNotExists('idx_user_roles_user', '_user_roles', 'collection, recordId'),
      dialect.createIndexIfNotExists('idx_user_roles_role', '_user_roles', 'roleId'),
      dialect.createTableIfNotExists('_admins', `
        id ${pk} PRIMARY KEY,
        email ${unq} UNIQUE NOT NULL,
        passwordHash ${txt} NOT NULL,
        tokenKey ${txt} NOT NULL,
        avatar ${txt},
        verified ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `),
      dialect.createTableIfNotExists('_logs', `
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
      `),
      dialect.createIndexIfNotExists('idx_logs_created', '_logs', 'created DESC'),
      dialect.createTableIfNotExists('_logs_archive', `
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
      `),
      dialect.createIndexIfNotExists('idx_logs_arch_created', '_logs_archive', 'created DESC'),
      dialect.createIndexIfNotExists('idx_logs_arch_cat_created', '_logs_archive', 'category, created DESC'),
      dialect.createIndexIfNotExists('idx_logs_arch_trace', '_logs_archive', 'traceId'),
      dialect.createTableIfNotExists('_log_policies', `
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
      `),
      dialect.createTableIfNotExists('_params', `
        key ${pk} PRIMARY KEY,
        value ${txt} NOT NULL
      `),
      dialect.createTableIfNotExists('_audit_logs', `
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
      `),
      dialect.createIndexIfNotExists('idx_audit_record', '_audit_logs', 'collection, recordId, created DESC'),
      dialect.createIndexIfNotExists('idx_audit_created', '_audit_logs', 'created DESC'),
      dialect.createIndexIfNotExists('idx_audit_action', '_audit_logs', 'action'),
      dialect.createTableIfNotExists('_webhooks', `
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
      `),
      dialect.createIndexIfNotExists('idx_webhooks_collection', '_webhooks', 'collection'),
      dialect.createIndexIfNotExists('idx_webhooks_enabled', '_webhooks', 'enabled'),
      dialect.createTableIfNotExists('_webhook_deliveries', `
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
      `),
      dialect.createIndexIfNotExists('idx_webhook_del_wh', '_webhook_deliveries', 'webhookId, created DESC'),
      dialect.createIndexIfNotExists('idx_webhook_del_created', '_webhook_deliveries', 'created DESC'),
      dialect.createIndexIfNotExists('idx_webhook_del_status', '_webhook_deliveries', 'status'),
      dialect.createTableIfNotExists('_external_auths', `
        id ${pk} PRIMARY KEY,
        collection ${idx} NOT NULL,
        recordId ${idx} NOT NULL,
        provider ${idx} NOT NULL,
        providerUserId ${idx} NOT NULL,
        email ${txt},
        created ${date} NOT NULL,
        updated ${date} NOT NULL,
        UNIQUE(collection, provider, providerUserId)
      `),
      dialect.createIndexIfNotExists('idx_ext_auth_rec', '_external_auths', 'collection, recordId'),
      dialect.createIndexIfNotExists('idx_ext_auth_prov', '_external_auths', 'provider, providerUserId'),
      dialect.createTableIfNotExists('_api_keys', `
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
      `),
      dialect.createIndexIfNotExists('idx_api_keys_prefix', '_api_keys', 'keyPrefix', true),
      dialect.createIndexIfNotExists('idx_api_keys_status', '_api_keys', 'status'),
      dialect.createTableIfNotExists('_queues', `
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
      `),
      dialect.createTableIfNotExists('_queue_messages', `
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
      `),
      dialect.createIndexIfNotExists('idx_qmsg_poll', '_queue_messages', 'queue, status, availableAt'),
      dialect.createIndexIfNotExists('idx_qmsg_group', '_queue_messages', 'groupKey, status'),
      dialect.createIndexIfNotExists('idx_qmsg_cleanup', '_queue_messages', 'status, finishedAt'),
      dialect.createIndexIfNotExists('idx_qmsg_dedup', '_queue_messages', 'queue, deduplicationId'),
      dialect.createTableIfNotExists('_functions', `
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
      `),
      dialect.createTableIfNotExists('_function_logs', `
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
      `),
      dialect.createIndexIfNotExists('idx_fnlogs_fn', '_function_logs', 'functionId, timestamp DESC'),
      dialect.createTableIfNotExists('_flows', `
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
      `),
      dialect.createTableIfNotExists('_flow_executions', `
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
      `),
      dialect.createIndexIfNotExists('idx_flow_exec_flow', '_flow_executions', 'flowId, startedAt DESC'),
      dialect.createIndexIfNotExists('idx_flow_exec_status', '_flow_executions', 'status'),
      dialect.createTableIfNotExists('_plugin_settings', `
        pluginName ${pk} PRIMARY KEY,
        settings ${txt} NOT NULL,
        updatedAt ${txt} NOT NULL
      `),
      dialect.createTableIfNotExists('_cron_schedules', `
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
        created ${date} NOT NULL,
        updated ${date} NOT NULL
      `),
      dialect.createIndexIfNotExists('idx_cron_due', '_cron_schedules', 'enabled, nextRunAt'),
      dialect.createIndexIfNotExists('idx_cron_target', '_cron_schedules', 'targetType, targetId'),
      dialect.createIndexIfNotExists('idx_cron_lease', '_cron_schedules', 'leaseExpiresAt'),
      dialect.createTableIfNotExists('_cron_runs', `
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
        executionRefId ${txt},
        output ${txt},
        error ${txt}
      `),
      dialect.createIndexIfNotExists('idx_cron_runs_sched', '_cron_runs', 'scheduleId, startedAt DESC'),
      dialect.createIndexIfNotExists('idx_cron_runs_status', '_cron_runs', 'status, startedAt DESC'),
    ];

    const userSchema = JSON.stringify([
      { id: 'f_name', name: 'name', type: 'text', required: false, unique: false },
      {
        id: 'f_avatar',
        name: 'avatar',
        type: 'file',
        required: false,
        unique: false,
        options: {
          maxSelect: 1,
          maxSize: 5242880,
          mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
        },
      },
    ]);
    const userOptions = JSON.stringify({
      allowEmailAuth: true,
      requireEmailVerification: false,
      minPasswordLength: 8,
    });
    const now = new Date().toISOString();

    const insertUserSql = `
      INSERT INTO _collections (
        id, name, displayName, type, system, schema, indexes, rlsEnabled, options, created, updated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const createUsersTableSql = dialect.createTableIfNotExists(
      'users',
      `
      id ${pk} PRIMARY KEY,
      email ${unq} UNIQUE NOT NULL,
      emailVisibility ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
      verified ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)},
      passwordHash ${txt} NOT NULL,
      tokenKey ${txt} NOT NULL,
      name ${txt},
      avatar ${txt},
      created ${date} NOT NULL,
      updated ${date} NOT NULL
    `
    );

    if (dialect.name === 'sqlite') {
      const d = driver as any;
      const runSqliteMigration = (target: any) => {
        for (const sql of statements) {
          target.execSync(sql);
        }
        try { target.execSync(`ALTER TABLE _logs ADD COLUMN category ${idx} NOT NULL DEFAULT 'http'`); } catch {}
        try { target.execSync(`ALTER TABLE _logs ADD COLUMN stream ${idx} NOT NULL DEFAULT 'http'`); } catch {}
        try { target.execSync(`ALTER TABLE _logs ADD COLUMN level ${idx} NOT NULL DEFAULT 'info'`); } catch {}
        try { target.execSync(`ALTER TABLE _logs ADD COLUMN message ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _logs ADD COLUMN traceId ${idx}`); } catch {}
        try { target.execSync(`ALTER TABLE _logs ADD COLUMN requestId ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _logs ADD COLUMN appName ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _logs_archive ADD COLUMN appName ${txt}`); } catch {}
        try { target.execSync(dialect.createIndexIfNotExists('idx_logs_cat_level_created', '_logs', 'category, level, created DESC')); } catch {}
        try { target.execSync(dialect.createIndexIfNotExists('idx_logs_stream_created', '_logs', 'stream, created DESC')); } catch {}
        try { target.execSync(dialect.createIndexIfNotExists('idx_logs_trace', '_logs', 'traceId')); } catch {}
        try { target.execSync(`ALTER TABLE _collections ADD COLUMN rlsEnabled ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)}`); } catch {}
        try { target.execSync(`ALTER TABLE _collections ADD COLUMN displayName ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _admins ADD COLUMN verified ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)}`); } catch {}
        try { target.execSync(`ALTER TABLE _audit_logs ADD COLUMN actorId ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _audit_logs ADD COLUMN authProvider ${txt}`); } catch {}
        try { target.execSync(dialect.createIndexIfNotExists('idx_audit_actor', '_audit_logs', 'actorId')); } catch {}
        try { target.execSync(`ALTER TABLE _functions ADD COLUMN displayName ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _functions ADD COLUMN cronSchedule ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _functions ADD COLUMN cronTimezone ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _functions ADD COLUMN cronMissedPolicy ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _functions ADD COLUMN cronPayload ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _flows ADD COLUMN displayName ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _flows ADD COLUMN cronSchedule ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _flows ADD COLUMN cronTimezone ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _flows ADD COLUMN cronMissedPolicy ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _flows ADD COLUMN cronInput ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _cron_schedules ADD COLUMN displayName ${txt}`); } catch {}
        try { target.execSync(`ALTER TABLE _queues ADD COLUMN id ${unq}`); } catch {}
        try { target.execSync(`ALTER TABLE _queues ADD COLUMN displayName ${txt}`); } catch {}
        // Backfill missing IDs and normalize Flow/Cron canonical names BEFORE creating unique indexes
        if (target.prepareSync) {
          try {
            const qRows = target.prepareSync("SELECT name, id, displayName FROM _queues WHERE id IS NULL OR id = '' OR displayName IS NULL OR displayName = ''").all() as any[];
            for (const q of qRows || []) {
              const qId = q.id || generateId('que');
              const qDisplay = q.displayName || q.name;
              target.prepareSync('UPDATE _queues SET id = ?, displayName = ? WHERE name = ?').run(qId, qDisplay, q.name);
            }
          } catch {}
          for (const tbl of ['_collections', '_functions'] as const) {
            try {
              target.execSync(`UPDATE ${tbl} SET displayName = name WHERE displayName IS NULL OR displayName = ''`);
            } catch {}
          }
          for (const tbl of ['_flows', '_cron_schedules'] as const) {
            try {
              const allRows = target.prepareSync(`SELECT id, name, displayName FROM ${tbl} ORDER BY created ASC`).all() as any[];
              const canonicalOwners = new Map<string, string>();
              const used = new Set<string>();
              for (const row of allRows || []) {
                const rawName = String(row.name || '').trim();
                if (/^[a-z][a-z0-9_-]{0,62}$/.test(rawName) && !canonicalOwners.has(rawName)) {
                  canonicalOwners.set(rawName, row.id);
                  used.add(rawName);
                }
              }
              for (const row of allRows || []) {
                const rawName = String(row.name || '').trim();
                const displayName = String(row.displayName || '').trim() || rawName || row.id;
                let candidate: string;
                if (canonicalOwners.get(rawName) === row.id) {
                  candidate = rawName;
                } else {
                  const isCanonical = /^[a-z][a-z0-9_-]{0,62}$/.test(rawName);
                  const base = isCanonical
                    ? rawName
                    : slugifyResourceName(rawName || row.id, tbl === '_flows' ? 'flow' : 'cron');
                  candidate = base;
                  let suffix = 2;
                  while (used.has(candidate)) {
                    candidate = `${base.slice(0, 58)}-${suffix++}`;
                  }
                  used.add(candidate);
                }
                if (candidate !== rawName || !row.displayName) {
                  target.prepareSync(`UPDATE ${tbl} SET name = ?, displayName = ? WHERE id = ?`).run(candidate, displayName, row.id);
                }
              }
            } catch {}
          }
        }
        try { target.execSync(dialect.createIndexIfNotExists('idx_flows_name', '_flows', 'name', true)); } catch {}
        try { target.execSync(dialect.createIndexIfNotExists('idx_cron_name', '_cron_schedules', 'name', true)); } catch {}
        try { target.execSync(dialect.createIndexIfNotExists('idx_queues_id', '_queues', 'id', true)); } catch {}
        const usersExists = target.prepareSync ? target.prepareSync('SELECT id FROM _collections WHERE name = ?').get('users') : null;
        if (!usersExists) {
          if (target.prepareSync) {
            target.prepareSync(insertUserSql).run(
              generateId('col'),
              'users',
              'Users',
              'auth',
              0,
              userSchema,
              '[]',
              0,
              userOptions,
              now,
              now
            );
          }
          target.execSync(createUsersTableSql);
        }
      };

      if (typeof d.transactionSync === 'function') {
        d.transactionSync((txDriver: any) => {
          runSqliteMigration(txDriver || d);
        });
        return;
      }

      if (typeof d.execSync === 'function') {
        const sp = `sys_mig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        d.execSync(`SAVEPOINT ${sp};`);
        try {
          runSqliteMigration(d);
          d.execSync(`RELEASE SAVEPOINT ${sp};`);
        } catch (err) {
          try {
            d.execSync(`ROLLBACK TO SAVEPOINT ${sp};`);
            d.execSync(`RELEASE SAVEPOINT ${sp};`);
          } catch {}
          throw err;
        }
        return;
      }
    }

    await driver.transaction(async (txDriver) => {
      const d = txDriver || driver;
      for (const sql of statements) {
        await d.exec(sql);
      }
      const usersExists = await d.prepare('SELECT id FROM _collections WHERE name = ?').get('users');
      if (!usersExists) {
        await d.prepare(insertUserSql).run(
          generateId('col'),
          'users',
          'Users',
          'auth',
          0,
          userSchema,
          '[]',
          0,
          userOptions,
          now,
          now
        );
        await d.exec(createUsersTableSql);
      }
    });

    if (dialect.name === 'postgres') {
      try { await driver.exec(`ALTER TABLE "_logs" ADD COLUMN IF NOT EXISTS "category" ${idx} NOT NULL DEFAULT 'http'`); } catch {}
      try { await driver.exec(`ALTER TABLE "_logs" ADD COLUMN IF NOT EXISTS "stream" ${idx} NOT NULL DEFAULT 'http'`); } catch {}
      try { await driver.exec(`ALTER TABLE "_logs" ADD COLUMN IF NOT EXISTS "level" ${idx} NOT NULL DEFAULT 'info'`); } catch {}
      try { await driver.exec(`ALTER TABLE "_logs" ADD COLUMN IF NOT EXISTS "message" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_logs" ADD COLUMN IF NOT EXISTS "traceId" ${idx}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_logs" ADD COLUMN IF NOT EXISTS "requestId" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_logs" ADD COLUMN IF NOT EXISTS "appName" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_logs_archive" ADD COLUMN IF NOT EXISTS "appName" ${txt}`); } catch {}
      try { await driver.exec(dialect.createIndexIfNotExists('idx_logs_cat_level_created', '_logs', '"category", "level", "created" DESC')); } catch {}
      try { await driver.exec(dialect.createIndexIfNotExists('idx_logs_stream_created', '_logs', '"stream", "created" DESC')); } catch {}
      try { await driver.exec(dialect.createIndexIfNotExists('idx_logs_trace', '_logs', '"traceId"')); } catch {}
      try { await driver.exec(`ALTER TABLE "_collections" ADD COLUMN IF NOT EXISTS "rlsEnabled" ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_collections" ADD COLUMN IF NOT EXISTS "displayName" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_admins" ADD COLUMN IF NOT EXISTS "verified" ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_audit_logs" ADD COLUMN IF NOT EXISTS "actorId" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_audit_logs" ADD COLUMN IF NOT EXISTS "authProvider" ${txt}`); } catch {}
      try { await driver.exec(dialect.createIndexIfNotExists('idx_audit_actor', '_audit_logs', '"actorId"')); } catch {}
      try { await driver.exec(`ALTER TABLE "_functions" ADD COLUMN IF NOT EXISTS "displayName" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_functions" ADD COLUMN IF NOT EXISTS "cronSchedule" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_functions" ADD COLUMN IF NOT EXISTS "cronTimezone" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_functions" ADD COLUMN IF NOT EXISTS "cronMissedPolicy" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_functions" ADD COLUMN IF NOT EXISTS "cronPayload" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_flows" ADD COLUMN IF NOT EXISTS "displayName" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_flows" ADD COLUMN IF NOT EXISTS "cronSchedule" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_flows" ADD COLUMN IF NOT EXISTS "cronTimezone" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_flows" ADD COLUMN IF NOT EXISTS "cronMissedPolicy" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_flows" ADD COLUMN IF NOT EXISTS "cronInput" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_cron_schedules" ADD COLUMN IF NOT EXISTS "displayName" ${txt}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_queues" ADD COLUMN IF NOT EXISTS "id" ${unq}`); } catch {}
      try { await driver.exec(`ALTER TABLE "_queues" ADD COLUMN IF NOT EXISTS "displayName" ${txt}`); } catch {}
    } else {
      try { await driver.exec(dialect.addColumnSql('_collections', `rlsEnabled ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_collections', `displayName ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_logs', `category ${idx} NOT NULL DEFAULT 'http'`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_logs', `stream ${idx} NOT NULL DEFAULT 'http'`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_logs', `level ${idx} NOT NULL DEFAULT 'info'`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_logs', `message ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_logs', `traceId ${idx}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_logs', `requestId ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_logs', `appName ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_logs_archive', `appName ${txt}`)); } catch {}
      try { await driver.exec(dialect.createIndexIfNotExists('idx_logs_cat_level_created', '_logs', 'category, level, created DESC')); } catch {}
      try { await driver.exec(dialect.createIndexIfNotExists('idx_logs_stream_created', '_logs', 'stream, created DESC')); } catch {}
      try { await driver.exec(dialect.createIndexIfNotExists('idx_logs_trace', '_logs', 'traceId')); } catch {}
      try { await driver.exec(dialect.addColumnSql('_admins', `verified ${bool} NOT NULL DEFAULT ${dialect.booleanLiteral(false)}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_audit_logs', `actorId ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_audit_logs', `authProvider ${txt}`)); } catch {}
      try { await driver.exec(dialect.createIndexIfNotExists('idx_audit_actor', '_audit_logs', 'actorId')); } catch {}
      try { await driver.exec(dialect.addColumnSql('_functions', `displayName ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_functions', `cronSchedule ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_functions', `cronTimezone ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_functions', `cronMissedPolicy ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_functions', `cronPayload ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_flows', `displayName ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_flows', `cronSchedule ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_flows', `cronTimezone ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_flows', `cronMissedPolicy ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_flows', `cronInput ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_cron_schedules', `displayName ${txt}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_queues', `id ${unq}`)); } catch {}
      try { await driver.exec(dialect.addColumnSql('_queues', `displayName ${txt}`)); } catch {}
    }

    // Backfill missing IDs and normalize Flow/Cron canonical names BEFORE creating unique indexes
    try {
      const qRows = (await driver.prepare("SELECT name, id, displayName FROM _queues WHERE id IS NULL OR id = '' OR displayName IS NULL OR displayName = ''").all()) as any[];
      for (const q of qRows || []) {
        const qId = q.id || generateId('que');
        const qDisplay = q.displayName || q.name;
        await driver.prepare('UPDATE _queues SET id = ?, displayName = ? WHERE name = ?').run(qId, qDisplay, q.name);
      }
    } catch {}
    for (const tbl of ['_collections', '_functions'] as const) {
      try {
        await driver.exec(`UPDATE ${tbl} SET displayName = name WHERE displayName IS NULL OR displayName = ''`);
      } catch {}
    }
    for (const tbl of ['_flows', '_cron_schedules'] as const) {
      try {
        const allRows = (await driver.prepare(`SELECT id, name, displayName FROM ${tbl} ORDER BY created ASC`).all()) as any[];
        const canonicalOwners = new Map<string, string>();
        const used = new Set<string>();
        for (const row of allRows || []) {
          const rawName = String(row.name || '').trim();
          if (/^[a-z][a-z0-9_-]{0,62}$/.test(rawName) && !canonicalOwners.has(rawName)) {
            canonicalOwners.set(rawName, row.id);
            used.add(rawName);
          }
        }
        for (const row of allRows || []) {
          const rawName = String(row.name || '').trim();
          const displayName = String(row.displayName || '').trim() || rawName || row.id;
          let candidate: string;
          if (canonicalOwners.get(rawName) === row.id) {
            candidate = rawName;
          } else {
            const isCanonical = /^[a-z][a-z0-9_-]{0,62}$/.test(rawName);
            const base = isCanonical
              ? rawName
              : slugifyResourceName(rawName || row.id, tbl === '_flows' ? 'flow' : 'cron');
            candidate = base;
            let suffix = 2;
            while (used.has(candidate)) {
              candidate = `${base.slice(0, 58)}-${suffix++}`;
            }
            used.add(candidate);
          }
          if (candidate !== rawName || !row.displayName) {
            await driver.prepare(`UPDATE ${tbl} SET name = ?, displayName = ? WHERE id = ?`).run(candidate, displayName, row.id);
          }
        }
      } catch {}
    }

    const nameColExpr = dialect.name === 'postgres' ? '"name"' : 'name';
    const idColExpr = dialect.name === 'postgres' ? '"id"' : 'id';
    try { await driver.exec(dialect.createIndexIfNotExists('idx_flows_name', '_flows', nameColExpr, true)); } catch {}
    try { await driver.exec(dialect.createIndexIfNotExists('idx_cron_name', '_cron_schedules', nameColExpr, true)); } catch {}
    try { await driver.exec(dialect.createIndexIfNotExists('idx_queues_id', '_queues', idColExpr, true)); } catch {}
  }

  public static runSync(driver: IDatabaseDriver): void {
    const dialect = driver.dialect;
    if (dialect.name !== 'sqlite') return;
    const res = SystemMigrations.run(driver);
    if (res && typeof (res as any).catch === 'function') {
      res.catch(() => {});
    }
  }
}
