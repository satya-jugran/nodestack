import { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import findMyWay from 'find-my-way';
import { Container } from '../container/Container';
import { TOKENS, MULTI_TOKENS, ServiceIdentifier } from '../container/Tokens';
import { describeIdentifier, normalizeIdentifierKey } from '../../kernel/di/Token';
import { AppError, NotFoundError } from '../errors/AppError';
import {
  INodeStackPlugin,
  NodeStackPlugin,
  NodeStackPluginContext,
  PluginAppFacade,
  PluginManagerFacade,
  PluginEventBus,
  PluginMetadata,
  RegisteredPluginRecord,
  HttpMethod,
  PluginRouteOptions,
  PluginConfigResult,
  ResolvedPluginConfigField,
  PluginConfigSource,
  AdminNavItem,
} from './types';
import type { IPluginHost } from '../../contracts/plugins';
import { DatabaseService } from '../../database/DatabaseService';
import { AppScope } from '../../apps/AppScope';
import { stripePlugin } from '../../plugins/stripe';
import { s3StoragePlugin } from '../../plugins/s3';
import { resendPlugin } from '../../plugins/resend';
import { webhookPlugin } from '../../plugins/webhooks';
import { chatNotificationsPlugin } from '../../plugins/chat-notifications';
import { algoliaPlugin } from '../../plugins/algolia';

export interface OfficialPluginMetadata {
  id: string;
  name: string;
  packageName: string;
  title: string;
  category: string;
  description: string;
  icon: string;
  badge: string;
  isInstalled: boolean;
  hasConfig: boolean;
  collections: string[];
}

export interface OfficialPluginDef {
  id: string;
  name: string;
  packageName: string;
  title: string;
  category: string;
  description: string;
  icon: string;
  badge: string;
  collections: string[];
  factory: () => INodeStackPlugin;
}

export const OFFICIAL_PLUGINS: OfficialPluginDef[] = [
  {
    id: 'stripe',
    name: 'stripe',
    packageName: '@nodestackapp/plugin-stripe',
    title: 'Stripe Payments',
    category: 'Payments & Checkout',
    description: 'Process checkout sessions, customer billing portals, and verify webhook signatures with audit logs.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="4" width="22" height="16" rx="2" ry="2"/><line x1="1" y1="10" x2="23" y2="10"/></svg>`,
    badge: 'PAYMENTS',
    collections: ['_stripe_payments'],
    factory: () => stripePlugin(),
  },
  {
    id: 's3-storage',
    name: 's3-storage',
    packageName: '@nodestackapp/plugin-s3',
    title: 'S3 Cloud Storage',
    category: 'Object Storage & CDN',
    description: 'AWS S3, MinIO, and Cloudflare R2 object storage with SigV4 presigned upload URLs and file tracking.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`,
    badge: 'STORAGE',
    collections: ['_s3_uploads'],
    factory: () => s3StoragePlugin(),
  },
  {
    id: 'resend',
    name: 'resend',
    packageName: '@nodestackapp/plugin-resend',
    title: 'Resend Transactional Email',
    category: 'Communications',
    description: 'Transactional email delivery via Resend API with safe dry-run mode and delivery logs in SQLite.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`,
    badge: 'EMAIL',
    collections: ['_email_logs'],
    factory: () => resendPlugin(),
  },
  {
    id: 'chat-notifications',
    name: 'chat-notifications',
    packageName: '@nodestackapp/plugin-chat-notifications',
    title: 'Chat Notifications (Discord & Slack)',
    category: 'Automation & Alerts',
    description: 'Real-time outbound notifications to Discord and Slack channels on database mutations with payload logs.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
    badge: 'CHAT',
    collections: ['_chat_notification_logs'],
    factory: () => chatNotificationsPlugin(),
  },
  {
    id: 'algolia',
    name: 'algolia',
    packageName: '@nodestackapp/plugin-algolia',
    title: 'Algolia Search Sync',
    category: 'Search & Discovery',
    description: 'Realtime search indexing on record mutations, background sync queues, and batch re-indexing.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
    badge: 'SEARCH',
    collections: ['_algolia_sync_queue'],
    factory: () => algoliaPlugin(),
  },
];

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

export class PluginManager {
  private plugins = new Map<string, RegisteredPluginRecord>();
  private pendingInits: Promise<void>[] = [];
  private deferredInitTasks: Array<() => Promise<void>> = [];
  private anonymousCounter = 1;
  private registeredFunctions = new Set<Function>();
  private dynamicRouter = findMyWay({ defaultRoute: (_req: any, res: any) => res.end() });
  private dynamicRoutesMap = new Map<
    string,
    { method: string; path: string; handler: RouteHandlerMethod; preHandler?: any; pluginName?: string }
  >();
  private pluginHookUnsubscribers = new Map<string, Array<() => void>>();
  private scopedHookUnsubscribers = new Map<string, Array<() => void>>();
  private scopedPlugins = new Map<string, { plugin: INodeStackPlugin; context: NodeStackPluginContext }>();
  private provisionedScopes = new Map<string, Promise<void>>();
  private scopeProvisionPromises = new WeakMap<AppScope, Promise<void>>();
  private runtimeLoadedOfficialPlugins = new Set<string>();
  private settingsCache = new Map<string, Record<string, any>>();
  private enabledPluginsCache = new Map<string, boolean>();
  private loadedSettingsDbs = new Set<string>();
  private initialized = false;

  private getDbKey(db?: DatabaseService): string {
    const targetDb = db || this.app.db;
    return (targetDb as any)?.customDbPath || (targetDb as any)?.config?.dbPath || 'root';
  }

  private updateMemorySettings(db: DatabaseService | undefined, pluginName: string, settings: Record<string, any>): void {
    const dbKey = this.getDbKey(db);
    this.settingsCache.set(`${dbKey}:${pluginName}`, settings);
    if (settings && settings._enabled !== undefined) {
      this.enabledPluginsCache.set(`${dbKey}:${pluginName}`, Boolean(settings._enabled));
    }
  }

  constructor(
    private readonly app: IPluginHost,
    private readonly container: Container
  ) {
    this.registerConfigRoutes();

    if (this.app.adminUi && typeof (this.app.adminUi as any).setCatalogGetter === 'function') {
      (this.app.adminUi as any).setCatalogGetter((db?: DatabaseService) => this.getOfficialCatalog(db));
    }

    if (this.app.adminUi && typeof (this.app.adminUi as any).setNavItemsGetter === 'function') {
      (this.app.adminUi as any).setNavItemsGetter((db?: DatabaseService) => this.getScopedNavItems(db));
    }

    if (this.app.server && typeof (this.app.server as any).setDynamicRouteHandler === 'function') {
      (this.app.server as any).setDynamicRouteHandler((req: FastifyRequest, reply: FastifyReply) =>
        this.handleDynamicRoute(req, reply)
      );
    }

    if (this.app.server && typeof (this.app.server as any).setDynamicRouteMatcher === 'function') {
      (this.app.server as any).setDynamicRouteMatcher((method: string, path: string) =>
        this.findDynamicRoute(method, path)
      );
    }

    if (this.app.apps && typeof (this.app.apps as any).onScopeInit === 'function') {
      (this.app.apps as any).onScopeInit(async (scope: AppScope) => {
        await this.provisionScope(scope);
        if (typeof (scope as any).onClose === 'function') {
          (scope as any).onClose(() => {
            this.scopeProvisionPromises.delete(scope);
            this.disposeScope(scope.app.name);
          });
        }
      });
    }
  }

  /**
   * Explicitly initialize plugin persistence and load auto-enabled plugins asynchronously.
   * Must be invoked after core service tokens are locked and databases are initialized.
   */
  public async init(): Promise<void> {
    if (this.initialized) {
      await this.ensureInitialized();
      return;
    }
    this.initialized = true;
    await this.loadAutoEnabledPlugins();
    await this.ensureInitialized();
  }

  /**
   * Build a secure, restricted PluginContext API for plugin lifecycle execution.
   * In accordance with the Principle of Least Privilege:
   * - No raw DI Container access
   * - No raw Fastify instance access (router.raw removed)
   * - No internal core DI tokens leaked
   * - No raw admin UI engine leaked
   * - Safe application facade (records, db, schema, config, etc.) without host lifecycle (stop, start, maintenanceGate)
   * - Safe EventBus without destructive clear()
   * - Read-only getService() and custom plugin bindService() (core tokens sealed)
   */
  public createPluginContext(pluginName: string, targetScope?: AppScope): NodeStackPluginContext {
    const isDefaultScope =
      !targetScope ||
      targetScope === this.app.defaultApp ||
      targetScope.app.name === 'default' ||
      targetScope.db === this.app.db;

    const targetDb = targetScope ? targetScope.db : this.app.db;
    const targetSchema = targetScope ? targetScope.schema : this.app.schema;
    const targetRecords = targetScope ? targetScope.records : this.app.records;
    const targetConfig = targetScope ? targetScope.config : this.app.config;
    const targetEventBus = targetScope ? targetScope.eventBus : this.app.eventBus;
    const targetLogs = targetScope ? targetScope.logs : this.app.logs;
    const pluginLogger = targetLogs?.child('plugins', `plugin:${pluginName}`);

    // 1. Safe PluginManagerFacade: Exposes ONLY own effective configuration (or justified alias), NOT container, app, use, disposeScope, or arbitrary plugin secrets
    const allowedConfigPluginNames = new Set<string>([pluginName]);
    if (pluginName === 'chat-notifications') allowedConfigPluginNames.add('webhooks');
    if (pluginName === 'webhooks') allowedConfigPluginNames.add('chat-notifications');

    const pluginManagerFacade: PluginManagerFacade = {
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
        const effectiveDb = db || targetDb;
        return this.getEffectiveConfig(targetName, effectiveDb);
      },
    };

    // 2. Safe PluginAppFacade: Exposes ONLY domain data services, NOT container, server, stop(), or maintenanceGate
    const appFacade: PluginAppFacade = {
      db: targetDb,
      schema: targetSchema,
      records: targetRecords,
      config: targetConfig,
      plugins: pluginManagerFacade,
    };

    // 2. Safe PluginEventBus: Exposes ONLY emit and on, NO destructive clear()
    const safeEventBus: PluginEventBus = {
      emit: (event: string, data?: any) => targetEventBus.emit(event, data),
      on: (event: string, handler: (data?: any) => Promise<void> | void) => targetEventBus.on(event, handler),
    };

    // 3. DI helpers: getService (restricted to safe capabilities and custom tokens) and bindService (custom tokens only, core tokens locked)
    const getService = <T>(token: ServiceIdentifier<T>): T => {
      const normalizedKey = normalizeIdentifierKey(token);
      if (CORE_TOKEN_KEYS.has(normalizedKey)) {
        if (!ALLOWED_CORE_TOKEN_KEYS.has(normalizedKey)) {
          const tokenName = describeIdentifier(token);
          throw new Error(`[PluginManager] Access to restricted service token is not permitted: ${tokenName}`);
        }
        if (normalizedKey === DB_TOKEN_KEY) return targetDb as unknown as T;
        if (normalizedKey === SCHEMA_TOKEN_KEY) return targetSchema as unknown as T;
        if (normalizedKey === RECORD_TOKEN_KEY) return targetRecords as unknown as T;
        if (normalizedKey === CONFIG_TOKEN_KEY) return targetConfig as unknown as T;
      }
      return this.container.get<T>(token);
    };

    const bindService = <T>(token: ServiceIdentifier<T>, instance: T): void => {
      const normalizedKey = normalizeIdentifierKey(token);
      if (this.container.isLocked(token) || CORE_TOKEN_KEYS.has(normalizedKey)) {
        const tokenName = describeIdentifier(token);
        throw new Error(`[PluginManager] Cannot override core service token: ${tokenName}`);
      }
      this.container.bindInstance<T>(token, instance);
    };

    if (!isDefaultScope && targetScope) {
      const scopedContext: NodeStackPluginContext = {
        app: appFacade,
        config: targetConfig,
        db: targetDb,
        schema: targetSchema,
        records: targetRecords,
        logger: pluginLogger,
        eventBus: safeEventBus,
        auth: {
          requireAdmin: () => this.app.authMiddleware.requireAdmin(),
          requireAdminOrInitial: () => this.app.authMiddleware.requireAdminOrInitialSetup(),
          requireAuth: () => this.app.authMiddleware.requireAuth(),
        },
        router: {
          get: () => {},
          post: () => {},
          patch: () => {},
          delete: () => {},
          put: () => {},
        },
        registerRoute: () => {},
        registerAdminNav: () => {},
        registerSystemCollection: (dto) => {
          const p = targetScope.ensureInitialized().then(() => targetSchema.registerSystemCollection(dto));
          p.catch(() => {});
          this.pendingInits.push(p);
          return p;
        },
        registerHook: (event: string, handler: any, collection?: string) => {
          const guardedHandler = async (...args: any[]) => {
            if (!this.isPluginEnabledInDb(pluginName, targetScope.db)) {
              return;
            }
            return handler(...args);
          };

          let unsubscribe: () => void;
          switch (event) {
            case 'beforeCreate':
              unsubscribe = targetScope.eventBus.onRecordBeforeCreate(
                collection ? collection : guardedHandler,
                collection ? guardedHandler : undefined
              );
              break;
            case 'afterCreate':
              unsubscribe = targetScope.eventBus.onRecordAfterCreate(
                collection ? collection : guardedHandler,
                collection ? guardedHandler : undefined
              );
              break;
            case 'beforeUpdate':
              unsubscribe = targetScope.eventBus.onRecordBeforeUpdate(
                collection ? collection : guardedHandler,
                collection ? guardedHandler : undefined
              );
              break;
            case 'afterUpdate':
              unsubscribe = targetScope.eventBus.onRecordAfterUpdate(
                collection ? collection : guardedHandler,
                collection ? guardedHandler : undefined
              );
              break;
            case 'beforeDelete':
              unsubscribe = targetScope.eventBus.onRecordBeforeDelete(
                collection ? collection : guardedHandler,
                collection ? guardedHandler : undefined
              );
              break;
            case 'afterDelete':
              unsubscribe = targetScope.eventBus.onRecordAfterDelete(
                collection ? collection : guardedHandler,
                collection ? guardedHandler : undefined
              );
              break;
            case 'beforeServe':
              unsubscribe = targetScope.eventBus.onBeforeServe(guardedHandler);
              break;
            case 'afterServe':
              unsubscribe = targetScope.eventBus.onAfterServe(guardedHandler);
              break;
            default:
              unsubscribe = targetScope.eventBus.on(event, guardedHandler);
              break;
          }

          this.addScopedHookUnsubscriber(targetScope.app.name, pluginName, unsubscribe);
        },
        getService,
        bindService: () => {},
      };

      return scopedContext;
    }

    const context: NodeStackPluginContext = {
      app: appFacade,
      config: this.app.config,
      db: this.app.db,
      schema: this.app.schema,
      records: this.app.records,
      logger: pluginLogger,
      eventBus: safeEventBus,
      auth: {
        requireAdmin: () => this.app.authMiddleware.requireAdmin(),
        requireAdminOrInitial: () => this.app.authMiddleware.requireAdminOrInitialSetup(),
        requireAuth: () => this.app.authMiddleware.requireAuth(),
      },
      router: {
        get: (path: string, handler: RouteHandlerMethod, options?: PluginRouteOptions) =>
          context.registerRoute('GET', path, handler, options),
        post: (path: string, handler: RouteHandlerMethod, options?: PluginRouteOptions) =>
          context.registerRoute('POST', path, handler, options),
        patch: (path: string, handler: RouteHandlerMethod, options?: PluginRouteOptions) =>
          context.registerRoute('PATCH', path, handler, options),
        delete: (path: string, handler: RouteHandlerMethod, options?: PluginRouteOptions) =>
          context.registerRoute('DELETE', path, handler, options),
        put: (path: string, handler: RouteHandlerMethod, options?: PluginRouteOptions) =>
          context.registerRoute('PUT', path, handler, options),
      },
      registerRoute: (
        method: HttpMethod,
        path: string,
        handler: RouteHandlerMethod,
        options: PluginRouteOptions = {}
      ) => {
        const fastify = this.app.server.app;
        const resolvedOptions = this.resolveRouteOptions(options);

        const routeHandler: RouteHandlerMethod = async (req, reply) => {
          if (!this.plugins.has(pluginName)) {
            return reply.status(404).send({
              statusCode: 404,
              error: 'Not Found',
              message: `Route ${req.method}:${req.url} not found (plugin disabled)`,
            });
          }
          return handler.call(this.app.server.app, req, reply);
        };

        const registerBoth = (p: string) => {
          this.registerDynamicRoute(method, p, routeHandler, resolvedOptions, pluginName);
          const isBooted = this.isFastifyBooted(fastify);
          if (!isBooted) {
            try {
              const m = method.toLowerCase();
              if (typeof (fastify as any)[m] === 'function') {
                (fastify as any)[m](p, resolvedOptions, routeHandler);
              } else {
                fastify.route({
                  method: method as any,
                  url: p,
                  handler: routeHandler,
                  ...resolvedOptions,
                });
              }
            } catch {
              // Already booted fallback to dynamicRouter
            }
          }
        };

        registerBoth(path);
        if (path.startsWith('/api/') && !path.startsWith('/api/apps/')) {
          registerBoth(path.replace(/^\/api\//, '/api/apps/:appId/'));
        }
      },
      registerHook: (
        event: string,
        handler: any,
        collection?: string
      ) => {
        const guardedHandler = async (...args: any[]) => {
          if (!this.plugins.has(pluginName)) {
            return;
          }
          return handler(...args);
        };

        let unsubscribe: () => void;
        switch (event) {
          case 'beforeCreate':
            unsubscribe = this.app.eventBus.onRecordBeforeCreate(
              collection ? collection : guardedHandler,
              collection ? guardedHandler : undefined
            );
            break;
          case 'afterCreate':
            unsubscribe = this.app.eventBus.onRecordAfterCreate(
              collection ? collection : guardedHandler,
              collection ? guardedHandler : undefined
            );
            break;
          case 'beforeUpdate':
            unsubscribe = this.app.eventBus.onRecordBeforeUpdate(
              collection ? collection : guardedHandler,
              collection ? guardedHandler : undefined
            );
            break;
          case 'afterUpdate':
            unsubscribe = this.app.eventBus.onRecordAfterUpdate(
              collection ? collection : guardedHandler,
              collection ? guardedHandler : undefined
            );
            break;
          case 'beforeDelete':
            unsubscribe = this.app.eventBus.onRecordBeforeDelete(
              collection ? collection : guardedHandler,
              collection ? guardedHandler : undefined
            );
            break;
          case 'afterDelete':
            unsubscribe = this.app.eventBus.onRecordAfterDelete(
              collection ? collection : guardedHandler,
              collection ? guardedHandler : undefined
            );
            break;
          case 'beforeServe':
            unsubscribe = this.app.eventBus.onBeforeServe(guardedHandler);
            break;
          case 'afterServe':
            unsubscribe = this.app.eventBus.onAfterServe(guardedHandler);
            break;
          default:
            unsubscribe = this.app.eventBus.on(event, guardedHandler);
            break;
        }

        if (!this.pluginHookUnsubscribers.has(pluginName)) {
          this.pluginHookUnsubscribers.set(pluginName, []);
        }
        this.pluginHookUnsubscribers.get(pluginName)!.push(unsubscribe);
      },
      registerSystemCollection: (dto) => {
        const p = (this.app.defaultApp ? this.app.defaultApp.ensureInitialized() : Promise.resolve()).then(() =>
          this.app.schema.registerSystemCollection(dto)
        );
        p.catch(() => {});
        this.pendingInits.push(p);
        return p;
      },
      registerAdminNav: (item) => {
        this.app.adminUi.registerNavItem(item);
      },
      getService,
      bindService,
    };

    return context;
  }

  /**
   * Install/use a plugin on the NodeStack instance
   */
  public use(pluginOrFn: NodeStackPlugin, targetScope?: AppScope): this {
    // 1. Normalize plugin
    let plugin: INodeStackPlugin;
    if (typeof pluginOrFn === 'function') {
      if (this.registeredFunctions.has(pluginOrFn)) {
        throw new Error('[PluginManager] This plugin function is already registered.');
      }
      const fnName = pluginOrFn.name || `plugin_${this.anonymousCounter++}`;
      plugin = {
        name: fnName,
        register: pluginOrFn,
      };
    } else {
      plugin = pluginOrFn;
    }

    if (!plugin || typeof plugin !== 'object' || !plugin.name) {
      throw new Error('[PluginManager] Invalid plugin provided: must have a valid name');
    }

    // 2. Check duplicate registration
    if (this.plugins.has(plugin.name)) {
      throw new Error(
        `[PluginManager] Plugin "${plugin.name}" is already registered. Duplicate plugin registrations are not permitted.`
      );
    }

    if (typeof pluginOrFn === 'function') {
      this.registeredFunctions.add(pluginOrFn);
    }

    // 3. Validate dependencies
    if (plugin.dependencies && plugin.dependencies.length > 0) {
      for (const dep of plugin.dependencies) {
        if (!this.plugins.has(dep)) {
          throw new Error(
            `[PluginManager] Plugin "${plugin.name}" requires dependent plugin "${dep}" which has not been registered.`
          );
        }
      }
    }

    // 4. Build Plugin Context
    const context = this.createPluginContext(plugin.name);

    // 5. Queue Declarative Collection & Scope Provisioning (deferred until init()/ensureInitialized() if not yet initialized)
    const scopeToProvision = targetScope || this.app.defaultApp;
    const isNonDefaultTargetScope = Boolean(
      scopeToProvision &&
      scopeToProvision !== this.app.defaultApp &&
      scopeToProvision.app.name !== 'default' &&
      scopeToProvision.db !== this.app.db
    );
    const hasConfigHydration = Boolean(
      plugin.configSchema?.fields &&
      plugin.configSchema.fields.length > 0 &&
      typeof plugin.onConfigUpdate === 'function'
    );
    let provisionPromise: Promise<void> | undefined;
    const runProvision = async () => {
      if (scopeToProvision) {
        await this.provisionPluginForScope(plugin, scopeToProvision);
      }
    };
    if (this.initialized && scopeToProvision) {
      provisionPromise = runProvision();
      provisionPromise.catch(() => {});
      this.pendingInits.push(provisionPromise);
    }

    if (plugin.routes && Array.isArray(plugin.routes)) {
      for (const route of plugin.routes) {
        const routeOpts: PluginRouteOptions = { ...(route.options || {}) };
        if (route.auth && !routeOpts.auth) {
          routeOpts.auth = route.auth;
        }
        context.registerRoute(route.method, route.path, route.handler, routeOpts);
      }
    }

    if (plugin.adminNavItems && Array.isArray(plugin.adminNavItems)) {
      for (const navItem of plugin.adminNavItems) {
        context.registerAdminNav(navItem);
      }
    }

    // 6. Execute Lifecycle Hooks (synchronously invoke onRegister/register so sync throws propagate,
    //    and chain async config hydration + init() strictly after provision + onRegister + register resolve)
    let onRegisterPromise: Promise<void> | undefined;
    if (typeof (plugin as any).onRegister === 'function') {
      const regRes = (plugin as any).onRegister(context);
      if (regRes instanceof Promise) {
        onRegisterPromise = regRes.catch((err: any) => {
          const record = this.plugins.get(plugin.name);
          if (record) {
            record.status = 'error';
            record.error = err;
          }
          console.error(`[PluginManager] Error in onRegister hook for "${plugin.name}":`, err);
        });
        this.pendingInits.push(onRegisterPromise);
      }
    }

    let registerPromise: Promise<void> | undefined;
    if (typeof plugin.register === 'function' && plugin.register !== (plugin as any).onRegister) {
      const regRes = plugin.register(context);
      if (regRes instanceof Promise) {
        registerPromise = regRes.catch((err) => {
          const record = this.plugins.get(plugin.name);
          if (record) {
            record.status = 'error';
            record.error = err;
          }
          console.error(`[PluginManager] Error in register hook for "${plugin.name}":`, err);
        });
        this.pendingInits.push(registerPromise);
      }
    }

    const hydrateDefaultConfigIfNeeded = async () => {
      if (!hasConfigHydration || isNonDefaultTargetScope) return;
      try {
        await this.ensureSettingsLoaded(this.app.db);
        const effective = this.getEffectiveConfig(plugin.name, this.app.db);
        await plugin.onConfigUpdate!(effective);
      } catch {
        // ignore config hydration errors during mock/test states
      }
    };

    const runInit = async (shouldHydrateConfig: boolean) => {
      if (provisionPromise) {
        await provisionPromise;
      } else if (scopeToProvision) {
        await runProvision();
      }
      if (onRegisterPromise) await onRegisterPromise;
      if (registerPromise) await registerPromise;
      if (shouldHydrateConfig) {
        await hydrateDefaultConfigIfNeeded();
      }
      if (typeof plugin.init === 'function') {
        try {
          if (this.app.defaultApp) {
            await this.app.defaultApp.ensureInitialized();
          }
          await plugin.init!(context);
          const record = this.plugins.get(plugin.name);
          if (record && record.status !== 'error') {
            record.status = 'initialized';
          }
        } catch (err: any) {
          const record = this.plugins.get(plugin.name);
          if (record) {
            record.status = 'error';
            record.error = err instanceof Error ? err : new Error(String(err));
          }
          console.error(`[PluginManager] Error initializing plugin "${plugin.name}":`, err);
        }
      } else {
        const record = this.plugins.get(plugin.name);
        if (record && record.status !== 'error') {
          record.status = 'initialized';
        }
      }
    };

    if (this.initialized) {
      if (typeof plugin.init === 'function') {
        const initPromise = runInit(false);
        this.pendingInits.push(initPromise);
      } else {
        const record = this.plugins.get(plugin.name);
        if (record) {
          record.status = 'initialized';
        }
      }
    } else if (
      typeof plugin.init === 'function' ||
      (scopeToProvision && plugin.collections && plugin.collections.length > 0) ||
      isNonDefaultTargetScope ||
      hasConfigHydration
    ) {
      this.deferredInitTasks.push(() => runInit(true));
    }

    // 7. Register Serve Hooks if present
    if (typeof plugin.onBeforeServe === 'function') {
      const unsub = this.app.eventBus.onBeforeServe(async (ctx) => {
        if (!this.plugins.has(plugin.name)) return;
        return plugin.onBeforeServe!(ctx);
      });
      if (!this.pluginHookUnsubscribers.has(plugin.name)) {
        this.pluginHookUnsubscribers.set(plugin.name, []);
      }
      this.pluginHookUnsubscribers.get(plugin.name)!.push(unsub);
    }

    if (typeof plugin.onAfterServe === 'function') {
      const unsub = this.app.eventBus.onAfterServe(async (ctx) => {
        if (!this.plugins.has(plugin.name)) return;
        return plugin.onAfterServe!(ctx);
      });
      if (!this.pluginHookUnsubscribers.has(plugin.name)) {
        this.pluginHookUnsubscribers.set(plugin.name, []);
      }
      this.pluginHookUnsubscribers.get(plugin.name)!.push(unsub);
    }

    // 8. Register Admin UI Plugin Metadata
    this.app.adminUi.registerPluginMeta({
      name: plugin.name,
      version: plugin.version,
      description: plugin.description,
      hasConfig: Boolean(plugin.configSchema?.fields && plugin.configSchema.fields.length > 0),
    });

    // 9. Store plugin record
    this.plugins.set(plugin.name, {
      name: plugin.name,
      plugin,
      context,
      status: 'registered',
    });

    // 10. If already initialized (settingsCache loaded) and plugin defines configSchema + onConfigUpdate,
    //     hydrate immediately with effective settings; pre-init registrations hydrate in runInit after DB load.
    if (this.initialized && hasConfigHydration && !isNonDefaultTargetScope) {
      try {
        const effective = this.getEffectiveConfig(plugin.name);
        const initialSync = plugin.onConfigUpdate!(effective);
        if (initialSync instanceof Promise) {
          this.pendingInits.push(initialSync.catch(() => {}));
        }
      } catch {}
    }

    return this;
  }

  /**
   * Ensures that all asynchronous plugin initialization is resolved.
   * Invoked automatically by `app.start()` before the server binds and listens.
   */
  public async ensureInitialized(): Promise<void> {
    if (this.deferredInitTasks.length > 0) {
      const deferred = [...this.deferredInitTasks];
      this.deferredInitTasks = [];
      for (const task of deferred) {
        this.pendingInits.push(task());
      }
    }
    while (this.pendingInits.length > 0) {
      const inits = [...this.pendingInits];
      this.pendingInits = [];
      await Promise.all(inits);
    }
  }

  /**
   * Check if a plugin is registered
   */
  public hasPlugin(name: string, db?: DatabaseService): boolean {
    if (!db || db === this.app.db) {
      if (this.plugins.has(name)) return true;
      if (name === 'webhooks' && this.plugins.has('chat-notifications')) return true;
      if (name === 'chat-notifications' && this.plugins.has('webhooks')) return true;
      return false;
    }
    const hasDb = this.isPluginEnabledInDb(name, db);
    if (hasDb) return true;
    if (name === 'webhooks') return this.isPluginEnabledInDb('chat-notifications', db);
    if (name === 'chat-notifications') return this.isPluginEnabledInDb('webhooks', db);
    return false;
  }

  /**
   * Get a registered plugin by name
   */
  public getPlugin<T extends INodeStackPlugin = INodeStackPlugin>(name: string): T | undefined {
    let rec = this.plugins.get(name);
    if (!rec && (name === 'webhooks' || name === 'chat-notifications')) {
      const alias = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
      rec = this.plugins.get(alias);
    }
    return rec?.plugin as T | undefined;
  }

  /**
   * Get all registered plugins
   */
  public getAllPlugins(): INodeStackPlugin[] {
    return Array.from(this.plugins.values()).map((r) => r.plugin);
  }

  /**
   * Get plugin metadata for UI and telemetry
   */
  public getPluginsMetadata(): PluginMetadata[] {
    return Array.from(this.plugins.values()).map((r) => ({
      name: r.plugin.name,
      version: r.plugin.version,
      description: r.plugin.description,
    }));
  }

  /**
   * Resolve authentication policy into Fastify preHandler middleware
   */
  private resolveRouteOptions(rawOptions?: PluginRouteOptions): any {
    const options: any = { ...(rawOptions || {}) };
    const authPolicy = options.auth || (options.requireAdmin ? 'admin' : undefined);

    let authPreHandler: any = null;
    if (authPolicy === 'admin') {
      authPreHandler = this.app.authMiddleware.requireAdmin();
    } else if (authPolicy === 'adminOrInitial') {
      authPreHandler = this.app.authMiddleware.requireAdminOrInitialSetup();
    } else if (authPolicy === 'auth' || authPolicy === 'user') {
      authPreHandler = this.app.authMiddleware.requireAuth();
    }

    if (authPreHandler) {
      if (options.preHandler) {
        const existing = Array.isArray(options.preHandler) ? options.preHandler : [options.preHandler];
        options.preHandler = [authPreHandler, ...existing];
      } else {
        options.preHandler = authPreHandler;
      }
    }

    delete options.auth;
    delete options.requireAdmin;

    return options;
  }

  private isFastifyBooted(fastify: any): boolean {
    if (!fastify) return false;
    if (fastify.server && (fastify.server as any).listening) return true;
    for (const sym of Object.getOwnPropertySymbols(fastify)) {
      if (sym.description === 'fastify.state') {
        const state = fastify[sym];
        if (state && (state.ready || state.started || state.listening || state.booting)) {
          return true;
        }
      }
    }
    return false;
  }

  public findDynamicRoute(method: string, path: string): any {
    const match = this.dynamicRouter.find(method.toUpperCase() as any, path);
    if (!match) return null;
    return (match.store || (match.handler as any)?.routeData || match.handler) as any;
  }

  private registerDynamicRoute(
    method: HttpMethod,
    path: string,
    handler: RouteHandlerMethod,
    options: any = {},
    pluginName?: string
  ): void {
    // If route options contain unsupported Fastify options that cannot be honored at runtime,
    // explicitly reject them so developers get fast, clear feedback
    const isBooted = this.isFastifyBooted(this.app?.server?.app);
    if (isBooted) {
      const unsupportedOptions = ['constraints'].filter((key) => key in options);
      if (unsupportedOptions.length > 0) {
        throw new Error(
          `[PluginManager] Unsupported route option(s) [${unsupportedOptions.join(', ')}] for runtime route "${method} ${path}". Runtime routes cannot use these options.`
        );
      }
    }

    const m = method.toUpperCase();
    const routeKey = `${m}:${path}`;
    const item = {
      method: m,
      path,
      handler,
      options,
      preParsing: options.preParsing,
      preValidation: options.preValidation,
      preHandler: options.preHandler,
      preSerialization: options.preSerialization,
      onSend: options.onSend,
      onResponse: options.onResponse,
      onError: options.onError,
      schema: options.schema,
      pluginName,
    };
    (handler as any).routeData = item;
    this.dynamicRoutesMap.set(routeKey, item);
    try {
      this.dynamicRouter.on(m as any, path, { store: item } as any, handler as any, item);
    } catch {
      // route may already be registered
    }
  }

  public async handleDynamicRoute(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    const urlPath = req.url.split('?')[0];
    const match = this.dynamicRouter.find(req.method as any, urlPath);
    if (!match) return false;

    const routeData = (match.store || (match.handler as any)?.routeData || match.handler) as any;
    const handler = typeof routeData?.handler === 'function'
      ? routeData.handler
      : (typeof match.handler === 'function' ? match.handler : null);
    if (!handler) return false;

    (req as any).params = { ...((req as any).params || {}), ...match.params };

    try {
      // 1. preValidation lifecycle hooks
      if (routeData.preValidation) {
        const preValidators = Array.isArray(routeData.preValidation) ? routeData.preValidation : [routeData.preValidation];
        for (const pv of preValidators) {
          await pv.call(this.app.server.app, req, reply);
          if (reply.sent) return true;
        }
      }

      // 2. preHandler lifecycle hooks
      if (routeData.preHandler) {
        const handlers = Array.isArray(routeData.preHandler) ? routeData.preHandler : [routeData.preHandler];
        for (const ph of handlers) {
          await ph.call(this.app.server.app, req, reply);
          if (reply.sent) return true;
        }
      }

      // 3. Route Handler
      let result = await handler.call(this.app.server.app, req, reply);

      // 4. preSerialization lifecycle hooks
      if (!reply.sent && result !== undefined && routeData.preSerialization) {
        const preSerializers = Array.isArray(routeData.preSerialization) ? routeData.preSerialization : [routeData.preSerialization];
        for (const ps of preSerializers) {
          result = await ps.call(this.app.server.app, req, reply, result);
        }
      }

      // 5. onSend lifecycle hooks
      if (!reply.sent && result !== undefined && routeData.onSend) {
        const onSends = Array.isArray(routeData.onSend) ? routeData.onSend : [routeData.onSend];
        for (const os of onSends) {
          result = await os.call(this.app.server.app, req, reply, result);
        }
      }

      if (!reply.sent && result !== undefined) {
        reply.send(result);
      }

      // 6. onResponse lifecycle hooks
      if (routeData.onResponse) {
        const onResponses = Array.isArray(routeData.onResponse) ? routeData.onResponse : [routeData.onResponse];
        for (const or of onResponses) {
          await or.call(this.app.server.app, req, reply);
        }
      }

      return true;
    } catch (err: any) {
      if (routeData.onError) {
        const onErrors = Array.isArray(routeData.onError) ? routeData.onError : [routeData.onError];
        for (const oe of onErrors) {
          await oe.call(this.app.server.app, req, reply, err);
        }
      }
      throw err;
    }
  }

  private removeDynamicRoutesForPlugin(pluginName: string): void {
    for (const [key, item] of Array.from(this.dynamicRoutesMap.entries())) {
      if (item.pluginName === pluginName) {
        this.dynamicRoutesMap.delete(key);
      }
    }
    this.dynamicRouter.reset();
    for (const item of this.dynamicRoutesMap.values()) {
      try {
        (item.handler as any).routeData = item;
        this.dynamicRouter.on(item.method as any, item.path, { store: item } as any, item.handler as any, item);
      } catch {}
    }
  }

  private removeHooksForPlugin(pluginName: string): void {
    const unsubs = this.pluginHookUnsubscribers.get(pluginName);
    if (unsubs) {
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {}
      }
      this.pluginHookUnsubscribers.delete(pluginName);
    }
  }

  /**
   * Return application-scoped navigation items for installed plugins and active configurations
   */
  public getScopedNavItems(db?: DatabaseService): AdminNavItem[] {
    const targetDb = db || this.app.db;
    const catalog = this.getOfficialCatalog(targetDb);
    const navItems: AdminNavItem[] = [];

    for (const record of this.plugins.values()) {
      const plugin = record.plugin;
      const official = catalog.find((c) => c.name === plugin.name || c.id === plugin.name);

      // If it is an official catalog plugin and NOT installed in targetDb, omit from sidebar nav
      if (official && !official.isInstalled) {
        continue;
      }

      let effectiveConfig: Record<string, any> = {};
      try {
        effectiveConfig = this.getEffectiveConfig(plugin.name, targetDb);
      } catch {
        effectiveConfig = {};
      }

      if (typeof (plugin as any).buildAdminNavItems === 'function') {
        const items = (plugin as any).buildAdminNavItems(effectiveConfig, record.context);
        if (Array.isArray(items)) {
          navItems.push(...items);
          continue;
        }
      }

      if (plugin.adminNavItems) {
        navItems.push(...plugin.adminNavItems);
      }
    }

    return navItems;
  }

  /**
   * Return catalog of official first-party extensions and their installation status
   */
  public getOfficialCatalog(db?: DatabaseService): OfficialPluginMetadata[] {
    const targetDb = db || this.app.db;
    const dbKey = this.getDbKey(targetDb);
    const enabledMap = new Map<string, boolean>();

    for (const def of OFFICIAL_PLUGINS) {
      const cached = this.enabledPluginsCache.get(`${dbKey}:${def.name}`);
      if (cached !== undefined) {
        enabledMap.set(def.name, cached);
      }
    }

    return OFFICIAL_PLUGINS.map((def) => {
      const isEnabledInDb = enabledMap.get(def.name);
      let isInstalled: boolean;
      if (isEnabledInDb !== undefined) {
        isInstalled = isEnabledInDb;
      } else if (this.runtimeLoadedOfficialPlugins.has(def.name)) {
        isInstalled = false;
      } else if (targetDb !== this.app.db) {
        isInstalled = false;
      } else {
        isInstalled = this.plugins.has(def.name);
      }
      return {
        id: def.id,
        name: def.name,
        packageName: def.packageName,
        title: def.title,
        category: def.category,
        description: def.description,
        icon: def.icon,
        badge: def.badge,
        isInstalled,
        hasConfig: isInstalled ? Boolean(this.plugins.get(def.name)?.plugin.configSchema?.fields?.length) : true,
        collections: def.collections,
      };
    });
  }

  /**
   * 1-Click enable official first-party plugin at runtime
   */
  public async enableOfficialPlugin(
    id: string,
    scopeOrDb?: AppScope | DatabaseService
  ): Promise<PluginConfigResult | null> {
    let targetScope: AppScope | undefined;
    let targetDb: DatabaseService;

    if (scopeOrDb && 'schema' in scopeOrDb && 'db' in scopeOrDb && 'app' in scopeOrDb) {
      targetScope = scopeOrDb as AppScope;
      targetDb = targetScope.db;
    } else if (scopeOrDb && 'get' in scopeOrDb && 'run' in scopeOrDb) {
      targetDb = scopeOrDb as DatabaseService;
      targetScope = this.findScopeForDb(targetDb);
    } else {
      targetScope = this.app.defaultApp;
      targetDb = this.app.db;
    }

    const targetId = id === 'webhooks' ? 'chat-notifications' : id;
    const def = OFFICIAL_PLUGINS.find((p) => p.id === targetId || p.name === targetId);
    if (!def) {
      throw new NotFoundError(`Official plugin "${id}" not found in catalog`);
    }

    this.runtimeLoadedOfficialPlugins.add(def.name);
    let plugin: INodeStackPlugin;
    if (!this.plugins.has(def.name)) {
      plugin = def.factory();
      this.use(plugin, targetScope || this.app.defaultApp);
      await this.ensureInitialized();
    } else {
      plugin = this.plugins.get(def.name)!.plugin;
      if (targetScope) {
        await this.provisionPluginForScope(plugin, targetScope);
      }
    }

    await this.ensureSettingsLoaded(targetDb);
    let dbSettings: Record<string, any> = {};
    try {
      const row = await targetDb.get<{ settings: string }>(
        'SELECT settings FROM _plugin_settings WHERE pluginName = ?',
        def.name
      );
      if (row?.settings) {
        dbSettings = JSON.parse(row.settings);
      }
    } catch {}

    dbSettings._enabled = true;
    const now = new Date().toISOString();
    const upsertSql = targetDb.dialect.upsertSql(
      '_plugin_settings',
      ['pluginName', 'settings', 'updatedAt'],
      'pluginName',
      ['settings', 'updatedAt']
    );
    await targetDb.run(upsertSql, def.name, JSON.stringify(dbSettings), now);
    this.updateMemorySettings(targetDb, def.name, dbSettings);

    return this.getPluginConfig(def.name, targetDb);
  }

  /**
   * Deactivate official first-party plugin
   */
  public async disableOfficialPlugin(
    id: string,
    scopeOrDb?: AppScope | DatabaseService
  ): Promise<void> {
    let targetScope: AppScope | undefined;
    let targetDb: DatabaseService;

    if (scopeOrDb && 'schema' in scopeOrDb && 'db' in scopeOrDb && 'app' in scopeOrDb) {
      targetScope = scopeOrDb as AppScope;
      targetDb = targetScope.db;
    } else if (scopeOrDb && 'get' in scopeOrDb && 'run' in scopeOrDb) {
      targetDb = scopeOrDb as DatabaseService;
      targetScope = this.findScopeForDb(targetDb);
    } else {
      targetScope = this.app.defaultApp;
      targetDb = this.app.db;
    }

    const targetId = id === 'webhooks' ? 'chat-notifications' : id;
    const def = OFFICIAL_PLUGINS.find((p) => p.id === targetId || p.name === targetId);
    const name = def ? def.name : targetId;

    await this.ensureSettingsLoaded(targetDb);
    let dbSettings: Record<string, any> = {};
    try {
      let row = await targetDb.get<{ settings: string }>(
        'SELECT settings FROM _plugin_settings WHERE pluginName = ?',
        name
      );
      if (!row && (name === 'webhooks' || name === 'chat-notifications')) {
        const altName = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
        row = await targetDb.get<{ settings: string }>(
          'SELECT settings FROM _plugin_settings WHERE pluginName = ?',
          altName
        );
      }
      if (row?.settings) {
        dbSettings = JSON.parse(row.settings);
      }
    } catch {}

    dbSettings._enabled = false;
    const now = new Date().toISOString();
    const upsertSql = targetDb.dialect.upsertSql(
      '_plugin_settings',
      ['pluginName', 'settings', 'updatedAt'],
      'pluginName',
      ['settings', 'updatedAt']
    );
    await targetDb.run(upsertSql, name, JSON.stringify(dbSettings), now);
    this.updateMemorySettings(targetDb, name, dbSettings);

    if (targetScope) {
      this.removeScopedHooks(targetScope.app.name, name);
      this.provisionedScopes.delete(`${targetScope.app.name}:${name}`);
    }

    const isEnabledInAnyOtherApp = await this.isPluginEnabledInAnyApp(name, targetDb);

    if (!isEnabledInAnyOtherApp) {
      const record = this.plugins.get(name);
      if (record) {
        if (typeof record.plugin.onDestroy === 'function') {
          try {
            await record.plugin.onDestroy(record.context);
          } catch (e) {
            console.error(`[PluginManager] Error destroying plugin "${name}":`, e);
          }
        }

        if (record.plugin.adminNavItems) {
          for (const item of record.plugin.adminNavItems) {
            this.app.adminUi.removeNavItem(item.id);
          }
        }
        this.app.adminUi.removePluginMeta(name);
        this.removeHooksForPlugin(name);
        this.removeDynamicRoutesForPlugin(name);
        this.plugins.delete(name);
      }
    }
  }

  public findScopeForDb(db?: DatabaseService): AppScope | undefined {
    if (!db || db === this.app.db) {
      return this.app.defaultApp;
    }
    if (this.app.apps && typeof (this.app.apps as any).findScopeByDb === 'function') {
      return (this.app.apps as any).findScopeByDb(db);
    }
    return undefined;
  }

  public isPluginEnabledInDb(pluginName: string, db?: DatabaseService): boolean {
    const targetDb = db || this.app.db;
    const dbKey = this.getDbKey(targetDb);
    const cached = this.enabledPluginsCache.get(`${dbKey}:${pluginName}`);
    if (cached !== undefined) {
      return cached;
    }
    if (targetDb === this.app.db) {
      return this.plugins.has(pluginName) && !this.runtimeLoadedOfficialPlugins.has(pluginName);
    }
    return false;
  }

  private async isPluginEnabledInAnyApp(pluginName: string, excludeDb?: DatabaseService): Promise<boolean> {
    if (this.app.db !== excludeDb) {
      await this.ensureSettingsLoaded(this.app.db);
      if (this.isPluginEnabledInDb(pluginName, this.app.db)) {
        return true;
      }
    }
    if (this.app.apps) {
      const checkedDbs = new Set<DatabaseService>();
      if (excludeDb) checkedDbs.add(excludeDb);
      if (this.app.db) checkedDbs.add(this.app.db);

      // Scan all apps in shared registry so uncached tenants are not overlooked
      if (this.app.apps.registry && typeof this.app.apps.registry.getAllApps === 'function') {
        try {
          const allApps = await this.app.apps.registry.getAllApps();
          for (const app of allApps) {
            try {
              const scope =
                typeof (this.app.apps as any).getCached === 'function'
                  ? (this.app.apps as any).getCached(app.name) || (await this.app.apps.get(app.name))
                  : await this.app.apps.get(app.name);
              if (scope && scope.db && !checkedDbs.has(scope.db)) {
                checkedDbs.add(scope.db);
                await this.ensureSettingsLoaded(scope.db);
                if (this.isPluginEnabledInDb(pluginName, scope.db)) {
                  return true;
                }
              }
            } catch {}
          }
        } catch {}
      }

      const scopes = typeof (this.app.apps as any).getCachedScopes === 'function'
        ? (this.app.apps as any).getCachedScopes()
        : [];
      for (const scope of scopes) {
        try {
          if (scope && scope.db && !checkedDbs.has(scope.db)) {
            checkedDbs.add(scope.db);
            await this.ensureSettingsLoaded(scope.db);
            if (this.isPluginEnabledInDb(pluginName, scope.db)) {
              return true;
            }
          }
        } catch {}
      }
    }
    return false;
  }

  private getScopedHookKey(appSlug: string, pluginName: string): string {
    return `${appSlug}:${pluginName}`;
  }

  private addScopedHookUnsubscriber(appSlug: string, pluginName: string, unsub: () => void): void {
    const key = this.getScopedHookKey(appSlug, pluginName);
    if (!this.scopedHookUnsubscribers.has(key)) {
      this.scopedHookUnsubscribers.set(key, []);
    }
    this.scopedHookUnsubscribers.get(key)!.push(unsub);
  }

  private removeScopedHooks(appSlug: string, pluginName: string): void {
    const key = this.getScopedHookKey(appSlug, pluginName);
    const unsubs = this.scopedHookUnsubscribers.get(key);
    if (unsubs) {
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {}
      }
      this.scopedHookUnsubscribers.delete(key);
    }
    const scopedEntry = this.scopedPlugins.get(key);
    if (scopedEntry) {
      if (typeof scopedEntry.plugin.onDestroy === 'function') {
        try {
          scopedEntry.plugin.onDestroy(scopedEntry.context);
        } catch {}
      }
      this.scopedPlugins.delete(key);
    }
  }

  public disposeScope(appSlug: string): void {
    for (const [key, entry] of this.scopedPlugins.entries()) {
      if (key.startsWith(`${appSlug}:`)) {
        if (typeof entry.plugin.onDestroy === 'function') {
          try {
            entry.plugin.onDestroy(entry.context);
          } catch {}
        }
        this.scopedPlugins.delete(key);
      }
    }
    for (const [key, unsubs] of this.scopedHookUnsubscribers.entries()) {
      if (key.startsWith(`${appSlug}:`)) {
        for (const unsub of unsubs) {
          try {
            unsub();
          } catch {}
        }
        this.scopedHookUnsubscribers.delete(key);
      }
    }
    for (const prov of Array.from(this.provisionedScopes.keys())) {
      if (prov.startsWith(`${appSlug}:`)) {
        this.provisionedScopes.delete(prov);
      }
    }
  }

  private async wireScopedPluginLifecycle(plugin: INodeStackPlugin, scope: AppScope): Promise<void> {
    if (typeof plugin.register !== 'function' && typeof (plugin as any).onRegister !== 'function') return;

    try {
      const def = OFFICIAL_PLUGINS.find((p) => p.name === plugin.name || p.id === plugin.name);
      const scopedPlugin: INodeStackPlugin = def ? def.factory() : plugin;

      const scopedContext = this.createPluginContext(scopedPlugin.name, scope);
      const key = this.getScopedHookKey(scope.app.name, scopedPlugin.name);
      this.scopedPlugins.set(key, { plugin: scopedPlugin, context: scopedContext });

      if (typeof (scopedPlugin as any).onRegister === 'function') {
        try {
          await (scopedPlugin as any).onRegister(scopedContext);
        } catch (err: any) {
          console.error(`[PluginManager] Scoped onRegister error for "${scopedPlugin.name}" in app "${scope.app.name}":`, err);
        }
      }

      if (typeof scopedPlugin.register === 'function' && scopedPlugin.register !== (scopedPlugin as any).onRegister) {
        try {
          await scopedPlugin.register(scopedContext);
        } catch (err) {
          console.error(`[PluginManager] Scoped register error for "${scopedPlugin.name}" in app "${scope.app.name}":`, err);
        }
      }

      if (scopedPlugin.configSchema?.fields && typeof scopedPlugin.onConfigUpdate === 'function') {
        try {
          const effective = this.getEffectiveConfig(scopedPlugin.name, scope.db);
          await scopedPlugin.onConfigUpdate(effective);
        } catch {}
      }

      if (typeof scopedPlugin.init === 'function') {
        try {
          await scopedPlugin.init(scopedContext);
        } catch (err) {
          console.error(`[PluginManager] Scoped init error for "${scopedPlugin.name}" in app "${scope.app.name}":`, err);
        }
      }
    } catch (err: any) {
      console.error(`[PluginManager] Error wiring scoped lifecycle for "${plugin.name}" in app "${scope.app.name}":`, err);
    }
  }

  public async provisionPluginForScope(plugin: INodeStackPlugin, scope: AppScope): Promise<void> {
    if (!plugin || !scope) return;
    const key = `${scope.app.name}:${plugin.name}`;
    const existing = this.provisionedScopes.get(key);
    if (existing) {
      return existing;
    }

    const task = (async () => {
      // 1. Provision declarative collections on scope schema
      if (plugin.collections && Array.isArray(plugin.collections) && plugin.collections.length > 0) {
        await scope.ensureInitialized();
        for (const colDto of plugin.collections) {
          await scope.schema.registerSystemCollection(colDto);
        }
      }

      // 2. For non-default scopes, hydrate settings cache and wire up scoped context, lifecycle, and eventBus hooks
      const isDefaultScope = scope === this.app.defaultApp || scope.app.name === 'default' || scope.db === this.app.db;
      if (!isDefaultScope) {
        await this.ensureSettingsLoaded(scope.db, true);
        await this.wireScopedPluginLifecycle(plugin, scope);
      }
    })().catch((err) => {
      if (this.provisionedScopes.get(key) === task) {
        this.provisionedScopes.delete(key);
      }
      throw err;
    });

    this.provisionedScopes.set(key, task);
    return task;
  }

  public async ensureSettingsLoaded(db?: DatabaseService, force = false): Promise<void> {
    const targetDb = db || this.app.db;
    if (!targetDb || typeof targetDb.all !== 'function') return;
    const dbKey = this.getDbKey(targetDb);
    if (!force && this.loadedSettingsDbs.has(dbKey)) return;

    await this.initSettingsTable(targetDb);
    try {
      const rows = await targetDb.all<{ pluginName: string; settings: string }>(
        'SELECT pluginName, settings FROM _plugin_settings'
      );
      for (const row of rows || []) {
        try {
          const parsed = JSON.parse(row.settings);
          this.updateMemorySettings(targetDb, row.pluginName, parsed);
        } catch {}
      }
      this.loadedSettingsDbs.add(dbKey);
    } catch {
      // Ignore during uninitialized or mock state
    }
  }

  public async provisionScope(scope: AppScope, force = false): Promise<void> {
    if (!scope || !scope.db) return;
    if (!force) {
      const existing = this.scopeProvisionPromises.get(scope);
      if (existing) {
        return existing;
      }
    }

    const task = this.doProvisionScope(scope).catch((err) => {
      if (this.scopeProvisionPromises.get(scope) === task) {
        this.scopeProvisionPromises.delete(scope);
      }
      throw err;
    });
    this.scopeProvisionPromises.set(scope, task);
    return task;
  }

  private async doProvisionScope(scope: AppScope): Promise<void> {
    await this.initSettingsTable(scope.db);

    // 1. Read _plugin_settings from scope.db FIRST so settingsCache & enabledPluginsCache
    //    are hydrated before any plugin collections, scoped lifecycle hooks, or onConfigUpdate run.
    const enabledPluginNames: string[] = [];
    try {
      if (typeof scope.db.all === 'function') {
        const rows = await scope.db.all<{ pluginName: string; settings: string }>(
          'SELECT pluginName, settings FROM _plugin_settings'
        );
        this.loadedSettingsDbs.add(this.getDbKey(scope.db));
        for (const row of rows || []) {
          try {
            const parsed = JSON.parse(row.settings);
            this.updateMemorySettings(scope.db, row.pluginName, parsed);
            if (parsed && parsed._enabled === true) {
              enabledPluginNames.push(row.pluginName);
            }
          } catch {}
        }
      }
    } catch {
      // Ignore during uninitialized state
    }

    // 2. If it's the default app, ensure all plugins registered via app.use() have collections provisioned
    const isDefaultScope = scope === this.app.defaultApp || scope.app.name === 'default' || scope.db === this.app.db;
    if (isDefaultScope) {
      for (const record of this.plugins.values()) {
        await this.provisionPluginForScope(record.plugin, scope);
      }
    }

    // 3. Auto-load & provision any official plugins enabled in scope.db, awaiting full readiness
    let registeredViaUse = false;
    for (const pluginName of enabledPluginNames) {
      try {
        let plugin = this.plugins.get(pluginName)?.plugin;
        if (!plugin) {
          const def = OFFICIAL_PLUGINS.find(
            (p) => p.name === pluginName || p.id === pluginName
          );
          if (def) {
            this.runtimeLoadedOfficialPlugins.add(def.name);
            plugin = def.factory();
            this.use(plugin, scope);
            registeredViaUse = true;
            await this.provisionPluginForScope(plugin, scope);
          }
        } else {
          await this.provisionPluginForScope(plugin, scope);
        }
      } catch {}
    }

    if (registeredViaUse && this.initialized) {
      await this.ensureInitialized();
    }
  }

  /**
   * Auto-load any official plugins previously enabled in _plugin_settings on startup
   */
  private async loadAutoEnabledPlugins(): Promise<void> {
    if (this.app.defaultApp) {
      await this.provisionScope(this.app.defaultApp);
    } else {
      await this.initSettingsTable(this.app.db);
    }

    if (this.app.apps) {
      try {
        const apps = await this.app.apps.registry.getAllApps();
        for (const app of apps) {
          if (app.name !== 'default') {
            // AppManager.get() triggers onScopeInit -> coalesced provisionScope(scope) once
            await this.app.apps.get(app.name);
          }
        }
      } catch {}
    }
  }

  /**
   * Initialize settings table for plugins if not already present
   */
  private async initSettingsTable(db?: DatabaseService): Promise<void> {
    const targetDb = db || this.app.db;
    try {
      if (targetDb && typeof targetDb.run === 'function') {
        const textType = targetDb.dialect ? targetDb.dialect.textType() : 'TEXT';
        const ddl = targetDb.dialect
          ? targetDb.dialect.createTableIfNotExists('_plugin_settings', `pluginName VARCHAR(255) PRIMARY KEY, settings ${textType} NOT NULL, updatedAt VARCHAR(50) NOT NULL`)
          : `CREATE TABLE IF NOT EXISTS _plugin_settings (pluginName VARCHAR(255) PRIMARY KEY, settings ${textType} NOT NULL, updatedAt VARCHAR(50) NOT NULL)`;
        await targetDb.run(ddl);
      }
    } catch {
      // Ignore during mock or container tests
    }
  }

  /**
   * Register Fastify routes for retrieving and updating plugin configuration
   */
  private registerConfigRoutes(): void {
    const fastify = this.app.server?.app;
    if (!fastify) return;

    const setupRoutes = (prefix = '/api') => {
      fastify.get(
        `${prefix}/plugins/available`,
        { preHandler: this.app.authMiddleware.requireAdmin() },
        async (req: FastifyRequest, reply: FastifyReply) => {
          const targetDb = (req as any).appScope?.db || this.app.db;
          await this.ensureSettingsLoaded(targetDb);
          return reply.send({
            plugins: this.getOfficialCatalog(targetDb),
          });
        }
      );

      fastify.post(
        `${prefix}/plugins/:name/enable`,
        { preHandler: this.app.authMiddleware.requireAdmin() },
        async (req: FastifyRequest, reply: FastifyReply) => {
          const { name } = req.params as { name: string };
          const targetScope = (req as any).appScope || this.app.defaultApp;
          try {
            const config = await this.enableOfficialPlugin(name, targetScope);
            return reply.send({
              success: true,
              message: `Plugin "${name}" enabled successfully`,
              config,
            });
          } catch (err: any) {
            const statusCode = err.statusCode || 400;
            return reply.status(statusCode).send({
              statusCode,
              message: err.message || `Failed to enable plugin "${name}"`,
            });
          }
        }
      );

      fastify.post(
        `${prefix}/plugins/:name/disable`,
        { preHandler: this.app.authMiddleware.requireAdmin() },
        async (req: FastifyRequest, reply: FastifyReply) => {
          const { name } = req.params as { name: string };
          const targetScope = (req as any).appScope || this.app.defaultApp;
          try {
            await this.disableOfficialPlugin(name, targetScope);
            return reply.send({
              success: true,
              message: `Plugin "${name}" disabled successfully`,
            });
          } catch (err: any) {
            const statusCode = err.statusCode || 400;
            return reply.status(statusCode).send({
              statusCode,
              message: err.message || `Failed to disable plugin "${name}"`,
            });
          }
        }
      );

      fastify.get(
        `${prefix}/plugins/:name/config`,
        { preHandler: this.app.authMiddleware.requireAdmin() },
        async (req: FastifyRequest, reply: FastifyReply) => {
          const { name } = req.params as { name: string };
          const targetDb = (req as any).appScope?.db || this.app.db;
          try {
            await this.ensureSettingsLoaded(targetDb);
            const config = this.getPluginConfig(name, targetDb);
            return reply.send(config);
          } catch (err: any) {
            const statusCode = err.statusCode || 404;
            return reply.status(statusCode).send({
              statusCode,
              message: err.message || `Plugin "${name}" not found`,
            });
          }
        }
      );

      fastify.put(
        `${prefix}/plugins/:name/config`,
        { preHandler: this.app.authMiddleware.requireAdmin() },
        async (req: FastifyRequest, reply: FastifyReply) => {
          const { name } = req.params as { name: string };
          const body = (req.body as any) || {};
          const targetDb = (req as any).appScope?.db || this.app.db;
          try {
            const updated = await this.updatePluginConfig(name, body, targetDb);
            return reply.send(updated);
          } catch (err: any) {
            const statusCode = err.statusCode || 400;
            return reply.status(statusCode).send({
              statusCode,
              message: err.message,
            });
          }
        }
      );
    };

    setupRoutes('/api');
    setupRoutes('/api/apps/:appId');
  }

  /**
   * Resolve raw effective configuration dictionary for internal plugin execution.
   * Resolves values from environment variables, database (_plugin_settings), code options, and defaults.
   * Unlike getPluginConfig, this preserves raw secrets required by plugins at runtime.
   */
  public getEffectiveConfig(name: string, db?: DatabaseService): Record<string, any> {
    const targetDb = db || this.app.db;
    let record = this.plugins.get(name);
    if (!record) {
      for (const rec of this.plugins.values()) {
        if (rec.plugin.adminNavItems?.some((i) => i.id === name)) {
          record = rec;
          name = rec.name;
          break;
        }
      }
    }
    if (!record && (name === 'webhooks' || name === 'chat-notifications')) {
      const aliasName = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
      record = this.plugins.get(aliasName);
      if (record) name = aliasName;
    }
    if (!record) {
      throw new NotFoundError(`Plugin "${name}" is not registered`);
    }

    const plugin = record.plugin;
    if (!plugin.configSchema?.fields || plugin.configSchema.fields.length === 0) {
      return {};
    }

    const dbKey = this.getDbKey(targetDb);
    let dbSettings: Record<string, any> = this.settingsCache.get(`${dbKey}:${name}`) || {};

    if (Object.keys(dbSettings).length === 0 && (name === 'webhooks' || name === 'chat-notifications')) {
      const altName = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
      dbSettings = this.settingsCache.get(`${dbKey}:${altName}`) || {};
    }

    const effective: Record<string, any> = {};
    for (const field of plugin.configSchema.fields) {
      let val: any = undefined;

      // 1. Environment Variable
      if (field.envKey && process.env[field.envKey] !== undefined && process.env[field.envKey] !== '') {
        val = process.env[field.envKey];
      }
      // 2. Database Settings
      else if (dbSettings[field.name] !== undefined) {
        val = dbSettings[field.name];
      }
      // 3. Code Options
      else if (
        plugin.codeOptions &&
        plugin.codeOptions[field.name] !== undefined &&
        plugin.codeOptions[field.name] !== ''
      ) {
        val = plugin.codeOptions[field.name];
      }
      // 4. Default Fallback
      else {
        val =
          field.defaultValue !== undefined
            ? field.defaultValue
            : (field.type === 'boolean'
                ? false
                : (field.type === 'select' && field.required && field.options && field.options.length > 0
                    ? (typeof field.options[0] === 'object' && field.options[0] !== null && 'value' in field.options[0]
                        ? field.options[0].value
                        : field.options[0])
                    : undefined));
      }

      if (val !== undefined && val !== '') {
        effective[field.name] = val;
      }
    }

    return effective;
  }

  /**
   * Option B: Resolve plugin configuration with strict environment & code precedence.
   * If a setting is defined via process.env, it is locked.
   * If not defined in env, it is editable via SQLite database (_plugin_settings).
   *
   * SECURITY: For fields of type 'password', raw secret values are NEVER returned in responses.
   * value is omitted (undefined), and hasValue indicates whether a secret is configured.
   */
  public getPluginConfig(name: string, db?: DatabaseService): PluginConfigResult {
    const targetDb = db || this.app.db;
    let record = this.plugins.get(name);
    if (!record) {
      for (const rec of this.plugins.values()) {
        if (rec.plugin.adminNavItems?.some((i) => i.id === name)) {
          record = rec;
          name = rec.name;
          break;
        }
      }
    }
    if (!record && (name === 'webhooks' || name === 'chat-notifications')) {
      const aliasName = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
      record = this.plugins.get(aliasName);
      if (record) name = aliasName;
    }
    if (!record) {
      throw new NotFoundError(`Plugin "${name}" is not registered`);
    }

    const plugin = record.plugin;
    if (!plugin.configSchema || !plugin.configSchema.fields || plugin.configSchema.fields.length === 0) {
      return {
        plugin: name,
        hasConfig: false,
        fields: [],
      };
    }

    const dbKey = this.getDbKey(targetDb);
    let dbSettings: Record<string, any> = this.settingsCache.get(`${dbKey}:${name}`) || {};

    if (Object.keys(dbSettings).length === 0 && (name === 'webhooks' || name === 'chat-notifications')) {
      const altName = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
      dbSettings = this.settingsCache.get(`${dbKey}:${altName}`) || {};
    }

    const fields: ResolvedPluginConfigField[] = plugin.configSchema.fields.map((field) => {
      let rawValue: any = undefined;
      let isLocked = false;
      let source: PluginConfigSource = 'default';
      let lockReason: string | undefined = undefined;

      // 1. Strict Option B: Check Environment Variable (The ONLY source that locks)
      if (field.envKey && process.env[field.envKey] !== undefined && process.env[field.envKey] !== '') {
        rawValue = process.env[field.envKey];
        isLocked = true;
        source = 'env';
        lockReason = `Managed by environment variable (${field.envKey})`;
      }
      // 2. Check Database Settings (Editable via Admin UI, overrides code fallbacks)
      else if (dbSettings[field.name] !== undefined) {
        rawValue = dbSettings[field.name];
        isLocked = false;
        source = 'db';
      }
      // 3. Programmatic Code Options / Fallback (Editable in UI)
      else if (
        plugin.codeOptions &&
        plugin.codeOptions[field.name] !== undefined &&
        plugin.codeOptions[field.name] !== ''
      ) {
        rawValue = plugin.codeOptions[field.name];
        isLocked = false;
        source = 'code';
      }
      // 4. Default Fallback
      else {
        rawValue =
          field.defaultValue !== undefined
            ? field.defaultValue
            : (field.type === 'boolean'
                ? false
                : (field.type === 'select' && field.required && field.options && field.options.length > 0
                    ? (typeof field.options[0] === 'object' && field.options[0] !== null && 'value' in field.options[0]
                        ? field.options[0].value
                        : field.options[0])
                    : undefined));
        isLocked = false;
        source = 'default';
      }

      // Security: Omit raw password values from responses and provide write-only hint
      if (field.type === 'password') {
        const hasValue = rawValue !== undefined && rawValue !== '' && rawValue !== null;
        return {
          ...field,
          value: undefined, // Omit raw secret from API and UI response!
          hasValue,
          maskedValue: hasValue ? '••••••••' : undefined,
          isLocked,
          source,
          lockReason,
        };
      }

      return {
        ...field,
        value: rawValue,
        isLocked,
        source,
        lockReason,
      };
    });

    return {
      plugin: name,
      hasConfig: true,
      fields,
    };
  }

  /**
   * Option B: Update plugin configuration from Admin UI.
   * Throws 400 Bad Request if trying to update any locked field.
   * Implements a write-only / unchanged-secret update path:
   *   - Password fields left empty or set to '••••••••' preserve existing secrets unchanged.
   *   - A non-empty string updates the secret in _plugin_settings.
   * Saves updates to _plugin_settings and fires onConfigUpdate on the plugin with effective settings.
   */
  public async updatePluginConfig(name: string, updates: Record<string, any>, db?: DatabaseService): Promise<PluginConfigResult> {
    const targetDb = db || this.app.db;
    let record = this.plugins.get(name);
    if (!record) {
      for (const rec of this.plugins.values()) {
        if (rec.plugin.adminNavItems?.some((i) => i.id === name)) {
          record = rec;
          name = rec.name;
          break;
        }
      }
    }
    if (!record && (name === 'webhooks' || name === 'chat-notifications')) {
      const aliasName = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
      record = this.plugins.get(aliasName);
      if (record) name = aliasName;
    }
    if (!record) {
      throw new NotFoundError(`Plugin "${name}" is not registered`);
    }

    await this.ensureSettingsLoaded(targetDb);
    const currentConfig = this.getPluginConfig(name, targetDb);
    if (!currentConfig.hasConfig) {
      throw new AppError(`Plugin "${name}" does not define a configuration schema`, 400);
    }

    const dbKey = this.getDbKey(targetDb);
    let dbSettings: Record<string, any> = { ...(this.settingsCache.get(`${dbKey}:${name}`) || {}) };

    if (Object.keys(dbSettings).length === 0 && (name === 'webhooks' || name === 'chat-notifications')) {
      const altName = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
      dbSettings = { ...(this.settingsCache.get(`${dbKey}:${altName}`) || {}) };
    }

    if (Object.keys(dbSettings).length === 0) {
      try {
        let row = await targetDb.get<{ settings: string }>(
          'SELECT settings FROM _plugin_settings WHERE pluginName = ?',
          name
        );
        if (!row && (name === 'webhooks' || name === 'chat-notifications')) {
          const altName = name === 'webhooks' ? 'chat-notifications' : 'webhooks';
          row = await targetDb.get<{ settings: string }>(
            'SELECT settings FROM _plugin_settings WHERE pluginName = ?',
            altName
          );
        }
        if (row?.settings) {
          dbSettings = JSON.parse(row.settings);
          this.updateMemorySettings(targetDb, name, dbSettings);
        }
      } catch {}
    }

    // Validate that no locked fields are being modified
    for (const [key, val] of Object.entries(updates)) {
      const field = currentConfig.fields.find((f) => f.name === key);
      if (!field) continue;

      if (field.isLocked) {
        // If unchanged placeholder or blank is passed for a locked field, ignore without error
        if (val === undefined || val === '' || val === null || val === '••••••••') {
          continue;
        }
        throw new AppError(
          `Field "${key}" is locked by ${field.lockReason || 'production environment'} and cannot be modified via UI.`,
          400
        );
      }

      // Write-only / unchanged-secret update path:
      if (field.type === 'password') {
        if (val === undefined || val === '' || val === null || val === '••••••••') {
          // Unchanged: preserve existing stored secret
          continue;
        }
        // Operator provided a new secret
        dbSettings[key] = String(val).trim();
        continue;
      }

      // Format/sanitize values for other field types
      let cleanedVal = val;
      if (field.type === 'number') {
        cleanedVal = val === '' ? undefined : Number(val);
      } else if (field.type === 'boolean') {
        cleanedVal = Boolean(val);
      } else if (field.type === 'select') {
        if (field.options && field.options.length > 0) {
          const matchedOpt = field.options.find((opt) => {
            const optVal = typeof opt === 'object' && opt !== null && 'value' in opt ? opt.value : opt;
            return String(optVal) === String(val);
          });
          if (matchedOpt) {
            const rawOptVal =
              typeof matchedOpt === 'object' && matchedOpt !== null && 'value' in matchedOpt
                ? matchedOpt.value
                : matchedOpt;
            cleanedVal = rawOptVal;
          } else if (val === '' || val === undefined || val === null) {
            if (field.required) {
              throw new AppError(`Field "${key}" is required.`, 400);
            }
            cleanedVal = undefined;
          } else {
            const allowedLabels = field.options.map((opt) => {
              const optVal = typeof opt === 'object' && opt !== null && 'value' in opt ? opt.value : opt;
              return JSON.stringify(optVal);
            });
            throw new AppError(
              `Invalid value "${val}" for select field "${key}". Allowed choices: ${allowedLabels.join(', ')}`,
              400
            );
          }
        }
      }
      if (cleanedVal === undefined) {
        delete dbSettings[key];
      } else {
        dbSettings[key] = cleanedVal;
      }
    }

    const now = new Date().toISOString();
    const upsertSql = targetDb.dialect.upsertSql(
      '_plugin_settings',
      ['pluginName', 'settings', 'updatedAt'],
      'pluginName',
      ['settings', 'updatedAt']
    );
    await targetDb.run(upsertSql, name, JSON.stringify(dbSettings), now);
    this.updateMemorySettings(targetDb, name, dbSettings);

    // Compute effective full configuration with raw secrets for runtime update
    const targetScope = this.findScopeForDb(targetDb);
    const isDefaultDb = !db || targetDb === this.app.db || targetScope?.app.name === 'default' || (targetScope && targetScope === this.app.defaultApp);

    if (isDefaultDb) {
      if (typeof record.plugin.onConfigUpdate === 'function') {
        const effectiveConfig = this.getEffectiveConfig(name, targetDb);
        await record.plugin.onConfigUpdate(effectiveConfig);
      }
    } else if (targetScope) {
      const key = this.getScopedHookKey(targetScope.app.name, name);
      let scopedEntry = this.scopedPlugins.get(key);
      if (!scopedEntry && this.isPluginEnabledInDb(name, targetDb)) {
        await this.provisionPluginForScope(record.plugin, targetScope);
        scopedEntry = this.scopedPlugins.get(key);
      }
      if (scopedEntry && typeof scopedEntry.plugin.onConfigUpdate === 'function') {
        const effectiveConfig = this.getEffectiveConfig(name, targetDb);
        await scopedEntry.plugin.onConfigUpdate(effectiveConfig);
      }
    }

    return this.getPluginConfig(name, targetDb);
  }

  /**
   * Clean up and destroy all plugins
   */
  public async dispose(): Promise<void> {
    for (const scopedEntry of this.scopedPlugins.values()) {
      if (typeof scopedEntry.plugin.onDestroy === 'function') {
        try {
          await scopedEntry.plugin.onDestroy(scopedEntry.context);
        } catch {}
      }
    }
    this.scopedPlugins.clear();

    for (const record of this.plugins.values()) {
      if (typeof record.plugin.onDestroy === 'function') {
        try {
          await record.plugin.onDestroy(record.context);
        } catch (e) {
          console.error(`[PluginManager] Error disposing plugin "${record.name}":`, e);
        }
      }
    }
    this.plugins.clear();
    this.pendingInits = [];
    this.deferredInitTasks = [];
    this.registeredFunctions.clear();
  }
}
