import type { Readable } from 'node:stream';
import type { DatabaseProvider } from '../datastore/database/dialects/ISqlDialect';
import type { SchemaField } from '../datastore/schema/models/Field';

export const BACKUP_FORMAT_VERSION = 1 as const;
export const NODESTACK_BACKUP_SERVER_VERSION = '3.1.0';

export type BackupScope = 'tenant' | 'host' | 'system';
export type BackupTargetName = 'local' | 's3';
export type BackupStatus = 'completed' | 'partial' | 'failed';

export interface BackupEncryptionDescriptor {
  readonly mode: 'none' | 'aes-256-gcm';
  readonly keyId?: string;
}

export interface BackupWireHeader {
  readonly v: number;
  readonly serverVersion: string;
  readonly kind: 'base' | 'delta';
  readonly timeline: number;
  readonly seq?: number;
  readonly fromSeq?: number;
  readonly toSeq?: number;
  readonly capturedGaps?: number[];
  readonly scope: BackupScope;
  readonly tenant?: string;
  readonly dialect: DatabaseProvider;
  readonly encryption: BackupEncryptionDescriptor;
  readonly createdAt: string;
}

export interface BackupSchemaFramePayload {
  readonly id: string;
  readonly displayName?: string;
  readonly type: 'base' | 'view';
  readonly system?: boolean;
  readonly pk: readonly string[];
  readonly rlsEnabled?: boolean;
  readonly schema: readonly SchemaField[];
  readonly indexes: readonly string[];
  readonly options: Record<string, any>;
}

export interface BackupViewFramePayload {
  readonly id: string;
  readonly displayName?: string;
  readonly rlsEnabled?: boolean;
  readonly schema: readonly SchemaField[];
  readonly options: Record<string, any>;
}

export type BackupPrimaryKeyValue = string | Record<string, string>;

export type BackupWireFrame =
  | ['M', BackupWireHeader]
  | ['S', string, BackupSchemaFramePayload]
  | ['T', string, string[]]
  | ['R', any[]]
  | ['V', string, BackupViewFramePayload]
  | ['I' | 'U' | 'D', number, string, BackupPrimaryKeyValue, Record<string, any> | null]
  | ['DDL', number, string, string, Record<string, any>];

export interface FileManifestEntry {
  readonly sha256: string;
  readonly size: number;
  readonly mimeType: string;
  readonly etag?: string;
  readonly lastModified?: string;
}

export type FilesManifest = Record<string, FileManifestEntry>;

export interface BackupSnapshotStats {
  readonly totalCollections: number;
  readonly totalRecords: number;
  readonly totalFiles: number;
  readonly uploadedBlobs: number;
  readonly skippedBlobs: number;
  readonly dbCompressedBytes: number;
  readonly filesTotalBytes: number;
  readonly tableCounts: Record<string, number>;
}

export interface TenantOrSystemSnapshotManifest {
  readonly formatVersion: number;
  readonly serverVersion: string;
  readonly id: string;
  readonly scope: 'tenant' | 'system';
  readonly tenant?: string;
  /** Set when this snapshot was created internally as part of a Host Backup (`scope: 'host'`). */
  readonly hostBackupId?: string;
  readonly dialect: DatabaseProvider;
  readonly timeline: number;
  readonly highSeq: number;
  readonly pendingGapSeqs: number[];
  readonly pendingGapObservedAt?: Record<string, string>;
  readonly baseRef: string;
  readonly baseSha256: string;
  readonly deltaRefs: Array<{
    readonly ref: string;
    readonly sha256: string;
    readonly fromSeq: number;
    readonly toSeq: number;
  }>;
  readonly filesManifestRef?: string;
  readonly filesManifestSha256?: string;
  readonly includeFiles: boolean;
  readonly includeEphemeralTables: boolean;
  readonly pinned: boolean;
  readonly encryption: BackupEncryptionDescriptor;
  readonly label?: string;
  readonly createdAt: string;
  readonly stats: BackupSnapshotStats;
}

export interface HostBackupManifest {
  readonly formatVersion: number;
  readonly serverVersion: string;
  readonly id: string;
  readonly scope: 'host';
  readonly createdAt: string;
  readonly pinned: boolean;
  readonly label?: string;
  readonly encryption: BackupEncryptionDescriptor;
  readonly jwtSecretFingerprint: string;
  readonly apiKeySecretFingerprint?: string;
  readonly vaultCanary: string;
  readonly systemSnapshot: {
    readonly id: string;
    readonly manifestRef: string;
    readonly sha256: string;
  };
  readonly tenantSnapshots: Record<
    string,
    {
      readonly id: string;
      readonly manifestRef: string;
      readonly sha256: string;
      readonly purged?: boolean;
      readonly purgedAt?: string;
    }
  >;
  readonly stats?: {
    readonly tenantCount: number;
    readonly totalRecords: number;
    readonly totalFiles: number;
    readonly dbCompressedBytes: number;
    readonly filesTotalBytes: number;
  };
}

