import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { TOKENS } from '../../kernel/di/Tokens';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { IDatabaseDriver } from '../../modules/datastore/database/drivers/IDatabaseDriver';
import type { DriverRegistry } from '../../modules/datastore/database/drivers/DriverRegistry';
import type { ICryptoService, ISecretVault } from '../../kernel/crypto/AesGcmCryptoService';
import { AppRegistry } from '../../control-plane/tenants/AppRegistry';
import { DatabaseConfigService } from '../../modules/datastore/database/config/DatabaseConfigService';
import type { ModuleRegistry } from '../ModuleRegistry';
import type { TenantConfigurator } from '../../control-plane/tenants/TenantContainerBuilder';

export interface ControlPlaneModuleOptions {
  readonly systemDriver?: IDatabaseDriver;
  readonly moduleRegistry?: ModuleRegistry;
  readonly tenantConfigurators?: readonly TenantConfigurator[];
}

/**
 * Registers host-level control-plane metadata services (`AppRegistry`, `DatabaseConfigService`).
 */
export class ControlPlaneModule implements IServiceModule {
  public readonly name = 'control-plane';
  public readonly namespace = 'control';

  constructor(private readonly options: ControlPlaneModuleOptions = {}) {}

  public registerHost(root: Container, _role: RuntimeRole): void {
    if (!root.hasOwn(TOKENS.AppRegistry)) {
      root.bindFactory(TOKENS.AppRegistry, (c) => {
        const config = c.get<ConfigService>(TOKENS.ConfigService);
        return new AppRegistry(config, this.options.systemDriver);
      });
    }

    if (!root.hasOwn(TOKENS.DatabaseConfigService)) {
      root.bindFactory(TOKENS.DatabaseConfigService, (c) => {
        const config = c.get<ConfigService>(TOKENS.ConfigService);
        const registry = c.get<AppRegistry>(TOKENS.AppRegistry);
        const driverRegistry = c.get<DriverRegistry>(TOKENS.DriverRegistry);
        return new DatabaseConfigService(
          config,
          this.options.systemDriver || registry.getDriver(),
          driverRegistry,
          () => c.get<ISecretVault>(TOKENS.SecretVault),
          () => c.get<ICryptoService>(TOKENS.CryptoService)
        );
      });
    }
  }
}
