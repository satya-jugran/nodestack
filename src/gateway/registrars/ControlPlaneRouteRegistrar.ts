import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RouteRegistrationContext } from '../../contracts/http';
import type { GatewayControllerBundle, GatewayRateLimiters, IBuiltInRouteRegistrar } from './types';

/**
 * Control Plane route registrar (`/api/v1/control/*`).
 * Manages host-level tenant lifecycle, database connections, health/settings, and super-admin auth.
 */
export class ControlPlaneRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'control' as const;
  public readonly service = 'control';

  constructor(
    private readonly controllers: GatewayControllerBundle,
    private readonly rateLimiters: GatewayRateLimiters
  ) {}

  public registerRoutes(ctx: RouteRegistrationContext): void {
    const { app, prefix } = ctx;
    const { authMiddleware, healthController, authController, appController, databaseController } =
      this.controllers;

    const requireSuperAdmin = authMiddleware.requireSuperAdmin();
    const requireSuperAdminOrInitial = authMiddleware.requireSuperAdminOrInitialSetup();
    const regLimit = this.rateLimiters.registration;
    const verLimit = this.rateLimiters.verification;

    // Health & Settings
    app.get(`${prefix}/health`, (req, reply) => healthController.getHealth(req, reply));
    app.get(`${prefix}/settings`, (req, reply) => healthController.getSettings(req, reply));

    // Super-Admin Bootstrap, Auth & Lifecycle Management
    app.get(`${prefix}/admins/has-admins`, (req, reply) => authController.hasAdmins(req, reply));
    app.post(`${prefix}/admins/create-initial`, { preHandler: [regLimit, requireSuperAdminOrInitial] }, (req, reply) =>
      authController.createInitialAdmin(req, reply)
    );
    app.post(`${prefix}/admins/request-verification`, { preHandler: verLimit }, (req, reply) =>
      authController.requestAdminVerification(req, reply)
    );
    app.post(`${prefix}/admins/confirm-verification`, { preHandler: verLimit }, (req, reply) =>
      authController.confirmAdminVerification(req, reply)
    );
    app.post(`${prefix}/admins/auth-with-password`, (req, reply) => authController.adminLogin(req, reply));
    app.get(`${prefix}/admins/me`, (req, reply) => authController.getAdminMe(req, reply));
    app.patch(`${prefix}/admins/me`, (req: any, reply) => authController.updateAdminMe(req, reply));
    app.get(`${prefix}/admins`, { preHandler: requireSuperAdmin }, (req, reply) =>
      authController.listAdmins(req, reply)
    );
    app.post(`${prefix}/admins`, { preHandler: [regLimit, requireSuperAdminOrInitial] }, (req, reply) =>
      authController.createAdmin(req, reply)
    );
    app.get(`${prefix}/admins/:id`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
      authController.getAdmin(req, reply)
    );
    app.patch(`${prefix}/admins/:id`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
      authController.updateAdmin(req, reply)
    );
    app.delete(`${prefix}/admins/:id`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
      authController.deleteAdmin(req, reply)
    );
    app.post(`${prefix}/admins/:id/revoke-sessions`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
      authController.revokeAdminSessions(req, reply)
    );

    // Tenant Management (Super-Admin only)
    if (appController) {
      const bindTenantParam = (req: FastifyRequest) => {
        const params = req.params as any;
        if (params && params.tenantId && !params.appId) {
          params.appId = params.tenantId;
        }
      };

      app.get(`${prefix}/tenants`, { preHandler: requireSuperAdmin }, (req, reply) =>
        appController.list(req, reply)
      );
      app.post(`${prefix}/tenants`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
        appController.create(req, reply)
      );
      app.get(`${prefix}/tenants/:tenantId`, { preHandler: requireSuperAdmin }, (req: any, reply) => {
        bindTenantParam(req);
        return appController.getOne(req, reply);
      });
      app.patch(`${prefix}/tenants/:tenantId`, { preHandler: requireSuperAdmin }, (req: any, reply) => {
        bindTenantParam(req);
        return appController.update(req, reply);
      });
      app.delete(`${prefix}/tenants/:tenantId`, { preHandler: requireSuperAdmin }, (req: any, reply) => {
        bindTenantParam(req);
        return appController.delete(req, reply);
      });
      app.post(`${prefix}/tenants/ecommerce-demo/reset`, { preHandler: requireSuperAdmin }, (req, reply) =>
        appController.resetDemo(req, reply)
      );
    }

    // Host Database Management (Super-Admin only)
    if (databaseController) {
      app.get(`${prefix}/database/status`, { preHandler: requireSuperAdmin }, (req, reply) =>
        databaseController.getStatus(req, reply)
      );
      app.get(`${prefix}/database/migration-progress`, { preHandler: requireSuperAdmin }, (req, reply) =>
        databaseController.getMigrationProgress(req, reply)
      );
      app.post(`${prefix}/database/test`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
        databaseController.testConnection(req, reply)
      );
      app.post(`${prefix}/database/switch`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
        databaseController.switchDatabase(req, reply)
      );
    }
  }

  public registerTransitionalRoutes(app: FastifyInstance): void {
    const { authMiddleware, healthController, authController, appController, databaseController } =
      this.controllers;

    const requireSuperAdmin = authMiddleware.requireSuperAdmin();
    const requireSuperAdminOrInitial = authMiddleware.requireSuperAdminOrInitialSetup();
    const regLimit = this.rateLimiters.registration;
    const verLimit = this.rateLimiters.verification;

    app.get('/api/health', (req, reply) => healthController.getHealth(req, reply));
    app.get('/api/settings', (req, reply) => healthController.getSettings(req, reply));

    app.get('/api/admins/has-admins', (req, reply) => authController.hasAdmins(req, reply));
    app.post('/api/admins/create-initial', { preHandler: [regLimit, requireSuperAdminOrInitial] }, (req, reply) =>
      authController.createInitialAdmin(req, reply)
    );
    app.post('/api/admins/request-verification', { preHandler: verLimit }, (req, reply) =>
      authController.requestAdminVerification(req, reply)
    );
    app.post('/api/admins/confirm-verification', { preHandler: verLimit }, (req, reply) =>
      authController.confirmAdminVerification(req, reply)
    );
    app.post('/api/admins/auth-with-password', (req, reply) => authController.adminLogin(req, reply));
    app.get('/api/admins/me', (req, reply) => authController.getAdminMe(req, reply));
    app.patch('/api/admins/me', (req: any, reply) => authController.updateAdminMe(req, reply));
    app.get('/api/admins', { preHandler: requireSuperAdmin }, (req, reply) =>
      authController.listAdmins(req, reply)
    );
    app.post('/api/admins', { preHandler: [regLimit, requireSuperAdminOrInitial] }, (req, reply) =>
      authController.createAdmin(req, reply)
    );
    app.get('/api/admins/:id', { preHandler: requireSuperAdmin }, (req: any, reply) =>
      authController.getAdmin(req, reply)
    );
    app.patch('/api/admins/:id', { preHandler: requireSuperAdmin }, (req: any, reply) =>
      authController.updateAdmin(req, reply)
    );
    app.delete('/api/admins/:id', { preHandler: requireSuperAdmin }, (req: any, reply) =>
      authController.deleteAdmin(req, reply)
    );
    app.post('/api/admins/:id/revoke-sessions', { preHandler: requireSuperAdmin }, (req: any, reply) =>
      authController.revokeAdminSessions(req, reply)
    );

    if (appController) {
      app.get('/api/apps', { preHandler: requireSuperAdmin }, (req, reply) => appController.list(req, reply));
      app.post('/api/apps', { preHandler: requireSuperAdmin }, (req: any, reply) => appController.create(req, reply));
      app.get('/api/apps/:appId', { preHandler: requireSuperAdmin }, (req: any, reply) => appController.getOne(req, reply));
      app.patch('/api/apps/:appId', { preHandler: requireSuperAdmin }, (req: any, reply) => appController.update(req, reply));
      app.delete('/api/apps/:appId', { preHandler: requireSuperAdmin }, (req: any, reply) => appController.delete(req, reply));
    }

    if (databaseController) {
      app.get('/api/system/database/status', { preHandler: requireSuperAdmin }, (req, reply) =>
        databaseController.getStatus(req, reply)
      );
      app.get('/api/system/database/migration-progress', { preHandler: requireSuperAdmin }, (req, reply) =>
        databaseController.getMigrationProgress(req, reply)
      );
      app.post('/api/system/database/test', { preHandler: requireSuperAdmin }, (req: any, reply) =>
        databaseController.testConnection(req, reply)
      );
      app.post('/api/system/database/switch', { preHandler: requireSuperAdmin }, (req: any, reply) =>
        databaseController.switchDatabase(req, reply)
      );
    }
  }
}
