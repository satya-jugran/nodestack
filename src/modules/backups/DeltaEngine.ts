import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { ErrorCode } from '@nodestackapp/contracts';
import type { IDatabaseDriver } from '../datastore/database/drivers/IDatabaseDriver';
import { DatabaseMigrationService } from '../datastore/database/migration/DatabaseMigrationService';
import { MigrationRunner } from '../datastore/database/migrations/MigrationRunner';
import { SystemMigrations } from '../datastore/database/migrations/SystemMigrations';
import type { FtsService } from '../datastore/records/FtsService';
import { SchemaService } from '../datastore/schema/SchemaService';
import { ViewQueryValidator } from '../datastore/schema/ViewQueryValidator';
import type { SchemaField } from '../datastore/schema/models/Field';
import { AppError } from '../../kernel/errors/AppError';
import { BackupJournalManager } from './BackupJournalManager';
import { BaseEngine } from './BaseEngine';
import { TableCatalog } from './TableCatalog';
import { TupleZstdCodec, TupleZstdWriter } from './TupleZstdCodec';
import {
  BACKUP_FORMAT_VERSION,
  NODESTACK_BACKUP_SERVER_VERSION,
  type BackupPrimaryKeyValue,
  type BackupWireFrame,
  type BackupWireHeader,
} from './types';

interface RawJournalRow {
  readonly seq: number | string;
  readonly ts: string;
  readonly op: 'I' | 'U' | 'D' | 'DDL';
  readonly table_name: string;
  readonly pk_json: string | null;
  readonly row_json: string | null;
}

export interface CaptureDeltaParams {
  readonly driver: IDatabaseDriver;
  readonly scope: 'tenant' | 'system';
  readonly tenantSlug?: string;
  readonly outputFilePath: string;
  readonly timeline: number;
  readonly prevHighSeq: number;
  readonly prevPendingGapSeqs?: readonly number[];
  readonly prevPendingGapObservedAt?: Readonly<Record<string, string>>;
  readonly gapStaleCutoffMs?: number;
  readonly includeEphemeralTables?: boolean;
  readonly preferReplica?: boolean;
}

export interface CaptureDeltaResult {
  readonly header: BackupWireHeader;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly capturedGaps: number[];
  readonly pendingGapSeqs: number[];
  readonly pendingGapObservedAt?: Record<string, string>;
  readonly sha256: string;
  readonly compressedBytes: number;
  readonly frameCount: number;
  readonly rawJournalRows: number;
  readonly coalescedMutations: number;
  readonly ddlEvents: number;
  readonly tableCounts: Record<string, number>;
}

export interface DeltaChainSource {
  readonly stream: Readable;
  readonly expectedSha256?: string;
  readonly expectedFromSeq?: number;
  readonly expectedToSeq?: number;
}

export interface RestoreChainParams {
  readonly driver: IDatabaseDriver;
  readonly scope: 'tenant' | 'system';
  readonly tenantSlug?: string;
  readonly expectedTimeline: number;
  readonly baseStream: Readable;
  readonly expectedBaseSha256?: string;
  readonly deltas: readonly DeltaChainSource[];
  readonly migrationRunner?: MigrationRunner;
  readonly ftsService?: FtsService;
  readonly preserveDbConfigs?: boolean;
  readonly targetDataDir?: string;
  readonly scratchDir?: string;
  readonly onPreSystemRestore?: (driver: IDatabaseDriver) => Promise<void>;
  readonly onPostSystemRestore?: (driver: IDatabaseDriver) => Promise<void>;
}

export interface RestoreChainResult {
  readonly baseHeader: BackupWireHeader;
  readonly finalSeq: number;
  readonly appliedDeltas: number;
  readonly totalCollections: number;
  readonly totalRecords: number;
  readonly replayedMutations: number;
  readonly replayedDdl: number;
  readonly warnings: string[];
}

/**
 * Streaming Incremental Delta Capture & Base+Delta Chain Restore Engine.
 *
 * Implements:
 * - Gap-safe watermark tracking (`highSeq` + `pendingGapSeqs`) for out-of-order
 *   PostgreSQL `BIGSERIAL` and MSSQL `IDENTITY` transaction commits
 * - Per-PK coalescing within non-DDL spans to shrink high-churn deltas
 * - Upfront full-chain SHA-256 & `fromSeq`/`toSeq`/`timeline` integrity verification
 * - Replay-suppressed, FK-deferred, PostgreSQL SAVEPOINT-guarded Base + Delta restore
 *   with legacy physical column tolerance, interleaved DDL replay, and post-restore
 *   migrations, FTS rebuild, and `_backup_journal` sequence seeding.
 */
export class DeltaEngine {
  private static readonly DEFAULT_GAP_STALE_CUTOFF_MS = 30 * 60 * 1000;

  constructor(private readonly baseEngine: BaseEngine = new BaseEngine()) {}

