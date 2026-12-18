import { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import findMyWay from 'find-my-way';
import type { IPluginHost } from '../../contracts/plugins';
import type { HttpMethod, PluginRouteOptions } from '../../core/plugins/types';

export interface DynamicRouteEntry {
  method: string;
  path: string;
  handler: RouteHandlerMethod;
  options: Record<string, any>;
  preParsing?: any;
  preValidation?: any;
  preHandler?: any;
  preSerialization?: any;
  onSend?: any;
  onResponse?: any;
  onError?: any;
  schema?: any;
  pluginName?: string;
}

/**
 * Manages runtime-registered plugin routes via `find-my-way` alongside Fastify
 * pre-boot route registration and route teardown when plugins are disabled.
 */
export class DynamicRouteTable {
  private readonly dynamicRouter = findMyWay({ defaultRoute: (_req: any, res: any) => res.end() });
  private readonly dynamicRoutesMap = new Map<string, DynamicRouteEntry>();

  constructor(private readonly host: IPluginHost) {}

  /**
   * Resolve declarative auth policy options into Fastify preHandler middleware.
   */
  public resolveRouteOptions(rawOptions?: PluginRouteOptions): Record<string, any> {
    const options: Record<string, any> = { ...(rawOptions || {}) };
    const authPolicy = options.auth || (options.requireAdmin ? 'admin' : undefined);

    const authPreHandler = this.resolveAuthPreHandler(authPolicy);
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

  public isFastifyBooted(fastify: any): boolean {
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

  public registerPluginRoute(
    pluginName: string,
    method: HttpMethod,
    path: string,
    handler: RouteHandlerMethod,
    options: PluginRouteOptions,
    isPluginActive: () => boolean
  ): void {
    const fastify = this.host.server.app;
    const resolvedOptions = this.resolveRouteOptions(options);

    const routeHandler: RouteHandlerMethod = async (req, reply) => {
      if (!isPluginActive()) {
        return reply.status(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: `Route ${req.method}:${req.url} not found (plugin disabled)`,
        });
      }
      return handler.call(this.host.server.app, req, reply);
    };

    const registerBoth = (routePath: string) => {
      this.registerDynamicRoute(method, routePath, routeHandler, resolvedOptions, pluginName);
      if (!this.isFastifyBooted(fastify)) {
        this.registerOnFastify(fastify, method, routePath, resolvedOptions, routeHandler);
      }
    };

    registerBoth(path);
    if (path.startsWith('/api/') && !path.startsWith('/api/apps/')) {
      registerBoth(path.replace(/^\/api\//, '/api/apps/:appId/'));
    }
  }

  public findDynamicRoute(method: string, path: string): DynamicRouteEntry | null {
    const match = this.dynamicRouter.find(method.toUpperCase() as any, path);
    if (!match) return null;
    return (match.store || (match.handler as any)?.routeData || match.handler) as DynamicRouteEntry;
  }

  public registerDynamicRoute(
    method: HttpMethod,
    path: string,
    handler: RouteHandlerMethod,
    options: Record<string, any> = {},
    pluginName?: string
  ): void {
    if (this.isFastifyBooted(this.host?.server?.app)) {
      const unsupportedOptions = ['constraints'].filter((key) => key in options);
      if (unsupportedOptions.length > 0) {
        throw new Error(
          `[PluginManager] Unsupported route option(s) [${unsupportedOptions.join(', ')}] for runtime route "${method} ${path}". Runtime routes cannot use these options.`
        );
      }
    }

    const m = method.toUpperCase();
    const routeKey = `${m}:${path}`;
    const item: DynamicRouteEntry = {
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
      // Route may already be registered
    }
  }

  public async handleDynamicRoute(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    const urlPath = req.url.split('?')[0];
    const match = this.dynamicRouter.find(req.method as any, urlPath);
    if (!match) return false;

    const routeData = (match.store || (match.handler as any)?.routeData || match.handler) as any;
    const handler =
      typeof routeData?.handler === 'function'
        ? routeData.handler
        : typeof match.handler === 'function'
          ? match.handler
          : null;
    if (!handler) return false;

    (req as any).params = { ...((req as any).params || {}), ...match.params };
    const fastify = this.host.server.app;

    try {
      if (await this.runRequestHooks(fastify, routeData.preValidation, req, reply)) return true;
      if (await this.runRequestHooks(fastify, routeData.preHandler, req, reply)) return true;

      let result = await handler.call(fastify, req, reply);

      if (!reply.sent && result !== undefined) {
        result = await this.runPayloadHooks(fastify, routeData.preSerialization, req, reply, result);
        result = await this.runPayloadHooks(fastify, routeData.onSend, req, reply, result);
        if (!reply.sent && result !== undefined) {
          reply.send(result);
        }
      }

      await this.runLifecycleHooks(fastify, routeData.onResponse, req, reply);
      return true;
    } catch (err: any) {
      await this.runErrorHooks(fastify, routeData.onError, req, reply, err);
      throw err;
    }
  }

  public removeRoutesForPlugin(pluginName: string): void {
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

  private resolveAuthPreHandler(authPolicy?: string): any {
    if (authPolicy === 'admin') return this.host.authMiddleware.requireAdmin();
    if (authPolicy === 'adminOrInitial') return this.host.authMiddleware.requireAdminOrInitialSetup();
    if (authPolicy === 'auth' || authPolicy === 'user') return this.host.authMiddleware.requireAuth();
    return null;
  }

  private registerOnFastify(
    fastify: FastifyInstance,
    method: HttpMethod,
    path: string,
    resolvedOptions: Record<string, any>,
    routeHandler: RouteHandlerMethod
  ): void {
    try {
      const m = method.toLowerCase();
      if (typeof (fastify as any)[m] === 'function') {
        (fastify as any)[m](path, resolvedOptions, routeHandler);
      } else {
        fastify.route({
          method: method as any,
          url: path,
          handler: routeHandler,
          ...resolvedOptions,
        });
      }
    } catch {
      // Already booted fallback to dynamicRouter
    }
  }

  private async runRequestHooks(
    fastify: FastifyInstance,
    hooks: any,
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<boolean> {
    if (!hooks) return false;
    const list = Array.isArray(hooks) ? hooks : [hooks];
    for (const fn of list) {
      await fn.call(fastify, req, reply);
      if (reply.sent) return true;
    }
    return false;
  }

  private async runPayloadHooks(
    fastify: FastifyInstance,
    hooks: any,
    req: FastifyRequest,
    reply: FastifyReply,
    payload: any
  ): Promise<any> {
    if (!hooks) return payload;
    const list = Array.isArray(hooks) ? hooks : [hooks];
    let result = payload;
    for (const fn of list) {
      result = await fn.call(fastify, req, reply, result);
    }
    return result;
  }

  private async runLifecycleHooks(
    fastify: FastifyInstance,
    hooks: any,
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    if (!hooks) return;
    const list = Array.isArray(hooks) ? hooks : [hooks];
    for (const fn of list) {
      await fn.call(fastify, req, reply);
    }
  }

  private async runErrorHooks(
    fastify: FastifyInstance,
    hooks: any,
    req: FastifyRequest,
    reply: FastifyReply,
    err: any
  ): Promise<void> {
    if (!hooks) return;
    const list = Array.isArray(hooks) ? hooks : [hooks];
    for (const fn of list) {
      await fn.call(fastify, req, reply, err);
    }
  }
}
