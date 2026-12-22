import { BaseService } from './BaseService';
import type {
  AdminAuthResponse,
  AdminListResponse,
  AdminMeUpdateResponse,
  AdminModel,
  CreateAdminDto,
  UpdateAdminDto,
  UpdateAdminMeDto,
} from '../types';

/**
 * Service for administrative and superuser actions.
 */
export class AdminService extends BaseService {
  /**
   * Checks whether at least one superuser / admin account exists in NodeStack.
   */
  public async hasAdmins(): Promise<boolean> {
    const res = await this.send<{ hasAdmins: boolean }>(this.controlPath('/admins/has-admins'), {
      method: 'GET',
    });
    return Boolean(res?.hasAdmins);
  }

  /**
   * Creates the initial superuser account during first-time setup.
   * Automatically persists the returned admin token and model to authStore.
   */
  public async createInitial(
    email: string,
    password: string,
    displayName?: string
  ): Promise<AdminAuthResponse> {
    const res = await this.send<AdminAuthResponse>(this.controlPath('/admins/create-initial'), {
      method: 'POST',
      body: { email, password, ...(displayName ? { displayName } : {}) },
      skipAuth: true,
    });

    if (res?.token) {
      this.client.authStore.save(res.token, res.admin);
    }

    return res;
  }

  /**
   * Authenticates a superuser / admin using email and password.
   * Automatically persists the returned admin token and model to authStore.
   */
  public async authWithPassword(identity: string, password: string): Promise<AdminAuthResponse> {
    const res = await this.send<AdminAuthResponse>(this.controlPath('/admins/auth-with-password'), {
      method: 'POST',
      body: { identity, password },
      skipAuth: true,
    });

    if (res?.token) {
      this.client.authStore.save(res.token, res.admin);
    }

    return res;
  }

  /**
   * Retrieves the currently authenticated superuser's profile.
   */
  public async getMe(): Promise<AdminModel> {
    return this.send<AdminModel>(this.controlPath('/admins/me'), {
      method: 'GET',
    });
  }

  /**
   * Updates the currently authenticated superuser's own profile or password.
   * Automatically saves the rotated JWT when password changes.
   */
  public async updateMe(data: UpdateAdminMeDto): Promise<AdminMeUpdateResponse> {
    const res = await this.send<AdminMeUpdateResponse>(this.controlPath('/admins/me'), {
      method: 'PATCH',
      body: data,
    });

    if (res?.token) {
      const { token, ...admin } = res;
      this.client.authStore.save(token, admin);
    } else if (res?.id && this.client.authStore.token) {
      this.client.authStore.save(this.client.authStore.token, res);
    }

    return res;
  }

  /**
   * Lists all control-plane superuser accounts (requires super-admin auth).
   */
  public async list(): Promise<AdminListResponse> {
    return this.send<AdminListResponse>(this.controlPath('/admins'), {
      method: 'GET',
    });
  }

  /**
   * Retrieves a single control-plane superuser account by ID.
   */
  public async getOne(id: string): Promise<AdminModel> {
    return this.send<AdminModel>(this.controlPath(`/admins/${encodeURIComponent(id)}`), {
      method: 'GET',
    });
  }

  /**
   * Creates a new control-plane superuser account (requires super-admin auth after initial setup).
   */
  public async create(data: CreateAdminDto): Promise<AdminModel | AdminAuthResponse> {
    return this.send<AdminModel | AdminAuthResponse>(this.controlPath('/admins'), {
      method: 'POST',
      body: data,
    });
  }

  /**
   * Updates a superuser account (displayName, avatar, password, disabled).
   */
  public async update(id: string, data: UpdateAdminDto): Promise<AdminModel> {
    return this.send<AdminModel>(this.controlPath(`/admins/${encodeURIComponent(id)}`), {
      method: 'PATCH',
      body: data,
    });
  }

  /**
   * Deletes a superuser account (cannot delete self or the last active super-admin).
   */
  public async delete(id: string): Promise<void> {
    await this.send<void>(this.controlPath(`/admins/${encodeURIComponent(id)}`), {
      method: 'DELETE',
    });
  }

  /**
   * Revokes all active sessions for a superuser account.
   */
  public async revokeSessions(id: string): Promise<void> {
    await this.send<void>(this.controlPath(`/admins/${encodeURIComponent(id)}/revoke-sessions`), {
      method: 'POST',
    });
  }
}
