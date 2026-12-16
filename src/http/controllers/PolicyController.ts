import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { AuthorizationService } from '../../authz/AuthorizationService';
import { ApiKeyService } from '../../auth/ApiKeyService';
import {
  CreateAccessPolicyDto,
  ListPoliciesFilter,
  PolicyResourceType,
  PolicySubjectType,
  SimulateAccessInput,
  UpdateAccessPolicyDto,
} from '../../authz/types';
import { AuthClaims } from '../../auth/AuthService';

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

  public async list(
    req: FastifyRequest<{
      Querystring: {
        resourceType?: string;
        resourceName?: string;
        subjectType?: string;
        subjectValue?: string;
        enabled?: string;
      };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const q = (req.query || {}) as any;
    const filter: ListPoliciesFilter = {};
    if (q.resourceType) filter.resourceType = String(q.resourceType) as PolicyResourceType;
    if (q.resourceName) filter.resourceName = String(q.resourceName);
    if (q.subjectType) filter.subjectType = String(q.subjectType) as PolicySubjectType;
    if (q.subjectValue !== undefined) filter.subjectValue = String(q.subjectValue);
    if (q.enabled === 'true' || q.enabled === '1') filter.enabled = true;
    else if (q.enabled === 'false' || q.enabled === '0') filter.enabled = false;

    const items = await authz.listPolicies(filter);
    this.ok(reply, { items, totalItems: items.length });
  }

  public async getOne(
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const policy = await authz.getPolicyOrThrow(req.params.id);
    this.ok(reply, policy);
  }

  public async create(
    req: FastifyRequest<{ Body: CreateAccessPolicyDto }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const created = await authz.createPolicy(req.body);
    this.ok(reply, created, 201);
  }

  public async update(
    req: FastifyRequest<{ Params: { id: string }; Body: UpdateAccessPolicyDto }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    const updated = await authz.updatePolicy(req.params.id, req.body);
    this.ok(reply, updated);
  }

  public async remove(
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const authz = this.getAuthz(req);
    await authz.deletePolicy(req.params.id);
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
}
