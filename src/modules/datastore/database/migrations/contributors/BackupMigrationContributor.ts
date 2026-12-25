import type { IMigrationContributor } from '../../../../../contracts/datastore';
import type { IDatabaseDriver } from '../../drivers/IDatabaseDriver';
import { BackupJournalManager } from '../../../../backups/BackupJournalManager';

/**
 * Installs the transaction-safe `_backup_journal` table and per-dialect CDC triggers
 * across all tracked tenant system and dynamic collection tables.
 *
 * Runs at `order = 95` (after all other module tables exist).
 */
export class BackupMigrationContributor implements IMigrationContributor {
  public readonly moduleName = 'backups';
  public readonly order = 95;

  public async migrate(driver: IDatabaseDriver): Promise<void> {
    try {
      await BackupJournalManager.ensureTenantJournal(driver);
    } catch (err: any) {
      if (BackupJournalManager.isEmulatedSqliteDialectSyntaxError(driver, err)) {
        return;
      }
      throw err;
    }
  }
}
