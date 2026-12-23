import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { Readable } from 'stream';
import multipart from '@fastify/multipart';
import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../kernel/di/Container';
import { MULTI_TOKENS } from '../kernel/di/Tokens';
import type { IRouteRegistrar } from '../contracts/http';
import { ExecutionContext } from '../kernel/context/ExecutionContext';
import type { ConfigService } from '../kernel/config/ConfigService';
import type { LogService } from '../modules/observability/logger/LogService';
import type { AdminUIService } from './admin/AdminUIService';
import type { DocsService } from './admin/DocsService';
import type { MaintenanceGate } from '../kernel/maintenance/MaintenanceGate';
import type { AppManager } from '../control-plane/tenants/AppManager';
import type { AppResolutionMiddleware } from './http/middleware/AppResolutionMiddleware';
import { ChaosMiddleware } from './http/middleware/ChaosMiddleware';
import { ExecutionContextMiddleware } from './middleware/ExecutionContextMiddleware';
import { CorsConfigurator } from './middleware/CorsConfigurator';
import { RateLimitConfigurator } from './middleware/RateLimitConfigurator';
import { ErrorHandlerConfigurator } from './middleware/ErrorHandlerConfigurator';
import { TenantScopeMiddleware } from './middleware/TenantScopeMiddleware';
import { MaintenanceMiddleware } from './middleware/MaintenanceMiddleware';
import { HostGuardMiddleware } from './middleware/HostGuardMiddleware';
import { IdempotencyMiddleware } from './middleware/IdempotencyMiddleware';
import {
  RequestLoggerMiddleware,
  getPrincipalCollectionTag,
} from './middleware/RequestLoggerMiddleware';
import {
  createBuiltInRouteRegistrars,
  type GatewayControllerBundle,
  type GatewayDynamicRouteBridge,
  type GatewayRateLimiters,
  type IBuiltInRouteRegistrar,
} from './registrars';
import { withLegacyDeprecationHeader, withSafeReplyReturn } from './registrars/types';

export interface HttpGatewayOptions {
  readonly rootContainer: Container;
  readonly config: ConfigService;
  readonly logService: LogService;
  readonly controllers: GatewayControllerBundle;
  readonly adminUiService: AdminUIService;
  readonly docsService?: DocsService;
  readonly chaosMiddleware?: ChaosMiddleware;
  readonly maintenanceGate?: MaintenanceGate;
  readonly appManager?: AppManager;
  readonly appResolutionMiddleware?: AppResolutionMiddleware;
  /** RuntimeRole governing which planes (control vs data) are mounted on this gateway. Default: `'all-in-one'`. */
  readonly role?: RuntimeRole;
  /** Mounts deprecated transitional unversioned `/api/*` routes alongside `/api/v1/*`. Default: `false` (v3 serves `/api/v1/*` exclusively unless opted in). */
  readonly enableTransitionalLegacyRoutes?: boolean;
}

/**
 * Thin, versioned, plane-separated Fastify HTTP Gateway.
 *
 * - Control Plane: `/api/v1/control/*` (host-scoped, super-admin guarded; mounted in `all-in-one` and `control-plane` roles)
 * - Data Plane: `/api/v1/tenants/:tenantId/<service>/*` (fail-closed tenant resolution; mounted in `all-in-one` and `api-gateway` roles)
 * - Extensible via multi-bound `MULTI_TOKENS.RouteRegistrar` contributions
 * - Enforces `ExecutionContext`, `CloudErrorResponse` envelope, and `Idempotency-Key`
 */
export class HttpGateway {
  public readonly app: FastifyInstance;
  public readonly role: RuntimeRole;
  public readonly chaosMiddleware: ChaosMiddleware;
  public readonly maintenanceGate?: MaintenanceGate;

  private readonly rootContainer: Container;
  private readonly config: ConfigService;
  private readonly controllers: GatewayControllerBundle;
  private readonly adminUiService: AdminUIService;
  private readonly docsService?: DocsService;
  private readonly enableTransitionalLegacyRoutes: boolean;

  private readonly tenantScopeMiddleware?: TenantScopeMiddleware;
  private readonly maintenanceMiddleware: MaintenanceMiddleware;
  private readonly hostGuardMiddleware: HostGuardMiddleware;
  private readonly requestLoggerMiddleware: RequestLoggerMiddleware;
  private readonly rateLimiters: GatewayRateLimiters;
  private readonly dynamicBridge: GatewayDynamicRouteBridge;
  private readonly mountedRegistrars = new Set<IRouteRegistrar>();

