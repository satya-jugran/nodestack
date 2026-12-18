import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import type { ILeaseManager } from '../../contracts/distributed';
import type { ICronTargetExecutor } from '../../contracts/scheduler';
import { SchedulerMigrationContributor } from '../../database/migrations/contributors/SchedulerMigrationContributor';
import { SchedulerOpenApiContributor } from '../../gateway/openapi/contributors/SchedulerOpenApiContributor';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { ConfigService } from '../../core/config/ConfigService';
import type { DatabaseService } from '../../database/DatabaseService';
import type { EventBus } from '../../core/events/EventBus';
import type { FunctionService } from '../../functions/FunctionService';
import type { FlowService } from '../../flows/FlowService';
import type { SnapshotService } from '../../snapshots/SnapshotService';
import type { AuthorizationService } from '../../authz/AuthorizationService';
import type { LogService } from '../../logger/LogService';
import { CronService } from '../../cron/CronService';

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
        snapshotService: c.get<SnapshotService>(TOKENS.SnapshotService),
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
