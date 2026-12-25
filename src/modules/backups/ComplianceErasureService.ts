import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ErrorCode } from '@nodestackapp/contracts';
import type { ILeaseManager } from '../../contracts/distributed';
import type { IObjectStorageDriver } from '../../contracts/storage';
import { AppError } from '../../kernel/errors/AppError';
import { generateId } from '../../kernel/id';
import type { IDatabaseDriver } from '../datastore/database/drivers/IDatabaseDriver';
import type { FtsService } from '../datastore/records/FtsService';
import { FieldPiiClassifier, type SchemaField } from '../datastore/schema/models/Field';
import { BackupJournalManager } from './BackupJournalManager';
import { RetentionEngine } from './RetentionEngine';
import { SyntheticCompactor } from './SyntheticCompactor';
import { TableCatalog } from './TableCatalog';
import { TupleZstdCodec, TupleZstdWriter } from './TupleZstdCodec';
import type {
  BackupSchemaFramePayload,
  BackupTargetName,
  BackupWireFrame,
  ErasureCertificate,
  ErasureRule,
  FilesManifest,
  HostBackupManifest,
  IBackupStorage,
  ScrubArchivesResult,
  SubjectErasureResult,
  TenantOrSystemSnapshotManifest,
  TenantPurgeResult,
} from './types';

interface CollectionMeta {
  readonly id: string;
  readonly name: string;
  readonly schema: readonly SchemaField[];
  readonly piiFields: ReadonlyMap<string, SchemaField>;
  readonly piiFileFields: readonly SchemaField[];
}

interface AppliedDbErasureSummary {
  deletedRecords: number;
  anonymizedRecords: number;
  cascadedIamRows: number;
  scrubbedLogRows: number;
  redactedAuditRows: number;
  deletedRecordPrefixes: string[];
  deletedSpecificFileKeys: string[];
}

/**
 * GDPR / CCPA / DPDP Compliance Erasure & Backup Archive Scrubbing Engine (CRD §7).
 *
 * Implements:
 * - Whole-tenant purge (`purgeTenant`): removes all `tenants/<slug>/...` objects and marks
 *   historical `host/<id>/manifest.json` pointers `purged: true`.
 * - Tier 1 synchronous subject erasure (`eraseSubject`): live DB `delete` / `anonymize`
 *   using `FieldPiiClassifier.isPII`, automatic `_users` → `_identities` / `_user_roles` /
 *   `_user_permissions` / `_logs` / `_logs_archive` cascade, surgical `_audit_logs` PII
 *   anonymization (preserving SOC2 audit continuity), live file removal, and append-only
 *   `tenants/<slug>/erasures/ers_<ulid>.json` certificate generation.
 * - Anti-resurrection restore replay (`replayErasuresOnRestore`): replays all `erasures/ers_*.json`
 *   inside the restore transaction and strips erased file keys before blob restoration.
 * - Tier 2 deep archive scrubbing (`scrubArchives`): streams kept `.nsb.zst` base/delta files
 *   and `files.manifest.json` into clean content-addressed replacements, updates snapshot & host
 *   manifests atomically, deletes superseded un-scrubbed archives, and runs shared-blob-safe GC.
 */
export class ComplianceErasureService {
  private static readonly PROOF_KEY_CONTEXT = 'nodestack-erasure-proof-v1';
  private static readonly ERASED_SENTINEL = '[ERASED]';

  constructor(private readonly retentionEngine: RetentionEngine = new RetentionEngine()) {}

  /**
   * Computes a deterministic HMAC-SHA256 subject proof hash derived from `jwtSecret`
   * so proofs remain reproducible across Cold Host DR without storing raw PII.
   */
  public static computeSubjectProofHash(
    jwtSecret: string,
    tenantSlug: string,
    subjectCollection: string,
    subjectId: string
  ): string {
    const derivedKey = crypto
      .createHmac('sha256', ComplianceErasureService.PROOF_KEY_CONTEXT)
      .update(jwtSecret, 'utf8')
      .digest();
    const normalizedSubject = `${tenantSlug.trim().toLowerCase()}:${subjectCollection.trim().toLowerCase()}:${subjectId.trim()}`;
    return crypto.createHmac('sha256', derivedKey).update(normalizedSubject, 'utf8').digest('hex');
  }

  public static buildErasureKey(tenantSlug: string, erasureId: string): string {
    return `tenants/${tenantSlug}/erasures/${erasureId}.json`;
  }

  public async listErasures(
    storage: IBackupStorage,
    tenantSlug: string
  ): Promise<ErasureCertificate[]> {
    const prefix = `tenants/${tenantSlug}/erasures/`;
    const objs = await storage.list(prefix);
    const certs: ErasureCertificate[] = [];

    for (const obj of objs) {
      if (!obj.key.endsWith('.json')) continue;
      try {
        const buf = await storage.getBuffer(obj.key);
        if (!buf) continue;
        const parsed = JSON.parse(buf.toString('utf8')) as ErasureCertificate;
        if (parsed?.erasureId && parsed?.subjectId) {
          certs.push(parsed);
        }
      } catch {
        // Ignore unreadable certificate
      }
    }

    return certs.sort((a, b) =>
      a.erasedAt === b.erasedAt
        ? a.erasureId.localeCompare(b.erasureId)
        : a.erasedAt.localeCompare(b.erasedAt)
    );
  }

  /**
   * Whole-tenant compliance purge (CRD §7.2):
   * deletes `tenants/<slug>/...` across all targets and marks historical `host/<id>/manifest.json`
   * entries for `<slug>` as `purged: true`.
   */
  public async purgeTenant(params: {
    readonly tenantSlug: string;
    readonly storages: readonly IBackupStorage[];
    readonly requestedBy: string;
    readonly reason: string;
    readonly leaseManager?: ILeaseManager;
  }): Promise<TenantPurgeResult> {
    const cleanSlug = params.tenantSlug.trim();
    if (!cleanSlug) {
      throw new AppError('tenantSlug is required for purge-tenant', 400, undefined, ErrorCode.BAD_REQUEST);
    }

    const erasureId = generateId('ers');
    const purgedAt = new Date().toISOString();

    return await this.withFencedLease(
      params.leaseManager,
      `backup:lock:tenant:${cleanSlug}`,
      async (verifyLease) => {
        const targetResults: Array<{
          target: BackupTargetName;
          deletedObjects: number;
          updatedHostManifests: string[];
        }> = [];

        for (const storage of params.storages) {
          await verifyLease();
          const deletedObjects = await storage.deletePrefix(`tenants/${cleanSlug}/`);
          const updatedHostManifests: string[] = [];

          const hostObjs = await storage.list('host/');
          for (const obj of hostObjs) {
            if (!obj.key.endsWith('/manifest.json')) continue;
            try {
              const buf = await storage.getBuffer(obj.key);
              if (!buf) continue;
              const host = JSON.parse(buf.toString('utf8')) as HostBackupManifest;
              if (host.scope !== 'host' || !host.tenantSnapshots?.[cleanSlug]) continue;

              const existing = host.tenantSnapshots[cleanSlug];
              if (existing.purged) continue;

              await verifyLease();
              const updatedHost: HostBackupManifest = {
                ...host,
                tenantSnapshots: {
                  ...host.tenantSnapshots,
                  [cleanSlug]: {
                    ...existing,
                    purged: true,
                    purgedAt,
                  },
                },
              };
              await storage.putBuffer(
                obj.key,
                Buffer.from(JSON.stringify(updatedHost, null, 2), 'utf8'),
                { contentType: 'application/json' }
              );
              updatedHostManifests.push(host.id);
            } catch (err: any) {
              if (err instanceof AppError && err.code === ErrorCode.BACKUP_LEASE_CONFLICT) {
                throw err;
              }
              // Skip unreadable host manifest
            }
          }

          targetResults.push({
            target: storage.name,
            deletedObjects,
            updatedHostManifests,
          });
        }

        return {
          erasureId,
          tenantSlug: cleanSlug,
          requestedBy: params.requestedBy,
          reason: params.reason,
          purgedAt,
          targets: targetResults,
        };
      }
    );
  }

