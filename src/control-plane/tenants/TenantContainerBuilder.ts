import * as path from 'path';
import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import { TOKENS } from '../../kernel/di/Tokens';
import type {
  ICacheStore,
  IEventRouter,
  ILeaseManager,
  IPipelineInterceptorChain,
  IPubSubBus,
} from '../../contracts/distributed';
import type { IQuotaEnforcer } from '../../contracts/quotas';
import type { IObjectStorageDriverFactory } from '../../contracts/storage';
import type { IQueueDriverFactory } from '../../contracts/messaging';
import type { ICryptoService, ISecretVault } from '../../kernel/crypto/AesGcmCryptoService';
import type { AppModel } from './models/App';
import type { AppRegistry } from './AppRegistry';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import { MaintenanceGate } from '../../kernel/maintenance/MaintenanceGate';
import { EventBus } from '../../kernel/events/EventBus';
import type { ExternalOidcVerifier } from '../../modules/iam/auth/ExternalOidcVerifier';
import type { ModuleRegistry } from '../../bootstrap/ModuleRegistry';
import type { TenantRuntimeContext } from './TenantContext';

export type TenantConfigurator = (tenant: Container, app: AppModel) => void;

export interface BuildTenantContainerInput {
  readonly rootContainer: Container;
  readonly app: AppModel;
  readonly config: ConfigService;
  readonly db: DatabaseService;
  readonly moduleRegistry: ModuleRegistry;
  readonly role?: RuntimeRole;
  readonly registry?: AppRegistry;
  readonly tenantConfigurators?: readonly TenantConfigurator[];
}

export interface BuiltTenantContainer {
  readonly container: Container;
  readonly context: TenantRuntimeContext;
}

/**
 * Constructs an isolated child `Container` for a tenant (`TenantRuntime` / `AppScope`),
 * inherits host-level distributed primitives from the root container, runs all registered
 * `IServiceModule.registerTenant(...)` hooks, and applies any host `configureTenant` callbacks.
 */
