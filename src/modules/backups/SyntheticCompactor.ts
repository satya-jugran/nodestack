import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ErrorCode } from '@nodestackapp/contracts';
import { AppError } from '../../kernel/errors/AppError';
import { NodeSqliteDriver } from '../datastore/database/drivers/NodeSqliteDriver';
import { FieldPiiClassifier, type SchemaField } from '../datastore/schema/models/Field';
import { TableCatalog } from './TableCatalog';
import { TupleZstdCodec, TupleZstdWriter } from './TupleZstdCodec';
import {
  BACKUP_FORMAT_VERSION,
  NODESTACK_BACKUP_SERVER_VERSION,
  type BackupPrimaryKeyValue,
  type BackupSchemaFramePayload,
  type BackupViewFramePayload,
  type BackupWireHeader,
  type CompactionResult,
  type HostBackupManifest,
  type IBackupStorage,
  type TenantOrSystemSnapshotManifest,
} from './types';

export interface CompactSnapshotParams {
  readonly storage: IBackupStorage;
  /** Optional additional target storages to receive the exact same deterministic compacted base & manifest */
  readonly additionalTargets?: readonly IBackupStorage[];
  readonly manifestRef: string;
  readonly manifest: TenantOrSystemSnapshotManifest;
  readonly scratchDir?: string;
  /** Optional lease fence invoked before uploading new base or committing manifests */
  readonly verifyLease?: () => Promise<void>;
  /** Optional list of sibling snapshots on the same timeline that can rebase onto the new base */
  readonly siblingSnapshots?: ReadonlyArray<{
    readonly manifestRef: string;
    readonly manifest: TenantOrSystemSnapshotManifest;
  }>;
}

/**
 * Lossless Off-DB Synthetic Full Compactor (CRD §4.3).
 *
 * Replays `base + delta_1..N` inside an isolated temporary `node:sqlite` scratch file
 * (never touching the live database):
 * - Preserves SQL views as metadata pass-through (`["V", ...]` + `_collections.options.viewQueries`)
 *   WITHOUT executing PG/MSSQL-specific `CREATE VIEW` SQL in SQLite.
 * - Tolerates legacy physical columns left behind by PG/MSSQL `syncTableColumns` during replay
 *   and strips dropped user collection columns on export.
 * - Streams out a fresh column-once `base_tl<tl>_<highSeq>_<hash8>.nsb.zst` with schema-driven
 *   coercion for `bool`, `json`, `Buffer`, and `BigInt` so PG/MSSQL/SQLite parity is 100% lossless.
 */
export class SyntheticCompactor {
  private static readonly EXPORT_CHUNK_SIZE = 500;

