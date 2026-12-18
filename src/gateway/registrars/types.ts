import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IRouteRegistrar, RouteRegistrationContext } from '../../contracts/http';
import type { AuthMiddleware } from '../../http/middleware/AuthMiddleware';
import type { AuthController } from '../../http/controllers/AuthController';
import type { IamUserController } from '../../http/controllers/IamUserController';
import type { PolicyController } from '../../http/controllers/PolicyController';
import type { ApiKeyController } from '../../http/controllers/ApiKeyController';
import type { CollectionController } from '../../http/controllers/CollectionController';
import type { RecordController } from '../../http/controllers/RecordController';
import type { FileController } from '../../http/controllers/FileController';
import type { RealtimeController } from '../../http/controllers/RealtimeController';
import type { LogController } from '../../http/controllers/LogController';
import type { HealthController } from '../../http/controllers/HealthController';
import type { AnalyticsController } from '../../http/controllers/AnalyticsController';
import type { TemplateController } from '../../http/controllers/TemplateController';
import type { SnapshotController } from '../../http/controllers/SnapshotController';
import type { AuditLogController } from '../../http/controllers/AuditLogController';
import type { WebhookController } from '../../http/controllers/WebhookController';
import type { FunctionController } from '../../http/controllers/FunctionController';
import type { FlowController } from '../../http/controllers/FlowController';
import type { QueueController } from '../../http/controllers/QueueController';
import type { CronController } from '../../http/controllers/CronController';
import type { DatabaseController } from '../../http/controllers/DatabaseController';
import type { AppController } from '../../http/controllers/AppController';
import type { TypeGenerator } from '../../schema/TypeGenerator';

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
 * Extended internal registrar supporting optional transitional unversioned mounting
 * during Phases 4–6 before Admin UI and Client SDK migrate exclusively to `/api/v1/*`.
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
