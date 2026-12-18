import type { FastifyInstance } from 'fastify';
import type { RouteRegistrationContext } from '../../contracts/http';
import type { GatewayControllerBundle, IBuiltInRouteRegistrar } from './types';

/**
 * Scheduler Data Plane route registrar (`/api/v1/tenants/:tenantId/scheduler/*`).
 */
export class SchedulerRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'scheduler';

  constructor(private readonly controllers: GatewayControllerBundle) {}

  private mountOnPrefix(app: FastifyInstance, prefix: string): void {
    const { authMiddleware, cronController } = this.controllers;
    if (!cronController) return;
    const requireAdmin = authMiddleware.requireAdmin();
    const requireCronRead = authMiddleware.requirePermission('cron', 'read', 'id');
    const requireCronTrigger = authMiddleware.requirePermission('cron', 'trigger', 'id');

    app.post(`${prefix}/cron/preview`, { preHandler: requireAdmin }, (req: any, reply) =>
      cronController.getPreview(req, reply)
    );
    app.get(`${prefix}/cron/stats`, { preHandler: requireCronRead }, (req: any, reply) =>
      cronController.getStats(req, reply)
    );
    app.get(`${prefix}/cron/schedules`, { preHandler: requireCronRead }, (req: any, reply) =>
      cronController.getSchedules(req, reply)
    );
    app.post(`${prefix}/cron/schedules`, { preHandler: requireAdmin }, (req: any, reply) =>
      cronController.createSchedule(req, reply)
    );
    app.get(`${prefix}/cron/schedules/:id`, { preHandler: requireCronRead }, (req: any, reply) =>
      cronController.getSchedule(req, reply)
    );
    app.patch(`${prefix}/cron/schedules/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      cronController.updateSchedule(req, reply)
    );
    app.delete(`${prefix}/cron/schedules/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      cronController.deleteSchedule(req, reply)
    );
    app.post(`${prefix}/cron/schedules/:id/trigger`, { preHandler: requireCronTrigger }, (req: any, reply) =>
      cronController.triggerSchedule(req, reply)
    );
    app.get(`${prefix}/cron/runs`, { preHandler: requireCronRead }, (req: any, reply) =>
      cronController.getRuns(req, reply)
    );
    app.delete(`${prefix}/cron/runs`, { preHandler: requireAdmin }, (req: any, reply) =>
      cronController.clearRuns(req, reply)
    );
  }

  public registerRoutes(ctx: RouteRegistrationContext): void {
    this.mountOnPrefix(ctx.app, ctx.prefix);
  }

  public registerTransitionalRoutes(app: FastifyInstance): void {
    this.mountOnPrefix(app, '/api');
    this.mountOnPrefix(app, '/api/apps/:appId');
  }
}
