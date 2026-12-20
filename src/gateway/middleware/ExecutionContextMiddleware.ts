import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ExecutionContext, type ExecutionContextData } from '../../kernel/context/ExecutionContext';
import { generateTraceId, type LogTraceContext, runWithLogContext } from '../../modules/observability/logger/LogContext';

/**
 * Enters both `ExecutionContext` and `LogContext` (`AsyncLocalStorage`) at the
 * earliest request boundary so `requestId`, `traceId`, `tenantId`, and `actorId`
 * automatically propagate across all downstream services, hooks, and logs.
 */
export class ExecutionContextMiddleware {
  public register(app: FastifyInstance): void {
    app.addHook('onRequest', (req: FastifyRequest, reply: FastifyReply, done) => {
      const headerReqId = req.headers['x-request-id'];
      const reqId =
        (typeof headerReqId === 'string' && headerReqId.trim()) ||
        (req.id as string) ||
        `req_${Math.random().toString(36).substring(2, 9)}`;
      const traceIdHeader = req.headers['x-trace-id'];
      const traceId =
        typeof traceIdHeader === 'string' && traceIdHeader.trim()
          ? traceIdHeader.trim()
          : generateTraceId();

      const urlPath = (req.url || '').split('?')[0];
      const isV1Api = urlPath === '/api/v1' || urlPath.startsWith('/api/v1/');
      const isControlPlane = urlPath === '/api/v1/control' || urlPath.startsWith('/api/v1/control/');

      const logCtx: LogTraceContext = { traceId, requestId: reqId };
      const execCtx: ExecutionContextData = { traceId, requestId: reqId };

      req._startTime = process.hrtime();
      req._reqId = reqId;
      req._traceId = traceId;
      req._logContext = logCtx;
      req.traceContext = execCtx;
      req.isV1Api = isV1Api;
      req.isControlPlane = isControlPlane;

      reply.header('x-request-id', reqId);
      reply.header('x-trace-id', traceId);

      ExecutionContext.run(execCtx, () => {
        runWithLogContext(logCtx, done);
      });
    });
  }
}