export class TenantContainerBuilder {
  public static build(input: BuildTenantContainerInput): BuiltTenantContainer {
    const {
      rootContainer,
      app,
      config,
      db,
      moduleRegistry,
      registry,
      tenantConfigurators = [],
    } = input;

    const role: RuntimeRole =
      input.role ??
      (rootContainer.tryGet<RuntimeRole>(TOKENS.RuntimeRole) || 'all-in-one');

    let currentApp = app;
    let externalAuth: ExternalOidcVerifier | undefined;

    const tenantName = app.name || 'default';
    const context: TenantRuntimeContext = {
      getApp: () => currentApp,
      setApp: (next: AppModel) => {
        currentApp = next;
      },
      isProduction: () => currentApp.environment === 'production',
      appDir: config.getAppDir(tenantName),
      appStorageDir: config.getAppStorageDir(tenantName),
      appDbPath: config.getAppDbPath(tenantName),
      appSnapshotDir: config.getAppSnapshotDir(tenantName),
      isControlPlane: Boolean(app.isDefault || app.name === 'default'),
      getExternalAuth: () => externalAuth,
      setExternalAuth: (verifier) => {
        externalAuth = verifier;
      },
    };

    const tenantContainer = rootContainer.createScope(tenantName);

    // Ensure ConfigService and optional AppRegistry are resolvable even when standalone
    if (!tenantContainer.has(TOKENS.ConfigService)) {
      tenantContainer.bindInstance(TOKENS.ConfigService, config);
    }
    if (registry && !tenantContainer.has(TOKENS.AppRegistry)) {
      tenantContainer.bindInstance(TOKENS.AppRegistry, registry);
    }

    tenantContainer.bindInstance(TOKENS.TenantContext, context);
    tenantContainer.bindInstance(TOKENS.DatabaseService, db);
    tenantContainer.bindInstance(TOKENS.EventBus, new EventBus());

    // Bind dynamic delegates for host-level distributed primitives (CacheStore & PubSubBus)
    // so fluent pre-init `app.configureHost(c => c.bindInstance(...))` overrides take effect
    // seamlessly on the already-prepared default tenant as well as all future tenants.
    // `dispose` is intentionally omitted so child container disposal never tears down host singletons.
    if (rootContainer.has(TOKENS.CacheStore)) {
      const cacheDelegate: ICacheStore = {
        get: <T = unknown>(key: string) => rootContainer.get<ICacheStore>(TOKENS.CacheStore).get<T>(key),
        set: <T = unknown>(key: string, value: T, ttlMs?: number) =>
          rootContainer.get<ICacheStore>(TOKENS.CacheStore).set(key, value, ttlMs),
        delete: (key: string) => rootContainer.get<ICacheStore>(TOKENS.CacheStore).delete(key),
        deleteByPrefix: (prefix: string) =>
          rootContainer.get<ICacheStore>(TOKENS.CacheStore).deleteByPrefix(prefix),
        clear: () => rootContainer.get<ICacheStore>(TOKENS.CacheStore).clear(),
      };
      tenantContainer.bindInstance(TOKENS.CacheStore, cacheDelegate);
    }

    if (rootContainer.has(TOKENS.PubSubBus)) {
      const pubSubDelegate: IPubSubBus = {
        publish: <T = unknown>(channel: string, payload: T) =>
          rootContainer.get<IPubSubBus>(TOKENS.PubSubBus).publish(channel, payload),
        subscribe: <T = unknown>(channel: string, handler: (payload: T, ch: string) => Promise<void> | void) =>
          rootContainer.get<IPubSubBus>(TOKENS.PubSubBus).subscribe(channel, handler),
      };
      tenantContainer.bindInstance(TOKENS.PubSubBus, pubSubDelegate);
    }

    if (rootContainer.has(TOKENS.EventRouter)) {
      const eventRouterDelegate: IEventRouter = {
        publish: (event) => rootContainer.get<IEventRouter>(TOKENS.EventRouter).publish(event),
        subscribe: (pattern, handler) =>
          rootContainer.get<IEventRouter>(TOKENS.EventRouter).subscribe(pattern, handler),
        clear: () => {
          // Intentionally no-op on child proxy so tenant teardown never wipes host subscriptions
        },
      };
      tenantContainer.bindInstance(TOKENS.EventRouter, eventRouterDelegate);
    }

    if (rootContainer.has(TOKENS.PipelineInterceptors)) {
      const interceptorsDelegate: IPipelineInterceptorChain = {
        register: (op, targetOrHandler, handler) =>
          rootContainer
            .get<IPipelineInterceptorChain>(TOKENS.PipelineInterceptors)
            .register(op, targetOrHandler as any, handler),
        execute: (op, target, payload) =>
          rootContainer
            .get<IPipelineInterceptorChain>(TOKENS.PipelineInterceptors)
            .execute(op, target, payload),
        clear: () => {
          // Intentionally no-op on child proxy so tenant teardown never wipes host interceptors
        },
      };
      tenantContainer.bindInstance(TOKENS.PipelineInterceptors, interceptorsDelegate);
    }

    // Bind MaintenanceGate using a dynamic delegate to the root ILeaseManager so
    // pre-init `configureHost(c => c.bindInstance(TOKENS.LeaseManager, ...))` takes effect seamlessly.
    const lockFile = path.join(config.dataDir, `.maintenance_${tenantName}.lock`);
    const leaseDelegate: ILeaseManager | undefined = rootContainer.has(TOKENS.LeaseManager)
      ? {
          acquire: (resource, ttlMs, ownerId) =>
            rootContainer.get<ILeaseManager>(TOKENS.LeaseManager).acquire(resource, ttlMs, ownerId),
          renew: (lease, ttlMs) =>
            rootContainer.get<ILeaseManager>(TOKENS.LeaseManager).renew(lease, ttlMs),
          release: (lease) =>
            rootContainer.get<ILeaseManager>(TOKENS.LeaseManager).release(lease),
          isHeld: (resource) =>
            rootContainer.get<ILeaseManager>(TOKENS.LeaseManager).isHeld(resource),
        }
      : undefined;

    if (leaseDelegate) {
      tenantContainer.bindInstance(TOKENS.LeaseManager, leaseDelegate);
    }

    if (rootContainer.has(TOKENS.QuotaEnforcer)) {
      const quotaDelegate: IQuotaEnforcer = {
        check: (tenantId, metric, amount) =>
          rootContainer.get<IQuotaEnforcer>(TOKENS.QuotaEnforcer).check(tenantId, metric, amount),
        assertAllowed: (tenantId, metric, amount) =>
          rootContainer.get<IQuotaEnforcer>(TOKENS.QuotaEnforcer).assertAllowed(tenantId, metric, amount),
        recordUsage: (tenantId, metric, delta) =>
          rootContainer.get<IQuotaEnforcer>(TOKENS.QuotaEnforcer).recordUsage?.(tenantId, metric, delta) ??
          Promise.resolve(),
        getUsage: (tenantId) =>
          rootContainer.get<IQuotaEnforcer>(TOKENS.QuotaEnforcer).getUsage?.(tenantId) ??
          Promise.resolve({}),
      };
      tenantContainer.bindInstance(TOKENS.QuotaEnforcer, quotaDelegate);
    }

    if (rootContainer.has(TOKENS.ObjectStorageDriverFactory)) {
      const storageFactoryDelegate: IObjectStorageDriverFactory = {
        createDriver: (driverCtx) =>
          rootContainer
            .get<IObjectStorageDriverFactory>(TOKENS.ObjectStorageDriverFactory)
            .createDriver(driverCtx),
      };
      tenantContainer.bindInstance(TOKENS.ObjectStorageDriverFactory, storageFactoryDelegate);
    }

    if (rootContainer.has(TOKENS.QueueDriverFactory)) {
      const queueFactoryDelegate: IQueueDriverFactory = {
        createDriver: (driverCtx) =>
          rootContainer
            .get<IQueueDriverFactory>(TOKENS.QueueDriverFactory)
            .createDriver(driverCtx),
      };
      tenantContainer.bindInstance(TOKENS.QueueDriverFactory, queueFactoryDelegate);
    }

    if (rootContainer.has(TOKENS.CryptoService)) {
      const cryptoDelegate: ICryptoService = {
        hashSecret: (s) => rootContainer.get<ICryptoService>(TOKENS.CryptoService).hashSecret(s),
        hmacSecret: (s, k) => rootContainer.get<ICryptoService>(TOKENS.CryptoService).hmacSecret(s, k),
        verifySecret: (c, h, k) =>
          rootContainer.get<ICryptoService>(TOKENS.CryptoService).verifySecret(c, h, k),
        timingSafeEqual: (a, b) =>
          rootContainer.get<ICryptoService>(TOKENS.CryptoService).timingSafeEqual(a, b),
        deriveEncryptionKey: (m, ctx) =>
          rootContainer.get<ICryptoService>(TOKENS.CryptoService).deriveEncryptionKey(m, ctx),
        encrypt: (p, m, ctx) =>
          rootContainer.get<ICryptoService>(TOKENS.CryptoService).encrypt(p, m, ctx),
        decrypt: (ct, m, ctx) =>
          rootContainer.get<ICryptoService>(TOKENS.CryptoService).decrypt(ct, m, ctx),
        isEncrypted: (v) => rootContainer.get<ICryptoService>(TOKENS.CryptoService).isEncrypted(v),
      };
      tenantContainer.bindInstance(TOKENS.CryptoService, cryptoDelegate);
    }

    if (rootContainer.has(TOKENS.SecretVault)) {
      const vaultDelegate: ISecretVault = {
        getOrCreateMasterSecret: (p, env) =>
          rootContainer.get<ISecretVault>(TOKENS.SecretVault).getOrCreateMasterSecret(p, env),
        encryptSecret: (p, ctx) =>
          rootContainer.get<ISecretVault>(TOKENS.SecretVault).encryptSecret(p, ctx),
        decryptSecret: (ct, ctx) =>
          rootContainer.get<ISecretVault>(TOKENS.SecretVault).decryptSecret(ct, ctx),
        isEncrypted: (v) => rootContainer.get<ISecretVault>(TOKENS.SecretVault).isEncrypted(v),
      };
      tenantContainer.bindInstance(TOKENS.SecretVault, vaultDelegate);
    }

    tenantContainer.bindInstance(
      TOKENS.MaintenanceGate,
      new MaintenanceGate({
        lockFilePath: lockFile,
        leaseManager: leaseDelegate,
        leaseKey: `maintenance:${tenantName}`,
      })
    );

    // Register all tenant services contributed by built-in and extension modules
    moduleRegistry.registerTenant(tenantContainer, role);

    // Apply per-tenant DI customizers/decorators (e.g. `tenant.decorate(TOKENS.PolicyEvaluator, ...)`)
    for (const configure of tenantConfigurators) {
      configure(tenantContainer, app);
    }

    // If the host container is already sealed (post-init tenant creation), seal this tenant container too
    if (rootContainer.isLocked(TOKENS.DatabaseService)) {
      tenantContainer.lockTokens(Object.values(TOKENS));
    }

    return { container: tenantContainer, context };
  }
}
