import type { IDatabaseDriver } from '../drivers/IDatabaseDriver';
import { MigrationRunner } from './MigrationRunner';

/**
 * Convenience entry point executing all built-in module migration contributors via `MigrationRunner`.
 */
export class SystemMigrations {
  public static async run(driver: IDatabaseDriver): Promise<void> {
    await MigrationRunner.runBuiltIn(driver);
  }
}
