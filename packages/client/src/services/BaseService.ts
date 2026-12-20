import type { SendOptions } from '../types';
import type { BaseAuthStore } from '../auth/BaseAuthStore';

export interface ClientInterface {
  baseUrl: string;
  authStore: BaseAuthStore;
  apiKey?: string;
  /** Resolved tenant slug (always non-empty; defaults to `'default'`). */
  tenantId: string;
  /** Optional explicit tenant/app slug override if provided in ClientOptions. */
  appName?: string;
  send<T = any>(path: string, options?: SendOptions): Promise<T>;
  getFetch?: () => typeof fetch | null;
  controlPath?(subPath: string): string;
  tenantPath?(service: string, subPath?: string, tenantOverride?: string): string;
}

/**
 * Base service class from which all domain services inherit.
 * Provides canonical `/api/v1/control/*` and `/api/v1/tenants/:tenantId/<service>/*` path builders.
 */
export abstract class BaseService {
  constructor(protected readonly client: ClientInterface) {}

  protected send<T = any>(path: string, options: SendOptions = {}): Promise<T> {
    return this.client.send<T>(path, options);
  }

  protected controlPath(subPath: string): string {
    if (typeof this.client.controlPath === 'function') {
      return this.client.controlPath(subPath);
    }
    const clean = subPath.startsWith('/') ? subPath : `/${subPath}`;
    return `/api/v1/control${clean}`;
  }

  protected tenantPath(service: string, subPath = '', tenantOverride?: string): string {
    if (typeof this.client.tenantPath === 'function') {
      return this.client.tenantPath(service, subPath, tenantOverride);
    }
    const tenant = encodeURIComponent(tenantOverride || this.client.tenantId || this.client.appName || 'default');
    const cleanService = encodeURIComponent(service);
    const cleanSub = subPath ? (subPath.startsWith('/') ? subPath : `/${subPath}`) : '';
    return `/api/v1/tenants/${tenant}/${cleanService}${cleanSub}`;
  }
}
