import { FastifyRequest, FastifyReply } from 'fastify';
import { AuthService, AuthClaims } from '../../auth/AuthService';
import { ApiKeyService, hasScope, hasQueueScope } from '../../auth/ApiKeyService';
import type { RealtimeAuthRevalidator } from '../../realtime/RealtimeService';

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
    private apiKeyService?: ApiKeyService
  ) {}

  public setApiKeyService(service: ApiKeyService): void {
    this.apiKeyService = service;
  }

  public getAuthService(req?: FastifyRequest): AuthService {
    return (req as any)?.appScope?.auth || this.authService;
  }

  public getApiKeyService(req?: FastifyRequest): ApiKeyService | undefined {
    return (req as any)?.appScope?.apiKeys || this.apiKeyService;
  }

  public async handle(req: FastifyRequest, reply?: FastifyReply): Promise<void> {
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
      const isTenantApp = Boolean(appScope && !appScope.app?.isDefault && appScope.app?.slug !== 'default');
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
            const hasAdminPrivilege =
              globalKey.role === 'admin' ||
              (Array.isArray(globalKey.scopes) && (globalKey.scopes.includes('*') || globalKey.scopes.includes('admin:*')));
            if (hasAdminPrivilege) {
              result = globalResult;
              verifiedInTenant = false;
              verifiedApiKeyService = this.apiKeyService;
            }
          }
        }

        if (result.valid && result.apiKey) {
          const key = result.apiKey;
          const hasAdminPrivilege = key.role === 'admin' || key.scopes.includes('*') || key.scopes.includes('admin:*');
          const isSuperAdmin = !verifiedInTenant && hasAdminPrivilege;
          req.auth = {
            id: key.id,
            email: `${key.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}@service.nodestack.local`,
            collection: '_api_keys',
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
          };
          const expectedSecretHash = key.secretHash;
          requestAuthRevalidators.set(req, (claims) =>
            verifiedApiKeyService.verifyClaims(claims as AuthClaims, {
              expectedSecretHash,
              clientIp,
            })
          );
          return;
        }
      }
      // If an explicit API key was provided but was invalid, do not attempt to parse it as JWT
      return;
    }

    // 2. Standard JWT Authentication (Bearer <jwt> or ?token=<jwt>)
    let token: string | undefined;
    const authHeader = req.headers.authorization;
    if (authHeader && (authHeader.startsWith('Bearer ') || authHeader.startsWith('bearer '))) {
      token = authHeader.substring(7).trim();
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
      const authService = this.getAuthService(req);
      let verifiedAuthService = authService;
      let authError: any;
      try {
        req.auth = await authService.verifyToken(token);
      } catch (err: any) {
        authError = err;
        // Fallback to global authService if scoped verification fails for super-admin tokens
        if (authService !== this.authService) {
          try {
            const adminClaims = await this.authService.verifyToken(token);
            if (adminClaims && adminClaims.isSuperAdmin) {
              req.auth = adminClaims;
              verifiedAuthService = this.authService;
              authError = undefined;
            }
          } catch (adminErr: any) {
            authError = adminErr || authError;
          }
        }
      }

      if (!req.auth) {
        if (this.isInitialSetupRequest(req) && !(await authService.hasAdmins())) {
          return;
        }
        if (reply && !reply.sent) {
          reply.status(401).send({
            statusCode: 401,
            message: authError?.message || 'Invalid or expired authentication token',
          });
          return;
        }
        return;
      }

      requestAuthRevalidators.set(req, (claims) => verifiedAuthService.verifyClaims(claims as AuthClaims));
    }
  }

  public requireSuperAdmin() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await this.handle(req, reply);
      if (reply.sent) return;
      const isAuthorized = Boolean(req.auth?.isSuperAdmin);

      if (!isAuthorized) {
        reply.status(403).send({
          statusCode: 403,
          message: 'Only super-admins are authorized to access this resource',
        });
      }
    };
  }

  public requireAdmin() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await this.handle(req, reply);
      if (reply.sent) return;
      const isAuthorized =
        Boolean(req.auth?.isAdmin) ||
        Boolean(req.auth?.isApiKey && (req.auth.scopes?.includes('*') || req.auth.scopes?.includes('admin:*')));

      if (!isAuthorized) {
        reply.status(403).send({
          statusCode: 403,
          message: 'Only admins are authorized to access this resource',
        });
      }
    };
  }

  private isInitialSetupRequest(req: FastifyRequest): boolean {
    const method = (req.method || '').toUpperCase();
    const rawUrl = req.raw?.url || req.url || '';
    const pathname = (rawUrl.split('?')[0] || '').replace(/\/+/g, '/').replace(/\/+$/, '') || '/';
    const routerPath = (req as any).routerPath || '';

    const isInitialAdminCreation =
      method === 'POST' &&
      (pathname === '/api/admins' ||
        pathname === '/api/admins/create-initial' ||
        routerPath === '/api/admins' ||
        routerPath === '/api/admins/create-initial' ||
        /^\/api\/apps\/[^/]+\/admins(\/create-initial)?$/.test(pathname));

    const isInitialSetupRoute =
      method === 'POST' &&
      (pathname === '/api/templates/apply' ||
        /^\/api\/templates\/[^/]+\/apply$/.test(pathname) ||
        /^\/api\/apps\/[^/]+\/templates(\/[^/]+)?\/apply$/.test(pathname) ||
        routerPath === '/api/templates/apply' ||
        routerPath === '/api/templates/:template/apply' ||
        routerPath === '/api/apps/:appId/templates/apply' ||
        routerPath === '/api/apps/:appId/templates/:template/apply');

    return isInitialAdminCreation || isInitialSetupRoute;
  }

  public requireAdminOrInitialSetup() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await this.handle(req, reply);
      if (reply.sent) return;
      const authService = this.getAuthService(req);
      const hasAdmins = await authService.hasAdmins();
      if (!hasAdmins && this.isInitialSetupRequest(req)) {
        return;
      }
      const isAuthorized =
        Boolean(req.auth?.isAdmin) ||
        Boolean(req.auth?.isApiKey && (req.auth.scopes?.includes('*') || req.auth.scopes?.includes('admin:*')));

      if (!isAuthorized) {
        reply.status(403).send({
          statusCode: 403,
          message: 'Only admins are authorized to access this resource',
        });
      }
    };
  }

  public requireAuth() {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await this.handle(req, reply);
      if (reply.sent) return;
      if (!req.auth) {
        reply.status(401).send({
          statusCode: 401,
          message: 'Authentication required to access this resource',
        });
      }
    };
  }

  public requireScope(resource: string, action: string) {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await this.handle(req, reply);
      if (reply.sent) return;
      if (!req.auth) {
        return reply.status(401).send({
          statusCode: 401,
          message: 'Authentication required to access this resource',
        });
      }
      if (!hasScope(req.auth, resource, action)) {
        return reply.status(403).send({
          statusCode: 403,
          message: `API Key missing required scope for '${resource}:${action}'`,
        });
      }
    };
  }

  public requireAdminOrScope(resource: string, action: string) {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await this.handle(req, reply);
      if (reply.sent) return;
      if (!req.auth) {
        return reply.status(401).send({
          statusCode: 401,
          message: 'Authentication required to access this resource',
        });
      }
      const queueName = resource === 'queues' ? (req.params as any)?.name : undefined;
      const isAuthorized =
        Boolean(req.auth.isAdmin) ||
        Boolean(
          req.auth.isApiKey &&
            (resource === 'queues'
              ? hasQueueScope(req.auth, queueName, action as 'send' | 'read' | 'delete')
              : hasScope(req.auth, resource, action) ||
                (action === 'send' && (hasScope(req.auth, resource, 'write') || hasScope(req.auth, resource, 'create'))) ||
                (action === 'read' && hasScope(req.auth, resource, 'view')))
        );

      if (!isAuthorized) {
        return reply.status(403).send({
          statusCode: 403,
          message: `Only admins or API Keys with '${resource}:${action}' scope are authorized to access this resource`,
        });
      }
    };
  }
}
