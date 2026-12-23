import { FastifyRequest, FastifyReply } from 'fastify';
import { ErrorCode, type ErrorCodeValue } from '@nodestackapp/contracts';
import { AuthService, AuthClaims } from '../../../modules/iam/auth/AuthService';
import { UserService } from '../../../modules/iam/auth/UserService';
import { ApiKeyService } from '../../../modules/iam/auth/ApiKeyService';
import { AuthorizationService } from '../../../modules/iam/authz/AuthorizationService';
import { PolicyAction } from '../../../modules/iam/authz/types';
import { peekUnverifiedJwt } from '../../../modules/iam/auth/ExternalOidcVerifier';
import { AppError } from '../../../kernel/errors/AppError';
import { CloudErrorSerializer } from '../../CloudErrorSerializer';
import type { RealtimeAuthRevalidator } from '../../../modules/messaging/realtime/RealtimeService';

const requestAuthRevalidators = new WeakMap<FastifyRequest, RealtimeAuthRevalidator>();

/**
 * Retrieves an internal per-request auth revalidator registered during request authentication.
 */
export function getRequestAuthRevalidator(req?: FastifyRequest): RealtimeAuthRevalidator | undefined {
  return req ? requestAuthRevalidators.get(req) : undefined;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthClaims | null;
  }
}

export class AuthMiddleware {
  constructor(
    private authService: AuthService,
    private apiKeyService?: ApiKeyService,
    private authzService?: AuthorizationService
  ) {}

  public setApiKeyService(service: ApiKeyService): void {
    this.apiKeyService = service;
  }

  public setAuthorizationService(service: AuthorizationService): void {
    this.authzService = service;
  }

  public getAuthService(req?: FastifyRequest): AuthService {
    return (req as any)?.appScope?.auth || this.authService;
  }

  public getApiKeyService(req?: FastifyRequest): ApiKeyService | undefined {
    return (req as any)?.appScope?.apiKeys || this.apiKeyService;
  }

  public getAuthorizationService(req?: FastifyRequest): AuthorizationService | undefined {
    return (req as any)?.appScope?.authz || this.authzService;
  }

