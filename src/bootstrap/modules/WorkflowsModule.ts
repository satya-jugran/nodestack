import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import type { ILeaseManager, IPubSubBus } from '../../contracts/distributed';
import { WorkflowsMigrationContributor } from '../../modules/datastore/database/migrations/contributors/WorkflowsMigrationContributor';
import { WorkflowsOpenApiContributor } from '../../gateway/openapi/contributors/WorkflowsOpenApiContributor';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { EventBus } from '../../kernel/events/EventBus';
import type { FunctionService } from '../../modules/compute/functions/FunctionService';
import type { QueueService } from '../../modules/messaging/queue/QueueService';
import type { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import type { LogService } from '../../modules/observability/logger/LogService';
import { FlowService } from '../../modules/workflows/flows/FlowService';

const WORKFLOWS_PERMISSIONS: IPermissionContributor = {
  service: 'workflows',
  getPermissionDefinitions() {
    return [
      {
        service: 'workflows',
        resourceType: 'flow',
        actions: ['execute'],
        description: 'State-machine workflow execution',
      },
    ];
  },
};

export class WorkflowsModule implements IServiceModule {
  public readonly name = 'workflows';
  public readonly namespace = 'workflows';

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, WORKFLOWS_PERMISSIONS);
    tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new WorkflowsMigrationContributor());
    tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new WorkflowsOpenApiContributor());

    tenant.bindFactory(TOKENS.FlowService, (c) => {
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      const app = ctx.getApp();
      return new FlowService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<FunctionService>(TOKENS.FunctionService),
        c.get<EventBus>(TOKENS.EventBus),
        { id: app.id, name: app.name, displayName: app.displayName },
        {
          queueService: c.get<QueueService>(TOKENS.QueueService),
          leaseManager: c.tryGet<ILeaseManager>(TOKENS.LeaseManager),
          pubSub: c.tryGet<IPubSubBus>(TOKENS.PubSubBus),
          authorizationService: c.get<AuthorizationService>(TOKENS.AuthorizationService),
          logService: c.get<LogService>(TOKENS.LogService),
          isProduction: ctx.isProduction,
          resolveCronService: () => c.tryGet(TOKENS.CronService),
        }
      );
    });
  }
}
