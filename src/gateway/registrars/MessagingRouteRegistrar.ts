import type { FastifyInstance } from 'fastify';
import type { RouteRegistrationContext } from '../../contracts/http';
import type {
  GatewayControllerBundle,
  GatewayDynamicRouteBridge,
  IBuiltInRouteRegistrar,
} from './types';

/**
 * Messaging Data Plane route registrar (`/api/v1/tenants/:tenantId/messaging/*`).
 * Exposes Queues, Outbound Webhooks, and Realtime SSE endpoints.
 */
export class MessagingRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'messaging';

  constructor(
    private readonly controllers: GatewayControllerBundle,
    private readonly dynamicRoutes: GatewayDynamicRouteBridge
  ) {}

  private mountOnPrefix(app: FastifyInstance, prefix: string, enableWebhookPluginStatusShim: boolean): void {
    const { authMiddleware, queueController, webhookController, realtimeController } = this.controllers;
    const requireAdmin = authMiddleware.requireAdmin();
    const requireSuperAdmin = authMiddleware.requireSuperAdmin();

    // Realtime SSE
    app.get(`${prefix}/realtime`, (req, reply) => realtimeController.connect(req, reply));
    app.post(`${prefix}/realtime`, (req, reply) => realtimeController.setSubscriptions(req, reply));

    // Queues
    if (queueController) {
      const requireQueueSend = authMiddleware.requirePermission('queue', 'send', 'name');
      const requireQueueRead = authMiddleware.requirePermission('queue', 'read', 'name');
      const requireQueueDelete = authMiddleware.requirePermission('queue', 'delete', 'name');

      app.get(`${prefix}/queues`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.getQueues(req, reply)
      );
      app.post(`${prefix}/queues`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
        queueController.upsertQueue(req, reply)
      );
      app.get(`${prefix}/queues/stats`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.getStats(req, reply)
      );
      app.get(`${prefix}/queues/messages`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.getAllMessages(req, reply)
      );
      app.get(`${prefix}/queues/messages/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.getMessageById(req, reply)
      );
      app.post(`${prefix}/queues/cleanup`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.cleanupQueues(req, reply)
      );
      app.get(`${prefix}/queues/:name`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.getQueue(req, reply)
      );
      app.delete(`${prefix}/queues/:name`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.deleteQueue(req, reply)
      );
      app.post(`${prefix}/queues/:name/messages`, { preHandler: requireQueueSend }, (req: any, reply) =>
        queueController.sendMessage(req, reply)
      );
      app.get(`${prefix}/queues/:name/messages`, { preHandler: requireQueueRead }, (req: any, reply) =>
        queueController.getMessages(req, reply)
      );
      app.get(`${prefix}/queues/:name/messages/:id`, { preHandler: requireQueueRead }, (req: any, reply) =>
        queueController.getMessage(req, reply)
      );
      app.post(`${prefix}/queues/:name/messages/:id/ack`, { preHandler: requireQueueSend }, (req: any, reply) =>
        queueController.ackMessage(req, reply)
      );
      app.post(`${prefix}/queues/:name/messages/:id/nack`, { preHandler: requireQueueSend }, (req: any, reply) =>
        queueController.nackMessage(req, reply)
      );
      app.post(`${prefix}/queues/:name/messages/:id/touch`, { preHandler: requireQueueSend }, (req: any, reply) =>
        queueController.touchMessage(req, reply)
      );
      app.post(`${prefix}/queues/:name/messages/:id/skip`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.forceSkipMessage(req, reply)
      );
      app.post(`${prefix}/queues/:name/messages/:id/retry`, { preHandler: requireQueueSend }, (req: any, reply) =>
        queueController.retryMessage(req, reply)
      );
      app.delete(`${prefix}/queues/:name/messages/:id`, { preHandler: requireQueueDelete }, (req: any, reply) =>
        queueController.deleteMessage(req, reply)
      );
      app.post(`${prefix}/queues/:name/dlq/retry`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.retryDlq(req, reply)
      );
      app.delete(`${prefix}/queues/:name/purge`, { preHandler: requireAdmin }, (req: any, reply) =>
        queueController.purgeQueue(req, reply)
      );
    }

    // Outbound Webhooks
    if (webhookController) {
      app.get(`${prefix}/webhooks`, { preHandler: requireAdmin }, (req: any, reply) =>
        webhookController.getWebhooks(req, reply)
      );
      app.post(`${prefix}/webhooks`, { preHandler: requireAdmin }, (req: any, reply) =>
        webhookController.createWebhook(req, reply)
      );
      app.get(`${prefix}/webhooks/stats`, { preHandler: requireAdmin }, (req: any, reply) =>
        webhookController.getStats(req, reply)
      );
      app.get(`${prefix}/webhooks/deliveries`, { preHandler: requireAdmin }, (req: any, reply) =>
        webhookController.getDeliveries(req, reply)
      );
      app.delete(`${prefix}/webhooks/deliveries`, { preHandler: requireAdmin }, (req: any, reply) =>
        webhookController.clearDeliveries(req, reply)
      );
      app.get(`${prefix}/webhooks/deliveries/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
        webhookController.getDelivery(req, reply)
      );
      app.post(`${prefix}/webhooks/deliveries/:id/retry`, { preHandler: requireAdmin }, (req: any, reply) =>
        webhookController.retryDelivery(req, reply)
      );

      if (enableWebhookPluginStatusShim) {
        app.get(`${prefix}/webhooks/:id`, async (req: any, reply) => {
          const id = req.params.id;
          const urlPath = (req.url || '').split('?')[0];
          const matcher = this.dynamicRoutes.getMatcher();
          const handler = this.dynamicRoutes.getHandler();

          if (matcher && matcher('GET', urlPath) && handler) {
            (req as any)._handledByDynamicPlugin = true;
            const handled = await handler(req, reply);
            if (handled || reply.sent) return;
            (req as any)._handledByDynamicPlugin = false;
          }

          if (id === 'status') {
            if (handler) {
              (req as any)._handledByDynamicPlugin = true;
              const handled = await handler(req, reply);
              if (handled || reply.sent) return;
              (req as any)._handledByDynamicPlugin = false;
            }
            return reply.status(404).send({
              statusCode: 404,
              error: 'Not Found',
              message: 'Webhooks plugin status endpoint not found (plugin disabled or unconfigured)',
            });
          }

          await requireAdmin(req, reply);
          if (reply.sent) return;
          return webhookController.getWebhook(req, reply);
        });
        app.patch(`${prefix}/webhooks/:id`, { preHandler: requireAdmin }, async (req: any, reply) => {
          if (req.params.id === 'status') {
            return reply.status(404).send({ statusCode: 404, error: 'Not Found', message: 'Reserved plugin path' });
          }
          return webhookController.updateWebhook(req, reply);
        });
        app.delete(`${prefix}/webhooks/:id`, { preHandler: requireAdmin }, async (req: any, reply) => {
          if (req.params.id === 'status') {
            return reply.status(404).send({ statusCode: 404, error: 'Not Found', message: 'Reserved plugin path' });
          }
          return webhookController.deleteWebhook(req, reply);
        });
      } else {
        app.get(`${prefix}/webhooks/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
          webhookController.getWebhook(req, reply)
        );
        app.patch(`${prefix}/webhooks/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
          webhookController.updateWebhook(req, reply)
        );
        app.delete(`${prefix}/webhooks/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
          webhookController.deleteWebhook(req, reply)
        );
      }

      app.post(`${prefix}/webhooks/:id/test`, { preHandler: requireAdmin }, (req: any, reply) =>
        webhookController.testWebhook(req, reply)
      );
    }
  }

  public registerRoutes(ctx: RouteRegistrationContext): void {
    this.mountOnPrefix(ctx.app, ctx.prefix, false);
  }

  public registerTransitionalRoutes(app: FastifyInstance): void {
    this.mountOnPrefix(app, '/api', true);
    this.mountOnPrefix(app, '/api/apps/:appId', false);
  }
}
