import type { FastifyInstance } from 'fastify';
import type { RouteRegistrationContext } from '../../contracts/http';
import type { GatewayControllerBundle, IBuiltInRouteRegistrar } from './types';

/**
 * Workflows Data Plane route registrar (`/api/v1/tenants/:tenantId/workflows/*`).
 */
export class WorkflowsRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'workflows';

  constructor(private readonly controllers: GatewayControllerBundle) {}

  private mountOnPrefix(app: FastifyInstance, prefix: string): void {
    const { authMiddleware, flowController } = this.controllers;
    if (!flowController) return;
    const requireAdmin = authMiddleware.requireAdmin();

    app.get(`${prefix}/flows`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.getFlows(req, reply)
    );
    app.post(`${prefix}/flows`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.createFlow(req, reply)
    );
    app.get(`${prefix}/flows/executions`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.getExecutions(req, reply)
    );
    app.get(`${prefix}/flows/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.getFlow(req, reply)
    );
    app.patch(`${prefix}/flows/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.updateFlow(req, reply)
    );
    app.delete(`${prefix}/flows/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.deleteFlow(req, reply)
    );
    app.post(`${prefix}/flows/:id/execute`, (req: any, reply) =>
      flowController.executeFlow(req, reply)
    );
    app.get(`${prefix}/flows/:id/executions`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.getExecutions(req, reply)
    );
    app.get(`${prefix}/flows/executions/:executionId`, (req: any, reply) =>
      flowController.getExecution(req, reply)
    );
    app.post(`${prefix}/flows/executions/:executionId/resume`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.resumeExecution(req, reply)
    );
    app.post(`${prefix}/flows/executions/:executionId/abort`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.abortExecution(req, reply)
    );
    app.post(`${prefix}/flows/executions/recover`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.recoverExecutions(req, reply)
    );
    app.delete(`${prefix}/flows/:id/executions`, { preHandler: requireAdmin }, (req: any, reply) =>
      flowController.clearExecutions(req, reply)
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
