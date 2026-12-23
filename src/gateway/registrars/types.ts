import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IRouteRegistrar, RouteRegistrationContext } from '../../contracts/http';
import type { AuthMiddleware } from '../http/middleware/AuthMiddleware';
import type { AuthController } from '../http/controllers/AuthController';
import type { IamUserController } from '../http/controllers/IamUserController';
import type { PolicyController } from '../http/controllers/PolicyController';
import type { ApiKeyController } from '../http/controllers/ApiKeyController';
import type { CollectionController } from '../http/controllers/CollectionController';
import type { RecordController } from '../http/controllers/RecordController';
import type { FileController } from '../http/controllers/FileController';
import type { RealtimeController } from '../http/controllers/RealtimeController';
import type { LogController } from '../http/controllers/LogController';
import type { HealthController } from '../http/controllers/HealthController';
import type { AnalyticsController } from '../http/controllers/AnalyticsController';
import type { TemplateController } from '../http/controllers/TemplateController';
import type { SnapshotController } from '../http/controllers/SnapshotController';
import type { AuditLogController } from '../http/controllers/AuditLogController';
import type { WebhookController } from '../http/controllers/WebhookController';
import type { FunctionController } from '../http/controllers/FunctionController';
import type { FlowController } from '../http/controllers/FlowController';
import type { QueueController } from '../http/controllers/QueueController';
import type { CronController } from '../http/controllers/CronController';
import type { DatabaseController } from '../http/controllers/DatabaseController';
import type { AppController } from '../http/controllers/AppController';
import type { TypeGenerator } from '../../modules/datastore/schema/TypeGenerator';

export interface GatewayRateLimiters {
  registration: (req: FastifyRequest, reply: FastifyReply) => Promise<any> | void;
  verification: (req: FastifyRequest, reply: FastifyReply) => Promise<any> | void;
  logIngest: (req: FastifyRequest, reply: FastifyReply) => Promise<any> | void;
}

export interface GatewayDynamicRouteBridge {
  getHandler(): ((req: FastifyRequest, reply: FastifyReply) => Promise<boolean>) | undefined;
  getMatcher(): ((method: string, path: string) => any) | undefined;
}

export interface GatewayControllerBundle {
  authMiddleware: AuthMiddleware;
  authController: AuthController;
  iamUserController?: IamUserController;
  policyController?: PolicyController;
  apiKeyController?: ApiKeyController;
  collectionController: CollectionController;
  recordController: RecordController;
  fileController: FileController;
  realtimeController: RealtimeController;
  logController: LogController;
  healthController: HealthController;
  analyticsController?: AnalyticsController;
  templateController?: TemplateController;
  snapshotController?: SnapshotController;
  auditLogController?: AuditLogController;
  webhookController?: WebhookController;
  functionController?: FunctionController;
  flowController?: FlowController;
  queueController?: QueueController;
  cronController?: CronController;
  databaseController?: DatabaseController;
  appController?: AppController;
  typeGenerator?: TypeGenerator;
}

/**
 * Extended internal registrar supporting optional opt-in transitional unversioned mounting
 * for v2 `/api/*` compatibility (disabled by default in v3; opt-in via `--enable-legacy-routes`).
 */
export interface IBuiltInRouteRegistrar extends IRouteRegistrar {
  registerTransitionalRoutes?(app: FastifyInstance, ctx: RouteRegistrationContext): void;
}

const HTTP_ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);

/**
 * Wraps Fastify route registration methods so `async` handlers that call `reply.send(...)`
 * and resolve to `undefined` always return `reply` to Fastify. This prevents Fastify from
 * prematurely sending an empty response while async `onSend` hooks (such as `IdempotencyMiddleware`)
 * are still awaiting persistence.
 */
export function withSafeReplyReturn(app: FastifyInstance): FastifyInstance {
  return new Proxy(app, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && HTTP_ROUTE_METHODS.has(prop)) {
        return (...args: any[]) => {
          const lastIdx = args.length - 1;
          if (lastIdx >= 1 && typeof args[lastIdx] === 'function') {
            const origHandler = args[lastIdx];
            args[lastIdx] = async (req: any, reply: FastifyReply) => {
              const res = await origHandler(req, reply);
              return res !== undefined ? res : reply;
            };
          }
          return (target as any)[prop](...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

/**
 * Wraps Fastify route registration methods for opt-in transitional `/api/*` routes so every
 * response (including `preHandler` 401/403/429 rejections) carries RFC 8594 deprecation metadata
 * pointing callers to `/api/v1/*`, while skipping responses delegated to dynamic plugin handlers.
 */
export function withLegacyDeprecationHeader(app: FastifyInstance): FastifyInstance {
  const onSendDeprecation = async (req: FastifyRequest, reply: FastifyReply, payload: any) => {
    if (!(req as any)._handledByDynamicPlugin) {
      reply.header('Deprecation', 'true');
      reply.header('Link', '</api/v1/control/openapi.json>; rel="successor-version"');
    }
    return payload;
  };

  return new Proxy(app, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && HTTP_ROUTE_METHODS.has(prop)) {
        return (...args: any[]) => {
          if (args.length === 2 && typeof args[1] === 'function') {
            return (target as any)[prop](args[0], { onSend: onSendDeprecation }, args[1]);
          }
          if (args.length >= 3 && args[1] && typeof args[1] === 'object') {
            const opts = { ...args[1] };
            if (!opts.onSend) {
              opts.onSend = onSendDeprecation;
            } else if (Array.isArray(opts.onSend)) {
              opts.onSend = [...opts.onSend, onSendDeprecation];
            } else {
              opts.onSend = [opts.onSend, onSendDeprecation];
            }
            return (target as any)[prop](args[0], opts, ...args.slice(2));
          }
          return (target as any)[prop](...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
