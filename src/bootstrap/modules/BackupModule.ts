import type { RuntimeRole } from '@nodestackapp/contracts';
import type { ILeaseManager } from '../../contracts/distributed';
import type { AppManager } from '../../control-plane/tenants/AppManager';
import type { AppRegistry } from '../../control-plane/tenants/AppRegistry';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { ISecretVault } from '../../kernel/crypto/AesGcmCryptoService';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { TOKENS } from '../../kernel/di/Tokens';
import { BackupService } from '../../modules/backups/BackupService';

/**
 * Composable NodeStack v3 `IServiceModule` registering `TOKENS.BackupService`
 * on the host container for single-node and distributed cluster deployments.
 */
export class BackupModule implements IServiceModule {
  public readonly name = 'backups';
  public readonly namespace = 'backups';

  public registerHost(root: Container, _role: RuntimeRole): void {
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
  }
}
