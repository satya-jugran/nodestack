import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import type { ILeaseManager } from '../../contracts/distributed';
import type { ICronTargetExecutor } from '../../contracts/scheduler';
import { SchedulerMigrationContributor } from '../../modules/datastore/database/migrations/contributors/SchedulerMigrationContributor';
import { SchedulerOpenApiContributor } from '../../gateway/openapi/contributors/SchedulerOpenApiContributor';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { EventBus } from '../../kernel/events/EventBus';
import type { FunctionService } from '../../modules/compute/functions/FunctionService';
import type { FlowService } from '../../modules/workflows/flows/FlowService';
import type { QueueService } from '../../modules/messaging/queue/QueueService';
import type { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import type { LogService } from '../../modules/observability/logger/LogService';
import { CronService } from '../../modules/scheduler/cron/CronService';

const SCHEDULER_PERMISSIONS: IPermissionContributor = {
  service: 'scheduler',
  getPermissionDefinitions() {
    return [
      {
        service: 'scheduler',
        resourceType: 'cron',
        actions: ['read', 'trigger'],
        description: 'Cron schedule inspection and manual trigger',
      },
    ];
  },
};

export class SchedulerModule implements IServiceModule {
  public readonly name = 'scheduler';
  public readonly namespace = 'scheduler';

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, SCHEDULER_PERMISSIONS);
    tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new SchedulerMigrationContributor());
    tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new SchedulerOpenApiContributor());

    tenant.bindFactory(TOKENS.CronService, (c) => {
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new CronService(c.get<DatabaseService>(TOKENS.DatabaseService), {
        config: c.get<ConfigService>(TOKENS.ConfigService),
        eventBus: c.get<EventBus>(TOKENS.EventBus),
        functionService: c.get<FunctionService>(TOKENS.FunctionService),
        flowService: c.get<FlowService>(TOKENS.FlowService),
        queueService: c.tryGet<QueueService>(TOKENS.QueueService),
        backupService: c.tryGet(TOKENS.BackupService),
        backupQueueWorker: c.tryGet(TOKENS.BackupQueueWorker),
        authorizationService: c.get<AuthorizationService>(TOKENS.AuthorizationService),
        logService: c.get<LogService>(TOKENS.LogService),
        leaseManager: c.tryGet<ILeaseManager>(TOKENS.LeaseManager),
        customExecutors: () => c.getAll<ICronTargetExecutor>(MULTI_TOKENS.CronTargetExecutor),
        appName: ctx.getApp().name,
        isProduction: ctx.isProduction,
      });
    });
  }
}
