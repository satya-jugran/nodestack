import { Readable } from 'node:stream';
import type {
  IObjectStorageDriver,
  ObjectMetadata,
  ObjectPutOptions,
  PresignedUrlOptions,
} from '../../../contracts/storage';
import { AppError } from '../../../kernel/errors/AppError';
import { SsrfGuard } from '../../../kernel/security/SsrfGuard';
import { SigV4Signer } from '../SigV4Signer';
import { inferMimeTypeFromKey, normalizeStorageKey } from '../storageKey';

export interface S3StorageDriverOptions {
  readonly bucket: string;
  readonly region?: string;
  readonly endpoint?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly forcePathStyle?: boolean;
  /** Optional tenant/namespace key prefix (e.g. `tenants/acme`) */
  readonly keyPrefix?: string;
  /** Private/LAN/loopback hostnames explicitly permitted for self-hosted S3 (e.g. MinIO) */
  readonly allowedInternalHosts?: readonly string[];
  /** Optional custom fetch implementation (useful for testing or custom HTTP transport) */
  readonly fetchImpl?: typeof fetch;
}

/**
 * S3-compatible `IObjectStorageDriver` supporting S3, MinIO, R2, and compatible
 * object stores using zero-dependency SigV4 signing (`SigV4Signer`).
 */
export class S3StorageDriver implements IObjectStorageDriver {
  public readonly name = 's3';
  private readonly bucket: string;
  private readonly region: string;
  private readonly endpoint?: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly sessionToken?: string;
  private readonly forcePathStyle?: boolean;
  private readonly keyPrefix: string;
  private readonly allowedInternalHosts: string[];
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;

  constructor(options: S3StorageDriverOptions) {
    if (!options.bucket?.trim()) {
      throw new AppError('S3StorageDriver requires a non-empty bucket name', 400);
    }
    if (!options.accessKeyId?.trim() || !options.secretAccessKey?.trim()) {
      throw new AppError('S3StorageDriver requires accessKeyId and secretAccessKey', 400);
    }
    this.bucket = options.bucket.trim();
    this.region = options.region?.trim() || 'us-east-1';
    this.endpoint = options.endpoint?.trim() || undefined;
    this.accessKeyId = options.accessKeyId.trim();
    this.secretAccessKey = options.secretAccessKey.trim();
    this.sessionToken = options.sessionToken;
    this.forcePathStyle = options.forcePathStyle;
    this.keyPrefix = options.keyPrefix ? normalizeStorageKey(options.keyPrefix, true) : '';
    const rawAllowedHosts =
      options.allowedInternalHosts !== undefined
        ? options.allowedInternalHosts
        : (process.env.NODESTACK_S3_ALLOWED_INTERNAL_HOSTS || '').split(',');
    this.allowedInternalHosts = rawAllowedHosts
      .map((h) => String(h || '').trim().toLowerCase())
      .filter(Boolean);
    this.hasCustomFetch = Boolean(options.fetchImpl);
    this.fetchImpl = options.fetchImpl || globalThis.fetch.bind(globalThis);
  }

  public async putObject(
    key: string,
    body: Buffer,
    options?: ObjectPutOptions
  ): Promise<ObjectMetadata> {
    const normalized = normalizeStorageKey(key);
    const fullKey = this.toFullKey(normalized);
    const mimeType = options?.mimeType || inferMimeTypeFromKey(normalized);

    const headers: Record<string, string> = {
      'content-type': mimeType,
      'content-length': String(body.byteLength),
    };
    if (options?.metadata) {
      for (const [k, v] of Object.entries(options.metadata)) {
        const cleanKey = k.toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (cleanKey) {
          headers[`x-amz-meta-${cleanKey}`] = SigV4Signer.rfc3986Encode(String(v));
        }
      }
    }

    const signed = this.sign('PUT', fullKey, undefined, headers, body);
    const res = await this.fetchImpl(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: new Uint8Array(body),
    });
    if (!res.ok) {
      throw new AppError(`S3 putObject failed for '${normalized}' (HTTP ${res.status})`, 502);
    }

    return {
      key: normalized,
      size: body.byteLength,
      mimeType,
      etag: res.headers.get('etag')?.replace(/"/g, '') || undefined,
      lastModified: new Date().toISOString(),
      metadata: options?.metadata ? { ...options.metadata } : undefined,
    };
  }

