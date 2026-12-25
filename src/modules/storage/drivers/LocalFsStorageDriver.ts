import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  IObjectStorageDriver,
  ObjectMetadata,
  ObjectPutOptions,
} from '../../../contracts/storage';
import { AppError } from '../../../kernel/errors/AppError';
import { inferMimeTypeFromKey, normalizeStorageKey } from '../storageKey';

/**
 * Local filesystem implementation of `IObjectStorageDriver` with strict
 * root containment and traversal protection.
 */
export class LocalFsStorageDriver implements IObjectStorageDriver {
  public readonly name = 'local-fs';
  private baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  public getBaseDir(): string {
    return this.baseDir;
  }

  public setBaseDir(baseDir: string): void {
    this.baseDir = baseDir;
  }

  public resolveLocalFilePath(key: string): string | null {
    const normalized = normalizeStorageKey(key);
    const filePath = this.resolveContainedPath(normalized);
    return fs.existsSync(filePath) ? filePath : null;
  }

  public async putObject(
    key: string,
    body: Buffer,
    options?: ObjectPutOptions
  ): Promise<ObjectMetadata> {
    const normalized = normalizeStorageKey(key);
    const filePath = this.resolveContainedPath(normalized);
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(filePath, body);

    const stat = await fs.promises.stat(filePath);
    return {
      key: normalized,
      size: body.byteLength,
      mimeType: options?.mimeType || inferMimeTypeFromKey(normalized),
      etag: crypto.createHash('sha256').update(body).digest('hex'),
      lastModified: stat.mtime.toISOString(),
      metadata: options?.metadata ? { ...options.metadata } : undefined,
    };
  }

  public async getObject(key: string): Promise<{ body: Buffer; metadata: ObjectMetadata } | null> {
    const normalized = normalizeStorageKey(key);
    const filePath = this.resolveContainedPath(normalized);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) {
      return null;
    }
    const body = await fs.promises.readFile(filePath);
    return {
      body,
      metadata: {
        key: normalized,
        size: body.byteLength,
        mimeType: inferMimeTypeFromKey(normalized),
        etag: crypto.createHash('sha256').update(body).digest('hex'),
        lastModified: stat.mtime.toISOString(),
      },
    };
  }

  public async headObject(key: string): Promise<ObjectMetadata | null> {
    const normalized = normalizeStorageKey(key);
    const filePath = this.resolveContainedPath(normalized);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) {
      return null;
    }
    return {
      key: normalized,
      size: stat.size,
      mimeType: inferMimeTypeFromKey(normalized),
      lastModified: stat.mtime.toISOString(),
    };
  }

  public async getObjectStream(
    key: string
  ): Promise<{ stream: Readable; metadata: ObjectMetadata } | null> {
    const normalized = normalizeStorageKey(key);
    const filePath = this.resolveContainedPath(normalized);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) {
      return null;
    }
    return {
      stream: fs.createReadStream(filePath),
      metadata: {
        key: normalized,
        size: stat.size,
        mimeType: inferMimeTypeFromKey(normalized),
        lastModified: stat.mtime.toISOString(),
      },
    };
  }

  public async putObjectStream(
    key: string,
    stream: Readable,
    _size: number,
    options?: ObjectPutOptions
  ): Promise<ObjectMetadata> {
    const normalized = normalizeStorageKey(key);
    const filePath = this.resolveContainedPath(normalized);
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true });

    const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const hash = crypto.createHash('sha256');
    let bytesWritten = 0;

    const hashPass = new Transform({
      transform(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytesWritten += buf.byteLength;
        hash.update(buf);
        cb(null, buf);
      },
    });

    try {
      await pipeline(stream, hashPass, fs.createWriteStream(tmpPath));
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }

    const stat = await fs.promises.stat(filePath);
    return {
      key: normalized,
      size: bytesWritten,
      mimeType: options?.mimeType || inferMimeTypeFromKey(normalized),
      etag: hash.digest('hex'),
      lastModified: stat.mtime.toISOString(),
      metadata: options?.metadata ? { ...options.metadata } : undefined,
    };
  }

  public async deleteObject(key: string): Promise<boolean> {
    const normalized = normalizeStorageKey(key);
    const filePath = this.resolveContainedPath(normalized);
    if (!fs.existsSync(filePath)) {
      return false;
    }
    try {
      await fs.promises.unlink(filePath);
      return true;
    } catch (err: any) {
      if (err?.code === 'ENOENT') return false;
      throw err;
    }
  }

  public async deletePrefix(prefix: string): Promise<number> {
    const normalized = normalizeStorageKey(prefix, true);
    if (!normalized) {
      return 0;
    }
    const targetDir = this.resolveContainedPath(normalized);
    if (!fs.existsSync(targetDir)) {
      return 0;
    }
    const listed = await this.listObjects(normalized);
    await fs.promises.rm(targetDir, { recursive: true, force: true });
    return listed.length;
  }

  public async listObjects(prefix = ''): Promise<ObjectMetadata[]> {
    const normalizedPrefix = normalizeStorageKey(prefix, true);
    const rootResolved = path.resolve(this.baseDir);
    if (!fs.existsSync(rootResolved)) {
      return [];
    }

    const results: ObjectMetadata[] = [];
    const startDir = normalizedPrefix ? this.resolveContainedPath(normalizedPrefix) : rootResolved;

    if (fs.existsSync(startDir)) {
      const stat = await fs.promises.stat(startDir);
      if (stat.isFile()) {
        results.push({
          key: normalizedPrefix,
          size: stat.size,
          mimeType: inferMimeTypeFromKey(normalizedPrefix),
          lastModified: stat.mtime.toISOString(),
        });
        return results;
      }
      await this.walkDir(startDir, rootResolved, results);
      return results;
    }

    // Prefix may match a partial filename/directory prefix inside parent dir
    const parentDir = path.dirname(startDir);
    if (fs.existsSync(parentDir) && this.isContained(parentDir)) {
      const allInParent: ObjectMetadata[] = [];
      await this.walkDir(parentDir, rootResolved, allInParent);
      return allInParent.filter((m) => m.key.startsWith(normalizedPrefix));
    }

    return results;
  }

  private async walkDir(dir: string, rootResolved: string, out: ObjectMetadata[]): Promise<void> {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (!this.isContained(fullPath)) continue;
      if (entry.isDirectory()) {
        await this.walkDir(fullPath, rootResolved, out);
      } else if (entry.isFile()) {
        const stat = await fs.promises.stat(fullPath);
        const relKey = path.relative(rootResolved, fullPath).split(path.sep).join('/');
        out.push({
          key: relKey,
          size: stat.size,
          mimeType: inferMimeTypeFromKey(relKey),
          lastModified: stat.mtime.toISOString(),
        });
      }
    }
  }

  private resolveContainedPath(normalizedKey: string): string {
    const resolvedBase = path.resolve(this.baseDir);
    const segments = normalizedKey.split('/');
    const targetPath = path.resolve(resolvedBase, ...segments);
    if (!this.isContained(targetPath)) {
      throw new AppError('Path traversal detected in target file path', 400);
    }
    return targetPath;
  }

  private isContained(targetPath: string): boolean {
    if (typeof targetPath !== 'string' || targetPath.includes('\0')) {
      return false;
    }
    const resolvedBase = path.resolve(this.baseDir);
    const resolvedTarget = path.resolve(targetPath);
    const resolvedBaseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
    const rel = path.relative(resolvedBase, resolvedTarget);
    return (
      (resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBaseWithSep)) &&
      !rel.startsWith('..') &&
      !path.isAbsolute(rel)
    );
  }
}
