import type { Readable } from 'node:stream';

export interface ObjectPutOptions {
  readonly mimeType?: string;
  readonly metadata?: Record<string, string>;
  readonly maxSizeBytes?: number;
  readonly allowedMimeTypes?: readonly string[];
}

export interface ObjectMetadata {
  readonly key: string;
  readonly size: number;
  readonly mimeType: string;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly metadata?: Record<string, string>;
}

export interface PresignedUrlOptions {
  readonly method?: 'GET' | 'PUT';
  readonly expiresInSeconds?: number;
  readonly contentType?: string;
}

/**
 * Unified Object Storage Driver Port (LocalFS / S3-compatible / Memory).
 */
export interface IObjectStorageDriver {
  readonly name: string;
  putObject(key: string, body: Buffer, options?: ObjectPutOptions): Promise<ObjectMetadata>;
  getObject(key: string): Promise<{ body: Buffer; metadata: ObjectMetadata } | null>;
  headObject(key: string): Promise<ObjectMetadata | null>;
  deleteObject(key: string): Promise<boolean>;
  deletePrefix(prefix: string): Promise<number>;
  listObjects(prefix?: string): Promise<ObjectMetadata[]>;
  /** Optional streaming read for large objects without full-file RAM buffering */
  getObjectStream?(key: string): Promise<{ stream: Readable; metadata: ObjectMetadata } | null>;
  /** Optional streaming write for large objects without full-file RAM buffering */
  putObjectStream?(
    key: string,
    stream: Readable,
    size: number,
    options?: ObjectPutOptions
  ): Promise<ObjectMetadata>;
  getPresignedUrl?(key: string, options?: PresignedUrlOptions): Promise<string>;
  /** Optional local filesystem path resolver for zero-copy streaming on LocalFS drivers */
  resolveLocalFilePath?(key: string): string | null;
}

export interface ObjectStorageDriverContext {
  readonly tenantId: string;
  readonly storageDir: string;
}

/**
 * Pluggable factory creating per-tenant `IObjectStorageDriver` instances.
 */
export interface IObjectStorageDriverFactory {
  createDriver(ctx: ObjectStorageDriverContext): IObjectStorageDriver;
}

/**
 * Minimal cross-module file storage cleanup port used by IAM/Datastore without
 * coupling directly to concrete `FileStorageService`.
 */
export interface IFileStorageService {
  deleteRecordFiles(collectionId: string, recordId: string): Promise<void>;
  [key: string]: any;
}
