import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { LogService } from '../../modules/observability/logger/LogService';
import type { MaintenanceMiddleware } from './MaintenanceMiddleware';

export function getPrincipalCollectionTag(auth?: any): string | undefined {
  if (!auth) return undefined;
  if (auth.isApiKey) return '_api_keys';
  if (auth.isAdmin && !auth.elevatedByPolicy) return '_admins';
  return '_users';
}

/**
 * Emits structured HTTP access logs on response completion and ensures
 * maintenance gate tracking is always finalized.
 */
export class RequestLoggerMiddleware {
  constructor(
    private readonly config: ConfigService,
    private readonly logService: LogService,
    private readonly maintenance?: MaintenanceMiddleware
  ) {}

  public handle(req: FastifyRequest, reply: FastifyReply): void {
    this.maintenance?.release(req);

    // Skip logging successful CORS preflight OPTIONS responses
    if (req.method === 'OPTIONS' && reply.statusCode < 400 && Boolean(req.corsPreflightEnabled)) {
      return;
    }

    const startTime = req._startTime;
    let duration = 0;
    if (startTime) {
      const diff = process.hrtime(startTime);
      duration = diff[0] * 1000 + diff[1] / 1e6;
    }

    const logEntry = {
      category: 'http' as const,
      stream: 'api',
      traceId: req._traceId,
      requestId: req._reqId,
      appName: req.appScope?.app?.name || 'default',
      method: req.method,
      url: req.url,
      status: reply.statusCode,
      duration,
      ip: req.ip,
      authId: req.auth?.id,
      authCollection: getPrincipalCollectionTag(req.auth),
      userAgent: req.headers['user-agent'],
    };

    const targetLogs = req.appScope?.logs || this.logService;
    targetLogs.logRequest(logEntry);
    if (targetLogs !== this.logService && this.config?.logMirrorTenantLogs) {
      this.logService.logRequest(logEntry, { skipConsole: true });
    }
  }
}
