import type { IRouteRegistrar, RouteRegistrationContext } from '../../contracts/http';
import { TOKENS } from '../../kernel/di/Tokens';
import type { BackupController } from '../http/controllers/BackupController';
import type { AuthMiddleware } from '../http/middleware/AuthMiddleware';

/**
 * Control Plane Backup Route Registrar (`/api/v1/control/backups/*`, Super-Admin only).
 */
export class ControlPlaneBackupRouteRegistrar implements IRouteRegistrar {
  public readonly plane = 'control' as const;
  public readonly service = 'backups';

  public registerRoutes(ctx: RouteRegistrationContext): void {
    const { app, prefix, rootContainer } = ctx;
    const auth = rootContainer.get<AuthMiddleware>(TOKENS.AuthMiddleware);
    const ctrl = rootContainer.get<BackupController>(TOKENS.BackupController);
    const requireSuperAdmin = auth.requireSuperAdmin();

    app.get(`${prefix}/config`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.getConfig(req, reply)
    );
    app.put(`${prefix}/config`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.updateConfig(req, reply)
    );
    app.post(`${prefix}/config/test`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.testConfig(req, reply)
    );

    app.get(`${prefix}`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.listHostBackups(req, reply)
    );
    app.get(`${prefix}/topology`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.getHostTopology(req, reply)
    );
    app.post(`${prefix}`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.createHostBackup(req, reply)
    );
    app.get(`${prefix}/jobs/:jobId`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.getHostJob(req, reply)
    );
    app.post(`${prefix}/compact`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.compactHostBackups(req, reply)
    );
    app.post(`${prefix}/gc`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.gcHostBackups(req, reply)
    );
    app.post(`${prefix}/tenants/:tenantId/purge`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.purgeTenantBackups(req, reply)
    );
    app.delete(`${prefix}/:id`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.deleteHostBackup(req, reply)
    );

    app.get(`${prefix}/schedules`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.listHostSchedules(req, reply)
    );
    app.post(`${prefix}/schedules`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.createHostSchedule(req, reply)
    );
    app.patch(`${prefix}/schedules/:id`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.updateHostSchedule(req, reply)
    );
    app.delete(`${prefix}/schedules/:id`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.deleteHostSchedule(req, reply)
    );
  }
}

/**
 * Data Plane Backup Route Registrar (`/api/v1/tenants/:tenantId/datastore/backups/*`, Tenant Admin / `nsk_*`).
 */
export class DataPlaneBackupRouteRegistrar implements IRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'datastore';

  public registerRoutes(ctx: RouteRegistrationContext): void {
    const { app, prefix, rootContainer } = ctx;
    const auth = rootContainer.get<AuthMiddleware>(TOKENS.AuthMiddleware);
    const ctrl = rootContainer.get<BackupController>(TOKENS.BackupController);
    const requireAdmin = auth.requireAdmin();
    const requireSuperAdmin = auth.requireSuperAdmin();

    app.get(`${prefix}/backups`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.listTenantBackups(req, reply)
    );
    app.post(`${prefix}/backups`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.createTenantBackup(req, reply)
    );
    app.get(`${prefix}/backups/jobs/:jobId`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.getTenantJob(req, reply)
    );
    app.post(`${prefix}/backups/compact`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.compactTenantBackups(req, reply)
    );
    app.post(`${prefix}/backups/gc`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.gcTenantBackups(req, reply)
    );
    app.get(`${prefix}/backups/erasures`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.listTenantErasures(req, reply)
    );
    app.post(`${prefix}/backups/erasures`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.createTenantErasure(req, reply)
    );
    app.get(`${prefix}/backups/:id`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.inspectTenantBackup(req, reply)
    );
    app.post(`${prefix}/backups/:id/restore`, { preHandler: requireSuperAdmin }, (req, reply) =>
      ctrl.restoreTenantBackup(req, reply)
    );
    app.delete(`${prefix}/backups/:id`, { preHandler: requireAdmin }, (req, reply) =>
      ctrl.deleteTenantBackup(req, reply)
    );
  }
}
