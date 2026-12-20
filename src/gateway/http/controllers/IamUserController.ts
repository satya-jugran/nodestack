import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { TOKENS } from '../../../kernel/di/Tokens';
import { UserService, ListUsersOptions } from '../../../modules/iam/auth/UserService';
import { IdentityService } from '../../../modules/iam/auth/IdentityService';
import { AuthService } from '../../../modules/iam/auth/AuthService';
import { AppError, ForbiddenError } from '../../../kernel/errors/AppError';

export class IamUserController extends BaseController {
  constructor(
    private readonly userService: UserService,
    private readonly identityService: IdentityService,
    private readonly authService?: AuthService
  ) {
    super();
  }

  private getUsers(req: any): UserService {
    return this.resolveTenantService(req, TOKENS.UserService, this.userService, 'users');
  }

  private getIdentities(req: any): IdentityService {
    return this.resolveTenantService(req, TOKENS.IdentityService, this.identityService, 'identities');
  }

  private getAuth(req: any): AuthService | undefined {
    return this.resolveTenantService(req, TOKENS.AuthService, this.authService, 'auth');
  }

  public async list(
    req: FastifyRequest<{
      Querystring: {
        page?: string | number;
        perPage?: string | number;
        search?: string;
        authSource?: string;
        status?: string;
        disabled?: string;
        verified?: string;
        roleId?: string;
        sort?: string;
      };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const users = this.getUsers(req);
    const q = (req.query || {}) as any;

    let status: ListUsersOptions['status'] = undefined;
    if (q.status && ['active', 'disabled', 'verified', 'unverified'].includes(String(q.status).toLowerCase())) {
      status = String(q.status).toLowerCase() as ListUsersOptions['status'];
    } else if (q.disabled === 'true' || q.disabled === true) {
      status = 'disabled';
    } else if (q.disabled === 'false' || q.disabled === false) {
      status = 'active';
    } else if (q.verified === 'true' || q.verified === true) {
      status = 'verified';
    } else if (q.verified === 'false' || q.verified === false) {
      status = 'unverified';
    }

    let authSource: ListUsersOptions['authSource'] = undefined;
    if (q.authSource) {
      const norm = String(q.authSource).trim().toLowerCase();
      if (norm === 'local' || norm === 'oauth2' || norm === 'external_oidc') {
        authSource = norm;
      } else if (norm === 'oidc') {
        authSource = 'external_oidc';
      }
    }

    const result = await users.listUsers({
      page: q.page !== undefined ? Number(q.page) : undefined,
      perPage: q.perPage !== undefined ? Number(q.perPage) : undefined,
      search: typeof q.search === 'string' ? q.search : undefined,
      authSource,
      status,
      roleId: typeof q.roleId === 'string' ? q.roleId : undefined,
      sort: typeof q.sort === 'string' ? q.sort : undefined,
    });
    this.ok(reply, result);
  }

  public async getOne(
    req: FastifyRequest<{ Params: { userId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const users = this.getUsers(req);
    const detail = await users.getAdminUser(req.params.userId);
    this.ok(reply, detail);
  }

  public async create(
    req: FastifyRequest<{ Body: Record<string, any> }>,
    reply: FastifyReply
  ): Promise<void> {
    const tenantApp = this.getTenantApp(req);
    const authMode = tenantApp?.authMode || 'local';
    const body = (req.body as any) || {};

    if (authMode === 'external_oidc' && body.password !== undefined && body.password !== null && body.password !== '') {
      throw new ForbiddenError(
        'Creating local password users is disabled; this application enforces External OIDC authentication.',
        { code: 'EXTERNAL_AUTH_ENFORCED' }
      );
    }

    if (authMode === 'external_oidc' && body.roleIds !== undefined) {
      throw new ForbiddenError(
        'Local roles are disabled in External OIDC mode. Manage roles in your external IdP and map them to canonical scopes.',
        { code: 'EXTERNAL_AUTH_ENFORCED' }
      );
    }

    const users = this.getUsers(req);
    const minPasswordLength = tenantApp?.authConfig?.minPasswordLength ?? 8;
    const created = await users.createUser(
      {
        id: body.id,
        email: body.email,
        password: body.password,
        displayName: body.displayName,
        avatar: body.avatar,
        verified: body.verified,
        disabled: body.disabled,
        authSource: body.authSource || (authMode === 'external_oidc' ? 'external_oidc' : 'local'),
        metadata: body.metadata,
        roleIds: body.roleIds,
        permissions: body.permissions,
      },
      { isAdmin: true, minPasswordLength }
    );
    this.ok(reply, created, 201);
  }

  public async update(
    req: FastifyRequest<{ Params: { userId: string }; Body: Record<string, any> }>,
    reply: FastifyReply
  ): Promise<void> {
    const tenantApp = this.getTenantApp(req);
    const authMode = tenantApp?.authMode || 'local';
    const body = (req.body as any) || {};

    if (authMode === 'external_oidc' && body.password !== undefined) {
      throw new ForbiddenError(
        'Setting local passwords is disabled; this application enforces External OIDC authentication.',
        { code: 'EXTERNAL_AUTH_ENFORCED' }
      );
    }

    if (authMode === 'external_oidc' && body.roleIds !== undefined) {
      throw new ForbiddenError(
        'Local roles are disabled in External OIDC mode. Manage roles in your external IdP and map them to canonical scopes.',
        { code: 'EXTERNAL_AUTH_ENFORCED' }
      );
    }

    const users = this.getUsers(req);
    const minPasswordLength = tenantApp?.authConfig?.minPasswordLength ?? 8;
    const updated = await users.updateUser(req.params.userId, body, {
      isAdmin: true,
      minPasswordLength,
    });
    this.ok(reply, updated);
  }

  public async delete(
    req: FastifyRequest<{ Params: { userId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const users = this.getUsers(req);
    const identities = this.getIdentities(req);
    await users.deleteUser(req.params.userId);
    identities.invalidateByUserId(req.params.userId);
    this.noContent(reply);
  }

  public async revokeSessions(
    req: FastifyRequest<{ Params: { userId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const auth = this.getAuth(req);
    const users = this.getUsers(req);
    if (auth) {
      await auth.revokeUserSessions(req.params.userId);
    } else {
      await users.revokeSessions(req.params.userId);
    }
    this.ok(reply, { revoked: true, userId: req.params.userId });
  }

  public async listIdentities(
    req: FastifyRequest<{ Params: { userId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const users = this.getUsers(req);
    const identities = this.getIdentities(req);
    // Ensure target user exists (throws 404 if not found)
    await users.getAdminUser(req.params.userId);
    const items = await identities.listUserIdentities(req.params.userId);
    this.ok(reply, { items, totalItems: items.length });
  }

  public async unlinkIdentity(
    req: FastifyRequest<{ Params: { userId: string; identityId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const identities = this.getIdentities(req);
    if (!req.params.identityId) {
      throw new AppError('Identity ID is required', 400);
    }
    await identities.unlinkIdentity(req.params.userId, req.params.identityId, { isAdmin: true });
    this.noContent(reply);
  }
}
