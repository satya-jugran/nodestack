import { ErrorCode } from '@nodestackapp/contracts';
import type { ILeaseManager } from '../../contracts/distributed';
import { AppError } from '../../kernel/errors/AppError';
import { BlobPoolManager } from './BlobPoolManager';
import { SyntheticCompactor } from './SyntheticCompactor';
import type {
  BackupRetentionPolicy,
  FilesManifest,
  HostBackupManifest,
  IBackupStorage,
  RetentionGcResult,
  TenantOrSystemSnapshotManifest,
} from './types';

export interface RunRetentionGcParams {
  readonly storage: IBackupStorage;
  readonly scope: 'tenant' | 'host' | 'system';
  readonly tenantSlug?: string;
  readonly policy?: BackupRetentionPolicy;
  readonly leaseManager?: ILeaseManager;
  readonly leaseTtlMs?: number;
  readonly scratchDir?: string;
  readonly nowMs?: number;
}

interface LoadedSnapshotEntry {
  readonly manifestRef: string;
  readonly manifest: TenantOrSystemSnapshotManifest;
}

interface LoadedHostEntry {
  readonly manifestRef: string;
  readonly manifest: HostBackupManifest;
}

/**
 * Policy-driven Snapshot Retention, Compact-Before-Prune, and Lease-Fenced Mark-and-Sweep GC (CRD §6).
 *
 * Guarantees:
 * - Never prunes a base or intermediate delta needed by a kept snapshot: automatically invokes
 *   `SyntheticCompactor` on dependent kept snapshots first and rebases newer siblings.
 * - Acquires `backup:lock:gc:<scope>` via `ILeaseManager` with heartbeat renewal (`ttlMs / 3`)
 *   and explicit lease verification before every upload, manifest commit, or delete.
 * - Skips unreferenced blobs/bases/deltas younger than `graceWindowMs` (default 15 minutes)
 *   so concurrent in-flight backup uploads are never swept prematurely.
 */
export class RetentionEngine {
  public static readonly DEFAULT_KEEP_LAST = 14;
  public static readonly DEFAULT_MAX_AGE_DAYS = 30;
  public static readonly DEFAULT_COMPACT_EVERY_DELTAS = 7;
  public static readonly DEFAULT_GRACE_WINDOW_MS = 15 * 60 * 1000;
  private static readonly DEFAULT_LEASE_TTL_MS = 60_000;

  constructor(private readonly compactor: SyntheticCompactor = new SyntheticCompactor()) {}

