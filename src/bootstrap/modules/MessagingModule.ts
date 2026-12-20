import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import type { IPubSubBus } from '../../contracts/distributed';
import type { IQueueDriverFactory, IRealtimeBroker } from '../../contracts/messaging';
import { MessagingMigrationContributor } from '../../modules/datastore/database/migrations/contributors/MessagingMigrationContributor';
import { MessagingOpenApiContributor } from '../../gateway/openapi/contributors/MessagingOpenApiContributor';
import { PubSubRealtimeBroker } from '../../modules/messaging/PubSubRealtimeBroker';
import { SqliteQueueDriverFactory } from '../../modules/messaging/SqliteQueueDriverFactory';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { EventBus } from '../../kernel/events/EventBus';
import type { RuleEngine } from '../../modules/datastore/rules/RuleEngine';
import type { SchemaService } from '../../modules/datastore/schema/SchemaService';
import type { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import type { AuthService } from '../../modules/iam/auth/AuthService';
import type { ApiKeyService } from '../../modules/iam/auth/ApiKeyService';
import type { UserService } from '../../modules/iam/auth/UserService';
import type { LogService } from '../../modules/observability/logger/LogService';
import type { FunctionService } from '../../modules/compute/functions/FunctionService';
import { RealtimeService } from '../../modules/messaging/realtime/RealtimeService';
import { WebhookService } from '../../modules/messaging/webhooks/WebhookService';
import { QueueService } from '../../modules/messaging/queue/QueueService';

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

    tenant.bindFactory(TOKENS.RealtimeBroker, (c) => {
      const hostBroker = c.getParent()?.tryGet<IRealtimeBroker>(TOKENS.RealtimeBroker);
      if (hostBroker) {
        // Non-disposing proxy so closing a single tenant never tears down the shared host broker
        const hostBrokerDelegate: IRealtimeBroker = {
          publish: (topic, message) => hostBroker.publish(topic, message),
          subscribe: (topic, handler) => hostBroker.subscribe(topic, handler),
        };
        return hostBrokerDelegate;
      }
      const pubSub = c.tryGet<IPubSubBus>(TOKENS.PubSubBus);
      return pubSub ? new PubSubRealtimeBroker(pubSub) : undefined;
    });

    tenant.bindFactory(TOKENS.RealtimeService, (c) => {
      const ruleEngine = c.get<RuleEngine>(TOKENS.RuleEngine);
      const schema = c.get<SchemaService>(TOKENS.SchemaService);
      const authz = c.get<AuthorizationService>(TOKENS.AuthorizationService);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);

      return new RealtimeService(ruleEngine, schema, authz, {
        broker: () => c.tryGet<IRealtimeBroker>(TOKENS.RealtimeBroker),
        appName: ctx.getApp().name,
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
      const config = c.get<ConfigService>(TOKENS.ConfigService);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new QueueService(
        () => {
          const factory =
            c.tryGet<IQueueDriverFactory>(TOKENS.QueueDriverFactory) ||
            new SqliteQueueDriverFactory();
          return factory.createDriver({
            tenantId: ctx.getApp().name,
            db,
            config,
          });
        },
        config,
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