  public async captureDelta(params: CaptureDeltaParams): Promise<CaptureDeltaResult> {
    const dialectName = params.driver.dialect.name;
    const createdAt = new Date().toISOString();
    const nowMs = Date.now();
    const gapCutoffMs = params.gapStaleCutoffMs ?? DeltaEngine.DEFAULT_GAP_STALE_CUTOFF_MS;
    const prevHighSeq = Math.max(0, Math.floor(params.prevHighSeq));
    const prevGaps = Array.from(
      new Set((params.prevPendingGapSeqs || []).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))
    ).sort((a, b) => a - b);
    const prevObservedAt = params.prevPendingGapObservedAt || {};

    await fs.promises.mkdir(path.dirname(params.outputFilePath), { recursive: true });

    let header!: BackupWireHeader;
    let toSeq = prevHighSeq;
    let capturedGaps: number[] = [];
    let nextPendingGapSeqs: number[] = [];
    let nextPendingGapObservedAt: Record<string, string> | undefined;
    let rawJournalRows = 0;
    let coalescedMutations = 0;
    let ddlEvents = 0;
    let tableCounts: Record<string, number> = {};
    let finished!: { sha256: string; compressedBytes: number; frameCount: number };

    const txOptions = {
      isolationLevel: (dialectName === 'mssql' ? 'snapshot' : 'repeatable_read') as
        | 'snapshot'
        | 'repeatable_read',
      readOnly: true,
      preferReplica: Boolean(params.preferReplica && dialectName === 'postgres'),
    };

