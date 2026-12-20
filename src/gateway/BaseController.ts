import type { FastifyRequest } from 'fastify';
import type { Container } from '../kernel/di/Container';
import type { ServiceIdentifier } from '../kernel/di/Token';
import type { AppScope } from '../control-plane/tenants/AppScope';
import { ExecutionContext, type ExecutionContextData } from '../kernel/context/ExecutionContext';
import { AppError } from '../kernel/errors/AppError';
import { ErrorCode } from '@nodestackapp/contracts';

/**
 * Shared OOP base class providing typed access to the resolved tenant DI container,
 * `AppScope`, and `ExecutionContext` without ad-hoc `req.appScope?.x || this.x` fallbacks.
 */
export abstract class BaseController {
  protected getTenantScope(req: FastifyRequest): AppScope {
    if (!req.appScope) {
      throw new AppError('Tenant context is not resolved for this request', 500, undefined, ErrorCode.INTERNAL_ERROR);
    }
    return req.appScope;
  }

  protected getTenantContainer(req: FastifyRequest): Container {
    const container = req.tenant || req.appScope?.container;
    if (!container) {
      throw new AppError('Tenant container is not resolved for this request', 500, undefined, ErrorCode.INTERNAL_ERROR);
    }
    return container;
  }

  protected resolveService<T>(req: FastifyRequest, token: ServiceIdentifier<T>): T {
    return this.getTenantContainer(req).get<T>(token);
  }

  protected getExecutionContext(): ExecutionContextData | undefined {
    return ExecutionContext.current();
  }

  protected getRequestId(req: FastifyRequest): string | undefined {
    return req._reqId || ExecutionContext.current()?.requestId;
  }

  protected getTraceId(req: FastifyRequest): string | undefined {
    return req._traceId || ExecutionContext.current()?.traceId;
  }
}
