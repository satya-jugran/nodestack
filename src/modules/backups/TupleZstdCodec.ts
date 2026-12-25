import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { ErrorCode } from '@nodestackapp/contracts';
import { AppError } from '../../kernel/errors/AppError';
import type { BackupWireFrame } from './types';

export interface ZstdWriterFinishResult {
  readonly sha256: string;
  readonly compressedBytes: number;
  readonly frameCount: number;
}

export interface ReadZstdFramesOptions {
  /** Optional SHA-256 hex digest verified over the compressed `.nsb.zst` byte stream */
  readonly expectedSha256?: string;
  /** Optional maximum number of frames to yield (used by `backups inspect --limit`) */
  readonly limit?: number;
}

/**
 * Streaming `.nsb.zst` writer using Node 24's built-in `zlib.createZstdCompress()`.
 * Computes exact SHA-256 and compressed byte length on the fly with backpressure.
 */
export class TupleZstdWriter {
  private readonly zstd: zlib.ZstdCompress;
  private readonly destination: Writable;
  private readonly hash = crypto.createHash('sha256');
  private readonly pipePromise: Promise<void>;
  private compressedBytes = 0;
  private frameCount = 0;
  private finished = false;

  constructor(destination: Writable) {
    this.destination = destination;
    this.zstd = zlib.createZstdCompress({
      params: {
        [zlib.constants.ZSTD_c_compressionLevel]: 3,
      },
    });

    const meter = new Transform({
      transform: (chunk, _enc, cb) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        this.compressedBytes += buf.byteLength;
        this.hash.update(buf);
        cb(null, buf);
      },
    });

    this.pipePromise = pipeline(this.zstd, meter, destination);
    // Avoid unhandledRejection if caller aborts before awaiting finish()
    this.pipePromise.catch(() => {});
  }

  public static toFile(filePath: string): TupleZstdWriter {
    return new TupleZstdWriter(fs.createWriteStream(filePath));
  }

  public async writeFrame(frame: BackupWireFrame): Promise<void> {
    if (this.finished) {
      throw new Error('Cannot write frame to a finished TupleZstdWriter');
    }
    const encoded = frame[0] === 'R'
      ? (['R', frame[1].map((cell) => TupleZstdCodec.encodeTypedValue(cell))] as BackupWireFrame)
      : (frame[0] === 'I' || frame[0] === 'U') && frame[4]
        ? ([
            frame[0],
            frame[1],
            frame[2],
            frame[3],
            TupleZstdCodec.encodeTypedValue(frame[4]),
          ] as BackupWireFrame)
        : frame;

    const line = `${JSON.stringify(encoded)}\n`;
    this.frameCount++;
    if (!this.zstd.write(line, 'utf8')) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          this.zstd.off('drain', onDrain);
          this.zstd.off('error', onError);
        };
        this.zstd.once('drain', onDrain);
        this.zstd.once('error', onError);
      });
    }
  }

  public async finish(): Promise<ZstdWriterFinishResult> {
    if (this.finished) {
      throw new Error('TupleZstdWriter.finish() already called');
    }
    this.finished = true;
    this.zstd.end();
    await this.pipePromise;
    return {
      sha256: this.hash.digest('hex'),
      compressedBytes: this.compressedBytes,
      frameCount: this.frameCount,
    };
  }

  public async abort(err?: Error): Promise<void> {
    this.finished = true;
    if (!this.zstd.destroyed) {
      this.zstd.destroy(err);
    }
    if (!this.destination.destroyed) {
      this.destination.destroy(err);
    }
    await this.pipePromise.catch(() => {});
  }
}

/**
 * Streaming `.nsb.zst` Tuple JSON wire codec built on Node 24's built-in Zstd streams.
 * Handles reversible typed value encoding (`Buffer`, `BigInt`, `Date`), streaming
 * decompression with SHA-256 verification, and file-hashing helpers.
 */
