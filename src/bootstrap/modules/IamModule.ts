import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import { IamMigrationContributor } from '../../modules/datastore/database/migrations/contributors/IamMigrationContributor';
import { IamOpenApiContributor } from '../../gateway/openapi/contributors/IamOpenApiContributor';
import type { ICacheStore, IPubSubBus } from '../../contracts/distributed';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { EventBus } from '../../kernel/events/EventBus';
import type { AppRegistry } from '../../control-plane/tenants/AppRegistry';
import type { SchemaService } from '../../modules/datastore/schema/SchemaService';
import type { RuleEngine } from '../../modules/datastore/rules/RuleEngine';
import type { FileStorageService } from '../../modules/storage/files/FileStorageService';
import type { RealtimeService } from '../../modules/messaging/realtime/RealtimeService';
import type { LogService } from '../../modules/observability/logger/LogService';
import { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import { AuthService } from '../../modules/iam/auth/AuthService';
import { UserService } from '../../modules/iam/auth/UserService';
import { IdentityService } from '../../modules/iam/auth/IdentityService';
import { ApiKeyService } from '../../modules/iam/auth/ApiKeyService';
import { PermissionCatalogRegistry } from '../../modules/iam/PermissionCatalogRegistry';
import { PolicyEvaluator } from '../../modules/iam/PolicyEvaluator';

const IAM_PERMISSIONS: IPermissionContributor = {
  service: 'iam',
  getPermissionDefinitions() {
    return [
      {
        service: 'iam',
        resourceType: 'app',
        actions: ['admin'],
        description: 'Tenant-scoped administrative access',
      },
      {
        service: 'iam',
        resourceType: 'role',
        actions: ['list', 'view', 'create', 'update', 'delete'],
        description: 'Role and policy management operations',
      },
      {
        service: 'iam',
        resourceType: 'user',
        actions: ['list', 'view', 'create', 'update', 'delete'],
        description: 'Directory user management operations',
      },
    ];
  },
};

export class IamModule implements IServiceModule {
  public readonly name = 'iam';
  public readonly namespace = 'iam';

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, IAM_PERMISSIONS);
    tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new IamMigrationContributor());
    tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new IamOpenApiContributor());

    tenant.bindFactory(TOKENS.PermissionCatalogRegistry, (c) => {
      const contributors = c.getAll<IPermissionContributor>(MULTI_TOKENS.PermissionContributor);
      return new PermissionCatalogRegistry(contributors);
    });

    tenant.bindFactory(TOKENS.AuthorizationService, (c) => {
      const db = c.get<DatabaseService>(TOKENS.DatabaseService);
      const schema = c.get<SchemaService>(TOKENS.SchemaService);
      const ruleEngine = c.get<RuleEngine>(TOKENS.RuleEngine);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      const app = ctx.getApp();
      const cache = c.tryGet<ICacheStore>(TOKENS.CacheStore);
      const pubSub = c.tryGet<IPubSubBus>(TOKENS.PubSubBus);
      const permissionCatalog = c.get<PermissionCatalogRegistry>(TOKENS.PermissionCatalogRegistry);

      return new AuthorizationService(db, schema, ruleEngine, app.name, {
        region: app.region,
        getRegion: () => ctx.getApp().region,
        cache,
        pubSub,
        policyEvaluator: new PolicyEvaluator(),
        permissionCatalog,
        onChange: () => {
          c.tryGet<AuthService>(TOKENS.AuthService)?.invalidateTokenCache();
          c.tryGet<UserService>(TOKENS.UserService)?.invalidateCache();
          c.tryGet<ApiKeyService>(TOKENS.ApiKeyService)?.clearCache();
        },
      });
    });

    tenant.bindFactory(TOKENS.PolicyEvaluator, (c) => {
      return c.get<AuthorizationService>(TOKENS.AuthorizationService);
    });

    tenant.bindFactory(TOKENS.UserService, (c) => {
      const db = c.get<DatabaseService>(TOKENS.DatabaseService);
      const schema = c.get<SchemaService>(TOKENS.SchemaService);
      const authz = c.get<AuthorizationService>(TOKENS.AuthorizationService);
      const files = c.get<FileStorageService>(TOKENS.FileStorageService);
      const realtime = c.tryGet<RealtimeService>(TOKENS.RealtimeService);
      return new UserService(db, schema, authz, files, realtime);
    });

    tenant.bindFactory(TOKENS.IdentityService, (c) => {
      return new IdentityService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<UserService>(TOKENS.UserService),
        c.get<AuthorizationService>(TOKENS.AuthorizationService)
      );
    });

    tenant.bindFactory(TOKENS.ApiKeyService, (c) => {
      return new ApiKeyService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<ConfigService>(TOKENS.ConfigService),
        {
          authorizationService: c.get<AuthorizationService>(TOKENS.AuthorizationService),
          realtimeService: c.tryGet<RealtimeService>(TOKENS.RealtimeService),
        }
      );
    });

    tenant.bindFactory(TOKENS.AuthService, (c) => {
      const db = c.get<DatabaseService>(TOKENS.DatabaseService);
      const config = c.get<ConfigService>(TOKENS.ConfigService);
      const users = c.get<UserService>(TOKENS.UserService);
      const identities = c.get<IdentityService>(TOKENS.IdentityService);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      const app = ctx.getApp();
      const registry = ctx.isControlPlane ? c.tryGet<AppRegistry>(TOKENS.AppRegistry) : undefined;
      const eventBus = c.get<EventBus>(TOKENS.EventBus);
      const realtime = c.tryGet<RealtimeService>(TOKENS.RealtimeService);
      const authz = c.get<AuthorizationService>(TOKENS.AuthorizationService);
      const logs = c.tryGet<LogService>(TOKENS.LogService);
      const cache = c.tryGet<ICacheStore>(TOKENS.CacheStore);
      const pubSub = c.tryGet<IPubSubBus>(TOKENS.PubSubBus);

      return new AuthService(
        db,
        config,
        users,
        identities,
        registry,
        undefined,
        eventBus,
        realtime,
        {
          appId: app.id,
          appName: app.name,
          isControlPlane: ctx.isControlPlane,
          authzService: authz,
          logService: logs,
          cache,
          pubSub,
        }
      );
    });
  }
}
