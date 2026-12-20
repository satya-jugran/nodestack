import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import type { IQuotaEnforcer } from '../../contracts/quotas';
import { ComputeMigrationContributor } from '../../modules/datastore/database/migrations/contributors/ComputeMigrationContributor';
import { ComputeOpenApiContributor } from '../../gateway/openapi/contributors/ComputeOpenApiContributor';
import type { IQueueClient } from '../../contracts/messaging';
import type { IWorkflowLauncher } from '../../contracts/workflows';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { SchemaService } from '../../modules/datastore/schema/SchemaService';
import type { RecordService } from '../../modules/datastore/records/RecordService';
import type { RuleEngine } from '../../modules/datastore/rules/RuleEngine';
import type { EventBus } from '../../kernel/events/EventBus';
import type { AuthService } from '../../modules/iam/auth/AuthService';
import type { ApiKeyService } from '../../modules/iam/auth/ApiKeyService';
import type { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import type { LogService } from '../../modules/observability/logger/LogService';
import { FunctionService } from '../../modules/compute/functions/FunctionService';

const COMPUTE_PERMISSIONS: IPermissionContributor = {
  service: 'compute',
  getPermissionDefinitions() {
    return [
      {
        service: 'compute',
        resourceType: 'function',
        actions: ['invoke'],
        description: 'Serverless function invocation',
      },
    ];
  },
};

export class ComputeModule implements IServiceModule {
  public readonly name = 'compute';
  public readonly namespace = 'compute';

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, COMPUTE_PERMISSIONS);
    tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new ComputeMigrationContributor());
    tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new ComputeOpenApiContributor());

    tenant.bindFactory(TOKENS.FunctionService, (c) => {
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      const app = ctx.getApp();
      return new FunctionService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<SchemaService>(TOKENS.SchemaService),
        c.get<RecordService>(TOKENS.RecordService),
        c.get<RuleEngine>(TOKENS.RuleEngine),
        c.get<EventBus>(TOKENS.EventBus),
        { id: app.id, name: app.name, displayName: app.displayName },
        {
          authService: c.get<AuthService>(TOKENS.AuthService),
          apiKeyService: c.get<ApiKeyService>(TOKENS.ApiKeyService),
          authorizationService: c.get<AuthorizationService>(TOKENS.AuthorizationService),
          quotaEnforcer: c.tryGet<IQuotaEnforcer>(TOKENS.QuotaEnforcer),
          logService: c.get<LogService>(TOKENS.LogService),
          isProduction: ctx.isProduction,
          resolveQueueService: () => c.tryGet<IQueueClient>(TOKENS.QueueService),
          resolveFlowService: () => c.tryGet<IWorkflowLauncher>(TOKENS.FlowService),
          resolveCronService: () => c.tryGet(TOKENS.CronService),
        }
      );
    });
  }
}
