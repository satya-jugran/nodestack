import * as crypto from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockS3StoredObject {
  readonly key: string;
  readonly body: Buffer;
  readonly contentType: string;
  readonly etag: string;
  readonly lastModified: string;
}

export interface MockS3MultipartUpload {
  readonly uploadId: string;
  readonly key: string;
  readonly contentType: string;
  readonly parts: Map<number, { body: Buffer; etag: string }>;
}

/**
 * In-process S3-compatible HTTP server supporting SigV4 requests, single-shot PUT/GET/HEAD/DELETE,
 * paginated ListObjectsV2, and full Multipart Upload lifecycle (Create / UploadPart / Complete / Abort)
 * with configurable fault injection for testing.
 */
export class MockS3Server {
  private readonly server: http.Server;
  public readonly objects = new Map<string, MockS3StoredObject>();
  public readonly activeMultiparts = new Map<string, MockS3MultipartUpload>();
  public readonly abortedUploadIds: string[] = [];
  public readonly completedUploadIds: string[] = [];
  public readonly requestLog: Array<{ method: string; url: string }> = [];

  public failOnPartNumber?: number;
  public failAllPuts = false;
  public failCompleteMultipartWith200Error = false;
  public failPutKeyPattern?: RegExp;
  public maxKeysPerList = 1000;
  private port = 0;

