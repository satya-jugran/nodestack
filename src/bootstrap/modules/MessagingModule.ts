import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import { MessagingMigrationContributor } from '../../database/migrations/contributors/MessagingMigrationContributor';
import { MessagingOpenApiContributor } from '../../gateway/openapi/contributors/MessagingOpenApiContributor';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { ConfigService } from '../../core/config/ConfigService';
import type { DatabaseService } from '../../database/DatabaseService';
import type { EventBus } from '../../core/events/EventBus';
import type { RuleEngine } from '../../rules/RuleEngine';
import type { SchemaService } from '../../schema/SchemaService';
import type { AuthorizationService } from '../../authz/AuthorizationService';
import type { AuthService } from '../../auth/AuthService';
import type { ApiKeyService } from '../../auth/ApiKeyService';
import type { UserService } from '../../auth/UserService';
import type { LogService } from '../../logger/LogService';
import type { FunctionService } from '../../functions/FunctionService';
import { RealtimeService } from '../../realtime/RealtimeService';
import { WebhookService } from '../../webhooks/WebhookService';
import { QueueService } from '../../queue/QueueService';
import { SqliteQueueDriver } from '../../queue/drivers/SqliteQueueDriver';

const MESSAGING_PERMISSIONS: IPermissionContributor = {
  service: 'messaging',
  getPermissionDefinitions() {
    return [
      {
        service: 'messaging',
        resourceType: 'queue',
        actions: ['send', 'read', 'delete'],
        description: 'Queue message enqueue, inspection, and management',
      },
      {
        service: 'messaging',
        resourceType: 'webhook',
        actions: ['list', 'create', 'update', 'delete'],
        description: 'Outbound webhook subscription management',
      },
    ];
  },
};

export class MessagingModule implements IServiceModule {
  public readonly name = 'messaging';
  public readonly namespace = 'messaging';

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, MESSAGING_PERMISSIONS);
    tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new MessagingMigrationContributor());
    tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new MessagingOpenApiContributor());

    tenant.bindFactory(TOKENS.RealtimeService, (c) => {
      const ruleEngine = c.get<RuleEngine>(TOKENS.RuleEngine);
      const schema = c.get<SchemaService>(TOKENS.SchemaService);
      const authz = c.get<AuthorizationService>(TOKENS.AuthorizationService);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);

      return new RealtimeService(ruleEngine, schema, authz, {
        authValidator: async (auth) => {
          if (!auth) return true;
          const apiKeys = c.get<ApiKeyService>(TOKENS.ApiKeyService);
          const users = c.get<UserService>(TOKENS.UserService);
          const authSvc = c.get<AuthService>(TOKENS.AuthService);
          const externalAuth = ctx.getExternalAuth();

          let valid = false;
          if (auth.isApiKey) {
            valid = await apiKeys.verifyClaims(auth);
          } else if (auth.authProvider === 'external_oidc') {
            if (typeof auth.exp === 'number' && Math.floor(Date.now() / 1000) >= auth.exp) {
              return false;
            }
            valid = externalAuth ? await externalAuth.revalidateClaims(auth) : false;
            if (valid && auth.id) {
              const snap = await users.getAuthSnapshot(auth.id);
              if (!snap || snap.disabled) return false;
            }
          } else {
            valid = await authSvc.verifyClaims(auth);
          }
          if (!valid) return false;

          let effectiveAuth = auth;
          if (!auth.isApiKey && auth.authProvider !== 'external_oidc' && auth.principalType === 'user' && auth.id) {
            const freshScopes = await authz.getUserPermissions(auth.id);
            auth.scopes = freshScopes;
            effectiveAuth = auth;
          }
          if (effectiveAuth.elevatedByPolicy) {
            const stillAdmin = await authz.isAppAdmin({
              ...effectiveAuth,
              isAdmin: false,
              elevatedByPolicy: false,
            });
            if (!stillAdmin) return false;
          }
          return true;
        },
      });
    });

    tenant.bindFactory(TOKENS.WebhookService, (c) => {
      return new WebhookService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<EventBus>(TOKENS.EventBus),
        {
          logService: c.get<LogService>(TOKENS.LogService),
        }
      );
    });

    tenant.bindFactory(TOKENS.QueueService, (c) => {
      const db = c.get<DatabaseService>(TOKENS.DatabaseService);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new QueueService(
        new SqliteQueueDriver(db),
        c.get<ConfigService>(TOKENS.ConfigService),
        c.get<FunctionService>(TOKENS.FunctionService),
        db,
        {
          eventBus: c.get<EventBus>(TOKENS.EventBus),
          appName: ctx.getApp().name,
          logService: c.get<LogService>(TOKENS.LogService),
          authorizationService: c.get<AuthorizationService>(TOKENS.AuthorizationService),
        }
      );
    });
  }
}
