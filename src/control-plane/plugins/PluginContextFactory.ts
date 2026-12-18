import type { RouteHandlerMethod } from 'fastify';
import type { Container } from '../../core/container/Container';
import { TOKENS, MULTI_TOKENS, ServiceIdentifier } from '../../core/container/Tokens';
import { describeIdentifier, normalizeIdentifierKey } from '../../kernel/di/Token';
import type { IPluginHost } from '../../contracts/plugins';
import type {
  HttpMethod,
  NodeStackPluginContext,
  PluginAppFacade,
  PluginEventBus,
  PluginManagerFacade,
  PluginRouteOptions,
} from '../../core/plugins/types';
import type { DatabaseService } from '../../database/DatabaseService';
import type { AppScope } from '../../apps/AppScope';
import type { DynamicRouteTable } from './DynamicRouteTable';
import { getPluginAlias } from './PluginRegistry';

const CORE_TOKEN_KEYS = new Set<symbol | string | Function>([
  ...Object.values(TOKENS).map(normalizeIdentifierKey),
  ...Object.values(MULTI_TOKENS).map(normalizeIdentifierKey),
]);

export const ALLOWED_CORE_SERVICE_TOKENS = new Set<ServiceIdentifier>([
  TOKENS.DatabaseService,
  TOKENS.SchemaService,
  TOKENS.RecordService,
  TOKENS.ConfigService,
]);

const ALLOWED_CORE_TOKEN_KEYS = new Set<symbol | string | Function>(
  Array.from(ALLOWED_CORE_SERVICE_TOKENS).map(normalizeIdentifierKey)
);

const DB_TOKEN_KEY = normalizeIdentifierKey(TOKENS.DatabaseService);
const SCHEMA_TOKEN_KEY = normalizeIdentifierKey(TOKENS.SchemaService);
const RECORD_TOKEN_KEY = normalizeIdentifierKey(TOKENS.RecordService);
const CONFIG_TOKEN_KEY = normalizeIdentifierKey(TOKENS.ConfigService);

export interface PluginContextCallbacks {
  getEffectiveConfig: (name: string, db?: DatabaseService) => Record<string, any>;
  isPluginRegistered: (pluginName: string) => boolean;
  isPluginEnabledInDb: (pluginName: string, db?: DatabaseService) => boolean;
  trackPendingInit: (promise: Promise<void>) => void;
  addPluginHookUnsubscriber: (pluginName: string, unsub: () => void) => void;
  addScopedHookUnsubscriber: (appSlug: string, pluginName: string, unsub: () => void) => void;
}

/**
 * Builds least-privilege `NodeStackPluginContext` instances for default and
 * tenant-scoped plugin execution with normalized token isolation.
 */
export class PluginContextFactory {
  constructor(
    private readonly host: IPluginHost,
    private readonly container: Container,
    private readonly routeTable: DynamicRouteTable,
    private readonly callbacks: PluginContextCallbacks
  ) {}