  public async getObject(key: string): Promise<{ body: Buffer; metadata: ObjectMetadata } | null> {
    const normalized = normalizeStorageKey(key);
    const signed = this.sign('GET', this.toFullKey(normalized));
    const res = await this.fetchImpl(signed.url, { method: 'GET', headers: signed.headers });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new AppError(`S3 getObject failed for '${normalized}' (HTTP ${res.status})`, 502);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    return {
      body: buf,
      metadata: {
        key: normalized,
        size: buf.byteLength,
        mimeType: res.headers.get('content-type') || inferMimeTypeFromKey(normalized),
        etag: res.headers.get('etag')?.replace(/"/g, '') || undefined,
        lastModified: res.headers.get('last-modified') || undefined,
      },
    };
  }

  public async getObjectStream(
    key: string
  ): Promise<{ stream: Readable; metadata: ObjectMetadata } | null> {
    const normalized = normalizeStorageKey(key);
    const signed = this.sign('GET', this.toFullKey(normalized));

    if (!this.hasCustomFetch) {
      const res = await SsrfGuard.openPinnedStream(signed.url, {
        method: 'GET',
        headers: signed.headers,
        allowedInternalHosts: this.allowedInternalHosts,
        redirect: 'manual',
      });
      if (res.status === 404) {
        await res.drain();
        return null;
      }
      if (!res.ok) {
        await res.drain();
        throw new AppError(`S3 getObjectStream failed for '${normalized}' (HTTP ${res.status})`, 502);
      }
      return {
        stream: res.stream,
        metadata: {
          key: normalized,
          size: Number(res.headers['content-length'] || 0),
          mimeType: res.headers['content-type'] || inferMimeTypeFromKey(normalized),
          etag: res.headers['etag']?.replace(/"/g, '') || undefined,
          lastModified: res.headers['last-modified'] || undefined,
        },
      };
    }

    const res = await this.fetchImpl(signed.url, { method: 'GET', headers: signed.headers });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new AppError(`S3 getObjectStream failed for '${normalized}' (HTTP ${res.status})`, 502);
    }
    const stream = res.body
      ? Readable.fromWeb(res.body as any)
      : Readable.from([Buffer.from(await res.arrayBuffer())]);
    return {
      stream,
      metadata: {
        key: normalized,
        size: Number(res.headers.get('content-length') || 0),
        mimeType: res.headers.get('content-type') || inferMimeTypeFromKey(normalized),
        etag: res.headers.get('etag')?.replace(/"/g, '') || undefined,
        lastModified: res.headers.get('last-modified') || undefined,
      },
    };
  }

  public async putObjectStream(
    key: string,
    stream: Readable,
    size: number,
    options?: ObjectPutOptions
  ): Promise<ObjectMetadata> {
    const normalized = normalizeStorageKey(key);
    const fullKey = this.toFullKey(normalized);
    const mimeType = options?.mimeType || inferMimeTypeFromKey(normalized);

    if (this.hasCustomFetch) {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return await this.putObject(normalized, Buffer.concat(chunks), options);
    }

    const headers: Record<string, string> = {
      'content-type': mimeType,
      'content-length': String(size),
    };
    if (options?.metadata) {
      for (const [k, v] of Object.entries(options.metadata)) {
        const cleanKey = k.toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (cleanKey) {
          headers[`x-amz-meta-${cleanKey}`] = SigV4Signer.rfc3986Encode(String(v));
        }
      }
    }

    const signed = this.sign('PUT', fullKey, undefined, headers, undefined, 'UNSIGNED-PAYLOAD');
    const res = await SsrfGuard.openPinnedStream(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: stream,
      allowedInternalHosts: this.allowedInternalHosts,
      redirect: 'manual',
    });
    await res.drain();
    if (!res.ok) {
      throw new AppError(`S3 putObjectStream failed for '${normalized}' (HTTP ${res.status})`, 502);
    }
    return {
      key: normalized,
      size,
      mimeType,
      etag: res.headers['etag']?.replace(/"/g, '') || undefined,
      lastModified: new Date().toISOString(),
      metadata: options?.metadata ? { ...options.metadata } : undefined,
    };
  }

  public async headObject(key: string): Promise<ObjectMetadata | null> {
    const normalized = normalizeStorageKey(key);
    const signed = this.sign('HEAD', this.toFullKey(normalized));
    const res = await this.fetchImpl(signed.url, { method: 'HEAD', headers: signed.headers });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new AppError(`S3 headObject failed for '${normalized}' (HTTP ${res.status})`, 502);
    }

    return {
      key: normalized,
      size: Number(res.headers.get('content-length') || 0),
      mimeType: res.headers.get('content-type') || inferMimeTypeFromKey(normalized),
      etag: res.headers.get('etag')?.replace(/"/g, '') || undefined,
      lastModified: res.headers.get('last-modified') || undefined,
    };
  }

  public async deleteObject(key: string): Promise<boolean> {
    const normalized = normalizeStorageKey(key);
    const signed = this.sign('DELETE', this.toFullKey(normalized));
    const res = await this.fetchImpl(signed.url, { method: 'DELETE', headers: signed.headers });
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new AppError(`S3 deleteObject failed for '${normalized}' (HTTP ${res.status})`, 502);
    }
    return true;
  }

  public async deletePrefix(prefix: string): Promise<number> {
    const normalized = normalizeStorageKey(prefix, true);
    if (!normalized) return 0;
    const prefixWithSlash = `${normalized}/`;
    const objects = (await this.listObjects(normalized)).filter(
      (obj) => obj.key === normalized || obj.key.startsWith(prefixWithSlash)
    );
    let deleted = 0;
    for (const obj of objects) {
      if (await this.deleteObject(obj.key)) {
        deleted++;
      }
    }
    return deleted;
  }

  public async listObjects(prefix = ''): Promise<ObjectMetadata[]> {
    const normalized = normalizeStorageKey(prefix, true);
    const fullPrefix = this.toFullKey(normalized);
    const results: ObjectMetadata[] = [];
    let continuationToken: string | undefined;

    do {
      const queryParams: Record<string, string> = { 'list-type': '2' };
      if (fullPrefix) queryParams.prefix = fullPrefix;
      if (continuationToken) queryParams['continuation-token'] = continuationToken;

      const signed = this.sign('GET', undefined, queryParams);
      const res = await this.fetchImpl(signed.url, { method: 'GET', headers: signed.headers });
      if (!res.ok) {
        throw new AppError(`S3 listObjects failed (HTTP ${res.status})`, 502);
      }

      const xml = await res.text();
      for (const item of this.parseListXml(xml)) {
        const strippedKey = this.fromFullKey(item.key);
        if (strippedKey !== null) {
          results.push({ ...item, key: strippedKey, mimeType: inferMimeTypeFromKey(strippedKey) });
        }
      }

      const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      const nextTokenMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      continuationToken = isTruncated && nextTokenMatch ? this.decodeXml(nextTokenMatch[1]) : undefined;
    } while (continuationToken);

    return results;
  }

  public async getPresignedUrl(key: string, options?: PresignedUrlOptions): Promise<string> {
    const normalized = normalizeStorageKey(key);
    const target = SigV4Signer.resolveEndpointTarget({
      bucket: this.bucket,
      region: this.region,
      endpoint: this.endpoint,
      forcePathStyle: this.forcePathStyle,
      key: this.toFullKey(normalized),
    });

    const { url } = SigV4Signer.presignUrl({
      method: options?.method || 'GET',
      target,
      credentials: {
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        sessionToken: this.sessionToken,
        region: this.region,
      },
      expiresInSeconds: options?.expiresInSeconds ?? 3600,
    });
    return url;
  }

  private toFullKey(key: string): string {
    if (!this.keyPrefix) return key;
    if (!key) return `${this.keyPrefix}/`;
    return `${this.keyPrefix}/${key}`;
  }

  private fromFullKey(fullKey: string): string | null {
    if (!this.keyPrefix) return fullKey;
    const expectedPrefix = `${this.keyPrefix}/`;
    if (!fullKey.startsWith(expectedPrefix)) return null;
    return fullKey.slice(expectedPrefix.length);
  }

  private sign(
    method: 'GET' | 'PUT' | 'POST' | 'HEAD' | 'DELETE',
    fullKey?: string,
    queryParams?: Record<string, string>,
    headers?: Record<string, string>,
    payload?: Buffer,
    payloadHash?: string
  ) {
    const target = SigV4Signer.resolveEndpointTarget({
      bucket: this.bucket,
      region: this.region,
      endpoint: this.endpoint,
      forcePathStyle: this.forcePathStyle,
      key: fullKey,
    });
    return SigV4Signer.signRequest({
      method,
      target,
      queryParams,
      headers,
      payload,
      payloadHash,
      credentials: {
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        sessionToken: this.sessionToken,
        region: this.region,
      },
    });
  }

  private parseListXml(xml: string): ObjectMetadata[] {
    const items: ObjectMetadata[] = [];
    const blockRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
    let match: RegExpExecArray | null;
    while ((match = blockRegex.exec(xml)) !== null) {
      const block = match[1];
      const keyMatch = block.match(/<Key>([^<]+)<\/Key>/);
      if (!keyMatch) continue;
      const sizeMatch = block.match(/<Size>(\d+)<\/Size>/);
      const etagMatch = block.match(/<ETag>([^<]+)<\/ETag>/);
      const modMatch = block.match(/<LastModified>([^<]+)<\/LastModified>/);
      const key = this.decodeXml(keyMatch[1]);
      items.push({
        key,
        size: sizeMatch ? Number(sizeMatch[1]) : 0,
        mimeType: inferMimeTypeFromKey(key),
        etag: etagMatch ? this.decodeXml(etagMatch[1]).replace(/"/g, '') : undefined,
        lastModified: modMatch ? this.decodeXml(modMatch[1]) : undefined,
      });
    }
    return items;
  }

  private decodeXml(raw: string): string {
    const entities: Record<string, string> = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
    };
    return raw.replace(/&(amp|lt|gt|quot|apos);/g, (_m, name: string) => entities[name] ?? _m);
  }
}