export class TupleZstdCodec {
  private static readonly TYPED_BUFFER_TAG = 'b';
  private static readonly TYPED_BUFFER_HEX_TAG = 'bh';
  private static readonly TYPED_BIGINT_TAG = 'i';

  public static createWriter(filePath: string): TupleZstdWriter {
    return TupleZstdWriter.toFile(filePath);
  }

  /**
   * Encodes non-JSON JS types (`Buffer`, `Uint8Array`, `BigInt`, `Date`) into
   * reversible typed envelopes for Tuple JSON `.nsb.zst` frames.
   */
  public static encodeTypedValue(value: unknown): any {
    if (value === undefined || value === null) {
      return null;
    }
    if (Buffer.isBuffer(value)) {
      return { $t: TupleZstdCodec.TYPED_BUFFER_TAG, v: value.toString('base64') };
    }
    if (value instanceof Uint8Array) {
      return { $t: TupleZstdCodec.TYPED_BUFFER_TAG, v: Buffer.from(value).toString('base64') };
    }
    if (typeof value === 'bigint') {
      return { $t: TupleZstdCodec.TYPED_BIGINT_TAG, v: value.toString() };
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (Array.isArray(value)) {
      return value.map((item) => TupleZstdCodec.encodeTypedValue(item));
    }
    if (typeof value === 'object') {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = TupleZstdCodec.encodeTypedValue(v);
      }
      return out;
    }
    return value;
  }

