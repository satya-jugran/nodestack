/**
 * Stable machine-readable error codes for NodeStack v3 Cloud Error Envelope.
 */
export const ErrorCode = {
  // General / Validation
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  BAD_REQUEST: 'BAD_REQUEST',
  CONFLICT: 'CONFLICT',
  RESOURCE_NOT_FOUND: 'RESOURCE_NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',

  // Control Plane / Tenancy
  TENANT_NOT_FOUND: 'TENANT_NOT_FOUND',
  TENANT_SUSPENDED: 'TENANT_SUSPENDED',
  HOST_ACCESS_DENIED: 'HOST_ACCESS_DENIED',

  // IAM / Auth / Authz
  IAM_UNAUTHENTICATED: 'IAM_UNAUTHENTICATED',
  IAM_TOKEN_INVALID: 'IAM_TOKEN_INVALID',
  IAM_TOKEN_EXPIRED: 'IAM_TOKEN_EXPIRED',
  IAM_ACCESS_DENIED: 'IAM_ACCESS_DENIED',
  IAM_ADMIN_REQUIRED: 'IAM_ADMIN_REQUIRED',
  IAM_SUPER_ADMIN_REQUIRED: 'IAM_SUPER_ADMIN_REQUIRED',
  IAM_ACCOUNT_DISABLED: 'IAM_ACCOUNT_DISABLED',

  // Quotas / Rate Limits / Idempotency
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  CONCURRENCY_LIMIT_EXCEEDED: 'CONCURRENCY_LIMIT_EXCEEDED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',

  // Datastore / Maintenance
  DATABASE_LOCKED: 'DATABASE_LOCKED',
  MAINTENANCE_IN_PROGRESS: 'MAINTENANCE_IN_PROGRESS',
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode] | (string & {});

export interface CloudErrorBody {
  readonly code: ErrorCodeValue;
  readonly message: string;
  readonly statusCode: number;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly details?: unknown;
}

export interface CloudErrorResponse {
  readonly error: CloudErrorBody;
}
