import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { DatastoreModule } from './DatastoreModule';
import { IamModule } from './IamModule';
import { ObservabilityModule } from './ObservabilityModule';
import { MessagingModule } from './MessagingModule';
import { ComputeModule } from './ComputeModule';
import { WorkflowsModule } from './WorkflowsModule';
import { SchedulerModule } from './SchedulerModule';
import { TemplatesModule } from './TemplatesModule';

/**
 * Returns the built-in tenant data-plane `IServiceModule`s in deterministic registration order.
 * Kept separate from ControlPlaneModule to maintain a strict acyclic module graph.
 */
export function createBuiltInTenantModules(): IServiceModule[] {
  return [
    new DatastoreModule(),
    new IamModule(),
    new ObservabilityModule(),
    new MessagingModule(),
    new ComputeModule(),
    new WorkflowsModule(),
    new SchedulerModule(),
    new TemplatesModule(),
  ];
}