  constructor(public readonly bucket = 'test-backups') {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  public async start(): Promise<{ endpoint: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        const addr = this.server.address() as AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });
    return {
      endpoint: `http://127.0.0.1:${this.port}`,
      port: this.port,
    };
  }

  public async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  public get endpoint(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private async readBody(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  private extractKey(pathname: string): string {
    const decoded = pathname
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
    if (decoded.length === 0) return '';
    if (decoded[0] === this.bucket) {
      return decoded.slice(1).join('/');
    }
    return decoded.join('/');
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '/';
    this.requestLog.push({ method, url: rawUrl });

    const parsed = new URL(rawUrl, `http://127.0.0.1:${this.port}`);
    const key = this.extractKey(parsed.pathname);
    const body = await this.readBody(req);

    // 1. ListObjectsV2
    if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
      const prefix = parsed.searchParams.get('prefix') || '';
      const maxKeys = Math.min(
        this.maxKeysPerList,
        Number(parsed.searchParams.get('max-keys') || this.maxKeysPerList)
      );
      const token = parsed.searchParams.get('continuation-token');
      const startIndex = token ? Number.parseInt(token, 10) : 0;

      const matching = Array.from(this.objects.values())
        .filter((o) => o.key.startsWith(prefix))
        .sort((a, b) => a.key.localeCompare(b.key));

      const slice = matching.slice(startIndex, startIndex + maxKeys);
      const isTruncated = startIndex + maxKeys < matching.length;
      const nextToken = isTruncated ? String(startIndex + maxKeys) : '';

      const contentsXml = slice
        .map(
          (o) =>
            `<Contents><Key>${this.escapeXml(o.key)}</Key><LastModified>${o.lastModified}</LastModified><ETag>"${o.etag}"</ETag><Size>${o.body.byteLength}</Size></Contents>`
        )
        .join('');
      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult>` +
        `<Name>${this.escapeXml(this.bucket)}</Name>` +
        `<IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>` +
        (isTruncated ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : '') +
        contentsXml +
        `</ListBucketResult>`;

      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(xml);
      return;
    }

    // 2. CreateMultipartUpload: POST /<bucket>/<key>?uploads=
    if (method === 'POST' && parsed.searchParams.has('uploads')) {
      if (this.failAllPuts) {
        res.writeHead(500);
        res.end('<Error><Code>InternalError</Code></Error>');
        return;
      }
      const uploadId = `up_${crypto.randomBytes(6).toString('hex')}`;
      this.activeMultiparts.set(uploadId, {
        uploadId,
        key,
        contentType: String(req.headers['content-type'] || 'application/octet-stream'),
        parts: new Map(),
      });
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${this.bucket}</Bucket><Key>${this.escapeXml(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
      );
      return;
    }

    // 3. UploadPart: PUT /<bucket>/<key>?partNumber=N&uploadId=ID
    if (method === 'PUT' && parsed.searchParams.has('uploadId') && parsed.searchParams.has('partNumber')) {
      const uploadId = parsed.searchParams.get('uploadId')!;
      const partNumber = Number.parseInt(parsed.searchParams.get('partNumber')!, 10);
      const mp = this.activeMultiparts.get(uploadId);
      if (!mp) {
        res.writeHead(404);
        res.end('<Error><Code>NoSuchUpload</Code></Error>');
        return;
      }
      if (this.failCompleteMultipartWith200Error) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>Simulated 200 OK multipart assembly failure</Message></Error>'
        );
        return;
      }
      if (this.failOnPartNumber === partNumber) {
        res.writeHead(500);
        res.end(`<Error><Code>InjectedPartFailure</Code><Message>Failed on part ${partNumber}</Message></Error>`);
        return;
      }
      const etag = crypto.createHash('md5').update(body).digest('hex');
      mp.parts.set(partNumber, { body, etag });
      res.writeHead(200, { etag: `"${etag}"` });
      res.end();
      return;
    }

    // 4. CompleteMultipartUpload: POST /<bucket>/<key>?uploadId=ID
    if (method === 'POST' && parsed.searchParams.has('uploadId')) {
      const uploadId = parsed.searchParams.get('uploadId')!;
      const mp = this.activeMultiparts.get(uploadId);
      if (!mp) {
        res.writeHead(404);
        res.end('<Error><Code>NoSuchUpload</Code></Error>');
        return;
      }
      if (this.failCompleteMultipartWith200Error) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>Simulated 200 OK multipart assembly failure</Message></Error>'
        );
        return;
      }
      const orderedParts = Array.from(mp.parts.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, p]) => p.body);
      const combined = Buffer.concat(orderedParts);
      const etag = `${crypto.createHash('md5').update(combined).digest('hex')}-${orderedParts.length}`;
      this.objects.set(mp.key, {
        key: mp.key,
        body: combined,
        contentType: mp.contentType,
        etag,
        lastModified: new Date().toISOString(),
      });
      this.activeMultiparts.delete(uploadId);
      this.completedUploadIds.push(uploadId);
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`
      );
      return;
    }

    // 5. AbortMultipartUpload: DELETE /<bucket>/<key>?uploadId=ID
    if (method === 'DELETE' && parsed.searchParams.has('uploadId')) {
      const uploadId = parsed.searchParams.get('uploadId')!;
      this.activeMultiparts.delete(uploadId);
      this.abortedUploadIds.push(uploadId);
      res.writeHead(204);
      res.end();
      return;
    }

    // 6. Standard PUT Object
    if (method === 'PUT') {
      if (this.failAllPuts || (this.failPutKeyPattern && this.failPutKeyPattern.test(key))) {
        res.writeHead(500);
        res.end('<Error><Code>InjectedPutFailure</Code></Error>');
        return;
      }
      const etag = crypto.createHash('md5').update(body).digest('hex');
      this.objects.set(key, {
        key,
        body,
        contentType: String(req.headers['content-type'] || 'application/octet-stream'),
        etag,
        lastModified: new Date().toISOString(),
      });
      res.writeHead(200, { etag: `"${etag}"` });
      res.end();
      return;
    }

    // 7. Standard HEAD Object
    if (method === 'HEAD') {
      const obj = this.objects.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-length': String(obj.body.byteLength),
        'content-type': obj.contentType,
        etag: `"${obj.etag}"`,
        'last-modified': obj.lastModified,
      });
      res.end();
      return;
    }

    // 8. Standard GET Object
    if (method === 'GET') {
      const obj = this.objects.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end('<Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      res.writeHead(200, {
        'content-length': String(obj.body.byteLength),
        'content-type': obj.contentType,
        etag: `"${obj.etag}"`,
        'last-modified': obj.lastModified,
      });
      res.end(obj.body);
      return;
    }

    // 9. Standard DELETE Object
    if (method === 'DELETE') {
      const existed = this.objects.delete(key);
      res.writeHead(existed ? 204 : 404);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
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