  /**
   * Tier 1 synchronous end-user erasure (CRD §7.3):
   * mutates live tenant DB + files immediately, writes immutable `tenants/<slug>/erasures/ers_<ulid>.json`
   * to all target backup storages, and optionally executes Tier 2 deep archive scrubbing.
   */
  public async eraseSubject(params: {
    readonly tenantSlug: string;
    readonly driver: IDatabaseDriver;
    readonly objectStorage: IObjectStorageDriver;
    readonly ftsService?: FtsService;
    readonly storages: readonly IBackupStorage[];
    readonly jwtSecret: string;
    readonly subjectCollection: string;
    readonly subjectId: string;
    readonly rules?: readonly ErasureRule[];
    readonly requestedBy: string;
    readonly reason: string;
    readonly scrubArchives?: boolean;
    readonly scratchDir?: string;
    readonly leaseManager?: ILeaseManager;
  }): Promise<SubjectErasureResult> {
    const cleanSlug = params.tenantSlug.trim();
    const effectiveRules: ErasureRule[] =
      params.rules && params.rules.length > 0
        ? params.rules.map((r) => ({ ...r }))
        : [{ collection: params.subjectCollection, matchField: 'id', mode: 'delete' }];

    // Ensure the primary subject collection rule is always included
    if (
      !effectiveRules.some(
        (r) => r.collection === params.subjectCollection && r.matchField === 'id'
      )
    ) {
      effectiveRules.unshift({
        collection: params.subjectCollection,
        matchField: 'id',
        mode: 'delete',
      });
    }

    const erasureId = generateId('ers');
    const erasedAt = new Date().toISOString();
    const subjectProofHash = ComplianceErasureService.computeSubjectProofHash(
      params.jwtSecret,
      cleanSlug,
      params.subjectCollection,
      params.subjectId
    );

    const certificate: ErasureCertificate = {
      erasureId,
      tenantSlug: cleanSlug,
      subjectCollection: params.subjectCollection,
      subjectId: params.subjectId,
      subjectProofHash,
      rules: effectiveRules,
      requestedBy: params.requestedBy,
      reason: params.reason,
      erasedAt,
      scrubbedSnapshots: [],
    };

    // 1. Execute synchronous live DB erasure inside a transaction
    const dbSummary = await params.driver.transaction(async (tx) => {
      return await this.applyCertificateToDatabase(tx, certificate);
    });

    // 2. Delete matching live files from tenant object storage
    const deletedLiveFiles = await this.deleteLiveFilesMatching(
      params.objectStorage,
      dbSummary.deletedRecordPrefixes,
      dbSummary.deletedSpecificFileKeys
    );

    // 3. Re-sync FTS indexes so erased PII is never searchable via SQLite FTS5
    if (params.ftsService) {
      const cols = await this.loadCollectionsForFts(params.driver);
      await params.ftsService.syncAll(cols).catch(() => {});
    }

    // 4. Write append-only erasure certificate to every backup target storage
    const certKey = ComplianceErasureService.buildErasureKey(cleanSlug, erasureId);
    const certBuf = Buffer.from(JSON.stringify(certificate, null, 2), 'utf8');
    const writtenTargets: BackupTargetName[] = [];

    for (const storage of params.storages) {
      await storage.putBuffer(certKey, certBuf, { contentType: 'application/json' });
      writtenTargets.push(storage.name);
    }

    // 5. Optional Tier 2 deep archive scrub across backup targets (scrubs ALL pending certificates on storage)
    let scrubResults: ScrubArchivesResult[] | undefined;
    if (params.scrubArchives && params.storages.length > 0) {
      scrubResults = [];
      for (const storage of params.storages) {
        const res = await this.scrubArchives({
          storage,
          tenantSlug: cleanSlug,
          scratchDir: params.scratchDir,
          leaseManager: params.leaseManager,
        });
        scrubResults.push(res);
      }
    }

    return {
      certificate,
      deletedRecords: dbSummary.deletedRecords,
      anonymizedRecords: dbSummary.anonymizedRecords,
      cascadedIamRows: dbSummary.cascadedIamRows,
      scrubbedLogRows: dbSummary.scrubbedLogRows,
      redactedAuditRows: dbSummary.redactedAuditRows,
      deletedLiveFiles,
      writtenTargets,
      ...(scrubResults && scrubResults.length > 0
        ? { scrubResult: scrubResults[0], scrubResults }
        : {}),
    };
  }

  /**
   * Anti-resurrection replay executed during `BackupService.restoreBackup()` BEFORE
   * bringing the restored tenant online or downloading tenant files.
   *
   * Replays all `tenants/<slug>/erasures/ers_*.json` certificates under trigger suppression
   * and returns the set of file prefixes & specific file keys to exclude from `filesManifest`.
   */
  public async replayErasuresOnRestore(params: {
    readonly storage: IBackupStorage;
    readonly tenantSlug: string;
    readonly driver: IDatabaseDriver;
    readonly ftsService?: FtsService;
  }): Promise<{
    replayedCertificates: number;
    deletedRecordPrefixes: string[];
    deletedSpecificFileKeys: string[];
  }> {
    const certificates = await this.listErasures(params.storage, params.tenantSlug);
    if (certificates.length === 0) {
      return {
        replayedCertificates: 0,
        deletedRecordPrefixes: [],
        deletedSpecificFileKeys: [],
      };
    }

    const deletedRecordPrefixes: string[] = [];
    const deletedSpecificFileKeys: string[] = [];

    await params.driver.transaction(async (tx) => {
      await BackupJournalManager.withReplaySuppressed(tx, async () => {
        for (const cert of certificates) {
          const summary = await this.applyCertificateToDatabase(tx, cert);
          deletedRecordPrefixes.push(...summary.deletedRecordPrefixes);
          deletedSpecificFileKeys.push(...summary.deletedSpecificFileKeys);
        }
      });
    });

    if (params.ftsService) {
      const cols = await this.loadCollectionsForFts(params.driver);
      await params.ftsService.syncAll(cols).catch(() => {});
    }

    return {
      replayedCertificates: certificates.length,
      deletedRecordPrefixes: Array.from(new Set(deletedRecordPrefixes)),
      deletedSpecificFileKeys: Array.from(new Set(deletedSpecificFileKeys)),
    };
  }

  /**
   * Filters erased file keys out of a `FilesManifest` prior to blob restore.
   */
  public static filterFilesManifest(
    filesManifest: FilesManifest,
    deletedRecordPrefixes: readonly string[],
    deletedSpecificFileKeys: readonly string[]
  ): { filtered: FilesManifest; removedKeys: string[]; removedBlobShas: Set<string> } {
    if (deletedRecordPrefixes.length === 0 && deletedSpecificFileKeys.length === 0) {
      return {
        filtered: { ...filesManifest },
        removedKeys: [],
        removedBlobShas: new Set(),
      };
    }

    const exactSet = new Set(deletedSpecificFileKeys);
    const filtered: FilesManifest = {};
    const removedKeys: string[] = [];
    const removedBlobShas = new Set<string>();

    for (const [relKey, entry] of Object.entries(filesManifest)) {
      const isPrefixMatch = deletedRecordPrefixes.some((pref) => relKey.startsWith(pref));
      const isExactMatch = exactSet.has(relKey);
      if (isPrefixMatch || isExactMatch) {
        removedKeys.push(relKey);
        if (entry?.sha256) {
          removedBlobShas.add(entry.sha256);
        }
      } else {
        filtered[relKey] = entry;
      }
    }

    return { filtered, removedKeys, removedBlobShas };
  }

