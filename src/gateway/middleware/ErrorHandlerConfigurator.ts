import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode } from '@nodestackapp/contracts';
import { AppError } from '../../kernel/errors/AppError';
import type { LogService } from '../../modules/observability/logger/LogService';
import type { AdminUIService } from '../admin/AdminUIService';
import { CloudErrorSerializer } from '../CloudErrorSerializer';
import { getPrincipalCollectionTag } from './RequestLoggerMiddleware';
import type { GatewayDynamicRouteBridge } from '../registrars/types';

/**
 * Installs Fastify's global error and 404 handlers, emitting canonical
 * `CloudErrorResponse` envelopes on `/api/v1/*` and serving Admin UI SPA fallbacks on `/_/*`.
 */
export class ErrorHandlerConfigurator {
  constructor(
    private readonly logService: LogService,
    private readonly adminUiService: AdminUIService,
    private readonly dynamicRoutes: GatewayDynamicRouteBridge,
    private readonly serveAdminUi: boolean = true
  ) {}

  public register(app: FastifyInstance): void {
    app.setErrorHandler((error: any, req: FastifyRequest, reply: FastifyReply) => {
      const status = error instanceof AppError ? error.statusCode : error?.statusCode || 500;
      if (status >= 500) {
        console.error('[HttpGateway] Internal error:', error);
        const targetLogs = req?.appScope?.logs || this.logService;
        targetLogs?.emit(
          {
            category: 'http',
            stream: 'error-handler',
            level: 'error',
            message: error?.message || 'Internal server error',
            traceId: req?._traceId,
            requestId: req?._reqId,
            appName: req?.appScope?.app?.name || 'default',
            method: req?.method || '',
            url: req?.url || '',
            status,
            ip: req?.ip,
            authId: req?.auth?.id,
            authCollection: getPrincipalCollectionTag(req?.auth),
            data: {
              code: error?.code,
              stack: typeof error?.stack === 'string' ? error.stack.slice(0, 2000) : undefined,
            },
          },
          { skipConsole: true }
        );
      }

      if (req.isV1Api) {
        const serialized = CloudErrorSerializer.fromError(error, req);
        return reply.status(serialized.statusCode).send(serialized.body);
      }

      if (error instanceof AppError) {
        return reply.status(error.statusCode).send({
          statusCode: error.statusCode,
          ...(error.code ? { code: error.code } : {}),
          message: error.message,
          data: error.data,
        });
      }

      return reply.status(status).send({
        statusCode: status,
        message: error?.message || 'Internal server error',
      });
    });

    app.setNotFoundHandler(async (req: FastifyRequest, reply: FastifyReply) => {
      const dynamicHandler = this.dynamicRoutes.getHandler();
      if (dynamicHandler) {
        try {
          const handled = await dynamicHandler(req, reply);
          if (handled) return;
        } catch (err: any) {
          if (req.isV1Api) {
            const serialized = CloudErrorSerializer.fromError(err, req);
            return reply.status(serialized.statusCode).send(serialized.body);
          }
          const status = err.statusCode || 500;
          return reply.status(status).send({
            statusCode: status,
            message: err.message || 'Internal server error',
          });
        }
      }

      if (this.serveAdminUi && req.url.startsWith('/_/')) {
        reply.header('Content-Type', 'text/html; charset=utf-8');
        return reply.send(this.adminUiService.getHtml());
      }

      if (req.isV1Api) {
        return CloudErrorSerializer.send(reply, req, {
          statusCode: 404,
          code: ErrorCode.RESOURCE_NOT_FOUND,
          message: `Route ${req.method}:${req.url} not found`,
        });
      }

      return reply.status(404).send({
        statusCode: 404,
        error: 'Not Found',
        message: `Route ${req.method}:${req.url} not found`,
      });
    });
  }
}