  public async handle(req: FastifyRequest, reply?: FastifyReply): Promise<FastifyReply | void> {
    req.auth = null;
    requestAuthRevalidators.delete(req);

    // 1. Check for API Key in x-api-key header or Authorization header (Bearer nsk_... / ApiKey nsk_...)
    const xApiKey = req.headers['x-api-key'];
    let apiKeyToken: string | undefined;

    if (typeof xApiKey === 'string' && xApiKey.trim()) {
      apiKeyToken = xApiKey.trim();
    } else {
      const authHeader = req.headers.authorization;
      if (authHeader) {
        if (authHeader.startsWith('Bearer nsk_') || authHeader.startsWith('bearer nsk_')) {
          apiKeyToken = authHeader.substring(7).trim();
        } else if (authHeader.startsWith('ApiKey ') || authHeader.startsWith('apikey ')) {
          apiKeyToken = authHeader.substring(7).trim();
        }
      }
    }

    if (apiKeyToken && apiKeyToken.startsWith('nsk_')) {
      const appScope = (req as any)?.appScope;
      const isTenantApp = Boolean(appScope && !appScope.app?.isDefault && appScope.app?.name !== 'default');
      const apiKeyService = this.getApiKeyService(req);
      if (apiKeyService) {
        const clientIp = req.ip || (req.socket ? req.socket.remoteAddress : undefined);
        let result = await apiKeyService.verifyKey(apiKeyToken, clientIp);
        let verifiedInTenant = isTenantApp && result.valid && !!result.apiKey;
        let verifiedApiKeyService = apiKeyService;

        // If key verification failed in tenant scope, check if it's a global super-admin key on root service
        if (!result.valid && isTenantApp && this.apiKeyService && this.apiKeyService !== apiKeyService) {
          const globalResult = await this.apiKeyService.verifyKey(apiKeyToken, clientIp);
          if (globalResult.valid && globalResult.apiKey) {
            const globalKey = globalResult.apiKey;
            const hasAdminPrivilege = globalKey.role === 'admin';
            if (hasAdminPrivilege) {
              result = globalResult;
              verifiedInTenant = false;
              verifiedApiKeyService = this.apiKeyService;
            }
          }
        }

        if (result.valid && result.apiKey) {
          const key = result.apiKey;
          const hasAdminPrivilege = key.role === 'admin';
          const isSuperAdmin = !verifiedInTenant && hasAdminPrivilege;
          req.auth = {
            id: key.id,
            email: `${key.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}@service.nodestack.local`,
            principalType: 'api_key',
            tokenKey: key.id,
            isAdmin: hasAdminPrivilege,
            isSuperAdmin,
            isTenantScoped: verifiedInTenant,
            isApiKey: true,
            apiKeyId: key.id,
            apiKeyName: key.name,
            scopes: key.scopes,
            allowedIps: key.allowedIps,
            appId: verifiedInTenant ? appScope?.app?.id : undefined,
            authProvider: 'api_key',
          };
          const authz = this.getAuthorizationService(req);
          if (!req.auth.isAdmin && authz && (await authz.isAppAdmin(req.auth))) {
            req.auth.isAdmin = true;
            req.auth.elevatedByPolicy = true;
          }
          const expectedSecretHash = key.secretHash;
          requestAuthRevalidators.set(req, async (claims) => {
            const validKey = await verifiedApiKeyService.verifyClaims(claims as AuthClaims, {
              expectedSecretHash,
              clientIp,
            });
            if (!validKey) return false;
            if ((claims as AuthClaims)?.elevatedByPolicy && authz) {
              const stillAdmin = await authz.isAppAdmin({
                ...(claims as AuthClaims),
                isAdmin: false,
                elevatedByPolicy: false,
              });
              if (!stillAdmin) return false;
            }
            return true;
          });
          return;
        }
      }
      // If an explicit API key was provided but was invalid, do not attempt to parse it as JWT
      return;
    }

    // 2. Standard JWT / DPoP Authentication (Bearer <jwt>, DPoP <jwt>, or ?token=<jwt>)
    let token: string | undefined;
    let usedDpopScheme = false;
    const authHeader = req.headers.authorization;
    const authSchemeMatch = authHeader ? authHeader.match(/^(Bearer|DPoP)\s+(.+)$/i) : null;
    if (authSchemeMatch) {
      usedDpopScheme = authSchemeMatch[1].toLowerCase() === 'dpop';
      token = authSchemeMatch[2].trim();
    } else if (req.query && typeof (req.query as any).token === 'string') {
      token = (req.query as any).token.trim();
    } else if (req.url && req.url.includes('?')) {
      try {
        const queryIndex = req.url.indexOf('?');
        const qs = new URLSearchParams(req.url.slice(queryIndex + 1));
        const qToken = qs.get('token');
        if (qToken) {
          token = qToken.trim();
        }
      } catch {}
    }

    if (token) {
      if (usedDpopScheme) {
        const dpopHeader = req.headers.dpop;
        if (typeof dpopHeader !== 'string' || !dpopHeader.trim()) {
          if (reply && !reply.sent) {
            return this.sendAuthError(
              req,
              reply,
              401,
              ErrorCode.IAM_UNAUTHENTICATED,
              'DPoP proof header is required when using DPoP authorization scheme'
            );
          }
          return;
        }
      }
      const appScope = (req as any)?.appScope;
      const authService = this.getAuthService(req);
      const authMode = appScope?.app?.authMode || 'local';
      const allowSuperAdminBypass = appScope?.app?.authConfig?.allowSuperAdminBypass !== false;
      let verifiedAuthService = authService;
      let verifiedExternalAuth = appScope?.externalAuth;
      let usedExternalAuth = false;
      let authError: any;

      const trySuperAdminFallback = async (alreadyTriedHostAuth: boolean): Promise<boolean> => {
        if (!allowSuperAdminBypass || alreadyTriedHostAuth) {
          return false;
        }
        try {
          const adminClaims = await this.authService.verifyToken(token!);
          if (adminClaims && adminClaims.isSuperAdmin) {
            req.auth = {
              ...adminClaims,
              authProvider: adminClaims.authProvider || 'local',
            };
            verifiedAuthService = this.authService;
            authError = undefined;
            return true;
          }
        } catch {
          // Keep original authError from the primary verifier
        }
        return false;
      };

      const verifyAndAttachExternal = async (): Promise<void> => {
        if (!verifiedExternalAuth) {
          throw new Error('External OIDC verifier is not configured for this application');
        }
        const extClaims = await verifiedExternalAuth.verify(token!, req);
        if (appScope?.identities && extClaims.issuer && extClaims.subject) {
          const resolved = await appScope.identities.resolveOrProvision({
            providerType: 'external_oidc',
            provider: 'oidc',
            issuer: extClaims.issuer,
            subject: extClaims.subject,
            email: extClaims.email || null,
            emailVerified: extClaims.emailVerified === true,
            displayName: extClaims.displayName ?? null,
            avatar: extClaims.avatar ?? null,
            autoLinkVerifiedEmail: appScope.app?.authConfig?.autoLinkVerifiedEmail !== false,
          });
          extClaims.id = resolved.user.id;
          extClaims.email = resolved.user.email || '';
          extClaims.verified = UserService.toBoolean(resolved.user.verified);
          extClaims.displayName = resolved.user.displayName ?? null;
          extClaims.avatar = resolved.user.avatar ?? null;
          extClaims.principalType = 'user';
        }
        req.auth = extClaims;
        usedExternalAuth = true;
      };

      if (authMode === 'external_oidc') {
        try {
          await verifyAndAttachExternal();
        } catch (err: any) {
          authError = err;
          await trySuperAdminFallback(false);
        }
      } else if (authMode === 'hybrid') {
        const peek = peekUnverifiedJwt(token);
        const oidcIssuer = appScope?.app?.authConfig?.oidc?.issuer;
        const peekAlg = typeof peek?.header?.alg === 'string' ? peek.header.alg.trim() : '';
        const isAsymmetricAlg = Boolean(
          peekAlg &&
          peekAlg.toLowerCase() !== 'none' &&
          !peekAlg.toUpperCase().startsWith('HS')
        );
        const routeToExternal = Boolean(
          verifiedExternalAuth &&
          ((oidcIssuer && peek?.payload?.iss === oidcIssuer) || isAsymmetricAlg)
        );

        if (routeToExternal && verifiedExternalAuth) {
          try {
            await verifyAndAttachExternal();
          } catch (err: any) {
            authError = err;
            await trySuperAdminFallback(false);
          }
        } else {
          try {
            const claims = await authService.verifyToken(token);
            req.auth = { ...claims, authProvider: claims.authProvider || 'local' };
          } catch (err: any) {
            authError = err;
            await trySuperAdminFallback(authService === this.authService);
          }
        }
      } else {
        try {
          const claims = await authService.verifyToken(token);
          req.auth = { ...claims, authProvider: claims.authProvider || 'local' };
        } catch (err: any) {
          authError = err;
          await trySuperAdminFallback(authService === this.authService);
        }
      }

      if (!req.auth) {
        if (this.isInitialSetupRequest(req) && !(await this.authService.hasAdmins())) {
          return;
        }
        if (reply && !reply.sent) {
          const statusCode =
            authError instanceof AppError && (authError.statusCode === 403 || authError.statusCode === 409)
              ? authError.statusCode
              : 401;
          const message = authError?.message || 'Invalid or expired authentication token';
          if (req.isV1Api) {
            const code =
              (authError instanceof AppError && authError.code) ||
              (statusCode === 403
                ? ErrorCode.IAM_ACCESS_DENIED
                : statusCode === 409
                  ? ErrorCode.CONFLICT
                  : ErrorCode.IAM_UNAUTHENTICATED);
            return CloudErrorSerializer.send(reply, req, {
              statusCode,
              code,
              message,
              details: authError instanceof AppError ? authError.data : undefined,
            });
          }
          return reply.status(statusCode).send({
            statusCode,
            ...(authError instanceof AppError && authError.code ? { code: authError.code } : {}),
            ...(authError instanceof AppError && authError.data ? { data: authError.data } : {}),
            message,
          });
        }
        return;
      }

      // Evaluate central app:admin elevation policy (never elevates isSuperAdmin)
      const authz = this.getAuthorizationService(req);
      if (!req.auth.isAdmin && authz && (await authz.isAppAdmin(req.auth))) {
        req.auth.isAdmin = true;
        req.auth.elevatedByPolicy = true;
      }

      if (usedExternalAuth && verifiedExternalAuth) {
        const extVerifier = verifiedExternalAuth;
        const rawToken = token;
        const usersService = appScope?.users;
        requestAuthRevalidators.set(req, async (claims) => {
          const validToken = await extVerifier.revalidateClaims(claims as AuthClaims, rawToken);
          if (!validToken) return false;
          const typedClaims = claims as AuthClaims;
          if (usersService && typedClaims?.id) {
            const snap = await usersService.getAuthSnapshot(typedClaims.id);
            if (!snap || snap.disabled) return false;
          }
          if (typedClaims?.elevatedByPolicy && authz) {
            const stillAdmin = await authz.isAppAdmin({
              ...typedClaims,
              isAdmin: false,
              elevatedByPolicy: false,
            });
            if (!stillAdmin) return false;
          }
          return true;
        });
      } else {
        requestAuthRevalidators.set(req, async (claims) => {
          const validSession = await verifiedAuthService.verifyClaims(claims as AuthClaims);
          if (!validSession) return false;
          const typedClaims = claims as AuthClaims;
          if (authz && typedClaims?.principalType === 'user' && typedClaims.id) {
            typedClaims.scopes = await authz.getUserPermissions(typedClaims.id);
          }
          if (typedClaims?.elevatedByPolicy && authz) {
            const stillAdmin = await authz.isAppAdmin({
              ...typedClaims,
              isAdmin: false,
              elevatedByPolicy: false,
            });
            if (!stillAdmin) return false;
          }
          return true;
        });
      }
    }
  }

