import * as crypto from 'node:crypto';

export interface SigV4Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly region: string;
  readonly service?: string;
}

export interface SigV4EndpointTarget {
  readonly protocol: string;
  readonly host: string;
  readonly canonicalUri: string;
}

export interface SigV4PresignInput {
  readonly method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
  readonly target: SigV4EndpointTarget;
  readonly credentials: SigV4Credentials;
  readonly expiresInSeconds?: number;
  readonly now?: Date;
}

export interface SigV4SignRequestInput {
  readonly method: 'GET' | 'PUT' | 'POST' | 'HEAD' | 'DELETE';
  readonly target: SigV4EndpointTarget;
  readonly queryParams?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly payload?: Buffer | string;
  /** Optional precomputed SHA-256 hex digest or 'UNSIGNED-PAYLOAD' for streaming uploads */
  readonly payloadHash?: string;
  readonly credentials: SigV4Credentials;
  readonly now?: Date;
}

/**
 * Zero-dependency S3 Signature Version 4 (SigV4) signer shared by `S3StorageDriver`
 * and the official S3 plugin.
 */
export class SigV4Signer {
  public static rfc3986Encode(value: string): string {
    return encodeURIComponent(value).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
  }

  public static encodeObjectPath(key: string): string {
    return key
      .replace(/^\/+/, '')
      .split('/')
      .filter((s) => s.length > 0)
      .map((s) => this.rfc3986Encode(s))
      .join('/');
  }

  public static resolveEndpointTarget(options: {
    bucket: string;
    region: string;
    endpoint?: string;
    forcePathStyle?: boolean;
    key?: string;
  }): SigV4EndpointTarget {
    const bucket = options.bucket.trim();
    const region = options.region.trim() || 'us-east-1';
    const encodedKey = options.key ? this.encodeObjectPath(options.key) : '';
    const keySuffix = encodedKey ? `/${encodedKey}` : '';

    let protocol = 'https:';
    let host: string;
    let canonicalUri: string;

    if (options.endpoint) {
      const u = new URL(options.endpoint);
      protocol = u.protocol;
      const isPathStyle = options.forcePathStyle ?? true;
      const basePath = u.pathname.replace(/\/+$/, '');
      if (isPathStyle) {
        host = u.host;
        canonicalUri = `${basePath}/${this.rfc3986Encode(bucket)}${keySuffix}`;
      } else {
        host = `${bucket}.${u.host}`;
        canonicalUri = `${basePath}${keySuffix || '/'}`;
      }
    } else {
      const isPathStyle = options.forcePathStyle ?? false;
      if (isPathStyle) {
        host = `s3.${region}.amazonaws.com`;
        canonicalUri = `/${this.rfc3986Encode(bucket)}${keySuffix}`;
      } else {
        host = `${bucket}.s3.${region}.amazonaws.com`;
        canonicalUri = keySuffix || '/';
      }
    }

    if (!canonicalUri.startsWith('/')) {
      canonicalUri = '/' + canonicalUri;
    }

    return { protocol, host, canonicalUri };
  }

  public static presignUrl(input: SigV4PresignInput): {
    url: string;
    amzDate: string;
    expiresIn: number;
  } {
    const now = input.now || new Date();
    const { amzDate, dateStamp } = this.formatTimestamps(now);
    const service = input.credentials.service || 's3';
    const expiresIn = Math.max(1, Math.min(input.expiresInSeconds ?? 3600, 604800));
    const credentialScope = `${dateStamp}/${input.credentials.region}/${service}/aws4_request`;

    const queryParams: Record<string, string> = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${input.credentials.accessKeyId}/${credentialScope}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(expiresIn),
      'X-Amz-SignedHeaders': 'host',
    };
    if (input.credentials.sessionToken) {
      queryParams['X-Amz-Security-Token'] = input.credentials.sessionToken;
    }

    const canonicalQueryString = this.buildCanonicalQuery(queryParams);
    const canonicalHeaders = `host:${input.target.host}\n`;
    const signedHeaders = 'host';
    const canonicalRequest = [
      input.method,
      input.target.canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      'UNSIGNED-PAYLOAD',
    ].join('\n');

    const signature = this.computeSignature(
      canonicalRequest,
      amzDate,
      dateStamp,
      input.credentials.region,
      service,
      input.credentials.secretAccessKey
    );

    const url = `${input.target.protocol}//${input.target.host}${input.target.canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
    return { url, amzDate, expiresIn };
  }

  public static signRequest(input: SigV4SignRequestInput): {
    url: string;
    headers: Record<string, string>;
  } {
    const now = input.now || new Date();
    const { amzDate, dateStamp } = this.formatTimestamps(now);
    const service = input.credentials.service || 's3';
    const credentialScope = `${dateStamp}/${input.credentials.region}/${service}/aws4_request`;

    let payloadHash: string;
    if (input.payloadHash && input.payloadHash.trim()) {
      payloadHash = input.payloadHash.trim();
    } else {
      const payloadBuf =
        input.payload === undefined
          ? Buffer.alloc(0)
          : Buffer.isBuffer(input.payload)
            ? input.payload
            : Buffer.from(input.payload, 'utf8');
      payloadHash = crypto.createHash('sha256').update(payloadBuf).digest('hex');
    }

    const normalizedHeaders: Record<string, string> = {
      host: input.target.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (input.credentials.sessionToken) {
      normalizedHeaders['x-amz-security-token'] = input.credentials.sessionToken;
    }
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        normalizedHeaders[k.toLowerCase()] = String(v)
          .replace(/[\r\n]+/g, ' ')
          .trim()
          .replace(/\s+/g, ' ');
      }
    }

    const sortedHeaderKeys = Object.keys(normalizedHeaders).sort();
    const canonicalHeaders =
      sortedHeaderKeys.map((k) => `${k}:${normalizedHeaders[k]}`).join('\n') + '\n';
    const signedHeaders = sortedHeaderKeys.join(';');
    const canonicalQueryString = this.buildCanonicalQuery(input.queryParams || {});

    const canonicalRequest = [
      input.method,
      input.target.canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const signature = this.computeSignature(
      canonicalRequest,
      amzDate,
      dateStamp,
      input.credentials.region,
      service,
      input.credentials.secretAccessKey
    );

    const authHeader = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const outHeaders: Record<string, string> = {
      ...normalizedHeaders,
      authorization: authHeader,
    };
    delete outHeaders.host;

    const querySuffix = canonicalQueryString ? `?${canonicalQueryString}` : '';
    const url = `${input.target.protocol}//${input.target.host}${input.target.canonicalUri}${querySuffix}`;
    return { url, headers: outHeaders };
  }

  private static formatTimestamps(now: Date): { amzDate: string; dateStamp: string } {
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    return { amzDate, dateStamp: amzDate.substring(0, 8) };
  }

  private static buildCanonicalQuery(params: Record<string, string>): string {
    return Object.keys(params)
      .sort()
      .map((k) => `${this.rfc3986Encode(k)}=${this.rfc3986Encode(params[k])}`)
      .join('&');
  }

  private static computeSignature(
    canonicalRequest: string,
    amzDate: string,
    dateStamp: string,
    region: string,
    service: string,
    secretAccessKey: string
  ): string {
    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const canonicalRequestHash = crypto.createHash('sha256').update(canonicalRequest).digest('hex');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, canonicalRequestHash].join('\n');

    const hmac = (key: string | Buffer, data: string) =>
      crypto.createHmac('sha256', key).update(data).digest();

    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, service);
    const kSigning = hmac(kService, 'aws4_request');

    return crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  }
}