  public createPluginContext(pluginName: string, targetScope?: AppScope): NodeStackPluginContext {
    const isDefaultScope =
      !targetScope ||
      targetScope === this.host.defaultApp ||
      targetScope.app.name === 'default' ||
      targetScope.db === this.host.db;

    const targetDb = targetScope ? targetScope.db : this.host.db;
    const targetSchema = targetScope ? targetScope.schema : this.host.schema;
    const targetRecords = targetScope ? targetScope.records : this.host.records;
    const targetConfig = targetScope ? targetScope.config : this.host.config;
    const targetEventBus = targetScope ? targetScope.eventBus : this.host.eventBus;
    const targetLogs = targetScope ? targetScope.logs : this.host.logs;
    const pluginLogger = targetLogs?.child('plugins', `plugin:${pluginName}`);

    const pluginManagerFacade = this.createPluginManagerFacade(pluginName, isDefaultScope, targetDb);
    const appFacade: PluginAppFacade = {
      db: targetDb,
      schema: targetSchema,
      records: targetRecords,
      config: targetConfig,
      plugins: pluginManagerFacade,
    };

    const safeEventBus: PluginEventBus = {
      emit: (event: string, data?: any) => targetEventBus.emit(event, data),
      on: (event: string, handler: (data?: any) => Promise<void> | void) => targetEventBus.on(event, handler),
    };

    const normalizeSafeKey = (token: ServiceIdentifier): symbol | string | Function => {
      const key = normalizeIdentifierKey(token);
      if (typeof key !== 'symbol' && typeof key !== 'string' && typeof key !== 'function') {
        throw new Error('[PluginManager] Invalid service token identifier');
      }
      return key;
    };

    const getService = <T>(token: ServiceIdentifier<T>): T => {
      const normalizedKey = normalizeSafeKey(token);
      if (CORE_TOKEN_KEYS.has(normalizedKey)) {
        if (!ALLOWED_CORE_TOKEN_KEYS.has(normalizedKey)) {
          const tokenName = describeIdentifier(normalizedKey as ServiceIdentifier);
          throw new Error(`[PluginManager] Access to restricted service token is not permitted: ${tokenName}`);
        }
        if (normalizedKey === DB_TOKEN_KEY) return targetDb as unknown as T;
        if (normalizedKey === SCHEMA_TOKEN_KEY) return targetSchema as unknown as T;
        if (normalizedKey === RECORD_TOKEN_KEY) return targetRecords as unknown as T;
        if (normalizedKey === CONFIG_TOKEN_KEY) return targetConfig as unknown as T;
      }
      // Pass primitive normalizedKey (never raw object) to eliminate getter TOCTOU bypasses
      return this.container.get<T>(normalizedKey as ServiceIdentifier<T>);
    };

    const bindService = <T>(token: ServiceIdentifier<T>, instance: T): void => {
      const normalizedKey = normalizeSafeKey(token);
      const safeId = normalizedKey as ServiceIdentifier<T>;
      if (this.container.isLocked(safeId) || CORE_TOKEN_KEYS.has(normalizedKey)) {
        const tokenName = describeIdentifier(safeId);
        throw new Error(`[PluginManager] Cannot override core service token: ${tokenName}`);
      }
      this.container.bindInstance<T>(safeId, instance);
    };

    const authHelpers = {
      requireAdmin: () => this.host.authMiddleware.requireAdmin(),
      requireAdminOrInitial: () => this.host.authMiddleware.requireAdminOrInitialSetup(),
      requireAuth: () => this.host.authMiddleware.requireAuth(),
    };

    if (!isDefaultScope && targetScope) {
      return {
        app: appFacade,
        config: targetConfig,
        db: targetDb,
        schema: targetSchema,
        records: targetRecords,
        logger: pluginLogger,
        eventBus: safeEventBus,
        auth: authHelpers,
        router: { get: () => {}, post: () => {}, patch: () => {}, delete: () => {}, put: () => {} },
        registerRoute: () => {},
        registerAdminNav: () => {},
        registerSystemCollection: (dto) => {
          const p = targetScope.ensureInitialized().then(() => targetSchema.registerSystemCollection(dto));
          p.catch(() => {});
          this.callbacks.trackPendingInit(p);
          return p;
        },
        registerHook: (event: string, handler: any, collection?: string) => {
          const guardedHandler = async (...args: any[]) => {
            if (!this.callbacks.isPluginEnabledInDb(pluginName, targetScope.db)) return;
            return handler(...args);
          };
          const unsub = this.bindEventBusHook(targetScope.eventBus, event, guardedHandler, collection);
          this.callbacks.addScopedHookUnsubscriber(targetScope.app.name, pluginName, unsub);
        },
        getService,
        bindService: () => {},
      };
    }

    const registerRoute = (
      method: HttpMethod,
      path: string,
      handler: RouteHandlerMethod,
      options: PluginRouteOptions = {}
    ) => {
      this.routeTable.registerPluginRoute(pluginName, method, path, handler, options, () =>
        this.callbacks.isPluginRegistered(pluginName)
      );
    };

    return {
      app: appFacade,
      config: this.host.config,
      db: this.host.db,
      schema: this.host.schema,
      records: this.host.records,
      logger: pluginLogger,
      eventBus: safeEventBus,
      auth: authHelpers,
      router: {
        get: (path, handler, options) => registerRoute('GET', path, handler, options),
        post: (path, handler, options) => registerRoute('POST', path, handler, options),
        patch: (path, handler, options) => registerRoute('PATCH', path, handler, options),
        delete: (path, handler, options) => registerRoute('DELETE', path, handler, options),
        put: (path, handler, options) => registerRoute('PUT', path, handler, options),
      },
      registerRoute,
      registerHook: (event: string, handler: any, collection?: string) => {
        const guardedHandler = async (...args: any[]) => {
          if (!this.callbacks.isPluginRegistered(pluginName)) return;
          return handler(...args);
        };
        const unsub = this.bindEventBusHook(this.host.eventBus, event, guardedHandler, collection);
        this.callbacks.addPluginHookUnsubscriber(pluginName, unsub);
      },
      registerSystemCollection: (dto) => {
        const p = (this.host.defaultApp ? this.host.defaultApp.ensureInitialized() : Promise.resolve()).then(() =>
          this.host.schema.registerSystemCollection(dto)
        );
        p.catch(() => {});
        this.callbacks.trackPendingInit(p);
        return p;
      },
      registerAdminNav: (item) => {
        this.host.adminUi.registerNavItem(item);
      },
      getService,
      bindService,
    };
  }