  /**
   * Pure policy evaluator: returns the set of snapshot IDs to keep given `keepLast`,
   * `maxAgeDays`, optional GFS tiers (`keepDaily`/`keepWeekly`/`keepMonthly`), and `pinned`.
   */
  public static evaluateRetention<T extends { readonly id: string; readonly createdAt: string; readonly pinned: boolean }>(
    snapshots: readonly T[],
    policy: BackupRetentionPolicy = {},
    nowMs: number = Date.now()
  ): Set<string> {
    const sorted = [...snapshots].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const kept = new Set<string>();
    const includePinned = Boolean(policy.includePinned);
    const hasGfs =
      (policy.keepDaily ?? 0) > 0 ||
      (policy.keepWeekly ?? 0) > 0 ||
      (policy.keepMonthly ?? 0) > 0;
    const keepLast =
      policy.keepLast !== undefined
        ? Math.max(0, Math.floor(policy.keepLast))
        : hasGfs
          ? 0
          : RetentionEngine.DEFAULT_KEEP_LAST;
    const effectiveMaxAgeDays =
      policy.maxAgeDays !== undefined
        ? Math.max(0, policy.maxAgeDays)
        : RetentionEngine.DEFAULT_MAX_AGE_DAYS;
    const maxAgeMs = effectiveMaxAgeDays > 0 ? effectiveMaxAgeDays * 86_400_000 : undefined;

    const withinAge = (snap: T): boolean => {
      if (maxAgeMs === undefined) return true;
      const ts = Date.parse(snap.createdAt);
      if (!Number.isFinite(ts)) return true;
      return nowMs - ts <= maxAgeMs;
    };

    // 1. Pinned snapshots are always exempt unless includePinned is explicitly true
    if (!includePinned) {
      for (const s of sorted) {
        if (s.pinned) kept.add(s.id);
      }
    }

    // 2. keepLast (bounded by maxAgeDays compliance expiry window when configured)
    let keptByLast = 0;
    for (const s of sorted) {
      if (keptByLast >= keepLast) break;
      if (!withinAge(s)) continue;
      kept.add(s.id);
      keptByLast++;
    }

    // 3. Optional GFS tiers (Daily / ISO Weekly / Monthly), bounded by maxAgeDays
    const dailyBuckets = new Set<string>();
    const weeklyBuckets = new Set<string>();
    const monthlyBuckets = new Set<string>();
    const keepDaily = Math.max(0, Math.floor(policy.keepDaily ?? 0));
    const keepWeekly = Math.max(0, Math.floor(policy.keepWeekly ?? 0));
    const keepMonthly = Math.max(0, Math.floor(policy.keepMonthly ?? 0));

    for (const s of sorted) {
      if (!withinAge(s)) continue;
      const date = new Date(s.createdAt);
      if (Number.isNaN(date.getTime())) continue;

      if (keepDaily > 0) {
        const dayKey = date.toISOString().slice(0, 10);
        if (!dailyBuckets.has(dayKey) && dailyBuckets.size < keepDaily) {
          dailyBuckets.add(dayKey);
          kept.add(s.id);
        }
      }
      if (keepWeekly > 0) {
        const weekKey = RetentionEngine.isoWeekKey(date);
        if (!weeklyBuckets.has(weekKey) && weeklyBuckets.size < keepWeekly) {
          weeklyBuckets.add(weekKey);
          kept.add(s.id);
        }
      }
      if (keepMonthly > 0) {
        const monthKey = date.toISOString().slice(0, 7);
        if (!monthlyBuckets.has(monthKey) && monthlyBuckets.size < keepMonthly) {
          monthlyBuckets.add(monthKey);
          kept.add(s.id);
        }
      }
    }

    return kept;
  }

  public async runRetentionGc(params: RunRetentionGcParams): Promise<RetentionGcResult> {
    const start = Date.now();
    const policy = params.policy || {};
    const nowMs = params.nowMs ?? Date.now();
    const graceWindowMs =
      policy.graceWindowMs !== undefined
        ? Math.max(0, policy.graceWindowMs)
        : RetentionEngine.DEFAULT_GRACE_WINDOW_MS;

    // Unify GC locks with backup/restore/compaction/scrub locks (`backup:lock:<scope>`)
    // so GC never races with concurrent createBackup, restoreBackup, compactBackup, or scrubArchives.
    const leaseKey =
      params.scope === 'tenant'
        ? `backup:lock:tenant:${params.tenantSlug || 'default'}`
        : params.scope === 'host'
          ? 'backup:lock:host'
          : 'backup:lock:system';
    const leaseTtlMs = params.leaseTtlMs ?? RetentionEngine.DEFAULT_LEASE_TTL_MS;

    return await this.withFencedLease(
      params.leaseManager,
      leaseKey,
      leaseTtlMs,
      async (verifyLease) => {
        if (params.scope === 'host') {
          return await this.runHostRetentionGc({
            storage: params.storage,
            policy,
            nowMs,
            graceWindowMs,
            scratchDir: params.scratchDir,
            leaseManager: params.leaseManager,
            leaseTtlMs,
            verifyLease,
            start,
          });
        }

        const slug = params.scope === 'tenant' ? (params.tenantSlug || 'default').trim() : undefined;
        const hostProtectedIds = await this.collectHostProtectedSnapshotIds(
          params.storage,
          params.scope,
          slug
        );

        return await this.runScopedRetentionGc({
          storage: params.storage,
          scope: params.scope,
          tenantSlug: slug,
          policy,
          nowMs,
          graceWindowMs,
          scratchDir: params.scratchDir,
          protectedIds: hostProtectedIds,
          verifyLease,
          start,
        });
      }
    );
  }

