export interface ClientResponseErrorOptions {
  url?: string;
  status?: number;
  code?: string;
  data?: any;
  isAbort?: boolean;
  originalError?: any;
  message?: string;
}

/**
 * Standardized client response error representing failed HTTP requests
 * or network exceptions when interacting with NodeStack.
 */
export class ClientResponseError extends Error {
  public readonly url: string;
  public readonly status: number;
  public readonly code?: string;
  public readonly data: any;
  public readonly isAbort: boolean;
  public readonly originalError?: any;

  constructor(options: ClientResponseErrorOptions = {}) {
    const status = options.status || 0;
    const message =
      options.message ||
      options.data?.message ||
      (status > 0 ? `NodeStack request failed with status ${status}` : 'NodeStack network request failed');

    super(message);
    this.name = this.constructor.name;
    this.url = options.url || '';
    this.status = status;
    this.code =
      options.code ??
      (typeof options.data?.code === 'string'
        ? options.data.code
        : typeof options.data?.data?.code === 'string'
          ? options.data.data.code
          : undefined);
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
      data: this.data,
      isAbort: this.isAbort,
    };
  }
}
