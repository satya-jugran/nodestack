import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { ConfigService } from '../../../kernel/config/ConfigService';
import type {
  IObjectStorageDriver,
  ObjectMetadata,
  PresignedUrlOptions,
} from '../../../contracts/storage';
import type { IQuotaEnforcer } from '../../../contracts/quotas';
import type { IEventRouter } from '../../../contracts/distributed';
import { AppError, NotFoundError } from '../../../kernel/errors/AppError';
import type { FieldOptions } from '../../datastore/schema/models/Field';
import { LocalFsStorageDriver } from '../drivers/LocalFsStorageDriver';
import { ObjectStorageService } from '../ObjectStorageService';

export interface SavedFileMeta {
  filename: string;
  originalName: string;
  size: number;
  mimeType: string;
}

export interface FileStorageServiceOptions {
  readonly driver?: IObjectStorageDriver | (() => IObjectStorageDriver);
  readonly tenantId?: string;
  readonly getRegion?: () => string;
  readonly quotaEnforcer?: IQuotaEnforcer;
  readonly eventRouter?: IEventRouter;
}

/**
 * Collection-aware File Storage facade backed by a pluggable `IObjectStorageDriver`
 * (LocalFS by default, swappable via DI to Memory or S3-compatible object storage),
 * with `IQuotaEnforcer` (`storage.bytes`) and CloudEvents 1.0 lifecycle emission.
 */
export class FileStorageService {
  private _baseDir?: string;
  private readonly defaultLocalDriver: LocalFsStorageDriver;
  private readonly objectStorage: ObjectStorageService;
  private readonly customDriverProvided: boolean;

  constructor(
    private config?: ConfigService | { storageDir: string } | string,
    private customStorageDir?: string,
    options: FileStorageServiceOptions = {}
  ) {
    if (typeof config === 'string') {
      this._baseDir = config;
    }
    this.defaultLocalDriver = new LocalFsStorageDriver(this.baseDir);
    this.customDriverProvided = Boolean(options.driver);

    const driverResolver = options.driver
      ? typeof options.driver === 'function'
        ? options.driver
        : () => options.driver as IObjectStorageDriver
      : () => {
          this.defaultLocalDriver.setBaseDir(this.baseDir);
          return this.defaultLocalDriver;
        };

    this.objectStorage = new ObjectStorageService(driverResolver, {
      tenantId: options.tenantId,
      getRegion: options.getRegion,
      quotaEnforcer: options.quotaEnforcer,
      eventRouter: options.eventRouter,
    });
  }

  public get baseDir(): string {
    if (this._baseDir) return this._baseDir;
    if (this.customStorageDir) return this.customStorageDir;
    if (this.config) {
      if (typeof this.config === 'string') return this.config;
      if (typeof (this.config as any).storageDir === 'string') {
        return (this.config as any).storageDir;
      }
    }
    return '';
  }

  public set baseDir(dir: string) {
    this._baseDir = dir;
    this.customStorageDir = dir;
    if (!this.customDriverProvided) {
      this.defaultLocalDriver.setBaseDir(dir);
    }
  }

  public get storageDir(): string {
    return this.baseDir;
  }

  public getDriver(): IObjectStorageDriver {
    return this.objectStorage.getDriver();
  }

  public getObjectStorage(): ObjectStorageService {
    return this.objectStorage;
  }

  public validatePathComponent(component: string, name = 'Path component'): string {
    if (component === undefined || component === null || typeof component !== 'string') {
      throw new AppError(`Invalid ${name}: must be a non-empty string`, 400);
    }
    if (
      component.includes('\0') ||
      component.includes('/') ||
      component.includes('\\') ||
      component === '.' ||
      component === '..' ||
      component.includes('..')
    ) {
      throw new AppError(
        `Invalid ${name} format: '${component}' contains prohibited path traversal characters`,
        400
      );
    }
    const safe = component.trim();
    if (safe === '') {
      throw new AppError(`Invalid ${name}: cannot be empty`, 400);
    }
    return safe;
  }

