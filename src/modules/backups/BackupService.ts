import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ErrorCode } from '@nodestackapp/contracts';
import type { ILeaseManager } from '../../contracts/distributed';
import type { IObjectStorageDriver } from '../../contracts/storage';
import type { AppManager } from '../../control-plane/tenants/AppManager';
import { AppRegistry } from '../../control-plane/tenants/AppRegistry';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { ISecretVault } from '../../kernel/crypto/AesGcmCryptoService';
import { AppError, NotFoundError } from '../../kernel/errors/AppError';
import { generateUlid } from '../../kernel/id';
import { DatabaseConfigService } from '../datastore/database/config/DatabaseConfigService';
import type { IDatabaseDriver } from '../datastore/database/drivers/IDatabaseDriver';
import { MigrationRunner } from '../datastore/database/migrations/MigrationRunner';
import type { FtsService } from '../datastore/records/FtsService';
import { BackupJournalManager } from './BackupJournalManager';
import { BaseEngine } from './BaseEngine';
import { BlobPoolManager } from './BlobPoolManager';
import { ComplianceErasureService } from './ComplianceErasureService';
import { DeltaEngine, type DeltaChainSource } from './DeltaEngine';
import { RetentionEngine } from './RetentionEngine';
import { SyntheticCompactor } from './SyntheticCompactor';
import { LocalBackupStorage } from './storage/LocalBackupStorage';
import { S3BackupStorage, type S3BackupStorageOptions } from './storage/S3BackupStorage';
import { TupleZstdCodec } from './TupleZstdCodec';
import {
  BACKUP_FORMAT_VERSION,
  NODESTACK_BACKUP_SERVER_VERSION,
  type BackupInspectResult,
  type BackupListItem,
  type BackupRetentionPolicy,
  type BackupS3Config,
  type BackupStorageTestResult,
  type BackupTargetName,
  type BackupTargetOutcome,
  type BackupTopologyNode,
  type BackupTopologyView,
  type BackupWireFrame,
  type CompactionResult,
  type CreateBackupOptions,
  type CreateBackupResult,
  type ErasureCertificate,
  type FilesManifest,
  type HostBackupManifest,
  type IBackupStorage,
  type RestoreBackupOptions,
  type RestoreBackupResult,
  type RetentionGcResult,
  type ScrubArchivesResult,
  type SubjectErasureOptions,
  type SubjectErasureResult,
  type TenantOrSystemSnapshotManifest,
  type TenantPurgeResult,
} from './types';

const BACKUP_VAULT_CANARY_PLAINTEXT = 'nodestack-backup-vault-canary-v1';
const BACKUP_VAULT_CANARY_CONTEXT = 'nodestack-backup-canary-v1';

export interface BackupTenantRuntimeAdapter {
  readonly slug: string;
  readonly driver: IDatabaseDriver;
  readonly objectStorage: IObjectStorageDriver;
  readonly ftsService?: FtsService;
  readonly migrationRunner?: MigrationRunner;
  readonly runExclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly onPostRestore?: () => Promise<void>;
}

export interface BackupServiceOptions {
  readonly config: ConfigService;
  readonly registry?: AppRegistry;
  readonly appManager?: AppManager;
  readonly systemDriver?: IDatabaseDriver;
  readonly leaseManager?: ILeaseManager;
  readonly secretVault?: ISecretVault;
  readonly localStorage?: IBackupStorage;
  readonly s3Storage?: IBackupStorage;
  readonly defaultTargets?: readonly BackupTargetName[];
  readonly scratchDir?: string;
  /** Automatic Synthetic Full compaction threshold in deltas (default: 7; 0 disables auto-compaction) */
  readonly compactEveryDeltas?: number;
  /** Optional direct tenant resolver for Cold DR CLI or custom drivers */
  readonly resolveTenantAdapter?: (slug: string) => Promise<BackupTenantRuntimeAdapter>;
  /** Optional list of tenant slugs for Cold DR CLI */
  readonly listTenantSlugs?: () => Promise<string[]>;
}

/**
 * Unified NodeStack Backup & Restore Orchestrator supporting:
 * - Tenant-isolated (`tenants/<slug>/`) & Host pointer (`host/<id>/manifest.json`) backups
 * - LocalFS & S3-compatible dual-target uploads (with `'partial'` fault handling)
 * - Streaming Base capture/restore across SQLite, PostgreSQL, and MSSQL
 * - Stateless `BlobPoolManager` incremental file sync
 * - Timeline fork safety, forward schema upgrades, and Cold Host DR secret verification
 */
export class BackupService {
  /** Computes a non-sensitive 8-byte (16 hex char) secret fingerprint for Cold DR verification. */
  public static computeSecretFingerprint(secret: string, context: string): string {
    return crypto.createHmac('sha256', context).update(secret, 'utf8').digest('hex').slice(0, 16);
  }

  /** Formats canonical timestamped backup IDs: `nsbak_<YYYYMMDDTHHMMSSZ>_<shortUlid>`. */
  public static generateSnapshotId(now: Date = new Date()): string {
    const stamp = now
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z');
    const shortId = generateUlid(now.getTime()).slice(-8);
    return `nsbak_${stamp}_${shortId}`;
  }

  /**
   * Resolves Backup S3 config from Tier 2 environment variables with automatic fallback
   * to `NODESTACK_S3_*` under `NODESTACK_BACKUP_S3_PREFIX` (default: `backups`).
   */
  public static resolveS3ConfigFromEnv(
    config?: ConfigService,
    env: NodeJS.ProcessEnv = process.env
  ): S3BackupStorageOptions | null {
    const bucket = (env.NODESTACK_BACKUP_S3_BUCKET || env.NODESTACK_S3_BUCKET || '').trim();
    const accessKeyId = (
      env.NODESTACK_BACKUP_S3_ACCESS_KEY_ID ||
      env.NODESTACK_S3_ACCESS_KEY_ID ||
      ''
    ).trim();
    const secretAccessKey = (
      env.NODESTACK_BACKUP_S3_SECRET_ACCESS_KEY ||
      env.NODESTACK_S3_SECRET_ACCESS_KEY ||
      ''
    ).trim();

    if (!bucket || !accessKeyId || !secretAccessKey) {
      return null;
    }

    const endpoint =
      (env.NODESTACK_BACKUP_S3_ENDPOINT || env.NODESTACK_S3_ENDPOINT || '').trim() || undefined;
    const region = (
      env.NODESTACK_BACKUP_S3_REGION ||
      env.NODESTACK_S3_REGION ||
      'us-east-1'
    ).trim();
    const rawForcePath =
      env.NODESTACK_BACKUP_S3_FORCE_PATH_STYLE ?? env.NODESTACK_S3_FORCE_PATH_STYLE;
    const forcePathStyle =
      rawForcePath !== undefined && rawForcePath.trim() !== ''
        ? ['true', '1', 'yes'].includes(rawForcePath.trim().toLowerCase())
        : Boolean(endpoint);
    const prefix = (env.NODESTACK_BACKUP_S3_PREFIX || 'backups').trim() || 'backups';

    const allowedInternalHosts =
      config?.s3AllowedInternalHosts ??
      (env.NODESTACK_S3_ALLOWED_INTERNAL_HOSTS
        ? env.NODESTACK_S3_ALLOWED_INTERNAL_HOSTS.split(',')
            .map((h) => h.trim().toLowerCase())
            .filter(Boolean)
        : []);

    return {
      bucket,
      region,
      endpoint,
      accessKeyId,
      secretAccessKey,
      forcePathStyle,
      prefix,
      allowedInternalHosts,
    };
  }

