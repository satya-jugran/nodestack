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
import { FieldPiiClassifier, type SchemaField } from '../datastore/schema/models/Field';
import { AppError } from '../../kernel/errors/AppError';
import { BackupJournalManager } from './BackupJournalManager';
import { TableCatalog } from './TableCatalog';
import { TupleZstdCodec, TupleZstdWriter } from './TupleZstdCodec';
import {
  BACKUP_FORMAT_VERSION,
  NODESTACK_BACKUP_SERVER_VERSION,
  type BackupSchemaFramePayload,
  type BackupViewFramePayload,
  type BackupWireHeader,
} from './types';

export interface CaptureBaseParams {
  readonly driver: IDatabaseDriver;
  readonly scope: 'tenant' | 'system';
  readonly tenantSlug?: string;
  readonly outputFilePath: string;
  readonly timeline: number;
  readonly includeEphemeralTables?: boolean;
  readonly preferReplica?: boolean;
  readonly chunkSize?: number;
}

export interface CaptureBaseResult {
  readonly header: BackupWireHeader;
  readonly highSeq: number;
  readonly pendingGapSeqs: number[];
  readonly pendingGapObservedAt?: Record<string, string>;
  readonly sha256: string;
  readonly compressedBytes: number;
  readonly frameCount: number;
  readonly totalCollections: number;
  readonly totalRecords: number;
  readonly tableCounts: Record<string, number>;
}

export interface RestoreBaseParams {
  readonly driver: IDatabaseDriver;
  readonly scope: 'tenant' | 'system';
  readonly tenantSlug?: string;
  readonly archiveStream: Readable;
  readonly expectedSha256?: string;
  readonly migrationRunner?: MigrationRunner;
  readonly ftsService?: FtsService;
  readonly preserveDbConfigs?: boolean;
  readonly targetDataDir?: string;
  readonly scratchDir?: string;
  readonly skipPostRestoreHooks?: boolean;
  readonly onPreSystemRestore?: (driver: IDatabaseDriver) => Promise<void>;
  readonly onPostSystemRestore?: (driver: IDatabaseDriver) => Promise<void>;
}

export interface RestoreBaseResult {
  readonly header: BackupWireHeader;
  readonly totalCollections: number;
  readonly totalRecords: number;
  readonly tableCounts: Record<string, number>;
  readonly droppedDynamicCollections: string[];
  readonly warnings: string[];
}

/**
 * Dialect-agnostic Streaming Base (L0) Capture & Restore Engine across
 * SQLite (`node:sqlite`), PostgreSQL, and Microsoft SQL Server (MSSQL).
 */
export class BaseEngine {
  private static readonly DEFAULT_CHUNK_SIZE = 1000;

