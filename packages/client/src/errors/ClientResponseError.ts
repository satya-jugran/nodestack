import type { CloudErrorBody } from '@nodestackapp/contracts';

export interface ClientResponseErrorOptions {
  url?: string;
  status?: number;
  code?: string;
  requestId?: string;
  traceId?: string;
  details?: unknown;
  data?: any;
  isAbort?: boolean;
  originalError?: any;
  message?: string;
}

/**
 * Standardized client response error representing failed HTTP requests
 * or network exceptions when interacting with NodeStack v3 (`/api/v1/*`).
 * Natively unpacks `CloudErrorResponse` envelopes (`{ error: { code, message, statusCode, requestId, traceId, details } }`).
 */
export class ClientResponseError extends Error {
  public readonly url: string;
  public readonly status: number;
  public readonly code?: string;
  public readonly requestId?: string;
  public readonly traceId?: string;
  public readonly details?: unknown;
  public readonly data: any;
  public readonly isAbort: boolean;
  public readonly originalError?: any;

  constructor(options: ClientResponseErrorOptions = {}) {
    const cloudErr: Partial<CloudErrorBody> | undefined =
      options.data && typeof options.data === 'object' && options.data.error && typeof options.data.error === 'object'
        ? options.data.error
        : undefined;

    const status = options.status || (typeof cloudErr?.statusCode === 'number' ? cloudErr.statusCode : 0);
    const message =
      options.message ||
      (typeof cloudErr?.message === 'string' && cloudErr.message) ||
      (typeof options.data?.message === 'string' && options.data.message) ||
      (status > 0 ? `NodeStack request failed with status ${status}` : 'NodeStack network request failed');

    super(message);
    this.name = this.constructor.name;
    this.url = options.url || '';
    this.status = status;
    this.code =
      options.code ??
      (typeof cloudErr?.code === 'string'
        ? cloudErr.code
        : typeof options.data?.code === 'string'
          ? options.data.code
          : typeof options.data?.data?.code === 'string'
            ? options.data.data.code
            : undefined);
    this.requestId =
      options.requestId ?? (typeof cloudErr?.requestId === 'string' ? cloudErr.requestId : undefined);
    this.traceId =
      options.traceId ?? (typeof cloudErr?.traceId === 'string' ? cloudErr.traceId : undefined);
    this.details = options.details !== undefined ? options.details : cloudErr?.details;
    this.data = options.data || {};
    this.isAbort = Boolean(options.isAbort);
    this.originalError = options.originalError;

    // Restore prototype chain
    Object.setPrototypeOf(this, ClientResponseError.prototype);
  }

  public toJSON() {
    return {
      name: this.name,
      message: this.message,
      url: this.url,
      status: this.status,
      ...(this.code ? { code: this.code } : {}),
      ...(this.requestId ? { requestId: this.requestId } : {}),
      ...(this.traceId ? { traceId: this.traceId } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
      data: this.data,
      isAbort: this.isAbort,
    };
  }
}
