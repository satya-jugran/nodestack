import { BaseService } from './BaseService';
import type {
  CreateLocalRoleDto,
  LocalRoleModel,
  PermissionCatalog,
  PolicyEvaluationDecision,
  PolicyEvaluationRequest,
  PolicyResourceType,
  ResourceAccessModel,
  SetResourceAccessDto,
  SetUserAccessDto,
  SimulateAccessInput,
  SimulateAccessResult,
  SwitchboardFilter,
  SwitchboardResourceEntry,
  UpdateLocalRoleDto,
  UserAccessDetail,
  UserRolesResult,
} from '../types';

/**
 * Service for managing Unified Access Control (PoLP Resource Access Switchboard),
 * Canonical Scope Catalog, Access Simulation, Local Auth Roles, and Local User Permissions (Admin only).
 * Automatically respects the client's configured `app` name.
 */
export class AccessService extends BaseService {
  private get authPrefix(): string {
    return this.tenantPath('iam', '/auth');
  }

  /**
   * Lists all application resources and their current Access Control (PoLP) configuration.
   */
  public async list(filter: SwitchboardFilter = {}): Promise<SwitchboardResourceEntry[]> {
    const res = await this.send<{ items: SwitchboardResourceEntry[]; totalItems: number }>(
      `${this.authPrefix}/access`,
      {
        method: 'GET',
        query: filter,
      }
    );
    return Array.isArray(res) ? res : (res?.items || []);
  }

  /**
   * Retrieves the Access Control configuration for a specific resource.
   */
  public async get(
    resourceType: PolicyResourceType,
    resourceName: string
  ): Promise<ResourceAccessModel> {
    const targetName = resourceType === 'app' ? '*' : resourceName;
    return this.send<ResourceAccessModel>(
      `${this.authPrefix}/access/${encodeURIComponent(resourceType)}/${encodeURIComponent(targetName)}`,
      { method: 'GET' }
    );
  }

  /**
   * Creates or updates the Access Control switch and rules for a resource.
   */
  public async set(
    resourceType: PolicyResourceType,
    resourceName: string,
    data: SetResourceAccessDto
  ): Promise<ResourceAccessModel> {
    const targetName = resourceType === 'app' ? '*' : resourceName;
    return this.send<ResourceAccessModel>(
      `${this.authPrefix}/access/${encodeURIComponent(resourceType)}/${encodeURIComponent(targetName)}`,
      {
        method: 'PUT',
        body: data,
      }
    );
  }

  /**
   * Resets a resource back to default Deny (Admin-only).
   */
  public async reset(
    resourceType: PolicyResourceType,
    resourceName: string
  ): Promise<boolean> {
    const targetName = resourceType === 'app' ? '*' : resourceName;
    await this.send<void>(
      `${this.authPrefix}/access/${encodeURIComponent(resourceType)}/${encodeURIComponent(targetName)}`,
      { method: 'DELETE' }
    );
    return true;
  }

  /**
   * Retrieves the active Canonical Scope Catalog across all allowed resources.
   */
  public async catalog(): Promise<PermissionCatalog> {
    return this.send<PermissionCatalog>(`${this.authPrefix}/permissions`, {
      method: 'GET',
    });
  }

  /**
   * Evaluates a universal IAM policy request against the tenant policy engine (`POST /api/v1/tenants/:tenantId/iam/policies/evaluate`).
   */
  public async evaluatePolicy(request: PolicyEvaluationRequest): Promise<PolicyEvaluationDecision> {
    return this.send<PolicyEvaluationDecision>(this.tenantPath('iam', '/policies/evaluate'), {
      method: 'POST',
      body: request,
    });
  }

  /**
   * Dry-runs an authorization check against the current Access Control configuration.
   */
  public async simulate(input: SimulateAccessInput): Promise<SimulateAccessResult> {
    return this.send<SimulateAccessResult>(`${this.authPrefix}/simulate`, {
      method: 'POST',
      body: input,
    });
  }

  // ==========================================
  // Local Auth Roles (Local / Hybrid apps)
  // ==========================================

  /**
   * Lists all Local Auth Roles configured for the active application.
   */
  public async listRoles(): Promise<LocalRoleModel[]> {
    const res = await this.send<{ items: LocalRoleModel[]; totalItems: number }>(
      `${this.authPrefix}/roles`,
      { method: 'GET' }
    );
    return Array.isArray(res) ? res : (res?.items || []);
  }

  /**
   * Retrieves a single Local Auth Role by ID or name.
   */
  public async getRole(idOrName: string): Promise<LocalRoleModel> {
    return this.send<LocalRoleModel>(
      `${this.authPrefix}/roles/${encodeURIComponent(idOrName)}`,
      { method: 'GET' }
    );
  }

  /**
   * Creates a new Local Auth Role bundling canonical scopes.
   */
  public async createRole(data: CreateLocalRoleDto): Promise<LocalRoleModel> {
    return this.send<LocalRoleModel>(`${this.authPrefix}/roles`, {
      method: 'POST',
      body: data,
    });
  }

  /**
   * Updates an existing Local Auth Role (propagates immediately to assigned users).
   */
  public async updateRole(id: string, data: UpdateLocalRoleDto): Promise<LocalRoleModel> {
    return this.send<LocalRoleModel>(
      `${this.authPrefix}/roles/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: data,
      }
    );
  }

  /**
   * Deletes a Local Auth Role and revokes its inherited permissions from assigned users.
   */
  public async deleteRole(id: string): Promise<boolean> {
    await this.send<void>(`${this.authPrefix}/roles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    return true;
  }

  // ==========================================
  // IAM User Roles & Direct Permissions
  // ==========================================

  /**
   * Retrieves assigned Local Roles, direct canonical permissions, and effective union for an IAM user.
   */
  public async getUserAccess(userId: string): Promise<UserAccessDetail> {
    return this.send<UserAccessDetail>(
      `${this.authPrefix}/users/${encodeURIComponent(userId)}/permissions`,
      { method: 'GET' }
    );
  }

  /**
   * Atomically replaces direct canonical permissions and/or Local Roles for an IAM user.
   */
  public async setUserAccess(
    userId: string,
    data: SetUserAccessDto
  ): Promise<UserAccessDetail> {
    return this.send<UserAccessDetail>(
      `${this.authPrefix}/users/${encodeURIComponent(userId)}/permissions`,
      {
        method: 'PUT',
        body: data,
      }
    );
  }

  /**
   * Retrieves the Local Roles assigned to an IAM user.
   */
  public async getUserRoles(userId: string): Promise<UserRolesResult> {
    return this.send<UserRolesResult>(
      `${this.authPrefix}/users/${encodeURIComponent(userId)}/roles`,
      { method: 'GET' }
    );
  }

  /**
   * Replaces the Local Roles assigned to an IAM user (preserving direct permission overrides).
   */
  public async setUserRoles(
    userId: string,
    roleIds: string[]
  ): Promise<UserAccessDetail> {
    return this.send<UserAccessDetail>(
      `${this.authPrefix}/users/${encodeURIComponent(userId)}/roles`,
      {
        method: 'PUT',
        body: { roleIds },
      }
    );
  }
}
