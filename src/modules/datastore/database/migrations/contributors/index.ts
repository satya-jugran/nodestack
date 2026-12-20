import type { IMigrationContributor } from '../../../../../contracts/datastore';
import { DatastoreMigrationContributor } from './DatastoreMigrationContributor';
import { IamMigrationContributor } from './IamMigrationContributor';
import { ObservabilityMigrationContributor } from './ObservabilityMigrationContributor';
import { MessagingMigrationContributor } from './MessagingMigrationContributor';
import { ComputeMigrationContributor } from './ComputeMigrationContributor';
import { WorkflowsMigrationContributor } from './WorkflowsMigrationContributor';
import { SchedulerMigrationContributor } from './SchedulerMigrationContributor';
import { PluginsMigrationContributor } from './PluginsMigrationContributor';

export {
  DatastoreMigrationContributor,
  IamMigrationContributor,
  ObservabilityMigrationContributor,
  MessagingMigrationContributor,
  ComputeMigrationContributor,
  WorkflowsMigrationContributor,
  SchedulerMigrationContributor,
  PluginsMigrationContributor,
};

export function createBuiltInMigrationContributors(): IMigrationContributor[] {
  return [
    new DatastoreMigrationContributor(),
    new IamMigrationContributor(),
    new ObservabilityMigrationContributor(),
    new MessagingMigrationContributor(),
    new ComputeMigrationContributor(),
    new WorkflowsMigrationContributor(),
    new SchedulerMigrationContributor(),
    new PluginsMigrationContributor(),
  ];
}