export interface BackupStorageObject {
  readonly key: string;
  readonly size: number;
  readonly lastModified?: string;
  readonly etag?: string;
}

export interface BackupStoragePutResult {
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
  readonly etag?: string;
}

export interface BackupStorageTestResult {
  readonly ok: boolean;
  readonly target: BackupTargetName;
  readonly latencyMs: number;
  readonly error?: string;
}

/**
 * Pluggable streaming backup target storage (LocalFS / S3-compatible).
 */
export interface IBackupStorage {
  readonly name: BackupTargetName;
  putStream(
    key: string,
    stream: Readable,
    size: number,
    options?: { readonly contentType?: string; readonly sha256?: string }
  ): Promise<BackupStoragePutResult>;
  putBuffer(
    key: string,
    body: Buffer,
    options?: { readonly contentType?: string }
  ): Promise<BackupStoragePutResult>;
  getStream(key: string): Promise<{ stream: Readable; size: number; etag?: string } | null>;
  getBuffer(key: string): Promise<Buffer | null>;
  head(key: string): Promise<BackupStorageObject | null>;
  list(prefix?: string): Promise<BackupStorageObject[]>;
  delete(key: string): Promise<boolean>;
  deletePrefix(prefix: string): Promise<number>;
  testConnection(): Promise<BackupStorageTestResult>;
}

export interface BackupS3Config {
  readonly bucket: string;
  readonly region: string;
  readonly endpoint?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly forcePathStyle?: boolean;
  readonly prefix?: string;
  readonly allowedInternalHosts?: readonly string[];
}

export interface CreateBackupOptions {
  readonly scope: 'tenant' | 'host';
  readonly tenant?: string;
  readonly targets?: readonly BackupTargetName[];
  readonly includeFiles?: boolean;
  readonly includeEphemeralTables?: boolean;
  readonly preferReplica?: boolean;
  readonly pin?: boolean;
  readonly label?: string;
  readonly timeline?: number;
  readonly forceFull?: boolean;
}

export interface BackupTargetOutcome {
  readonly target: BackupTargetName;
  readonly ok: boolean;
  readonly error?: string;
}

export interface CreateBackupResult {
  readonly id: string;
  readonly scope: 'tenant' | 'host';
  readonly tenant?: string;
  readonly status: BackupStatus;
  readonly createdAt: string;
  readonly durationMs: number;
  readonly targets: BackupTargetOutcome[];
  readonly manifest: TenantOrSystemSnapshotManifest | HostBackupManifest;
}

export interface RestoreBackupOptions {
  readonly scope: 'tenant' | 'host';
  readonly backupId?: string;
  readonly latest?: boolean;
  readonly tenant?: string;
  readonly source: BackupTargetName;
  readonly allowSecretMismatch?: boolean;
  readonly preserveDbConfigs?: boolean;
  readonly includeFiles?: boolean;
}

export interface RestoreBackupResult {
  readonly backupId: string;
  readonly scope: 'tenant' | 'host';
  readonly tenant?: string;
  readonly source: BackupTargetName;
  readonly nextTimeline: number;
  readonly restoredTenants: string[];
  readonly totalCollections: number;
  readonly totalRecords: number;
  readonly restoredFiles: number;
  readonly durationMs: number;
  readonly warnings: string[];
}

export interface BackupListItem {
  readonly id: string;
  readonly scope: 'tenant' | 'host' | 'system';
  readonly kind?: 'base' | 'delta' | 'host';
  readonly deltaCount?: number;
  readonly tenantCount?: number;
  readonly tenant?: string;
  readonly hostBackupId?: string;
  readonly source: BackupTargetName;
  readonly timeline?: number;
  readonly highSeq?: number;
  readonly pinned: boolean;
  readonly label?: string;
  readonly createdAt: string;
  readonly totalRecords?: number;
  readonly totalFiles?: number;
  readonly dbCompressedBytes?: number;
  readonly filesTotalBytes?: number;
  readonly manifestRef: string;
}

export interface BackupTopologyNode {
  readonly id: string;
  readonly scope: 'host' | 'system' | 'tenant';
  readonly tenant?: string;
  readonly sources: readonly BackupTargetName[];
  readonly kind: 'host' | 'base' | 'delta';
  readonly deltaCount: number;
  readonly timeline?: number;
  readonly highSeq?: number;
  readonly hostBackupId?: string;
  readonly childIds?: readonly string[];
  readonly parentId?: string;
  readonly replayIds: readonly string[];
  readonly dependentCount: number;
  readonly pinned: boolean;
  readonly label?: string;
  readonly createdAt: string;
  readonly dbCompressedBytes: number;
  readonly filesTotalBytes: number;
  readonly totalRecords: number;
  readonly totalFiles: number;
  readonly tenantCount?: number;
}

