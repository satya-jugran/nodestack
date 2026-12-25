import type { IOpenApiContributor } from '../../../contracts/http';
import { ControlPlaneOpenApiContributor } from './ControlPlaneOpenApiContributor';
import { IamOpenApiContributor } from './IamOpenApiContributor';
import { DatastoreOpenApiContributor } from './DatastoreOpenApiContributor';
import { MessagingOpenApiContributor } from './MessagingOpenApiContributor';
import { ObservabilityOpenApiContributor } from './ObservabilityOpenApiContributor';
import { ComputeOpenApiContributor } from './ComputeOpenApiContributor';
import { WorkflowsOpenApiContributor } from './WorkflowsOpenApiContributor';
import { SchedulerOpenApiContributor } from './SchedulerOpenApiContributor';
import { BackupOpenApiContributor } from './BackupOpenApiContributor';

export {
  ControlPlaneOpenApiContributor,
  IamOpenApiContributor,
  DatastoreOpenApiContributor,
  MessagingOpenApiContributor,
  ObservabilityOpenApiContributor,
  ComputeOpenApiContributor,
  WorkflowsOpenApiContributor,
  SchedulerOpenApiContributor,
  BackupOpenApiContributor,
};

export function createBuiltInOpenApiContributors(): IOpenApiContributor[] {
  return [
    new ControlPlaneOpenApiContributor(),
    new IamOpenApiContributor(),
    new DatastoreOpenApiContributor(),
    new MessagingOpenApiContributor(),
    new ObservabilityOpenApiContributor(),
    new ComputeOpenApiContributor(),
    new WorkflowsOpenApiContributor(),
    new SchedulerOpenApiContributor(),
    new BackupOpenApiContributor(),
  ];
}
