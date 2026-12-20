import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import { PluginsMigrationContributor } from '../../modules/datastore/database/migrations/contributors/PluginsMigrationContributor';
import { ControlPlaneOpenApiContributor } from '../../gateway/openapi/contributors/ControlPlaneOpenApiContributor';
import { InMemoryLeaseManager } from '../../kernel/distributed/InMemoryLeaseManager';
import { InMemoryCacheStore } from '../../kernel/distributed/InMemoryCacheStore';
import { InMemoryPubSubBus } from '../../kernel/distributed/InMemoryPubSubBus';
import { InMemoryIdempotencyStore } from '../../kernel/distributed/InMemoryIdempotencyStore';
import { InMemoryEventRouter } from '../../kernel/events/InMemoryEventRouter';
import { PipelineInterceptorChain } from '../../kernel/events/PipelineInterceptorChain';
import { AesGcmCryptoService } from '../../kernel/crypto/AesGcmCryptoService';
import { ConfigQuotaEnforcer, type QuotaLimitsConfig } from '../../control-plane/quotas/ConfigQuotaEnforcer';
import { DriverRegistry } from '../../modules/datastore/database/drivers/DriverRegistry';
import { LocalFsStorageDriver } from '../../modules/storage/drivers/LocalFsStorageDriver';
import { SqliteQueueDriverFactory } from '../../modules/messaging/SqliteQueueDriverFactory';
import type { IObjectStorageDriverFactory } from '../../contracts/storage';
import type { ConfigService } from '../../kernel/config/ConfigService';

export interface KernelModuleOptions {
  readonly quotaLimits?: QuotaLimitsConfig;
}

/**
 * Registers host-level kernel & distributed primitive defaults.
 * Every token registered here can be overridden via `app.configureHost(...)` prior to `init()`.
 */
export class KernelModule implements IServiceModule {
  public readonly name = 'kernel';
  public readonly namespace = 'kernel';

  constructor(private readonly options: KernelModuleOptions = {}) {}

  public registerHost(root: Container, role: RuntimeRole): void {
    root.bindInstance(TOKENS.RuntimeRole, role);
    root.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new PluginsMigrationContributor());
    root.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new ControlPlaneOpenApiContributor());

    if (!root.hasOwn(TOKENS.LeaseManager)) {
      root.bindFactory(TOKENS.LeaseManager, () => new InMemoryLeaseManager());
    }
    if (!root.hasOwn(TOKENS.CacheStore)) {
      root.bindFactory(TOKENS.CacheStore, () => new InMemoryCacheStore());
    }
    if (!root.hasOwn(TOKENS.PubSubBus)) {
      root.bindFactory(TOKENS.PubSubBus, () => new InMemoryPubSubBus());
    }
    if (!root.hasOwn(TOKENS.IdempotencyStore)) {
      root.bindFactory(TOKENS.IdempotencyStore, () => new InMemoryIdempotencyStore());
    }
    if (!root.hasOwn(TOKENS.EventRouter)) {
      root.bindFactory(TOKENS.EventRouter, () => new InMemoryEventRouter());
    }
    if (!root.hasOwn(TOKENS.PipelineInterceptors)) {
      root.bindFactory(TOKENS.PipelineInterceptors, () => new PipelineInterceptorChain());
    }
    if (!root.hasOwn(TOKENS.CryptoService)) {
      root.bindFactory(TOKENS.CryptoService, (c) => {
        const config = c.tryGet<ConfigService>(TOKENS.ConfigService);
        return new AesGcmCryptoService(() => config?.jwtSecret || '');
      });
    }
    if (!root.hasOwn(TOKENS.SecretVault)) {
      root.bindFactory(TOKENS.SecretVault, (c) => c.get(TOKENS.CryptoService));
    }
    if (!root.hasOwn(TOKENS.ObjectStorageDriverFactory)) {
      const defaultStorageFactory: IObjectStorageDriverFactory = {
        createDriver: (ctx) => new LocalFsStorageDriver(ctx.storageDir),
      };
      root.bindInstance(TOKENS.ObjectStorageDriverFactory, defaultStorageFactory);
    }
    if (!root.hasOwn(TOKENS.QueueDriverFactory)) {
      root.bindFactory(TOKENS.QueueDriverFactory, () => new SqliteQueueDriverFactory());
    }
    if (!root.hasOwn(TOKENS.QuotaEnforcer)) {
      const limits = this.options.quotaLimits;
      root.bindFactory(TOKENS.QuotaEnforcer, () => new ConfigQuotaEnforcer(limits));
    }
    if (!root.hasOwn(TOKENS.DriverRegistry)) {
      root.bindFactory(TOKENS.DriverRegistry, (c) => {
        const config = c.get<ConfigService>(TOKENS.ConfigService);
        return new DriverRegistry({
          dataDir: config.dataDir,
          appsDir: config.appsDir,
          dbPath: config.getAppDbPath('default'),
        });
      });
    }
  }
}