  /**
   * Immediately deletes any candidate blob hashes in `candidateBlobShas` that are NOT referenced
   * by any surviving `files.manifest.json` under `tenants/<slug>/snapshots/` (used by Tier 2
   * GDPR archive scrubbing so shared blobs stay intact while erased-only blobs are purged immediately).
   */
  public async sweepSpecificUnreferencedBlobs(params: {
    readonly storage: IBackupStorage;
    readonly tenantSlug: string;
    readonly candidateBlobShas: ReadonlySet<string>;
    readonly verifyLease?: () => Promise<void>;
  }): Promise<{ deletedBlobs: number; preservedSharedBlobs: number }> {
    if (params.candidateBlobShas.size === 0) {
      return { deletedBlobs: 0, preservedSharedBlobs: 0 };
    }

    const liveBlobs = await this.collectLiveTenantBlobShas(params.storage, params.tenantSlug);
    let deletedBlobs = 0;
    let preservedSharedBlobs = 0;

    for (const sha of params.candidateBlobShas) {
      if (liveBlobs.has(sha)) {
        preservedSharedBlobs++;
        continue;
      }
      if (params.verifyLease) {
        await params.verifyLease();
      }
      const key = BlobPoolManager.buildBlobKey(params.tenantSlug, sha);
      const removed = await params.storage.delete(key);
      if (removed) {
        deletedBlobs++;
      }
    }

    return { deletedBlobs, preservedSharedBlobs };
  }

  private async runHostRetentionGc(params: {
    readonly storage: IBackupStorage;
    readonly policy: BackupRetentionPolicy;
    readonly nowMs: number;
    readonly graceWindowMs: number;
    readonly scratchDir?: string;
    readonly leaseManager?: ILeaseManager;
    readonly leaseTtlMs: number;
    readonly verifyLease: () => Promise<void>;
    readonly start: number;
  }): Promise<RetentionGcResult> {
    const hostEntries = await this.loadHostManifests(params.storage);
    const keptHostIds = RetentionEngine.evaluateRetention(
      hostEntries.map((h) => h.manifest),
      params.policy,
      params.nowMs
    );

    const expiredHosts = hostEntries.filter((h) => !keptHostIds.has(h.manifest.id));
    let deletedManifests = 0;

    for (const h of expiredHosts) {
      await params.verifyLease();
      if (await params.storage.delete(h.manifestRef)) {
        deletedManifests++;
      }
    }

    // Collect snapshots still pinned by kept host manifests
    const keptHostEntries = hostEntries.filter((h) => keptHostIds.has(h.manifest.id));
    const protectedSystemIds = new Set<string>();
    const protectedByTenant = new Map<string, Set<string>>();
    const allTenantSlugs = new Set<string>();

    for (const h of keptHostEntries) {
      protectedSystemIds.add(h.manifest.systemSnapshot.id);
      for (const [slug, snap] of Object.entries(h.manifest.tenantSnapshots)) {
        if (!snap.purged) {
          allTenantSlugs.add(slug);
          let set = protectedByTenant.get(slug);
          if (!set) {
            set = new Set<string>();
            protectedByTenant.set(slug, set);
          }
          set.add(snap.id);
        }
      }
    }
    for (const h of expiredHosts) {
      for (const [slug, snap] of Object.entries(h.manifest.tenantSnapshots)) {
        if (!snap.purged) allTenantSlugs.add(slug);
      }
    }

    // Also discover any tenant directories directly under tenants/
    const tenantObjects = await params.storage.list('tenants/');
    for (const obj of tenantObjects) {
      const m = /^tenants\/([^/]+)\//.exec(obj.key);
      if (m) allTenantSlugs.add(m[1]);
    }

    const compactedSnapshots: string[] = [];
    let deletedArchives = 0;
    let deletedBlobs = 0;
    let skippedGraceWindow = 0;

    const sysGc = await this.withFencedLease(
      params.leaseManager,
      'backup:lock:system',
      params.leaseTtlMs,
      async (verifySystemLease) =>
        await this.runScopedRetentionGc({
          storage: params.storage,
          scope: 'system',
          policy: params.policy,
          nowMs: params.nowMs,
          graceWindowMs: params.graceWindowMs,
          scratchDir: params.scratchDir,
          protectedIds: protectedSystemIds,
          verifyLease: async () => {
            await params.verifyLease();
            await verifySystemLease();
          },
          start: params.start,
        })
    );
    compactedSnapshots.push(...sysGc.compactedSnapshots);
    deletedManifests += sysGc.deletedManifests;
    deletedArchives += sysGc.deletedArchives;
    skippedGraceWindow += sysGc.skippedGraceWindow;

    for (const slug of allTenantSlugs) {
      const tenantGc = await this.withFencedLease(
        params.leaseManager,
        `backup:lock:tenant:${slug}`,
        params.leaseTtlMs,
        async (verifyTenantLease) =>
          await this.runScopedRetentionGc({
            storage: params.storage,
            scope: 'tenant',
            tenantSlug: slug,
            policy: params.policy,
            nowMs: params.nowMs,
            graceWindowMs: params.graceWindowMs,
            scratchDir: params.scratchDir,
            protectedIds: protectedByTenant.get(slug) || new Set<string>(),
            verifyLease: async () => {
              await params.verifyLease();
              await verifyTenantLease();
            },
            start: params.start,
          })
      );
      compactedSnapshots.push(...tenantGc.compactedSnapshots);
      deletedManifests += tenantGc.deletedManifests;
      deletedArchives += tenantGc.deletedArchives;
      deletedBlobs += tenantGc.deletedBlobs;
      skippedGraceWindow += tenantGc.skippedGraceWindow;
    }

    return {
      scope: 'host',
      target: params.storage.name,
      keptSnapshots: keptHostEntries.map((h) => h.manifest.id),
      expiredSnapshots: expiredHosts.map((h) => h.manifest.id),
      compactedSnapshots,
      deletedManifests,
      deletedArchives,
      deletedBlobs,
      skippedGraceWindow,
      durationMs: Date.now() - params.start,
    };
  }

