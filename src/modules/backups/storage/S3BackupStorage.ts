import * as crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { AppError } from '../../../kernel/errors/AppError';
import { SsrfGuard } from '../../../kernel/security/SsrfGuard';
import { SigV4Signer } from '../../storage/SigV4Signer';
import { normalizeStorageKey } from '../../storage/storageKey';
import type {
  BackupS3Config,
  BackupStorageObject,
  BackupStoragePutResult,
  BackupStorageTestResult,
  IBackupStorage,
} from '../types';

export interface S3BackupStorageOptions extends BackupS3Config {
  /** Threshold above which uploads switch to S3 Multipart Upload (default: 50 MB) */
  readonly multipartThresholdBytes?: number;
  /** Size of each Multipart Upload part buffer (default: 10 MB; S3 min in prod is 5 MB) */
  readonly multipartPartSizeBytes?: number;
  /** Idle socket timeout in ms (default: 120_000) */
  readonly timeoutMs?: number;
}

const DEFAULT_MULTIPART_THRESHOLD_BYTES = 50 * 1024 * 1024;
const DEFAULT_MULTIPART_PART_SIZE_BYTES = 10 * 1024 * 1024;

/**
 * Zero-SDK S3-compatible `IBackupStorage` built on NodeStack's `SigV4Signer` and
 * streaming `SsrfGuard.openPinnedStream()`.
 *
 * Supports AWS S3, Cloudflare R2, MinIO, Garage, Backblaze B2, and DigitalOcean Spaces:
 * - Single-shot `PUT` for objects <= `multipartThresholdBytes` (50 MB default)
 * - Streaming S3 Multipart Upload (10 MB parts) with guaranteed `AbortMultipartUpload` on failure
 * - Streaming `GET`, paginated `ListObjectsV2`, `HEAD`, `DELETE`, and `testConnection()`
 * - Honors `NODESTACK_S3_ALLOWED_INTERNAL_HOSTS` (`allowedInternalHosts`) for self-hosted MinIO/VPC endpoints
 */
export class S3BackupStorage implements IBackupStorage {
  public readonly name = 's3' as const;
  private readonly bucket: string;
  private readonly region: string;
  private readonly endpoint?: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly sessionToken?: string;
  private readonly forcePathStyle?: boolean;
  private readonly prefix: string;
  private readonly allowedInternalHosts: string[];
  private readonly multipartThresholdBytes: number;
  private readonly multipartPartSizeBytes: number;
  private readonly timeoutMs: number;

