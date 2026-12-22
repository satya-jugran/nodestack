import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { TOKENS } from '../../../kernel/di/Tokens';
import { AuthService } from '../../../modules/iam/auth/AuthService';
import { IdentityService } from '../../../modules/iam/auth/IdentityService';
import { AppError, ForbiddenError, UnauthorizedError } from '../../../kernel/errors/AppError';
import { BaseOAuthProvider } from '../../../modules/iam/auth/oauth/BaseOAuthProvider';
import {
  AppAuthConfig,
  getAdminAppAuthConfig,
  getPublicAppAuthConfig,
} from '../../../control-plane/tenants/models/App';
import type { AppManager } from '../../../control-plane/tenants/AppManager';

export class AuthController extends BaseController {
  constructor(
    private authService: AuthService,
    private fileStorageService?: any,
    private appManager?: AppManager
  ) {
    super();
  }

  private getAuth(req?: any): AuthService {
    return this.resolveTenantService(req, TOKENS.AuthService, this.authService, 'auth');
  }

  private getIdentities(req?: any): IdentityService | undefined {
    return this.resolveTenantService(req, TOKENS.IdentityService, undefined, 'identities');
  }

  private getFiles(req?: any): any {
    return this.resolveTenantService(req, TOKENS.FileStorageService, this.fileStorageService, 'files');
  }

  private getAppAuthConfig(req?: any): AppAuthConfig | undefined {
    return this.getTenantApp(req)?.authConfig || undefined;
  }

  private assertLocalAuthAllowed(req: FastifyRequest): void {
    const appMode = this.getTenantApp(req)?.authMode || 'local';
    if (appMode === 'external_oidc') {
      throw new ForbiddenError(
        'Local authentication is disabled; this application enforces External OIDC authentication.',
        { code: 'EXTERNAL_AUTH_ENFORCED' }
      );
    }
  }

  public async getAuthConfig(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const app = this.getTenantApp(req) || ({ authMode: 'local' } as any);
    if (req.auth?.isAdmin) {
      this.ok(reply, getAdminAppAuthConfig(app));
      return;
    }
    this.ok(reply, getPublicAppAuthConfig(app));
  }

  public async updateAuthConfig(
    req: FastifyRequest<{ Body: Record<string, any> }>,
    reply: FastifyReply
  ): Promise<void> {
    if (!req.auth?.isAdmin) {
      throw new ForbiddenError('Only admins are authorized to update authentication policy');
    }
    const app = this.getTenantApp(req);
    const authz = this.resolveTenantService<any>(req, TOKENS.AuthorizationService, undefined, 'authz');
    if (!app || !this.appManager) {
      throw new AppError('Application context is unavailable for updating auth config', 500);
    }

    const body = (req.body as any) || {};
    const existingCfg: AppAuthConfig = { ...(app.authConfig || {}) };
    const nextCfg: AppAuthConfig = { ...existingCfg };

    if (body.allowSelfRegistration !== undefined) {
      nextCfg.allowSelfRegistration = Boolean(body.allowSelfRegistration);
    }
    if (body.autoLinkVerifiedEmail !== undefined) {
      nextCfg.autoLinkVerifiedEmail = Boolean(body.autoLinkVerifiedEmail);
    }
    if (body.minPasswordLength !== undefined) {
      const n = Number(body.minPasswordLength);
      if (!Number.isFinite(n) || n < 8 || n > 128) {
        throw new AppError('minPasswordLength must be an integer between 8 and 128', 400);
      }
      nextCfg.minPasswordLength = Math.floor(n);
    }
    if (body.requireVerifiedEmail !== undefined) {
      nextCfg.requireVerifiedEmail = Boolean(body.requireVerifiedEmail);
    }
    if (body.defaultRoleIds !== undefined) {
      if (!Array.isArray(body.defaultRoleIds)) {
        throw new AppError('defaultRoleIds must be an array of role IDs', 400);
      }
      const cleanIds: string[] = Array.from(
        new Set(body.defaultRoleIds.map((r: any) => String(r || '').trim()).filter(Boolean))
      );
      if (cleanIds.length > 0 && authz) {
        await authz.resolveRoleIdsOrThrow(cleanIds);
      }
      nextCfg.defaultRoleIds = cleanIds;
    }

    const updatedApp = await this.appManager.update(app.id, { authConfig: nextCfg });
    this.ok(reply, getAdminAppAuthConfig(updatedApp));
  }