  private createPluginManagerFacade(
    pluginName: string,
    isDefaultScope: boolean,
    targetDb: DatabaseService
  ): PluginManagerFacade {
    const allowedConfigPluginNames = new Set<string>([pluginName]);
    const alias = getPluginAlias(pluginName);
    if (alias) allowedConfigPluginNames.add(alias);

    return {
      getEffectiveConfig: (name?: string, db?: DatabaseService) => {
        const targetName = name || pluginName;
        if (!allowedConfigPluginNames.has(targetName)) {
          throw new Error(
            `[PluginManager] Unauthorized configuration access: Plugin "${pluginName}" is not permitted to access configuration for "${targetName}".`
          );
        }
        if (!isDefaultScope && db && db !== targetDb) {
          throw new Error(
            `[PluginManager] Unauthorized database access: Scoped plugins cannot query configuration outside their assigned application scope.`
          );
        }
        return this.callbacks.getEffectiveConfig(targetName, db || targetDb);
      },
    };
  }

  private bindEventBusHook(
    eventBus: any,
    event: string,
    guardedHandler: (...args: any[]) => Promise<any>,
    collection?: string
  ): () => void {
    const recordHooks = new Map<string, (a: any, b?: any) => () => void>([
      ['beforeCreate', (a, b) => eventBus.onRecordBeforeCreate(a, b)],
      ['afterCreate', (a, b) => eventBus.onRecordAfterCreate(a, b)],
      ['beforeUpdate', (a, b) => eventBus.onRecordBeforeUpdate(a, b)],
      ['afterUpdate', (a, b) => eventBus.onRecordAfterUpdate(a, b)],
      ['beforeDelete', (a, b) => eventBus.onRecordBeforeDelete(a, b)],
      ['afterDelete', (a, b) => eventBus.onRecordAfterDelete(a, b)],
    ]);

    const recordHookFn = recordHooks.get(event);
    if (recordHookFn) {
      return recordHookFn(collection ? collection : guardedHandler, collection ? guardedHandler : undefined);
    }
    if (event === 'beforeServe') return eventBus.onBeforeServe(guardedHandler);
    if (event === 'afterServe') return eventBus.onAfterServe(guardedHandler);
    return eventBus.on(event, guardedHandler);
  }
}
