import type { FastifyInstance } from 'fastify';
import type { RouteRegistrationContext } from '../../contracts/http';
import type { GatewayControllerBundle, IBuiltInRouteRegistrar } from './types';

/**
 * Object Storage Data Plane route registrar (`/api/v1/tenants/:tenantId/storage/*`).
 */
export class StorageRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'storage';

  constructor(private readonly controllers: GatewayControllerBundle) {}

  private mountOnPrefix(app: FastifyInstance, prefix: string): void {
    const { fileController } = this.controllers;
    app.get(`${prefix}/files/:collection/:recordId/:filename`, (req: any, reply) =>
      fileController.getFile(req, reply)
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