  private sanitizeId(id: string, name = 'ID'): string {
    this.validatePathComponent(id, name);
    const safe = id.trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(safe)) {
      throw new AppError(`Invalid ${name} format: '${id}' contains prohibited path traversal characters`, 400);
    }
    return safe;
  }

  private buildRecordObjectKey(collectionId: string, recordId: string, filename: string): string {
    const safeCol = this.sanitizeId(collectionId, 'collectionId');
    const safeRec = this.sanitizeId(recordId, 'recordId');
    this.validatePathComponent(filename, 'filename');
    const safeFilename = path.basename(filename);
    if (!safeFilename || safeFilename === '.' || safeFilename === '..') {
      throw new AppError('Invalid filename', 400);
    }
    return `${safeCol}/${safeRec}/${safeFilename}`;
  }

  /**
   * Safely retrieve a stored file buffer with strict path traversal validation.
   */
  public async retrieve(
    appId: string,
    collection: string,
    recordId: string,
    filename: string
  ): Promise<Buffer>;
  public async retrieve(
    collection: string,
    recordId: string,
    filename: string
  ): Promise<Buffer>;
  public async retrieve(
    arg1: string,
    arg2: string,
    arg3: string,
    arg4?: string
  ): Promise<Buffer> {
    const components = arg4 !== undefined ? [arg1, arg2, arg3, arg4] : [arg1, arg2, arg3];
    const componentNames =
      arg4 !== undefined
        ? ['appId', 'collection', 'recordId', 'filename']
        : ['collection', 'recordId', 'filename'];

    const safeSegments = components.map((c, i) => this.validatePathComponent(c, componentNames[i]));
    const key = safeSegments.join('/');
    const obj = await this.objectStorage.getObject(key);
    if (!obj) {
      throw new NotFoundError(`File '${safeSegments[safeSegments.length - 1]}' not found`);
    }
    return obj.body;
  }

  /**
   * Safely store a file buffer with strict path traversal validation.
   */
  public async store(
    appId: string,
    collection: string,
    recordId: string,
    filename: string,
    data: Buffer | string
  ): Promise<string>;
  public async store(
    collection: string,
    recordId: string,
    filename: string,
    data: Buffer | string
  ): Promise<string>;
  public async store(
    arg1: string,
    arg2: string,
    arg3: string,
    arg4: Buffer | string,
    arg5?: Buffer | string
  ): Promise<string> {
    const hasAppId = arg5 !== undefined;
    const components = hasAppId ? [arg1, arg2, arg3, arg4 as string] : [arg1, arg2, arg3];
    const componentNames = hasAppId
      ? ['appId', 'collection', 'recordId', 'filename']
      : ['collection', 'recordId', 'filename'];
    const data = hasAppId ? arg5! : arg4;

    const safeSegments = components.map((c, i) => this.validatePathComponent(c, componentNames[i]));
    const key = safeSegments.join('/');
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    await this.objectStorage.putObject(key, buf);

    const localPath = this.getDriver().resolveLocalFilePath?.(key);
    return localPath || key;
  }

  /**
   * Save an uploaded file buffer through the configured `IObjectStorageDriver`.
   */
  public async saveFile(
    collectionId: string,
    recordId: string,
    originalName: string,
    buffer: Buffer,
    mimeType: string,
    options?: FieldOptions
  ): Promise<SavedFileMeta> {
    if (options?.maxSize && buffer.length > options.maxSize) {
      throw new AppError(`File exceeds maximum allowed size of ${options.maxSize} bytes`, 400);
    }
    if (options?.mimeTypes && options.mimeTypes.length > 0 && !options.mimeTypes.includes(mimeType)) {
      throw new AppError(
        `Invalid file mime type: ${mimeType}. Allowed: ${options.mimeTypes.join(', ')}`,
        400
      );
    }

    const safeCol = this.sanitizeId(collectionId, 'collectionId');
    const safeRec = this.sanitizeId(recordId, 'recordId');
    const ext = path.extname(originalName) || '';
    const randomSuffix = crypto.randomBytes(4).toString('hex');
    const safeBaseName = path
      .basename(originalName, ext)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 30);
    const filename = `${safeBaseName}_${randomSuffix}${ext}`;
    const key = `${safeCol}/${safeRec}/${filename}`;

    await this.objectStorage.putObject(key, buffer, {
      mimeType,
      maxSizeBytes: options?.maxSize,
      allowedMimeTypes: options?.mimeTypes,
      metadata: { originalName },
    });

    return {
      filename,
      originalName,
      size: buffer.length,
      mimeType,
    };
  }

  /**
   * Directly write a file to a record's object key prefix (e.g., generated avatars/assets).
   */
  public async writeRecordFile(
    collectionId: string,
    recordId: string,
    filename: string,
    buffer: Buffer
  ): Promise<string> {
    const key = this.buildRecordObjectKey(collectionId, recordId, filename);
    await this.objectStorage.putObject(key, buffer);
    const localPath = this.getDriver().resolveLocalFilePath?.(key);
    return localPath || key;
  }

  /**
   * Read a record file from any `IObjectStorageDriver` (LocalFS, Memory, S3, or custom).
   */
  public async readRecordFile(
    collectionId: string,
    recordId: string,
    filename: string
  ): Promise<{ body: Buffer; metadata: ObjectMetadata }> {
    const key = this.buildRecordObjectKey(collectionId, recordId, filename);
    const obj = await this.objectStorage.getObject(key);
    if (!obj) {
      throw new NotFoundError(`File '${filename}' not found`);
    }
    return obj;
  }

  /**
   * Resolve local filesystem path when backed by `LocalFsStorageDriver`.
   * Throws `NotFoundError` when missing or when backed by a non-local object storage driver.
   */
  public getFilePath(collectionId: string, recordId: string, filename: string): string {
    const key = this.buildRecordObjectKey(collectionId, recordId, filename);
    const localPath = this.getDriver().resolveLocalFilePath?.(key);
    if (!localPath) {
      throw new NotFoundError(`File '${filename}' not found`);
    }
    return localPath;
  }

  /**
   * Generate a presigned URL if supported by the active `IObjectStorageDriver` (e.g. `S3StorageDriver`).
   */
  public async getPresignedUrl(
    collectionId: string,
    recordId: string,
    filename: string,
    options?: PresignedUrlOptions
  ): Promise<string> {
    const key = this.buildRecordObjectKey(collectionId, recordId, filename);
    return this.objectStorage.getPresignedUrl(key, options);
  }

  public async deleteFile(collectionId: string, recordId: string, filename: string): Promise<void> {
    try {
      const key = this.buildRecordObjectKey(collectionId, recordId, filename);
      await this.objectStorage.deleteObject(key);
    } catch (err: any) {
      if (err instanceof AppError && err.statusCode === 400) {
        return;
      }
      throw err;
    }
  }

  public async deleteRecordFiles(collectionId: string, recordId: string): Promise<void> {
    try {
      const safeCol = this.sanitizeId(collectionId, 'collectionId');
      const safeRec = this.sanitizeId(recordId, 'recordId');
      await this.objectStorage.deletePrefix(`${safeCol}/${safeRec}`);
    } catch (err: any) {
      if (err instanceof AppError && err.statusCode === 400) {
        return;
      }
      throw err;
    }
  }

  public async deleteCollectionFiles(collectionId: string): Promise<void> {
    const safeCol = this.sanitizeId(collectionId, 'collectionId');
    await this.objectStorage.deletePrefix(safeCol);
  }
}