export interface BackupTopologyView {
  readonly generatedAt: string;
  readonly source: BackupTargetName | 'all';
  readonly days: number | null;
  readonly totalNodesUnfiltered: number;
  readonly hasOlderHistory: boolean;
  readonly tenants: readonly string[];
  readonly nodes: readonly BackupTopologyNode[];
}

export interface BackupInspectResult {
  readonly backupId: string;
  readonly scope: 'tenant' | 'host' | 'system';
  readonly tenant?: string;
  readonly source: BackupTargetName;
  readonly manifest: TenantOrSystemSnapshotManifest | HostBackupManifest;
  readonly frames?: BackupWireFrame[];
  readonly totalFramesInspected?: number;
  readonly truncated?: boolean;
}

export interface BackupRetentionPolicy {
  /** Minimum most-recent snapshots to keep (default: 14) */
  readonly keepLast?: number;
  /** Maximum snapshot age in days — also enforces compliance expiry window (default: 30) */
  readonly maxAgeDays?: number;
  /** Optional GFS tiered retention: daily buckets */
  readonly keepDaily?: number;
  /** Optional GFS tiered retention: ISO weekly buckets */
  readonly keepWeekly?: number;
  /** Optional GFS tiered retention: monthly buckets */
  readonly keepMonthly?: number;
  /** Automatic Synthetic Full compaction threshold in deltas (default: 7) */
  readonly compactEveryDeltas?: number;
  /** Override to allow pruning pinned snapshots (default: false) */
  readonly includePinned?: boolean;
  /** Grace window in ms for Mark-and-Sweep GC (default: 15 minutes = 900_000 ms) */
  readonly graceWindowMs?: number;
}

export interface CompactionResult {
  readonly backupId: string;
  readonly scope: 'tenant' | 'system';
  readonly tenant?: string;
  readonly target: BackupTargetName;
  readonly compacted: boolean;
  readonly previousDeltaCount: number;
  readonly newBaseRef: string;
  readonly newBaseSha256: string;
  readonly compressedBytes: number;
  readonly totalCollections: number;
  readonly totalRecords: number;
  readonly tableCounts: Record<string, number>;
  readonly rebasedSnapshots: string[];
  readonly durationMs: number;
}

export interface RetentionGcResult {
  readonly scope: 'tenant' | 'host' | 'system';
  readonly tenant?: string;
  readonly target: BackupTargetName;
  readonly keptSnapshots: string[];
  readonly expiredSnapshots: string[];
  readonly compactedSnapshots: string[];
  readonly deletedManifests: number;
  readonly deletedArchives: number;
  readonly deletedBlobs: number;
  readonly skippedGraceWindow: number;
  readonly durationMs: number;
}

export type ErasureMode = 'delete' | 'anonymize';

export interface ErasureRule {
  readonly collection: string;
  readonly matchField: string;
  readonly mode: ErasureMode;
}

export interface ErasureCertificate {
  readonly erasureId: string;
  readonly tenantSlug: string;
  readonly subjectCollection: string;
  readonly subjectId: string;
  readonly subjectProofHash: string;
  readonly rules: ErasureRule[];
  readonly requestedBy: string;
  readonly reason: string;
  readonly erasedAt: string;
  readonly scrubbedSnapshots: string[];
}

export interface SubjectErasureOptions {
  readonly tenantSlug: string;
  readonly subjectCollection: string;
  readonly subjectId: string;
  readonly rules?: readonly ErasureRule[];
  readonly requestedBy: string;
  readonly reason: string;
  readonly targets?: readonly BackupTargetName[];
  readonly scrubArchives?: boolean;
}

export interface SubjectErasureResult {
  readonly certificate: ErasureCertificate;
  readonly deletedRecords: number;
  readonly anonymizedRecords: number;
  readonly cascadedIamRows: number;
  readonly scrubbedLogRows: number;
  readonly redactedAuditRows: number;
  readonly deletedLiveFiles: number;
  readonly writtenTargets: BackupTargetName[];
  readonly scrubResult?: ScrubArchivesResult;
  readonly scrubResults?: ScrubArchivesResult[];
}

export interface ScrubArchivesResult {
  readonly tenantSlug: string;
  readonly target: BackupTargetName;
  readonly scrubbedSnapshots: string[];
  readonly deletedUnscrubbedArchives: number;
  readonly deletedOrphanBlobs: number;
  readonly preservedSharedBlobs: number;
  readonly durationMs: number;
}

export interface TenantPurgeResult {
  readonly erasureId: string;
  readonly tenantSlug: string;
  readonly requestedBy: string;
  readonly reason: string;
  readonly purgedAt: string;
  readonly targets: Array<{
    readonly target: BackupTargetName;
    readonly deletedObjects: number;
    readonly updatedHostManifests: string[];
  }>;
}
