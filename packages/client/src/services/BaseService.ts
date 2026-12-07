import type { SendOptions } from '../types';
import type { BaseAuthStore } from '../auth/BaseAuthStore';

export interface ClientInterface {
  baseUrl: string;
  authStore: BaseAuthStore;
  apiKey?: string;
  appSlug?: string;
  send<T = any>(path: string, options?: SendOptions): Promise<T>;
  getFetch?: () => typeof fetch | null;
}

/**
 * Base service class from which all specific domain services inherit.
 */
export abstract class BaseService {
  constructor(protected readonly client: ClientInterface) {}

  protected send<T = any>(path: string, options: SendOptions = {}): Promise<T> {
    return this.client.send<T>(path, options);
  }
}