  /**
   * Reverses `encodeTypedValue()` envelopes back into `Buffer` and `BigInt`.
   */
  public static decodeTypedValue(value: unknown): any {
    if (value === undefined || value === null) {
      return null;
    }
    if (Array.isArray(value)) {
      return value.map((item) => TupleZstdCodec.decodeTypedValue(item));
    }
    if (typeof value === 'object') {
      const rec = value as Record<string, unknown>;
      const keys = Object.keys(rec);
      if (keys.length === 2 && typeof rec.$t === 'string' && typeof rec.v === 'string') {
        if (rec.$t === TupleZstdCodec.TYPED_BUFFER_TAG) {
          return Buffer.from(rec.v, 'base64');
        }
        if (rec.$t === TupleZstdCodec.TYPED_BUFFER_HEX_TAG) {
          return Buffer.from(rec.v, 'hex');
        }
        if (rec.$t === TupleZstdCodec.TYPED_BIGINT_TAG) {
          return BigInt(rec.v);
        }
      }
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(rec)) {
        out[k] = TupleZstdCodec.decodeTypedValue(v);
      }
      return out;
    }
    return value;
  }

  /**
   * Streams and parses `.nsb.zst` Tuple JSON frames in constant memory using
   * Node 24's built-in `zlib.createZstdDecompress()`.
   */
  public static async *readFrames(
    compressedStream: Readable,
    options: ReadZstdFramesOptions = {}
  ): AsyncGenerator<BackupWireFrame, { sha256: string; compressedBytes: number; frameCount: number }, void> {
    const hash = crypto.createHash('sha256');
    let compressedBytes = 0;

    const hasher = new Transform({
      transform(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        compressedBytes += buf.byteLength;
        hash.update(buf);
        cb(null, buf);
      },
    });

    const decompressor = zlib.createZstdDecompress();
    let streamError: Error | null = null;
    let upstreamEnded = false;
    let stoppedEarly = false;
    let rl: readline.Interface | null = null;

    const normalizeStreamErr = (err: Error): AppError => {
      if (err instanceof AppError) return err;
      return new AppError(
        `Backup archive stream/decompression failed: ${err?.message || String(err)}`,
        400,
        undefined,
        ErrorCode.BACKUP_CHAIN_BROKEN
      );
    };

    const onErr = (err: Error) => {
      if (!streamError) {
        streamError = normalizeStreamErr(err);
      }
      rl?.close();
      if (!decompressor.destroyed) decompressor.destroy();
      if (!hasher.destroyed) hasher.destroy();
      if (!compressedStream.destroyed) compressedStream.destroy();
    };

    compressedStream.on('end', () => {
      upstreamEnded = true;
    });
    compressedStream.on('close', () => {
      if (!upstreamEnded && !stoppedEarly && !streamError) {
        onErr(
          new AppError(
            'Backup archive stream closed prematurely before completion',
            502,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          )
        );
      }
    });
    compressedStream.on('error', onErr);
    hasher.on('error', onErr);
    decompressor.on('error', onErr);

    compressedStream.pipe(hasher).pipe(decompressor);

    rl = readline.createInterface({
      input: decompressor,
      crlfDelay: Infinity,
    });

    let frameCount = 0;

    try {
      for await (const rawLine of rl) {
        if (streamError) throw streamError;
        const line = rawLine.trim();
        if (!line) continue;

        let parsed: BackupWireFrame;
        try {
          parsed = JSON.parse(line) as BackupWireFrame;
        } catch (err: any) {
          throw new AppError(
            `Corrupted backup frame at line ${frameCount + 1}: ${err?.message || 'invalid JSON'}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }

        if (!Array.isArray(parsed) || parsed.length < 2) {
          throw new AppError(
            `Invalid backup wire frame structure at frame ${frameCount + 1}`,
            400,
            undefined,
            ErrorCode.BACKUP_CHAIN_BROKEN
          );
        }

        if (parsed[0] === 'R') {
          parsed = ['R', (parsed[1] as any[]).map((cell) => TupleZstdCodec.decodeTypedValue(cell))];
        } else if ((parsed[0] === 'I' || parsed[0] === 'U') && parsed[4] && typeof parsed[4] === 'object') {
          parsed = [
            parsed[0],
            parsed[1],
            parsed[2],
            parsed[3],
            TupleZstdCodec.decodeTypedValue(parsed[4]),
          ];
        }

        frameCount++;
        yield parsed;

        if (options.limit !== undefined && frameCount >= options.limit) {
          stoppedEarly = true;
          break;
        }
      }

      if (streamError) throw streamError;
    } catch (err: any) {
      if (streamError) throw streamError;
      throw normalizeStreamErr(err instanceof Error ? err : new Error(String(err)));
    } finally {
      rl.close();
      if (stoppedEarly || streamError) {
        if (!compressedStream.destroyed) compressedStream.destroy();
        if (!hasher.destroyed) hasher.destroy();
        if (!decompressor.destroyed) decompressor.destroy();
      }
    }

    const actualSha256 = hash.digest('hex');
    if (!stoppedEarly && options.expectedSha256 && actualSha256 !== options.expectedSha256) {
      throw new AppError(
        `Backup archive SHA-256 mismatch: expected ${options.expectedSha256}, got ${actualSha256}`,
        400,
        undefined,
        ErrorCode.BACKUP_CHAIN_BROKEN
      );
    }

    return { sha256: actualSha256, compressedBytes, frameCount };
  }

  /** Computes the SHA-256 hex digest and byte size of a local file via streaming. */
  public static async hashFileSha256(filePath: string): Promise<{ sha256: string; size: number }> {
    return await new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      let size = 0;
      const rs = fs.createReadStream(filePath);
      rs.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.byteLength;
        hash.update(buf);
      });
      rs.on('end', () => resolve({ sha256: hash.digest('hex'), size }));
      rs.on('error', reject);
    });
  }

  /** Streams a Readable to a temporary file while computing its exact SHA-256 and byte length. */
  public static async streamToFileWithSha256(
    stream: Readable,
    targetPath: string
  ): Promise<{ sha256: string; size: number }> {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.byteLength;
        hash.update(buf);
        cb(null, buf);
      },
    });
    await pipeline(stream, meter, fs.createWriteStream(targetPath));
    return { sha256: hash.digest('hex'), size };
  }
}
