import type { FastifyInstance } from 'fastify';
import type { RouteRegistrationContext } from '../../contracts/http';
import type { GatewayControllerBundle, GatewayRateLimiters, IBuiltInRouteRegistrar } from './types';

/**
 * Observability Data Plane route registrar (`/api/v1/tenants/:tenantId/observability/*`).
 * Exposes Logs, Audit Logs, Record History, and Analytics Metrics.
 */
export class ObservabilityRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'observability';

  constructor(
    private readonly controllers: GatewayControllerBundle,
    private readonly rateLimiters: GatewayRateLimiters
  ) {}

  private mountOnPrefix(app: FastifyInstance, prefix: string): void {
    const { authMiddleware, logController, auditLogController, analyticsController } = this.controllers;
    const requireAdmin = authMiddleware.requireAdmin();
    const ingestLimit = this.rateLimiters.logIngest;

    // Logs
    app.get(`${prefix}/logs`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.getLogs(req, reply)
    );
    app.get(`${prefix}/logs/groups`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.getGroups(req, reply)
    );
    app.get(`${prefix}/logs/histogram`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.getHistogram(req, reply)
    );
    app.get(`${prefix}/logs/stats`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.getStats(req, reply)
    );
    app.get(`${prefix}/logs/policies`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.getPolicies(req, reply)
    );
    app.put(`${prefix}/logs/policies`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.updatePolicy(req, reply)
    );
    app.post(`${prefix}/logs/archive`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.runArchive(req, reply)
    );
    app.get(`${prefix}/logs/tail`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.tail(req, reply)
    );
    app.post(`${prefix}/logs/ingest`, { preHandler: ingestLimit }, (req: any, reply) =>
      logController.ingest(req, reply)
    );
    app.delete(`${prefix}/logs`, { preHandler: requireAdmin }, (req: any, reply) =>
      logController.clearLogs(req, reply)
    );

    // Audit Logs
    if (auditLogController) {
      app.get(`${prefix}/audit-logs`, { preHandler: requireAdmin }, (req: any, reply) =>
        auditLogController.getGlobalLogs(req, reply)
      );
      app.get(`${prefix}/collections/:collection/records/:id/history`, { preHandler: requireAdmin }, (req: any, reply) =>
        auditLogController.getRecordHistory(req, reply)
      );
      app.post(`${prefix}/audit-logs/prune`, { preHandler: requireAdmin }, (req: any, reply) =>
        auditLogController.pruneLogs(req, reply)
      );
    }

    // Analytics Metrics
    if (analyticsController) {
      app.get(`${prefix}/metrics`, { preHandler: requireAdmin }, (req, reply) =>
        analyticsController.getMetrics(req, reply)
      );
    }
  }

  public registerRoutes(ctx: RouteRegistrationContext): void {
    this.mountOnPrefix(ctx.app, ctx.prefix);
  }

  public registerTransitionalRoutes(app: FastifyInstance): void {
    this.mountOnPrefix(app, '/api');
    this.mountOnPrefix(app, '/api/apps/:appId');
  }
}
