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
  readonly tenant?: string;
  readonly source: BackupTargetName;
  readonly timeline?: number;
  readonly highSeq?: number;
  readonly pinned: boolean;
  readonly label?: string;
  readonly createdAt: string;
  readonly totalRecords?: number;
  readonly totalFiles?: number;
  readonly dbCompressedBytes?: number;
  readonly manifestRef: string;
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