    try {
      await params.driver.transaction(async (tx) => {
        const writer = TupleZstdWriter.toFile(params.outputFilePath);
        let attemptToSeq = prevHighSeq;
        const attemptCapturedGaps: number[] = [];
        const attemptNextGaps: number[] = [];
        const attemptObservedAt: Record<string, string> = {};
        let attemptRawRows = 0;
        let attemptMutations = 0;
        let attemptDdl = 0;
        const attemptTableCounts: Record<string, number> = {};

        try {
          let rows: RawJournalRow[] = [];
          if (await this.tableExists(tx, BackupJournalManager.JOURNAL_TABLE)) {
            if (prevGaps.length > 0) {
              const placeholders = prevGaps.map(() => '?').join(', ');
              rows = await tx
                .prepare(
                  `SELECT seq, ts, op, table_name, pk_json, row_json
                   FROM _backup_journal
                   WHERE seq > ? OR seq IN (${placeholders})
                   ORDER BY seq ASC`
                )
                .all<RawJournalRow>(prevHighSeq, ...prevGaps);
            } else {
              rows = await tx
                .prepare(
                  `SELECT seq, ts, op, table_name, pk_json, row_json
                   FROM _backup_journal
                   WHERE seq > ?
                   ORDER BY seq ASC`
                )
                .all<RawJournalRow>(prevHighSeq);
            }
          }

          attemptRawRows = rows.length;
          const visibleSeqs = new Set<number>();
          for (const r of rows) {
            const s = Number(r.seq);
            if (Number.isFinite(s)) {
              visibleSeqs.add(s);
              if (s > attemptToSeq) {
                attemptToSeq = s;
              }
            }
          }

          // 1. Classify previous pending gaps (captured vs still-pending vs expired rollback)
          for (const oldGap of prevGaps) {
            if (visibleSeqs.has(oldGap)) {
              attemptCapturedGaps.push(oldGap);
            } else {
              const firstSeenIso = prevObservedAt[String(oldGap)] || createdAt;
              const firstSeenMs = Date.parse(firstSeenIso);
              const ageMs = Number.isFinite(firstSeenMs) ? Math.max(0, nowMs - firstSeenMs) : 0;
              if (ageMs < gapCutoffMs) {
                attemptNextGaps.push(oldGap);
                attemptObservedAt[String(oldGap)] = firstSeenIso;
              }
            }
          }

          // 2. Detect newly observed holes in (prevHighSeq .. attemptToSeq)
          if (attemptToSeq > prevHighSeq && attemptToSeq - prevHighSeq <= 50_000) {
            for (let s = prevHighSeq + 1; s < attemptToSeq; s++) {
              if (!visibleSeqs.has(s)) {
                attemptNextGaps.push(s);
                attemptObservedAt[String(s)] = createdAt;
              }
            }
          }
          attemptNextGaps.sort((a, b) => a - b);

          // Load collection field maps for canonical boolean/Date normalization
          const collectionFieldMaps =
            params.scope === 'tenant'
              ? await this.loadCollectionFieldMaps(tx)
              : new Map<string, Map<string, SchemaField>>();

          const attemptHeader: BackupWireHeader = {
            v: BACKUP_FORMAT_VERSION,
            serverVersion: NODESTACK_BACKUP_SERVER_VERSION,
            kind: 'delta',
            timeline: params.timeline,
            fromSeq: prevHighSeq,
            toSeq: attemptToSeq,
            capturedGaps: attemptCapturedGaps,
            scope: params.scope,
            ...(params.tenantSlug ? { tenant: params.tenantSlug } : {}),
            dialect: dialectName,
            encryption: { mode: 'none' },
            createdAt,
          };
          await writer.writeFrame(['M', attemptHeader]);

          // 3. Coalesce DML rows per (table_name, pk_json) within non-DDL spans
          const ephemeralSet = new Set(TableCatalog.TENANT_EPHEMERAL_TABLES);
          const coalesced = this.coalesceJournalRows(
            rows,
            Boolean(params.includeEphemeralTables),
            ephemeralSet
          );

          for (const item of coalesced) {
            const seqNum = Number(item.seq);
            if (item.op === 'DDL') {
              const action = this.parseJsonSafe<string>(item.pk_json, 'update_collection');
              const payload = this.parseJsonSafe<Record<string, any>>(item.row_json, {});
              await writer.writeFrame(['DDL', seqNum, item.table_name, action, payload]);
              attemptDdl++;
              continue;
            }

            const pkVal = this.parsePrimaryKey(item.pk_json);
            if (item.op === 'D') {
              await writer.writeFrame(['D', seqNum, item.table_name, pkVal, null]);
            } else {
              const rawObj = TupleZstdCodec.decodeTypedValue(
                this.parseJsonSafe<Record<string, any>>(item.row_json, {})
              ) as Record<string, any>;
              const fieldMap = collectionFieldMaps.get(item.table_name);
              const normalizedRow: Record<string, any> = {};
              for (const [k, v] of Object.entries(rawObj)) {
                normalizedRow[k] = TableCatalog.normalizeExportValue(
                  item.table_name,
                  k,
                  v,
                  fieldMap
                );
              }
              await writer.writeFrame([item.op, seqNum, item.table_name, pkVal, normalizedRow]);
            }
            attemptMutations++;
            attemptTableCounts[item.table_name] = (attemptTableCounts[item.table_name] || 0) + 1;
          }

          finished = await writer.finish();
          header = attemptHeader;
          toSeq = attemptToSeq;
          capturedGaps = attemptCapturedGaps;
          nextPendingGapSeqs = attemptNextGaps;
          nextPendingGapObservedAt =
            attemptNextGaps.length > 0 ? attemptObservedAt : undefined;
          rawJournalRows = attemptRawRows;
          coalescedMutations = attemptMutations;
          ddlEvents = attemptDdl;
          tableCounts = attemptTableCounts;
        } catch (attemptErr: any) {
          await writer.abort(
            attemptErr instanceof Error ? attemptErr : new Error(String(attemptErr))
          );
          await fs.promises.unlink(params.outputFilePath).catch(() => {});
          throw attemptErr;
        }
      }, txOptions);

      return {
        header,
        fromSeq: prevHighSeq,
        toSeq,
        capturedGaps,
        pendingGapSeqs: nextPendingGapSeqs,
        ...(nextPendingGapObservedAt ? { pendingGapObservedAt: nextPendingGapObservedAt } : {}),
        sha256: finished.sha256,
        compressedBytes: finished.compressedBytes,
        frameCount: finished.frameCount,
        rawJournalRows,
        coalescedMutations,
        ddlEvents,
        tableCounts,
      };
    } catch (err: any) {
      await fs.promises.unlink(params.outputFilePath).catch(() => {});
      throw err;
    }
  }

  /**
   * Verifies the complete Base + Delta chain (SHA-256, `formatVersion`, `timeline`,
   * and contiguous `fromSeq`/`toSeq` linkage) BEFORE mutating the target database,
   * then restores Base and replays every Delta atomically with trigger suppression.
   */
  public async restoreChain(params: RestoreChainParams): Promise<RestoreChainResult> {
    const scratchRoot = params.scratchDir || os.tmpdir();
    await fs.promises.mkdir(scratchRoot, { recursive: true });
    const tempFiles: string[] = [];
    const warnings: string[] = [];

    try {
      // 1. Stage & verify base archive
      const baseTmp = path.join(
        scratchRoot,
        `nsbak_chain_base_${crypto.randomBytes(6).toString('hex')}.nsb.zst`
      );
      tempFiles.push(baseTmp);
      const baseDown = await TupleZstdCodec.streamToFileWithSha256(params.baseStream, baseTmp);
      if (params.expectedBaseSha256 && baseDown.sha256 !== params.expectedBaseSha256) {
        throw new AppError(
          `Base archive SHA-256 mismatch: expected ${params.expectedBaseSha256}, got ${baseDown.sha256}`,
          400,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }
      const baseHeader = await this.readHeaderFrame(baseTmp);
      if (baseHeader.kind !== 'base') {
        throw new AppError(
          `Expected base archive header, got '${baseHeader.kind}'`,
          400,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }
      if (baseHeader.v > BACKUP_FORMAT_VERSION) {
        throw new AppError(
          `Unsupported backup formatVersion ${baseHeader.v}`,
          400,
          undefined,
          ErrorCode.BACKUP_FORMAT_UNSUPPORTED
        );
      }

      // 2. Stage & verify every delta archive and contiguous sequence linkage upfront
      const stagedDeltas: Array<{ path: string; header: BackupWireHeader }> = [];
      let expectedFromSeq = Number(baseHeader.seq || 0);

      for (let i = 0; i < params.deltas.length; i++) {
        const src = params.deltas[i];
        const deltaTmp = path.join(
          scratchRoot,
          `nsbak_chain_delta_${i}_${crypto.randomBytes(6).toString('hex')}.nsb.zst`
        );
        tempFiles.push(deltaTmp);
        const down = await TupleZstdCodec.streamToFileWithSha256(src.stream, deltaTmp);
        if (src.expectedSha256 && down.sha256 !== src.expectedSha256) {
          throw new AppError(
            `Delta #${i} SHA-256 mismatch: expected ${src.expectedSha256}, got ${down.sha256}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        const deltaHeader = await this.readHeaderFrame(deltaTmp);
        if (deltaHeader.kind !== 'delta') {
          throw new AppError(
            `Delta #${i} has unexpected header kind '${deltaHeader.kind}'`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        if (deltaHeader.v > BACKUP_FORMAT_VERSION) {
          throw new AppError(
            `Unsupported delta formatVersion ${deltaHeader.v}`,
            400,
            undefined,
            ErrorCode.BACKUP_FORMAT_UNSUPPORTED
          );
        }
        if (deltaHeader.timeline !== params.expectedTimeline) {
          throw new AppError(
            `Delta #${i} timeline mismatch: expected tl${params.expectedTimeline}, got tl${deltaHeader.timeline}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        const actualFrom = Number(deltaHeader.fromSeq ?? -1);
        const actualTo = Number(deltaHeader.toSeq ?? -1);
        if (actualFrom !== expectedFromSeq) {
          throw new AppError(
            `Broken delta chain at delta #${i}: expected fromSeq=${expectedFromSeq}, got fromSeq=${actualFrom}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        if (src.expectedFromSeq !== undefined && actualFrom !== src.expectedFromSeq) {
          throw new AppError(
            `Delta #${i} manifest fromSeq mismatch: expected ${src.expectedFromSeq}, got ${actualFrom}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        if (src.expectedToSeq !== undefined && actualTo !== src.expectedToSeq) {
          throw new AppError(
            `Delta #${i} manifest toSeq mismatch: expected ${src.expectedToSeq}, got ${actualTo}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        expectedFromSeq = actualTo;
        stagedDeltas.push({ path: deltaTmp, header: deltaHeader });
      }

      // 3. Restore base archive (skipping post-restore migrations/FTS/triggers until deltas finish)
      const baseRes = await this.baseEngine.restoreBase({
        driver: params.driver,
        scope: params.scope,
        tenantSlug: params.tenantSlug,
        archiveStream: fs.createReadStream(baseTmp),
        expectedSha256: baseDown.sha256,
        migrationRunner: params.migrationRunner,
        ftsService: params.ftsService,
        preserveDbConfigs: params.preserveDbConfigs,
        targetDataDir: params.targetDataDir,
        scratchDir: scratchRoot,
        skipPostRestoreHooks: true,
        onPreSystemRestore: params.onPreSystemRestore,
      });
      warnings.push(...baseRes.warnings);

      const droppedCollections = new Set<string>(baseRes.droppedDynamicCollections);
      let replayedMutations = 0;
      let replayedDdl = 0;

      // 4. Replay every staged delta atomically with FK deferral + trigger suppression
      const isSqlite = params.driver.dialect.name === 'sqlite';
      if (isSqlite) {
        await params.driver.exec('PRAGMA foreign_keys = OFF;');
      }

      try {
        await params.driver.transaction(async (tx) => {
          await BackupJournalManager.withReplaySuppressed(tx, async () => {
            const dialect = tx.dialect;
            const tableColumnsCache = new Map<string, Map<string, string>>();
            let fieldMapsCache =
              params.scope === 'tenant'
                ? await this.loadCollectionFieldMaps(tx)
                : new Map<string, Map<string, SchemaField>>();
            let ddlSavepointSeq = 0;

            const getTargetColMap = async (tableName: string): Promise<Map<string, string> | null> => {
              const cached = tableColumnsCache.get(tableName);
              if (cached) return cached;
              if (!(await this.tableExists(tx, tableName))) return null;
              const cols = await this.getTableColumnNames(tx, tableName);
              const map = new Map<string, string>();
              for (const c of cols) {
                map.set(c.toLowerCase(), c);
              }
              tableColumnsCache.set(tableName, map);
              return map;
            };

            for (const staged of stagedDeltas) {
              for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(staged.path))) {
                if (frame[0] === 'M') continue;

                if (frame[0] === 'DDL') {
                  const tableName = frame[2];
                  const action = frame[3];
                  const payload = frame[4] || {};
                  ddlSavepointSeq++;
                  await this.applyDdlFrame(
                    tx,
                    tableName,
                    action,
                    payload,
                    ddlSavepointSeq,
                    tableColumnsCache,
                    droppedCollections,
                    warnings
                  );
                  if (params.scope === 'tenant') {
                    fieldMapsCache = await this.loadCollectionFieldMaps(tx);
                  }
                  replayedDdl++;
                  continue;
                }

                if (frame[0] === 'D') {
                  const tableName = frame[2];
                  const pkVal = frame[3];
                  if (TableCatalog.isAlwaysExcluded(tableName)) continue;
                  const targetColMap = await getTargetColMap(tableName);
                  if (!targetColMap) continue;
                  await this.applyDeleteFrame(tx, tableName, pkVal, targetColMap);
                  replayedMutations++;
                  continue;
                }

                if (frame[0] === 'I' || frame[0] === 'U') {
                  const tableName = frame[2];
                  const rowObj = frame[4];
                  if (!rowObj || TableCatalog.isAlwaysExcluded(tableName)) continue;
                  const targetColMap = await getTargetColMap(tableName);
                  if (!targetColMap) continue;

                  await this.applyUpsertFrame(
                    tx,
                    tableName,
                    rowObj,
                    targetColMap,
                    fieldMapsCache.get(tableName)
                  );
                  if (tableName === '_collections' && params.scope === 'tenant') {
                    fieldMapsCache = await this.loadCollectionFieldMaps(tx);
                  }
                  replayedMutations++;
                }
              }
            }

            // Re-sync SQL views topologically from the final _collections state after all deltas
            if (params.scope === 'tenant' && (await this.tableExists(tx, '_collections'))) {
              const allCols = await tx.prepare('SELECT * FROM _collections').all<any>();
              const viewCols = (allCols || [])
                .filter((c: any) => c.type === 'view')
                .map((c: any) => ({
                  name: String(c.name),
                  options: this.parseJsonSafe<Record<string, any>>(c.options, {}),
                }));

              if (viewCols.length > 0) {
                const sorted = SchemaService.sortViewsTopologically(viewCols as any, dialect.name);
                await DatabaseMigrationService.dropViewsInReverseOrder(tx, sorted, dialect);
                const authCols = new Set(['_users']);
                let viewSpSeq = 0;
                for (const v of sorted) {
                  const rawSql = ViewQueryValidator.resolveViewQuery(v.options, dialect.name);
                  if (!rawSql || !rawSql.trim()) {
                    warnings.push(
                      `View '${v.name}' has no SQL query defined for target dialect '${dialect.name}'; skipped physical view creation.`
                    );
                    continue;
                  }
                  viewSpSeq++;
                  try {
                    await DatabaseMigrationService.withPostgresSavepoint(
                      tx,
                      `nsbak_delta_view_${viewSpSeq}`,
                      async () => {
                        const validatedSql = ViewQueryValidator.validate(
                          rawSql,
                          dialect.name,
                          v.name,
                          authCols
                        );
                        await tx.exec(dialect.dropViewIfExists(v.name));
                        await tx.exec(dialect.createViewSql(v.name, validatedSql));
                      },
                      dialect.name
                    );
                  } catch (viewErr: any) {
                    warnings.push(
                      `Could not recreate SQL view '${v.name}' on '${dialect.name}': ${viewErr?.message || viewErr}`
                    );
                  }
                }
              }
            }

            // Clear stale runtime worker/cron/flow leases after final delta state
            if (params.scope === 'tenant') {
              if (await this.tableExists(tx, '_cron_schedules')) {
                await tx.exec(
                  'UPDATE _cron_schedules SET leaseOwner = NULL, leaseExpiresAt = NULL, claimToken = NULL'
                );
              }
              if (await this.tableExists(tx, '_queue_messages')) {
                await tx.exec(
                  "UPDATE _queue_messages SET status = 'queued', claimedBy = NULL, claimToken = NULL, leaseExpiresAt = NULL WHERE status = 'processing'"
                );
              }
              if (await this.tableExists(tx, '_flow_executions')) {
                await tx.exec(
                  "UPDATE _flow_executions SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END, claimToken = NULL WHERE status IN ('running', 'queued') AND (status = 'running' OR claimToken IS NOT NULL)"
                );
              }
            }

            if (
              params.scope === 'system' &&
              !params.preserveDbConfigs &&
              (await this.tableExists(tx, '_db_configs'))
            ) {
              const activeRows = await tx
                .prepare('SELECT id FROM _db_configs WHERE is_active = 1')
                .all<{ id: string }>();
              if (activeRows.length > 0) {
                await tx.exec('UPDATE _db_configs SET is_active = 0');
                warnings.push(
                  `Deactivated ${activeRows.length} restored _db_configs binding(s) for Cold Host DR safety.`
                );
              }
            }
          });
        });
      } finally {
        if (isSqlite) {
          await params.driver.exec('PRAGMA foreign_keys = ON;');
        }
      }

      // 5. Post-restore migrations, orphan _fts_* cleanup, FTS rebuild & journal sequence seeding
      let finalCollectionCount = baseRes.totalCollections;
      if (params.scope === 'tenant') {
        if (params.migrationRunner) {
          await params.migrationRunner.run(params.driver, params.tenantSlug || 'default');
        } else {
          await SystemMigrations.run(params.driver);
        }

        const restoredCols = await this.loadRestoredCollections(params.driver);
        finalCollectionCount = restoredCols.length;
        const activeColNames = new Set(restoredCols.map((c: any) => String(c.name)));
        for (const droppedName of droppedCollections) {
          if (!activeColNames.has(droppedName)) {
            if (params.ftsService) {
              await params.ftsService.dropCollectionFts(droppedName).catch(() => {});
            } else if (isSqlite) {
              await params.driver
                .exec(`DROP TABLE IF EXISTS ${params.driver.dialect.quoteIdentifier(`_fts_${droppedName}`)}`)
                .catch(() => {});
            }
          }
        }
        if (params.ftsService) {
          await params.ftsService.syncAll(restoredCols);
        }

        await BackupJournalManager.seedSequence(params.driver, expectedFromSeq);
        await BackupJournalManager.writeTrimmedSeq(params.driver, expectedFromSeq, true);
        await BackupJournalManager.ensureTenantJournal(params.driver);
      } else {
        if (params.onPostSystemRestore) {
          await params.onPostSystemRestore(params.driver);
        }
        await BackupJournalManager.seedSequence(params.driver, expectedFromSeq);
        await BackupJournalManager.writeTrimmedSeq(params.driver, expectedFromSeq, true);
        await BackupJournalManager.ensureSystemJournal(params.driver);
      }

      return {
        baseHeader,
        finalSeq: expectedFromSeq,
        appliedDeltas: stagedDeltas.length,
        totalCollections: finalCollectionCount,
        totalRecords: baseRes.totalRecords + replayedMutations,
        replayedMutations,
        replayedDdl,
        warnings,
      };
    } finally {
      for (const f of tempFiles) {
        await fs.promises.unlink(f).catch(() => {});
      }
    }
  }

  /**
   * Coalesces consecutive DML journal rows by `(table_name, pk_json)` within each
   * non-DDL span while preserving exact ordering across `DDL` boundaries.
   */
  private coalesceJournalRows(
    rows: readonly RawJournalRow[],
    includeEphemeralTables: boolean,
    ephemeralSet: ReadonlySet<string>
  ): RawJournalRow[] {
    const output: RawJournalRow[] = [];
    let spanMap = new Map<string, RawJournalRow>();

    const flushSpan = () => {
      if (spanMap.size === 0) return;
      const entries = Array.from(spanMap.values()).sort((a, b) => Number(a.seq) - Number(b.seq));
      output.push(...entries);
      spanMap = new Map();
    };

    for (const row of rows) {
      if (TableCatalog.isAlwaysExcluded(row.table_name)) continue;
      if (!includeEphemeralTables && ephemeralSet.has(row.table_name)) continue;

      if (row.op === 'DDL') {
        flushSpan();
        output.push(row);
        continue;
      }

      if (row.table_name === '_queue_messages' && row.row_json) {
        const parsed = this.parseJsonSafe<Record<string, any>>(row.row_json, {});
        if (typeof parsed.queue === 'string' && parsed.queue.startsWith('_system:backup')) {
          continue;
        }
      }

      const key = `${row.table_name}\0${row.pk_json || ''}`;
      const prev = spanMap.get(key);
      if (!prev) {
        spanMap.set(key, row);
      } else if (row.op === 'D') {
        spanMap.set(key, row);
      } else if (prev.op === 'I' && row.op === 'U') {
        spanMap.set(key, { ...row, op: 'I' });
      } else {
        spanMap.set(key, row);
      }
    }

    flushSpan();
    return output;
  }

  private async applyUpsertFrame(
    tx: IDatabaseDriver,
    tableName: string,
    rowObj: Record<string, any>,
    targetColMap: ReadonlyMap<string, string>,
    fieldMap?: ReadonlyMap<string, SchemaField>
  ): Promise<void> {
    const dialect = tx.dialect;
    const insertCols: string[] = [];
    const values: any[] = [];

    for (const [srcCol, rawVal] of Object.entries(rowObj)) {
      const targetCol = targetColMap.get(srcCol.toLowerCase());
      if (!targetCol) continue; // Legacy physical column tolerance
      insertCols.push(targetCol);
      values.push(
        TableCatalog.coerceValueForDialect(tableName, targetCol, rawVal, dialect.name, fieldMap)
      );
    }

    if (insertCols.length === 0) return;

    const pkCols = TableCatalog.getPrimaryKeys(tableName)
      .map((pk) => targetColMap.get(pk.toLowerCase()))
      .filter((c): c is string => Boolean(c));
    const effectivePk = pkCols.length > 0 ? pkCols : [insertCols[0]];
    const pkSet = new Set(effectivePk);
    const updateCols = insertCols.filter((c) => !pkSet.has(c));

    const sql = dialect.upsertSql(tableName, insertCols, effectivePk, updateCols);
    await tx.prepare(sql).run(...values);
  }

  private async applyDeleteFrame(
    tx: IDatabaseDriver,
    tableName: string,
    pkVal: BackupPrimaryKeyValue,
    targetColMap: ReadonlyMap<string, string>
  ): Promise<void> {
    const dialect = tx.dialect;
    const whereClauses: string[] = [];
    const params: any[] = [];

    if (typeof pkVal === 'string') {
      const pkCol = targetColMap.get('id') || TableCatalog.getPrimaryKeys(tableName)[0];
      whereClauses.push(`${dialect.quoteIdentifier(pkCol)} = ?`);
      params.push(pkVal);
    } else if (pkVal && typeof pkVal === 'object') {
      for (const [k, v] of Object.entries(pkVal)) {
        const matched = targetColMap.get(k.toLowerCase()) || k;
        whereClauses.push(`${dialect.quoteIdentifier(matched)} = ?`);
        params.push(v);
      }
    }

    if (whereClauses.length === 0) return;
    await tx
      .prepare(
        `DELETE FROM ${dialect.quoteIdentifier(tableName)} WHERE ${whereClauses.join(' AND ')}`
      )
      .run(...params);
  }

  private async applyDdlFrame(
    tx: IDatabaseDriver,
    tableName: string,
    action: string,
    payload: Record<string, any>,
    spSeq: number,
    tableColumnsCache: Map<string, Map<string, string>>,
    droppedCollections: Set<string>,
    warnings: string[]
  ): Promise<void> {
    const dialect = tx.dialect;

    if (action === 'create_view' || action === 'update_view' || action === 'delete_view') {
      if (action === 'delete_view') {
        await DatabaseMigrationService.withPostgresSavepoint(
          tx,
          `nsbak_ddl_vdrop_${spSeq}`,
          async () => {
            await tx.exec(dialect.dropViewIfExists(tableName, dialect.name === 'postgres'));
          },
          dialect.name
        ).catch(() => {});
      }
      return;
    }

    if (action === 'delete_collection') {
      const target = String(payload.name || tableName);
      if (TableCatalog.BUILTIN_TENANT_TABLES.has(target) || TableCatalog.isAlwaysExcluded(target)) {
        return;
      }
      await DatabaseMigrationService.withPostgresSavepoint(
        tx,
        `nsbak_ddl_drop_${spSeq}`,
        async () => {
          await tx.exec(dialect.dropTableIfExists(target, dialect.name === 'postgres'));
        },
        dialect.name
      ).catch(() => {});
      tableColumnsCache.delete(target);
      droppedCollections.add(target);
      return;
    }

    if (action === 'rename_collection') {
      const oldName = String(payload.oldName || '');
      const newName = String(payload.newName || tableName);
      if (
        oldName &&
        newName &&
        oldName !== newName &&
        (await this.tableExists(tx, oldName)) &&
        !(await this.tableExists(tx, newName))
      ) {
        await tx.exec(dialect.renameTableSql(oldName, newName));
        tableColumnsCache.delete(oldName);
        tableColumnsCache.delete(newName);
        droppedCollections.add(oldName);
      }
    }

    if (
      action === 'create_collection' ||
      action === 'update_collection' ||
      action === 'rename_collection'
    ) {
      const target = String(payload.newName || tableName);
      if (TableCatalog.BUILTIN_TENANT_TABLES.has(target) || TableCatalog.isAlwaysExcluded(target)) {
        return;
      }
      const schema: SchemaField[] = Array.isArray(payload.schema) ? payload.schema : [];
      if (!(await this.tableExists(tx, target))) {
        await this.createCollectionTable(tx, target, schema);
      } else {
        const existingCols = new Set(
          (await this.getTableColumnNames(tx, target)).map((c) => c.toLowerCase())
        );
        let colIdx = 0;
        for (const field of schema) {
          if (!field?.name || existingCols.has(field.name.toLowerCase())) continue;
          colIdx++;
          const colDef = this.buildColumnDef(dialect, field);
          try {
            await DatabaseMigrationService.withPostgresSavepoint(
              tx,
              `nsbak_ddl_col_${spSeq}_${colIdx}`,
              async () => {
                await tx.exec(dialect.addColumnSql(target, colDef));
              },
              dialect.name
            );
          } catch (err: any) {
            warnings.push(
              `Skipped ADD COLUMN '${target}.${field.name}' during delta DDL replay: ${err?.message || err}`
            );
          }
        }
      }
      tableColumnsCache.delete(target);

      const indexes: string[] = Array.isArray(payload.indexes) ? payload.indexes : [];
      let idxSeq = 0;
      for (const rawIdx of indexes) {
        if (typeof rawIdx !== 'string' || !rawIdx.trim()) continue;
        idxSeq++;
        try {
          await DatabaseMigrationService.withPostgresSavepoint(
            tx,
            `nsbak_ddl_idx_${spSeq}_${idxSeq}`,
            async () => {
              await this.createCollectionIndex(tx, target, rawIdx);
            },
            dialect.name
          );
        } catch (idxErr: any) {
          warnings.push(
            `Skipped index on '${target}' during delta DDL replay: ${idxErr?.message || idxErr}`
          );
        }
      }
    }
  }

  private async readHeaderFrame(archivePath: string): Promise<BackupWireHeader> {
    for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(archivePath), {
      limit: 1,
    })) {
      if (frame[0] === 'M') {
        return frame[1];
      }
    }
    throw new AppError(
      'Backup archive is missing its metadata header frame',
      400,
      undefined,
      ErrorCode.BACKUP_CHAIN_BROKEN
    );
  }

  private parsePrimaryKey(pkJson: string | null): BackupPrimaryKeyValue {
    if (!pkJson) return '';
    try {
      const parsed = JSON.parse(pkJson);
      if (typeof parsed === 'string') return parsed;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          out[k] = v === null || v === undefined ? '' : String(v);
        }
        return out;
      }
      return String(parsed);
    } catch {
      return pkJson;
    }
  }

  private parseJsonSafe<T>(raw: unknown, fallback: T): T {
    if (raw === null || raw === undefined) return fallback;
    if (typeof raw !== 'string') return raw as T;
    if (!raw.trim()) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private buildColumnDef(dialect: IDatabaseDriver['dialect'], field: SchemaField): string {
    const sqlType = dialect.mapFieldType(field.type, { isUnique: field.unique });
    let def = `${dialect.quoteIdentifier(field.name)} ${sqlType}`;
    if (field.required) {
      const defaultVal =
        field.type === 'number'
          ? '0'
          : field.type === 'bool'
            ? dialect.booleanLiteral(false)
            : field.type === 'json'
              ? "'{}'"
              : "''";
      def += ` NOT NULL DEFAULT ${defaultVal}`;
    }
    if (field.unique) {
      def += ' UNIQUE';
    }
    return def;
  }

  private async createCollectionTable(
    tx: IDatabaseDriver,
    tableName: string,
    schema: readonly SchemaField[]
  ): Promise<void> {
    const dialect = tx.dialect;
    const pkType = dialect.mapFieldType('text', { isPrimaryKey: true });
    const dateType = dialect.mapFieldType('date');
    const columns: string[] = [`${dialect.quoteIdentifier('id')} ${pkType} PRIMARY KEY`];
    for (const field of schema) {
      if (['id', 'created', 'updated'].includes(field.name)) continue;
      columns.push(this.buildColumnDef(dialect, field));
    }
    columns.push(`${dialect.quoteIdentifier('created')} ${dateType} NOT NULL`);
    columns.push(`${dialect.quoteIdentifier('updated')} ${dateType} NOT NULL`);
    await tx.exec(dialect.createTableIfNotExists(tableName, columns.join(', ')));
  }

  private async createCollectionIndex(
    tx: IDatabaseDriver,
    colName: string,
    rawIndexDef: string
  ): Promise<void> {
    const trimmed = rawIndexDef.trim();
    if (!trimmed) return;
    const dialect = tx.dialect;
    if (/^CREATE\s+(UNIQUE\s+)?INDEX/i.test(trimmed)) {
      let sql = trimmed;
      if (dialect.name === 'sqlite' || dialect.name === 'postgres') {
        if (!sql.toUpperCase().includes('IF NOT EXISTS')) {
          sql = sql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+/i, 'CREATE $1INDEX IF NOT EXISTS ');
        }
      }
      await tx.exec(sql);
      return;
    }
    const cols = trimmed
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    if (cols.length === 0) return;
    const indexName = `idx_${colName}_${cols.join('_').replace(/[^a-zA-Z0-9_]/g, '')}`.slice(0, 60);
    const quotedCols = cols.map((c) => dialect.quoteIdentifier(c)).join(', ');
    const quotedTable = dialect.quoteIdentifier(colName);
    if (dialect.name === 'mssql') {
      await tx.exec(`
        IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = '${indexName}')
        CREATE INDEX ${dialect.quoteIdentifier(indexName)} ON ${quotedTable} (${quotedCols})
      `);
    } else {
      await tx.exec(
        `CREATE INDEX IF NOT EXISTS ${dialect.quoteIdentifier(indexName)} ON ${quotedTable} (${quotedCols})`
      );
    }
  }

  private async loadCollectionFieldMaps(
    tx: IDatabaseDriver
  ): Promise<Map<string, Map<string, SchemaField>>> {
    const result = new Map<string, Map<string, SchemaField>>();
    if (!(await this.tableExists(tx, '_collections'))) return result;
    const rows = await tx.prepare('SELECT name, schema FROM _collections').all<any>();
    for (const r of rows || []) {
      const fields = this.parseJsonSafe<SchemaField[]>(r.schema, []);
      const fMap = new Map<string, SchemaField>();
      for (const f of fields) {
        if (!f?.name) continue;
        fMap.set(f.name, f);
        fMap.set(f.name.toLowerCase(), f);
      }
      result.set(String(r.name), fMap);
    }
    return result;
  }

  private async loadRestoredCollections(driver: IDatabaseDriver): Promise<any[]> {
    if (!(await this.tableExists(driver, '_collections'))) return [];
    const rows = await driver.prepare('SELECT * FROM _collections').all<any>();
    return (rows || []).map((r) => ({
      ...r,
      system: Boolean(r.system && r.system !== 0),
      rlsEnabled: Boolean(r.rlsEnabled && r.rlsEnabled !== 0),
      schema: this.parseJsonSafe(r.schema, []),
      indexes: this.parseJsonSafe(r.indexes, []),
      options: this.parseJsonSafe(r.options, {}),
    }));
  }

  private async tableExists(driver: IDatabaseDriver, tableName: string): Promise<boolean> {
    try {
      const row = await driver.prepare(driver.dialect.tableExistsSql()).get(tableName);
      return Boolean(row);
    } catch (err: any) {
      if (err?.code === '25P02') {
        throw err;
      }
      return false;
    }
  }

  private async getTableColumnNames(driver: IDatabaseDriver, tableName: string): Promise<string[]> {
    const meta = driver.dialect.getTableColumnsSql(tableName);
    const rows = meta.sql.includes('?')
      ? await driver.prepare(meta.sql).all<any>(tableName)
      : await driver.prepare(meta.sql).all<any>();
    return (rows || []).map((r) => meta.mapRow(r).name).filter(Boolean);
  }
}
