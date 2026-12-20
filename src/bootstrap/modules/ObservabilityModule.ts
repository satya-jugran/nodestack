import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import { ObservabilityMigrationContributor } from '../../modules/datastore/database/migrations/contributors/ObservabilityMigrationContributor';
import { ObservabilityOpenApiContributor } from '../../gateway/openapi/contributors/ObservabilityOpenApiContributor';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { SchemaService } from '../../modules/datastore/schema/SchemaService';
import type { RealtimeService } from '../../modules/messaging/realtime/RealtimeService';
import { LogService } from '../../modules/observability/logger/LogService';
import { AuditLogService } from '../../modules/observability/audit/AuditLogService';
import { AnalyticsService } from '../../modules/observability/analytics/AnalyticsService';

const OBSERVABILITY_PERMISSIONS: IPermissionContributor = {
  service: 'observability',
  getPermissionDefinitions() {
    return [
      {
        service: 'observability',
        resourceType: 'logs',
        actions: ['read', 'delete'],
        description: 'Application log inspection and retention management',
      },
      {
        service: 'observability',
        resourceType: 'audit',
        actions: ['read'],
        description: 'Read-only audit trail inspection',
      },
    ];
  },
};

export class ObservabilityModule implements IServiceModule {
  public readonly name = 'observability';
  public readonly namespace = 'observability';

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, OBSERVABILITY_PERMISSIONS);
    tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new ObservabilityMigrationContributor());
    tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new ObservabilityOpenApiContributor());

    tenant.bindFactory(TOKENS.LogService, (c) => {
      const db = c.get<DatabaseService>(TOKENS.DatabaseService);
      const config = c.get<ConfigService>(TOKENS.ConfigService);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new LogService(db, {
        config,
        appName: ctx.getApp().name,
        enableAutoRetention: true,
      });
    });

    tenant.bindFactory(TOKENS.AuditLogService, (c) => {
      return new AuditLogService(c.get<DatabaseService>(TOKENS.DatabaseService));
    });

    tenant.bindFactory(TOKENS.AnalyticsService, (c) => {
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new AnalyticsService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<ConfigService>(TOKENS.ConfigService),
        c.get<SchemaService>(TOKENS.SchemaService),
        c.get<RealtimeService>(TOKENS.RealtimeService),
        {
          dbPath: ctx.appDbPath,
          logService: c.get<LogService>(TOKENS.LogService),
        }
      );
    });
  }
}