  private async runScopedRetentionGc(params: {
    readonly storage: IBackupStorage;
    readonly scope: 'tenant' | 'system';
    readonly tenantSlug?: string;
    readonly policy: BackupRetentionPolicy;
    readonly nowMs: number;
    readonly graceWindowMs: number;
    readonly scratchDir?: string;
    readonly protectedIds: ReadonlySet<string>;
    readonly verifyLease: () => Promise<void>;
    readonly start: number;
  }): Promise<RetentionGcResult> {
    const entries = await this.loadScopedManifests(params.storage, params.scope, params.tenantSlug);
    const keptIds = RetentionEngine.evaluateRetention(
      entries.map((e) => e.manifest),
      params.policy,
      params.nowMs
    );
    for (const pid of params.protectedIds) {
      keptIds.add(pid);
    }

    const keptEntries = entries
      .filter((e) => keptIds.has(e.manifest.id))
      .sort((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt)); // oldest first
    const expiredEntries = entries.filter((e) => !keptIds.has(e.manifest.id));

    const expiredIds = new Set(expiredEntries.map((e) => e.manifest.id));
    const expiredBaseRefs = new Set(
      expiredEntries.filter((e) => (e.manifest.deltaRefs || []).length === 0).map((e) => e.manifest.baseRef)
    );
    const expiredSnapshotPrefixes = expiredEntries.map((e) => {
      const idx = e.manifestRef.lastIndexOf('/');
      return idx >= 0 ? e.manifestRef.slice(0, idx + 1) : '';
    }).filter(Boolean);

    const compactedSnapshots: string[] = [];

    // 1. Compact-Before-Prune: compact any kept snapshot whose chain depends on an expired base or expired delta
    const liveEntryMap = new Map<string, LoadedSnapshotEntry>();
    for (const k of keptEntries) {
      liveEntryMap.set(k.manifest.id, k);
    }

    for (const k of keptEntries) {
      // Re-read current entry from map (may have been rebased by an earlier compaction in this loop)
      const current = liveEntryMap.get(k.manifest.id)!;
      const deltas = current.manifest.deltaRefs || [];
      if (deltas.length === 0) continue;

      const dependsOnExpiredBase = expiredBaseRefs.has(current.manifest.baseRef);
      const dependsOnExpiredDelta = deltas.some((d) =>
        expiredSnapshotPrefixes.some((pref) => d.ref.startsWith(pref))
      );

      if (!dependsOnExpiredBase && !dependsOnExpiredDelta) {
        continue;
      }

      const siblings = Array.from(liveEntryMap.values()).filter(
        (s) => s.manifest.id !== current.manifest.id
      );
      const compactRes = await this.compactor.compactSnapshot({
        storage: params.storage,
        manifestRef: current.manifestRef,
        manifest: current.manifest,
        scratchDir: params.scratchDir,
        verifyLease: params.verifyLease,
        siblingSnapshots: siblings,
      });

      if (compactRes.compacted) {
        compactedSnapshots.push(current.manifest.id);
        // Reload updated manifest & rebased siblings from storage so subsequent checks see fresh refs
        const reloadedBuf = await params.storage.getBuffer(current.manifestRef);
        if (reloadedBuf) {
          liveEntryMap.set(current.manifest.id, {
            manifestRef: current.manifestRef,
            manifest: JSON.parse(reloadedBuf.toString('utf8')),
          });
        }
        for (const rebasedId of compactRes.rebasedSnapshots) {
          const sibEntry = liveEntryMap.get(rebasedId);
          if (!sibEntry) continue;
          const sibBuf = await params.storage.getBuffer(sibEntry.manifestRef);
          if (sibBuf) {
            liveEntryMap.set(rebasedId, {
              manifestRef: sibEntry.manifestRef,
              manifest: JSON.parse(sibBuf.toString('utf8')),
            });
          }
        }
      }
    }

    // 2. Delete expired snapshot manifests & files.manifest.json
    let deletedManifests = 0;
    for (const exp of expiredEntries) {
      await params.verifyLease();
      if (await params.storage.delete(exp.manifestRef)) {
        deletedManifests++;
      }
      if (exp.manifest.filesManifestRef) {
        await params.storage.delete(exp.manifest.filesManifestRef).catch(() => {});
      }
    }

    // 3. Mark-and-Sweep GC over bases, deltas, and blobs with 15-minute upload grace window
    const survivingEntries = await this.loadScopedManifests(
      params.storage,
      params.scope,
      params.tenantSlug
    );
    const liveBases = new Set<string>();
    const liveDeltas = new Set<string>();
    const liveBlobKeys = new Set<string>();
    let blobSweepSafe = true;

    for (const entry of survivingEntries) {
      liveBases.add(entry.manifest.baseRef);
      for (const d of entry.manifest.deltaRefs || []) {
        liveDeltas.add(d.ref);
      }
      if (params.scope === 'tenant' && params.tenantSlug && entry.manifest.filesManifestRef) {
        try {
          const fmBuf = await params.storage.getBuffer(entry.manifest.filesManifestRef);
          if (!fmBuf) {
            blobSweepSafe = false;
            continue;
          }
          const fm = JSON.parse(fmBuf.toString('utf8')) as FilesManifest;
          for (const fEntry of Object.values(fm)) {
            if (fEntry?.sha256) {
              liveBlobKeys.add(BlobPoolManager.buildBlobKey(params.tenantSlug, fEntry.sha256));
            }
          }
        } catch {
          // If any surviving files manifest cannot be read/parsed, skip blob sweep to avoid data loss
          blobSweepSafe = false;
        }
      }
    }

    const rootPrefix =
      params.scope === 'tenant' ? `tenants/${params.tenantSlug}/` : 'system/';
    const allObjects = await params.storage.list(rootPrefix);

    let deletedArchives = 0;
    let deletedBlobs = 0;
    let skippedGraceWindow = 0;

    for (const obj of allObjects) {
      const isBase = obj.key.startsWith(`${rootPrefix}bases/`) && obj.key.endsWith('.nsb.zst');
      const isDelta = obj.key.includes('/delta_') && obj.key.endsWith('.nsb.zst');
      const isBlob = params.scope === 'tenant' && obj.key.startsWith(`${rootPrefix}blobs/`);

      if (!isBase && !isDelta && !isBlob) {
        continue;
      }

      if (isBase && liveBases.has(obj.key)) continue;
      if (isDelta && liveDeltas.has(obj.key)) continue;
      if (isBlob && (!blobSweepSafe || liveBlobKeys.has(obj.key))) continue;

      // Enforce 15-minute grace window against sweeping in-flight concurrent uploads
      if (params.graceWindowMs > 0) {
        const modMs = obj.lastModified ? Date.parse(obj.lastModified) : Number.NaN;
        if (!Number.isFinite(modMs) || params.nowMs - modMs < params.graceWindowMs) {
          skippedGraceWindow++;
          continue;
        }
      }

      await params.verifyLease();
      const removed = await params.storage.delete(obj.key);
      if (removed) {
        if (isBlob) {
          deletedBlobs++;
        } else {
          deletedArchives++;
        }
      }
    }

    return {
      scope: params.scope,
      tenant: params.tenantSlug,
      target: params.storage.name,
      keptSnapshots: survivingEntries.map((e) => e.manifest.id),
      expiredSnapshots: Array.from(expiredIds),
      compactedSnapshots,
      deletedManifests,
      deletedArchives,
      deletedBlobs,
      skippedGraceWindow,
      durationMs: Date.now() - params.start,
    };
  }

