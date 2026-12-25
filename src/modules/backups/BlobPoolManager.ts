import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ErrorCode } from '@nodestackapp/contracts';
import type { IObjectStorageDriver, ObjectMetadata } from '../../contracts/storage';
import { AppError } from '../../kernel/errors/AppError';
import { TupleZstdCodec } from './TupleZstdCodec';
import type { BackupTargetName, FilesManifest, IBackupStorage } from './types';

export interface BlobSyncResult {
  readonly filesManifest: FilesManifest;
  readonly totalFiles: number;
  readonly uploadedBlobs: number;
  readonly skippedBlobs: number;
  readonly totalBytes: number;
  readonly failedTargets: ReadonlyMap<BackupTargetName, string>;
}

export interface BlobRestoreResult {
  readonly restoredFiles: number;
  readonly skippedFiles: number;
  readonly deletedFiles: number;
  readonly totalBytes: number;
}

/**
 * Tenant-isolated content-addressed blob pool (`tenants/<slug>/blobs/<aa>/<sha256>`).
 *
 * Uses a stateless hash cache hydrated from the previous snapshot's `files.manifest.json`
 * so unchanged files are never re-read or re-uploaded—even across different Multi-VPS nodes
 * or ephemeral containers—and streams large files without buffering whole objects in V8 heap.
 */
export class BlobPoolManager {
  public static buildBlobKey(tenantSlug: string, sha256: string): string {
    const prefix = sha256.slice(0, 2);
    return `tenants/${tenantSlug}/blobs/${prefix}/${sha256}`;
  }

  public async syncTenantFiles(params: {
    readonly tenantSlug: string;
    readonly objectStorage: IObjectStorageDriver;
    readonly backupStorages: readonly IBackupStorage[];
    readonly previousFilesManifest?: FilesManifest;
    readonly includeFiles?: boolean;
    readonly scratchDir?: string;
  }): Promise<BlobSyncResult> {
    if (params.includeFiles === false) {
      return {
        filesManifest: {},
        totalFiles: 0,
        uploadedBlobs: 0,
        skippedBlobs: 0,
        totalBytes: 0,
        failedTargets: new Map(),
      };
    }

    const liveObjects = await params.objectStorage.listObjects('');
    const prevManifest = params.previousFilesManifest || {};
    const nextManifest: FilesManifest = {};
    const failedTargets = new Map<BackupTargetName, string>();

    let uploadedBlobs = 0;
    let skippedBlobs = 0;
    let totalBytes = 0;

    // Track blobs already verified present on each target during this run
    const verifiedPresent = new Set<string>();
    const scratchRoot = params.scratchDir || os.tmpdir();
    await fs.promises.mkdir(scratchRoot, { recursive: true });

    for (const meta of liveObjects) {
      totalBytes += meta.size;
      const cached = prevManifest[meta.key];
      const cacheMatch =
        Boolean(cached) &&
        cached.size === meta.size &&
        ((Boolean(meta.etag) && cached.etag === meta.etag) ||
          (Boolean(meta.lastModified) && cached.lastModified === meta.lastModified));

      let sha256: string;
      let tempFilePath: string | null = null;
      let localSourcePath: string | null = null;
      let inMemoryBuf: Buffer | null = null;

      try {
        if (cacheMatch) {
          sha256 = cached.sha256;
        } else {
          // Hash without full-file V8 heap buffering whenever possible
          const resolvedLocal = params.objectStorage.resolveLocalFilePath?.(meta.key) ?? null;
          if (resolvedLocal && fs.existsSync(resolvedLocal)) {
            localSourcePath = resolvedLocal;
            const hashed = await TupleZstdCodec.hashFileSha256(resolvedLocal);
            sha256 = hashed.sha256;
          } else if (typeof params.objectStorage.getObjectStream === 'function') {
            const streamRes = await params.objectStorage.getObjectStream(meta.key);
            if (!streamRes) {
              continue; // File vanished concurrently
            }
            tempFilePath = path.join(
              scratchRoot,
              `nsbak_blob_${crypto.randomBytes(8).toString('hex')}.tmp`
            );
            const hashed = await TupleZstdCodec.streamToFileWithSha256(streamRes.stream, tempFilePath);
            sha256 = hashed.sha256;
          } else {
            const obj = await params.objectStorage.getObject(meta.key);
            if (!obj) {
              continue;
            }
            inMemoryBuf = obj.body;
            sha256 = crypto.createHash('sha256').update(obj.body).digest('hex');
          }
        }

        const blobKey = BlobPoolManager.buildBlobKey(params.tenantSlug, sha256);
        let uploadedToAnyTarget = false;

        for (const storage of params.backupStorages) {
          if (failedTargets.has(storage.name)) {
            continue;
          }
          const checkId = `${storage.name}:${blobKey}`;
          if (verifiedPresent.has(checkId)) {
            continue;
          }

          try {
            const existing = await storage.head(blobKey);
            if (existing) {
              verifiedPresent.add(checkId);
              continue;
            }

            // Blob missing on this backup target -> ensure we have a readable source (even on cache hit, e.g. new S3 target!)
            if (!localSourcePath && !tempFilePath && !inMemoryBuf) {
              const resolvedLocal = params.objectStorage.resolveLocalFilePath?.(meta.key) ?? null;
              if (resolvedLocal && fs.existsSync(resolvedLocal)) {
                localSourcePath = resolvedLocal;
              } else if (typeof params.objectStorage.getObjectStream === 'function') {
                const streamRes = await params.objectStorage.getObjectStream(meta.key);
                if (!streamRes) continue;
                tempFilePath = path.join(
                  scratchRoot,
                  `nsbak_blob_${crypto.randomBytes(8).toString('hex')}.tmp`
                );
                const hashed = await TupleZstdCodec.streamToFileWithSha256(streamRes.stream, tempFilePath);
                sha256 = hashed.sha256;
              } else {
                const obj = await params.objectStorage.getObject(meta.key);
                if (!obj) continue;
                inMemoryBuf = obj.body;
              }
            }

            const sourceFile = localSourcePath || tempFilePath;
            if (sourceFile) {
              const stat = await fs.promises.stat(sourceFile);
              await storage.putStream(blobKey, fs.createReadStream(sourceFile), stat.size, {
                contentType: 'application/octet-stream',
                sha256,
              });
            } else if (inMemoryBuf) {
              await storage.putBuffer(blobKey, inMemoryBuf, {
                contentType: 'application/octet-stream',
              });
            }

            verifiedPresent.add(checkId);
            uploadedToAnyTarget = true;
          } catch (targetErr: any) {
            failedTargets.set(storage.name, targetErr?.message || String(targetErr));
          }
        }

        if (uploadedToAnyTarget) {
          uploadedBlobs++;
        } else {
          skippedBlobs++;
        }

        nextManifest[meta.key] = {
          sha256,
          size: meta.size,
          mimeType: meta.mimeType,
          ...(meta.etag ? { etag: meta.etag } : {}),
          ...(meta.lastModified ? { lastModified: meta.lastModified } : {}),
        };
      } finally {
        if (tempFilePath) {
          await fs.promises.unlink(tempFilePath).catch(() => {});
        }
      }
    }

    return {
      filesManifest: nextManifest,
      totalFiles: Object.keys(nextManifest).length,
      uploadedBlobs,
      skippedBlobs,
      totalBytes,
      failedTargets,
    };
  }

