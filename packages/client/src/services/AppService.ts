import { BaseService } from './BaseService';
import type {
  AppModel,
  AppCreateOptions,
  AppUpdateOptions,
  PublicAppAuthConfig,
} from '../types';

/**
 * Service for managing NodeStack applications / MVPs.
 */
export class AppService extends BaseService {
  public list = this.getList.bind(this);
  public get = this.getOne.bind(this);

  /**
   * Retrieves all configured applications.
   */
  public async getList(): Promise<AppModel[]> {
    const res = await this.send<{ items: AppModel[]; totalItems: number }>(this.controlPath('/tenants'), {
      method: 'GET',
    });
    return Array.isArray(res) ? res : (res?.items || []);
  }

  /**
   * Retrieves a single application by ID or canonical name.
   */
  public async getOne(appId: string): Promise<AppModel> {
    return this.send<AppModel>(this.controlPath(`/tenants/${encodeURIComponent(appId)}`), {
      method: 'GET',
    });
  }

  /**
   * Creates a new application.
   */
  public async create(
    data: AppCreateOptions,
    options?: { idempotencyKey?: string }
  ): Promise<AppModel> {
    return this.send<AppModel>(this.controlPath('/tenants'), {
      method: 'POST',
      body: data,
      idempotencyKey: options?.idempotencyKey,
    });
  }

  /**
   * Updates an existing application.
   */
  public async update(appId: string, data: AppUpdateOptions): Promise<AppModel> {
    return this.send<AppModel>(this.controlPath(`/tenants/${encodeURIComponent(appId)}`), {
      method: 'PATCH',
      body: data,
    });
  }

  /**
   * Deletes an application by ID or canonical name.
   */
  public async delete(appId: string): Promise<boolean> {
    await this.send<void>(this.controlPath(`/tenants/${encodeURIComponent(appId)}`), {
      method: 'DELETE',
    });
    return true;
  }

  /**
   * Retrieves public authentication configuration (authMode and safe OIDC metadata)
   * for a specific tenant or for the client's active tenant scope.
   */
  public async getAuthConfig(appId?: string): Promise<PublicAppAuthConfig> {
    return this.send<PublicAppAuthConfig>(this.tenantPath('iam', '/auth/config', appId), {
      method: 'GET',
    });
  }
}
