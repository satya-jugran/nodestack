import { BaseService } from './BaseService';
import type {
  CreateIamUserDto,
  IamIdentityModel,
  IamUserModel,
  ListIamUsersOptions,
  ListResult,
  SetUserAccessDto,
  UpdateIamUserDto,
  UserAccessDetail,
  UserRolesResult,
} from '../types';

/**
 * Admin IAM User directory & identity management service (`/api/v1/tenants/:tenantId/iam/auth/users/*`).
 * Automatically respects the client's configured tenant scope.
 */
export class IamUsersService extends BaseService {
  private get usersPrefix(): string {
    return this.tenantPath('iam', '/auth/users');
  }

  /**
   * Lists IAM users with pagination, search, and filters.
   */
  public async list(options: ListIamUsersOptions = {}): Promise<ListResult<IamUserModel>> {
    return this.send<ListResult<IamUserModel>>(this.usersPrefix, {
      method: 'GET',
      query: options,
    });
  }

  /**
   * Retrieves a single IAM user by ID (including roles and linked identities).
   */
  public async get(userId: string): Promise<IamUserModel> {
    return this.send<IamUserModel>(`${this.usersPrefix}/${encodeURIComponent(userId)}`, {
      method: 'GET',
    });
  }

  /**
   * Creates a new IAM user (Admin only).
   */
  public async create(
    data: CreateIamUserDto,
    options?: { idempotencyKey?: string }
  ): Promise<IamUserModel> {
    return this.send<IamUserModel>(this.usersPrefix, {
      method: 'POST',
      body: data,
      idempotencyKey: options?.idempotencyKey,
    });
  }

  /**
   * Updates an existing IAM user (Admin only).
   */
  public async update(userId: string, data: UpdateIamUserDto): Promise<IamUserModel> {
    return this.send<IamUserModel>(`${this.usersPrefix}/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: data,
    });
  }

  /**
   * Disables a user account and immediately revokes all active sessions.
   */
  public async disable(userId: string): Promise<IamUserModel> {
    return this.update(userId, { disabled: true });
  }

  /**
   * Re-enables a disabled user account.
   */
  public async enable(userId: string): Promise<IamUserModel> {
    return this.update(userId, { disabled: false });
  }

  /**
   * Deletes an IAM user and cascades deletion of linked identities, roles, and permissions.
   */
  public async delete(userId: string): Promise<boolean> {
    await this.send<void>(`${this.usersPrefix}/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    });
    return true;
  }

  /**
   * Rotates a user's `tokenKey` and disconnects all active SSE realtime connections.
   */
  public async revokeSessions(userId: string): Promise<{ revoked: boolean; userId: string }> {
    return this.send<{ revoked: boolean; userId: string }>(
      `${this.usersPrefix}/${encodeURIComponent(userId)}/revoke-sessions`,
      { method: 'POST' }
    );
  }

  /**
   * Lists external OAuth2 / OIDC identities linked to the specified user.
   */
  public async listIdentities(userId: string): Promise<IamIdentityModel[]> {
    const res = await this.send<{ items: IamIdentityModel[]; totalItems: number } | IamIdentityModel[]>(
      `${this.usersPrefix}/${encodeURIComponent(userId)}/identities`,
      { method: 'GET' }
    );
    return Array.isArray(res) ? res : res?.items || [];
  }

  /**
   * Unlinks an external identity from the specified user.
   */
  public async unlinkIdentity(userId: string, identityId: string): Promise<boolean> {
    await this.send<void>(
      `${this.usersPrefix}/${encodeURIComponent(userId)}/identities/${encodeURIComponent(identityId)}`,
      { method: 'DELETE' }
    );
    return true;
  }

  /**
   * Retrieves assigned Local Roles, direct canonical permissions, and effective union for a user.
   */
  public async getAccess(userId: string): Promise<UserAccessDetail> {
    return this.send<UserAccessDetail>(
      `${this.usersPrefix}/${encodeURIComponent(userId)}/permissions`,
      { method: 'GET' }
    );
  }

  /**
   * Atomically replaces direct canonical permissions and/or Local Roles for a user.
   */
  public async setAccess(userId: string, data: SetUserAccessDto): Promise<UserAccessDetail> {
    return this.send<UserAccessDetail>(
      `${this.usersPrefix}/${encodeURIComponent(userId)}/permissions`,
      {
        method: 'PUT',
        body: data,
      }
    );
  }

  /**
   * Retrieves the Local Roles assigned to a user.
   */
  public async getRoles(userId: string): Promise<UserRolesResult> {
    return this.send<UserRolesResult>(
      `${this.usersPrefix}/${encodeURIComponent(userId)}/roles`,
      { method: 'GET' }
    );
  }

  /**
   * Replaces the Local Roles assigned to a user (preserving direct permission overrides).
   */
  public async setRoles(userId: string, roleIds: string[]): Promise<UserAccessDetail> {
    return this.send<UserAccessDetail>(
      `${this.usersPrefix}/${encodeURIComponent(userId)}/roles`,
      {
        method: 'PUT',
        body: { roleIds },
      }
    );
  }
}
