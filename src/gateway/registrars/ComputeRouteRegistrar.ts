import type { FastifyInstance } from 'fastify';
import type { RouteRegistrationContext } from '../../contracts/http';
import type { GatewayControllerBundle, IBuiltInRouteRegistrar } from './types';

/**
 * Compute Data Plane route registrar (`/api/v1/tenants/:tenantId/compute/*`).
 */
export class ComputeRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'compute';

  constructor(private readonly controllers: GatewayControllerBundle) {}

  private mountOnPrefix(app: FastifyInstance, prefix: string): void {
    const { authMiddleware, functionController } = this.controllers;
    if (!functionController) return;
    const requireAdmin = authMiddleware.requireAdmin();

    app.get(`${prefix}/functions`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.getFunctions(req, reply)
    );
    app.post(`${prefix}/functions`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.createFunction(req, reply)
    );
    app.get(`${prefix}/functions/stats`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.getStats(req, reply)
    );
    app.get(`${prefix}/functions/logs`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.getLogs(req, reply)
    );
    app.delete(`${prefix}/functions/logs`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.clearLogs(req, reply)
    );
    app.get(`${prefix}/functions/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.getFunction(req, reply)
    );
    app.patch(`${prefix}/functions/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.updateFunction(req, reply)
    );
    app.delete(`${prefix}/functions/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.deleteFunction(req, reply)
    );
    app.post(`${prefix}/functions/:id/test`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.testFunction(req, reply)
    );
    app.get(`${prefix}/functions/:id/logs`, { preHandler: requireAdmin }, (req: any, reply) =>
      functionController.getLogs(req, reply)
    );
    app.all(`${prefix}/functions/:name/invoke`, (req: any, reply) =>
      functionController.invoke(req, reply)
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