  /**
   * Tier 2 deep backup archive scrub (CRD §7.3):
   * streams kept `bases/*.nsb.zst`, `delta_*.nsb.zst`, and `files.manifest.json` into staged
   * scrubbed replacements, atomically updates snapshot & host manifests, deletes superseded
   * un-scrubbed `.nsb.zst` files, records `scrubbedSnapshots` on each certificate, and runs
   * shared-blob-safe GC immediately on stripped blob hashes.
   */
  public async scrubArchives(params: {
    readonly storage: IBackupStorage;
    readonly tenantSlug: string;
    readonly certificates?: readonly ErasureCertificate[];
    readonly scratchDir?: string;
    readonly leaseManager?: ILeaseManager;
  }): Promise<ScrubArchivesResult> {
    const start = Date.now();
    const { storage, tenantSlug } = params;
    const scratchRoot = params.scratchDir || os.tmpdir();
    await fs.promises.mkdir(scratchRoot, { recursive: true });

    return await this.withFencedLease(
      params.leaseManager,
      `backup:lock:tenant:${tenantSlug}`,
      async (verifyLease) => {
      const certs = params.certificates
        ? [...params.certificates]
        : await this.listErasures(storage, tenantSlug);

      if (certs.length === 0) {
        return {
          tenantSlug,
          target: storage.name,
          scrubbedSnapshots: [],
          deletedUnscrubbedArchives: 0,
          deletedOrphanBlobs: 0,
          preservedSharedBlobs: 0,
          durationMs: Date.now() - start,
        };
      }

      // Load all tenant snapshot manifests
      const snapPrefix = `tenants/${tenantSlug}/snapshots/`;
      const objs = await storage.list(snapPrefix);
      const snapshots: Array<{ manifestRef: string; manifest: TenantOrSystemSnapshotManifest }> = [];
      for (const obj of objs) {
        if (!obj.key.endsWith('/manifest.json')) continue;
        try {
          const buf = await storage.getBuffer(obj.key);
          if (!buf) continue;
          const parsed = JSON.parse(buf.toString('utf8')) as TenantOrSystemSnapshotManifest;
          if (parsed.scope === 'tenant') {
            snapshots.push({ manifestRef: obj.key, manifest: parsed });
          }
        } catch {
          // Ignore corrupt manifest
        }
      }

      const scrubbedSnapshotIds = new Set<string>();
      const candidateOldArchives = new Set<string>();
      const candidateRemovedBlobShas = new Set<string>();

      // Cache already-scrubbed archives keyed by (archiveRef + pending cert IDs + input chain state)
      // so snapshots with different pending certificate sets or DDL histories never reuse under-scrubbed files.
      interface CachedScrubbedArchive {
        readonly newRef: string;
        readonly newSha256: string;
        readonly compressedBytes: number;
        readonly deletedRecordPrefixes: string[];
        readonly deletedSpecificFileKeys: string[];
        readonly outSchemas: Map<string, CollectionMeta>;
        readonly outAffectedIds: Map<string, Set<string>>;
      }
      const rewrittenBaseCache = new Map<string, CachedScrubbedArchive>();
      const rewrittenDeltaCache = new Map<string, CachedScrubbedArchive>();

      const updatedCerts = new Map<string, ErasureCertificate>();
      for (const c of certs) {
        updatedCerts.set(c.erasureId, {
          ...c,
          scrubbedSnapshots: [...(c.scrubbedSnapshots || [])],
        });
      }

      for (const snap of snapshots) {
        const pendingCerts = Array.from(updatedCerts.values()).filter(
          (c) => !c.scrubbedSnapshots.includes(snap.manifest.id)
        );
        if (pendingCerts.length === 0) continue;

        const certIdsKey = pendingCerts
          .map((c) => c.erasureId)
          .sort()
          .join(',');

        const allDeletedPrefixes: string[] = [];
        const allDeletedSpecificKeys: string[] = [];

        // Propagate schema definitions (including Delta DDL changes) and affected record IDs
        // sequentially across [baseRef, ...deltaRefs] for this snapshot!
        const chainSchemas = new Map<string, CollectionMeta>();
        const chainAffectedIds = new Map<string, Set<string>>();
        for (const c of pendingCerts) {
          chainAffectedIds.set(c.erasureId, new Set([c.subjectId]));
        }

        // 1. Scrub Base archive
        let nextBaseRef = snap.manifest.baseRef;
        let nextBaseSha256 = snap.manifest.baseSha256;
        let nextDbBytes = snap.manifest.stats.dbCompressedBytes;

        const baseCacheKey = `${snap.manifest.baseRef}::${certIdsKey}`;
        const cachedBase = rewrittenBaseCache.get(baseCacheKey);
        if (cachedBase) {
          nextBaseRef = cachedBase.newRef;
          nextBaseSha256 = cachedBase.newSha256;
          if ((snap.manifest.deltaRefs || []).length === 0) {
            nextDbBytes = cachedBase.compressedBytes;
          }
          allDeletedPrefixes.push(...cachedBase.deletedRecordPrefixes);
          allDeletedSpecificKeys.push(...cachedBase.deletedSpecificFileKeys);
          this.copyChainStateInto(cachedBase.outSchemas, cachedBase.outAffectedIds, chainSchemas, chainAffectedIds);
        } else {
          const baseRes = await this.scrubSingleArchive({
            storage,
            archiveRef: snap.manifest.baseRef,
            expectedSha256: snap.manifest.baseSha256,
            certs: pendingCerts,
            scratchRoot,
            schemas: chainSchemas,
            affectedIdsByCert: chainAffectedIds,
            verifyLease,
            buildReplacementKey: (newSha) =>
              this.replaceHashInArchiveKey(snap.manifest.baseRef, newSha),
          });
          if (baseRes.modified) {
            candidateOldArchives.add(snap.manifest.baseRef);
            nextBaseRef = baseRes.newRef;
            nextBaseSha256 = baseRes.newSha256;
            if ((snap.manifest.deltaRefs || []).length === 0) {
              nextDbBytes = baseRes.compressedBytes;
            }
          }
          rewrittenBaseCache.set(baseCacheKey, {
            newRef: nextBaseRef,
            newSha256: nextBaseSha256,
            compressedBytes: baseRes.compressedBytes,
            deletedRecordPrefixes: baseRes.deletedRecordPrefixes,
            deletedSpecificFileKeys: baseRes.deletedSpecificFileKeys,
            outSchemas: this.cloneSchemaMap(chainSchemas),
            outAffectedIds: this.cloneAffectedIdsMap(chainAffectedIds),
          });
          allDeletedPrefixes.push(...baseRes.deletedRecordPrefixes);
          allDeletedSpecificKeys.push(...baseRes.deletedSpecificFileKeys);
        }

        // 2. Scrub Delta archives sequentially (preserving DDL schemas & affectedIds across deltas)
        const nextDeltaRefs: TenantOrSystemSnapshotManifest['deltaRefs'] = [];
        for (const d of snap.manifest.deltaRefs || []) {
          const stateFp = this.computeChainStateFingerprint(chainSchemas, chainAffectedIds);
          const deltaCacheKey = `${d.ref}::${certIdsKey}::${stateFp}`;
          const cachedDelta = rewrittenDeltaCache.get(deltaCacheKey);
          if (cachedDelta) {
            nextDeltaRefs.push({
              ...d,
              ref: cachedDelta.newRef,
              sha256: cachedDelta.newSha256,
            });
            nextDbBytes = cachedDelta.compressedBytes;
            allDeletedPrefixes.push(...cachedDelta.deletedRecordPrefixes);
            allDeletedSpecificKeys.push(...cachedDelta.deletedSpecificFileKeys);
            this.copyChainStateInto(
              cachedDelta.outSchemas,
              cachedDelta.outAffectedIds,
              chainSchemas,
              chainAffectedIds
            );
            continue;
          }

          const deltaRes = await this.scrubSingleArchive({
            storage,
            archiveRef: d.ref,
            expectedSha256: d.sha256,
            certs: pendingCerts,
            scratchRoot,
            schemas: chainSchemas,
            affectedIdsByCert: chainAffectedIds,
            verifyLease,
            buildReplacementKey: (newSha) => this.replaceHashInArchiveKey(d.ref, newSha),
          });
          if (deltaRes.modified) {
            candidateOldArchives.add(d.ref);
            nextDeltaRefs.push({
              ...d,
              ref: deltaRes.newRef,
              sha256: deltaRes.newSha256,
            });
            nextDbBytes = deltaRes.compressedBytes;
          } else {
            nextDeltaRefs.push(d);
          }
          rewrittenDeltaCache.set(deltaCacheKey, {
            newRef: deltaRes.modified ? deltaRes.newRef : d.ref,
            newSha256: deltaRes.modified ? deltaRes.newSha256 : d.sha256,
            compressedBytes: deltaRes.compressedBytes,
            deletedRecordPrefixes: deltaRes.deletedRecordPrefixes,
            deletedSpecificFileKeys: deltaRes.deletedSpecificFileKeys,
            outSchemas: this.cloneSchemaMap(chainSchemas),
            outAffectedIds: this.cloneAffectedIdsMap(chainAffectedIds),
          });
          allDeletedPrefixes.push(...deltaRes.deletedRecordPrefixes);
          allDeletedSpecificKeys.push(...deltaRes.deletedSpecificFileKeys);
        }

        // Also add direct subject deletion prefixes for rules with mode='delete' & matchField='id'
        for (const cert of pendingCerts) {
          for (const rule of cert.rules) {
            if (rule.mode === 'delete' && rule.matchField === 'id') {
              const meta = chainSchemas.get(rule.collection);
              if (meta?.id) {
                allDeletedPrefixes.push(`${meta.id}/${cert.subjectId}/`);
              }
              allDeletedPrefixes.push(`${rule.collection}/${cert.subjectId}/`);
            }
          }
        }

        // 3. Scrub files.manifest.json
        let nextFilesManifestSha256 = snap.manifest.filesManifestSha256;
        let nextTotalFiles = snap.manifest.stats.totalFiles;

        if (snap.manifest.filesManifestRef) {
          const fmBuf = await storage.getBuffer(snap.manifest.filesManifestRef);
          if (fmBuf) {
            const fm = JSON.parse(fmBuf.toString('utf8')) as FilesManifest;
            const filtered = ComplianceErasureService.filterFilesManifest(
              fm,
              Array.from(new Set(allDeletedPrefixes)),
              Array.from(new Set(allDeletedSpecificKeys))
            );
            if (filtered.removedKeys.length > 0) {
              for (const sha of filtered.removedBlobShas) {
                candidateRemovedBlobShas.add(sha);
              }
              const nextFmBuf = Buffer.from(JSON.stringify(filtered.filtered, null, 2), 'utf8');
              nextFilesManifestSha256 = crypto
                .createHash('sha256')
                .update(nextFmBuf)
                .digest('hex');
              nextTotalFiles = Object.keys(filtered.filtered).length;
              await storage.putBuffer(snap.manifest.filesManifestRef, nextFmBuf, {
                contentType: 'application/json',
              });
            }
          }
        }

        // 4. Atomically update snapshot manifest.json & sync host manifest SHA-256 pointers
        const nextManifest: TenantOrSystemSnapshotManifest = {
          ...snap.manifest,
          baseRef: nextBaseRef,
          baseSha256: nextBaseSha256,
          deltaRefs: nextDeltaRefs,
          ...(nextFilesManifestSha256 ? { filesManifestSha256: nextFilesManifestSha256 } : {}),
          stats: {
            ...snap.manifest.stats,
            dbCompressedBytes: nextDbBytes,
            totalFiles: nextTotalFiles,
          },
        };
        const nextManifestBuf = Buffer.from(JSON.stringify(nextManifest, null, 2), 'utf8');
        const nextManifestSha = crypto.createHash('sha256').update(nextManifestBuf).digest('hex');
        await verifyLease();
        await storage.putBuffer(snap.manifestRef, nextManifestBuf, {
          contentType: 'application/json',
        });
        await SyntheticCompactor.syncHostManifestRefSha256(
          storage,
          snap.manifestRef,
          nextManifestSha,
          verifyLease
        );

        scrubbedSnapshotIds.add(snap.manifest.id);
        for (const cert of pendingCerts) {
          const tracked = updatedCerts.get(cert.erasureId)!;
          if (!tracked.scrubbedSnapshots.includes(snap.manifest.id)) {
            tracked.scrubbedSnapshots.push(snap.manifest.id);
          }
        }
      }

      // 5. Persist updated `scrubbedSnapshots` onto every certificate
      for (const cert of updatedCerts.values()) {
        await verifyLease();
        const key = ComplianceErasureService.buildErasureKey(tenantSlug, cert.erasureId);
        await storage.putBuffer(key, Buffer.from(JSON.stringify(cert, null, 2), 'utf8'), {
          contentType: 'application/json',
        });
      }

      // 6. Delete superseded un-scrubbed archives only when no surviving manifest references them
      let deletedUnscrubbedArchives = 0;
      if (candidateOldArchives.size > 0) {
        const stillLiveArchives = new Set<string>();
        const refreshedObjs = await storage.list(snapPrefix);
        for (const obj of refreshedObjs) {
          if (!obj.key.endsWith('/manifest.json')) continue;
          try {
            const buf = await storage.getBuffer(obj.key);
            if (!buf) continue;
            const m = JSON.parse(buf.toString('utf8')) as TenantOrSystemSnapshotManifest;
            stillLiveArchives.add(m.baseRef);
            for (const d of m.deltaRefs || []) {
              stillLiveArchives.add(d.ref);
            }
          } catch {
            // Skip unreadable
          }
        }
        for (const oldRef of candidateOldArchives) {
          if (!stillLiveArchives.has(oldRef)) {
            await verifyLease();
            if (await storage.delete(oldRef)) {
              deletedUnscrubbedArchives++;
            }
          }
        }
      }

      // 7. Shared-blob-safe immediate GC for stripped blob hashes
      const blobGc = await this.retentionEngine.sweepSpecificUnreferencedBlobs({
        storage,
        tenantSlug,
        candidateBlobShas: candidateRemovedBlobShas,
        verifyLease,
      });

      return {
        tenantSlug,
        target: storage.name,
        scrubbedSnapshots: Array.from(scrubbedSnapshotIds),
        deletedUnscrubbedArchives,
        deletedOrphanBlobs: blobGc.deletedBlobs,
        preservedSharedBlobs: blobGc.preservedSharedBlobs,
        durationMs: Date.now() - start,
      };
    });
  }

