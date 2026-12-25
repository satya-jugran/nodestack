import type { RuntimeRole } from '@nodestackapp/contracts';
import type { ILeaseManager } from '../../contracts/distributed';
import type { AppManager } from '../../control-plane/tenants/AppManager';
import type { AppRegistry } from '../../control-plane/tenants/AppRegistry';
import { BackupController } from '../../gateway/http/controllers/BackupController';
import { BackupOpenApiContributor } from '../../gateway/openapi/contributors/BackupOpenApiContributor';
import {
  ControlPlaneBackupRouteRegistrar,
  DataPlaneBackupRouteRegistrar,
} from '../../gateway/registrars/BackupRouteRegistrar';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { ISecretVault } from '../../kernel/crypto/AesGcmCryptoService';
import type { Container } from '../../kernel/di/Container';
import type { ILifecycleParticipant, IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import { BackupConfigService } from '../../modules/backups/BackupConfigService';
import { BackupQueueWorker } from '../../modules/backups/BackupQueueWorker';
import { BackupScheduler } from '../../modules/backups/BackupScheduler';
import { BackupService } from '../../modules/backups/BackupService';
import type { QueueService } from '../../modules/messaging/queue/QueueService';

/**
 * Lifecycle participant initializing DB-backed Tier 2/3 backup config and binding
 * the hidden `_system:backup:host` queue worker on `defaultApp.queue`.
 */
class BackupRuntimeParticipant implements ILifecycleParticipant {
  public readonly name = 'BackupRuntime';

  constructor(private readonly root: Container) {}

  private async ensureConfigAndQueues(): Promise<void> {
    const configService = this.root.tryGet<BackupConfigService>(TOKENS.BackupConfigService);
    const backupService = this.root.tryGet<BackupService>(TOKENS.BackupService);
    const worker = this.root.tryGet<BackupQueueWorker>(TOKENS.BackupQueueWorker);
    const appManager = this.root.tryGet<AppManager>(TOKENS.AppManager);

    if (configService && backupService) {
      await configService.applyToBackupService(backupService).catch(() => {});
    }
    if (worker && appManager) {
      try {
        const defaultScope = await appManager.get('default');
        await worker.bindHostQueue(defaultScope.queue);
        await worker.bindTenantQueue(defaultScope.queue);
      } catch {
        // Non-fatal if default tenant DB is not ready yet
      }
    }
  }

  public async init(): Promise<void> {
    await this.ensureConfigAndQueues();
  }

  public async start(): Promise<void> {
    await this.ensureConfigAndQueues();
    const scheduler = this.root.tryGet<BackupScheduler>(TOKENS.BackupScheduler);
    if (scheduler) {
      await scheduler.start();
    }
  }

  public async stop(): Promise<void> {
    const scheduler = this.root.tryGet<BackupScheduler>(TOKENS.BackupScheduler);
    if (scheduler) {
      await scheduler.stop();
    }
  }
}

/**
 * Per-tenant lifecycle participant binding the hidden `_system:backup` worker queue.
 */
class TenantBackupQueueParticipant implements ILifecycleParticipant {
  public readonly name = 'TenantBackupQueueBinding';

  constructor(private readonly tenant: Container) {}

  private async bindQueue(): Promise<void> {
    const worker = this.tenant.tryGet<BackupQueueWorker>(TOKENS.BackupQueueWorker);
    const queue = this.tenant.tryGet<QueueService>(TOKENS.QueueService);
    if (worker && queue) {
      await worker.bindTenantQueue(queue).catch(() => {});
    }
  }

  public async init(): Promise<void> {
    await this.bindQueue();
  }

  public async start(): Promise<void> {
    await this.bindQueue();
  }

  public async stop(): Promise<void> {}
}

/**
 * Composable NodeStack v3 `IServiceModule` registering `BackupService`, `BackupConfigService`,
 * `BackupQueueWorker`, `BackupScheduler`, `BackupController`, dual-plane route registrars,
 * OpenAPI contributor, and per-tenant `_system:backup` queue binding.
 */
export class BackupModule implements IServiceModule {
  public readonly name = 'backups';
  public readonly namespace = 'backups';

  public registerHost(root: Container, role: RuntimeRole): void {
    root.bindFactory(TOKENS.BackupService, (c) => {
      const config = c.get<ConfigService>(TOKENS.ConfigService);
      const registry = c.tryGet<AppRegistry>(TOKENS.AppRegistry);
      const appManager = c.tryGet<AppManager>(TOKENS.AppManager);
      const leaseManager = c.tryGet<ILeaseManager>(TOKENS.LeaseManager);
      const secretVault = c.tryGet<ISecretVault>(TOKENS.SecretVault) || config.getSecretVault();
      return new BackupService({
        config,
        registry,
        appManager,
        leaseManager,
        secretVault,
      });
    });

    root.bindFactory(TOKENS.BackupConfigService, (c) => {
      const config = c.get<ConfigService>(TOKENS.ConfigService);
      const registry = c.get<AppRegistry>(TOKENS.AppRegistry);
      const secretVault = c.tryGet<ISecretVault>(TOKENS.SecretVault) || config.getSecretVault();
      return new BackupConfigService({
        config,
        secretVault,
        getSystemDriver: () => registry.getDriver(),
      });
    });

    root.bindFactory(TOKENS.BackupQueueWorker, (c) => {
      const backupService = c.get<BackupService>(TOKENS.BackupService);
      return new BackupQueueWorker(backupService, role);
    });

    root.bindFactory(TOKENS.BackupScheduler, (c) => {
      const configService = c.get<BackupConfigService>(TOKENS.BackupConfigService);
      const worker = c.get<BackupQueueWorker>(TOKENS.BackupQueueWorker);
      const leaseManager = c.tryGet<ILeaseManager>(TOKENS.LeaseManager);
      return new BackupScheduler(
        role,
        configService,
        worker,
        () => c.tryGet<QueueService>(TOKENS.QueueService),
        leaseManager
      );
    });

    root.bindFactory(TOKENS.BackupController, (c) => {
      return new BackupController(
        c.get<BackupService>(TOKENS.BackupService),
        c.get<BackupConfigService>(TOKENS.BackupConfigService),
        c.get<BackupQueueWorker>(TOKENS.BackupQueueWorker),
        c.get<AppManager>(TOKENS.AppManager)
      );
    });

    root.bindMultiInstance(MULTI_TOKENS.RouteRegistrar, new ControlPlaneBackupRouteRegistrar());
    root.bindMultiInstance(MULTI_TOKENS.RouteRegistrar, new DataPlaneBackupRouteRegistrar());
    root.bindMultiInstance(MULTI_TOKENS.LifecycleParticipant, new BackupRuntimeParticipant(root));
  }

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new BackupOpenApiContributor());
    tenant.bindMultiInstance(
      MULTI_TOKENS.LifecycleParticipant,
      new TenantBackupQueueParticipant(tenant)
    );
  }
}
