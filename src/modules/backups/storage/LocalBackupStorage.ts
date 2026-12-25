import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '../../../kernel/errors/AppError';
import { normalizeStorageKey } from '../../storage/storageKey';
import type {
  BackupStorageObject,
  BackupStoragePutResult,
  BackupStorageTestResult,
  IBackupStorage,
} from '../types';

/**
 * Local filesystem `IBackupStorage` with atomic temp+rename writes,
 * streaming I/O, and strict root path traversal containment.
 */
export class LocalBackupStorage implements IBackupStorage {
  public readonly name = 'local' as const;
  private readonly baseDir: string;

  constructor(baseDir: string) {
    if (!baseDir || !baseDir.trim()) {
      throw new AppError('LocalBackupStorage requires a non-empty baseDir', 400);
    }
    this.baseDir = path.resolve(baseDir);
  }

  public getBaseDir(): string {
    return this.baseDir;
  }

  public async putStream(
    key: string,
    stream: Readable,
    _size: number,
    options?: { readonly contentType?: string; readonly sha256?: string }
  ): Promise<BackupStoragePutResult> {
    const normalized = normalizeStorageKey(key);
    const targetPath = this.resolveContainedPath(normalized);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });

    const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const hash = crypto.createHash('sha256');
    let bytes = 0;

    const meter = new Transform({
      transform(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.byteLength;
        hash.update(buf);
        cb(null, buf);
      },
    });

    try {
      await pipeline(stream, meter, fs.createWriteStream(tmpPath));
      const actualSha = hash.digest('hex');
      if (options?.sha256 && actualSha !== options.sha256) {
        throw new AppError(
          `LocalBackupStorage SHA-256 mismatch while writing '${normalized}'`,
          500
        );
      }
      await fs.promises.rename(tmpPath, targetPath);
      return {
        key: normalized,
        size: bytes,
        sha256: actualSha,
        etag: actualSha,
      };
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  public async putBuffer(
    key: string,
    body: Buffer,
    _options?: { readonly contentType?: string }
  ): Promise<BackupStoragePutResult> {
    const normalized = normalizeStorageKey(key);
    const targetPath = this.resolveContainedPath(normalized);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });

    const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    try {
      await fs.promises.writeFile(tmpPath, body);
      await fs.promises.rename(tmpPath, targetPath);
      return {
        key: normalized,
        size: body.byteLength,
        sha256,
        etag: sha256,
      };
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  public async getStream(
    key: string
  ): Promise<{ stream: Readable; size: number; etag?: string } | null> {
    const normalized = normalizeStorageKey(key);
    const targetPath = this.resolveContainedPath(normalized);
    if (!fs.existsSync(targetPath)) {
      return null;
    }
    const stat = await fs.promises.stat(targetPath);
    if (!stat.isFile()) {
      return null;
    }
    return {
      stream: fs.createReadStream(targetPath),
      size: stat.size,
    };
  }

  public async getBuffer(key: string): Promise<Buffer | null> {
    const normalized = normalizeStorageKey(key);
    const targetPath = this.resolveContainedPath(normalized);
    if (!fs.existsSync(targetPath)) {
      return null;
    }
    const stat = await fs.promises.stat(targetPath);
    if (!stat.isFile()) {
      return null;
    }
    return await fs.promises.readFile(targetPath);
  }

  public async head(key: string): Promise<BackupStorageObject | null> {
    const normalized = normalizeStorageKey(key);
    const targetPath = this.resolveContainedPath(normalized);
    if (!fs.existsSync(targetPath)) {
      return null;
    }
    const stat = await fs.promises.stat(targetPath);
    if (!stat.isFile()) {
      return null;
    }
    return {
      key: normalized,
      size: stat.size,
      lastModified: stat.mtime.toISOString(),
    };
  }

  public async list(prefix = ''): Promise<BackupStorageObject[]> {
    const normalizedPrefix = normalizeStorageKey(prefix, true);
    if (!fs.existsSync(this.baseDir)) {
      return [];
    }

    const startDir = normalizedPrefix
      ? this.resolveContainedPath(normalizedPrefix)
      : this.baseDir;

    const results: BackupStorageObject[] = [];
    if (fs.existsSync(startDir)) {
      const stat = await fs.promises.stat(startDir);
      if (stat.isFile()) {
        return [
          {
            key: normalizedPrefix,
            size: stat.size,
            lastModified: stat.mtime.toISOString(),
          },
        ];
      }
      await this.walk(startDir, results);
      return results.sort((a, b) => a.key.localeCompare(b.key));
    }

    const parentDir = path.dirname(startDir);
    if (fs.existsSync(parentDir) && this.isContained(parentDir)) {
      const allInParent: BackupStorageObject[] = [];
      await this.walk(parentDir, allInParent);
      return allInParent
        .filter((item) => item.key.startsWith(normalizedPrefix))
        .sort((a, b) => a.key.localeCompare(b.key));
    }

    return results;
  }

  public async delete(key: string): Promise<boolean> {
    const normalized = normalizeStorageKey(key);
    const targetPath = this.resolveContainedPath(normalized);
    if (!fs.existsSync(targetPath)) {
      return false;
    }
    try {
      await fs.promises.unlink(targetPath);
      return true;
    } catch (err: any) {
      if (err?.code === 'ENOENT') return false;
      throw err;
    }
  }

  public async deletePrefix(prefix: string): Promise<number> {
    const normalized = normalizeStorageKey(prefix, true);
    if (!normalized) return 0;
    const objects = await this.list(normalized);
    const targetDir = this.resolveContainedPath(normalized);
    if (fs.existsSync(targetDir)) {
      await fs.promises.rm(targetDir, { recursive: true, force: true });
      return objects.length;
    }
    let deleted = 0;
    for (const obj of objects) {
      if (await this.delete(obj.key)) {
        deleted++;
      }
    }
    return deleted;
  }

  public async testConnection(): Promise<BackupStorageTestResult> {
    const start = Date.now();
    try {
      await fs.promises.mkdir(this.baseDir, { recursive: true });
      const probe = path.join(this.baseDir, `.probe_${crypto.randomBytes(4).toString('hex')}`);
      await fs.promises.writeFile(probe, 'ok');
      await fs.promises.unlink(probe);
      return {
        ok: true,
        target: 'local',
        latencyMs: Date.now() - start,
      };
    } catch (err: any) {
      return {
        ok: false,
        target: 'local',
        latencyMs: Date.now() - start,
        error: err?.message || String(err),
      };
    }
  }

  private async walk(dir: string, out: BackupStorageObject[]): Promise<void> {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (!this.isContained(fullPath)) continue;
      if (entry.isDirectory()) {
        await this.walk(fullPath, out);
      } else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
        const stat = await fs.promises.stat(fullPath);
        const relKey = path.relative(this.baseDir, fullPath).split(path.sep).join('/');
        out.push({
          key: relKey,
          size: stat.size,
          lastModified: stat.mtime.toISOString(),
        });
      }
    }
  }

  private resolveContainedPath(normalizedKey: string): string {
    const segments = normalizedKey.split('/');
    const targetPath = path.resolve(this.baseDir, ...segments);
    if (!this.isContained(targetPath)) {
      throw new AppError('Path traversal detected in backup storage path', 400);
    }
    return targetPath;
  }

  private isContained(targetPath: string): boolean {
    if (typeof targetPath !== 'string' || targetPath.includes('\0')) return false;
    const resolvedTarget = path.resolve(targetPath);
    const baseWithSep = this.baseDir.endsWith(path.sep) ? this.baseDir : this.baseDir + path.sep;
    const rel = path.relative(this.baseDir, resolvedTarget);
    return (
      (resolvedTarget === this.baseDir || resolvedTarget.startsWith(baseWithSep)) &&
      !rel.startsWith('..') &&
      !path.isAbsolute(rel)
    );
  }
}
