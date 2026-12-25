import type { IDatabaseDriver } from '../datastore/database/drivers/IDatabaseDriver';
import { TableCatalog } from './TableCatalog';

export type BackupDdlAction =
  | 'create_collection'
  | 'update_collection'
  | 'rename_collection'
  | 'delete_collection'
  | 'create_view'
  | 'update_view'
  | 'delete_view';

/**
 * Manages the transaction-safe `_backup_journal` table, PK-aware per-dialect CDC triggers
 * (SQLite, PostgreSQL, MSSQL), telemetry write-amplification filtering, replay suppression,
 * DDL frame recording, safe journal trimming, and cross-engine sequence handoff.
 */
export class BackupJournalManager {
  public static readonly JOURNAL_TABLE = '_backup_journal';
  public static readonly REPLAY_STATE_TABLE = '_backup_replay_state';
  public static readonly TIMELINE_PARAM_KEY = '_backup_timeline';
  public static readonly TRIMMED_SEQ_PARAM_KEY = '_backup_trimmed_seq';
  private static readonly TRIGGER_PREFIX = '_nsbak_trg_';
  private static readonly PG_TRIGGER_FN = '_ns_backup_journal_trigger_fn';

  /**
   * Ensures `_backup_journal` (and dialect support objects) exist on the target driver.
   */
  public static async ensureJournalTable(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const dialectName = dialect.name;

    if (dialectName === 'sqlite') {
      await driver.exec(
        dialect.createTableIfNotExists(
          '_backup_journal',
          'seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, op TEXT NOT NULL, table_name TEXT NOT NULL, pk_json TEXT, row_json TEXT'
        )
      );
      await driver.exec(
        dialect.createIndexIfNotExists('idx_backup_journal_table', '_backup_journal', 'table_name, seq')
      );
      await driver.exec(
        dialect.createTableIfNotExists(
          '_backup_replay_state',
          'id INTEGER PRIMARY KEY CHECK (id = 1), suppressed INTEGER NOT NULL DEFAULT 0'
        )
      );
      await driver.exec(
        'INSERT OR IGNORE INTO "_backup_replay_state" ("id", "suppressed") VALUES (1, 0);'
      );
      return;
    }

    if (dialectName === 'postgres') {
      await driver.exec(
        dialect.createTableIfNotExists(
          '_backup_journal',
          'seq BIGSERIAL PRIMARY KEY, ts VARCHAR(50) NOT NULL, op VARCHAR(10) NOT NULL, table_name VARCHAR(128) NOT NULL, pk_json TEXT, row_json TEXT'
        )
      );
      await driver.exec(
        dialect.createIndexIfNotExists('idx_backup_journal_table', '_backup_journal', 'table_name, seq')
      );
      await BackupJournalManager.ensurePostgresTriggerFunction(driver);
      return;
    }

    if (dialectName === 'mssql') {
      await driver.exec(
        dialect.createTableIfNotExists(
          '_backup_journal',
          'seq BIGINT IDENTITY(1,1) PRIMARY KEY, ts NVARCHAR(50) NOT NULL, op NVARCHAR(10) NOT NULL, table_name NVARCHAR(128) NOT NULL, pk_json NVARCHAR(MAX), row_json NVARCHAR(MAX)'
        )
      );
      await driver.exec(
        dialect.createIndexIfNotExists('idx_backup_journal_table', '_backup_journal', 'table_name, seq')
      );
    }
  }

  /**
   * Ensures `_backup_journal` and triggers exist for all tracked system & dynamic tables in a tenant DB.
   */
  public static async ensureTenantJournal(driver: IDatabaseDriver): Promise<void> {
    await BackupJournalManager.ensureJournalTable(driver);

    const tablesToTrack = new Set<string>(TableCatalog.TENANT_TRACKED_SYSTEM_TABLES);

    if (await BackupJournalManager.tableExists(driver, '_collections')) {
      const cols = await driver
        .prepare("SELECT name, type FROM _collections WHERE type != 'view'")
        .all<{ name: string; type: string }>();
      for (const c of cols || []) {
        if (c?.name && !TableCatalog.isAlwaysExcluded(c.name)) {
          tablesToTrack.add(c.name);
        }
      }
    }

    for (const table of tablesToTrack) {
      if (TableCatalog.isAlwaysExcluded(table)) continue;
      if (!(await BackupJournalManager.tableExists(driver, table))) continue;
      await BackupJournalManager.installTriggersForTable(driver, table);
    }
  }

  /**
   * Ensures `_backup_journal`, `system._params`, and triggers exist for all tracked
   * control-plane `system` DB tables.
   */
  public static async ensureSystemJournal(driver: IDatabaseDriver): Promise<void> {
    await BackupJournalManager.ensureJournalTable(driver);
    await BackupJournalManager.ensureParamsTable(driver);
    for (const table of TableCatalog.SYSTEM_TRACKED_TABLES) {
      if (TableCatalog.isAlwaysExcluded(table)) continue;
      if (!(await BackupJournalManager.tableExists(driver, table))) continue;
      await BackupJournalManager.installTriggersForTable(driver, table);
    }
  }

