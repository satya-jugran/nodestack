import { DomainEventTypes, ResourceName } from '@nodestackapp/contracts';
import type {
  IObjectStorageDriver,
  ObjectMetadata,
  ObjectPutOptions,
  PresignedUrlOptions,
} from '../../contracts/storage';
import type { IQuotaEnforcer } from '../../contracts/quotas';
import type { IEventRouter } from '../../contracts/distributed';
import { AppError } from '../../kernel/errors/AppError';
import { generateId } from '../../kernel/id';
import { inferMimeTypeFromKey, normalizeStorageKey } from './storageKey';

export interface ObjectStorageServiceOptions {
  readonly tenantId?: string;
  readonly getRegion?: () => string;
  readonly quotaEnforcer?: IQuotaEnforcer;
  readonly eventRouter?: IEventRouter;
}

/**
 * Domain service over a pluggable `IObjectStorageDriver` enforcing `storage.bytes`
 * quotas (`IQuotaEnforcer`), MIME/size validation, and CloudEvents 1.0 lifecycle emission.
 */
export class ObjectStorageService {
  private readonly driverResolver: () => IObjectStorageDriver;
  private readonly tenantId: string;
  private readonly getRegion: () => string;
  private readonly quotaEnforcer?: IQuotaEnforcer;
  private readonly eventRouter?: IEventRouter;
  private quotaChain: Promise<void> = Promise.resolve();

  constructor(
    driverOrResolver: IObjectStorageDriver | (() => IObjectStorageDriver),
    options: ObjectStorageServiceOptions = {}
  ) {
    this.driverResolver =
      typeof driverOrResolver === 'function' ? driverOrResolver : () => driverOrResolver;
    this.tenantId = options.tenantId || 'default';
    this.getRegion = options.getRegion || (() => 'local');
    this.quotaEnforcer = options.quotaEnforcer;
    this.eventRouter = options.eventRouter;
  }

  public getDriver(): IObjectStorageDriver {
    return this.driverResolver();
  }

  public async putObject(
    key: string,
    body: Buffer,
    options?: ObjectPutOptions
  ): Promise<ObjectMetadata> {
    const normalized = normalizeStorageKey(key);
    const effectiveMimeType = options?.mimeType || inferMimeTypeFromKey(normalized);
    if (options?.maxSizeBytes && body.byteLength > options.maxSizeBytes) {
      throw new AppError(
        `File exceeds maximum allowed size of ${options.maxSizeBytes} bytes`,
        400
      );
    }
    if (
      options?.allowedMimeTypes &&
      options.allowedMimeTypes.length > 0 &&
      !options.allowedMimeTypes.includes(effectiveMimeType)
    ) {
      throw new AppError(
        `Invalid file mime type: ${effectiveMimeType}. Allowed: ${options.allowedMimeTypes.join(', ')}`,
        400
      );
    }

    const driver = this.getDriver();
    const existing = await driver.headObject(normalized).catch(() => null);
    const deltaBytes = body.byteLength - (existing?.size || 0);
    let quotaDeltaRecorded = 0;

    if (this.quotaEnforcer && deltaBytes > 0) {
      quotaDeltaRecorded = await this.admitStorageQuota(deltaBytes);
    }

    try {
      const metadata = await driver.putObject(normalized, body, {
        ...options,
        mimeType: effectiveMimeType,
      });
      if (this.quotaEnforcer && deltaBytes < 0) {
        await this.quotaEnforcer.recordUsage?.(this.tenantId, 'storage.bytes', deltaBytes);
      }
      await this.emitEvent(DomainEventTypes.OBJECT_UPLOADED, normalized, {
        key: metadata.key,
        size: metadata.size,
        mimeType: metadata.mimeType,
        driver: driver.name,
      });
      return metadata;
    } catch (err) {
      if (quotaDeltaRecorded > 0 && this.quotaEnforcer?.recordUsage) {
        await this.quotaEnforcer
          .recordUsage(this.tenantId, 'storage.bytes', -quotaDeltaRecorded)
          .catch(() => {});
      }
      throw err;
    }
  }