  private sendAuthError(
    req: FastifyRequest,
    reply: FastifyReply,
    statusCode: number,
    code: ErrorCodeValue,
    message: string,
    extraLegacy?: Record<string, unknown>
  ): FastifyReply {
    if (req.isV1Api) {
      return CloudErrorSerializer.send(reply, req, { statusCode, code, message });
    }
    return reply.status(statusCode).send({
      statusCode,
      message,
      ...(extraLegacy || {}),
    });
  }

  public requireSuperAdmin() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
      const authRes = await this.handle(req, reply);
      if (reply.sent || authRes !== undefined) return authRes ?? reply;
      const isAuthorized = Boolean(req.auth?.isSuperAdmin);

      if (!isAuthorized) {
        return this.sendAuthError(
          req,
          reply,
          403,
          ErrorCode.IAM_SUPER_ADMIN_REQUIRED,
          'Only super-admins are authorized to access this resource'
        );
      }
    };
  }

  public requireAdmin() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
      const authRes = await this.handle(req, reply);
      if (reply.sent || authRes !== undefined) return authRes ?? reply;
      const isAuthorized = Boolean(req.auth?.isAdmin);

      if (!isAuthorized) {
        return this.sendAuthError(
          req,
          reply,
          403,
          ErrorCode.IAM_ADMIN_REQUIRED,
          'Only admins are authorized to access this resource'
        );
      }
    };
  }

  private isInitialSetupRequest(req: FastifyRequest): boolean {
    const method = (req.method || '').toUpperCase();
    const rawUrl = req.raw?.url || req.url || '';
    const pathname = (rawUrl.split('?')[0] || '').replace(/\/+/g, '/').replace(/\/+$/, '') || '/';
    const routerPath = (req as any).routerPath || '';

    const isDefaultScope =
      !req.appScope || Boolean(req.appScope.app?.isDefault || req.appScope.app?.name === 'default');

    const isInitialAdminCreation =
      method === 'POST' &&
      (pathname === '/api/admins' ||
        pathname === '/api/admins/create-initial' ||
        pathname === '/api/v1/control/admins' ||
        pathname === '/api/v1/control/admins/create-initial' ||
        routerPath === '/api/admins' ||
        routerPath === '/api/admins/create-initial' ||
        routerPath === '/api/v1/control/admins' ||
        routerPath === '/api/v1/control/admins/create-initial' ||
        (isDefaultScope && /^\/api\/apps\/[^/]+\/admins(\/create-initial)?$/.test(pathname)));

    const isInitialSetupRoute =
      method === 'POST' &&
      isDefaultScope &&
      (pathname === '/api/templates/apply' ||
        /^\/api\/templates\/[^/]+\/apply$/.test(pathname) ||
        /^\/api\/apps\/[^/]+\/templates(\/[^/]+)?\/apply$/.test(pathname) ||
        /^\/api\/v1\/tenants\/[^/]+\/datastore\/templates(\/[^/]+)?\/apply$/.test(pathname) ||
        routerPath === '/api/templates/apply' ||
        routerPath === '/api/templates/:template/apply' ||
        routerPath === '/api/apps/:appId/templates/apply' ||
        routerPath === '/api/apps/:appId/templates/:template/apply');

    return isInitialAdminCreation || isInitialSetupRoute;
  }

  public requireAdminOrInitialSetup() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
      const authRes = await this.handle(req, reply);
      if (reply.sent || authRes !== undefined) return authRes ?? reply;
      // Always check host control-plane admin existence (never empty non-default tenant _admins)
      const hasAdmins = await this.authService.hasAdmins();
      if (!hasAdmins && this.isInitialSetupRequest(req)) {
        return;
      }
      const isAuthorized = Boolean(req.auth?.isAdmin);

      if (!isAuthorized) {
        return this.sendAuthError(
          req,
          reply,
          403,
          ErrorCode.IAM_ADMIN_REQUIRED,
          'Only admins are authorized to access this resource'
        );
      }
    };
  }

  public requireSuperAdminOrInitialSetup() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
      const authRes = await this.handle(req, reply);
      if (reply.sent || authRes !== undefined) return authRes ?? reply;
      // Always check host control-plane admin existence (never empty non-default tenant _admins)
      const hasAdmins = await this.authService.hasAdmins();
      if (!hasAdmins && this.isInitialSetupRequest(req)) {
        return;
      }
      const isAuthorized = Boolean(req.auth?.isSuperAdmin);

      if (!isAuthorized) {
        return this.sendAuthError(
          req,
          reply,
          403,
          ErrorCode.IAM_SUPER_ADMIN_REQUIRED,
          'Only super-admins are authorized to access this resource'
        );
      }
    };
  }

  public requireAuth() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
      const authRes = await this.handle(req, reply);
      if (reply.sent || authRes !== undefined) return authRes ?? reply;
      if (!req.auth) {
        return this.sendAuthError(
          req,
          reply,
          401,
          ErrorCode.IAM_UNAUTHENTICATED,
          'Authentication required to access this resource'
        );
      }
    };
  }

  /**
   * Unified central policy guard for non-collection entities (`function`, `flow`, `queue`, `cron`).
   */
  public requirePermission(
    resourceType: 'function' | 'flow' | 'queue' | 'cron',
    action: PolicyAction,
    resourceNameParam?: string
  ) {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
      const authRes = await this.handle(req, reply);
      if (reply.sent || authRes !== undefined) return authRes ?? reply;

      if (req.auth?.isAdmin) {
        return;
      }

      const authz = this.getAuthorizationService(req);
      let resourceName =
        (resourceNameParam ? String((req.params as any)?.[resourceNameParam] || '').trim() : '') || '*';

      // Normalize ID-or-name route parameters to the canonical resource key used in _resource_access
      if (resourceName !== '*') {
        if (resourceType === 'cron' && (req as any)?.appScope?.cron) {
          try {
            const sched = await (req as any).appScope.cron.getSchedule(resourceName);
            if (sched?.name) {
              resourceName = sched.name;
            }
          } catch {
            // Fall through with original param so unauthorized callers get uniform 401/403
          }
        } else if (resourceType === 'queue' && (req as any)?.appScope?.queue) {
          try {
            const q = await (req as any).appScope.queue.getQueue(resourceName);
            if (q?.name) {
              if (q.isSystem || q.name.startsWith('_system:')) {
                return this.sendAuthError(
                  req,
                  reply,
                  403,
                  ErrorCode.IAM_ACCESS_DENIED,
                  `Cannot access reserved system queue '${resourceName}'`,
                  { error: 'Forbidden' }
                );
              }
              resourceName = q.name;
            } else if (resourceName.startsWith('_system:')) {
              return this.sendAuthError(
                req,
                reply,
                403,
                ErrorCode.IAM_ACCESS_DENIED,
                `Cannot access reserved system queue '${resourceName}'`,
                { error: 'Forbidden' }
              );
            }
          } catch {
            // Fall through
          }
        }
      }

      if (!authz) {
        const status = req.auth ? 403 : 401;
        return this.sendAuthError(
          req,
          reply,
          status,
          req.auth ? ErrorCode.IAM_ACCESS_DENIED : ErrorCode.IAM_UNAUTHENTICATED,
          req.auth
            ? `Access denied for '${action}' on ${resourceType} '${resourceName}'`
            : 'Authentication required to access this resource'
        );
      }

      const decision = await authz.authorizeEntity(req.auth, resourceType, resourceName, action);
      if (!decision.allowed) {
        const status = req.auth ? 403 : 401;
        return this.sendAuthError(
          req,
          reply,
          status,
          req.auth ? ErrorCode.IAM_ACCESS_DENIED : ErrorCode.IAM_UNAUTHENTICATED,
          decision.reason
        );
      }
    };
  }
}
