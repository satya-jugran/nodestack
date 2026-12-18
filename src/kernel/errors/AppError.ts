import {
  CloudErrorResponse,
  ErrorCode,
  ErrorCodeValue,
} from '@nodestackapp/contracts';

function defaultCodeForStatus(statusCode: number): ErrorCodeValue {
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
    case 422:
      return ErrorCode.VALIDATION_ERROR;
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

function resolveCode(
  explicitCode: ErrorCodeValue | undefined,
  data: any,
  fallbackStatus: number
): ErrorCodeValue {
  if (explicitCode) return explicitCode;
  if (data && typeof data === 'object' && typeof data.code === 'string' && data.code.trim()) {
    return data.code.trim();
  }
  return defaultCodeForStatus(fallbackStatus);
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCodeValue;
  public readonly data?: any;

  constructor(
    message: string,
    statusCode = 400,
    data?: any,
    code?: ErrorCodeValue
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = resolveCode(code, data, statusCode);
    this.data = data;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public toCloudError(meta?: { requestId?: string; traceId?: string }): CloudErrorResponse {
    return {
      error: {
        code: this.code,
        message: this.message,
        statusCode: this.statusCode,
        ...(meta?.requestId ? { requestId: meta.requestId } : {}),
        ...(meta?.traceId ? { traceId: meta.traceId } : {}),
        ...(this.data !== undefined ? { details: this.data } : {}),
      },
    };
  }
}

export class ValidationError extends AppError {
  constructor(message: string, data?: any, code?: ErrorCodeValue) {
    super(message, 422, data, code || (data?.code ? undefined : ErrorCode.VALIDATION_ERROR));
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized', data?: any, code?: ErrorCodeValue) {
    super(message, 401, data, code || (data?.code ? undefined : ErrorCode.IAM_UNAUTHENTICATED));
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden', data?: any, code?: ErrorCodeValue) {
    super(message, 403, data, code || (data?.code ? undefined : ErrorCode.IAM_ACCESS_DENIED));
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', data?: any, code?: ErrorCodeValue) {
    super(message, 404, data, code || (data?.code ? undefined : ErrorCode.RESOURCE_NOT_FOUND));
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Conflict', data?: any, code?: ErrorCodeValue) {
    super(message, 409, data, code || (data?.code ? undefined : ErrorCode.CONFLICT));
  }
}

export class RateLimitError extends AppError {
  constructor(message = 'Too many requests', data?: any, code?: ErrorCodeValue) {
    super(message, 429, data, code || (data?.code ? undefined : ErrorCode.RATE_LIMIT_EXCEEDED));
  }
}

export class QuotaExceededError extends AppError {
  constructor(message = 'Tenant quota exceeded', data?: any, code?: ErrorCodeValue) {
    super(message, 429, data, code || (data?.code ? undefined : ErrorCode.QUOTA_EXCEEDED));
  }
}

export class ConcurrencyLimitError extends AppError {
  constructor(
    message = 'Concurrency limit reached. Please retry shortly.',
    data?: any,
    code?: ErrorCodeValue
  ) {
    super(message, 429, data, code || (data?.code ? undefined : ErrorCode.CONCURRENCY_LIMIT_EXCEEDED));
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'Service temporarily unavailable', data?: any, code?: ErrorCodeValue) {
    super(message, 503, data, code || (data?.code ? undefined : ErrorCode.SERVICE_UNAVAILABLE));
  }
}