  private async collectLiveTenantBlobShas(
    storage: IBackupStorage,
    tenantSlug: string
  ): Promise<Set<string>> {
    const entries = await this.loadScopedManifests(storage, 'tenant', tenantSlug);
    const liveShas = new Set<string>();
    for (const e of entries) {
      if (!e.manifest.filesManifestRef) continue;
      try {
        const buf = await storage.getBuffer(e.manifest.filesManifestRef);
        if (!buf) continue;
        const fm = JSON.parse(buf.toString('utf8')) as FilesManifest;
        for (const f of Object.values(fm)) {
          if (f?.sha256) liveShas.add(f.sha256);
        }
      } catch {
        // Ignore unreadable manifest
      }
    }
    return liveShas;
  }

  private async collectHostProtectedSnapshotIds(
    storage: IBackupStorage,
    scope: 'tenant' | 'system',
    tenantSlug?: string
  ): Promise<Set<string>> {
    const protectedIds = new Set<string>();
    const hosts = await this.loadHostManifests(storage);
    for (const h of hosts) {
      if (scope === 'system') {
        protectedIds.add(h.manifest.systemSnapshot.id);
      } else if (tenantSlug && h.manifest.tenantSnapshots[tenantSlug] && !h.manifest.tenantSnapshots[tenantSlug].purged) {
        protectedIds.add(h.manifest.tenantSnapshots[tenantSlug].id);
      }
    }
    return protectedIds;
  }