  public async compactSnapshot(params: CompactSnapshotParams): Promise<CompactionResult> {
    const start = Date.now();
    const { storage, manifest } = params;
    const deltas = manifest.deltaRefs || [];

    if (deltas.length === 0) {
      return {
        backupId: manifest.id,
        scope: manifest.scope,
        tenant: manifest.tenant,
        target: storage.name,
        compacted: false,
        previousDeltaCount: 0,
        newBaseRef: manifest.baseRef,
        newBaseSha256: manifest.baseSha256,
        compressedBytes: manifest.stats.dbCompressedBytes,
        totalCollections: manifest.stats.totalCollections,
        totalRecords: manifest.stats.totalRecords,
        tableCounts: { ...manifest.stats.tableCounts },
        rebasedSnapshots: [],
        durationMs: Date.now() - start,
      };
    }

    const scratchRoot = params.scratchDir || os.tmpdir();
    await fs.promises.mkdir(scratchRoot, { recursive: true });
    const runId = crypto.randomBytes(6).toString('hex');
    const scratchDbPath = path.join(scratchRoot, `nsbak_compact_${runId}.db`);
    const outputBasePath = path.join(scratchRoot, `nsbak_compact_out_${runId}.nsb.zst`);
    const tempFiles: string[] = [outputBasePath];

    let scratchDriver: NodeSqliteDriver | null = null;

    try {
      // 1. Download & verify Base + every Delta upfront (SHA-256, formatVersion, timeline, contiguous seq)
      const baseTmp = path.join(scratchRoot, `nsbak_compact_base_${runId}.nsb.zst`);
      tempFiles.push(baseTmp);
      const baseStream = await storage.getStream(manifest.baseRef);
      if (!baseStream) {
        throw new AppError(
          `Compaction aborted: missing base archive '${manifest.baseRef}'`,
          404,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }
      const baseDown = await TupleZstdCodec.streamToFileWithSha256(baseStream.stream, baseTmp);
      if (manifest.baseSha256 && baseDown.sha256 !== manifest.baseSha256) {
        throw new AppError(
          `Compaction aborted: base SHA-256 mismatch for '${manifest.baseRef}'`,
          400,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }
      const baseHeader = await this.readHeaderFrame(baseTmp);
      if (baseHeader.kind !== 'base') {
        throw new AppError(
          `Compaction aborted: expected base header, got '${baseHeader.kind}'`,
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

      const stagedDeltas: Array<{ path: string; header: BackupWireHeader }> = [];
      let expectedFromSeq = Number(baseHeader.seq || 0);

      for (let i = 0; i < deltas.length; i++) {
        const d = deltas[i];
        const deltaTmp = path.join(scratchRoot, `nsbak_compact_d${i}_${runId}.nsb.zst`);
        tempFiles.push(deltaTmp);
        const dStream = await storage.getStream(d.ref);
        if (!dStream) {
          throw new AppError(
            `Compaction aborted: missing delta archive '${d.ref}'`,
            404,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        const dDown = await TupleZstdCodec.streamToFileWithSha256(dStream.stream, deltaTmp);
        if (d.sha256 && dDown.sha256 !== d.sha256) {
          throw new AppError(
            `Compaction aborted: delta #${i} SHA-256 mismatch for '${d.ref}'`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        const dHeader = await this.readHeaderFrame(deltaTmp);
        if (dHeader.kind !== 'delta') {
          throw new AppError(
            `Compaction aborted: delta #${i} has unexpected kind '${dHeader.kind}'`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        if (dHeader.v > BACKUP_FORMAT_VERSION) {
          throw new AppError(
            `Unsupported delta formatVersion ${dHeader.v}`,
            400,
            undefined,
            ErrorCode.BACKUP_FORMAT_UNSUPPORTED
          );
        }
        if (dHeader.timeline !== manifest.timeline) {
          throw new AppError(
            `Compaction aborted: delta #${i} timeline mismatch (expected tl${manifest.timeline}, got tl${dHeader.timeline})`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        const actualFrom = Number(dHeader.fromSeq ?? -1);
        const actualTo = Number(dHeader.toSeq ?? -1);
        if (actualFrom !== expectedFromSeq || actualFrom !== d.fromSeq || actualTo !== d.toSeq) {
          throw new AppError(
            `Compaction aborted: broken delta chain at delta #${i} (expected fromSeq=${expectedFromSeq}, got ${actualFrom}..${actualTo})`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        expectedFromSeq = actualTo;
        stagedDeltas.push({ path: deltaTmp, header: dHeader });
      }

      // 2. Open scratch node:sqlite DB with FK off & synchronous off (local scratch file only)
      scratchDriver = new NodeSqliteDriver(scratchDbPath);
      await scratchDriver.exec('PRAGMA foreign_keys = OFF;');
      await scratchDriver.exec('PRAGMA synchronous = OFF;');
      await scratchDriver.exec('PRAGMA journal_mode = MEMORY;');

      // Track physical table column lists & order + schema/view metadata without executing SQL views
      const tableColsMap = new Map<string, string[]>();
      const tableExportOrder: string[] = [];
      const schemaFrames = new Map<string, BackupSchemaFramePayload>();
      const viewFrames = new Map<string, BackupViewFramePayload>();

      // 3. Replay Base archive into scratch SQLite (dialect-safe, zero CREATE VIEW execution)
      await this.replayBaseIntoScratch(
        scratchDriver,
        baseTmp,
        tableColsMap,
        tableExportOrder,
        schemaFrames,
        viewFrames
      );

      // 4. Replay every Delta archive into scratch SQLite (DDL + DML with legacy column tolerance)
      for (const staged of stagedDeltas) {
        await this.replayDeltaIntoScratch(
          scratchDriver,
          staged.path,
          tableColsMap,
          tableExportOrder,
          schemaFrames,
          viewFrames
        );
      }

      // 5. Stream compacted Base archive out of scratch SQLite with schema-driven coercion & view pass-through
      const exported = await this.exportScratchToBase({
        driver: scratchDriver,
        manifest,
        finalSeq: expectedFromSeq,
        outputFilePath: outputBasePath,
        tableColsMap,
        tableExportOrder,
        schemaFrames,
        viewFrames,
      });

      // Close scratch driver early before network upload
      await scratchDriver.close();
      scratchDriver = null;

      // 6. Verify lease fence BEFORE uploading new base archive
      if (params.verifyLease) {
        await params.verifyLease();
      }

      const basePrefix =
        manifest.scope === 'tenant'
          ? `tenants/${manifest.tenant}/bases`
          : 'system/bases';
      const newBaseRef = `${basePrefix}/base_tl${manifest.timeline}_${expectedFromSeq}_${exported.sha256.slice(0, 8)}.nsb.zst`;

      // Upload the single deterministic compacted base archive to ALL target storages BEFORE
      // updating any manifest.json, so multi-target compaction never diverges or leaves dangling refs.
      const allTargets: IBackupStorage[] = [storage, ...(params.additionalTargets || [])];
      for (const targetStorage of allTargets) {
        if (params.verifyLease) {
          await params.verifyLease();
        }
        await targetStorage.putStream(
          newBaseRef,
          fs.createReadStream(outputBasePath),
          exported.compressedBytes,
          {
            contentType: 'application/zstd',
            sha256: exported.sha256,
          }
        );
      }

      // 7. Verify lease fence BEFORE committing identical updated manifest(s) across all targets
      const updatedManifest: TenantOrSystemSnapshotManifest = {
        ...manifest,
        highSeq: expectedFromSeq,
        baseRef: newBaseRef,
        baseSha256: exported.sha256,
        deltaRefs: [],
        stats: {
          ...manifest.stats,
          totalCollections: exported.totalCollections,
          totalRecords: exported.totalRecords,
          dbCompressedBytes: exported.compressedBytes,
          tableCounts: exported.tableCounts,
        },
      };

      const updatedBuf = Buffer.from(JSON.stringify(updatedManifest, null, 2), 'utf8');
      const updatedSha256 = crypto.createHash('sha256').update(updatedBuf).digest('hex');
      for (const targetStorage of allTargets) {
        if (params.verifyLease) {
          await params.verifyLease();
        }
        await targetStorage.putBuffer(params.manifestRef, updatedBuf, {
          contentType: 'application/json',
        });
        await SyntheticCompactor.syncHostManifestRefSha256(
          targetStorage,
          params.manifestRef,
          updatedSha256,
          params.verifyLease
        );
      }

      // 8. Rebase any newer sibling snapshots that extend this compacted snapshot's exact chain
      const rebasedSnapshots: string[] = [];
      if (params.siblingSnapshots && params.siblingSnapshots.length > 0) {
        const compactedDeltaRefs = manifest.deltaRefs || [];
        for (const sib of params.siblingSnapshots) {
          if (sib.manifest.id === manifest.id) continue;
          if (sib.manifest.timeline !== manifest.timeline) continue;
          if (sib.manifest.baseRef !== manifest.baseRef) continue;
          const sibDeltas = sib.manifest.deltaRefs || [];
          if (sibDeltas.length <= compactedDeltaRefs.length) continue;

          // Verify sib's delta prefix matches manifest.deltaRefs verbatim
          let prefixMatches = true;
          for (let i = 0; i < compactedDeltaRefs.length; i++) {
            if (
              sibDeltas[i].ref !== compactedDeltaRefs[i].ref ||
              sibDeltas[i].sha256 !== compactedDeltaRefs[i].sha256
            ) {
              prefixMatches = false;
              break;
            }
          }
          if (!prefixMatches) continue;

          const remainingDeltas = sibDeltas.slice(compactedDeltaRefs.length);
          if (remainingDeltas.length > 0 && remainingDeltas[0].fromSeq !== expectedFromSeq) {
            continue;
          }

          const rebasedManifest: TenantOrSystemSnapshotManifest = {
            ...sib.manifest,
            baseRef: newBaseRef,
            baseSha256: exported.sha256,
            deltaRefs: remainingDeltas,
          };
          const rebasedBuf = Buffer.from(JSON.stringify(rebasedManifest, null, 2), 'utf8');
          const rebasedSha256 = crypto.createHash('sha256').update(rebasedBuf).digest('hex');
          for (const targetStorage of allTargets) {
            if (params.verifyLease) {
              await params.verifyLease();
            }
            if (targetStorage !== storage && !(await targetStorage.head(sib.manifestRef))) {
              continue;
            }
            await targetStorage.putBuffer(sib.manifestRef, rebasedBuf, {
              contentType: 'application/json',
            });
            await SyntheticCompactor.syncHostManifestRefSha256(
              targetStorage,
              sib.manifestRef,
              rebasedSha256,
              params.verifyLease
            );
          }
          rebasedSnapshots.push(sib.manifest.id);
        }
      }

      return {
        backupId: manifest.id,
        scope: manifest.scope,
        tenant: manifest.tenant,
        target: storage.name,
        compacted: true,
        previousDeltaCount: deltas.length,
        newBaseRef,
        newBaseSha256: exported.sha256,
        compressedBytes: exported.compressedBytes,
        totalCollections: exported.totalCollections,
        totalRecords: exported.totalRecords,
        tableCounts: exported.tableCounts,
        rebasedSnapshots,
        durationMs: Date.now() - start,
      };
    } finally {
      if (scratchDriver) {
        await scratchDriver.close().catch(() => {});
      }
      await fs.promises.unlink(scratchDbPath).catch(() => {});
      await fs.promises.unlink(`${scratchDbPath}-wal`).catch(() => {});
      await fs.promises.unlink(`${scratchDbPath}-shm`).catch(() => {});
      for (const f of tempFiles) {
        await fs.promises.unlink(f).catch(() => {});
      }
    }
  }

  /**
   * Keeps `host/<id>/manifest.json` sub-manifest SHA-256 checksums consistent whenever
   * a referenced tenant or system snapshot manifest is compacted, rebased, or scrubbed.
   */
  public static async syncHostManifestRefSha256(
    storage: IBackupStorage,
    updatedManifestRef: string,
    newSha256: string,
    verifyLease?: () => Promise<void>
  ): Promise<string[]> {
    const updatedHosts: string[] = [];
    let hostObjs: Array<{ key: string }>;
    try {
      hostObjs = await storage.list('host/');
    } catch {
      return updatedHosts;
    }

    for (const obj of hostObjs) {
      if (!obj.key.endsWith('/manifest.json')) continue;
      try {
        const buf = await storage.getBuffer(obj.key);
        if (!buf) continue;
        const host = JSON.parse(buf.toString('utf8')) as HostBackupManifest;
        if (host.scope !== 'host') continue;

        let changed = false;
        let nextSystem = host.systemSnapshot;
        if (
          host.systemSnapshot?.manifestRef === updatedManifestRef &&
          host.systemSnapshot.sha256 !== newSha256
        ) {
          nextSystem = { ...host.systemSnapshot, sha256: newSha256 };
          changed = true;
        }

        const nextTenants: HostBackupManifest['tenantSnapshots'] = { ...host.tenantSnapshots };
        for (const [slug, ptr] of Object.entries(host.tenantSnapshots || {})) {
          if (ptr.manifestRef === updatedManifestRef && ptr.sha256 !== newSha256) {
            nextTenants[slug] = { ...ptr, sha256: newSha256 };
            changed = true;
          }
        }

        if (changed) {
          if (verifyLease) {
            await verifyLease();
          }
          const nextHost: HostBackupManifest = {
            ...host,
            systemSnapshot: nextSystem,
            tenantSnapshots: nextTenants,
          };
          await storage.putBuffer(
            obj.key,
            Buffer.from(JSON.stringify(nextHost, null, 2), 'utf8'),
            { contentType: 'application/json' }
          );
          updatedHosts.push(host.id);
        }
      } catch {
        // Ignore unreadable host manifest
      }
    }

    return updatedHosts;
  }

  private async replayBaseIntoScratch(
    driver: NodeSqliteDriver,
    baseFilePath: string,
    tableColsMap: Map<string, string[]>,
    tableExportOrder: string[],
    schemaFrames: Map<string, BackupSchemaFramePayload>,
    viewFrames: Map<string, BackupViewFramePayload>
  ): Promise<void> {
    let currentTable: string | null = null;
    let currentCols: string[] = [];
    let currentInsertSql = '';

    await driver.transaction(async (tx) => {
      for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(baseFilePath))) {
        if (frame[0] === 'M') continue;

        if (frame[0] === 'S') {
          schemaFrames.set(frame[1], frame[2]);
          continue;
        }

        if (frame[0] === 'V') {
          // Dialect-safe view pass-through: NEVER execute CREATE VIEW in scratch SQLite
          viewFrames.set(frame[1], frame[2]);
          continue;
        }

        if (frame[0] === 'T') {
          currentTable = frame[1];
          currentCols = [...frame[2]];
          if (TableCatalog.isAlwaysExcluded(currentTable)) {
            currentTable = null;
            continue;
          }
          await this.ensureScratchTable(tx, currentTable, currentCols, tableColsMap, tableExportOrder);
          const q = (id: string) => tx.dialect.quoteIdentifier(id);
          const colList = currentCols.map(q).join(', ');
          const placeholders = currentCols.map(() => '?').join(', ');
          currentInsertSql = `INSERT OR REPLACE INTO ${q(currentTable)} (${colList}) VALUES (${placeholders})`;
          continue;
        }

        if (frame[0] === 'R' && currentTable && currentCols.length > 0) {
          const bound = frame[1].map((v) => this.encodeForScratchSqlite(v));
          await tx.prepare(currentInsertSql).run(...bound);
        }
      }
    });
  }

  private async replayDeltaIntoScratch(
    driver: NodeSqliteDriver,
    deltaFilePath: string,
    tableColsMap: Map<string, string[]>,
    tableExportOrder: string[],
    schemaFrames: Map<string, BackupSchemaFramePayload>,
    viewFrames: Map<string, BackupViewFramePayload>
  ): Promise<void> {
    await driver.transaction(async (tx) => {
      for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(deltaFilePath))) {
        if (frame[0] === 'M') continue;

        if (frame[0] === 'DDL') {
          const tableName = frame[2];
          const action = frame[3];
          const payload = frame[4] || {};
          await this.applyScratchDdl(
            tx,
            tableName,
            action,
            payload,
            tableColsMap,
            tableExportOrder,
            schemaFrames,
            viewFrames
          );
          continue;
        }

        if (frame[0] === 'D') {
          const tableName = frame[2];
          const pkVal = frame[3];
          if (TableCatalog.isAlwaysExcluded(tableName)) continue;
          const cols = tableColsMap.get(tableName);
          if (!cols) continue;
          await this.applyScratchDelete(tx, tableName, pkVal, cols);
          continue;
        }

        if (frame[0] === 'I' || frame[0] === 'U') {
          const tableName = frame[2];
          const rowObj = frame[4];
          if (!rowObj || TableCatalog.isAlwaysExcluded(tableName)) continue;

          // Ensure table exists if a delta introduces a row for a table created during deltas
          let cols = tableColsMap.get(tableName);
          if (!cols) {
            cols = Object.keys(rowObj);
            if (cols.length === 0) continue;
            await this.ensureScratchTable(tx, tableName, cols, tableColsMap, tableExportOrder);
          }

          await this.applyScratchUpsert(tx, tableName, rowObj, cols);
        }
      }
    });
  }

  private async applyScratchDdl(
    tx: NodeSqliteDriver | any,
    tableName: string,
    action: string,
    payload: Record<string, any>,
    tableColsMap: Map<string, string[]>,
    tableExportOrder: string[],
    schemaFrames: Map<string, BackupSchemaFramePayload>,
    viewFrames: Map<string, BackupViewFramePayload>
  ): Promise<void> {
    const q = (id: string) => tx.dialect.quoteIdentifier(id);

    if (action === 'create_view' || action === 'update_view') {
      // Dialect-safe view pass-through: update metadata only, NEVER run CREATE VIEW in SQLite
      const oldViewName = payload.oldName ? String(payload.oldName) : '';
      const existing =
        viewFrames.get(tableName) ?? (oldViewName ? viewFrames.get(oldViewName) : undefined);
      if (oldViewName && oldViewName !== tableName) {
        viewFrames.delete(oldViewName);
      }
      viewFrames.set(tableName, {
        id: payload.id || existing?.id || `view_${tableName}`,
        displayName: payload.displayName ?? existing?.displayName,
        rlsEnabled: payload.rlsEnabled ?? existing?.rlsEnabled,
        schema: Array.isArray(payload.schema) ? payload.schema : existing?.schema || [],
        options: payload.options || existing?.options || {},
      });
      return;
    }

    if (action === 'delete_view') {
      viewFrames.delete(tableName);
      return;
    }

    if (action === 'create_collection') {
      const fields = Array.isArray(payload.schema) ? (payload.schema as SchemaField[]) : [];
      const colNames = this.buildCollectionColumnList(fields);
      await this.ensureScratchTable(tx, tableName, colNames, tableColsMap, tableExportOrder);
      schemaFrames.set(tableName, {
        id: payload.id || `col_${tableName}`,
        displayName: payload.displayName,
        type: 'base',
        system: Boolean(payload.system),
        pk: ['id'],
        rlsEnabled: Boolean(payload.rlsEnabled),
        schema: fields,
        indexes: Array.isArray(payload.indexes) ? payload.indexes : [],
        options: payload.options || {},
      });
      return;
    }

    if (action === 'update_collection') {
      const fields = Array.isArray(payload.schema) ? (payload.schema as SchemaField[]) : [];
      let existingCols = tableColsMap.get(tableName);
      if (!existingCols) {
        existingCols = this.buildCollectionColumnList(fields);
        await this.ensureScratchTable(tx, tableName, existingCols, tableColsMap, tableExportOrder);
      } else {
        const lowerSet = new Set(existingCols.map((c) => c.toLowerCase()));
        for (const f of fields) {
          if (f?.name && !lowerSet.has(f.name.toLowerCase())) {
            await tx.exec(`ALTER TABLE ${q(tableName)} ADD COLUMN ${q(f.name)} BLOB;`);
            existingCols.push(f.name);
            lowerSet.add(f.name.toLowerCase());
          }
        }
      }
      const prev = schemaFrames.get(tableName);
      schemaFrames.set(tableName, {
        id: payload.id || prev?.id || `col_${tableName}`,
        displayName: payload.displayName ?? prev?.displayName,
        type: 'base',
        system: payload.system !== undefined ? Boolean(payload.system) : prev?.system,
        pk: prev?.pk || ['id'],
        rlsEnabled: payload.rlsEnabled !== undefined ? Boolean(payload.rlsEnabled) : prev?.rlsEnabled,
        schema: fields,
        indexes: Array.isArray(payload.indexes) ? payload.indexes : prev?.indexes || [],
        options: payload.options || prev?.options || {},
      });
      return;
    }

    if (action === 'rename_collection') {
      const oldName = String(payload.oldName || '');
      const newName = String(payload.newName || tableName);
      const prevSchema = oldName ? schemaFrames.get(oldName) : schemaFrames.get(newName);
      if (oldName && newName && oldName !== newName && tableColsMap.has(oldName)) {
        await tx.exec(`ALTER TABLE ${q(oldName)} RENAME TO ${q(newName)};`);
        const cols = tableColsMap.get(oldName)!;
        tableColsMap.delete(oldName);
        tableColsMap.set(newName, cols);
        const idx = tableExportOrder.indexOf(oldName);
        if (idx >= 0) tableExportOrder[idx] = newName;
        if (prevSchema) {
          schemaFrames.delete(oldName);
        }
      }

      // A combined rename + schema update carries updated `payload.schema` in the same DDL frame;
      // add any new columns to the renamed scratch table so subsequent delta rows are never dropped.
      const fields = Array.isArray(payload.schema) ? (payload.schema as SchemaField[]) : null;
      if (fields) {
        let currentCols = tableColsMap.get(newName);
        if (!currentCols) {
          currentCols = this.buildCollectionColumnList(fields);
          await this.ensureScratchTable(tx, newName, currentCols, tableColsMap, tableExportOrder);
        } else {
          const lowerSet = new Set(currentCols.map((c) => c.toLowerCase()));
          for (const f of fields) {
            if (f?.name && !lowerSet.has(f.name.toLowerCase())) {
              await tx.exec(`ALTER TABLE ${q(newName)} ADD COLUMN ${q(f.name)} BLOB;`);
              currentCols.push(f.name);
              lowerSet.add(f.name.toLowerCase());
            }
          }
        }
        schemaFrames.set(newName, {
          id: payload.id || prevSchema?.id || `col_${newName}`,
          displayName: payload.displayName ?? prevSchema?.displayName,
          type: 'base',
          system: payload.system !== undefined ? Boolean(payload.system) : prevSchema?.system,
          pk: prevSchema?.pk || ['id'],
          rlsEnabled:
            payload.rlsEnabled !== undefined
              ? Boolean(payload.rlsEnabled)
              : prevSchema?.rlsEnabled,
          schema: fields,
          indexes: Array.isArray(payload.indexes) ? payload.indexes : prevSchema?.indexes || [],
          options: payload.options || prevSchema?.options || {},
        });
      } else if (prevSchema) {
        schemaFrames.set(newName, prevSchema);
      }
      return;
    }

    if (action === 'delete_collection') {
      await tx.exec(`DROP TABLE IF EXISTS ${q(tableName)};`);
      tableColsMap.delete(tableName);
      schemaFrames.delete(tableName);
      const idx = tableExportOrder.indexOf(tableName);
      if (idx >= 0) tableExportOrder.splice(idx, 1);
    }
  }

  private async ensureScratchTable(
    tx: any,
    tableName: string,
    cols: readonly string[],
    tableColsMap: Map<string, string[]>,
    tableExportOrder: string[]
  ): Promise<void> {
    if (tableColsMap.has(tableName)) {
      const existing = tableColsMap.get(tableName)!;
      const lowerSet = new Set(existing.map((c) => c.toLowerCase()));
      const q = (id: string) => tx.dialect.quoteIdentifier(id);
      for (const col of cols) {
        if (!lowerSet.has(col.toLowerCase())) {
          await tx.exec(`ALTER TABLE ${q(tableName)} ADD COLUMN ${q(col)} BLOB;`);
          existing.push(col);
          lowerSet.add(col.toLowerCase());
        }
      }
      return;
    }

    const q = (id: string) => tx.dialect.quoteIdentifier(id);
    const pkCols = TableCatalog.getPrimaryKeys(tableName).filter((pk) =>
      cols.some((c) => c.toLowerCase() === pk.toLowerCase())
    );
    // Use BLOB (SQLite NONE affinity) on scratch columns so string values like '00123'
    // and numeric/boolean/Buffer values are never coerced implicitly by SQLite column affinity.
    const colDefs = cols.map((c) => `${q(c)} BLOB`);
    if (pkCols.length > 0) {
      colDefs.push(`PRIMARY KEY (${pkCols.map(q).join(', ')})`);
    }
    await tx.exec(`CREATE TABLE IF NOT EXISTS ${q(tableName)} (${colDefs.join(', ')});`);
    tableColsMap.set(tableName, [...cols]);
    if (!tableExportOrder.includes(tableName)) {
      tableExportOrder.push(tableName);
    }
  }

  private async applyScratchUpsert(
    tx: any,
    tableName: string,
    rowObj: Record<string, any>,
    physicalCols: readonly string[]
  ): Promise<void> {
    const colLookup = new Map<string, string>();
    for (const c of physicalCols) {
      colLookup.set(c.toLowerCase(), c);
    }

    // Legacy physical column tolerance: project only columns that exist on the scratch table
    const colsToWrite: string[] = [];
    const values: any[] = [];
    for (const [k, rawVal] of Object.entries(rowObj)) {
      const actualCol = colLookup.get(k.toLowerCase());
      if (!actualCol) continue;
      colsToWrite.push(actualCol);
      values.push(this.encodeForScratchSqlite(rawVal));
    }
    if (colsToWrite.length === 0) return;

    const q = (id: string) => tx.dialect.quoteIdentifier(id);
    const pkCols = TableCatalog.getPrimaryKeys(tableName).filter((pk) =>
      colsToWrite.some((c) => c.toLowerCase() === pk.toLowerCase())
    );

    if (pkCols.length > 0) {
      const updateCols = colsToWrite.filter(
        (c) => !pkCols.some((pk) => pk.toLowerCase() === c.toLowerCase())
      );
      const colList = colsToWrite.map(q).join(', ');
      const placeholders = colsToWrite.map(() => '?').join(', ');
      const conflictList = pkCols.map(q).join(', ');
      const updateSet =
        updateCols.length > 0
          ? `DO UPDATE SET ${updateCols.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}`
          : 'DO NOTHING';
      await tx
        .prepare(
          `INSERT INTO ${q(tableName)} (${colList}) VALUES (${placeholders}) ON CONFLICT (${conflictList}) ${updateSet}`
        )
        .run(...values);
    } else {
      const colList = colsToWrite.map(q).join(', ');
      const placeholders = colsToWrite.map(() => '?').join(', ');
      await tx
        .prepare(`INSERT OR REPLACE INTO ${q(tableName)} (${colList}) VALUES (${placeholders})`)
        .run(...values);
    }
  }

  private async applyScratchDelete(
    tx: any,
    tableName: string,
    pkVal: BackupPrimaryKeyValue,
    physicalCols: readonly string[]
  ): Promise<void> {
    const colLookup = new Map<string, string>();
    for (const c of physicalCols) {
      colLookup.set(c.toLowerCase(), c);
    }
    const q = (id: string) => tx.dialect.quoteIdentifier(id);
    const whereParts: string[] = [];
    const params: any[] = [];

    if (typeof pkVal === 'string') {
      const idCol = colLookup.get('id') || TableCatalog.getPrimaryKeys(tableName)[0];
      if (!idCol) return;
      whereParts.push(`${q(idCol)} = ?`);
      params.push(pkVal);
    } else if (pkVal && typeof pkVal === 'object') {
      for (const [k, v] of Object.entries(pkVal)) {
        const actualCol = colLookup.get(k.toLowerCase());
        if (!actualCol) continue;
        whereParts.push(`${q(actualCol)} = ?`);
        params.push(v);
      }
    }
    if (whereParts.length === 0) return;

    await tx
      .prepare(`DELETE FROM ${q(tableName)} WHERE ${whereParts.join(' AND ')}`)
      .run(...params);
  }

  private async exportScratchToBase(params: {
    readonly driver: NodeSqliteDriver;
    readonly manifest: TenantOrSystemSnapshotManifest;
    readonly finalSeq: number;
    readonly outputFilePath: string;
    readonly tableColsMap: Map<string, string[]>;
    readonly tableExportOrder: string[];
    readonly schemaFrames: Map<string, BackupSchemaFramePayload>;
    readonly viewFrames: Map<string, BackupViewFramePayload>;
  }): Promise<{
    sha256: string;
    compressedBytes: number;
    totalCollections: number;
    totalRecords: number;
    tableCounts: Record<string, number>;
  }> {
    const { driver, manifest } = params;
    // Use the snapshot's deterministic createdAt so dual-target compaction produces byte-identical
    // .nsb.zst archives, identical baseRef keys, and identical manifest.json SHA-256 digests.
    const createdAt = manifest.createdAt || new Date().toISOString();
    const writer = TupleZstdWriter.toFile(params.outputFilePath);
    const tableCounts: Record<string, number> = {};
    let totalRecords = 0;
    let totalCollections = 0;

    try {
      const header: BackupWireHeader = {
        v: BACKUP_FORMAT_VERSION,
        serverVersion: NODESTACK_BACKUP_SERVER_VERSION,
        kind: 'base',
        timeline: manifest.timeline,
        seq: params.finalSeq,
        scope: manifest.scope,
        ...(manifest.tenant ? { tenant: manifest.tenant } : {}),
        dialect: manifest.dialect,
        encryption: manifest.encryption || { mode: 'none' },
        createdAt,
      };
      await writer.writeFrame(['M', header]);

      if (manifest.scope === 'system') {
        for (const table of params.tableExportOrder) {
          if (TableCatalog.isAlwaysExcluded(table)) continue;
          const cols = params.tableColsMap.get(table);
          if (!cols || cols.length === 0) continue;
          const count = await this.exportScratchTable(driver, writer, table, cols);
          tableCounts[table] = count;
          totalRecords += count;
        }
      } else {
        // Reconcile authoritative collection schemas & view definitions from final `_collections`
        const collectionFieldMaps = new Map<string, Map<string, SchemaField>>();
        const activeUserCollectionCols = new Map<string, Set<string>>();
        const finalViews: Array<{ name: string; payload: BackupViewFramePayload }> = [];

        if (params.tableColsMap.has('_collections')) {
          const rawCols = await driver
            .prepare('SELECT * FROM "_collections" ORDER BY created ASC, id ASC')
            .all<any>();

          for (const col of rawCols || []) {
            const name = String(col.name);
            const type = col.type === 'view' ? 'view' : 'base';
            const parsedSchema = this.parseJsonArray<SchemaField>(col.schema);
            const parsedIndexes = this.parseJsonArray<string>(col.indexes);
            const parsedOptions = this.parseJsonObject(col.options);
            const isSystem = TableCatalog.toStrictBoolean(col.system);

            if (type === 'view') {
              const prevView = params.viewFrames.get(name);
              finalViews.push({
                name,
                payload: {
                  id: String(col.id),
                  displayName: col.displayName || prevView?.displayName,
                  rlsEnabled: TableCatalog.toStrictBoolean(col.rlsEnabled),
                  schema: parsedSchema,
                  options: parsedOptions,
                },
              });
              totalCollections++;
              continue;
            }

            const enrichedSchema = parsedSchema.map((f) => ({
              ...f,
              isPII: FieldPiiClassifier.isPII(f, name),
            }));
            const fieldMap = new Map<string, SchemaField>();
            const allowedColsLower = new Set<string>(['id', 'created', 'updated']);
            for (const f of enrichedSchema) {
              if (f?.name) {
                fieldMap.set(f.name, f);
                fieldMap.set(f.name.toLowerCase(), f);
                allowedColsLower.add(f.name.toLowerCase());
              }
            }
            collectionFieldMaps.set(name, fieldMap);

            // For non-built-in user collections, strip legacy dropped physical columns on compaction
            if (!TableCatalog.BUILTIN_TENANT_TABLES.has(name) && !isSystem) {
              activeUserCollectionCols.set(name, allowedColsLower);
            }

            const schemaPayload: BackupSchemaFramePayload = {
              id: String(col.id),
              displayName: col.displayName || undefined,
              type: 'base',
              system: isSystem,
              pk: TableCatalog.getPrimaryKeys(name),
              rlsEnabled: TableCatalog.toStrictBoolean(col.rlsEnabled),
              schema: enrichedSchema,
              indexes: parsedIndexes,
              options: parsedOptions,
            };
            await writer.writeFrame(['S', name, schemaPayload]);
            totalCollections++;
          }
        } else {
          // Fallback to tracked schemaFrames / viewFrames when _collections is absent
          for (const [name, payload] of params.schemaFrames.entries()) {
            const enrichedSchema = (payload.schema || []).map((f) => ({
              ...f,
              isPII: FieldPiiClassifier.isPII(f, name),
            }));
            await writer.writeFrame(['S', name, { ...payload, schema: enrichedSchema }]);
            const fieldMap = new Map<string, SchemaField>();
            for (const f of enrichedSchema) {
              if (f?.name) {
                fieldMap.set(f.name, f);
                fieldMap.set(f.name.toLowerCase(), f);
              }
            }
            collectionFieldMaps.set(name, fieldMap);
            totalCollections++;
          }
          for (const [name, payload] of params.viewFrames.entries()) {
            finalViews.push({ name, payload });
            totalCollections++;
          }
        }

        // Export all scratch physical tables in stable order
        for (const table of params.tableExportOrder) {
          if (TableCatalog.isAlwaysExcluded(table)) continue;
          const physicalCols = params.tableColsMap.get(table);
          if (!physicalCols || physicalCols.length === 0) continue;

          // Filter out dropped legacy columns for user collections (case-insensitive match)
          const allowedSetLower = activeUserCollectionCols.get(table);
          const exportCols = allowedSetLower
            ? physicalCols.filter((c) => allowedSetLower.has(c.toLowerCase()))
            : physicalCols;
          if (exportCols.length === 0) continue;

          const count = await this.exportScratchTable(
            driver,
            writer,
            table,
            exportCols,
            collectionFieldMaps.get(table)
          );
          tableCounts[table] = count;
          totalRecords += count;
        }

        // Emit dialect-safe view frames last (exact BaseEngine wire contract)
        for (const v of finalViews) {
          await writer.writeFrame(['V', v.name, v.payload]);
        }
      }

      const fin = await writer.finish();
      return {
        sha256: fin.sha256,
        compressedBytes: fin.compressedBytes,
        totalCollections,
        totalRecords,
        tableCounts,
      };
    } catch (err: any) {
      await writer.abort(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  private async exportScratchTable(
    driver: NodeSqliteDriver,
    writer: TupleZstdWriter,
    tableName: string,
    cols: readonly string[],
    fieldMap?: ReadonlyMap<string, SchemaField>
  ): Promise<number> {
    await writer.writeFrame(['T', tableName, [...cols]]);
    const q = (id: string) => driver.dialect.quoteIdentifier(id);
    const selectList = cols.map(q).join(', ');
    const pkCols = TableCatalog.getPrimaryKeys(tableName).filter((pk) => cols.includes(pk));
    const orderBy =
      pkCols.length > 0 ? ` ORDER BY ${pkCols.map((pk) => `${q(pk)} ASC`).join(', ')}` : '';

    let offset = 0;
    let exported = 0;
    while (true) {
      const rows = await driver
        .prepare(
          `SELECT ${selectList} FROM ${q(tableName)}${orderBy} LIMIT ${SyntheticCompactor.EXPORT_CHUNK_SIZE} OFFSET ${offset}`
        )
        .all<Record<string, any>>();
      if (!rows || rows.length === 0) break;

      for (const row of rows) {
        const tuple = cols.map((col) => {
          const decoded = this.decodeFromScratchSqlite(row[col]);
          const normalized = TableCatalog.normalizeExportValue(tableName, col, decoded, fieldMap);
          return this.coerceCompactedJsonField(col, normalized, fieldMap);
        });
        await writer.writeFrame(['R', tuple]);
        exported++;
      }

      if (rows.length < SyntheticCompactor.EXPORT_CHUNK_SIZE) break;
      offset += rows.length;
    }

    return exported;
  }

  private coerceCompactedJsonField(
    columnName: string,
    value: any,
    fieldMap?: ReadonlyMap<string, SchemaField>
  ): any {
    if (value === null || value === undefined) return null;
    const field = fieldMap?.get(columnName) ?? fieldMap?.get(columnName.toLowerCase());
    if (field?.type === 'json') {
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return '{}';
        return value;
      }
      return JSON.stringify(value);
    }
    return value;
  }

  private encodeForScratchSqlite(value: unknown): any {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value === 'bigint') {
      // Preserve exact BigInt even beyond 64-bit signed SQLite integer range via tagged sentinel
      const MIN_I64 = -9223372036854775808n;
      const MAX_I64 = 9223372036854775807n;
      if (value < MIN_I64 || value > MAX_I64) {
        return `__NSBAK_BIGINT__:${value.toString()}`;
      }
      return value;
    }
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'object') return JSON.stringify(value);
    return value;
  }

  private decodeFromScratchSqlite(value: unknown): any {
    if (value === undefined || value === null) return null;
    if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
      return Buffer.from(value);
    }
    if (typeof value === 'string' && value.startsWith('__NSBAK_BIGINT__:')) {
      return BigInt(value.slice('__NSBAK_BIGINT__:'.length));
    }
    return value;
  }

  private buildCollectionColumnList(fields: readonly SchemaField[]): string[] {
    const cols = ['id'];
    const seen = new Set<string>(['id', 'created', 'updated']);
    for (const f of fields) {
      if (f?.name && !seen.has(f.name)) {
        cols.push(f.name);
        seen.add(f.name);
      }
    }
    cols.push('created', 'updated');
    return cols;
  }

  private async readHeaderFrame(filePath: string): Promise<BackupWireHeader> {
    for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(filePath), { limit: 1 })) {
      if (frame[0] === 'M') return frame[1];
    }
    throw new AppError(
      'Backup archive is missing leading ["M", header] frame',
      400,
      undefined,
      ErrorCode.BACKUP_CHAIN_BROKEN
    );
  }

  private parseJsonArray<T>(raw: any): T[] {
    if (Array.isArray(raw)) return raw;
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private parseJsonObject(raw: any): Record<string, any> {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    if (typeof raw !== 'string' || !raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
}