  private static initialSetupMutex: Promise<void> = Promise.resolve();

  private static async withInitialSetupLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = AuthController.initialSetupMutex;
    let release: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    AuthController.initialSetupMutex = current;
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release!();
    }
  }

  // ==========================================
  // Super-Admin Authentication (/api/v1/control/admins/*)
  // Always operates against the host control-plane AuthService (system.db).
  // ==========================================

  public async hasAdmins(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const hasAdmins = await this.authService.hasAdmins();
    this.ok(reply, { hasAdmins });
  }

  public async createInitialAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    return AuthController.withInitialSetupLock(async () => {
      if (await this.authService.hasAdmins()) {
        throw new AppError('Initial admin setup is already complete', 400);
      }

      const { email, password, avatar, displayName } = (req.body as any) || {};
      const admin = await this.authService.createInitialAdmin(email, password, avatar, displayName);
      const authResult = await this.authService.authenticateAdmin(email, password);

      this.ok(
        reply,
        {
          token: authResult.token,
          admin,
        },
        201
      );
    });
  }

  public async createAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    return AuthController.withInitialSetupLock(async () => {
      const hostHasAdmins = await this.authService.hasAdmins();

      if (hostHasAdmins && !req.auth?.isSuperAdmin) {
        throw new ForbiddenError('Only super-admins are authorized to create admins');
      }

      const { email, password, avatar, displayName } = (req.body as any) || {};
      if (!email || !password) {
        throw new AppError('Email and password are required', 400);
      }

      if (!hostHasAdmins) {
        const admin = await this.authService.createInitialAdmin(email, password, avatar, displayName);
        const authResult = await this.authService.authenticateAdmin(email, password);
        return this.ok(
          reply,
          {
            token: authResult.token,
            admin,
          },
          201
        );
      }

      const admin = await this.authService.createAdmin(email, password, avatar, displayName);
      this.ok(reply, admin, 201);
    });
  }

  public async listAdmins(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!req.auth?.isSuperAdmin) {
      throw new ForbiddenError('Only super-admins are authorized to list super-admins');
    }
    const items = await this.authService.listAdmins();
    this.ok(reply, { items, totalItems: items.length });
  }

  public async getAdmin(
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    if (!req.auth?.isSuperAdmin) {
      throw new ForbiddenError('Only super-admins are authorized to view super-admins');
    }
    const admin = await this.authService.getAdminById(req.params.id);
    if (!admin) {
      throw new AppError(`Admin '${req.params.id}' not found`, 404);
    }
    this.ok(reply, admin);
  }

  public async updateAdmin(
    req: FastifyRequest<{ Params: { id: string }; Body: Record<string, any> }>,
    reply: FastifyReply
  ): Promise<void> {
    if (!req.auth?.isSuperAdmin) {
      throw new ForbiddenError('Only super-admins are authorized to update super-admins');
    }
    const body = (req.body as Record<string, any>) || {};
    const updated = await this.authService.updateAdmin(
      req.params.id,
      {
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
        ...(body.password !== undefined ? { password: body.password } : {}),
        ...(body.disabled !== undefined ? { disabled: Boolean(body.disabled) } : {}),
      },
      req.auth.id
    );
    this.ok(reply, updated);
  }

  public async deleteAdmin(
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    if (!req.auth?.isSuperAdmin) {
      throw new ForbiddenError('Only super-admins are authorized to delete super-admins');
    }
    await this.authService.deleteAdmin(req.params.id, req.auth.id);
    this.noContent(reply);
  }

  public async revokeAdminSessions(
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    if (!req.auth?.isSuperAdmin) {
      throw new ForbiddenError('Only super-admins are authorized to revoke super-admin sessions');
    }
    await this.authService.revokeAdminSessions(req.params.id);
    this.noContent(reply);
  }

  public async adminLogin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { identity, password, email } = (req.body as any) || {};
    const targetEmail = identity || email;
    if (!targetEmail || !password) {
      throw new AppError('Email/identity and password are required', 400);
    }

    const result = await this.authService.authenticateAdmin(targetEmail, password);
    this.ok(reply, {
      token: result.token,
      admin: result.record,
    });
  }

  public async getAdminMe(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!req.auth || !req.auth.isSuperAdmin || req.auth.elevatedByPolicy) {
      throw new AppError('Unauthorized', 401);
    }
    const admin = await this.authService.getAdminById(req.auth.id);
    if (!admin) {
      throw new AppError('Admin not found', 404);
    }
    this.ok(reply, {
      ...admin,
      isSuperAdmin: true,
    });
  }

  public async updateAdminMe(
    req: FastifyRequest<{ Body: Record<string, any> }>,
    reply: FastifyReply
  ): Promise<void> {
    if (!req.auth || !req.auth.isSuperAdmin || req.auth.elevatedByPolicy) {
      throw new AppError('Unauthorized', 401);
    }
    const result = await this.authService.updateAdminMe(req.auth, (req.body as Record<string, any>) || {});
    this.ok(reply, {
      ...result.admin,
      isSuperAdmin: true,
      ...(result.token ? { token: result.token } : {}),
    });
  }

  public async requestAdminVerification(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { email } = (req.body as any) || {};
    if (!email) {
      throw new AppError('Email is required', 400);
    }
    await this.authService.requestVerification('admin', email);
    this.ok(reply, { message: 'Verification email sent successfully' });
  }

  public async confirmAdminVerification(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { token } = (req.body as any) || {};
    if (!token) {
      throw new AppError('Verification token is required', 400);
    }
    const record = await this.authService.confirmVerification(token);
    this.ok(reply, record);
  }

  // ==========================================
  // Unified End-User Auth (/api/auth/*)
  // ==========================================

  public async register(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.assertLocalAuthAllowed(req);
    const { email, password, displayName } = (req.body as any) || {};
    if (!email || !password) {
      throw new AppError('Email and password are required', 400);
    }
    const auth = this.getAuth(req);
    const result = await auth.register(
      { email, password, displayName },
      this.getAppAuthConfig(req)
    );
    this.ok(reply, result, 201);
  }

  public async login(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.assertLocalAuthAllowed(req);
    const { email, identity, password } = (req.body as any) || {};
    const targetEmail = email || identity;
    if (!targetEmail || !password) {
      throw new AppError('Email and password are required', 400);
    }
    const auth = this.getAuth(req);
    const result = await auth.loginWithPassword(targetEmail, password, this.getAppAuthConfig(req));
    this.ok(reply, result);
  }

  public async refresh(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.assertLocalAuthAllowed(req);
    if (!req.auth) {
      throw new UnauthorizedError('Authentication required');
    }
    const auth = this.getAuth(req);
    const result = await auth.refreshToken(req.auth);
    this.ok(reply, result);
  }

  public async logout(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!req.auth) {
      throw new UnauthorizedError('Authentication required');
    }
    const auth = this.getAuth(req);
    await auth.logout(req.auth);
    this.noContent(reply);
  }

  public async getMe(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!req.auth) {
      throw new UnauthorizedError('Authentication required');
    }
    const auth = this.getAuth(req);
    const user = await auth.getMe(req.auth);
    this.ok(reply, user);
  }

  public async updateMe(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!req.auth) {
      throw new UnauthorizedError('Authentication required');
    }
    const auth = this.getAuth(req);
    const updated = await auth.updateMe(
      req.auth,
      (req.body as Record<string, any>) || {},
      this.getAppAuthConfig(req)
    );
    this.ok(reply, updated);
  }

  public async getMyIdentities(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!req.auth || req.auth.isApiKey || (req.auth.isAdmin && !req.auth.elevatedByPolicy)) {
      throw new UnauthorizedError('User authentication required');
    }
    const identities = this.getIdentities(req);
    if (!identities) {
      this.ok(reply, { items: [], totalItems: 0 });
      return;
    }
    const items = await identities.listUserIdentities(req.auth.id);
    this.ok(reply, { items, totalItems: items.length });
  }

  public async unlinkMyIdentity(
    req: FastifyRequest<{ Params: { identityId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    if (!req.auth || req.auth.isApiKey || (req.auth.isAdmin && !req.auth.elevatedByPolicy)) {
      throw new UnauthorizedError('User authentication required');
    }
    const identities = this.getIdentities(req);
    if (!identities) {
      throw new AppError('Identity service unavailable', 500);
    }
    await identities.unlinkIdentity(req.auth.id, req.params.identityId, { isAdmin: false });
    this.noContent(reply);
  }

  public async listMethods(
    req: FastifyRequest<{ Querystring: { redirectUri?: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const tenantApp = this.getTenantApp(req);
    const app = tenantApp || ({ authMode: 'local' } as any);
    const publicCfg = getPublicAppAuthConfig(app);

    if (app.authMode === 'external_oidc') {
      this.ok(reply, {
        authMode: publicCfg.authMode,
        passwordEnabled: false,
        allowSelfRegistration: false,
        requireVerifiedEmail: publicCfg.requireVerifiedEmail,
        minPasswordLength: publicCfg.minPasswordLength,
        authProviders: [],
        oidc: publicCfg.oidc,
      });
      return;
    }

    const redirectUri = req.query?.redirectUri;
    const auth = this.getAuth(req);
    const appId = tenantApp?.id;
    const result = await auth.listAuthMethods(redirectUri);

    if (result.authProviders && result.authProviders.length > 0) {
      const cookieHeaders = result.authProviders.map((p) => {
        const cookie = BaseOAuthProvider.createStateCookie(p.state, undefined, p.name, appId);
        return cookie.header;
      });
      reply.header('Set-Cookie', cookieHeaders.length === 1 ? cookieHeaders[0] : cookieHeaders);
    }

    this.ok(reply, {
      authMode: publicCfg.authMode,
      passwordEnabled: true,
      allowSelfRegistration: publicCfg.allowSelfRegistration,
      requireVerifiedEmail: publicCfg.requireVerifiedEmail,
      minPasswordLength: publicCfg.minPasswordLength,
      authProviders: result.authProviders,
      ...(publicCfg.oidc ? { oidc: publicCfg.oidc } : {}),
    });
  }

  public async authWithOAuth2(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.assertLocalAuthAllowed(req);
    const {
      provider,
      code,
      codeVerifier,
      redirectUrl,
      redirectUri,
      state,
      user,
      extraData,
    } = (req.body as any) || {};

    if (!provider || !code || !codeVerifier || !state) {
      throw new AppError('provider, code, codeVerifier, and state are required for OAuth2 authentication', 400);
    }

    const appId = this.getTenantApp(req)?.id;

    // Optional HTTP-only cookie state validation (login-CSRF protection)
    const rawCookie = (req.headers as any)?.cookie;
    if (rawCookie) {
      const parsedCookies = BaseOAuthProvider.parseCookieHeader(rawCookie);
      const provLower = provider.toLowerCase();
      const cookieState =
        (appId && appId !== 'default' && appId !== 'app_default'
          ? parsedCookies[`oauth_state_${appId}_${provLower}`]
          : undefined) ||
        parsedCookies[`oauth_state_${provLower}`] ||
        (appId && appId !== 'default' && appId !== 'app_default'
          ? parsedCookies[`oauth_state_${appId}`]
          : undefined) ||
        parsedCookies['oauth_state'];
      if (cookieState && cookieState !== state) {
        throw new AppError(
          'OAuth state mismatch: session cookie does not match state parameter (potential CSRF attack)',
          400
        );
      }
    }

    const auth = this.getAuth(req);
    const files = this.getFiles(req);
    const effectiveExtraData = extraData || (user !== undefined ? { user } : undefined);
    const result = await auth.authWithOAuth2(
      {
        provider,
        code,
        codeVerifier,
        redirectUri: redirectUrl || redirectUri,
        state,
        extraData: effectiveExtraData,
      },
      this.getAppAuthConfig(req),
      files
    );

    this.ok(reply, result);
  }

  public async requestVerification(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.assertLocalAuthAllowed(req);
    const { email } = (req.body as any) || {};
    if (!email) {
      throw new AppError('Email is required', 400);
    }
    const auth = this.getAuth(req);
    await auth.requestVerification('user', email);
    this.ok(reply, { message: 'Verification email sent successfully' });
  }

  public async confirmVerification(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.assertLocalAuthAllowed(req);
    const { token } = (req.body as any) || {};
    if (!token) {
      throw new AppError('Verification token is required', 400);
    }
    const auth = this.getAuth(req);
    const user = await auth.confirmVerification(token);
    this.ok(reply, user);
  }
}