  public async captureBase(params: CaptureBaseParams): Promise<CaptureBaseResult> {
    const dialectName = params.driver.dialect.name;
    const chunkSize = Math.max(100, params.chunkSize ?? BaseEngine.DEFAULT_CHUNK_SIZE);
    const createdAt = new Date().toISOString();

    await fs.promises.mkdir(path.dirname(params.outputFilePath), { recursive: true });

    let header!: BackupWireHeader;
    let highSeq = 0;
    let pendingGapSeqs: number[] = [];
    let pendingGapObservedAt: Record<string, string> | undefined;
    let totalCollections = 0;
    let totalRecords = 0;
    let tableCounts: Record<string, number> = {};
    let finished!: { sha256: string; compressedBytes: number; frameCount: number };

    try {
      const txOptions = {
        isolationLevel: (dialectName === 'mssql' ? 'snapshot' : 'repeatable_read') as
          | 'snapshot'
          | 'repeatable_read',
        readOnly: true,
        preferReplica: Boolean(params.preferReplica && dialectName === 'postgres'),
      };

      await params.driver.transaction(async (tx) => {
        // Initialize a fresh writer and fresh counters per transaction attempt so
        // PostgreSQL replica failover (SQLSTATE 40001 -> primary retry) never appends
        // duplicate frames into the same .nsb.zst file.
        const writer = TupleZstdWriter.toFile(params.outputFilePath);
        let attemptHighSeq = 0;
        let attemptPendingGapSeqs: number[] = [];
        let attemptGapObservedAt: Record<string, string> | undefined;
        let attemptTotalCollections = 0;
        let attemptTotalRecords = 0;
        const attemptTableCounts: Record<string, number> = {};
        let attemptHeader!: BackupWireHeader;

        try {
          // Capture current _backup_journal high watermark and any visible sequence holes
          // (in-flight PG BIGSERIAL / MSSQL IDENTITY transactions not yet visible in this snapshot)
          if (await this.tableExists(tx, '_backup_journal')) {
            const trimmedSeq = await BackupJournalManager.readTrimmedSeq(tx);
            const seqRows = await tx
              .prepare('SELECT seq FROM _backup_journal ORDER BY seq ASC')
              .all<{ seq: number | string }>();
            if (seqRows && seqRows.length > 0) {
              const seqNums = seqRows.map((r) => Number(r.seq)).filter((n) => Number.isFinite(n));
              if (seqNums.length > 0) {
                attemptHighSeq = Math.max(trimmedSeq, seqNums[seqNums.length - 1]);
                const visibleSet = new Set(seqNums);
                const scanStart = Math.max(1, trimmedSeq + 1);
                if (attemptHighSeq >= scanStart && attemptHighSeq - scanStart <= 50_000) {
                  for (let s = scanStart; s < attemptHighSeq; s++) {
                    if (!visibleSet.has(s)) {
                      attemptPendingGapSeqs.push(s);
                    }
                  }
                }
                if (attemptPendingGapSeqs.length > 0) {
                  attemptGapObservedAt = {};
                  for (const g of attemptPendingGapSeqs) {
                    attemptGapObservedAt[String(g)] = createdAt;
                  }
                }
              }
            } else if (trimmedSeq > 0) {
              attemptHighSeq = trimmedSeq;
            }
          }

          attemptHeader = {
            v: BACKUP_FORMAT_VERSION,
            serverVersion: NODESTACK_BACKUP_SERVER_VERSION,
            kind: 'base',
            timeline: params.timeline,
            seq: attemptHighSeq,
            scope: params.scope,
            ...(params.tenantSlug ? { tenant: params.tenantSlug } : {}),
            dialect: dialectName,
            encryption: { mode: 'none' },
            createdAt,
          };
          await writer.writeFrame(['M', attemptHeader]);

          if (params.scope === 'system') {
            for (const table of TableCatalog.SYSTEM_TRACKED_TABLES) {
              if (!(await this.tableExists(tx, table))) continue;
              const count = await this.exportTable(tx, writer, table, chunkSize);
              attemptTableCounts[table] = count;
              attemptTotalRecords += count;
            }
          } else {
            // Tenant Scope
            const collectionFieldMaps = new Map<string, Map<string, SchemaField>>();
            const dynamicBaseTables: string[] = [];

            if (await this.tableExists(tx, '_collections')) {
              const rawCols = await tx
                .prepare('SELECT * FROM _collections ORDER BY created ASC, id ASC')
                .all<any>();

              for (const col of rawCols) {
                const parsedSchema = this.parseJsonArray<SchemaField>(col.schema);
                const parsedIndexes = this.parseJsonArray<string>(col.indexes);
                const parsedOptions = this.parseJsonObject(col.options);
                const enrichedSchema: SchemaField[] = parsedSchema.map((f) => ({
                  ...f,
                  isPII: FieldPiiClassifier.isPII(f, col.name),
                }));

                const fMap = new Map<string, SchemaField>();
                for (const f of enrichedSchema) {
                  fMap.set(f.name, f);
                  fMap.set(f.name.toLowerCase(), f);
                }
                collectionFieldMaps.set(col.name, fMap);

                if (col.type === 'view') {
                  const viewPayload: BackupViewFramePayload = {
                    id: String(col.id),
                    displayName: col.displayName ?? col.name,
                    rlsEnabled: Boolean(col.rlsEnabled && col.rlsEnabled !== 0),
                    schema: enrichedSchema,
                    options: parsedOptions,
                  };
                  await writer.writeFrame(['V', col.name, viewPayload]);
                } else {
                  const schemaPayload: BackupSchemaFramePayload = {
                    id: String(col.id),
                    displayName: col.displayName ?? col.name,
                    type: 'base',
                    system: Boolean(col.system && col.system !== 0),
                    pk: TableCatalog.getPrimaryKeys(col.name),
                    rlsEnabled: Boolean(col.rlsEnabled && col.rlsEnabled !== 0),
                    schema: enrichedSchema,
                    indexes: parsedIndexes,
                    options: parsedOptions,
                  };
                  await writer.writeFrame(['S', col.name, schemaPayload]);
                  if (!TableCatalog.BUILTIN_TENANT_TABLES.has(col.name) && !TableCatalog.isAlwaysExcluded(col.name)) {
                    dynamicBaseTables.push(col.name);
                  }
                }
                attemptTotalCollections++;
              }
            }

            // Export tracked system tables
            for (const table of TableCatalog.TENANT_TRACKED_SYSTEM_TABLES) {
              if (TableCatalog.isAlwaysExcluded(table)) continue;
              if (!(await this.tableExists(tx, table))) continue;
              const count = await this.exportTable(
                tx,
                writer,
                table,
                chunkSize,
                collectionFieldMaps.get(table)
              );
              attemptTableCounts[table] = count;
              attemptTotalRecords += count;
            }

            // Export user + plugin dynamic base collection tables
            for (const table of dynamicBaseTables) {
              if (TableCatalog.isAlwaysExcluded(table)) continue;
              if (!(await this.tableExists(tx, table))) continue;
              const count = await this.exportTable(
                tx,
                writer,
                table,
                chunkSize,
                collectionFieldMaps.get(table)
              );
              attemptTableCounts[table] = count;
              attemptTotalRecords += count;
            }

            // Optional ephemeral tables (excluding active _system:backup* queue rows)
            if (params.includeEphemeralTables) {
              for (const table of TableCatalog.TENANT_EPHEMERAL_TABLES) {
                if (!(await this.tableExists(tx, table))) continue;
                const whereClause =
                  table === '_queue_messages'
                    ? `${tx.dialect.quoteIdentifier('queue')} NOT LIKE '_system:backup%'`
                    : undefined;
                const count = await this.exportTable(tx, writer, table, chunkSize, undefined, whereClause);
                attemptTableCounts[table] = count;
                attemptTotalRecords += count;
              }
            }
          }

          finished = await writer.finish();
          header = attemptHeader;
          highSeq = attemptHighSeq;
          pendingGapSeqs = attemptPendingGapSeqs;
          pendingGapObservedAt = attemptGapObservedAt;
          totalCollections = attemptTotalCollections;
          totalRecords = attemptTotalRecords;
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
        highSeq,
        pendingGapSeqs,
        ...(pendingGapObservedAt ? { pendingGapObservedAt } : {}),
        sha256: finished.sha256,
        compressedBytes: finished.compressedBytes,
        frameCount: finished.frameCount,
        totalCollections,
        totalRecords,
        tableCounts,
      };
    } catch (err: any) {
      await fs.promises.unlink(params.outputFilePath).catch(() => {});
      throw err;
    }
  }

  public async restoreBase(params: RestoreBaseParams): Promise<RestoreBaseResult> {
    const scratchRoot = params.scratchDir || os.tmpdir();
    await fs.promises.mkdir(scratchRoot, { recursive: true });
    const verifiedTmp = path.join(
      scratchRoot,
      `nsbak_restore_base_${crypto.randomBytes(8).toString('hex')}.nsb.zst`
    );
    const warnings: string[] = [];

    try {
      // 1. Download & verify SHA-256 BEFORE touching the live database
      const downloaded = await TupleZstdCodec.streamToFileWithSha256(params.archiveStream, verifiedTmp);
      if (params.expectedSha256 && downloaded.sha256 !== params.expectedSha256) {
        throw new AppError(
          `Base archive SHA-256 verification failed: expected ${params.expectedSha256}, got ${downloaded.sha256}`,
          400,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }

      // 2. Peek header & schema/view frames to validate formatVersion upfront
      let header: BackupWireHeader | null = null;
      const schemaFrames = new Map<string, BackupSchemaFramePayload>();
      const viewFrames: Array<{ name: string; payload: BackupViewFramePayload }> = [];

      for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(verifiedTmp))) {
        if (frame[0] === 'M') {
          header = frame[1];
          if (header.v > BACKUP_FORMAT_VERSION) {
            throw new AppError(
              `Unsupported backup format version ${header.v} (max supported: ${BACKUP_FORMAT_VERSION})`,
              400,
              undefined,
              ErrorCode.BACKUP_FORMAT_UNSUPPORTED
            );
          }
          if (header.kind !== 'base') {
            throw new AppError(
              `Expected 'base' backup archive, got '${header.kind}'`,
              400,
              undefined,
              ErrorCode.BACKUP_CHAIN_BROKEN
            );
          }
        } else if (frame[0] === 'S') {
          schemaFrames.set(frame[1], frame[2]);
        } else if (frame[0] === 'V') {
          viewFrames.push({ name: frame[1], payload: frame[2] });
        }
      }

      if (!header) {
        throw new AppError(
          'Backup archive is missing its metadata header frame',
          400,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }

      // 3. Ensure target schema tables exist before transactional wipe/load
      if (params.scope === 'tenant') {
        if (params.migrationRunner) {
          await params.migrationRunner.run(params.driver, params.tenantSlug || 'default');
        } else {
          await SystemMigrations.run(params.driver);
        }
      } else if (params.onPreSystemRestore) {
        await params.onPreSystemRestore(params.driver);
      }

      const tableCounts: Record<string, number> = {};
      let totalRecords = 0;
      const droppedDynamicCollections: string[] = [];

      // SQLite requires toggling PRAGMA foreign_keys outside the transaction
      const isSqlite = params.driver.dialect.name === 'sqlite';
      if (isSqlite) {
        await params.driver.exec('PRAGMA foreign_keys = OFF;');
      }

      try {
        await params.driver.transaction(async (tx) => {
          const dialect = tx.dialect;

          await BackupJournalManager.withReplaySuppressed(tx, async () => {
            if (await this.tableExists(tx, '_backup_journal')) {
              await tx.exec(`DELETE FROM ${dialect.quoteIdentifier('_backup_journal')}`);
            }

            if (params.scope === 'tenant') {
            // Drop any pre-existing views and dynamic (user + plugin) tables so restore is an exact point-in-time state
            if (await this.tableExists(tx, '_collections')) {
              const existingCols = await tx
                .prepare('SELECT name, type, system, options FROM _collections')
                .all<any>();
              const existingViews = existingCols
                .filter((x: any) => x.type === 'view')
                .map((x: any) => ({ name: String(x.name), options: this.parseJsonObject(x.options) }));
              if (existingViews.length > 0) {
                const sortedExistingViews = SchemaService.sortViewsTopologically(
                  existingViews as any,
                  dialect.name
                );
                await DatabaseMigrationService.dropViewsInReverseOrder(
                  tx,
                  sortedExistingViews,
                  dialect
                );
              }
              for (const c of existingCols.filter(
                (x: any) =>
                  x.type !== 'view' &&
                  !TableCatalog.BUILTIN_TENANT_TABLES.has(String(x.name)) &&
                  !TableCatalog.isAlwaysExcluded(String(x.name))
              )) {
                const colName = String(c.name);
                droppedDynamicCollections.push(colName);
                await tx.exec(dialect.dropTableIfExists(colName, dialect.name === 'postgres'));
              }
            }

            // Clear built-in tables (both tracked and ephemeral so stale rows don't survive)
            for (const sysTable of [...TableCatalog.TENANT_TRACKED_SYSTEM_TABLES, ...TableCatalog.TENANT_EPHEMERAL_TABLES]) {
              if (await this.tableExists(tx, sysTable)) {
                await tx.exec(`DELETE FROM ${dialect.quoteIdentifier(sysTable)}`);
              }
            }

            // Create physical tables & indexes for all dynamic base collections (user + plugin system collections)
            let indexSpSeq = 0;
            for (const [colName, spec] of schemaFrames.entries()) {
              if (TableCatalog.BUILTIN_TENANT_TABLES.has(colName) || TableCatalog.isAlwaysExcluded(colName)) continue;
              await this.createCollectionTable(tx, colName, spec.schema);
              for (const rawIdx of spec.indexes || []) {
                if (typeof rawIdx !== 'string' || !rawIdx.trim()) continue;
                indexSpSeq++;
                try {
                  await DatabaseMigrationService.withPostgresSavepoint(
                    tx,
                    `nsbak_idx_${indexSpSeq}`,
                    async () => {
                      await this.createCollectionIndex(tx, colName, rawIdx);
                    },
                    dialect.name
                  );
                } catch (idxErr: any) {
                  warnings.push(
                    `Skipped index on '${colName}' for dialect '${dialect.name}': ${idxErr?.message || idxErr}`
                  );
                }
              }
            }
          } else {
            // System scope: clear tracked control-plane tables that exist
            for (const sysTable of TableCatalog.SYSTEM_TRACKED_TABLES) {
              if (await this.tableExists(tx, sysTable)) {
                await tx.exec(`DELETE FROM ${dialect.quoteIdentifier(sysTable)}`);
              }
            }
          }

          // Stream all ["T", ...] and ["R", ...] frames into target tables
          let currentTable: string | null = null;
          let currentSourceCols: string[] = [];
          let currentInsertCols: string[] = [];
          let currentInsertColIndices: number[] = [];
          let currentFieldMap: Map<string, SchemaField> | undefined;
          let currentInsertSql: string | null = null;

          const buildFieldMap = (table: string): Map<string, SchemaField> | undefined => {
            const spec = schemaFrames.get(table);
            if (!spec) return undefined;
            const m = new Map<string, SchemaField>();
            for (const f of spec.schema) {
              m.set(f.name, f);
              m.set(f.name.toLowerCase(), f);
            }
            return m;
          };

          for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(verifiedTmp))) {
            if (frame[0] === 'T') {
              currentTable = frame[1];
              currentSourceCols = frame[2];
              currentFieldMap = buildFieldMap(currentTable);

              if (TableCatalog.isAlwaysExcluded(currentTable) || !(await this.tableExists(tx, currentTable))) {
                currentInsertSql = null;
                continue;
              }

              const targetCols = await this.getTableColumnNames(tx, currentTable);
              const targetColByLower = new Map<string, string>();
              for (const tc of targetCols) {
                targetColByLower.set(tc.toLowerCase(), tc);
              }

              currentInsertCols = [];
              currentInsertColIndices = [];
              currentSourceCols.forEach((srcCol, idx) => {
                const matched = targetColByLower.get(srcCol.toLowerCase());
                if (matched) {
                  currentInsertCols.push(matched);
                  currentInsertColIndices.push(idx);
                }
              });

              if (currentInsertCols.length === 0) {
                currentInsertSql = null;
                continue;
              }

              const quotedCols = currentInsertCols.map((c) => dialect.quoteIdentifier(c)).join(', ');
              const placeholders = currentInsertCols.map(() => '?').join(', ');
              currentInsertSql = `INSERT INTO ${dialect.quoteIdentifier(currentTable)} (${quotedCols}) VALUES (${placeholders})`;
              tableCounts[currentTable] = tableCounts[currentTable] || 0;
            } else if (frame[0] === 'R') {
              if (!currentTable || !currentInsertSql) continue;
              const tuple = frame[1];
              const paramsArr = currentInsertColIndices.map((srcIdx, pos) =>
                TableCatalog.coerceValueForDialect(
                  currentTable!,
                  currentInsertCols[pos],
                  tuple[srcIdx],
                  dialect.name,
                  currentFieldMap
                )
              );
              await tx.prepare(currentInsertSql).run(...paramsArr);
              tableCounts[currentTable] = (tableCounts[currentTable] || 0) + 1;
              totalRecords++;
            }
          }

          // Recreate SQL views topologically for target dialect (deferred to DeltaEngine when skipPostRestoreHooks is set)
          if (params.scope === 'tenant' && !params.skipPostRestoreHooks && viewFrames.length > 0) {
            const viewModels = viewFrames.map((v) => ({
              name: v.name,
              options: v.payload.options,
            }));
            const sorted = SchemaService.sortViewsTopologically(viewModels as any, dialect.name);
            const byName = new Map(viewFrames.map((v) => [v.name, v.payload]));
            const authCols = new Set(['_users']);

            let viewSpSeq = 0;
            for (const item of sorted) {
              const payload = byName.get(item.name);
              if (!payload) continue;
              const rawSql = ViewQueryValidator.resolveViewQuery(payload.options, dialect.name);
              if (!rawSql || !rawSql.trim()) {
                warnings.push(
                  `View '${item.name}' has no SQL query defined for target dialect '${dialect.name}'; skipped physical view creation.`
                );
                continue;
              }
              viewSpSeq++;
              try {
                await DatabaseMigrationService.withPostgresSavepoint(
                  tx,
                  `nsbak_view_${viewSpSeq}`,
                  async () => {
                    const validatedSql = ViewQueryValidator.validate(
                      rawSql,
                      dialect.name,
                      item.name,
                      authCols
                    );
                    await tx.exec(dialect.dropViewIfExists(item.name));
                    await tx.exec(dialect.createViewSql(item.name, validatedSql));
                  },
                  dialect.name
                );
              } catch (viewErr: any) {
                warnings.push(
                  `Could not recreate SQL view '${item.name}' on '${dialect.name}': ${viewErr?.message || viewErr}`
                );
              }
            }
          }

          // Clear stale runtime worker/cron/flow leases on restored tenant DB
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

          // Rebind stale _db_configs on Cold Host DR unless --preserve-db-configs
          if (
            params.scope === 'system' &&
            !params.preserveDbConfigs &&
            (await this.tableExists(tx, '_db_configs'))
          ) {
            const activeRows = await tx
              .prepare('SELECT id, app_slug, provider FROM _db_configs WHERE is_active = 1')
              .all<{ id: string; app_slug: string; provider: string }>();
            if (activeRows.length > 0) {
              await tx.exec('UPDATE _db_configs SET is_active = 0');
              warnings.push(
                `Deactivated ${activeRows.length} restored _db_configs binding(s) for Cold Host DR safety (use --preserve-db-configs to keep source DB host pointers).`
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

      // 4. Forward Schema Upgrade, FTS rebuild & Journal Sequence Seeding (unless deferred to DeltaEngine)
      if (!params.skipPostRestoreHooks) {
        if (params.scope === 'tenant') {
          if (params.migrationRunner) {
            await params.migrationRunner.run(params.driver, params.tenantSlug || 'default');
          } else {
            await SystemMigrations.run(params.driver);
          }

          // 5. Drop orphan _fts_* tables for post-backup collections removed by restore, then rebuild FTS
          const orphanCollections = droppedDynamicCollections.filter((name) => !schemaFrames.has(name));
          for (const orphanName of orphanCollections) {
            if (params.ftsService) {
              await params.ftsService.dropCollectionFts(orphanName).catch(() => {});
            } else if (isSqlite) {
              await params.driver
                .exec(`DROP TABLE IF EXISTS ${params.driver.dialect.quoteIdentifier(`_fts_${orphanName}`)}`)
                .catch(() => {});
            }
          }
          if (params.ftsService) {
            const restoredCols = await this.loadRestoredCollections(params.driver);
            await params.ftsService.syncAll(restoredCols);
          }

          // 6. Seed _backup_journal sequence & trim watermark to restored point & ensure fresh triggers
          await BackupJournalManager.seedSequence(params.driver, header.seq || 0);
          await BackupJournalManager.writeTrimmedSeq(params.driver, header.seq || 0, true);
          await BackupJournalManager.ensureTenantJournal(params.driver);
        } else {
          if (params.onPostSystemRestore) {
            await params.onPostSystemRestore(params.driver);
          }
          await BackupJournalManager.seedSequence(params.driver, header.seq || 0);
          await BackupJournalManager.writeTrimmedSeq(params.driver, header.seq || 0, true);
          await BackupJournalManager.ensureSystemJournal(params.driver);
        }
      }

      return {
        header,
        totalCollections: schemaFrames.size + viewFrames.length,
        totalRecords,
        tableCounts,
        droppedDynamicCollections,
        warnings,
      };
    } finally {
      await fs.promises.unlink(verifiedTmp).catch(() => {});
    }
  }

  public async verifyArchiveFile(
    filePath: string,
    expectedSha256?: string
  ): Promise<{ sha256: string; size: number }> {
    const res = await TupleZstdCodec.hashFileSha256(filePath);
    if (expectedSha256 && res.sha256 !== expectedSha256) {
      throw new AppError(
        `Archive checksum mismatch: expected ${expectedSha256}, got ${res.sha256}`,
        400,
        undefined,
        ErrorCode.BACKUP_CHAIN_BROKEN
      );
    }
    return res;
  }

  private async exportTable(
    tx: IDatabaseDriver,
    writer: TupleZstdWriter,
    tableName: string,
    chunkSize: number,
    fieldMap?: ReadonlyMap<string, SchemaField>,
    whereClause?: string
  ): Promise<number> {
    const dialect = tx.dialect;
    const columns = await this.getTableColumnNames(tx, tableName);
    if (columns.length === 0) return 0;

    await writer.writeFrame(['T', tableName, columns]);

    const colSet = new Set(columns);
    const pkCols = TableCatalog.getPrimaryKeys(tableName).filter((pk) => colSet.has(pk));
    const orderCols = pkCols.length > 0 ? pkCols : [columns[0]];
    const orderBy = orderCols.map((c) => `${dialect.quoteIdentifier(c)} ASC`).join(', ');
    const whereSql = whereClause ? ` WHERE ${whereClause}` : '';

    let offset = 0;
    let exported = 0;

    while (true) {
      const pag = dialect.paginationSql('?', '?', true);
      const sql = `SELECT * FROM ${dialect.quoteIdentifier(tableName)}${whereSql} ORDER BY ${orderBy} ${pag.clause}`;
      const params = pag.paramOrder === 'limit-first' ? [chunkSize, offset] : [offset, chunkSize];
      const rows = await tx.prepare(sql).all<Record<string, any>>(...params);
      if (!rows || rows.length === 0) break;

      for (const row of rows) {
        const tuple = columns.map((col) =>
          TableCatalog.normalizeExportValue(tableName, col, row[col], fieldMap)
        );
        await writer.writeFrame(['R', tuple]);
        exported++;
      }

      if (rows.length < chunkSize) break;
      offset += rows.length;
    }

    return exported;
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

  private async getTableColumnNames(driver: IDatabaseDriver, tableName: string): Promise<string[]> {
    const meta = driver.dialect.getTableColumnsSql(tableName);
    const rows = meta.sql.includes('?')
      ? await driver.prepare(meta.sql).all<any>(tableName)
      : await driver.prepare(meta.sql).all<any>();
    return (rows || []).map((r) => meta.mapRow(r).name).filter(Boolean);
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
      columns.push(def);
    }
    columns.push(`${dialect.quoteIdentifier('created')} ${dateType} NOT NULL`);
    columns.push(`${dialect.quoteIdentifier('updated')} ${dateType} NOT NULL`);

    await tx.exec(dialect.createTableIfNotExists(tableName, columns.join(', ')));
  }

  private async loadRestoredCollections(driver: IDatabaseDriver): Promise<any[]> {
    if (!(await this.tableExists(driver, '_collections'))) return [];
    const rows = await driver.prepare('SELECT * FROM _collections').all<any>();
    return (rows || []).map((r) => ({
      ...r,
      system: Boolean(r.system && r.system !== 0),
      rlsEnabled: Boolean(r.rlsEnabled && r.rlsEnabled !== 0),
      schema: this.parseJsonArray(r.schema),
      indexes: this.parseJsonArray(r.indexes),
      options: this.parseJsonObject(r.options),
    }));
  }

  private parseJsonArray<T>(raw: unknown): T[] {
    if (Array.isArray(raw)) return raw as T[];
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  private parseJsonObject(raw: unknown): Record<string, any> {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, any>;
    }
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    return {};
  }
}