  private dynamicRouteHandler?: (req: FastifyRequest, reply: FastifyReply) => Promise<boolean>;
  private dynamicRouteMatcher?: (method: string, path: string) => any;

  constructor(options: HttpGatewayOptions) {
    this.rootContainer = options.rootContainer;
    this.config = options.config;
    this.controllers = options.controllers;
    this.adminUiService = options.adminUiService;
    this.docsService = options.docsService;
    this.role = options.role || 'all-in-one';
    this.maintenanceGate = options.maintenanceGate;
    this.chaosMiddleware = options.chaosMiddleware || new ChaosMiddleware(options.config);
    this.enableTransitionalLegacyRoutes = options.enableTransitionalLegacyRoutes === true;

    if (options.appManager) {
      this.tenantScopeMiddleware = new TenantScopeMiddleware(
        options.appManager,
        options.appResolutionMiddleware
      );
    }
    this.maintenanceMiddleware = new MaintenanceMiddleware(options.maintenanceGate);
    this.hostGuardMiddleware = new HostGuardMiddleware(this.maintenanceMiddleware);
    this.requestLoggerMiddleware = new RequestLoggerMiddleware(
      this.config,
      options.logService,
      this.maintenanceMiddleware
    );
    this.dynamicBridge = {
      getHandler: () => this.dynamicRouteHandler,
      getMatcher: () => this.dynamicRouteMatcher,
    };

    this.app = fastify({
      logger: false,
      trustProxy: this.config.trustProxy,
    });

    new ExecutionContextMiddleware().register(this.app);
    new CorsConfigurator(this.config).register(this.app);
    this.rateLimiters = new RateLimitConfigurator().register(this.app);
    this.setupParsers();
    this.setupHooks();
    new IdempotencyMiddleware(this.rootContainer).register(this.app);
    this.setupBuiltInRoutes();
    this.mountRouteRegistrars();
    new ErrorHandlerConfigurator(
      options.logService,
      this.adminUiService,
      this.dynamicBridge,
      this.shouldMountPlane('control')
    ).register(this.app);
  }

  public shouldMountPlane(plane: 'control' | 'data'): boolean {
    if (this.role === 'all-in-one') return true;
    if (this.role === 'control-plane') return plane === 'control';
    if (this.role === 'api-gateway') return plane === 'data';
    return false;
  }

  public setDynamicRouteHandler(handler: (req: FastifyRequest, reply: FastifyReply) => Promise<boolean>): void {
    this.dynamicRouteHandler = handler;
  }

  public setDynamicRouteMatcher(matcher: (method: string, path: string) => any): void {
    this.dynamicRouteMatcher = matcher;
  }

