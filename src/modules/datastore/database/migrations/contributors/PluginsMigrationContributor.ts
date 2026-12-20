import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import { getDialectTypes } from '../MigrationHelpers';

export class PluginsMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'plugins';
  public readonly order = 80;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    const dialect = driver.dialect;
    const { pk, txt } = getDialectTypes(driver);

    await driver.exec(
      dialect.createTableIfNotExists(
        '_plugin_settings',
        `
        pluginName ${pk} PRIMARY KEY,
        settings ${txt} NOT NULL,
        updatedAt ${txt} NOT NULL
      `
      )
    );
  }
}