  /** Resolves default backup targets from `NODESTACK_BACKUP_TARGETS` (default: `['local']`). */
  public static resolveTargetsFromEnv(env: NodeJS.ProcessEnv = process.env): BackupTargetName[] {
    const raw = (env.NODESTACK_BACKUP_TARGETS || 'local').trim().toLowerCase();
    const parsed = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is BackupTargetName => s === 'local' || s === 's3');
    return parsed.length > 0 ? Array.from(new Set(parsed)) : ['local'];
  }

  private readonly config: ConfigService;
  private readonly registry?: AppRegistry;
  private readonly appManager?: AppManager;
  private readonly systemDriverOverride?: IDatabaseDriver;
  private readonly leaseManager?: ILeaseManager;
  private readonly secretVault: ISecretVault;
  private readonly baseEngine = new BaseEngine();
  private readonly deltaEngine = new DeltaEngine(this.baseEngine);
  private readonly blobPool = new BlobPoolManager();
  private readonly compactor = new SyntheticCompactor();
  private readonly retentionEngine = new RetentionEngine(this.compactor);
  private readonly complianceErasure = new ComplianceErasureService(this.retentionEngine);
  private readonly storages = new Map<BackupTargetName, IBackupStorage>();
  private defaultTargets: readonly BackupTargetName[];
  private readonly scratchDir: string;
  private compactEveryDeltas: number;
  private readonly resolveTenantAdapterOverride?: (slug: string) => Promise<BackupTenantRuntimeAdapter>;
  private readonly listTenantSlugsOverride?: () => Promise<string[]>;

  constructor(options: BackupServiceOptions) {
    this.config = options.config;
    this.registry = options.registry;
    this.appManager = options.appManager;
    this.systemDriverOverride = options.systemDriver;
    this.leaseManager = options.leaseManager;
    this.secretVault = options.secretVault || options.config.getSecretVault();
    this.scratchDir = options.scratchDir || path.join(options.config.backupsDir, '.tmp');
    this.compactEveryDeltas =
      options.compactEveryDeltas !== undefined
        ? Math.max(0, Math.floor(options.compactEveryDeltas))
        : RetentionEngine.DEFAULT_COMPACT_EVERY_DELTAS;
    this.resolveTenantAdapterOverride = options.resolveTenantAdapter;
    this.listTenantSlugsOverride = options.listTenantSlugs;

    const localStorage = options.localStorage ?? new LocalBackupStorage(options.config.backupsDir);
    this.storages.set('local', localStorage);

    if (options.s3Storage) {
      this.storages.set('s3', options.s3Storage);
    } else {
      const envS3 = BackupService.resolveS3ConfigFromEnv(options.config);
      if (envS3) {
        this.storages.set('s3', new S3BackupStorage(envS3));
      }
    }

    this.defaultTargets = options.defaultTargets ?? BackupService.resolveTargetsFromEnv();
  }

  public setStorage(target: BackupTargetName, storage: IBackupStorage): void {
    this.storages.set(target, storage);
  }

  public configureS3(s3Config: BackupS3Config): S3BackupStorage {
    const s3 = new S3BackupStorage({
      ...s3Config,
      allowedInternalHosts:
        s3Config.allowedInternalHosts ?? this.config.s3AllowedInternalHosts,
    });
    this.storages.set('s3', s3);
    return s3;
  }

  public clearS3(): void {
    this.storages.delete('s3');
  }

  public setDefaultTargets(targets: readonly BackupTargetName[]): void {
    if (targets.length > 0) {
      this.defaultTargets = [...targets];
    }
  }

  public setCompactEveryDeltas(count: number): void {
    this.compactEveryDeltas = Math.max(0, Math.floor(count));
  }

  public getStorage(target: BackupTargetName): IBackupStorage | undefined {
    return this.storages.get(target);
  }

  /**
   * Deletes a single backup manifest by ID (compact-before-prune safe when other kept snapshots
   * depend on its base or deltas).
   */
  public async deleteBackup(
    backupId: string,
    options?: {
      readonly scope?: 'tenant' | 'host' | 'system';
      readonly tenant?: string;
      readonly targets?: readonly BackupTargetName[];
      readonly force?: boolean;
    }
  ): Promise<{ backupId: string; deletedTargets: BackupTargetName[] }> {
    const targetNames =
      options?.targets && options.targets.length > 0 ? options.targets : this.defaultTargets;
    const storages = this.resolveTargetStorages(targetNames);
    const deletedTargets: BackupTargetName[] = [];

    // Preflight across all requested targets so pinned or host-referenced snapshots fail atomically
    const locatedEntries: Array<{
      storage: IBackupStorage;
      located: { key: string; manifest: HostBackupManifest | TenantOrSystemSnapshotManifest };
    }> = [];
    for (const storage of storages) {
      let located: { key: string; manifest: HostBackupManifest | TenantOrSystemSnapshotManifest };
      try {
        located = await this.locateManifest(storage, backupId, options?.scope, options?.tenant);
      } catch {
        continue;
      }

      if (located.manifest.pinned && !options?.force) {
        throw new AppError(
          `Backup '${backupId}' is pinned. Unpin or pass force=true to delete.`,
          409,
          undefined,
          ErrorCode.CONFLICT
        );
      }

      if (located.manifest.scope !== 'host') {
        const referencingHosts = await this.findReferencingHostBackups(
          storage,
          located.manifest,
          located.key
        );
        if (referencingHosts.length > 0) {
          throw new AppError(
            `Cannot delete ${located.manifest.scope} backup '${backupId}' because it is referenced by host backup(s): ${referencingHosts.join(', ')}. Delete the referencing host backup(s) first.`,
            409,
            undefined,
            ErrorCode.CONFLICT
          );
        }
      }

      locatedEntries.push({ storage, located });
    }

    for (const { storage, located } of locatedEntries) {
      const leaseKey =
        located.manifest.scope === 'host'
          ? 'backup:lock:host'
          : located.manifest.scope === 'system'
            ? 'backup:lock:system'
            : `backup:lock:tenant:${located.manifest.tenant || options?.tenant || 'default'}`;

      await this.withRenewedLease(leaseKey, async (verifyLease) => {
        if (located.manifest.scope !== 'host') {
          const manifest = located.manifest;
          // Re-check under lease to prevent TOCTOU races with concurrent host backups
          const referencingHosts = await this.findReferencingHostBackups(
            storage,
            manifest,
            located.key
          );
          if (referencingHosts.length > 0) {
            throw new AppError(
              `Cannot delete ${manifest.scope} backup '${backupId}' because it is referenced by host backup(s): ${referencingHosts.join(', ')}. Delete the referencing host backup(s) first.`,
              409,
              undefined,
              ErrorCode.CONFLICT
            );
          }

          await this.deleteScopedSnapshotOnStorage(storage, located.key, manifest, verifyLease);
          deletedTargets.push(storage.name);
          return;
        }

        // Host backup deletion: remove the host manifest, then cascade-delete its internal child
        // system & tenant snapshots (compacting any newer tenant deltas that depend on them first).
        const hostManifest = located.manifest;
        await verifyLease();
        if (await storage.delete(located.key)) {
          deletedTargets.push(storage.name);
        }

        // 1. Cascade-delete internal system child snapshot
        if (hostManifest.systemSnapshot?.manifestRef) {
          await this.withRenewedLease('backup:lock:system', async (childVerifyLease) => {
            const combinedVerify = async () => {
              await verifyLease();
              await childVerifyLease();
            };
            const buf = await storage.getBuffer(hostManifest.systemSnapshot.manifestRef);
            if (!buf) return;
            try {
              const childManifest = JSON.parse(
                buf.toString('utf8')
              ) as TenantOrSystemSnapshotManifest;
              const otherRefs = await this.findReferencingHostBackups(
                storage,
                childManifest,
                hostManifest.systemSnapshot.manifestRef
              );
              if (otherRefs.length === 0) {
                await this.deleteScopedSnapshotOnStorage(
                  storage,
                  hostManifest.systemSnapshot.manifestRef,
                  childManifest,
                  combinedVerify
                );
              }
            } catch {
              // Ignore corrupt child manifest
            }
          });
        }

        // 2. Cascade-delete internal tenant child snapshots in deterministic order
        const tenantEntries = Object.entries(hostManifest.tenantSnapshots || {}).sort(([a], [b]) =>
          a.localeCompare(b)
        );
        for (const [slug, ptr] of tenantEntries) {
          if (ptr.purged || !ptr.manifestRef) continue;
          await this.withRenewedLease(`backup:lock:tenant:${slug}`, async (childVerifyLease) => {
            const combinedVerify = async () => {
              await verifyLease();
              await childVerifyLease();
            };
            const buf = await storage.getBuffer(ptr.manifestRef);
            if (!buf) return;
            try {
              const childManifest = JSON.parse(
                buf.toString('utf8')
              ) as TenantOrSystemSnapshotManifest;
              const otherRefs = await this.findReferencingHostBackups(
                storage,
                childManifest,
                ptr.manifestRef
              );
              if (otherRefs.length === 0) {
                await this.deleteScopedSnapshotOnStorage(
                  storage,
                  ptr.manifestRef,
                  childManifest,
                  combinedVerify
                );
              }
            } catch {
              // Ignore corrupt child manifest
            }
          });
        }
      });
    }

    if (deletedTargets.length === 0) {
      throw new NotFoundError(`Backup '${backupId}' not found on requested targets`);
    }
    return { backupId, deletedTargets };
  }

  private async deleteScopedSnapshotOnStorage(
    storage: IBackupStorage,
    manifestKey: string,
    manifest: TenantOrSystemSnapshotManifest,
    verifyLease: () => Promise<void>
  ): Promise<boolean> {
    const prefix =
      manifest.scope === 'tenant'
        ? `tenants/${manifest.tenant || 'default'}/snapshots/`
        : 'system/snapshots/';
    const snapDirPrefix = manifestKey.slice(0, manifestKey.lastIndexOf('/') + 1);
    const objs = await storage.list(prefix);
    const others: Array<{ manifestRef: string; manifest: TenantOrSystemSnapshotManifest }> = [];
    for (const obj of objs) {
      if (!obj.key.endsWith('/manifest.json') || obj.key === manifestKey) continue;
      try {
        const buf = await storage.getBuffer(obj.key);
        if (!buf) continue;
        others.push({ manifestRef: obj.key, manifest: JSON.parse(buf.toString('utf8')) });
      } catch {
        // ignore
      }
    }
    // Compact any surviving snapshot that depends on this snapshot's base or delta
    const dependents = others
      .filter(
        (o) =>
          (o.manifest.deltaRefs || []).length > 0 &&
          (((manifest.deltaRefs || []).length === 0 && o.manifest.baseRef === manifest.baseRef) ||
            (o.manifest.deltaRefs || []).some((d) => d.ref.startsWith(snapDirPrefix)))
      )
      .sort((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt));

    if (dependents.length > 0) {
      await this.compactor.compactSnapshot({
        storage,
        manifestRef: dependents[0].manifestRef,
        manifest: dependents[0].manifest,
        scratchDir: this.scratchDir,
        verifyLease,
        siblingSnapshots: others.filter((o) => o.manifest.id !== dependents[0].manifest.id),
      });
    }
    await verifyLease();
    if (manifest.filesManifestRef) {
      await storage.delete(manifest.filesManifestRef).catch(() => {});
    }
    await verifyLease();
    return await storage.delete(manifestKey);
  }

  private isHostOwnedSnapshot(manifest: TenantOrSystemSnapshotManifest): boolean {
    if (manifest.hostBackupId) return true;
    if (manifest.scope === 'tenant' && manifest.tenant && manifest.id.endsWith(`_${manifest.tenant}`)) {
      return true;
    }
    return false;
  }

  private async findReferencingHostBackups(
    storage: IBackupStorage,
    manifest: TenantOrSystemSnapshotManifest,
    manifestKey: string
  ): Promise<string[]> {
    const referencing: string[] = [];
    const objs = await storage.list('host/');
    for (const obj of objs) {
      if (!obj.key.endsWith('/manifest.json')) continue;
      try {
        const buf = await storage.getBuffer(obj.key);
        if (!buf) continue;
        const parsed = JSON.parse(buf.toString('utf8')) as HostBackupManifest;
        if (parsed.scope !== 'host') continue;
        if (manifest.scope === 'system') {
          if (
            parsed.systemSnapshot?.id === manifest.id ||
            parsed.systemSnapshot?.manifestRef === manifestKey
          ) {
            referencing.push(parsed.id);
          }
        } else {
          const slug = manifest.tenant || 'default';
          const ptr = parsed.tenantSnapshots?.[slug];
          if (
            ptr &&
            !ptr.purged &&
            (ptr.id === manifest.id || ptr.manifestRef === manifestKey)
          ) {
            referencing.push(parsed.id);
          }
        }
      } catch {
        // Ignore unreadable host manifest
      }
    }
    return referencing;
  }

  public async testStorage(target: BackupTargetName): Promise<BackupStorageTestResult> {
    const storage = this.storages.get(target);
    if (!storage) {
      return {
        ok: false,
        target,
        latencyMs: 0,
        error: `Backup storage target '${target}' is not configured`,
      };
    }
    return await storage.testConnection();
  }

  /**
   * Manually compacts an incremental snapshot chain (`base + delta_1..N`) into a fresh
   * standalone base archive (`base_tl<tl>_<seq>_<hash8>.nsb.zst`) off-DB using `node:sqlite`.
   */
  public async compactBackup(options: {
    readonly scope: 'tenant' | 'host' | 'system';
    readonly tenant?: string;
    readonly backupId?: string;
    readonly targets?: readonly BackupTargetName[];
  }): Promise<CompactionResult[]> {
    const targetNames =
      options.targets && options.targets.length > 0 ? options.targets : this.defaultTargets;
    const storages = this.resolveTargetStorages(targetNames);
    const results: CompactionResult[] = [];

    for (const storage of storages) {
      if (options.scope === 'host') {
        // Compact system latest + all tenant latest snapshots (including host-owned children)
        const sysList = await this.listBackups({
          source: storage.name,
          scope: 'system',
          includeHostChildren: true,
        });
        if (sysList.length > 0) {
          const sysRes = await this.compactScopedTarget(storage, 'system', undefined, sysList[0].id);
          if (sysRes) results.push(sysRes);
        }
        const slugs = await this.discoverTenantSlugsOnStorage(storage);
        for (const slug of slugs) {
          const tList = await this.listBackups({
            source: storage.name,
            scope: 'tenant',
            tenant: slug,
            includeHostChildren: true,
          });
          if (tList.length > 0) {
            const tRes = await this.compactScopedTarget(storage, 'tenant', slug, tList[0].id);
            if (tRes) results.push(tRes);
          }
        }
      } else {
        const slug = options.scope === 'tenant' ? (options.tenant || 'default').trim() : undefined;
        let targetBackupId = options.backupId;
        if (!targetBackupId) {
          const list = await this.listBackups({
            source: storage.name,
            scope: options.scope,
            tenant: slug,
          });
          if (list.length === 0) continue;
          targetBackupId = list[0].id;
        }
        const res = await this.compactScopedTarget(storage, options.scope, slug, targetBackupId);
        if (res) results.push(res);
      }
    }

    return results;
  }

  /**
   * Executes policy-driven retention pruning, compact-before-prune, and lease-fenced
   * Mark-and-Sweep GC across the requested target storages.
   */
  public async runRetentionGc(options: {
    readonly scope: 'tenant' | 'host' | 'system';
    readonly tenant?: string;
    readonly targets?: readonly BackupTargetName[];
    readonly policy?: BackupRetentionPolicy;
    readonly nowMs?: number;
  }): Promise<RetentionGcResult[]> {
    const targetNames =
      options.targets && options.targets.length > 0 ? options.targets : this.defaultTargets;
    const storages = this.resolveTargetStorages(targetNames);
    const results: RetentionGcResult[] = [];

    for (const storage of storages) {
      results.push(
        await this.retentionEngine.runRetentionGc({
          storage,
          scope: options.scope,
          tenantSlug: options.scope === 'tenant' ? (options.tenant || 'default').trim() : undefined,
          policy: options.policy,
          leaseManager: this.leaseManager,
          scratchDir: this.scratchDir,
          nowMs: options.nowMs,
        })
      );
    }
    return results;
  }

  /**
   * Whole-tenant compliance purge (`backups purge-tenant`): deletes all tenant backup
   * objects (`bases/`, `snapshots/`, `blobs/`, `erasures/`) and marks host manifests `purged: true`.
   */
  public async purgeTenant(options: {
    readonly tenantSlug: string;
    readonly requestedBy: string;
    readonly reason: string;
    readonly targets?: readonly BackupTargetName[];
  }): Promise<TenantPurgeResult> {
    const targetNames =
      options.targets && options.targets.length > 0 ? options.targets : this.defaultTargets;
    const storages = this.resolveTargetStorages(targetNames);

    return await this.complianceErasure.purgeTenant({
      tenantSlug: options.tenantSlug,
      storages,
      requestedBy: options.requestedBy,
      reason: options.reason,
      leaseManager: this.leaseManager,
    });
  }

  /**
   * Tier 1 synchronous end-user erasure (+ optional Tier 2 deep archive scrub).
   */
  public async eraseSubject(options: SubjectErasureOptions): Promise<SubjectErasureResult> {
    const targetNames =
      options.targets && options.targets.length > 0 ? options.targets : this.defaultTargets;
    const storages = this.resolveTargetStorages(targetNames);
    const adapter = await this.resolveTenantAdapter(options.tenantSlug);

    return await this.complianceErasure.eraseSubject({
      tenantSlug: options.tenantSlug,
      driver: adapter.driver,
      objectStorage: adapter.objectStorage,
      ftsService: adapter.ftsService,
      storages,
      jwtSecret: this.config.jwtSecret,
      subjectCollection: options.subjectCollection,
      subjectId: options.subjectId,
      rules: options.rules,
      requestedBy: options.requestedBy,
      reason: options.reason,
      scrubArchives: options.scrubArchives,
      scratchDir: this.scratchDir,
      leaseManager: this.leaseManager,
    });
  }

  /**
   * Tier 2 deep archive scrubbing across all pending `erasures/ers_*.json` certificates for a tenant.
   */
  public async scrubBackups(options: {
    readonly tenantSlug: string;
    readonly targets?: readonly BackupTargetName[];
  }): Promise<ScrubArchivesResult[]> {
    const targetNames =
      options.targets && options.targets.length > 0 ? options.targets : this.defaultTargets;
    const storages = this.resolveTargetStorages(targetNames);
    const results: ScrubArchivesResult[] = [];

    for (const storage of storages) {
      results.push(
        await this.complianceErasure.scrubArchives({
          storage,
          tenantSlug: options.tenantSlug,
          scratchDir: this.scratchDir,
          leaseManager: this.leaseManager,
        })
      );
    }
    return results;
  }

  public async listErasures(
    tenantSlug: string,
    source: BackupTargetName = 'local'
  ): Promise<ErasureCertificate[]> {
    const storage = this.requireStorage(source);
    return await this.complianceErasure.listErasures(storage, tenantSlug);
  }

  public async createBackup(options: CreateBackupOptions): Promise<CreateBackupResult> {
    const start = Date.now();
    const targetNames =
      options.targets && options.targets.length > 0 ? options.targets : this.defaultTargets;
    const resolvedTargets = this.resolveTargetStorages(targetNames);

    const backupId = BackupService.generateSnapshotId();
    const leaseKey =
      options.scope === 'host'
        ? 'backup:lock:host'
        : `backup:lock:tenant:${options.tenant || 'default'}`;

    return await this.withRenewedLease(leaseKey, async () => {
      if (options.scope === 'tenant') {
        const tenantSlug = (options.tenant || 'default').trim();
        const { manifest, outcomes } = await this.createTenantBackupInternal({
          backupId,
          tenantSlug,
          storages: resolvedTargets,
          includeFiles: options.includeFiles !== false,
          includeEphemeralTables: Boolean(options.includeEphemeralTables),
          preferReplica: Boolean(options.preferReplica),
          pin: Boolean(options.pin),
          label: options.label,
          timelineOverride: options.timeline,
          forceFull: Boolean(options.forceFull),
        });
        return {
          id: backupId,
          scope: 'tenant',
          tenant: tenantSlug,
          status: this.computeOverallStatus(outcomes),
          createdAt: manifest.createdAt,
          durationMs: Date.now() - start,
          targets: outcomes,
          manifest,
        };
      }

      // Host scope: system DB + all tenants + lightweight pointer host manifest
      const systemDriver = this.getSystemDriver();
      const systemBackupId = `${backupId}_sys`;
      const sysRes = await this.createSystemBackupInternal({
        backupId: systemBackupId,
        hostBackupId: backupId,
        driver: systemDriver,
        storages: resolvedTargets,
        pin: Boolean(options.pin),
        label: options.label,
        forceFull: Boolean(options.forceFull),
      });

      const tenantSlugs = await this.listAllTenantSlugs();
      const tenantSnapshots: HostBackupManifest['tenantSnapshots'] = {};
      const targetFailureMap = new Map<BackupTargetName, string[]>();

      const recordOutcomes = (outcomes: BackupTargetOutcome[]) => {
        for (const o of outcomes) {
          if (!o.ok) {
            const list = targetFailureMap.get(o.target) || [];
            list.push(o.error || 'Unknown error');
            targetFailureMap.set(o.target, list);
          }
        }
      };
      recordOutcomes(sysRes.outcomes);

      let hostTotalRecords = sysRes.manifest.stats?.totalRecords ?? 0;
      let hostTotalFiles = 0;
      let hostDbCompressedBytes = sysRes.manifest.stats?.dbCompressedBytes ?? 0;
      let hostFilesTotalBytes = 0;

      for (const slug of tenantSlugs) {
        const tenantBackupId = `${backupId}_${slug}`;
        const tRes = await this.createTenantBackupInternal({
          backupId: tenantBackupId,
          hostBackupId: backupId,
          tenantSlug: slug,
          storages: resolvedTargets,
          includeFiles: options.includeFiles !== false,
          includeEphemeralTables: Boolean(options.includeEphemeralTables),
          preferReplica: Boolean(options.preferReplica),
          pin: Boolean(options.pin),
          label: options.label,
          forceFull: Boolean(options.forceFull),
        });
        recordOutcomes(tRes.outcomes);
        hostTotalRecords += tRes.manifest.stats?.totalRecords ?? 0;
        hostTotalFiles += tRes.manifest.stats?.totalFiles ?? 0;
        hostDbCompressedBytes += tRes.manifest.stats?.dbCompressedBytes ?? 0;
        hostFilesTotalBytes += tRes.manifest.stats?.filesTotalBytes ?? 0;
        tenantSnapshots[slug] = {
          id: tenantBackupId,
          manifestRef: `tenants/${slug}/snapshots/${tenantBackupId}/manifest.json`,
          sha256: tRes.manifestSha256,
        };
      }

      const hostManifest: HostBackupManifest = {
        formatVersion: BACKUP_FORMAT_VERSION,
        serverVersion: NODESTACK_BACKUP_SERVER_VERSION,
        id: backupId,
        scope: 'host',
        createdAt: new Date().toISOString(),
        pinned: Boolean(options.pin),
        ...(options.label ? { label: options.label } : {}),
        encryption: { mode: 'none' },
        jwtSecretFingerprint: BackupService.computeSecretFingerprint(
          this.config.jwtSecret,
          'nodestack-jwt-fingerprint-v1'
        ),
        ...(this.config.apiKeySecret
          ? {
              apiKeySecretFingerprint: BackupService.computeSecretFingerprint(
                this.config.apiKeySecret,
                'nodestack-apikey-fingerprint-v1'
              ),
            }
          : {}),
        vaultCanary: this.secretVault.encryptSecret(
          BACKUP_VAULT_CANARY_PLAINTEXT,
          BACKUP_VAULT_CANARY_CONTEXT
        ),
        systemSnapshot: {
          id: systemBackupId,
          manifestRef: `system/snapshots/${systemBackupId}/manifest.json`,
          sha256: sysRes.manifestSha256,
        },
        tenantSnapshots,
        stats: {
          tenantCount: tenantSlugs.length,
          totalRecords: hostTotalRecords,
          totalFiles: hostTotalFiles,
          dbCompressedBytes: hostDbCompressedBytes,
          filesTotalBytes: hostFilesTotalBytes,
        },
      };

      const hostManifestBuf = Buffer.from(JSON.stringify(hostManifest, null, 2), 'utf8');
      const hostManifestKey = `host/${backupId}/manifest.json`;

      const finalOutcomes: BackupTargetOutcome[] = [];
      for (const storage of resolvedTargets) {
        const priorErrors = targetFailureMap.get(storage.name);
        if (priorErrors && priorErrors.length > 0) {
          finalOutcomes.push({
            target: storage.name,
            ok: false,
            error: priorErrors.join('; '),
          });
          continue;
        }
        try {
          await storage.putBuffer(hostManifestKey, hostManifestBuf, {
            contentType: 'application/json',
          });
          finalOutcomes.push({ target: storage.name, ok: true });
        } catch (err: any) {
          finalOutcomes.push({
            target: storage.name,
            ok: false,
            error: err?.message || String(err),
          });
        }
      }

      return {
        id: backupId,
        scope: 'host',
        status: this.computeOverallStatus(finalOutcomes),
        createdAt: hostManifest.createdAt,
        durationMs: Date.now() - start,
        targets: finalOutcomes,
        manifest: hostManifest,
      };
    });
  }

  public async listBackups(options?: {
    readonly source?: BackupTargetName | 'all';
    readonly scope?: 'tenant' | 'host' | 'system';
    readonly tenant?: string;
    /** Include internal child tenant snapshots created as part of a Host Backup (default: false). */
    readonly includeHostChildren?: boolean;
  }): Promise<BackupListItem[]> {
    const sourceOpt = options?.source || 'all';
    const sources: IBackupStorage[] =
      sourceOpt === 'all'
        ? Array.from(this.storages.values())
        : this.storages.has(sourceOpt)
          ? [this.storages.get(sourceOpt)!]
          : [];

    const items: BackupListItem[] = [];
    for (const storage of sources) {
      const prefixes: string[] = [];
      if (!options?.scope || options.scope === 'host') {
        prefixes.push('host/');
      }
      if (!options?.scope || options.scope === 'tenant') {
        prefixes.push(options?.tenant ? `tenants/${options.tenant}/snapshots/` : 'tenants/');
      }
      if (options?.scope === 'system') {
        prefixes.push('system/snapshots/');
      }

      for (const prefix of prefixes) {
        const objects = await storage.list(prefix);
        for (const obj of objects) {
          if (!obj.key.endsWith('/manifest.json')) continue;
          const buf = await storage.getBuffer(obj.key);
          if (!buf) continue;
          try {
            const parsed = JSON.parse(buf.toString('utf8')) as
              | HostBackupManifest
              | TenantOrSystemSnapshotManifest;
            if (parsed.scope === 'host') {
              const activeTenants = Object.values(parsed.tenantSnapshots || {}).filter(
                (p) => !p.purged
              );
              let dbCompressedBytes = parsed.stats?.dbCompressedBytes;
              let filesTotalBytes = parsed.stats?.filesTotalBytes;
              let totalRecords = parsed.stats?.totalRecords;
              let totalFiles = parsed.stats?.totalFiles;

              if (dbCompressedBytes === undefined) {
                dbCompressedBytes = 0;
                filesTotalBytes = 0;
                totalRecords = 0;
                totalFiles = 0;
                const childRefs: string[] = [];
                if (parsed.systemSnapshot?.manifestRef) {
                  childRefs.push(parsed.systemSnapshot.manifestRef);
                }
                for (const ptr of activeTenants) {
                  if (ptr.manifestRef) childRefs.push(ptr.manifestRef);
                }
                for (const ref of childRefs) {
                  try {
                    const cBuf = await storage.getBuffer(ref);
                    if (!cBuf) continue;
                    const cManifest = JSON.parse(
                      cBuf.toString('utf8')
                    ) as TenantOrSystemSnapshotManifest;
                    dbCompressedBytes += cManifest.stats?.dbCompressedBytes ?? 0;
                    filesTotalBytes += cManifest.stats?.filesTotalBytes ?? 0;
                    totalRecords += cManifest.stats?.totalRecords ?? 0;
                    totalFiles += cManifest.stats?.totalFiles ?? 0;
                  } catch {
                    // Ignore missing/unreadable child manifest while listing
                  }
                }
              }

              items.push({
                id: parsed.id,
                scope: 'host',
                kind: 'host',
                tenantCount: parsed.stats?.tenantCount ?? activeTenants.length,
                source: storage.name,
                pinned: Boolean(parsed.pinned),
                label: parsed.label,
                createdAt: parsed.createdAt,
                totalRecords,
                totalFiles,
                dbCompressedBytes,
                filesTotalBytes,
                manifestRef: obj.key,
              });
            } else {
              if (
                parsed.scope === 'tenant' &&
                !options?.includeHostChildren &&
                this.isHostOwnedSnapshot(parsed)
              ) {
                continue;
              }
              const deltaCount = Array.isArray(parsed.deltaRefs) ? parsed.deltaRefs.length : 0;
              items.push({
                id: parsed.id,
                scope: parsed.scope,
                kind: deltaCount > 0 ? 'delta' : 'base',
                deltaCount,
                tenant: parsed.tenant,
                ...(parsed.hostBackupId ? { hostBackupId: parsed.hostBackupId } : {}),
                source: storage.name,
                timeline: parsed.timeline,
                highSeq: parsed.highSeq,
                pinned: Boolean(parsed.pinned),
                label: parsed.label,
                createdAt: parsed.createdAt,
                totalRecords: parsed.stats?.totalRecords,
                totalFiles: parsed.stats?.totalFiles,
                dbCompressedBytes: parsed.stats?.dbCompressedBytes,
                filesTotalBytes: parsed.stats?.filesTotalBytes,
                manifestRef: obj.key,
              });
            }
          } catch {
            // Skip unreadable/partial manifests
          }
        }
      }
    }

    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Builds a chronological cross-tenant + host backup topology graph (`oldest -> newest`)
   * with exact incremental parent links, replay paths, host-to-slice ownership, and dependent counts.
   */
  public async getBackupTopology(options?: {
    readonly source?: BackupTargetName | 'all';
    readonly days?: number;
  }): Promise<BackupTopologyView> {
    const sourceOpt = options?.source || 'all';
    const storages: IBackupStorage[] =
      sourceOpt === 'all'
        ? Array.from(this.storages.values())
        : this.storages.has(sourceOpt)
          ? [this.storages.get(sourceOpt)!]
          : [];

    const hostMap = new Map<
      string,
      { manifest: HostBackupManifest; sources: Set<BackupTargetName> }
    >();
    const scopedMap = new Map<
      string,
      { manifest: TenantOrSystemSnapshotManifest; sources: Set<BackupTargetName> }
    >();

    for (const storage of storages) {
      for (const prefix of ['host/', 'system/snapshots/', 'tenants/']) {
        const objects = await storage.list(prefix);
        for (const obj of objects) {
          if (!obj.key.endsWith('/manifest.json')) continue;
          try {
            const buf = await storage.getBuffer(obj.key);
            if (!buf) continue;
            const parsed = JSON.parse(buf.toString('utf8')) as
              | HostBackupManifest
              | TenantOrSystemSnapshotManifest;
            if (parsed.scope === 'host') {
              const existing = hostMap.get(parsed.id);
              if (existing) {
                existing.sources.add(storage.name);
              } else {
                hostMap.set(parsed.id, { manifest: parsed, sources: new Set([storage.name]) });
              }
            } else {
              const key = `${parsed.scope}:${parsed.tenant || ''}:${parsed.id}`;
              const existing = scopedMap.get(key);
              if (existing) {
                existing.sources.add(storage.name);
              } else {
                scopedMap.set(key, { manifest: parsed, sources: new Set([storage.name]) });
              }
            }
          } catch {
            // Skip unreadable/partial manifests
          }
        }
      }
    }

    // Map child snapshot IDs to their parent host backup ID (covers both tagged and legacy host children)
    const childToHostId = new Map<string, string>();
    for (const { manifest: host } of hostMap.values()) {
      if (host.systemSnapshot?.id) {
        childToHostId.set(host.systemSnapshot.id, host.id);
      }
      for (const ptr of Object.values(host.tenantSnapshots || {})) {
        if (!ptr.purged && ptr.id) {
          childToHostId.set(ptr.id, host.id);
        }
      }
    }

    // Index base snapshots by (scope, tenant, timeline, baseRef) to resolve delta chain roots
    const baseOwnerByKey = new Map<string, string>();
    const scopedById = new Map<string, TenantOrSystemSnapshotManifest>();
    for (const { manifest } of scopedMap.values()) {
      scopedById.set(manifest.id, manifest);
      if (!manifest.deltaRefs || manifest.deltaRefs.length === 0) {
        const bKey = `${manifest.scope}:${manifest.tenant || ''}:${manifest.timeline}:${manifest.baseRef}`;
        if (!baseOwnerByKey.has(bKey)) {
          baseOwnerByKey.set(bKey, manifest.id);
        }
      }
    }

    // Compute exact replay path and immediate parentId for each scoped snapshot
    const scopedReplayById = new Map<string, string[]>();
    const scopedParentById = new Map<string, string | undefined>();
    for (const { manifest } of scopedMap.values()) {
      const replay: string[] = [];
      const addUnique = (id: string | undefined) => {
        if (id && !replay.includes(id)) replay.push(id);
      };
      const bKey = `${manifest.scope}:${manifest.tenant || ''}:${manifest.timeline}:${manifest.baseRef}`;
      const baseId = baseOwnerByKey.get(bKey);
      if (baseId && baseId !== manifest.id) {
        addUnique(baseId);
      }
      for (const d of manifest.deltaRefs || []) {
        const match = /\/snapshots\/([^/]+)\//.exec(d.ref);
        if (match && match[1] && scopedById.has(match[1])) {
          addUnique(match[1]);
        }
      }
      addUnique(manifest.id);
      scopedReplayById.set(manifest.id, replay);
      scopedParentById.set(manifest.id, replay.length > 1 ? replay[replay.length - 2] : undefined);
    }

    // Compute dependent counts across all surviving snapshots
    const dependentCountById = new Map<string, number>();
    for (const [snapId, replay] of scopedReplayById.entries()) {
      for (const ancestorId of replay) {
        if (ancestorId === snapId) continue;
        dependentCountById.set(ancestorId, (dependentCountById.get(ancestorId) || 0) + 1);
      }
    }

    const allNodes: BackupTopologyNode[] = [];
    const tenantSet = new Set<string>();

    for (const { manifest, sources } of scopedMap.values()) {
      if (manifest.scope === 'tenant' && manifest.tenant) {
        tenantSet.add(manifest.tenant);
      }
      const deltaCount = Array.isArray(manifest.deltaRefs) ? manifest.deltaRefs.length : 0;
      const resolvedHostId = manifest.hostBackupId || childToHostId.get(manifest.id);
      allNodes.push({
        id: manifest.id,
        scope: manifest.scope,
        ...(manifest.tenant ? { tenant: manifest.tenant } : {}),
        sources: Array.from(sources).sort(),
        kind: deltaCount > 0 ? 'delta' : 'base',
        deltaCount,
        timeline: manifest.timeline,
        highSeq: manifest.highSeq,
        ...(resolvedHostId ? { hostBackupId: resolvedHostId } : {}),
        ...(scopedParentById.get(manifest.id) ? { parentId: scopedParentById.get(manifest.id) } : {}),
        replayIds: scopedReplayById.get(manifest.id) || [manifest.id],
        dependentCount: dependentCountById.get(manifest.id) || 0,
        pinned: Boolean(manifest.pinned),
        ...(manifest.label ? { label: manifest.label } : {}),
        createdAt: manifest.createdAt,
        dbCompressedBytes: manifest.stats?.dbCompressedBytes ?? 0,
        filesTotalBytes: manifest.stats?.filesTotalBytes ?? 0,
        totalRecords: manifest.stats?.totalRecords ?? 0,
        totalFiles: manifest.stats?.totalFiles ?? 0,
      });
    }

    for (const { manifest: host, sources } of hostMap.values()) {
      const childIds: string[] = [];
      const replaySet = new Set<string>([host.id]);
      let dbCompressedBytes = host.stats?.dbCompressedBytes;
      let filesTotalBytes = host.stats?.filesTotalBytes;
      let totalRecords = host.stats?.totalRecords;
      let totalFiles = host.stats?.totalFiles;
      const needsSum = dbCompressedBytes === undefined;
      if (needsSum) {
        dbCompressedBytes = 0;
        filesTotalBytes = 0;
        totalRecords = 0;
        totalFiles = 0;
      }

      const activeTenantPtrs = Object.entries(host.tenantSnapshots || {}).filter(
        ([, ptr]) => !ptr.purged
      );
      if (host.systemSnapshot?.id) {
        childIds.push(host.systemSnapshot.id);
        for (const r of scopedReplayById.get(host.systemSnapshot.id) || [host.systemSnapshot.id]) {
          replaySet.add(r);
        }
        if (needsSum) {
          const sysM = scopedById.get(host.systemSnapshot.id);
          if (sysM) {
            dbCompressedBytes! += sysM.stats?.dbCompressedBytes ?? 0;
            totalRecords! += sysM.stats?.totalRecords ?? 0;
          }
        }
      }
      for (const [slug, ptr] of activeTenantPtrs) {
        tenantSet.add(slug);
        childIds.push(ptr.id);
        for (const r of scopedReplayById.get(ptr.id) || [ptr.id]) {
          replaySet.add(r);
        }
        if (needsSum) {
          const tM = scopedById.get(ptr.id);
          if (tM) {
            dbCompressedBytes! += tM.stats?.dbCompressedBytes ?? 0;
            filesTotalBytes! += tM.stats?.filesTotalBytes ?? 0;
            totalRecords! += tM.stats?.totalRecords ?? 0;
            totalFiles! += tM.stats?.totalFiles ?? 0;
          }
        }
      }

      let hostDeps = 0;
      const childSet = new Set(childIds);
      for (const cid of childIds) {
        for (const [otherId, replay] of scopedReplayById.entries()) {
          if (childSet.has(otherId)) continue;
          if (replay.includes(cid)) hostDeps++;
        }
      }

      allNodes.push({
        id: host.id,
        scope: 'host',
        sources: Array.from(sources).sort(),
        kind: 'host',
        deltaCount: 0,
        childIds,
        replayIds: Array.from(replaySet),
        dependentCount: hostDeps,
        pinned: Boolean(host.pinned),
        ...(host.label ? { label: host.label } : {}),
        createdAt: host.createdAt,
        dbCompressedBytes: dbCompressedBytes ?? 0,
        filesTotalBytes: filesTotalBytes ?? 0,
        totalRecords: totalRecords ?? 0,
        totalFiles: totalFiles ?? 0,
        tenantCount: host.stats?.tenantCount ?? activeTenantPtrs.length,
      });
    }

    // Sort oldest -> newest chronologically
    allNodes.sort((a, b) => {
      const cmp = a.createdAt.localeCompare(b.createdAt);
      if (cmp !== 0) return cmp;
      const scopeOrder = { host: 0, system: 1, tenant: 2 };
      return scopeOrder[a.scope] - scopeOrder[b.scope];
    });

    const days =
      typeof options?.days === 'number' && Number.isFinite(options.days) && options.days > 0
        ? Math.floor(options.days)
        : null;

    let filteredNodes = allNodes;
    if (days !== null) {
      const cutoffMs = Date.now() - days * 86_400_000;
      const keptHostIds = new Set<string>();
      for (const n of allNodes) {
        const ts = Date.parse(n.createdAt);
        if (n.scope === 'host' && (!Number.isFinite(ts) || ts >= cutoffMs)) {
          keptHostIds.add(n.id);
        }
      }
      filteredNodes = allNodes.filter((n) => {
        if (n.hostBackupId && keptHostIds.has(n.hostBackupId)) return true;
        const ts = Date.parse(n.createdAt);
        return !Number.isFinite(ts) || ts >= cutoffMs;
      });
    }

    const activeTenants = Array.from(
      new Set(
        filteredNodes
          .filter((n) => n.scope === 'tenant' && n.tenant)
          .map((n) => n.tenant!)
      )
    ).sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)));

    return {
      generatedAt: new Date().toISOString(),
      source: sourceOpt,
      days,
      totalNodesUnfiltered: allNodes.length,
      hasOlderHistory: filteredNodes.length < allNodes.length,
      tenants: activeTenants.length > 0 ? activeTenants : Array.from(tenantSet).sort(),
      nodes: filteredNodes,
    };
  }

  public async inspectBackup(
    backupId: string,
    options?: {
      readonly source?: BackupTargetName;
      readonly scope?: 'tenant' | 'host' | 'system';
      readonly tenant?: string;
      readonly limit?: number;
    }
  ): Promise<BackupInspectResult> {
    const sourceName = options?.source || 'local';
    const storage = this.requireStorage(sourceName);
    const located = await this.locateManifest(storage, backupId, options?.scope, options?.tenant);

    if (located.manifest.scope === 'host') {
      return {
        backupId: located.manifest.id,
        scope: 'host',
        source: sourceName,
        manifest: located.manifest,
      };
    }

    const deltaRefs = located.manifest.deltaRefs || [];
    const inspectRef =
      deltaRefs.length > 0 ? deltaRefs[deltaRefs.length - 1].ref : located.manifest.baseRef;
    const archiveStream = await storage.getStream(inspectRef);
    if (!archiveStream) {
      throw new NotFoundError(`Backup archive '${inspectRef}' not found`);
    }

    const limit = Math.max(1, options?.limit ?? 50);
    const frames: BackupWireFrame[] = [];
    for await (const frame of TupleZstdCodec.readFrames(archiveStream.stream, { limit })) {
      frames.push(frame);
    }

    return {
      backupId: located.manifest.id,
      scope: located.manifest.scope,
      tenant: located.manifest.tenant,
      source: sourceName,
      manifest: located.manifest,
      frames,
      totalFramesInspected: frames.length,
      truncated: frames.length >= limit,
    };
  }

  public async restoreBackup(options: RestoreBackupOptions): Promise<RestoreBackupResult> {
    const start = Date.now();
    const storage = this.requireStorage(options.source);
    const warnings: string[] = [];

    const resolvedId = options.backupId
      ? options.backupId
      : options.latest
        ? await this.resolveLatestBackupId(storage, options.scope, options.tenant)
        : undefined;

    if (!resolvedId) {
      throw new AppError(
        'Backup restore requires either a backupId or --latest',
        400,
        undefined,
        ErrorCode.BAD_REQUEST
      );
    }

    if (options.scope === 'tenant') {
      const tenantSlug = (options.tenant || 'default').trim();
      return await this.withRenewedLease(`backup:lock:tenant:${tenantSlug}`, async () => {
        const located = await this.locateManifest(storage, resolvedId, 'tenant', tenantSlug);
        if (located.manifest.scope !== 'tenant') {
          throw new AppError(`Backup '${resolvedId}' is not a tenant backup`, 400);
        }

        const res = await this.restoreTenantFromManifest({
          manifest: located.manifest,
          tenantSlug,
          storage,
          includeFiles: options.includeFiles !== false,
        });

        return {
          backupId: located.manifest.id,
          scope: 'tenant',
          tenant: tenantSlug,
          source: options.source,
          nextTimeline: res.nextTimeline,
          restoredTenants: [tenantSlug],
          totalCollections: res.totalCollections,
          totalRecords: res.totalRecords,
          restoredFiles: res.restoredFiles,
          durationMs: Date.now() - start,
          warnings: [...warnings, ...res.warnings],
        };
      });
    }

    // Host scope Cold DR restore (fenced with distributed host lease)
    return await this.withRenewedLease('backup:lock:host', async () => {
      const locatedHost = await this.locateManifest(storage, resolvedId, 'host');
      if (locatedHost.manifest.scope !== 'host') {
        throw new AppError(`Backup '${resolvedId}' is not a host backup`, 400);
      }
      const hostManifest = locatedHost.manifest;

      if (hostManifest.formatVersion > BACKUP_FORMAT_VERSION) {
        throw new AppError(
          `Unsupported host backup formatVersion ${hostManifest.formatVersion}`,
          400,
          undefined,
          ErrorCode.BACKUP_FORMAT_UNSUPPORTED
        );
      }

      // Verify JWT Secret, API Key Secret & SecretVault canary BEFORE touching disk/DB
      const secretIssues = this.verifyHostSecretFingerprints(hostManifest);
      if (secretIssues.length > 0) {
        if (!options.allowSecretMismatch) {
          throw new AppError(
            `Secret verification failed before host restore: ${secretIssues.join('; ')}. ` +
              'Restore the matching secrets or pass --allow-secret-mismatch to override.',
            400,
            undefined,
            ErrorCode.BACKUP_SECRET_MISMATCH
          );
        }
        warnings.push(...secretIssues.map((issue) => `[allow-secret-mismatch] ${issue}`));
      }

      // Preflight: verify system & all non-purged tenant manifests (SHA-256) and base archives BEFORE mutating system DB
      const sysManifestBuf = await storage.getBuffer(hostManifest.systemSnapshot.manifestRef);
      if (!sysManifestBuf) {
        throw new AppError(
          `Missing system manifest '${hostManifest.systemSnapshot.manifestRef}'`,
          404,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }
      if (hostManifest.systemSnapshot.sha256) {
        const actualSysSha = crypto.createHash('sha256').update(sysManifestBuf).digest('hex');
        if (actualSysSha !== hostManifest.systemSnapshot.sha256) {
          throw new AppError(
            `System manifest checksum mismatch for '${hostManifest.systemSnapshot.manifestRef}': expected ${hostManifest.systemSnapshot.sha256}, got ${actualSysSha}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
      }
      const sysManifest = JSON.parse(
        sysManifestBuf.toString('utf8')
      ) as TenantOrSystemSnapshotManifest;
      if (sysManifest.formatVersion > BACKUP_FORMAT_VERSION) {
        throw new AppError(
          `Unsupported system backup formatVersion ${sysManifest.formatVersion}`,
          400,
          undefined,
          ErrorCode.BACKUP_FORMAT_UNSUPPORTED
        );
      }
      if (!(await storage.head(sysManifest.baseRef))) {
        throw new AppError(
          `Missing system base archive '${sysManifest.baseRef}'`,
          404,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }
      for (const deltaRef of sysManifest.deltaRefs || []) {
        if (!(await storage.head(deltaRef.ref))) {
          throw new AppError(
            `Missing system delta archive '${deltaRef.ref}'`,
            404,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
      }

      const preflightTenants: Array<{ slug: string; manifest: TenantOrSystemSnapshotManifest }> = [];
      for (const [slug, ptr] of Object.entries(hostManifest.tenantSnapshots)) {
        if (ptr.purged) {
          warnings.push(`Tenant '${slug}' was purged via compliance erasure; skipped.`);
          continue;
        }
        const tManifestBuf = await storage.getBuffer(ptr.manifestRef);
        if (!tManifestBuf) {
          throw new AppError(
            `Missing tenant manifest '${ptr.manifestRef}' for tenant '${slug}'`,
            404,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        if (ptr.sha256) {
          const actualTenantSha = crypto.createHash('sha256').update(tManifestBuf).digest('hex');
          if (actualTenantSha !== ptr.sha256) {
            throw new AppError(
              `Tenant manifest checksum mismatch for '${slug}' ('${ptr.manifestRef}'): expected ${ptr.sha256}, got ${actualTenantSha}`,
              400,
              undefined,
              ErrorCode.BACKUP_CHAIN_BROKEN
            );
          }
        }
        const tManifest = JSON.parse(
          tManifestBuf.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        if (tManifest.formatVersion > BACKUP_FORMAT_VERSION) {
          throw new AppError(
            `Unsupported tenant backup formatVersion ${tManifest.formatVersion} for '${slug}'`,
            400,
            undefined,
            ErrorCode.BACKUP_FORMAT_UNSUPPORTED
          );
        }
        if (!(await storage.head(tManifest.baseRef))) {
          throw new AppError(
            `Missing base archive '${tManifest.baseRef}' for tenant '${slug}'`,
            404,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        for (const deltaRef of tManifest.deltaRefs || []) {
          if (!(await storage.head(deltaRef.ref))) {
            throw new AppError(
              `Missing delta archive '${deltaRef.ref}' for tenant '${slug}'`,
              404,
              undefined,
              ErrorCode.BACKUP_CHAIN_BROKEN
            );
          }
        }
        if (
          options.includeFiles !== false &&
          tManifest.includeFiles &&
          tManifest.filesManifestRef &&
          !(await storage.head(tManifest.filesManifestRef))
        ) {
          throw new AppError(
            `Missing files manifest '${tManifest.filesManifestRef}' for tenant '${slug}'`,
            404,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        preflightTenants.push({ slug, manifest: tManifest });
      }

      // 1. Restore system control-plane DB (Base or Base + Deltas)
      const sysArchive = await storage.getStream(sysManifest.baseRef);
      if (!sysArchive) {
        throw new AppError(
          `Missing system base archive '${sysManifest.baseRef}'`,
          404,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }

      const systemDriver = this.getSystemDriver();
      const onPreSystemRestore = async (drv: IDatabaseDriver) => {
        const reg = this.registry || new AppRegistry(this.config, drv);
        await reg.init(true);
        const dbCfg = new DatabaseConfigService(this.config, drv);
        await dbCfg.init();
      };
      const onPostSystemRestore = async (drv: IDatabaseDriver) => {
        const reg = this.registry || new AppRegistry(this.config, drv);
        await reg.init(true);
        const dbCfg = new DatabaseConfigService(this.config, drv);
        await dbCfg.init();
      };

      let sysTotalRecords = 0;
      if (sysManifest.deltaRefs && sysManifest.deltaRefs.length > 0) {
        const deltaSources = await this.openDeltaStreams(storage, sysManifest.deltaRefs);
        const sysChain = await this.deltaEngine.restoreChain({
          driver: systemDriver,
          scope: 'system',
          expectedTimeline: sysManifest.timeline || 1,
          baseStream: sysArchive.stream,
          expectedBaseSha256: sysManifest.baseSha256,
          deltas: deltaSources,
          preserveDbConfigs: options.preserveDbConfigs,
          targetDataDir: this.config.dataDir,
          scratchDir: this.scratchDir,
          onPreSystemRestore,
          onPostSystemRestore,
        });
        sysTotalRecords = sysChain.totalRecords;
        warnings.push(...sysChain.warnings);
      } else {
        const sysRestore = await this.baseEngine.restoreBase({
          driver: systemDriver,
          scope: 'system',
          archiveStream: sysArchive.stream,
          expectedSha256: sysManifest.baseSha256,
          preserveDbConfigs: options.preserveDbConfigs,
          targetDataDir: this.config.dataDir,
          scratchDir: this.scratchDir,
          onPreSystemRestore,
          onPostSystemRestore,
        });
        sysTotalRecords = sysRestore.totalRecords;
        warnings.push(...sysRestore.warnings);
      }

      // Advance system timeline in _params
      const nextSystemTimeline = (sysManifest.timeline || 1) + 1;
      await this.writeTimelineParam(systemDriver, nextSystemTimeline);

      // 2. Restore every verified non-purged tenant snapshot
      let totalCollections = 0;
      let totalRecords = sysTotalRecords;
      let restoredFiles = 0;
      let maxNextTimeline = nextSystemTimeline;
      const restoredTenants: string[] = [];

      for (const { slug, manifest: tManifest } of preflightTenants) {
        const tRes = await this.restoreTenantFromManifest({
          manifest: tManifest,
          tenantSlug: slug,
          storage,
          includeFiles: options.includeFiles !== false,
        });
        totalCollections += tRes.totalCollections;
        totalRecords += tRes.totalRecords;
        restoredFiles += tRes.restoredFiles;
        maxNextTimeline = Math.max(maxNextTimeline, tRes.nextTimeline);
        restoredTenants.push(slug);
        warnings.push(...tRes.warnings);
      }

      return {
        backupId: hostManifest.id,
        scope: 'host',
        source: options.source,
        nextTimeline: maxNextTimeline,
        restoredTenants,
        totalCollections,
        totalRecords,
        restoredFiles,
        durationMs: Date.now() - start,
        warnings,
      };
    });
  }

  private async createTenantBackupInternal(params: {
    readonly backupId: string;
    readonly hostBackupId?: string;
    readonly tenantSlug: string;
    readonly storages: readonly IBackupStorage[];
    readonly includeFiles: boolean;
    readonly includeEphemeralTables: boolean;
    readonly preferReplica: boolean;
    readonly pin: boolean;
    readonly label?: string;
    readonly timelineOverride?: number;
    readonly forceFull?: boolean;
  }): Promise<{
    manifest: TenantOrSystemSnapshotManifest;
    manifestSha256: string;
    outcomes: BackupTargetOutcome[];
  }> {
    const adapter = await this.resolveTenantAdapter(params.tenantSlug);
    const timeline =
      params.timelineOverride ?? (await this.readTimelineParam(adapter.driver));

    await fs.promises.mkdir(this.scratchDir, { recursive: true });
    const tmpArchivePath = path.join(
      this.scratchDir,
      `nsbak_tenant_${params.tenantSlug}_${crypto.randomBytes(6).toString('hex')}.nsb.zst`
    );

    try {
      // Ephemeral tables (_queue_messages, _flow_executions, etc.) are unjournaled; force a full
      // Base snapshot whenever includeEphemeralTables is true or differs from the parent snapshot.
      const candidateParent =
        params.forceFull || params.includeEphemeralTables
          ? null
          : await this.loadCommonIncrementalParent(
              params.storages,
              'tenant',
              timeline,
              adapter.driver,
              params.tenantSlug
            );
      const parentManifest =
        candidateParent &&
        Boolean(candidateParent.includeEphemeralTables) === Boolean(params.includeEphemeralTables)
          ? candidateParent
          : null;

      const snapshotPrefix = `tenants/${params.tenantSlug}/snapshots/${params.backupId}`;
      const filesManifestRef = `${snapshotPrefix}/files.manifest.json`;
      const manifestRef = `${snapshotPrefix}/manifest.json`;

      let archiveRef: string;
      let archiveSha256: string;
      let archiveCompressedBytes: number;
      let baseRef: string;
      let baseSha256: string;
      let deltaRefs: TenantOrSystemSnapshotManifest['deltaRefs'];
      let highSeq: number;
      let pendingGapSeqs: number[];
      let pendingGapObservedAt: Record<string, string> | undefined;
      let createdAt: string;
      let dialect = adapter.driver.dialect.name;
      let totalCollections = 0;
      let totalRecords = 0;
      let tableCounts: Record<string, number> = {};

      if (parentManifest) {
        const delta = await this.deltaEngine.captureDelta({
          driver: adapter.driver,
          scope: 'tenant',
          tenantSlug: params.tenantSlug,
          outputFilePath: tmpArchivePath,
          timeline,
          prevHighSeq: parentManifest.highSeq,
          prevPendingGapSeqs: parentManifest.pendingGapSeqs,
          prevPendingGapObservedAt: parentManifest.pendingGapObservedAt,
          includeEphemeralTables: params.includeEphemeralTables,
          preferReplica: params.preferReplica,
        });
        archiveRef = `${snapshotPrefix}/delta_tl${timeline}_${delta.fromSeq}_${delta.toSeq}_${delta.sha256.slice(0, 8)}.nsb.zst`;
        archiveSha256 = delta.sha256;
        archiveCompressedBytes = delta.compressedBytes;
        baseRef = parentManifest.baseRef;
        baseSha256 = parentManifest.baseSha256;
        deltaRefs = [
          ...(parentManifest.deltaRefs || []),
          {
            ref: archiveRef,
            sha256: delta.sha256,
            fromSeq: delta.fromSeq,
            toSeq: delta.toSeq,
          },
        ];
        highSeq = delta.toSeq;
        pendingGapSeqs = delta.pendingGapSeqs;
        pendingGapObservedAt = delta.pendingGapObservedAt;
        createdAt = delta.header.createdAt;
        dialect = delta.header.dialect;
        totalCollections = parentManifest.stats.totalCollections;
        totalRecords = delta.coalescedMutations;
        tableCounts = delta.tableCounts;
      } else {
        const captured = await this.baseEngine.captureBase({
          driver: adapter.driver,
          scope: 'tenant',
          tenantSlug: params.tenantSlug,
          outputFilePath: tmpArchivePath,
          timeline,
          includeEphemeralTables: params.includeEphemeralTables,
          preferReplica: params.preferReplica,
        });
        archiveRef = `tenants/${params.tenantSlug}/bases/base_tl${timeline}_${captured.highSeq}_${captured.sha256.slice(0, 8)}.nsb.zst`;
        archiveSha256 = captured.sha256;
        archiveCompressedBytes = captured.compressedBytes;
        baseRef = archiveRef;
        baseSha256 = captured.sha256;
        deltaRefs = [];
        highSeq = captured.highSeq;
        pendingGapSeqs = captured.pendingGapSeqs;
        pendingGapObservedAt = captured.pendingGapObservedAt;
        createdAt = captured.header.createdAt;
        dialect = captured.header.dialect;
        totalCollections = captured.totalCollections;
        totalRecords = captured.totalRecords;
        tableCounts = captured.tableCounts;
      }

      // Hydrate stateless blob hash cache from latest snapshot's files.manifest.json
      const prevFilesManifest = await this.loadLatestFilesManifest(
        params.storages,
        params.tenantSlug
      );

      // Upload DB archive + tenant blobs per target so partial failures are isolated cleanly
      const outcomes: BackupTargetOutcome[] = [];
      let filesManifest: FilesManifest = {};
      let totalFiles = 0;
      let uploadedBlobs = 0;
      let skippedBlobs = 0;
      let filesTotalBytes = 0;
      let filesManifestSha256: string | undefined;

      const blobHealthyStorages: IBackupStorage[] = [];
      const failedTargets = new Map<BackupTargetName, string>();

      for (const storage of params.storages) {
        try {
          await storage.putStream(
            archiveRef,
            fs.createReadStream(tmpArchivePath),
            archiveCompressedBytes,
            {
              contentType: 'application/zstd',
              sha256: archiveSha256,
            }
          );
          blobHealthyStorages.push(storage);
        } catch (err: any) {
          failedTargets.set(storage.name, err?.message || String(err));
        }
      }

      if (blobHealthyStorages.length > 0 && params.includeFiles) {
        const blobSync = await this.blobPool.syncTenantFiles({
          tenantSlug: params.tenantSlug,
          objectStorage: adapter.objectStorage,
          backupStorages: blobHealthyStorages,
          previousFilesManifest: prevFilesManifest,
          includeFiles: true,
          scratchDir: this.scratchDir,
        });
        filesManifest = blobSync.filesManifest;
        totalFiles = blobSync.totalFiles;
        uploadedBlobs = blobSync.uploadedBlobs;
        skippedBlobs = blobSync.skippedBlobs;
        filesTotalBytes = blobSync.totalBytes;
        for (const [targetName, errMsg] of blobSync.failedTargets.entries()) {
          failedTargets.set(targetName, errMsg);
        }
      }

      const filesManifestBuf = Buffer.from(JSON.stringify(filesManifest, null, 2), 'utf8');
      filesManifestSha256 = crypto.createHash('sha256').update(filesManifestBuf).digest('hex');

      const manifest: TenantOrSystemSnapshotManifest = {
        formatVersion: BACKUP_FORMAT_VERSION,
        serverVersion: NODESTACK_BACKUP_SERVER_VERSION,
        id: params.backupId,
        scope: 'tenant',
        tenant: params.tenantSlug,
        ...(params.hostBackupId ? { hostBackupId: params.hostBackupId } : {}),
        dialect,
        timeline,
        highSeq,
        pendingGapSeqs,
        ...(pendingGapObservedAt ? { pendingGapObservedAt } : {}),
        baseRef,
        baseSha256,
        deltaRefs,
        filesManifestRef: params.includeFiles ? filesManifestRef : undefined,
        filesManifestSha256: params.includeFiles ? filesManifestSha256 : undefined,
        includeFiles: params.includeFiles,
        includeEphemeralTables: params.includeEphemeralTables,
        pinned: params.pin,
        encryption: { mode: 'none' },
        ...(params.label ? { label: params.label } : {}),
        createdAt,
        stats: {
          totalCollections,
          totalRecords,
          totalFiles,
          uploadedBlobs,
          skippedBlobs,
          dbCompressedBytes: archiveCompressedBytes,
          filesTotalBytes,
          tableCounts,
        },
      };

      const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBuf).digest('hex');

      for (const storage of params.storages) {
        if (failedTargets.has(storage.name)) {
          outcomes.push({
            target: storage.name,
            ok: false,
            error: failedTargets.get(storage.name),
          });
          continue;
        }
        try {
          if (params.includeFiles) {
            await storage.putBuffer(filesManifestRef, filesManifestBuf, {
              contentType: 'application/json',
            });
          }
          await storage.putBuffer(manifestRef, manifestBuf, {
            contentType: 'application/json',
          });
          outcomes.push({ target: storage.name, ok: true });
        } catch (err: any) {
          outcomes.push({
            target: storage.name,
            ok: false,
            error: err?.message || String(err),
          });
        }
      }

      // Safely trim _backup_journal strictly below MIN(pendingGapSeqs) only once ALL targets succeeded
      if (outcomes.length > 0 && outcomes.every((o) => o.ok)) {
        await BackupJournalManager.trimJournal(adapter.driver, highSeq, pendingGapSeqs).catch(
          () => {}
        );

        // Automatic Synthetic Full Compaction when delta chain reaches compactEveryDeltas.
        // Compacts once deterministically and uploads identical base + manifest across all targets;
        // any transient compaction failure is isolated so all targets retain their valid delta manifest.
        if (this.compactEveryDeltas > 0 && manifest.deltaRefs.length >= this.compactEveryDeltas) {
          try {
            await this.compactor.compactSnapshot({
              storage: params.storages[0],
              additionalTargets: params.storages.slice(1),
              manifestRef,
              manifest,
              scratchDir: this.scratchDir,
            });
            const primaryUpdated = await params.storages[0].getBuffer(manifestRef);
            if (primaryUpdated) {
              const finalManifest = JSON.parse(
                primaryUpdated.toString('utf8')
              ) as TenantOrSystemSnapshotManifest;
              const finalManifestSha = crypto
                .createHash('sha256')
                .update(primaryUpdated)
                .digest('hex');
              return { manifest: finalManifest, manifestSha256: finalManifestSha, outcomes };
            }
          } catch {
            // Isolate auto-compaction failure: all targets retain consistent committed delta manifest
          }
        }
      }

      return { manifest, manifestSha256, outcomes };
    } finally {
      await fs.promises.unlink(tmpArchivePath).catch(() => {});
    }
  }

  private async createSystemBackupInternal(params: {
    readonly backupId: string;
    readonly hostBackupId?: string;
    readonly driver: IDatabaseDriver;
    readonly storages: readonly IBackupStorage[];
    readonly pin: boolean;
    readonly label?: string;
    readonly forceFull?: boolean;
  }): Promise<{
    manifest: TenantOrSystemSnapshotManifest;
    manifestSha256: string;
    outcomes: BackupTargetOutcome[];
  }> {
    const timeline = await this.readTimelineParam(params.driver);
    await fs.promises.mkdir(this.scratchDir, { recursive: true });
    const tmpArchivePath = path.join(
      this.scratchDir,
      `nsbak_system_${crypto.randomBytes(6).toString('hex')}.nsb.zst`
    );

    try {
      const parentManifest = params.forceFull
        ? null
        : await this.loadCommonIncrementalParent(
            params.storages,
            'system',
            timeline,
            params.driver
          );

      const snapshotPrefix = `system/snapshots/${params.backupId}`;
      const manifestRef = `${snapshotPrefix}/manifest.json`;

      let archiveRef: string;
      let archiveSha256: string;
      let archiveCompressedBytes: number;
      let baseRef: string;
      let baseSha256: string;
      let deltaRefs: TenantOrSystemSnapshotManifest['deltaRefs'];
      let highSeq: number;
      let pendingGapSeqs: number[];
      let pendingGapObservedAt: Record<string, string> | undefined;
      let createdAt: string;
      let dialect = params.driver.dialect.name;
      let totalRecords = 0;
      let tableCounts: Record<string, number> = {};

      if (parentManifest) {
        const delta = await this.deltaEngine.captureDelta({
          driver: params.driver,
          scope: 'system',
          outputFilePath: tmpArchivePath,
          timeline,
          prevHighSeq: parentManifest.highSeq,
          prevPendingGapSeqs: parentManifest.pendingGapSeqs,
          prevPendingGapObservedAt: parentManifest.pendingGapObservedAt,
        });
        archiveRef = `${snapshotPrefix}/delta_tl${timeline}_${delta.fromSeq}_${delta.toSeq}_${delta.sha256.slice(0, 8)}.nsb.zst`;
        archiveSha256 = delta.sha256;
        archiveCompressedBytes = delta.compressedBytes;
        baseRef = parentManifest.baseRef;
        baseSha256 = parentManifest.baseSha256;
        deltaRefs = [
          ...(parentManifest.deltaRefs || []),
          {
            ref: archiveRef,
            sha256: delta.sha256,
            fromSeq: delta.fromSeq,
            toSeq: delta.toSeq,
          },
        ];
        highSeq = delta.toSeq;
        pendingGapSeqs = delta.pendingGapSeqs;
        pendingGapObservedAt = delta.pendingGapObservedAt;
        createdAt = delta.header.createdAt;
        dialect = delta.header.dialect;
        totalRecords = delta.coalescedMutations;
        tableCounts = delta.tableCounts;
      } else {
        const captured = await this.baseEngine.captureBase({
          driver: params.driver,
          scope: 'system',
          outputFilePath: tmpArchivePath,
          timeline,
        });
        archiveRef = `system/bases/base_tl${timeline}_${captured.highSeq}_${captured.sha256.slice(0, 8)}.nsb.zst`;
        archiveSha256 = captured.sha256;
        archiveCompressedBytes = captured.compressedBytes;
        baseRef = archiveRef;
        baseSha256 = captured.sha256;
        deltaRefs = [];
        highSeq = captured.highSeq;
        pendingGapSeqs = captured.pendingGapSeqs;
        pendingGapObservedAt = captured.pendingGapObservedAt;
        createdAt = captured.header.createdAt;
        dialect = captured.header.dialect;
        totalRecords = captured.totalRecords;
        tableCounts = captured.tableCounts;
      }

      const manifest: TenantOrSystemSnapshotManifest = {
        formatVersion: BACKUP_FORMAT_VERSION,
        serverVersion: NODESTACK_BACKUP_SERVER_VERSION,
        id: params.backupId,
        scope: 'system',
        ...(params.hostBackupId ? { hostBackupId: params.hostBackupId } : {}),
        dialect,
        timeline,
        highSeq,
        pendingGapSeqs,
        ...(pendingGapObservedAt ? { pendingGapObservedAt } : {}),
        baseRef,
        baseSha256,
        deltaRefs,
        includeFiles: false,
        includeEphemeralTables: false,
        pinned: params.pin,
        encryption: { mode: 'none' },
        ...(params.label ? { label: params.label } : {}),
        createdAt,
        stats: {
          totalCollections: 0,
          totalRecords,
          totalFiles: 0,
          uploadedBlobs: 0,
          skippedBlobs: 0,
          dbCompressedBytes: archiveCompressedBytes,
          filesTotalBytes: 0,
          tableCounts,
        },
      };

      const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBuf).digest('hex');

      const outcomes: BackupTargetOutcome[] = [];
      for (const storage of params.storages) {
        try {
          await storage.putStream(
            archiveRef,
            fs.createReadStream(tmpArchivePath),
            archiveCompressedBytes,
            {
              contentType: 'application/zstd',
              sha256: archiveSha256,
            }
          );
          await storage.putBuffer(manifestRef, manifestBuf, {
            contentType: 'application/json',
          });
          outcomes.push({ target: storage.name, ok: true });
        } catch (err: any) {
          outcomes.push({
            target: storage.name,
            ok: false,
            error: err?.message || String(err),
          });
        }
      }

      if (outcomes.length > 0 && outcomes.every((o) => o.ok)) {
        await BackupJournalManager.trimJournal(params.driver, highSeq, pendingGapSeqs).catch(
          () => {}
        );

        if (this.compactEveryDeltas > 0 && manifest.deltaRefs.length >= this.compactEveryDeltas) {
          try {
            await this.compactor.compactSnapshot({
              storage: params.storages[0],
              additionalTargets: params.storages.slice(1),
              manifestRef,
              manifest,
              scratchDir: this.scratchDir,
            });
            const primaryUpdated = await params.storages[0].getBuffer(manifestRef);
            if (primaryUpdated) {
              const finalManifest = JSON.parse(
                primaryUpdated.toString('utf8')
              ) as TenantOrSystemSnapshotManifest;
              const finalManifestSha = crypto
                .createHash('sha256')
                .update(primaryUpdated)
                .digest('hex');
              return { manifest: finalManifest, manifestSha256: finalManifestSha, outcomes };
            }
          } catch {
            // Isolate auto-compaction failure: all targets retain consistent committed delta manifest
          }
        }
      }

      return { manifest, manifestSha256, outcomes };
    } finally {
      await fs.promises.unlink(tmpArchivePath).catch(() => {});
    }
  }

  private async restoreTenantFromManifest(params: {
    readonly manifest: TenantOrSystemSnapshotManifest;
    readonly tenantSlug: string;
    readonly storage: IBackupStorage;
    readonly includeFiles: boolean;
  }): Promise<{
    nextTimeline: number;
    totalCollections: number;
    totalRecords: number;
    restoredFiles: number;
    warnings: string[];
  }> {
    if (params.manifest.formatVersion > BACKUP_FORMAT_VERSION) {
      throw new AppError(
        `Unsupported tenant backup formatVersion ${params.manifest.formatVersion}`,
        400,
        undefined,
        ErrorCode.BACKUP_FORMAT_UNSUPPORTED
      );
    }

    const adapter = await this.resolveTenantAdapter(params.tenantSlug);
    const executeRestore = async () => {
      const baseStream = await params.storage.getStream(params.manifest.baseRef);
      if (!baseStream) {
        throw new AppError(
          `Missing base archive '${params.manifest.baseRef}'`,
          404,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }

      let dbRes: { totalCollections: number; totalRecords: number; warnings: string[] };
      if (params.manifest.deltaRefs && params.manifest.deltaRefs.length > 0) {
        const deltaSources = await this.openDeltaStreams(params.storage, params.manifest.deltaRefs);
        dbRes = await this.deltaEngine.restoreChain({
          driver: adapter.driver,
          scope: 'tenant',
          tenantSlug: params.tenantSlug,
          expectedTimeline: params.manifest.timeline || 1,
          baseStream: baseStream.stream,
          expectedBaseSha256: params.manifest.baseSha256,
          deltas: deltaSources,
          migrationRunner: adapter.migrationRunner,
          ftsService: adapter.ftsService,
          scratchDir: this.scratchDir,
        });
      } else {
        dbRes = await this.baseEngine.restoreBase({
          driver: adapter.driver,
          scope: 'tenant',
          tenantSlug: params.tenantSlug,
          archiveStream: baseStream.stream,
          expectedSha256: params.manifest.baseSha256,
          migrationRunner: adapter.migrationRunner,
          ftsService: adapter.ftsService,
          scratchDir: this.scratchDir,
        });
      }

      // Anti-resurrection compliance replay: apply all tenants/<slug>/erasures/ers_*.json BEFORE
      // restoring tenant files or bringing the tenant online (CRD §7.3 Tier 1)
      const erasureReplay = await this.complianceErasure.replayErasuresOnRestore({
        storage: params.storage,
        tenantSlug: params.tenantSlug,
        driver: adapter.driver,
        ftsService: adapter.ftsService,
      });

      // Advance timeline so post-restore backups never collide with pre-restore history
      const nextTimeline = (params.manifest.timeline || 1) + 1;
      await this.writeTimelineParam(adapter.driver, nextTimeline);

      let restoredFiles = 0;
      if (params.includeFiles && params.manifest.includeFiles && params.manifest.filesManifestRef) {
        const fmBuf = await params.storage.getBuffer(params.manifest.filesManifestRef);
        if (!fmBuf) {
          throw new AppError(
            `Missing files manifest '${params.manifest.filesManifestRef}'`,
            404,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }
        if (params.manifest.filesManifestSha256) {
          const actualSha = crypto.createHash('sha256').update(fmBuf).digest('hex');
          if (actualSha !== params.manifest.filesManifestSha256) {
            throw new AppError(
              `Corrupted files manifest '${params.manifest.filesManifestRef}': SHA-256 mismatch`,
              400,
              undefined,
              ErrorCode.BACKUP_CHAIN_BROKEN
            );
          }
        }
        const rawFilesManifest = JSON.parse(fmBuf.toString('utf8')) as FilesManifest;
        const filesManifest =
          erasureReplay.replayedCertificates > 0
            ? ComplianceErasureService.filterFilesManifest(
                rawFilesManifest,
                erasureReplay.deletedRecordPrefixes,
                erasureReplay.deletedSpecificFileKeys
              ).filtered
            : rawFilesManifest;
        const blobRes = await this.blobPool.restoreTenantFiles({
          tenantSlug: params.tenantSlug,
          filesManifest,
          objectStorage: adapter.objectStorage,
          sourceStorage: params.storage,
          scratchDir: this.scratchDir,
        });
        restoredFiles = blobRes.restoredFiles;
      }

      if (adapter.onPostRestore) {
        await adapter.onPostRestore();
      }

      return {
        nextTimeline,
        totalCollections: dbRes.totalCollections,
        totalRecords: dbRes.totalRecords,
        restoredFiles,
        warnings: dbRes.warnings,
      };
    };

    return adapter.runExclusive
      ? await adapter.runExclusive(executeRestore)
      : await executeRestore();
  }

  private verifyHostSecretFingerprints(manifest: HostBackupManifest): string[] {
    const issues: string[] = [];

    const expectedJwtFp = BackupService.computeSecretFingerprint(
      this.config.jwtSecret,
      'nodestack-jwt-fingerprint-v1'
    );
    if (manifest.jwtSecretFingerprint && manifest.jwtSecretFingerprint !== expectedJwtFp) {
      issues.push(
        `NODESTACK_JWT_SECRET fingerprint mismatch (backup: ${manifest.jwtSecretFingerprint}, current: ${expectedJwtFp})`
      );
    }

    if (manifest.apiKeySecretFingerprint) {
      const currentApiKeyFp = this.config.apiKeySecret
        ? BackupService.computeSecretFingerprint(
            this.config.apiKeySecret,
            'nodestack-apikey-fingerprint-v1'
          )
        : 'unset';
      if (currentApiKeyFp !== manifest.apiKeySecretFingerprint) {
        issues.push(
          `NODESTACK_API_KEY_SECRET fingerprint mismatch (backup: ${manifest.apiKeySecretFingerprint}, current: ${currentApiKeyFp})`
        );
      }
    }

    if (manifest.vaultCanary) {
      try {
        const decrypted = this.secretVault.decryptSecret(
          manifest.vaultCanary,
          BACKUP_VAULT_CANARY_CONTEXT
        );
        if (decrypted !== BACKUP_VAULT_CANARY_PLAINTEXT) {
          issues.push('SecretVault canary plaintext mismatch');
        }
      } catch {
        issues.push('SecretVault failed to decrypt backup vaultCanary');
      }
    }

    return issues;
  }

  private async openDeltaStreams(
    storage: IBackupStorage,
    deltaRefs: TenantOrSystemSnapshotManifest['deltaRefs']
  ): Promise<DeltaChainSource[]> {
    const sources: DeltaChainSource[] = [];
    for (const ref of deltaRefs) {
      const s = await storage.getStream(ref.ref);
      if (!s) {
        throw new AppError(
          `Missing delta archive '${ref.ref}'`,
          404,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }
      sources.push({
        stream: s.stream,
        expectedSha256: ref.sha256,
        expectedFromSeq: ref.fromSeq,
        expectedToSeq: ref.toSeq,
      });
    }
    return sources;
  }

  /**
   * Finds the most recent snapshot manifest on the same `timeline` whose entire
   * `baseRef + deltaRefs` chain is durably present across ALL requested target storages,
   * so incremental deltas never orphan on a freshly added target.
   */
  private async loadCommonIncrementalParent(
    storages: readonly IBackupStorage[],
    scope: 'tenant' | 'system',
    timeline: number,
    driver: IDatabaseDriver,
    tenantSlug?: string
  ): Promise<TenantOrSystemSnapshotManifest | null> {
    if (storages.length === 0) return null;

    const hasJournal = await driver
      .prepare(driver.dialect.tableExistsSql())
      .get(BackupJournalManager.JOURNAL_TABLE)
      .catch(() => null);
    if (!hasJournal) return null;

    const currentMaxSeq = await BackupJournalManager.getMaxSeq(driver);
    const trimmedSeq = await BackupJournalManager.readTrimmedSeq(driver);

    const primary = storages[0];
    let candidates: BackupListItem[];
    try {
      candidates = await this.listBackups({
        source: primary.name,
        scope,
        tenant: scope === 'tenant' ? tenantSlug : undefined,
        includeHostChildren: true,
      });
    } catch {
      return null;
    }

    for (const item of candidates) {
      if (item.timeline !== timeline) continue;
      let parsed: TenantOrSystemSnapshotManifest;
      try {
        const buf = await primary.getBuffer(item.manifestRef);
        if (!buf) continue;
        parsed = JSON.parse(buf.toString('utf8')) as TenantOrSystemSnapshotManifest;
      } catch {
        continue;
      }
      if (parsed.scope !== scope || parsed.timeline !== timeline) continue;
      if (parsed.highSeq > currentMaxSeq) continue;
      if (parsed.highSeq < trimmedSeq) continue;

      const requiredKeys = [parsed.baseRef, ...(parsed.deltaRefs || []).map((d) => d.ref)];
      let presentOnAll = true;
      for (const s of storages) {
        for (const key of requiredKeys) {
          try {
            if (!(await s.head(key))) {
              presentOnAll = false;
              break;
            }
          } catch {
            presentOnAll = false;
            break;
          }
        }
        if (!presentOnAll) break;
      }

      if (presentOnAll) {
        return parsed;
      }
    }

    return null;
  }

  private async loadLatestFilesManifest(
    storages: readonly IBackupStorage[],
    tenantSlug: string
  ): Promise<FilesManifest | undefined> {
    for (const storage of storages) {
      try {
        const existing = await this.listBackups({
          source: storage.name,
          scope: 'tenant',
          tenant: tenantSlug,
          includeHostChildren: true,
        });
        if (existing.length === 0) continue;
        const latestManifestBuf = await storage.getBuffer(existing[0].manifestRef);
        if (!latestManifestBuf) continue;
        const parsed = JSON.parse(
          latestManifestBuf.toString('utf8')
        ) as TenantOrSystemSnapshotManifest;
        if (!parsed.filesManifestRef) continue;
        const fmBuf = await storage.getBuffer(parsed.filesManifestRef);
        if (!fmBuf) continue;
        return JSON.parse(fmBuf.toString('utf8')) as FilesManifest;
      } catch {
        // Fallback to full hash computation
      }
    }
    return undefined;
  }

  private async locateManifest(
    storage: IBackupStorage,
    backupId: string,
    scope?: 'tenant' | 'host' | 'system',
    tenantSlug?: string
  ): Promise<{ key: string; manifest: HostBackupManifest | TenantOrSystemSnapshotManifest }> {
    const candidates: string[] = [];
    if (!scope || scope === 'host') {
      candidates.push(`host/${backupId}/manifest.json`);
    }
    if (!scope || scope === 'tenant') {
      if (tenantSlug) {
        candidates.push(`tenants/${tenantSlug}/snapshots/${backupId}/manifest.json`);
      }
    }
    if (!scope || scope === 'system') {
      candidates.push(`system/snapshots/${backupId}/manifest.json`);
    }

    for (const key of candidates) {
      const buf = await storage.getBuffer(key);
      if (buf) {
        return {
          key,
          manifest: JSON.parse(buf.toString('utf8')),
        };
      }
    }

    // Fallback scan if tenant slug was omitted
    const all = await this.listBackups({
      source: storage.name,
      scope,
      tenant: tenantSlug,
      includeHostChildren: true,
    });
    const match = all.find((item) => item.id === backupId);
    if (match) {
      const buf = await storage.getBuffer(match.manifestRef);
      if (buf) {
        return {
          key: match.manifestRef,
          manifest: JSON.parse(buf.toString('utf8')),
        };
      }
    }

    throw new NotFoundError(`Backup '${backupId}' not found on target '${storage.name}'`);
  }

  private async resolveLatestBackupId(
    storage: IBackupStorage,
    scope: 'tenant' | 'host',
    tenantSlug?: string
  ): Promise<string> {
    const list = await this.listBackups({
      source: storage.name,
      scope,
      tenant: scope === 'tenant' ? tenantSlug || 'default' : undefined,
    });
    if (list.length === 0) {
      throw new NotFoundError(
        `No ${scope} backups found on target '${storage.name}'${tenantSlug ? ` for tenant '${tenantSlug}'` : ''}`
      );
    }
    return list[0].id;
  }

  private async readTimelineParam(driver: IDatabaseDriver): Promise<number> {
    return await BackupJournalManager.readTimelineParam(driver);
  }

  private async writeTimelineParam(driver: IDatabaseDriver, timeline: number): Promise<void> {
    try {
      await BackupJournalManager.writeTimelineParam(driver, timeline);
    } catch {
      // Non-fatal if driver cannot persist _params
    }
  }

  private getSystemDriver(): IDatabaseDriver {
    if (this.systemDriverOverride) return this.systemDriverOverride;
    if (this.registry) return this.registry.getDriver();
    throw new AppError('BackupService requires systemDriver or AppRegistry for host backups', 500);
  }

  private async listAllTenantSlugs(): Promise<string[]> {
    if (this.listTenantSlugsOverride) {
      return await this.listTenantSlugsOverride();
    }
    if (this.registry) {
      const apps = await this.registry.getAllApps();
      return apps.map((a) => a.name);
    }
    return ['default'];
  }

  private async resolveTenantAdapter(slug: string): Promise<BackupTenantRuntimeAdapter> {
    if (this.resolveTenantAdapterOverride) {
      return await this.resolveTenantAdapterOverride(slug);
    }
    if (!this.appManager) {
      throw new AppError(
        `BackupService requires AppManager or resolveTenantAdapter to access tenant '${slug}'`,
        500
      );
    }
    const scope = await this.appManager.get(slug);
    return {
      slug,
      driver: scope.db.getRootDriver(),
      objectStorage: scope.files.getDriver(),
      ftsService: scope.fts,
      runExclusive: <T>(fn: () => Promise<T>) => scope.maintenanceGate.executeExclusive(fn),
      onPostRestore: async () => {
        await scope.eventBus.emit('backup:restore', { tenant: slug });
      },
    };
  }

  private async compactScopedTarget(
    storage: IBackupStorage,
    scope: 'tenant' | 'system',
    tenantSlug: string | undefined,
    backupId: string
  ): Promise<CompactionResult | null> {
    const leaseKey =
      scope === 'tenant'
        ? `backup:lock:tenant:${tenantSlug || 'default'}`
        : 'backup:lock:system';

    return await this.withRenewedLease(leaseKey, async (verifyLease) => {
      const located = await this.locateManifest(storage, backupId, scope, tenantSlug);
      if (located.manifest.scope === 'host') return null;
      const manifest = located.manifest;

      // Load sibling snapshots on the same scope so newer deltas rebase cleanly onto the compacted base
      const prefix =
        scope === 'tenant'
          ? `tenants/${tenantSlug || 'default'}/snapshots/`
          : 'system/snapshots/';
      const objs = await storage.list(prefix);
      const siblings: Array<{ manifestRef: string; manifest: TenantOrSystemSnapshotManifest }> = [];
      for (const obj of objs) {
        if (!obj.key.endsWith('/manifest.json') || obj.key === located.key) continue;
        try {
          const buf = await storage.getBuffer(obj.key);
          if (!buf) continue;
          siblings.push({
            manifestRef: obj.key,
            manifest: JSON.parse(buf.toString('utf8')),
          });
        } catch {
          // Ignore corrupt sibling
        }
      }

      return await this.compactor.compactSnapshot({
        storage,
        manifestRef: located.key,
        manifest,
        scratchDir: this.scratchDir,
        verifyLease,
        siblingSnapshots: siblings,
      });
    });
  }

  private async discoverTenantSlugsOnStorage(storage: IBackupStorage): Promise<string[]> {
    const slugs = new Set<string>();
    const objs = await storage.list('tenants/');
    for (const obj of objs) {
      const m = /^tenants\/([^/]+)\//.exec(obj.key);
      if (m) slugs.add(m[1]);
    }
    return Array.from(slugs).sort();
  }

  private resolveTargetStorages(targetNames: readonly BackupTargetName[]): IBackupStorage[] {
    const resolved: IBackupStorage[] = [];
    for (const name of targetNames) {
      resolved.push(this.requireStorage(name));
    }
    if (resolved.length === 0) {
      throw new AppError('At least one backup storage target must be configured', 400);
    }
    return resolved;
  }

  private requireStorage(target: BackupTargetName): IBackupStorage {
    const storage = this.storages.get(target);
    if (!storage) {
      throw new AppError(
        `Backup storage target '${target}' is not configured. Configure NODESTACK_BACKUP_S3_* (or NODESTACK_S3_*) to enable S3 backups.`,
        400
      );
    }
    return storage;
  }

  private computeOverallStatus(outcomes: readonly BackupTargetOutcome[]): 'completed' | 'partial' | 'failed' {
    const okCount = outcomes.filter((o) => o.ok).length;
    if (okCount === outcomes.length) return 'completed';
    if (okCount > 0) return 'partial';
    return 'failed';
  }

  private async withRenewedLease<T>(
    leaseKey: string,
    fn: (verifyLease: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    if (!this.leaseManager) {
      return await fn(async () => {});
    }
    const ttlMs = 60_000;
    const lease = await this.leaseManager.acquire(leaseKey, ttlMs);
    if (!lease) {
      throw new AppError(
        `Another backup operation already holds lease '${leaseKey}'`,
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
      const renewed = await this.leaseManager?.renew(currentLease, ttlMs).catch(() => null);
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
      void this.leaseManager
        ?.renew(currentLease, ttlMs)
        .then((renewed) => {
          if (renewed) {
            currentLease = renewed;
          } else {
            leaseLost = true;
          }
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
        await this.leaseManager.release(currentLease).catch(() => {});
      }
    }
  }
}
