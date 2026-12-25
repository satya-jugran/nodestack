import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { MULTI_TOKENS, TOKENS } from '../../kernel/di/Tokens';
import type { IPermissionContributor } from '../../contracts/iam';
import type { IOpenApiContributor } from '../../contracts/http';
import type {
  IObjectStorageDriver,
  IObjectStorageDriverFactory,
} from '../../contracts/storage';
import type { IQuotaEnforcer } from '../../contracts/quotas';
import type { IEventRouter } from '../../contracts/distributed';
import { LocalFsStorageDriver } from '../../modules/storage/drivers/LocalFsStorageDriver';
import { DatastoreMigrationContributor } from '../../modules/datastore/database/migrations/contributors/DatastoreMigrationContributor';
import { BackupMigrationContributor } from '../../modules/datastore/database/migrations/contributors/BackupMigrationContributor';
import { DatastoreOpenApiContributor } from '../../gateway/openapi/contributors/DatastoreOpenApiContributor';
import type { TenantRuntimeContext } from '../../control-plane/tenants/TenantContext';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { EventBus } from '../../kernel/events/EventBus';
import type { MaintenanceGate } from '../../kernel/maintenance/MaintenanceGate';
import type { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import type { RealtimeService } from '../../modules/messaging/realtime/RealtimeService';
import { FtsService } from '../../modules/datastore/records/FtsService';
import { SchemaService } from '../../modules/datastore/schema/SchemaService';
import { TypeGenerator } from '../../modules/datastore/schema/TypeGenerator';
import { OpenApiGenerator } from '../../modules/datastore/schema/OpenApiGenerator';
import { RuleEngine } from '../../modules/datastore/rules/RuleEngine';
import { FileStorageService } from '../../modules/storage/files/FileStorageService';
import { RecordService } from '../../modules/datastore/records/RecordService';
import { MockDataService } from '../../modules/datastore/records/MockDataService';
import { SnapshotService } from '../../modules/datastore/snapshots/SnapshotService';

const DATASTORE_PERMISSIONS: IPermissionContributor = {
  service: 'datastore',
  getPermissionDefinitions() {
    return [
      {
        service: 'datastore',
        resourceType: 'collection',
        actions: ['list', 'view', 'create', 'update', 'delete', 'export', 'import'],
        description: 'Collection record CRUD and import/export operations',
      },
    ];
  },
};

const STORAGE_PERMISSIONS: IPermissionContributor = {
  service: 'storage',
  getPermissionDefinitions() {
    return [
      {
        service: 'storage',
        resourceType: 'bucket',
        actions: ['read', 'write', 'delete'],
        description: 'Object storage read/write/delete operations',
      },
    ];
  },
};

export class DatastoreModule implements IServiceModule {
  public readonly name = 'datastore';
  public readonly namespace = 'datastore';

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, DATASTORE_PERMISSIONS);
    tenant.bindMultiInstance(MULTI_TOKENS.PermissionContributor, STORAGE_PERMISSIONS);
    tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new DatastoreMigrationContributor());
    tenant.bindMultiInstance(MULTI_TOKENS.MigrationContributor, new BackupMigrationContributor());
    tenant.bindMultiInstance(MULTI_TOKENS.OpenApiContributor, new DatastoreOpenApiContributor());

    tenant.bindFactory(TOKENS.FtsService, (c) => {
      const db = c.get<DatabaseService>(TOKENS.DatabaseService);
      return new FtsService(db);
    });

    tenant.bindFactory(TOKENS.RuleEngine, () => new RuleEngine());

    tenant.bindFactory(TOKENS.SchemaService, (c) => {
      const db = c.get<DatabaseService>(TOKENS.DatabaseService);
      const fts = c.get<FtsService>(TOKENS.FtsService);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new SchemaService(db, fts, ctx.getApp().name, {
        isProduction: ctx.isProduction,
        policyLifecycleHooks: {
          onCollectionDeleted: (name) =>
            c.get<AuthorizationService>(TOKENS.AuthorizationService).deleteResourceAccess('collection', name),
          onCollectionRenamed: (oldName, newName) =>
            c.get<AuthorizationService>(TOKENS.AuthorizationService).renameResourceAccess('collection', oldName, newName),
          onCollectionRlsChanged: (name, rlsEnabled) =>
            c.get<AuthorizationService>(TOKENS.AuthorizationService).syncCollectionRlsState(name, rlsEnabled),
        },
      });
    });

    tenant.bindFactory(TOKENS.ObjectStorageDriver, (c) => {
      const hostDriver = c.getParent()?.tryGet<IObjectStorageDriver>(TOKENS.ObjectStorageDriver);
      if (hostDriver) {
        // Non-disposing proxy so closing a single tenant never disposes a shared host storage driver
        const hostDriverDelegate: IObjectStorageDriver = {
          get name() {
            return hostDriver.name;
          },
          putObject: (key, body, options) => hostDriver.putObject(key, body, options),
          getObject: (key) => hostDriver.getObject(key),
          headObject: (key) => hostDriver.headObject(key),
          deleteObject: (key) => hostDriver.deleteObject(key),
          deletePrefix: (prefix) => hostDriver.deletePrefix(prefix),
          listObjects: (prefix) => hostDriver.listObjects(prefix),
          ...(typeof hostDriver.getPresignedUrl === 'function'
            ? { getPresignedUrl: (key, options) => hostDriver.getPresignedUrl!(key, options) }
            : {}),
          ...(typeof hostDriver.resolveLocalFilePath === 'function'
            ? { resolveLocalFilePath: (key) => hostDriver.resolveLocalFilePath!(key) }
            : {}),
        };
        return hostDriverDelegate;
      }
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      const factory = c.tryGet<IObjectStorageDriverFactory>(TOKENS.ObjectStorageDriverFactory);
      if (factory) {
        return factory.createDriver({
          tenantId: ctx.getApp().name,
          storageDir: ctx.appStorageDir,
        });
      }
      return new LocalFsStorageDriver(ctx.appStorageDir);
    });

    tenant.bindFactory(TOKENS.FileStorageService, (c) => {
      const config = c.get<ConfigService>(TOKENS.ConfigService);
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new FileStorageService(config, ctx.appStorageDir, {
        driver: () => c.get<IObjectStorageDriver>(TOKENS.ObjectStorageDriver),
        tenantId: ctx.getApp().name,
        getRegion: () => ctx.getApp().region || 'local',
        quotaEnforcer: c.tryGet<IQuotaEnforcer>(TOKENS.QuotaEnforcer),
        eventRouter: c.tryGet<IEventRouter>(TOKENS.EventRouter),
      });
    });

    tenant.bindFactory(TOKENS.TypeGenerator, (c) => {
      return new TypeGenerator(c.get<SchemaService>(TOKENS.SchemaService));
    });

    tenant.bindFactory(TOKENS.OpenApiGenerator, (c) => {
      const schema = c.get<SchemaService>(TOKENS.SchemaService);
      const config = c.get<ConfigService>(TOKENS.ConfigService);
      const app = c.get<TenantRuntimeContext>(TOKENS.TenantContext).getApp();
      const openApiTitle =
        app.name === 'default'
          ? `${config?.appName || 'NodeStack'} API`
          : `${app.displayName || app.name} API`;
      return new OpenApiGenerator(
        schema,
        {
          title: openApiTitle,
          appName: app.name,
          appDisplayName: app.displayName || app.name,
        },
        () => c.getAll<IOpenApiContributor>(MULTI_TOKENS.OpenApiContributor)
      );
    });

    tenant.bindFactory(TOKENS.RecordService, (c) => {
      return new RecordService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<SchemaService>(TOKENS.SchemaService),
        c.get<RuleEngine>(TOKENS.RuleEngine),
        c.get<EventBus>(TOKENS.EventBus),
        c.get<RealtimeService>(TOKENS.RealtimeService),
        c.get<FileStorageService>(TOKENS.FileStorageService),
        c.get<FtsService>(TOKENS.FtsService),
        c.get<AuthorizationService>(TOKENS.AuthorizationService)
      );
    });

    tenant.bindFactory(TOKENS.MockDataService, (c) => {
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new MockDataService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<SchemaService>(TOKENS.SchemaService),
        c.get<FileStorageService>(TOKENS.FileStorageService),
        c.get<EventBus>(TOKENS.EventBus),
        c.get<RealtimeService>(TOKENS.RealtimeService),
        { isProduction: ctx.isProduction }
      );
    });

    tenant.bindFactory(TOKENS.SnapshotService, (c) => {
      const ctx = c.get<TenantRuntimeContext>(TOKENS.TenantContext);
      return new SnapshotService(
        c.get<ConfigService>(TOKENS.ConfigService),
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<SchemaService>(TOKENS.SchemaService),
        c.get<FileStorageService>(TOKENS.FileStorageService),
        c.get<EventBus>(TOKENS.EventBus),
        c.get<RealtimeService>(TOKENS.RealtimeService),
        c.get<MaintenanceGate>(TOKENS.MaintenanceGate),
        {
          dbPath: ctx.appDbPath,
          storageDir: ctx.appStorageDir,
          snapshotsDir: ctx.appSnapshotDir,
        }
      );
    });
  }
}