  private setupParsers(): void {
    this.app.register(multipart, {
      limits: { fileSize: 100 * 1024 * 1024 },
    });

    this.app.addContentTypeParser(['text/csv', 'text/plain'], { parseAs: 'string' }, (_req, body, done) => {
      done(null, body);
    });

    this.app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body: string, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(body)));
      } catch (err: any) {
        done(err, undefined);
      }
    });
  }

  private setupHooks(): void {
    this.app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
      if (this.tenantScopeMiddleware) {
        const res = await this.tenantScopeMiddleware.handle(req, reply);
        if (reply.sent || res !== undefined) return res;
      }

      const maintRes = await this.maintenanceMiddleware.handle(req, reply);
      if (reply.sent || maintRes !== undefined) return maintRes;

      const authRes = await this.controllers.authMiddleware.handle(req, reply);
      if (req.auth) {
        ExecutionContext.patch({ actorId: req.auth.id, principal: req.auth });
        if (req._logContext) {
          req._logContext.actorId = req.auth.id;
          req._logContext.actorCollection = getPrincipalCollectionTag(req.auth);
        }
      }
      if (reply.sent || authRes !== undefined) return authRes ?? reply;

      const guardRes = this.hostGuardMiddleware.handle(req, reply);
      if (reply.sent || guardRes !== undefined) return guardRes ?? reply;

      if (this.chaosMiddleware) {
        const shortCircuited = await this.chaosMiddleware.handle(req, reply);
        if (shortCircuited || reply.sent) {
          if (req.raw?.destroyed) {
            this.maintenanceMiddleware.release(req);
          }
          return reply;
        }
      }

      if (req.method === 'GET') {
        const urlPath = (req.url || '').split('?')[0];
        if (urlPath === '/api/webhooks/status' && this.dynamicRouteMatcher?.('GET', urlPath) && this.dynamicRouteHandler) {
          const handled = await this.dynamicRouteHandler(req, reply);
          if (handled || reply.sent) return reply;
        }
      }
    });

    this.app.addHook('preParsing', async (req: FastifyRequest, reply: FastifyReply, payload: any) => {
      const contentType = (req.headers['content-type'] as string) || '';
      if (contentType.includes('multipart/form-data')) return payload;

      const urlPath = (req.url || '').split('?')[0];
      const dynamicRoute = this.dynamicRouteMatcher ? this.dynamicRouteMatcher(req.method, urlPath) : null;
      if (!dynamicRoute) return payload;

      const chunks: Buffer[] = [];
      for await (const chunk of payload) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      const buf = Buffer.concat(chunks);
      req.rawBody = buf.toString('utf8');

      let stream: any = Readable.from([buf]);
      if (dynamicRoute.preParsing) {
        const hooks = Array.isArray(dynamicRoute.preParsing) ? dynamicRoute.preParsing : [dynamicRoute.preParsing];
        for (const hook of hooks) {
          stream = await hook(req, reply, stream);
        }
      }
      return stream;
    });

    this.app.addHook('onResponse', async (req: FastifyRequest, reply: FastifyReply) => {
      this.requestLoggerMiddleware.handle(req, reply);
    });

    this.app.addHook('onError', async (req: FastifyRequest) => {
      this.maintenanceMiddleware.release(req);
    });
  }

  private setupBuiltInRoutes(): void {
    // Role-neutral liveness probe available on every HTTP-serving role (all-in-one, control-plane, api-gateway)
    if (this.shouldMountPlane('control') || this.shouldMountPlane('data')) {
      const safeApp = withSafeReplyReturn(this.app);
      safeApp.get('/api/v1/health', (req, reply) => this.controllers.healthController.getHealth(req, reply));
    }

    const builtInRegistrars = createBuiltInRouteRegistrars(
      this.controllers,
      this.rateLimiters,
      this.dynamicBridge
    );
    for (const registrar of builtInRegistrars) {
      this.mountSingleRegistrar(registrar);
    }

    if (this.docsService) {
      this.docsService.registerRoutes(this.app, {
        enableTransitionalLegacyRoutes: this.enableTransitionalLegacyRoutes,
        role: this.role,
      });
    }
    this.adminUiService.registerRoutes(this.app, {
      enableTransitionalLegacyRoutes: this.enableTransitionalLegacyRoutes,
      role: this.role,
      requireSuperAdmin: this.controllers.authMiddleware.requireSuperAdmin(),
    });
  }

  public isLegacyRoutesEnabled(): boolean {
    return this.enableTransitionalLegacyRoutes;
  }

  /**
   * Mounts all `MULTI_TOKENS.RouteRegistrar` instances registered on the root container
   * (idempotent: already-mounted registrars are skipped).
   */
  public mountRouteRegistrars(): void {
    const registrars = this.rootContainer.getAll<IRouteRegistrar>(MULTI_TOKENS.RouteRegistrar);
    for (const registrar of registrars) {
      this.mountSingleRegistrar(registrar);
    }
  }

  private mountSingleRegistrar(registrar: IRouteRegistrar | IBuiltInRouteRegistrar): void {
    if (!registrar || this.mountedRegistrars.has(registrar)) return;
    if (!this.shouldMountPlane(registrar.plane)) return;
    this.mountedRegistrars.add(registrar);

    const prefix =
      registrar.plane === 'control'
        ? registrar.service === 'control'
          ? '/api/v1/control'
          : `/api/v1/control/${registrar.service}`
        : `/api/v1/tenants/:tenantId/${registrar.service}`;

    const safeApp = withSafeReplyReturn(this.app);
    const ctx = {
      app: safeApp,
      rootContainer: this.rootContainer,
      prefix,
    };

    registrar.registerRoutes(ctx);

    if (
      this.enableTransitionalLegacyRoutes &&
      'registerTransitionalRoutes' in registrar &&
      registrar.registerTransitionalRoutes
    ) {
      registrar.registerTransitionalRoutes(withLegacyDeprecationHeader(safeApp), ctx);
    }
  }

  public async listen(port = this.config.port, host = this.config.host): Promise<string> {
    return this.app.listen({ port, host });
  }

  public async close(): Promise<string | void> {
    await this.app.close();
  }

  public inject(opts: any): Promise<any> {
    return this.app.inject(opts);
  }
}