  // --- Database Erasure Helpers (Shared by Live Tier 1 & Anti-Resurrection Restore Replay) ---

  private async applyCertificateToDatabase(
    tx: IDatabaseDriver,
    cert: ErasureCertificate
  ): Promise<AppliedDbErasureSummary> {
    const summary: AppliedDbErasureSummary = {
      deletedRecords: 0,
      anonymizedRecords: 0,
      cascadedIamRows: 0,
      scrubbedLogRows: 0,
      redactedAuditRows: 0,
      deletedRecordPrefixes: [],
      deletedSpecificFileKeys: [],
    };

    const collections = await this.loadCollectionMetaMap(tx);
    const affectedRecordIds = new Set<string>([cert.subjectId]);
    const q = (id: string) => tx.dialect.quoteIdentifier(id);
    let erasedUser = false;

    for (const rule of cert.rules) {
      if (!(await this.tableExists(tx, rule.collection))) continue;
      const tableCols = await this.getTableColumnNames(tx, rule.collection);
      const colLookup = new Map<string, string>();
      for (const c of tableCols) colLookup.set(c.toLowerCase(), c);

      const matchCol = colLookup.get(rule.matchField.toLowerCase());
      if (!matchCol) continue;

      const meta = collections.get(rule.collection);
      const rows = await tx
        .prepare(`SELECT * FROM ${q(rule.collection)} WHERE ${q(matchCol)} = ?`)
        .all<Record<string, any>>(cert.subjectId);

      if (rule.mode === 'delete') {
        for (const row of rows || []) {
          const recId = row.id !== undefined && row.id !== null ? String(row.id) : null;
          if (recId) {
            affectedRecordIds.add(recId);
            if (meta?.id) {
              summary.deletedRecordPrefixes.push(`${meta.id}/${recId}/`);
            }
            summary.deletedRecordPrefixes.push(`${rule.collection}/${recId}/`);
          }
        }
        if (rule.collection === '_users') {
          erasedUser = true;
          if (meta?.id) {
            summary.deletedRecordPrefixes.push(`${meta.id}/${cert.subjectId}/`);
          }
          summary.deletedRecordPrefixes.push(`_users/${cert.subjectId}/`);
        }

        const delRes = await tx
          .prepare(`DELETE FROM ${q(rule.collection)} WHERE ${q(matchCol)} = ?`)
          .run(cert.subjectId);
        summary.deletedRecords += Number(delRes?.changes || 0);
      } else if (rule.mode === 'anonymize') {
        const piiFields = this.resolveEffectivePiiFields(rule.collection, meta);
        for (const row of rows || []) {
          const recId = row.id !== undefined && row.id !== null ? String(row.id) : null;
          if (recId) affectedRecordIds.add(recId);

          const setClauses: string[] = [];
          const params: any[] = [];

          for (const [fieldName, field] of piiFields.entries()) {
            const actualCol = colLookup.get(fieldName.toLowerCase());
            if (!actualCol) continue;

            const isUserAvatar = rule.collection === '_users' && fieldName === 'avatar';
            if ((field.type === 'file' || isUserAvatar) && recId) {
              const fileNames = this.extractFileNames(row[actualCol]);
              for (const fn of fileNames) {
                if (meta?.id) {
                  summary.deletedSpecificFileKeys.push(`${meta.id}/${recId}/${fn}`);
                }
                if (isUserAvatar) {
                  summary.deletedSpecificFileKeys.push(`c_users_system/${recId}/${fn}`);
                }
                summary.deletedSpecificFileKeys.push(`${rule.collection}/${recId}/${fn}`);
              }
            }

            setClauses.push(`${q(actualCol)} = ?`);
            params.push(
              this.redactedValueForField(field, tx.dialect.name, rule.collection, recId)
            );
          }

          // When anonymizing a `_users` row, revoke active credentials & JWT sessions
          if (rule.collection === '_users') {
            erasedUser = true;
            const pwCol = colLookup.get('passwordhash');
            if (pwCol) {
              setClauses.push(`${q(pwCol)} = NULL`);
            }
            const tkCol = colLookup.get('tokenkey');
            if (tkCol) {
              setClauses.push(`${q(tkCol)} = ?`);
              params.push(crypto.randomBytes(24).toString('hex'));
            }
            const disCol = colLookup.get('disabled');
            if (disCol) {
              setClauses.push(`${q(disCol)} = ?`);
              params.push(tx.dialect.name === 'postgres' ? true : 1);
            }
          }

          if (setClauses.length > 0 && recId && colLookup.has('id')) {
            const idCol = colLookup.get('id')!;
            await tx
              .prepare(`UPDATE ${q(rule.collection)} SET ${setClauses.join(', ')} WHERE ${q(idCol)} = ?`)
              .run(...params, recId);
            summary.anonymizedRecords++;
          }
        }
      }
    }

    // Automatic built-in IAM & Log cascade when erasing from `_users`
    if (erasedUser || cert.subjectCollection === '_users') {
      for (const iamTable of ['_identities', '_user_roles', '_user_permissions']) {
        if (await this.tableExists(tx, iamTable)) {
          const res = await tx
            .prepare(`DELETE FROM ${q(iamTable)} WHERE ${q('userId')} = ?`)
            .run(cert.subjectId);
          summary.cascadedIamRows += Number(res?.changes || 0);
        }
      }

      for (const logTable of ['_logs', '_logs_archive']) {
        if (await this.tableExists(tx, logTable)) {
          const res = await tx
            .prepare(`UPDATE ${q(logTable)} SET ${q('ip')} = NULL, ${q('userAgent')} = NULL WHERE ${q('authId')} = ?`)
            .run(cert.subjectId);
          summary.scrubbedLogRows += Number(res?.changes || 0);
        }
      }
    }

    // Surgical `_audit_logs` PII anonymization (NEVER delete audit rows!)
    if (await this.tableExists(tx, '_audit_logs')) {
      const idList = Array.from(affectedRecordIds);
      const placeholders = idList.map(() => '?').join(', ');
      const auditRows = await tx
        .prepare(
          `SELECT id, collection, recordId, diff, authId, authEmail, actorId, ip, userAgent
           FROM ${q('_audit_logs')}
           WHERE ${q('recordId')} IN (${placeholders})
              OR ${q('authId')} = ?
              OR ${q('actorId')} = ?`
        )
        .all<Record<string, any>>(...idList, cert.subjectId, cert.subjectId);

      for (const aRow of auditRows || []) {
        const colName = String(aRow.collection || '');
        const colMeta = collections.get(colName);
        const piiFields = this.resolveEffectivePiiFields(colName, colMeta);
        const scrubbedDiff = this.redactAuditDiffJson(aRow.diff, piiFields);
        const nextEmail =
          aRow.authEmail !== null && aRow.authEmail !== undefined
            ? ComplianceErasureService.ERASED_SENTINEL
            : null;

        await tx
          .prepare(
            `UPDATE ${q('_audit_logs')}
             SET ${q('authEmail')} = ?, ${q('ip')} = NULL, ${q('userAgent')} = NULL, ${q('diff')} = ?
             WHERE ${q('id')} = ?`
          )
          .run(nextEmail, scrubbedDiff, aRow.id);
        summary.redactedAuditRows++;
      }
    }

    return summary;
  }