  private async loadHostManifests(storage: IBackupStorage): Promise<LoadedHostEntry[]> {
    const objs = await storage.list('host/');
    const results: LoadedHostEntry[] = [];
    for (const obj of objs) {
      if (!obj.key.endsWith('/manifest.json')) continue;
      try {
        const buf = await storage.getBuffer(obj.key);
        if (!buf) continue;
        const parsed = JSON.parse(buf.toString('utf8')) as HostBackupManifest;
        if (parsed.scope === 'host') {
          results.push({ manifestRef: obj.key, manifest: parsed });
        }
      } catch {
        // Skip corrupt manifest
      }
    }
    return results;
  }

  private async loadScopedManifests(
    storage: IBackupStorage,
    scope: 'tenant' | 'system',
    tenantSlug?: string
  ): Promise<LoadedSnapshotEntry[]> {
    const prefix =
      scope === 'tenant'
        ? `tenants/${tenantSlug || 'default'}/snapshots/`
        : 'system/snapshots/';
    const objs = await storage.list(prefix);
    const results: LoadedSnapshotEntry[] = [];
    for (const obj of objs) {
      if (!obj.key.endsWith('/manifest.json')) continue;
      try {
        const buf = await storage.getBuffer(obj.key);
        if (!buf) continue;
        const parsed = JSON.parse(buf.toString('utf8')) as TenantOrSystemSnapshotManifest;
        if (parsed.scope === scope) {
          results.push({ manifestRef: obj.key, manifest: parsed });
        }
      } catch {
        // Skip corrupt manifest
      }
    }
    return results;
  }

  private async withFencedLease<T>(
    leaseManager: ILeaseManager | undefined,
    leaseKey: string,
    ttlMs: number,
    fn: (verifyLease: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    if (!leaseManager) {
      return await fn(async () => {});
    }

    const lease = await leaseManager.acquire(leaseKey, ttlMs);
    if (!lease) {
      throw new AppError(
        `Another backup/GC operation already holds lease '${leaseKey}'`,
        409,
        undefined,
        ErrorCode.BACKUP_LEASE_CONFLICT
      );
    }

    let currentLease = lease;
    let leaseLost = false;
    const heartbeatMs = Math.max(50, Math.floor(ttlMs / 3));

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
    }, heartbeatMs);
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

  private static isoWeekKey(date: Date): string {
    const tmp = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const dayNum = tmp.getUTCDay() || 7;
    tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
    return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  }
}