  public async restoreTenantFiles(params: {
    readonly tenantSlug: string;
    readonly filesManifest: FilesManifest;
    readonly objectStorage: IObjectStorageDriver;
    readonly sourceStorage: IBackupStorage;
    readonly scratchDir?: string;
  }): Promise<BlobRestoreResult> {
    const scratchRoot = params.scratchDir || os.tmpdir();
    await fs.promises.mkdir(scratchRoot, { recursive: true });
    const targetEntries = Object.entries(params.filesManifest);
    const targetKeys = new Set(targetEntries.map(([k]) => k));

    const existingLive = await params.objectStorage.listObjects('');
    const liveMap = new Map<string, ObjectMetadata>();
    for (const item of existingLive) {
      liveMap.set(item.key, item);
    }

    let deletedFiles = 0;
    for (const item of existingLive) {
      if (!targetKeys.has(item.key)) {
        await params.objectStorage.deleteObject(item.key);
        deletedFiles++;
      }
    }

    let restoredFiles = 0;
    let skippedFiles = 0;
    let totalBytes = 0;

    for (const [relKey, entry] of targetEntries) {
      totalBytes += entry.size;
      const existing = liveMap.get(relKey);
      if (existing && existing.size === entry.size) {
        const currentSha = await this.computeLiveObjectSha256(params.objectStorage, relKey);
        if (currentSha === entry.sha256) {
          skippedFiles++;
          continue;
        }
      }

      const blobKey = BlobPoolManager.buildBlobKey(params.tenantSlug, entry.sha256);
      const streamRes = await params.sourceStorage.getStream(blobKey);
      if (!streamRes) {
        throw new AppError(
          `Missing backup blob '${blobKey}' required for file '${relKey}'`,
          404,
          undefined,
          ErrorCode.BACKUP_CHAIN_BROKEN
        );
      }

      const tempFilePath = path.join(
        scratchRoot,
        `nsbak_restore_blob_${crypto.randomBytes(8).toString('hex')}.tmp`
      );
      try {
        const downloaded = await TupleZstdCodec.streamToFileWithSha256(streamRes.stream, tempFilePath);
        if (downloaded.sha256 !== entry.sha256) {
          throw new AppError(
            `Corrupted backup blob '${blobKey}': expected SHA-256 ${entry.sha256}, got ${downloaded.sha256}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }

        if (typeof params.objectStorage.putObjectStream === 'function') {
          await params.objectStorage.putObjectStream(
            relKey,
            fs.createReadStream(tempFilePath),
            downloaded.size,
            { mimeType: entry.mimeType }
          );
        } else {
          const buf = await fs.promises.readFile(tempFilePath);
          await params.objectStorage.putObject(relKey, buf, { mimeType: entry.mimeType });
        }
        restoredFiles++;
      } finally {
        await fs.promises.unlink(tempFilePath).catch(() => {});
      }
    }

    return {
      restoredFiles,
      skippedFiles,
      deletedFiles,
      totalBytes,
    };
  }

  private async computeLiveObjectSha256(
    objectStorage: IObjectStorageDriver,
    key: string
  ): Promise<string | null> {
    const resolvedLocal = objectStorage.resolveLocalFilePath?.(key) ?? null;
    if (resolvedLocal && fs.existsSync(resolvedLocal)) {
      const { sha256 } = await TupleZstdCodec.hashFileSha256(resolvedLocal);
      return sha256;
    }
    if (typeof objectStorage.getObjectStream === 'function') {
      const streamRes = await objectStorage.getObjectStream(key);
      if (!streamRes) return null;
      return await new Promise<string>((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        streamRes.stream.on('data', (chunk) =>
          hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        );
        streamRes.stream.on('end', () => resolve(hash.digest('hex')));
        streamRes.stream.on('error', reject);
      });
    }
    const obj = await objectStorage.getObject(key);
    if (!obj) return null;
    return crypto.createHash('sha256').update(obj.body).digest('hex');
  }
}
