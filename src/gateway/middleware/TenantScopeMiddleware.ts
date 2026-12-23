import type { FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode } from '@nodestackapp/contracts';
import type { AppManager } from '../../control-plane/tenants/AppManager';
import type { AppResolutionMiddleware } from '../http/middleware/AppResolutionMiddleware';
import { NotFoundError } from '../../kernel/errors/AppError';
import { ExecutionContext } from '../../kernel/context/ExecutionContext';
import { CloudErrorSerializer } from '../CloudErrorSerializer';

const V1_TENANT_PREFIX_REGEX = /^\/api\/v1\/tenants\/([^/?#]+)(?:\/|$)/;
const V1_CONTROL_TENANT_EXT_REGEX = /^\/api\/v1\/control\/tenants\/([^/?#]+)\/extensions(?:\/|$)/;

/**
 * Resolves tenant runtime scope for HTTP requests.
 *
 * - On `/api/v1/tenants/:tenantId/*`: **strict fail-closed** resolution with zero `'default'` fallback.
 *   Returns `404 TENANT_NOT_FOUND` for unknown/deleting tenants and `403 TENANT_SUSPENDED` for suspended tenants.
 * - On `/api/v1/control/tenants/:tenantId/extensions/*`: marks `req.isControlPlane = true` and resolves
 *   `:tenantId` fail-closed so control-plane plugin/extension management targets the requested tenant.
 * - On other `/api/v1/control/*`: binds the host control-plane scope (`default`).
 * - On transitional `/api/*` and `/_/*` routes: delegates to `AppResolutionMiddleware` and populates `req.tenant`.
 */
export class TenantScopeMiddleware {
  constructor(
    private readonly appManager: AppManager,
    private readonly legacyResolver?: AppResolutionMiddleware
  ) {}

  public async handle(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
    if (req.appScope) {
      if (!req.tenant) req.tenant = req.appScope.container;
      return;
    }

    const urlPath = (req.url || '').split('?')[0];

    // 1. Versioned v3 Data Plane: /api/v1/tenants/:tenantId/*
    if (urlPath.startsWith('/api/v1/tenants/')) {
      const match = urlPath.match(V1_TENANT_PREFIX_REGEX);
      if (!match || !match[1]) {
        return CloudErrorSerializer.send(reply, req, {
          statusCode: 404,
          code: ErrorCode.TENANT_NOT_FOUND,
          message: 'Tenant identifier is required in /api/v1/tenants/:tenantId/*',
        });
      }
      return this.resolveTenantFailClosed(req, reply, match[1]);
    }

    // 2. Versioned v3 Control Plane: /api/v1/control/*
    if (urlPath === '/api/v1/control' || urlPath.startsWith('/api/v1/control/')) {
      req.isControlPlane = true;
      const extMatch = urlPath.match(V1_CONTROL_TENANT_EXT_REGEX);
      if (extMatch && extMatch[1]) {
        return this.resolveTenantFailClosed(req, reply, extMatch[1]);
      }
      const scope = await this.appManager.get('default');
      this.attachScope(req, scope);
      return;
    }

    // 2.5 Unmatched /api/v1/* paths never fall through to legacyResolver (handled as v1 404 CloudErrorResponse)
    if (req.isV1Api) {
      return;
    }

    // 3. Transitional unversioned routes (/api/*, /_/*)
    if (this.legacyResolver) {
      const res = await this.legacyResolver.resolve()(req, reply);
      if (req.appScope) {
        this.attachScope(req, req.appScope);
      }
      return res;
    }
  }

  private async resolveTenantFailClosed(
    req: FastifyRequest,
    reply: FastifyReply,
    rawTenantId: string
  ): Promise<FastifyReply | void> {
    let tenantId: string;
    try {
      tenantId = decodeURIComponent(rawTenantId).trim();
    } catch {
      return CloudErrorSerializer.send(reply, req, {
        statusCode: 400,
        code: ErrorCode.BAD_REQUEST,
        message: 'Malformed URL-encoded tenant identifier',
      });
    }

    if (!tenantId || tenantId === 'undefined' || tenantId === 'null') {
      return CloudErrorSerializer.send(reply, req, {
        statusCode: 404,
        code: ErrorCode.TENANT_NOT_FOUND,
        message: `Tenant '${tenantId}' not found`,
      });
    }

    try {
      const scope = await this.appManager.get(tenantId);
      if (scope.app.status === 'deleting') {
        return CloudErrorSerializer.send(reply, req, {
          statusCode: 404,
          code: ErrorCode.TENANT_NOT_FOUND,
          message: `Tenant '${tenantId}' not found`,
        });
      }
      if (scope.app.status === 'suspended') {
        return CloudErrorSerializer.send(reply, req, {
          statusCode: 403,
          code: ErrorCode.TENANT_SUSPENDED,
          message: `Tenant '${scope.app.name}' is suspended`,
        });
      }

      this.attachScope(req, scope);
      return;
    } catch (err: any) {
      if (err instanceof NotFoundError) {
        return CloudErrorSerializer.send(reply, req, {
          statusCode: 404,
          code: ErrorCode.TENANT_NOT_FOUND,
          message: `Tenant '${tenantId}' not found`,
        });
      }
      return CloudErrorSerializer.send(reply, req, {
        statusCode: 500,
        code: ErrorCode.INTERNAL_ERROR,
        message: err?.message || 'Failed to resolve tenant scope',
      });
    }
  }

  private attachScope(req: FastifyRequest, scope: NonNullable<FastifyRequest['appScope']>): void {
    req.appScope = scope;
    req.tenant = scope.container;
    req.appContext = {
      app: scope.app,
      name: scope.app.name,
      id: scope.app.id,
    };
    if (req._logContext) {
      req._logContext.appName = scope.app.name;
    }
    ExecutionContext.patch({
      tenantId: scope.app.name,
      region: scope.app.region,
    });
  }
}
