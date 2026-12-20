import * as crypto from 'node:crypto';
import type {
  IObjectStorageDriver,
  ObjectMetadata,
  ObjectPutOptions,
} from '../../../contracts/storage';
import { inferMimeTypeFromKey, normalizeStorageKey } from '../storageKey';

interface StoredMemoryObject {
  body: Buffer;
  metadata: ObjectMetadata;
}

/**
 * Pure in-memory `IObjectStorageDriver` implementation ideal for ephemeral workloads,
 * serverless test environments, and DI swap verification without filesystem I/O.
 */
export class MemoryStorageDriver implements IObjectStorageDriver {
  public readonly name = 'memory';
  private readonly store = new Map<string, StoredMemoryObject>();

  public async putObject(
    key: string,
    body: Buffer,
    options?: ObjectPutOptions
  ): Promise<ObjectMetadata> {
    const normalized = normalizeStorageKey(key);
    const copy = Buffer.from(body);
    const metadata: ObjectMetadata = {
      key: normalized,
      size: copy.byteLength,
      mimeType: options?.mimeType || inferMimeTypeFromKey(normalized),
      etag: crypto.createHash('sha256').update(copy).digest('hex'),
      lastModified: new Date().toISOString(),
      metadata: options?.metadata ? { ...options.metadata } : undefined,
    };
    this.store.set(normalized, { body: copy, metadata });
    return { ...metadata };
  }

  public async getObject(key: string): Promise<{ body: Buffer; metadata: ObjectMetadata } | null> {
    const normalized = normalizeStorageKey(key);
    const entry = this.store.get(normalized);
    if (!entry) return null;
    return {
      body: Buffer.from(entry.body),
      metadata: { ...entry.metadata },
    };
  }

  public async headObject(key: string): Promise<ObjectMetadata | null> {
    const normalized = normalizeStorageKey(key);
    const entry = this.store.get(normalized);
    return entry ? { ...entry.metadata } : null;
  }

  public async deleteObject(key: string): Promise<boolean> {
    const normalized = normalizeStorageKey(key);
    return this.store.delete(normalized);
  }

  public async deletePrefix(prefix: string): Promise<number> {
    const normalized = normalizeStorageKey(prefix, true);
    if (!normalized) return 0;
    const prefixWithSlash = `${normalized}/`;
    let deleted = 0;
    for (const key of Array.from(this.store.keys())) {
      if (key === normalized || key.startsWith(prefixWithSlash)) {
        this.store.delete(key);
        deleted++;
      }
    }
    return deleted;
  }

  public async listObjects(prefix = ''): Promise<ObjectMetadata[]> {
    const normalized = normalizeStorageKey(prefix, true);
    const results: ObjectMetadata[] = [];
    for (const [key, entry] of this.store.entries()) {
      if (!normalized || key === normalized || key.startsWith(`${normalized}/`) || key.startsWith(normalized)) {
        results.push({ ...entry.metadata });
      }
    }
    return results.sort((a, b) => a.key.localeCompare(b.key));
  }

  public clear(): void {
    this.store.clear();
  }

  public size(): number {
    return this.store.size;
  }
}