  public async getObject(key: string): Promise<{ body: Buffer; metadata: ObjectMetadata } | null> {
    return this.getDriver().getObject(normalizeStorageKey(key));
  }

  public async headObject(key: string): Promise<ObjectMetadata | null> {
    return this.getDriver().headObject(normalizeStorageKey(key));
  }

  public async deleteObject(key: string): Promise<boolean> {
    const normalized = normalizeStorageKey(key);
    const driver = this.getDriver();
    const existing = await driver.headObject(normalized).catch(() => null);
    const deleted = await driver.deleteObject(normalized);
    if (deleted) {
      if (existing?.size && this.quotaEnforcer?.recordUsage) {
        await this.quotaEnforcer
          .recordUsage(this.tenantId, 'storage.bytes', -existing.size)
          .catch(() => {});
      }
      await this.emitEvent(DomainEventTypes.OBJECT_DELETED, normalized, {
        key: normalized,
        size: existing?.size ?? 0,
        driver: driver.name,
      });
    }
    return deleted;
  }

  public async deletePrefix(prefix: string): Promise<number> {
    const normalized = normalizeStorageKey(prefix, true);
    if (!normalized) return 0;
    const prefixWithSlash = `${normalized}/`;
    const driver = this.getDriver();
    const existing = (await driver.listObjects(normalized).catch(() => [])).filter(
      (item) => item.key === normalized || item.key.startsWith(prefixWithSlash)
    );
    const totalBytes = existing.reduce((sum, item) => sum + (item.size || 0), 0);
    const count = await driver.deletePrefix(normalized);
    if (count > 0) {
      if (totalBytes > 0 && this.quotaEnforcer?.recordUsage) {
        await this.quotaEnforcer
          .recordUsage(this.tenantId, 'storage.bytes', -totalBytes)
          .catch(() => {});
      }
      await this.emitEvent(DomainEventTypes.OBJECT_DELETED, normalized, {
        prefix: normalized,
        deletedCount: count,
        size: totalBytes,
        driver: driver.name,
      });
    }
    return count;
  }

  public async listObjects(prefix = ''): Promise<ObjectMetadata[]> {
    return this.getDriver().listObjects(normalizeStorageKey(prefix, true));
  }

  public async getPresignedUrl(key: string, options?: PresignedUrlOptions): Promise<string> {
    const driver = this.getDriver();
    if (typeof driver.getPresignedUrl !== 'function') {
      throw new AppError(
        `Storage driver '${driver.name}' does not support presigned URLs`,
        501
      );
    }
    return driver.getPresignedUrl(normalizeStorageKey(key), options);
  }

  private async admitStorageQuota(deltaBytes: number): Promise<number> {
    const prev = this.quotaChain;
    let release!: () => void;
    this.quotaChain = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    try {
      await this.quotaEnforcer!.assertAllowed(this.tenantId, 'storage.bytes', deltaBytes);
      if (this.quotaEnforcer!.recordUsage) {
        await this.quotaEnforcer!.recordUsage(this.tenantId, 'storage.bytes', deltaBytes);
        return deltaBytes;
      }
      return 0;
    } finally {
      release();
    }
  }

  private async emitEvent(type: string, subject: string, data: Record<string, unknown>): Promise<void> {
    if (!this.eventRouter) return;
    try {
      const nrn = ResourceName.create({
        service: 'storage',
        region: this.getRegion(),
        tenant: this.tenantId,
        resource: `object/${subject}`,
      }).toString();
      await this.eventRouter.publish({
        specversion: '1.0',
        id: generateId('evt'),
        source: nrn,
        type,
        tenantId: this.tenantId,
        region: this.getRegion(),
        time: new Date().toISOString(),
        subject,
        data,
      });
    } catch {
      // Best-effort domain event emission
    }
  }
}
