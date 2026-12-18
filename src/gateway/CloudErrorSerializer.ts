import type { FastifyReply, FastifyRequest } from 'fastify';
import { CloudErrorResponse, ErrorCode, type ErrorCodeValue } from '@nodestackapp/contracts';
import { AppError } from '../kernel/errors/AppError';
import { ExecutionContext } from '../kernel/context/ExecutionContext';

/**
 * Maps HTTP status codes to default machine-readable `ErrorCode` values.
 */
export function statusCodeToErrorCode(statusCode: number): ErrorCodeValue {
  switch (statusCode) {
    case 400:
      return ErrorCode.BAD_REQUEST;
    case 401:
      return ErrorCode.IAM_UNAUTHENTICATED;
    case 403:
      return ErrorCode.IAM_ACCESS_DENIED;
    case 404:
      return ErrorCode.RESOURCE_NOT_FOUND;
    case 405:
      return ErrorCode.METHOD_NOT_ALLOWED;
    case 409:
      return ErrorCode.CONFLICT;
    case 429:
      return ErrorCode.RATE_LIMIT_EXCEEDED;
    case 501:
      return ErrorCode.NOT_IMPLEMENTED;
    case 503:
      return ErrorCode.SERVICE_UNAVAILABLE;
    default:
      return statusCode >= 500 ? ErrorCode.INTERNAL_ERROR : ErrorCode.BAD_REQUEST;
  }
}

/**
 * Builds a canonical NodeStack v3 `CloudErrorResponse` envelope:
 *   `{ error: { code, message, statusCode, requestId?, traceId?, details? } }`
 */
export class CloudErrorSerializer {
  public static build(
    params: {
      statusCode: number;
      code?: ErrorCodeValue;
      message: string;
      details?: unknown;
    },
    req?: FastifyRequest
  ): CloudErrorResponse {
    const ctx = ExecutionContext.current();
    const requestId = req?._reqId || ctx?.requestId;
    const traceId = req?._traceId || ctx?.traceId;
    const code = params.code || statusCodeToErrorCode(params.statusCode);

    return {
      error: {
        code,
        message: params.message,
        statusCode: params.statusCode,
        ...(requestId ? { requestId } : {}),
        ...(traceId ? { traceId } : {}),
        ...(params.details !== undefined ? { details: params.details } : {}),
      },
    };
  }

  public static fromError(error: unknown, req?: FastifyRequest): { statusCode: number; body: CloudErrorResponse } {
    if (error instanceof AppError) {
      return {
        statusCode: error.statusCode,
        body: CloudErrorSerializer.build(
          {
            statusCode: error.statusCode,
            code: error.code || statusCodeToErrorCode(error.statusCode),
            message: error.message,
            details: error.data,
          },
          req
        ),
      };
    }

    const errAny = error as any;
    const statusCode =
      typeof errAny?.statusCode === 'number' && errAny.statusCode >= 400 && errAny.statusCode <= 599
        ? errAny.statusCode
        : 500;
    const explicitCode =
      typeof errAny?.code === 'string' && errAny.code.trim().length > 0 && !errAny.code.startsWith('FST_')
        ? (errAny.code as ErrorCodeValue)
        : errAny?.validation
          ? ErrorCode.VALIDATION_ERROR
          : statusCodeToErrorCode(statusCode);
    const message =
      statusCode >= 500 && !errAny?.expose && !errAny?.message
        ? 'Internal server error'
        : String(errAny?.message || 'Internal server error');
    const details = errAny?.validation || errAny?.data;

    return {
      statusCode,
      body: CloudErrorSerializer.build(
        {
          statusCode,
          code: explicitCode,
          message,
          details,
        },
        req
      ),
    };
  }

  public static send(
    reply: FastifyReply,
    req: FastifyRequest,
    params: {
      statusCode: number;
      code?: ErrorCodeValue;
      message: string;
      details?: unknown;
    }
  ): FastifyReply {
    const envelope = CloudErrorSerializer.build(params, req);
    if (envelope.error.requestId) {
      reply.header('x-request-id', envelope.error.requestId);
    }
    if (envelope.error.traceId) {
      reply.header('x-trace-id', envelope.error.traceId);
    }
    return reply.status(params.statusCode).send(envelope);
  }
}