  /**
   * Ensures `_params` exists on the target database (used for system DB tracking and
   * backup metadata params such as `_backup_timeline` and `_backup_trimmed_seq`).
   */
  public static async ensureParamsTable(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const pk = dialect.mapFieldType('text', { isPrimaryKey: true });
    const txt = dialect.mapFieldType('text');
    await driver.exec(
      dialect.createTableIfNotExists('_params', `key ${pk} PRIMARY KEY, value ${txt} NOT NULL`)
    );
  }

  public static async readTimelineParam(driver: IDatabaseDriver): Promise<number> {
    try {
      const row = await driver
        .prepare('SELECT value FROM _params WHERE key = ?')
        .get<{ value: string }>(BackupJournalManager.TIMELINE_PARAM_KEY);
      const parsed = Number.parseInt(String(row?.value ?? '1'), 10);
      return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
    } catch {
      return 1;
    }
  }

  public static async writeTimelineParam(driver: IDatabaseDriver, timeline: number): Promise<void> {
    const safeTimeline = Math.max(1, Math.floor(timeline));
    await BackupJournalManager.ensureParamsTable(driver);
    await driver.transaction(async (tx) => {
      await BackupJournalManager.withReplaySuppressed(tx, async () => {
        const sql = tx.dialect.upsertSql('_params', ['key', 'value'], 'key', ['value']);
        await tx.prepare(sql).run(BackupJournalManager.TIMELINE_PARAM_KEY, String(safeTimeline));
      });
    });
  }

  public static async readTrimmedSeq(driver: IDatabaseDriver): Promise<number> {
    try {
      if (!(await BackupJournalManager.tableExists(driver, '_params'))) {
        return 0;
      }
      const row = await driver
        .prepare('SELECT value FROM _params WHERE key = ?')
        .get<{ value: string }>(BackupJournalManager.TRIMMED_SEQ_PARAM_KEY);
      const parsed = Number.parseInt(String(row?.value ?? '0'), 10);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    } catch {
      return 0;
    }
  }

  public static async writeTrimmedSeq(
    driver: IDatabaseDriver,
    seq: number,
    forceReset = false
  ): Promise<void> {
    const safeSeq = Math.max(0, Math.floor(seq));
    const current = forceReset ? 0 : await BackupJournalManager.readTrimmedSeq(driver);
    const nextVal = forceReset ? safeSeq : Math.max(current, safeSeq);
    await BackupJournalManager.ensureParamsTable(driver);
    await driver.transaction(async (tx) => {
      await BackupJournalManager.withReplaySuppressed(tx, async () => {
        const sql = tx.dialect.upsertSql('_params', ['key', 'value'], 'key', ['value']);
        await tx.prepare(sql).run(BackupJournalManager.TRIMMED_SEQ_PARAM_KEY, String(nextVal));
      });
    });
  }

