import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { AuthorizationService } from '../../authz/AuthorizationService';
import { ApiKeyService } from '../../auth/ApiKeyService';
import {
  CreateLocalRoleDto,
  PolicyResourceType,
  SetResourceAccessDto,
  SimulateAccessInput,
  SwitchboardFilter,
  UpdateLocalRoleDto,
} from '../../authz/types';
import { AuthClaims } from '../../auth/AuthService';
import { ForbiddenError } from '../../core/errors/AppError';

export class PolicyController extends BaseController {
  constructor(
    private readonly authzService: AuthorizationService,
    private readonly apiKeyService?: ApiKeyService
  ) {
    super();
  }

  private getAuthz(req: any): AuthorizationService {
    return req?.appScope?.authz || this.authzService;
  }

  private getApiKeys(req: any): ApiKeyService | undefined {
    return req?.appScope?.apiKeys || this.apiKeyService;
  }

  public async listAccess(
    req: FastifyRequest<{
      Querystring: {
        resourceType?: string;
        search?: string;
        status?: string;
      };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const q = (req.query || {}) as any;
    const filter: SwitchboardFilter = {};
    if (q.resourceType) filter.resourceType = String(q.resourceType) as PolicyResourceType;
    if (q.search) filter.search = String(q.search);
    if (q.status === 'allowed' || q.status === 'denied' || q.status === 'all') {
      filter.status = q.status;
    }

    const items = await authz.listSwitchboardResources(filter);
    this.ok(reply, { items, totalItems: items.length });
  }

  public async getAccess(
    req: FastifyRequest<{ Params: { resourceType: string; resourceName: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const resourceType = req.params.resourceType as PolicyResourceType;
    const resourceName = req.params.resourceName;
    const config = await authz.getResourceAccess(resourceType, resourceName);
    if (!config) {
      this.ok(reply, {
        resourceType,
        resourceName: resourceType === 'app' ? '*' : resourceName,
        enabled: false,
        rules: [],
        canonicalScopes: [],
        system: false,
      });
      return;
    }
    this.ok(reply, config);
  }

  public async setAccess(
    req: FastifyRequest<{
      Params: { resourceType: string; resourceName: string };
      Body: SetResourceAccessDto;
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const resourceType = req.params.resourceType as PolicyResourceType;
    const resourceName = req.params.resourceName;
    const updated = await authz.setResourceAccess(resourceType, resourceName, req.body);
    this.ok(reply, updated);
  }

  public async resetAccess(
    req: FastifyRequest<{ Params: { resourceType: string; resourceName: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const resourceType = req.params.resourceType as PolicyResourceType;
    const resourceName = req.params.resourceName;
    await authz.resetResourceAccess(resourceType, resourceName);
    this.noContent(reply);
  }

  public async catalog(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const authz = this.getAuthz(req);
    const catalog = await authz.getPermissionCatalog();
    this.ok(reply, catalog);
  }

  public async simulate(
    req: FastifyRequest<{ Body: SimulateAccessInput }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const apiKeys = this.getApiKeys(req);

    const result = await authz.simulate(req.body, async (keyId: string): Promise<AuthClaims | null> => {
      if (!apiKeys) return null;
      const key = await apiKeys.getKey(keyId);
      if (!key) return null;
      const isAdmin = key.role === 'admin';
      return {
        id: key.id,
        email: `${key.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}@service.nodestack.local`,
        collection: '_api_keys',
        tokenKey: key.id,
        isAdmin,
        isSuperAdmin: false,
        isApiKey: true,
        apiKeyId: key.id,
        apiKeyName: key.name,
        scopes: key.scopes,
        authProvider: 'api_key',
      };
    });

    this.ok(reply, result);
  }

  private assertLocalRolesAllowed(req: any): void {
    const authMode = req?.appScope?.app?.authMode || 'local';
    if (authMode === 'external_oidc') {
      throw new ForbiddenError(
        'Local roles are disabled in External OIDC mode. Manage roles in your external IdP and map them to canonical scopes.',
        { code: 'EXTERNAL_AUTH_ENFORCED' }
      );
    }
  }

  public async listRoles(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const authz = this.getAuthz(req);
    const items = await authz.listRoles();
    this.ok(reply, { items, totalItems: items.length });
  }

  public async getRole(
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const role = await authz.getRole(req.params.id);
    if (!role) {
      reply.status(404).send({ statusCode: 404, message: `Role '${req.params.id}' not found` });
      return;
    }
    this.ok(reply, role);
  }

  public async createRole(
    req: FastifyRequest<{ Body: CreateLocalRoleDto }>,
    reply: FastifyReply
  ): Promise<void> {
    this.assertLocalRolesAllowed(req);
    const authz = this.getAuthz(req);
    const created = await authz.createRole(req.body);
    reply.status(201).send(created);
  }

  public async updateRole(
    req: FastifyRequest<{ Params: { id: string }; Body: UpdateLocalRoleDto }>,
    reply: FastifyReply
  ): Promise<void> {
    this.assertLocalRolesAllowed(req);
    const authz = this.getAuthz(req);
    const updated = await authz.updateRole(req.params.id, req.body);
    this.ok(reply, updated);
  }

  public async deleteRole(
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    this.assertLocalRolesAllowed(req);
    const authz = this.getAuthz(req);
    await authz.deleteRole(req.params.id);
    this.noContent(reply);
  }

  public async getUserRoles(
    req: FastifyRequest<{ Params: { collection: string; recordId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const roles = await authz.getUserRoles(req.params.collection, req.params.recordId);
    this.ok(reply, {
      collection: req.params.collection,
      recordId: req.params.recordId,
      roleIds: roles.map((r) => r.id),
      roles,
    });
  }

  public async setUserRoles(
    req: FastifyRequest<{
      Params: { collection: string; recordId: string };
      Body: { roleIds: string[] };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    this.assertLocalRolesAllowed(req);
    const authz = this.getAuthz(req);
    await authz.setUserRoles(req.params.collection, req.params.recordId, req.body?.roleIds);
    const detail = await authz.getUserAccessDetail(req.params.collection, req.params.recordId);
    this.ok(reply, detail);
  }

  public async getUserPermissions(
    req: FastifyRequest<{ Params: { collection: string; recordId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const detail = await authz.getUserAccessDetail(req.params.collection, req.params.recordId);
    this.ok(reply, detail);
  }

  public async setUserPermissions(
    req: FastifyRequest<{
      Params: { collection: string; recordId: string };
      Body: { permissions?: string[]; roleIds?: string[] };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    if (req.body?.roleIds !== undefined) {
      this.assertLocalRolesAllowed(req);
    }
    const detail = await authz.setUserAccess(req.params.collection, req.params.recordId, {
      permissions: req.body?.permissions,
      roleIds: req.body?.roleIds,
    });
    this.ok(reply, detail);
  }
}
