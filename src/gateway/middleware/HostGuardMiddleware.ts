import type { FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode } from '@nodestackapp/contracts';
import { CloudErrorSerializer } from '../CloudErrorSerializer';
import type { MaintenanceMiddleware } from './MaintenanceMiddleware';

/**
 * Enforces control-plane isolation: rejects tenant-scoped credentials (JWTs or API keys)
 * from accessing host-level control-plane endpoints.
 */
export class HostGuardMiddleware {
  constructor(private readonly maintenance?: MaintenanceMiddleware) {}

  public handle(req: FastifyRequest, reply: FastifyReply): FastifyReply | void {
    if (!req.auth) return;

    const urlPath = (req.url || '').split('?')[0];
    const isV1ControlPlane = urlPath === '/api/v1/control' || urlPath.startsWith('/api/v1/control/');
    const isPublicV1ControlRoute =
      urlPath === '/api/v1/control/health' ||
      urlPath === '/api/v1/control/settings' ||
      urlPath === '/api/v1/control/openapi.json' ||
      urlPath.startsWith('/api/v1/control/admins/');

    const isLegacyHostEndpoint =
      urlPath.startsWith('/api/system') ||
      urlPath === '/api/apps' ||
      urlPath === '/api/apps/' ||
      /^\/api\/apps\/[^/]+(\/)?$/.test(urlPath);

    const requiresSuperAdmin = (isV1ControlPlane && !isPublicV1ControlRoute) || isLegacyHostEndpoint;
    if (!requiresSuperAdmin) return;

    if (!req.auth.isSuperAdmin || req.auth.isTenantScoped) {
      this.maintenance?.release(req);
      const message = req.auth.isApiKey
        ? 'Tenant-scoped API keys are not authorized to access host-level endpoints'
        : 'Tenant-scoped credentials are not authorized to access host-level endpoints';

      if (req.isV1Api) {
        return CloudErrorSerializer.send(reply, req, {
          statusCode: 403,
          code: ErrorCode.HOST_ACCESS_DENIED,
          message,
        });
      }

      return reply.status(403).send({
        statusCode: 403,
        error: 'Forbidden',
        message,
      });
    }
  }
}