  // --- Streaming `.nsb.zst` Archive Scrubbing Helpers ---

  private async scrubSingleArchive(params: {
    readonly storage: IBackupStorage;
    readonly archiveRef: string;
    readonly expectedSha256?: string;
    readonly certs: readonly ErasureCertificate[];
    readonly scratchRoot: string;
    readonly schemas: Map<string, CollectionMeta>;
    readonly affectedIdsByCert: Map<string, Set<string>>;
    readonly verifyLease?: () => Promise<void>;
    readonly buildReplacementKey: (newSha: string) => string;
  }): Promise<{
    modified: boolean;
    newRef: string;
    newSha256: string;
    compressedBytes: number;
    deletedRecordPrefixes: string[];
    deletedSpecificFileKeys: string[];
  }> {
    const streamRes = await params.storage.getStream(params.archiveRef);
    if (!streamRes) {
      throw new AppError(
        `Archive '${params.archiveRef}' not found during compliance scrub`,
        404,
        undefined,
        ErrorCode.BACKUP_CHAIN_BROKEN
      );
    }

    const tmpOut = path.join(
      params.scratchRoot,
      `nsbak_scrub_${crypto.randomBytes(6).toString('hex')}.nsb.zst`
    );

    const { schemas, affectedIdsByCert } = params;
    const deletedRecordPrefixes: string[] = [];
    const deletedSpecificFileKeys: string[] = [];

    // Pre-collect affected record IDs in a fast streaming read-only pass if any rule targets a non-id matchField
    // so _audit_logs frames appearing earlier in the archive still match affected record IDs.
    const needsPrePass = params.certs.some((c) =>
      c.rules.some((r) => r.matchField.toLowerCase() !== 'id')
    );

    const rawTmp = path.join(
      params.scratchRoot,
      `nsbak_scrub_in_${crypto.randomBytes(6).toString('hex')}.nsb.zst`
    );

    try {
      const downloaded = await TupleZstdCodec.streamToFileWithSha256(streamRes.stream, rawTmp);
      if (params.expectedSha256 && downloaded.sha256 !== params.expectedSha256) {
        throw new AppError(
          `Archive '${params.archiveRef}' SHA-256 mismatch before scrub: expected ${params.expectedSha256}, got ${downloaded.sha256}`,
          400,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }

      if (needsPrePass) {
        let curTable: string | null = null;
        let curCols: string[] = [];
        for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(rawTmp))) {
          if (frame[0] === 'S') {
            schemas.set(frame[1], this.buildCollectionMeta(frame[1], frame[2]));
          } else if (frame[0] === 'T') {
            curTable = frame[1];
            curCols = frame[2];
          } else if (frame[0] === 'R' && curTable) {
            const rowObj = this.tupleToObj(curCols, frame[1]);
            this.collectAffectedIds(curTable, rowObj, params.certs, affectedIdsByCert);
          } else if ((frame[0] === 'I' || frame[0] === 'U') && frame[4]) {
            this.collectAffectedIds(frame[2], frame[4], params.certs, affectedIdsByCert);
          }
        }
      }

      const writer = TupleZstdWriter.toFile(tmpOut);
      let modified = false;
      let currentTable: string | null = null;
      let currentCols: string[] = [];

      try {
        for await (const frame of TupleZstdCodec.readFrames(fs.createReadStream(rawTmp))) {
          if (frame[0] === 'S') {
            schemas.set(frame[1], this.buildCollectionMeta(frame[1], frame[2]));
            await writer.writeFrame(frame);
            continue;
          }

          if (frame[0] === 'DDL') {
            const action = frame[3];
            const payload = frame[4] || {};
            if (action === 'create_collection' || action === 'update_collection') {
              const fields = Array.isArray(payload.schema) ? (payload.schema as SchemaField[]) : [];
              const prev = schemas.get(frame[2]);
              schemas.set(
                frame[2],
                this.buildCollectionMetaFromFields(
                  frame[2],
                  payload.id || prev?.id || `col_${frame[2]}`,
                  fields
                )
              );
            } else if (action === 'rename_collection') {
              const oldName = String(payload.oldName || '');
              const newName = String(payload.newName || frame[2]);
              const prev = oldName ? schemas.get(oldName) : schemas.get(newName);
              if (oldName && oldName !== newName) {
                schemas.delete(oldName);
              }
              const fields = Array.isArray(payload.schema)
                ? (payload.schema as SchemaField[])
                : prev?.schema || [];
              if (newName) {
                schemas.set(
                  newName,
                  this.buildCollectionMetaFromFields(
                    newName,
                    payload.id || prev?.id || `col_${newName}`,
                    fields
                  )
                );
              }
            } else if (action === 'delete_collection') {
              schemas.delete(frame[2]);
            }
            await writer.writeFrame(frame);
            continue;
          }

          if (frame[0] === 'T') {
            currentTable = frame[1];
            currentCols = frame[2];
            await writer.writeFrame(frame);
            continue;
          }

          if (frame[0] === 'R' && currentTable) {
            const rowObj = this.tupleToObj(currentCols, frame[1]);
            const action = this.transformRowForErasures(
              currentTable,
              rowObj,
              params.certs,
              schemas,
              affectedIdsByCert,
              deletedRecordPrefixes,
              deletedSpecificFileKeys
            );
            if (action.kind === 'drop') {
              modified = true;
              continue;
            }
            if (action.kind === 'modified') {
              modified = true;
              const nextTuple = currentCols.map((col) => action.row[col]);
              await writer.writeFrame(['R', nextTuple]);
              continue;
            }
            await writer.writeFrame(frame);
            continue;
          }

          if ((frame[0] === 'I' || frame[0] === 'U') && frame[4]) {
            const action = this.transformRowForErasures(
              frame[2],
              { ...frame[4] },
              params.certs,
              schemas,
              affectedIdsByCert,
              deletedRecordPrefixes,
              deletedSpecificFileKeys
            );
            if (action.kind === 'drop') {
              modified = true;
              continue;
            }
            if (action.kind === 'modified') {
              modified = true;
              await writer.writeFrame([frame[0], frame[1], frame[2], frame[3], action.row]);
              continue;
            }
            await writer.writeFrame(frame);
            continue;
          }

          await writer.writeFrame(frame);
        }

        const fin = await writer.finish();
        if (!modified) {
          return {
            modified: false,
            newRef: params.archiveRef,
            newSha256: downloaded.sha256,
            compressedBytes: downloaded.size,
            deletedRecordPrefixes,
            deletedSpecificFileKeys,
          };
        }

        if (params.verifyLease) {
          await params.verifyLease();
        }
        const newRef = params.buildReplacementKey(fin.sha256);
        await params.storage.putStream(
          newRef,
          fs.createReadStream(tmpOut),
          fin.compressedBytes,
          {
            contentType: 'application/zstd',
            sha256: fin.sha256,
          }
        );

        return {
          modified: true,
          newRef,
          newSha256: fin.sha256,
          compressedBytes: fin.compressedBytes,
          deletedRecordPrefixes,
          deletedSpecificFileKeys,
        };
      } catch (err: any) {
        await writer.abort(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
    } finally {
      await fs.promises.unlink(rawTmp).catch(() => {});
      await fs.promises.unlink(tmpOut).catch(() => {});
    }
  }

  private collectAffectedIds(
    tableName: string,
    row: Record<string, any>,
    certs: readonly ErasureCertificate[],
    affectedIdsByCert: Map<string, Set<string>>
  ): void {
    for (const cert of certs) {
      const set = affectedIdsByCert.get(cert.erasureId)!;
      for (const rule of cert.rules) {
        if (rule.collection !== tableName) continue;
        const val = this.getCaseInsensitive(row, rule.matchField);
        if (val !== undefined && val !== null && String(val) === cert.subjectId) {
          const recId = this.getCaseInsensitive(row, 'id');
          if (recId !== undefined && recId !== null) {
            set.add(String(recId));
          }
        }
      }
    }
  }

  private transformRowForErasures(
    tableName: string,
    row: Record<string, any>,
    certs: readonly ErasureCertificate[],
    schemas: ReadonlyMap<string, CollectionMeta>,
    affectedIdsByCert: ReadonlyMap<string, Set<string>>,
    deletedRecordPrefixes: string[],
    deletedSpecificFileKeys: string[]
  ): { kind: 'unchanged' } | { kind: 'drop' } | { kind: 'modified'; row: Record<string, any> } {
    let changed = false;
    const meta = schemas.get(tableName);

    for (const cert of certs) {
      const isUserSubject =
        cert.subjectCollection === '_users' ||
        cert.rules.some((r) => r.collection === '_users');

      // 1. Built-in IAM cascade on `_identities`, `_user_roles`, `_user_permissions`
      if (
        isUserSubject &&
        (tableName === '_identities' ||
          tableName === '_user_roles' ||
          tableName === '_user_permissions')
      ) {
        const uid = this.getCaseInsensitive(row, 'userId');
        if (uid !== undefined && uid !== null && String(uid) === cert.subjectId) {
          return { kind: 'drop' };
        }
      }

      // 2. Built-in log scrubbing on `_logs` / `_logs_archive`
      if (isUserSubject && (tableName === '_logs' || tableName === '_logs_archive')) {
        const aid = this.getCaseInsensitive(row, 'authId');
        if (aid !== undefined && aid !== null && String(aid) === cert.subjectId) {
          if (row.ip !== null || row.userAgent !== null) {
            row.ip = null;
            row.userAgent = null;
            changed = true;
          }
        }
      }

      // 3. Explicit erasure rules (`delete` vs `anonymize`)
      for (const rule of cert.rules) {
        if (rule.collection !== tableName) continue;
        const val = this.getCaseInsensitive(row, rule.matchField);
        if (val === undefined || val === null || String(val) !== cert.subjectId) continue;

        const recIdRaw = this.getCaseInsensitive(row, 'id');
        const recId = recIdRaw !== undefined && recIdRaw !== null ? String(recIdRaw) : null;
        if (recId) {
          affectedIdsByCert.get(cert.erasureId)?.add(recId);
        }

        if (rule.mode === 'delete') {
          if (recId) {
            if (meta?.id) deletedRecordPrefixes.push(`${meta.id}/${recId}/`);
            deletedRecordPrefixes.push(`${tableName}/${recId}/`);
          }
          return { kind: 'drop' };
        }

        if (rule.mode === 'anonymize') {
          const piiFields = this.resolveEffectivePiiFields(tableName, meta);
          for (const [fieldName, field] of piiFields.entries()) {
            const actualKey = this.findKeyCaseInsensitive(row, fieldName);
            if (!actualKey) continue;

            const isUserAvatar = tableName === '_users' && fieldName === 'avatar';
            if ((field.type === 'file' || isUserAvatar) && recId) {
              const fileNames = this.extractFileNames(row[actualKey]);
              for (const fn of fileNames) {
                if (meta?.id) deletedSpecificFileKeys.push(`${meta.id}/${recId}/${fn}`);
                if (isUserAvatar) deletedSpecificFileKeys.push(`c_users_system/${recId}/${fn}`);
                deletedSpecificFileKeys.push(`${tableName}/${recId}/${fn}`);
              }
            }

            const redacted = this.redactedValueForArchiveField(field, tableName, recId);
            if (row[actualKey] !== redacted) {
              row[actualKey] = redacted;
              changed = true;
            }
          }

          // Revoke credentials & JWT signing token on anonymized `_users` archive rows
          if (tableName === '_users') {
            const pwKey = this.findKeyCaseInsensitive(row, 'passwordHash');
            if (pwKey && row[pwKey] !== null) {
              row[pwKey] = null;
              changed = true;
            }
            const tkKey = this.findKeyCaseInsensitive(row, 'tokenKey');
            if (tkKey && row[tkKey] !== 'erased-revoked-token') {
              row[tkKey] = 'erased-revoked-token';
              changed = true;
            }
            const disKey = this.findKeyCaseInsensitive(row, 'disabled');
            if (disKey && row[disKey] !== true) {
              row[disKey] = true;
              changed = true;
            }
          }
        }
      }

      // 4. Surgical `_audit_logs` PII anonymization (preserve row & non-PII diff)
      if (tableName === '_audit_logs') {
        const affectedSet = affectedIdsByCert.get(cert.erasureId) || new Set([cert.subjectId]);
        const recordId = this.getCaseInsensitive(row, 'recordId');
        const authId = this.getCaseInsensitive(row, 'authId');
        const actorId = this.getCaseInsensitive(row, 'actorId');
        const matches =
          (recordId !== undefined && recordId !== null && affectedSet.has(String(recordId))) ||
          (authId !== undefined && authId !== null && String(authId) === cert.subjectId) ||
          (actorId !== undefined && actorId !== null && String(actorId) === cert.subjectId);

        if (matches) {
          const colName = String(this.getCaseInsensitive(row, 'collection') || '');
          const colMeta = schemas.get(colName);
          const piiFields = this.resolveEffectivePiiFields(colName, colMeta);
          const nextDiff = this.redactAuditDiffJson(row.diff, piiFields);
          const nextEmail =
            row.authEmail !== null && row.authEmail !== undefined
              ? ComplianceErasureService.ERASED_SENTINEL
              : null;

          if (
            row.authEmail !== nextEmail ||
            row.ip !== null ||
            row.userAgent !== null ||
            row.diff !== nextDiff
          ) {
            row.authEmail = nextEmail;
            row.ip = null;
            row.userAgent = null;
            row.diff = nextDiff;
            changed = true;
          }
        }
      }
    }

    return changed ? { kind: 'modified', row } : { kind: 'unchanged' };
  }

  private cloneSchemaMap(src: ReadonlyMap<string, CollectionMeta>): Map<string, CollectionMeta> {
    const out = new Map<string, CollectionMeta>();
    for (const [k, v] of src.entries()) {
      out.set(k, v);
    }
    return out;
  }

  private cloneAffectedIdsMap(src: ReadonlyMap<string, ReadonlySet<string>>): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const [k, v] of src.entries()) {
      out.set(k, new Set(v));
    }
    return out;
  }

  private copyChainStateInto(
    srcSchemas: ReadonlyMap<string, CollectionMeta>,
    srcAffected: ReadonlyMap<string, ReadonlySet<string>>,
    dstSchemas: Map<string, CollectionMeta>,
    dstAffected: Map<string, Set<string>>
  ): void {
    dstSchemas.clear();
    for (const [k, v] of srcSchemas.entries()) {
      dstSchemas.set(k, v);
    }
    for (const [k, v] of srcAffected.entries()) {
      let set = dstAffected.get(k);
      if (!set) {
        set = new Set<string>();
        dstAffected.set(k, set);
      }
      for (const id of v) set.add(id);
    }
  }

  private computeChainStateFingerprint(
    schemas: ReadonlyMap<string, CollectionMeta>,
    affectedIdsByCert: ReadonlyMap<string, ReadonlySet<string>>
  ): string {
    const schemaParts = Array.from(schemas.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([name, meta]) =>
          `${name}:${meta.id}:${Array.from(meta.piiFields.keys()).sort().join(',')}`
      );
    const affectedParts = Array.from(affectedIdsByCert.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([cid, set]) => `${cid}=${Array.from(set).sort().join(',')}`);
    return crypto
      .createHash('sha256')
      .update(`${schemaParts.join('|')}#${affectedParts.join('|')}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
  }

  private replaceHashInArchiveKey(archiveRef: string, newSha256: string): string {
    const hash8 = newSha256.slice(0, 8);
    if (/_[0-9a-f]{8}\.nsb\.zst$/i.test(archiveRef)) {
      return archiveRef.replace(/_[0-9a-f]{8}\.nsb\.zst$/i, `_${hash8}.nsb.zst`);
    }
    return archiveRef.replace(/\.nsb\.zst$/i, `_${hash8}.nsb.zst`);
  }

  private async deleteLiveFilesMatching(
    objectStorage: IObjectStorageDriver,
    prefixes: readonly string[],
    specificKeys: readonly string[]
  ): Promise<number> {
    if (prefixes.length === 0 && specificKeys.length === 0) return 0;
    const exactSet = new Set(specificKeys);
    const liveObjects = await objectStorage.listObjects('');
    let deleted = 0;

    for (const obj of liveObjects) {
      if (exactSet.has(obj.key) || prefixes.some((p) => obj.key.startsWith(p))) {
        await objectStorage.deleteObject(obj.key);
        deleted++;
      }
    }
    return deleted;
  }

  private resolveEffectivePiiFields(
    collectionName: string,
    meta?: CollectionMeta
  ): Map<string, SchemaField> {
    const pii = new Map<string, SchemaField>();
    if (meta) {
      for (const [k, f] of meta.piiFields.entries()) {
        pii.set(k, f);
      }
    }
    if (collectionName === '_users') {
      for (const builtIn of FieldPiiClassifier.DEFAULT_USERS_PII_FIELDS) {
        const explicitlyOverridden = meta?.schema.find((f) => f.name === builtIn);
        if (explicitlyOverridden && explicitlyOverridden.isPII === false) {
          continue;
        }
        if (!pii.has(builtIn)) {
          pii.set(builtIn, {
            id: `f_usr_${builtIn}`,
            name: builtIn,
            type: builtIn === 'email' ? 'email' : builtIn === 'metadata' ? 'json' : 'text',
            isPII: true,
          });
        }
      }
    }
    return pii;
  }

  private redactAuditDiffJson(rawDiff: any, piiFields: ReadonlyMap<string, SchemaField>): string {
    let parsed: Record<string, any>;
    if (typeof rawDiff === 'string') {
      try {
        parsed = JSON.parse(rawDiff || '{}');
      } catch {
        return rawDiff;
      }
    } else if (rawDiff && typeof rawDiff === 'object') {
      parsed = { ...rawDiff };
    } else {
      return '{}';
    }

    const piiLower = new Set<string>(Array.from(piiFields.keys()).map((k) => k.toLowerCase()));
    const nextDiff: Record<string, any> = {};

    for (const [k, entry] of Object.entries(parsed)) {
      if (piiLower.has(k.toLowerCase())) {
        nextDiff[k] = {
          old: ComplianceErasureService.ERASED_SENTINEL,
          new: ComplianceErasureService.ERASED_SENTINEL,
        };
      } else {
        nextDiff[k] = entry;
      }
    }

    return JSON.stringify(nextDiff);
  }

  private redactedValueForField(
    field: SchemaField,
    dialectName: string,
    collectionName?: string,
    recId?: string | null
  ): any {
    if (collectionName === '_users' && field.name === 'avatar') return null;
    if (collectionName === '_users' && field.name === 'email') return null;
    if (field.type === 'json') return '{}';
    if (field.type === 'file') return field.required ? '' : null;
    if (field.type === 'number') return field.required ? 0 : null;
    if (field.type === 'date') return field.required ? '' : null;
    if (field.type === 'bool') return dialectName === 'postgres' ? false : 0;
    // Collection fields with inline UNIQUE (even nullable ones on MSSQL) always receive
    // deterministic per-record non-PII placeholders so multi-record anonymization never collides.
    if (field.unique) {
      const suffix = recId || 'anon';
      return field.type === 'email'
        ? `erased-${suffix}@redacted.invalid`
        : `[ERASED:${suffix}]`;
    }
    return ComplianceErasureService.ERASED_SENTINEL;
  }

  private redactedValueForArchiveField(
    field: SchemaField,
    collectionName?: string,
    recId?: string | null
  ): any {
    if (collectionName === '_users' && field.name === 'avatar') return null;
    if (collectionName === '_users' && field.name === 'email') return null;
    if (field.type === 'json') return '{}';
    if (field.type === 'file') return field.required ? '' : null;
    if (field.type === 'number') return field.required ? 0 : null;
    if (field.type === 'date') return field.required ? '' : null;
    if (field.type === 'bool') return false;
    if (field.unique) {
      const suffix = recId || 'anon';
      return field.type === 'email'
        ? `erased-${suffix}@redacted.invalid`
        : `[ERASED:${suffix}]`;
    }
    return ComplianceErasureService.ERASED_SENTINEL;
  }

  private extractFileNames(raw: unknown): string[] {
    if (!raw) return [];
    if (Array.isArray(raw)) {
      return raw.map((x) => String(x || '').trim()).filter(Boolean);
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return [];
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            return parsed.map((x) => String(x || '').trim()).filter(Boolean);
          }
        } catch {
          // Treat as single filename
        }
      }
      return [trimmed];
    }
    return [];
  }

  private buildCollectionMeta(name: string, payload: BackupSchemaFramePayload): CollectionMeta {
    return this.buildCollectionMetaFromFields(name, payload.id, payload.schema || []);
  }

  private buildCollectionMetaFromFields(
    name: string,
    id: string,
    schema: readonly SchemaField[]
  ): CollectionMeta {
    const piiFields = new Map<string, SchemaField>();
    const piiFileFields: SchemaField[] = [];
    for (const f of schema) {
      if (f?.name && FieldPiiClassifier.isPII(f, name)) {
        piiFields.set(f.name, f);
        if (f.type === 'file') {
          piiFileFields.push(f);
        }
      }
    }
    return { id, name, schema, piiFields, piiFileFields };
  }

  private async loadCollectionMetaMap(driver: IDatabaseDriver): Promise<Map<string, CollectionMeta>> {
    const map = new Map<string, CollectionMeta>();
    if (!(await this.tableExists(driver, '_collections'))) return map;
    const rows = await driver.prepare('SELECT id, name, schema FROM _collections').all<any>();
    for (const r of rows || []) {
      const name = String(r.name || '');
      if (!name) continue;
      let schema: SchemaField[] = [];
      try {
        schema = typeof r.schema === 'string' ? JSON.parse(r.schema || '[]') : r.schema || [];
      } catch {
        schema = [];
      }
      map.set(name, this.buildCollectionMetaFromFields(name, String(r.id || ''), schema));
    }
    return map;
  }

  private async loadCollectionsForFts(driver: IDatabaseDriver): Promise<any[]> {
    if (!(await this.tableExists(driver, '_collections'))) return [];
    const rows = await driver.prepare('SELECT * FROM _collections').all<any>();
    return (rows || []).map((r) => ({
      ...r,
      system: TableCatalog.toStrictBoolean(r.system),
      rlsEnabled: TableCatalog.toStrictBoolean(r.rlsEnabled),
      schema: typeof r.schema === 'string' ? JSON.parse(r.schema || '[]') : r.schema || [],
      indexes: typeof r.indexes === 'string' ? JSON.parse(r.indexes || '[]') : r.indexes || [],
      options: typeof r.options === 'string' ? JSON.parse(r.options || '{}') : r.options || {},
    }));
  }

  private tupleToObj(cols: readonly string[], values: readonly any[]): Record<string, any> {
    const obj: Record<string, any> = {};
    for (let i = 0; i < cols.length; i++) {
      obj[cols[i]] = values[i];
    }
    return obj;
  }

  private findKeyCaseInsensitive(obj: Record<string, any>, target: string): string | undefined {
    if (target in obj) return target;
    const lower = target.toLowerCase();
    for (const k of Object.keys(obj)) {
      if (k.toLowerCase() === lower) return k;
    }
    return undefined;
  }

  private getCaseInsensitive(obj: Record<string, any>, target: string): any {
    const key = this.findKeyCaseInsensitive(obj, target);
    return key ? obj[key] : undefined;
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

  private async withFencedLease<T>(
    leaseManager: ILeaseManager | undefined,
    leaseKey: string,
    fn: (verifyLease: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    if (!leaseManager) return await fn(async () => {});
    const ttlMs = 60_000;
    const lease = await leaseManager.acquire(leaseKey, ttlMs);
    if (!lease) {
      throw new AppError(
        `Another backup/erasure operation already holds lease '${leaseKey}'`,
        409,
        undefined,
        ErrorCode.BACKUP_LEASE_CONFLICT
      );
    }
    let currentLease = lease;
    let leaseLost = false;
    const verifyLease = async (): Promise<void> => {
      if (leaseLost) {
        throw new AppError(
          `Backup lease '${leaseKey}' was lost mid-operation; aborting commit/delete`,
          409,
          undefined,
          ErrorCode.BACKUP_LEASE_CONFLICT
        );
      }
      const renewed = await leaseManager.renew(currentLease, ttlMs).catch(() => null);
      if (!renewed) {
        leaseLost = true;
        throw new AppError(
          `Backup lease '${leaseKey}' renewal failed mid-operation; aborting commit/delete`,
          409,
          undefined,
          ErrorCode.BACKUP_LEASE_CONFLICT
        );
      }
      currentLease = renewed;
    };
    const timer = setInterval(() => {
      if (leaseLost) return;
      void leaseManager
        .renew(currentLease, ttlMs)
        .then((r) => {
          if (r) currentLease = r;
          else leaseLost = true;
        })
        .catch(() => {
          leaseLost = true;
        });
    }, Math.floor(ttlMs / 3));
    timer.unref?.();
    try {
      return await fn(verifyLease);
    } finally {
      clearInterval(timer);
      if (!leaseLost) {
        await leaseManager.release(currentLease).catch(() => {});
      }
    }
  }
}