  constructor(options: S3BackupStorageOptions) {
    if (!options.bucket?.trim()) {
      throw new AppError('S3BackupStorage requires a non-empty bucket name', 400);
    }
    if (!options.accessKeyId?.trim() || !options.secretAccessKey?.trim()) {
      throw new AppError('S3BackupStorage requires accessKeyId and secretAccessKey', 400);
    }

    this.bucket = options.bucket.trim();
    this.region = options.region?.trim() || 'us-east-1';
    this.endpoint = options.endpoint?.trim() || undefined;
    this.accessKeyId = options.accessKeyId.trim();
    this.secretAccessKey = options.secretAccessKey.trim();
    this.sessionToken = options.sessionToken;
    this.forcePathStyle = options.forcePathStyle;
    this.prefix = options.prefix ? normalizeStorageKey(options.prefix, true) : 'backups';
    this.allowedInternalHosts = (options.allowedInternalHosts || [])
      .map((h) => String(h || '').trim().toLowerCase())
      .filter(Boolean);
    this.multipartThresholdBytes =
      options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD_BYTES;
    this.multipartPartSizeBytes =
      options.multipartPartSizeBytes ?? DEFAULT_MULTIPART_PART_SIZE_BYTES;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  public async putStream(
    key: string,
    stream: Readable,
    size: number,
    options?: { readonly contentType?: string; readonly sha256?: string }
  ): Promise<BackupStoragePutResult> {
    const normalized = normalizeStorageKey(key);
    const contentType = options?.contentType || 'application/octet-stream';

    if (size >= 0 && size <= this.multipartThresholdBytes) {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const buf = Buffer.concat(chunks);
      return await this.putBuffer(normalized, buf, { contentType });
    }

    return await this.putMultipart(normalized, stream, contentType, options?.sha256);
  }

  public async putBuffer(
    key: string,
    body: Buffer,
    options?: { readonly contentType?: string }
  ): Promise<BackupStoragePutResult> {
    const normalized = normalizeStorageKey(key);
    const fullKey = this.toFullKey(normalized);
    const contentType = options?.contentType || 'application/octet-stream';
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');

    if (body.byteLength > this.multipartThresholdBytes) {
      return await this.putMultipart(normalized, Readable.from([body]), contentType, sha256);
    }

    const signed = this.sign('PUT', fullKey, undefined, {
      'content-type': contentType,
      'content-length': String(body.byteLength),
    }, undefined, sha256);

    const res = await SsrfGuard.openPinnedStream(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body,
      allowedInternalHosts: this.allowedInternalHosts,
      timeoutMs: this.timeoutMs,
      redirect: 'manual',
    });
    const errBody = res.ok ? '' : await res.text().catch(() => '');
    if (res.ok) {
      await res.drain();
    } else {
      throw new AppError(
        `S3 backup PUT failed for '${normalized}' (HTTP ${res.status}): ${errBody.slice(0, 300)}`,
        502
      );
    }

    return {
      key: normalized,
      size: body.byteLength,
      sha256,
      etag: res.headers['etag']?.replace(/"/g, '') || undefined,
    };
  }

  private async putMultipart(
    normalizedKey: string,
    stream: Readable,
    contentType: string,
    expectedSha256?: string
  ): Promise<BackupStoragePutResult> {
    const fullKey = this.toFullKey(normalizedKey);
    const uploadId = await this.createMultipartUpload(fullKey, contentType);
    const parts: Array<{ partNumber: number; etag: string }> = [];
    const totalHash = crypto.createHash('sha256');
    let totalSize = 0;

    try {
      let partNumber = 1;
      let pendingChunks: Buffer[] = [];
      let pendingBytes = 0;

      const flushPart = async (partBuf: Buffer) => {
        const partSha = crypto.createHash('sha256').update(partBuf).digest('hex');
        const signed = this.sign(
          'PUT',
          fullKey,
          { partNumber: String(partNumber), uploadId },
          { 'content-length': String(partBuf.byteLength) },
          undefined,
          partSha
        );
        const res = await SsrfGuard.openPinnedStream(signed.url, {
          method: 'PUT',
          headers: signed.headers,
          body: partBuf,
          allowedInternalHosts: this.allowedInternalHosts,
          timeoutMs: this.timeoutMs,
          redirect: 'manual',
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new AppError(
            `S3 UploadPart #${partNumber} failed for '${normalizedKey}' (HTTP ${res.status}): ${text.slice(0, 300)}`,
            502
          );
        }
        await res.drain();
        const etag = res.headers['etag'] || `"${crypto.createHash('md5').update(partBuf).digest('hex')}"`;
        parts.push({ partNumber, etag });
        partNumber++;
      };

      for await (const rawChunk of stream) {
        let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        totalHash.update(buf);
        totalSize += buf.byteLength;

        while (pendingBytes + buf.byteLength >= this.multipartPartSizeBytes) {
          const needed = this.multipartPartSizeBytes - pendingBytes;
          const head = buf.subarray(0, needed);
          pendingChunks.push(head);
          const partBuf = Buffer.concat(pendingChunks, this.multipartPartSizeBytes);
          pendingChunks = [];
          pendingBytes = 0;
          await flushPart(partBuf);
          buf = buf.subarray(needed);
        }

        if (buf.byteLength > 0) {
          pendingChunks.push(buf);
          pendingBytes += buf.byteLength;
        }
      }

      if (pendingBytes > 0 || parts.length === 0) {
        const finalBuf = pendingBytes > 0 ? Buffer.concat(pendingChunks, pendingBytes) : Buffer.alloc(0);
        await flushPart(finalBuf);
      }

      const actualSha = totalHash.digest('hex');
      if (expectedSha256 && actualSha !== expectedSha256) {
        throw new AppError(
          `S3 multipart upload SHA-256 mismatch for '${normalizedKey}'`,
          400
        );
      }

      const finalEtag = await this.completeMultipartUpload(fullKey, uploadId, parts);
      return {
        key: normalizedKey,
        size: totalSize,
        sha256: actualSha,
        etag: finalEtag,
      };
    } catch (err) {
      await this.abortMultipartUpload(fullKey, uploadId).catch(() => {});
      throw err;
    }
  }

  private async createMultipartUpload(fullKey: string, contentType: string): Promise<string> {
    const signed = this.sign('POST', fullKey, { uploads: '' }, { 'content-type': contentType });
    const res = await SsrfGuard.openPinnedStream(signed.url, {
      method: 'POST',
      headers: signed.headers,
      allowedInternalHosts: this.allowedInternalHosts,
      timeoutMs: this.timeoutMs,
      redirect: 'manual',
    });
    const xml = await res.text();
    if (!res.ok) {
      throw new AppError(
        `S3 CreateMultipartUpload failed for '${fullKey}' (HTTP ${res.status}): ${xml.slice(0, 300)}`,
        502
      );
    }
    const match = xml.match(/<UploadId>([^<]+)<\/UploadId>/);
    if (!match?.[1]) {
      throw new AppError(`S3 CreateMultipartUpload returned no UploadId for '${fullKey}'`, 502);
    }
    return this.decodeXml(match[1]);
  }

  private async completeMultipartUpload(
    fullKey: string,
    uploadId: string,
    parts: ReadonlyArray<{ partNumber: number; etag: string }>
  ): Promise<string | undefined> {
    const partsXml = parts
      .map(
        (p) =>
          `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${this.escapeXml(p.etag)}</ETag></Part>`
      )
      .join('');
    const body = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`,
      'utf8'
    );
    const bodySha = crypto.createHash('sha256').update(body).digest('hex');

    const signed = this.sign(
      'POST',
      fullKey,
      { uploadId },
      {
        'content-type': 'application/xml',
        'content-length': String(body.byteLength),
      },
      undefined,
      bodySha
    );

    const res = await SsrfGuard.openPinnedStream(signed.url, {
      method: 'POST',
      headers: signed.headers,
      body,
      allowedInternalHosts: this.allowedInternalHosts,
      timeoutMs: this.timeoutMs,
      redirect: 'manual',
    });
    const xml = await res.text();
    if (!res.ok) {
      throw new AppError(
        `S3 CompleteMultipartUpload failed for '${fullKey}' (HTTP ${res.status}): ${xml.slice(0, 300)}`,
        502
      );
    }
    // AWS S3 / R2 / MinIO can return HTTP 200 OK with an <Error> XML body if assembly fails
    if (/<Error[\s>]/i.test(xml)) {
      const codeMatch = xml.match(/<Code>([^<]+)<\/Code>/i);
      const msgMatch = xml.match(/<Message>([^<]+)<\/Message>/i);
      const errCode = codeMatch?.[1] ? this.decodeXml(codeMatch[1]) : 'UnknownS3Error';
      const errMsg = msgMatch?.[1] ? this.decodeXml(msgMatch[1]) : xml.slice(0, 300);
      throw new AppError(
        `S3 CompleteMultipartUpload failed for '${fullKey}' (${errCode}): ${errMsg}`,
        502
      );
    }
    const etagMatch = xml.match(/<ETag>([^<]+)<\/ETag>/);
    return etagMatch?.[1] ? this.decodeXml(etagMatch[1]).replace(/"/g, '') : undefined;
  }

  private async abortMultipartUpload(fullKey: string, uploadId: string): Promise<void> {
    const signed = this.sign('DELETE', fullKey, { uploadId });
    const res = await SsrfGuard.openPinnedStream(signed.url, {
      method: 'DELETE',
      headers: signed.headers,
      allowedInternalHosts: this.allowedInternalHosts,
      timeoutMs: this.timeoutMs,
      redirect: 'manual',
    });
    await res.drain();
  }

  public async getStream(
    key: string
  ): Promise<{ stream: Readable; size: number; etag?: string } | null> {
    const normalized = normalizeStorageKey(key);
    const signed = this.sign('GET', this.toFullKey(normalized));
    const res = await SsrfGuard.openPinnedStream(signed.url, {
      method: 'GET',
      headers: signed.headers,
      allowedInternalHosts: this.allowedInternalHosts,
      timeoutMs: this.timeoutMs,
      redirect: 'manual',
    });
    if (res.status === 404) {
      await res.drain();
      return null;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new AppError(
        `S3 backup GET failed for '${normalized}' (HTTP ${res.status}): ${text.slice(0, 300)}`,
        502
      );
    }
    return {
      stream: res.stream,
      size: Number(res.headers['content-length'] || 0),
      etag: res.headers['etag']?.replace(/"/g, '') || undefined,
    };
  }

  public async getBuffer(key: string): Promise<Buffer | null> {
    const res = await this.getStream(key);
    if (!res) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of res.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  public async head(key: string): Promise<BackupStorageObject | null> {
    const normalized = normalizeStorageKey(key);
    const signed = this.sign('HEAD', this.toFullKey(normalized));
    const res = await SsrfGuard.openPinnedStream(signed.url, {
      method: 'HEAD',
      headers: signed.headers,
      allowedInternalHosts: this.allowedInternalHosts,
      timeoutMs: this.timeoutMs,
      redirect: 'manual',
    });
    await res.drain();
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new AppError(`S3 backup HEAD failed for '${normalized}' (HTTP ${res.status})`, 502);
    }
    return {
      key: normalized,
      size: Number(res.headers['content-length'] || 0),
      etag: res.headers['etag']?.replace(/"/g, '') || undefined,
      lastModified: res.headers['last-modified'] || undefined,
    };
  }

  public async list(prefix = ''): Promise<BackupStorageObject[]> {
    const normalized = normalizeStorageKey(prefix, true);
    const fullPrefix = this.toFullKey(normalized);
    const results: BackupStorageObject[] = [];
    let continuationToken: string | undefined;

    do {
      const queryParams: Record<string, string> = { 'list-type': '2' };
      if (fullPrefix) queryParams.prefix = fullPrefix;
      if (continuationToken) queryParams['continuation-token'] = continuationToken;

      const signed = this.sign('GET', undefined, queryParams);
      const res = await SsrfGuard.openPinnedStream(signed.url, {
        method: 'GET',
        headers: signed.headers,
        allowedInternalHosts: this.allowedInternalHosts,
        timeoutMs: this.timeoutMs,
        redirect: 'manual',
      });
      const xml = await res.text();
      if (!res.ok) {
        throw new AppError(
          `S3 backup ListObjectsV2 failed (HTTP ${res.status}): ${xml.slice(0, 300)}`,
          502
        );
      }

      for (const item of this.parseListXml(xml)) {
        const stripped = this.fromFullKey(item.key);
        if (stripped !== null) {
          results.push({ ...item, key: stripped });
        }
      }

      const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      const nextTokenMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      continuationToken =
        isTruncated && nextTokenMatch ? this.decodeXml(nextTokenMatch[1]) : undefined;
    } while (continuationToken);

    return results.sort((a, b) => a.key.localeCompare(b.key));
  }

  public async delete(key: string): Promise<boolean> {
    const normalized = normalizeStorageKey(key);
    const signed = this.sign('DELETE', this.toFullKey(normalized));
    const res = await SsrfGuard.openPinnedStream(signed.url, {
      method: 'DELETE',
      headers: signed.headers,
      allowedInternalHosts: this.allowedInternalHosts,
      timeoutMs: this.timeoutMs,
      redirect: 'manual',
    });
    await res.drain();
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new AppError(`S3 backup DELETE failed for '${normalized}' (HTTP ${res.status})`, 502);
    }
    return true;
  }

  public async deletePrefix(prefix: string): Promise<number> {
    const normalized = normalizeStorageKey(prefix, true);
    if (!normalized) return 0;
    const objects = await this.list(normalized);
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
      const queryParams: Record<string, string> = {
        'list-type': '2',
        'max-keys': '1',
      };
      if (this.prefix) {
        queryParams.prefix = `${this.prefix}/`;
      }
      const signed = this.sign('GET', undefined, queryParams);
      const res = await SsrfGuard.openPinnedStream(signed.url, {
        method: 'GET',
        headers: signed.headers,
        allowedInternalHosts: this.allowedInternalHosts,
        timeoutMs: Math.min(this.timeoutMs, 15_000),
        redirect: 'manual',
      });
      const text = await res.text();
      if (!res.ok) {
        return {
          ok: false,
          target: 's3',
          latencyMs: Date.now() - start,
          error: `HTTP ${res.status}: ${text.slice(0, 200)}`,
        };
      }
      return {
        ok: true,
        target: 's3',
        latencyMs: Date.now() - start,
      };
    } catch (err: any) {
      return {
        ok: false,
        target: 's3',
        latencyMs: Date.now() - start,
        error: err?.message || String(err),
      };
    }
  }

  private toFullKey(key: string): string {
    if (!this.prefix) return key;
    if (!key) return `${this.prefix}/`;
    return `${this.prefix}/${key}`;
  }

  private fromFullKey(fullKey: string): string | null {
    if (!this.prefix) return fullKey;
    const expected = `${this.prefix}/`;
    if (!fullKey.startsWith(expected)) return null;
    return fullKey.slice(expected.length);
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

  private parseListXml(xml: string): BackupStorageObject[] {
    const items: BackupStorageObject[] = [];
    const blockRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
    let match: RegExpExecArray | null;
    while ((match = blockRegex.exec(xml)) !== null) {
      const block = match[1];
      const keyMatch = block.match(/<Key>([^<]+)<\/Key>/);
      if (!keyMatch) continue;
      const sizeMatch = block.match(/<Size>(\d+)<\/Size>/);
      const etagMatch = block.match(/<ETag>([^<]+)<\/ETag>/);
      const modMatch = block.match(/<LastModified>([^<]+)<\/LastModified>/);
      items.push({
        key: this.decodeXml(keyMatch[1]),
        size: sizeMatch ? Number(sizeMatch[1]) : 0,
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

  private escapeXml(raw: string): string {
    return raw
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }
}