  public static isEmulatedSqliteDialectSyntaxError(driver: IDatabaseDriver, err: any): boolean {
    return (
      driver.dialect.name !== 'sqlite' &&
      typeof err?.message === 'string' &&
      /^near\s+"[^"]+":\s+syntax\s+error$/i.test(err.message.trim())
    );
  }

  /**
   * Installs or refreshes dialect-specific `AFTER INSERT/UPDATE/DELETE` journal triggers
   * for a single physical table. No-ops cleanly if `_backup_journal` has not been created yet
   * (unless `autoCreateJournal` is explicitly true).
   */
  public static async installTriggersForTable(
    driver: IDatabaseDriver,
    tableName: string,
    autoCreateJournal = false,
    inTransaction = false
  ): Promise<void> {
    if (!tableName || TableCatalog.isAlwaysExcluded(tableName)) {
      return;
    }
    if (
      !(await BackupJournalManager.tableExists(
        driver,
        BackupJournalManager.JOURNAL_TABLE,
        inTransaction
      ))
    ) {
      if (!autoCreateJournal) {
        return;
      }
      await BackupJournalManager.ensureJournalTable(driver);
    }
    if (!(await BackupJournalManager.tableExists(driver, tableName, inTransaction))) {
      return;
    }

    const columns = await BackupJournalManager.getTableColumnNames(driver, tableName);
    if (columns.length === 0) return;

    const dialectName = driver.dialect.name;
    const pkCols = BackupJournalManager.resolveEffectivePrimaryKeys(tableName, columns);
    const ignoredUpdateCols = TableCatalog.TELEMETRY_IGNORED_UPDATE_COLUMNS[tableName] || [];

    try {
      if (dialectName === 'sqlite') {
        await BackupJournalManager.installSqliteTriggers(
          driver,
          tableName,
          columns,
          pkCols,
          ignoredUpdateCols
        );
        return;
      }
      if (dialectName === 'postgres') {
        await BackupJournalManager.installPostgresTriggers(driver, tableName, pkCols);
        return;
      }
      if (dialectName === 'mssql') {
        await BackupJournalManager.installMssqlTriggers(
          driver,
          tableName,
          columns,
          pkCols,
          ignoredUpdateCols
        );
      }
    } catch (err: any) {
      if (BackupJournalManager.isEmulatedSqliteDialectSyntaxError(driver, err)) {
        return;
      }
      throw err;
    }
  }

  /**
   * Drops all `_nsbak_trg_*` triggers associated with `tableName`.
   */
  public static async dropTriggersForTable(
    driver: IDatabaseDriver,
    tableName: string,
    inTransaction = false
  ): Promise<void> {
    if (
      !(await BackupJournalManager.tableExists(
        driver,
        BackupJournalManager.JOURNAL_TABLE,
        inTransaction
      ))
    ) {
      return;
    }
    const dialect = driver.dialect;
    const safe = BackupJournalManager.sanitizeIdentifierFragment(tableName);
    const names = [
      `${BackupJournalManager.TRIGGER_PREFIX}i_${safe}`,
      `${BackupJournalManager.TRIGGER_PREFIX}u_${safe}`,
      `${BackupJournalManager.TRIGGER_PREFIX}d_${safe}`,
    ];

    try {
      if (dialect.name === 'sqlite') {
        for (const n of names) {
          await driver.exec(`DROP TRIGGER IF EXISTS ${dialect.quoteIdentifier(n)};`);
        }
        return;
      }

      if (dialect.name === 'postgres') {
        const qTable = dialect.quoteIdentifier(tableName);
        for (const n of names) {
          await driver
            .exec(`DROP TRIGGER IF EXISTS ${dialect.quoteIdentifier(n)} ON ${qTable};`)
            .catch(() => {});
        }
        return;
      }

      if (dialect.name === 'mssql') {
        for (const n of names) {
          await driver.exec(
            `IF OBJECT_ID(N'${BackupJournalManager.escapeSqlLiteral(n)}', 'TR') IS NOT NULL DROP TRIGGER ${dialect.quoteIdentifier(n)};`
          );
        }
      }
    } catch (err: any) {
      if (BackupJournalManager.isEmulatedSqliteDialectSyntaxError(driver, err)) {
        return;
      }
      throw err;
    }
  }

  /**
   * Drops ALL `_nsbak_trg_*` triggers in the current schema/database (used before bulk DB migration).
   */
  public static async dropAllJournalTriggers(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    if (dialect.name === 'sqlite') {
      const rows = await driver
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_nsbak_trg_%'")
        .all<{ name: string }>();
      for (const r of rows || []) {
        await driver.exec(`DROP TRIGGER IF EXISTS ${dialect.quoteIdentifier(r.name)};`);
      }
      return;
    }
    if (dialect.name === 'postgres') {
      const rows = await driver
        .prepare(
          `SELECT trigger_name, event_object_table
           FROM information_schema.triggers
           WHERE trigger_schema = current_schema() AND trigger_name LIKE '_nsbak_trg_%'`
        )
        .all<{ trigger_name: string; event_object_table: string }>();
      for (const r of rows || []) {
        await driver
          .exec(
            `DROP TRIGGER IF EXISTS ${dialect.quoteIdentifier(r.trigger_name)} ON ${dialect.quoteIdentifier(r.event_object_table)};`
          )
          .catch(() => {});
      }
      return;
    }
    if (dialect.name === 'mssql') {
      const rows = await driver
        .prepare(
          `SELECT t.name AS name
           FROM sys.triggers t
           INNER JOIN sys.tables tb ON t.parent_id = tb.object_id
           WHERE tb.schema_id = SCHEMA_ID(SCHEMA_NAME()) AND t.name LIKE '_nsbak_trg_%'`
        )
        .all<{ name: string }>();
      for (const r of rows || []) {
        await driver
          .exec(`DROP TRIGGER ${dialect.quoteIdentifier(r.name)};`)
          .catch(() => {});
      }
    }
  }

  /**
   * Suppresses `_backup_journal` triggers for the duration of `fn` inside an active transaction `tx`
   * (restore, delta replay, or bulk migration).
   */
  public static async withReplaySuppressed<T>(
    tx: IDatabaseDriver,
    fn: () => Promise<T>
  ): Promise<T> {
    const dialectName = tx.dialect.name;

    if (dialectName === 'sqlite') {
      const hasState = await BackupJournalManager.tableExists(
        tx,
        BackupJournalManager.REPLAY_STATE_TABLE
      );
      if (hasState) {
        await tx.exec('UPDATE "_backup_replay_state" SET "suppressed" = 1 WHERE "id" = 1;');
      }
      try {
        return await fn();
      } finally {
        if (hasState) {
          await tx
            .exec('UPDATE "_backup_replay_state" SET "suppressed" = 0 WHERE "id" = 1;')
            .catch(() => {});
        }
      }
    }

    if (dialectName === 'postgres') {
      await tx.prepare("SELECT set_config('nodestack.backup_replay', '1', true)").get();
      try {
        return await fn();
      } finally {
        await tx
          .prepare("SELECT set_config('nodestack.backup_replay', '0', true)")
          .get()
          .catch(() => {});
      }
    }

    if (dialectName === 'mssql') {
      await tx.exec(
        "EXEC sp_set_session_context @key = N'nodestack_backup_replay', @value = 1, @read_only = 0;"
      );
      try {
        return await fn();
      } finally {
        await tx
          .exec(
            "EXEC sp_set_session_context @key = N'nodestack_backup_replay', @value = 0, @read_only = 0;"
          )
          .catch(() => {});
      }
    }

    return await fn();
  }

  /**
   * Records an interleaved `DDL` event into `_backup_journal` inside the active DDL transaction.
   * Silently skips if `_backup_journal` has not been created yet or if replay suppression is active.
   */
  public static async recordDdl(
    driver: IDatabaseDriver,
    tableName: string,
    action: BackupDdlAction,
    payload: Record<string, any>,
    inTransaction = false
  ): Promise<void> {
    if (
      !(await BackupJournalManager.tableExists(
        driver,
        BackupJournalManager.JOURNAL_TABLE,
        inTransaction
      ))
    ) {
      return;
    }
    if (await BackupJournalManager.isReplaySuppressed(driver)) {
      return;
    }
    const dialect = driver.dialect;
    await driver
      .prepare(
        `INSERT INTO ${dialect.quoteIdentifier(BackupJournalManager.JOURNAL_TABLE)} (${dialect.quoteIdentifier('ts')}, ${dialect.quoteIdentifier('op')}, ${dialect.quoteIdentifier('table_name')}, ${dialect.quoteIdentifier('pk_json')}, ${dialect.quoteIdentifier('row_json')}) VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        new Date().toISOString(),
        'DDL',
        tableName,
        JSON.stringify(action),
        JSON.stringify(payload)
      );
  }

  /**
   * Returns the current highest allocated `seq` in `_backup_journal` (including the
   * engine sequence generator high-water mark when `_backup_journal` has been trimmed to 0 rows).
   */
  public static async getMaxSeq(driver: IDatabaseDriver): Promise<number> {
    if (!(await BackupJournalManager.tableExists(driver, BackupJournalManager.JOURNAL_TABLE))) {
      return 0;
    }
    const row = await driver
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM _backup_journal')
      .get<{ max_seq: number | string }>();
    let maxSeq = Number(row?.max_seq || 0);

    const dialectName = driver.dialect.name;
    try {
      if (dialectName === 'sqlite') {
        const seqRow = await driver
          .prepare("SELECT seq FROM sqlite_sequence WHERE name = '_backup_journal'")
          .get<{ seq: number | string }>();
        maxSeq = Math.max(maxSeq, Number(seqRow?.seq || 0));
      } else if (dialectName === 'postgres') {
        const seqRow = await driver
          .prepare(
            "SELECT last_value FROM pg_sequences WHERE schemaname = current_schema() AND sequencename = '_backup_journal_seq_seq' AND last_value IS NOT NULL"
          )
          .get<{ last_value: number | string }>();
        maxSeq = Math.max(maxSeq, Number(seqRow?.last_value || 0));
      } else if (dialectName === 'mssql') {
        const seqRow = await driver
          .prepare("SELECT COALESCE(IDENT_CURRENT('[_backup_journal]'), 0) AS last_val")
          .get<{ last_val: number | string }>();
        maxSeq = Math.max(maxSeq, Number(seqRow?.last_val || 0));
      }
    } catch {
      // Fallback safely to table MAX(seq) if sequence metadata view is unavailable
    }

    return maxSeq;
  }

  /**
   * Advances the `_backup_journal` sequence counter so the next inserted journal row
   * receives `seq >= targetSeq + 1` (used after restore and `switchDatabase()` handoff).
   */
  public static async seedSequence(driver: IDatabaseDriver, targetSeq: number): Promise<void> {
    const safeTarget = Math.max(0, Math.floor(targetSeq));
    if (safeTarget <= 0) return;

    await BackupJournalManager.ensureJournalTable(driver);
    const dialectName = driver.dialect.name;

    if (dialectName === 'sqlite') {
      const existing = await driver
        .prepare("SELECT seq FROM sqlite_sequence WHERE name = '_backup_journal'")
        .get<{ seq: number }>();
      if (existing) {
        const nextVal = Math.max(Number(existing.seq || 0), safeTarget);
        await driver
          .prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = '_backup_journal'")
          .run(nextVal);
      } else {
        // Initialize sqlite_sequence atomically by inserting & deleting a synthetic row at safeTarget
        await driver
          .prepare(
            "INSERT INTO _backup_journal (seq, ts, op, table_name, pk_json, row_json) VALUES (?, ?, 'DDL', '_system', '\"seed\"', '{}')"
          )
          .run(safeTarget, new Date().toISOString());
        await driver.prepare('DELETE FROM _backup_journal WHERE seq = ?').run(safeTarget);
      }
      return;
    }

    if (dialectName === 'postgres') {
      await driver
        .prepare(
          `SELECT setval(pg_get_serial_sequence('"_backup_journal"', 'seq'), GREATEST(CAST(? AS BIGINT), COALESCE((SELECT MAX(seq) FROM "_backup_journal"), 0), 1), true)`
        )
        .get(safeTarget);
      return;
    }

    if (dialectName === 'mssql') {
      const currentMax = await BackupJournalManager.getMaxSeq(driver);
      const nextVal = Math.max(currentMax, safeTarget);
      await driver.exec(`DBCC CHECKIDENT ('[_backup_journal]', RESEED, ${nextVal});`);
    }
  }

  /**
   * Seamless `switchDatabase()` / `migrateAppScope()` handoff:
   * preserves all untrimmed pre-switch `_backup_journal` rows (with exact `seq` values)
   * and the trimmed watermark from `sourceDriver`, seeds `targetDriver`'s sequence to
   * `sourceMaxSeq`, and installs fresh journal triggers.
   */
  public static async handoffSequence(
    sourceDriver: IDatabaseDriver,
    targetDriver: IDatabaseDriver
  ): Promise<number> {
    const sourceMaxSeq = await BackupJournalManager.getMaxSeq(sourceDriver);
    const sourceTrimmedSeq = await BackupJournalManager.readTrimmedSeq(sourceDriver);

    let untrimmedRows: Array<{
      seq: number | string;
      ts: string;
      op: string;
      table_name: string;
      pk_json: string | null;
      row_json: string | null;
    }> = [];
    if (await BackupJournalManager.tableExists(sourceDriver, BackupJournalManager.JOURNAL_TABLE)) {
      untrimmedRows = await sourceDriver
        .prepare(
          'SELECT seq, ts, op, table_name, pk_json, row_json FROM _backup_journal ORDER BY seq ASC'
        )
        .all();
    }

    await BackupJournalManager.ensureJournalTable(targetDriver);
    await targetDriver.exec(
      `DELETE FROM ${targetDriver.dialect.quoteIdentifier(BackupJournalManager.JOURNAL_TABLE)}`
    );

    let maxCopiedSeq = 0;
    if (untrimmedRows.length > 0) {
      const q = (id: string) => targetDriver.dialect.quoteIdentifier(id);
      const insertSql = `INSERT INTO ${q(BackupJournalManager.JOURNAL_TABLE)} (${q('seq')}, ${q('ts')}, ${q('op')}, ${q('table_name')}, ${q('pk_json')}, ${q('row_json')}) VALUES (?, ?, ?, ?, ?, ?)`;
      await targetDriver.transaction(async (tx) => {
        const isMssql = tx.dialect.name === 'mssql';
        if (isMssql) {
          await tx.exec(`SET IDENTITY_INSERT ${q(BackupJournalManager.JOURNAL_TABLE)} ON;`);
        }
        try {
          for (const row of untrimmedRows) {
            const seqNum = Number(row.seq);
            if (!Number.isFinite(seqNum)) continue;
            await tx
              .prepare(insertSql)
              .run(seqNum, row.ts, row.op, row.table_name, row.pk_json, row.row_json);
            if (seqNum > maxCopiedSeq) {
              maxCopiedSeq = seqNum;
            }
          }
        } finally {
          if (isMssql) {
            await tx
              .exec(`SET IDENTITY_INSERT ${q(BackupJournalManager.JOURNAL_TABLE)} OFF;`)
              .catch(() => {});
          }
        }
      });
    }

    const effectiveMaxSeq = Math.max(sourceMaxSeq, maxCopiedSeq);
    if (sourceTrimmedSeq > 0) {
      await BackupJournalManager.writeTrimmedSeq(targetDriver, sourceTrimmedSeq, true);
    }
    if (effectiveMaxSeq > 0) {
      await BackupJournalManager.seedSequence(targetDriver, effectiveMaxSeq);
    }
    await BackupJournalManager.ensureTenantJournal(targetDriver);
    return effectiveMaxSeq;
  }

  /**
   * Safely trims `_backup_journal` rows strictly below the gap-safe watermark:
   * `safeTrimWatermark = pendingGapSeqs.length > 0 ? Math.min(...pendingGapSeqs) - 1 : highSeq`,
   * and persists `_params['_backup_trimmed_seq']` (replay-suppressed) so future incremental
   * parent selection never chains onto an ancestor older than the trimmed watermark.
   */
  public static async trimJournal(
    driver: IDatabaseDriver,
    highSeq: number,
    pendingGapSeqs: readonly number[]
  ): Promise<number> {
    if (!(await BackupJournalManager.tableExists(driver, BackupJournalManager.JOURNAL_TABLE))) {
      return 0;
    }
    const safeWatermark =
      pendingGapSeqs.length > 0 ? Math.min(...pendingGapSeqs) - 1 : highSeq;
    if (safeWatermark <= 0) {
      return 0;
    }
    const res = await driver
      .prepare('DELETE FROM _backup_journal WHERE seq <= ?')
      .run(safeWatermark);
    await BackupJournalManager.writeTrimmedSeq(driver, safeWatermark).catch(() => {});
    return Number(res?.changes || 0);
  }

  // --- Dialect-Specific Trigger Builders ---

  private static async installSqliteTriggers(
    driver: IDatabaseDriver,
    tableName: string,
    columns: readonly string[],
    pkCols: readonly string[],
    ignoredUpdateCols: readonly string[]
  ): Promise<void> {
    await BackupJournalManager.dropTriggersForTable(driver, tableName);

    const q = (id: string) => driver.dialect.quoteIdentifier(id);
    const safe = BackupJournalManager.sanitizeIdentifierFragment(tableName);
    const qTable = q(tableName);
    const tableLit = BackupJournalManager.escapeSqlLiteral(tableName);
    const replayGuard = `COALESCE((SELECT suppressed FROM "_backup_replay_state" WHERE id = 1), 0) = 0`;

    const newRowJson = BackupJournalManager.buildSqliteJsonObjectExpr(columns, 'NEW', q);
    const newPkJson = BackupJournalManager.buildSqlitePkExpr(pkCols, 'NEW', q);
    const oldPkJson = BackupJournalManager.buildSqlitePkExpr(pkCols, 'OLD', q);
    const tsExpr = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

    const trigInsert = `${BackupJournalManager.TRIGGER_PREFIX}i_${safe}`;
    const trigUpdate = `${BackupJournalManager.TRIGGER_PREFIX}u_${safe}`;
    const trigDelete = `${BackupJournalManager.TRIGGER_PREFIX}d_${safe}`;

    // Filter UPDATE trigger to non-telemetry columns when configured (e.g. _api_keys, _cron_schedules)
    const ignoredSet = new Set(ignoredUpdateCols.map((c) => c.toLowerCase()));
    const watchedCols =
      ignoredSet.size > 0
        ? columns.filter((c) => !ignoredSet.has(c.toLowerCase()))
        : columns;

    const updateOfClause =
      ignoredSet.size > 0 && watchedCols.length > 0
        ? ` OF ${watchedCols.map((c) => q(c)).join(', ')}`
        : '';

    const diffGuard =
      ignoredSet.size > 0 && watchedCols.length > 0
        ? ` AND (${watchedCols.map((c) => `OLD.${q(c)} IS NOT NEW.${q(c)}`).join(' OR ')})`
        : '';

    await driver.exec(`
      CREATE TRIGGER ${q(trigInsert)}
      AFTER INSERT ON ${qTable}
      WHEN ${replayGuard}
      BEGIN
        INSERT INTO "_backup_journal" ("ts", "op", "table_name", "pk_json", "row_json")
        VALUES (${tsExpr}, 'I', '${tableLit}', ${newPkJson}, ${newRowJson});
      END;

      CREATE TRIGGER ${q(trigUpdate)}
      AFTER UPDATE${updateOfClause} ON ${qTable}
      WHEN ${replayGuard}${diffGuard}
      BEGIN
        INSERT INTO "_backup_journal" ("ts", "op", "table_name", "pk_json", "row_json")
        VALUES (${tsExpr}, 'U', '${tableLit}', ${newPkJson}, ${newRowJson});
      END;

      CREATE TRIGGER ${q(trigDelete)}
      AFTER DELETE ON ${qTable}
      WHEN ${replayGuard}
      BEGIN
        INSERT INTO "_backup_journal" ("ts", "op", "table_name", "pk_json", "row_json")
        VALUES (${tsExpr}, 'D', '${tableLit}', ${oldPkJson}, NULL);
      END;
    `);
  }

  /**
   * Builds a SQLite `json_object(...)` expression, chaining `json_patch(...)` chunks
   * so tables with > 50 columns never exceed SQLite's 127-argument function limit.
   */
  private static buildSqliteJsonObjectExpr(
    columns: readonly string[],
    rowAlias: 'NEW' | 'OLD',
    quote: (id: string) => string
  ): string {
    const CHUNK_SIZE = 50;
    const chunks: string[] = [];
    for (let i = 0; i < columns.length; i += CHUNK_SIZE) {
      const slice = columns.slice(i, i + CHUNK_SIZE);
      const args = slice
        .map((c) => {
          const colRef = `${rowAlias}.${quote(c)}`;
          return `'${BackupJournalManager.escapeSqlLiteral(c)}', CASE WHEN typeof(${colRef}) = 'blob' THEN json_object('$t', 'bh', 'v', hex(${colRef})) ELSE ${colRef} END`;
        })
        .join(', ');
      chunks.push(`json_object(${args})`);
    }
    if (chunks.length === 1) return chunks[0];
    return chunks.reduce((acc, cur) => `json_patch(${acc}, ${cur})`);
  }

  private static buildSqlitePkExpr(
    pkCols: readonly string[],
    rowAlias: 'NEW' | 'OLD',
    quote: (id: string) => string
  ): string {
    if (pkCols.length === 1 && pkCols[0] === 'id') {
      return `json_quote(${rowAlias}.${quote('id')})`;
    }
    const args = pkCols
      .map((c) => `'${BackupJournalManager.escapeSqlLiteral(c)}', ${rowAlias}.${quote(c)}`)
      .join(', ');
    return `json_object(${args})`;
  }

  private static async ensurePostgresTriggerFunction(driver: IDatabaseDriver): Promise<void> {
    await driver.exec(`
      CREATE OR REPLACE FUNCTION "${BackupJournalManager.PG_TRIGGER_FN}"()
      RETURNS TRIGGER AS $$
      DECLARE
        v_pk_cols TEXT[];
        v_pk_col TEXT;
        v_pk_obj JSONB := '{}'::jsonb;
        v_pk_json TEXT;
        v_row_jsonb JSONB;
        v_old_jsonb JSONB;
        v_ignored TEXT[];
      BEGIN
        IF current_setting('nodestack.backup_replay', true) = '1' THEN
          RETURN NULL;
        END IF;

        v_pk_cols := string_to_array(TG_ARGV[0], ',');

        IF TG_OP = 'DELETE' THEN
          v_row_jsonb := to_jsonb(OLD);
        ELSE
          v_row_jsonb := to_jsonb(NEW);
        END IF;

        IF TG_OP = 'UPDATE' AND TG_NARGS > 1 AND TG_ARGV[1] <> '' THEN
          v_ignored := string_to_array(TG_ARGV[1], ',');
          v_old_jsonb := to_jsonb(OLD);
          IF (v_row_jsonb - v_ignored) = (v_old_jsonb - v_ignored) THEN
            RETURN NULL;
          END IF;
        END IF;

        IF array_length(v_pk_cols, 1) = 1 AND v_pk_cols[1] = 'id' THEN
          v_pk_json := to_json(v_row_jsonb ->> 'id')::text;
        ELSE
          FOREACH v_pk_col IN ARRAY v_pk_cols LOOP
            v_pk_obj := v_pk_obj || jsonb_build_object(v_pk_col, v_row_jsonb -> v_pk_col);
          END LOOP;
          v_pk_json := v_pk_obj::text;
        END IF;

        EXECUTE format(
          'INSERT INTO %I."_backup_journal" ("ts", "op", "table_name", "pk_json", "row_json") VALUES ($1, $2, $3, $4, $5)',
          TG_TABLE_SCHEMA
        ) USING
          to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          CASE TG_OP WHEN 'INSERT' THEN 'I' WHEN 'UPDATE' THEN 'U' ELSE 'D' END,
          TG_TABLE_NAME,
          v_pk_json,
          CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE row_to_json(NEW)::text END;

        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql;
    `);
  }

  private static async installPostgresTriggers(
    driver: IDatabaseDriver,
    tableName: string,
    pkCols: readonly string[]
  ): Promise<void> {
    await BackupJournalManager.ensurePostgresTriggerFunction(driver);
    await BackupJournalManager.dropTriggersForTable(driver, tableName);

    const q = (id: string) => driver.dialect.quoteIdentifier(id);
    const safe = BackupJournalManager.sanitizeIdentifierFragment(tableName);
    const qTable = q(tableName);
    const pkArg = BackupJournalManager.escapeSqlLiteral(pkCols.join(','));
    const ignoredCols = TableCatalog.TELEMETRY_IGNORED_UPDATE_COLUMNS[tableName] || [];
    const ignoredArg = BackupJournalManager.escapeSqlLiteral(ignoredCols.join(','));

    const trigInsert = `${BackupJournalManager.TRIGGER_PREFIX}i_${safe}`;
    const trigUpdate = `${BackupJournalManager.TRIGGER_PREFIX}u_${safe}`;
    const trigDelete = `${BackupJournalManager.TRIGGER_PREFIX}d_${safe}`;

    await driver.exec(`
      CREATE TRIGGER ${q(trigInsert)}
      AFTER INSERT ON ${qTable}
      FOR EACH ROW EXECUTE FUNCTION "${BackupJournalManager.PG_TRIGGER_FN}"('${pkArg}', '');

      CREATE TRIGGER ${q(trigUpdate)}
      AFTER UPDATE ON ${qTable}
      FOR EACH ROW EXECUTE FUNCTION "${BackupJournalManager.PG_TRIGGER_FN}"('${pkArg}', '${ignoredArg}');

      CREATE TRIGGER ${q(trigDelete)}
      AFTER DELETE ON ${qTable}
      FOR EACH ROW EXECUTE FUNCTION "${BackupJournalManager.PG_TRIGGER_FN}"('${pkArg}', '');
    `);
  }

  private static async installMssqlTriggers(
    driver: IDatabaseDriver,
    tableName: string,
    columns: readonly string[],
    pkCols: readonly string[],
    ignoredUpdateCols: readonly string[]
  ): Promise<void> {
    await BackupJournalManager.dropTriggersForTable(driver, tableName);

    const q = (id: string) => driver.dialect.quoteIdentifier(id);
    const safe = BackupJournalManager.sanitizeIdentifierFragment(tableName);
    const qTable = q(tableName);
    const tableLit = BackupJournalManager.escapeSqlLiteral(tableName);

    const trigInsert = `${BackupJournalManager.TRIGGER_PREFIX}i_${safe}`;
    const trigUpdate = `${BackupJournalManager.TRIGGER_PREFIX}u_${safe}`;
    const trigDelete = `${BackupJournalManager.TRIGGER_PREFIX}d_${safe}`;

    const pkExprInserted = BackupJournalManager.buildMssqlPkExpr(pkCols, 'i', q);
    const pkExprDeleted = BackupJournalManager.buildMssqlPkExpr(pkCols, 'd', q);

    const ignoredSet = new Set(ignoredUpdateCols.map((c) => c.toLowerCase()));
    const watchedCols =
      ignoredSet.size > 0
        ? columns.filter((c) => !ignoredSet.has(c.toLowerCase()))
        : [];
    const mssqlUpdateGuard =
      watchedCols.length > 0
        ? `IF NOT (${watchedCols.map((c) => `UPDATE(${q(c)})`).join(' OR ')}) RETURN;`
        : '';

    await driver.exec(`
      CREATE TRIGGER ${q(trigInsert)} ON ${qTable}
      AFTER INSERT AS
      BEGIN
        SET NOCOUNT ON;
        IF SESSION_CONTEXT(N'nodestack_backup_replay') = 1 RETURN;
        INSERT INTO [_backup_journal] ([ts], [op], [table_name], [pk_json], [row_json])
        SELECT CONVERT(VARCHAR(33), SYSUTCDATETIME(), 127) + 'Z', 'I', N'${tableLit}', ${pkExprInserted}, j.row_json
        FROM inserted i
        CROSS APPLY (SELECT i.* FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES) AS j(row_json);
      END;
    `);

    await driver.exec(`
      CREATE TRIGGER ${q(trigUpdate)} ON ${qTable}
      AFTER UPDATE AS
      BEGIN
        SET NOCOUNT ON;
        IF SESSION_CONTEXT(N'nodestack_backup_replay') = 1 RETURN;
        ${mssqlUpdateGuard}
        INSERT INTO [_backup_journal] ([ts], [op], [table_name], [pk_json], [row_json])
        SELECT CONVERT(VARCHAR(33), SYSUTCDATETIME(), 127) + 'Z', 'U', N'${tableLit}', ${pkExprInserted}, j.row_json
        FROM inserted i
        CROSS APPLY (SELECT i.* FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES) AS j(row_json);
      END;
    `);

    await driver.exec(`
      CREATE TRIGGER ${q(trigDelete)} ON ${qTable}
      AFTER DELETE AS
      BEGIN
        SET NOCOUNT ON;
        IF SESSION_CONTEXT(N'nodestack_backup_replay') = 1 RETURN;
        INSERT INTO [_backup_journal] ([ts], [op], [table_name], [pk_json], [row_json])
        SELECT CONVERT(VARCHAR(33), SYSUTCDATETIME(), 127) + 'Z', 'D', N'${tableLit}', ${pkExprDeleted}, NULL
        FROM deleted d;
      END;
    `);
  }

  private static buildMssqlPkExpr(
    pkCols: readonly string[],
    alias: 'i' | 'd',
    quote: (id: string) => string
  ): string {
    if (pkCols.length === 1 && pkCols[0] === 'id') {
      return `CONCAT('"', STRING_ESCAPE(CAST(${alias}.${quote('id')} AS NVARCHAR(MAX)), 'json'), '"')`;
    }
    const selectList = pkCols.map((c) => `${alias}.${quote(c)} AS ${quote(c)}`).join(', ');
    return `(SELECT ${selectList} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)`;
  }

  private static async isReplaySuppressed(driver: IDatabaseDriver): Promise<boolean> {
    const dialectName = driver.dialect.name;
    try {
      if (dialectName === 'sqlite') {
        if (!(await BackupJournalManager.tableExists(driver, BackupJournalManager.REPLAY_STATE_TABLE))) {
          return false;
        }
        const row = await driver
          .prepare('SELECT suppressed FROM _backup_replay_state WHERE id = 1')
          .get<{ suppressed: number }>();
        return Number(row?.suppressed || 0) === 1;
      }
      if (dialectName === 'postgres') {
        const row = await driver
          .prepare("SELECT current_setting('nodestack.backup_replay', true) AS v")
          .get<{ v?: string }>();
        return row?.v === '1';
      }
      if (dialectName === 'mssql') {
        const row = await driver
          .prepare("SELECT SESSION_CONTEXT(N'nodestack_backup_replay') AS v")
          .get<{ v?: any }>();
        return Number(row?.v || 0) === 1;
      }
    } catch {
      return false;
    }
    return false;
  }

  private static resolveEffectivePrimaryKeys(
    tableName: string,
    columns: readonly string[]
  ): readonly string[] {
    const colSet = new Set(columns);
    const configured = TableCatalog.getPrimaryKeys(tableName).filter((pk) => colSet.has(pk));
    return configured.length > 0 ? configured : [columns[0]];
  }

  private static sanitizeIdentifierFragment(name: string): string {
    return name.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 48);
  }

  private static escapeSqlLiteral(raw: string): string {
    return raw.replace(/'/g, "''");
  }

  private static async tableExists(
    driver: IDatabaseDriver,
    tableName: string,
    inTransaction = false
  ): Promise<boolean> {
    if (
      typeof driver.prepare !== 'function' ||
      typeof driver.dialect?.tableExistsSql !== 'function'
    ) {
      return false;
    }
    const stmt = driver.prepare(driver.dialect.tableExistsSql());
    if (!stmt || typeof stmt.get !== 'function') {
      return false;
    }
    const usePgSavepoint = inTransaction && driver.dialect.name === 'postgres';
    if (usePgSavepoint) {
      await driver.exec('SAVEPOINT nsbak_tbl_chk');
    }
    try {
      const row = await stmt.get(tableName);
      if (usePgSavepoint) {
        await driver.exec('RELEASE SAVEPOINT nsbak_tbl_chk');
      }
      return Boolean(row);
    } catch (err: any) {
      if (usePgSavepoint) {
        await driver.exec('ROLLBACK TO SAVEPOINT nsbak_tbl_chk').catch(() => {});
        await driver.exec('RELEASE SAVEPOINT nsbak_tbl_chk').catch(() => {});
        return false;
      }
      if (err?.code === '25P02') {
        throw err;
      }
      return false;
    }
  }

  private static async getTableColumnNames(
    driver: IDatabaseDriver,
    tableName: string
  ): Promise<string[]> {
    const meta = driver.dialect.getTableColumnsSql(tableName);
    const rows = meta.sql.includes('?')
      ? await driver.prepare(meta.sql).all<any>(tableName)
      : await driver.prepare(meta.sql).all<any>();
    return (rows || []).map((r) => meta.mapRow(r).name).filter(Boolean);
  }
}
