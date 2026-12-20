import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode, type PolicyEvaluationRequest } from '@nodestackapp/contracts';
import type { RouteRegistrationContext } from '../../contracts/http';
import { AppError } from '../../kernel/errors/AppError';
import { CloudErrorSerializer } from '../CloudErrorSerializer';
import type { GatewayControllerBundle, GatewayRateLimiters, IBuiltInRouteRegistrar } from './types';

const VALID_PRINCIPAL_TYPES = new Set([
  'anonymous',
  'user',
  'admin',
  'super_admin',
  'api_key',
  'service',
]);

function sendNotImplemented(req: FastifyRequest, reply: FastifyReply, feature: string) {
  if (req.isV1Api) {
    return CloudErrorSerializer.send(reply, req, {
      statusCode: 501,
      code: ErrorCode.NOT_IMPLEMENTED,
      message: `${feature} is not enabled on this host`,
    });
  }
  return reply.status(501).send();
}

function validatePolicyEvaluationBody(body: unknown): PolicyEvaluationRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(
      'Policy evaluation payload must be a JSON object',
      400,
      undefined,
      ErrorCode.VALIDATION_ERROR
    );
  }

  const record = body as Record<string, unknown>;
  const action = typeof record.action === 'string' ? record.action.trim() : '';
  if (!action) {
    throw new AppError(
      'Policy evaluation requires a non-empty "action" string',
      400,
      { field: 'action' },
      ErrorCode.VALIDATION_ERROR
    );
  }

  const resource = typeof record.resource === 'string' ? record.resource.trim() : '';
  if (!resource) {
    throw new AppError(
      'Policy evaluation requires a non-empty "resource" NRN string',
      400,
      { field: 'resource' },
      ErrorCode.VALIDATION_ERROR
    );
  }

  const principal = record.principal;
  if (!principal || typeof principal !== 'object' || Array.isArray(principal)) {
    throw new AppError(
      'Policy evaluation requires a "principal" object',
      400,
      { field: 'principal' },
      ErrorCode.VALIDATION_ERROR
    );
  }

  const principalType = (principal as Record<string, unknown>).type;
  if (typeof principalType !== 'string' || !VALID_PRINCIPAL_TYPES.has(principalType)) {
    throw new AppError(
      `Invalid "principal.type": must be one of ${Array.from(VALID_PRINCIPAL_TYPES).join(', ')}`,
      400,
      { field: 'principal.type' },
      ErrorCode.VALIDATION_ERROR
    );
  }

  if (
    record.context !== undefined &&
    (record.context === null || typeof record.context !== 'object' || Array.isArray(record.context))
  ) {
    throw new AppError(
      'Policy evaluation "context" must be a JSON object when provided',
      400,
      { field: 'context' },
      ErrorCode.VALIDATION_ERROR
    );
  }

  return record as unknown as PolicyEvaluationRequest;
}

function renderOAuthCallbackHtml(req: FastifyRequest, reply: FastifyReply): FastifyReply {
  const data = {
    ...(typeof req.query === 'object' && req.query !== null ? req.query : {}),
    ...(typeof req.body === 'object' && req.body !== null ? req.body : {}),
  } as any;

  const code = data.code || null;
  const state = data.state || null;
  const error = data.error || data.error_description || null;
  let user = data.user || null;
  if (typeof user === 'string') {
    try {
      user = JSON.parse(user);
    } catch {
      // Keep raw string if not JSON
    }
  }

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>OAuth Callback</title>
</head>
<body>
  <script>
    (function() {
      var payload = {
        type: 'nodestack_oauth_callback',
        code: ${JSON.stringify(code)},
        state: ${JSON.stringify(state)},
        error: ${JSON.stringify(error)},
        user: ${JSON.stringify(user)}
      };
      if (window.opener) {
        window.opener.postMessage(payload, '*');
        window.close();
      } else {
        document.body.innerText = 'Authentication complete. You can close this window.';
      }
    })();
  </script>
  <p>Authenticating, please wait...</p>
</body>
</html>`;

  return reply.type('text/html').send(html);
}

/**
 * IAM Data Plane route registrar (`/api/v1/tenants/:tenantId/iam/*`).
 * Exposes end-user auth, OAuth2 callbacks, IAM users, roles, access switchboard,
 * universal policy evaluation, and API keys.
 */
export class IamRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'iam';

  constructor(
    private readonly controllers: GatewayControllerBundle,
    private readonly rateLimiters: GatewayRateLimiters
  ) {}

  private mountOnPrefix(app: FastifyInstance, prefix: string, includeV1Endpoints: boolean): void {
    const { authMiddleware, authController, iamUserController, policyController, apiKeyController } =
      this.controllers;

    const requireAdmin = authMiddleware.requireAdmin();
    const requireAuth = authMiddleware.requireAuth();
    const regLimit = this.rateLimiters.registration;
    const verLimit = this.rateLimiters.verification;

    // Auth Config & End-User Lifecycle
    app.get(`${prefix}/auth/config`, (req: any, reply) => authController.getAuthConfig(req, reply));
    app.put(`${prefix}/auth/config`, { preHandler: requireAdmin }, (req: any, reply) =>
      authController.updateAuthConfig(req, reply)
    );
    app.post(`${prefix}/auth/register`, { preHandler: regLimit }, (req: any, reply) =>
      authController.register(req, reply)
    );
    app.post(`${prefix}/auth/login`, (req: any, reply) => authController.login(req, reply));
    app.post(`${prefix}/auth/refresh`, { preHandler: requireAuth }, (req: any, reply) =>
      authController.refresh(req, reply)
    );
    app.post(`${prefix}/auth/logout`, { preHandler: requireAuth }, (req: any, reply) =>
      authController.logout(req, reply)
    );
    app.get(`${prefix}/auth/me`, { preHandler: requireAuth }, (req: any, reply) => authController.getMe(req, reply));
    app.patch(`${prefix}/auth/me`, { preHandler: requireAuth }, (req: any, reply) => authController.updateMe(req, reply));
    app.get(`${prefix}/auth/me/identities`, { preHandler: requireAuth }, (req: any, reply) =>
      authController.getMyIdentities(req, reply)
    );
    app.delete(`${prefix}/auth/me/identities/:identityId`, { preHandler: requireAuth }, (req: any, reply) =>
      authController.unlinkMyIdentity(req, reply)
    );
    app.get(`${prefix}/auth/methods`, (req: any, reply) => authController.listMethods(req, reply));
    app.post(`${prefix}/auth/oauth2`, (req: any, reply) => authController.authWithOAuth2(req, reply));
    app.post(`${prefix}/auth/request-verification`, { preHandler: verLimit }, (req: any, reply) =>
      authController.requestVerification(req, reply)
    );
    app.post(`${prefix}/auth/confirm-verification`, { preHandler: verLimit }, (req: any, reply) =>
      authController.confirmVerification(req, reply)
    );

    // OAuth2 Callback HTML bridges
    app.get(`${prefix}/oauth2-redirect`, renderOAuthCallbackHtml);
    app.post(`${prefix}/oauth2-redirect`, renderOAuthCallbackHtml);
    app.get(`${prefix}/oauth2/callback`, renderOAuthCallbackHtml);
    app.post(`${prefix}/oauth2/callback`, renderOAuthCallbackHtml);

    // Admin IAM User Management
    app.get(`${prefix}/auth/users`, { preHandler: requireAdmin }, (req: any, reply) =>
      iamUserController ? iamUserController.list(req, reply) : sendNotImplemented(req, reply, 'IAM user management')
    );
    app.post(`${prefix}/auth/users`, { preHandler: requireAdmin }, (req: any, reply) =>
      iamUserController ? iamUserController.create(req, reply) : sendNotImplemented(req, reply, 'IAM user management')
    );
    app.get(`${prefix}/auth/users/:userId`, { preHandler: requireAdmin }, (req: any, reply) =>
      iamUserController ? iamUserController.getOne(req, reply) : sendNotImplemented(req, reply, 'IAM user management')
    );
    app.patch(`${prefix}/auth/users/:userId`, { preHandler: requireAdmin }, (req: any, reply) =>
      iamUserController ? iamUserController.update(req, reply) : sendNotImplemented(req, reply, 'IAM user management')
    );
    app.delete(`${prefix}/auth/users/:userId`, { preHandler: requireAdmin }, (req: any, reply) =>
      iamUserController ? iamUserController.delete(req, reply) : sendNotImplemented(req, reply, 'IAM user management')
    );
    app.post(`${prefix}/auth/users/:userId/revoke-sessions`, { preHandler: requireAdmin }, (req: any, reply) =>
      iamUserController ? iamUserController.revokeSessions(req, reply) : sendNotImplemented(req, reply, 'IAM user management')
    );
    app.get(`${prefix}/auth/users/:userId/identities`, { preHandler: requireAdmin }, (req: any, reply) =>
      iamUserController ? iamUserController.listIdentities(req, reply) : sendNotImplemented(req, reply, 'IAM user management')
    );
    app.delete(`${prefix}/auth/users/:userId/identities/:identityId`, { preHandler: requireAdmin }, (req: any, reply) =>
      iamUserController ? iamUserController.unlinkIdentity(req, reply) : sendNotImplemented(req, reply, 'IAM user management')
    );

    // Access Switchboard, Policies, Roles & User Access
    app.get(`${prefix}/auth/access`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.listAccess(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.get(`${prefix}/auth/access/:resourceType/:resourceName`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.getAccess(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.put(`${prefix}/auth/access/:resourceType/:resourceName`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.setAccess(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.delete(`${prefix}/auth/access/:resourceType/:resourceName`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.resetAccess(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.get(`${prefix}/auth/permissions`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.catalog(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.post(`${prefix}/auth/simulate`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.simulate(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.get(`${prefix}/auth/users/:userId/permissions`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.getUserPermissions(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.put(`${prefix}/auth/users/:userId/permissions`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.setUserPermissions(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.get(`${prefix}/auth/users/:userId/roles`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.getUserRoles(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.put(`${prefix}/auth/users/:userId/roles`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.setUserRoles(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.get(`${prefix}/auth/roles`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.listRoles(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.post(`${prefix}/auth/roles`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.createRole(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.get(`${prefix}/auth/roles/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.getRole(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.patch(`${prefix}/auth/roles/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.updateRole(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );
    app.delete(`${prefix}/auth/roles/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      policyController ? policyController.deleteRole(req, reply) : sendNotImplemented(req, reply, 'IAM policy management')
    );

    // API Keys
    app.get(`${prefix}/api-keys`, { preHandler: requireAdmin }, (req: any, reply) =>
      apiKeyController ? apiKeyController.list(req, reply) : sendNotImplemented(req, reply, 'API key management')
    );
    app.post(`${prefix}/api-keys`, { preHandler: requireAdmin }, (req: any, reply) =>
      apiKeyController ? apiKeyController.create(req, reply) : sendNotImplemented(req, reply, 'API key management')
    );
    app.get(`${prefix}/api-keys/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      apiKeyController ? apiKeyController.getOne(req, reply) : sendNotImplemented(req, reply, 'API key management')
    );
    app.patch(`${prefix}/api-keys/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      apiKeyController ? apiKeyController.update(req, reply) : sendNotImplemented(req, reply, 'API key management')
    );
    app.delete(`${prefix}/api-keys/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
      apiKeyController ? apiKeyController.delete(req, reply) : sendNotImplemented(req, reply, 'API key management')
    );
    app.post(`${prefix}/api-keys/:id/rotate`, { preHandler: requireAdmin }, (req: any, reply) =>
      apiKeyController ? apiKeyController.rotate(req, reply) : sendNotImplemented(req, reply, 'API key management')
    );
    app.post(`${prefix}/api-keys/simulate`, { preHandler: requireAdmin }, (req: any, reply) =>
      apiKeyController ? apiKeyController.simulate(req, reply) : sendNotImplemented(req, reply, 'API key management')
    );
    app.post(`${prefix}/api-keys/:id/simulate`, { preHandler: requireAdmin }, (req: any, reply) =>
      apiKeyController ? apiKeyController.simulate(req, reply) : sendNotImplemented(req, reply, 'API key management')
    );

    if (includeV1Endpoints) {
      // Universal v3 IAM Policy Evaluation endpoint
      app.post(`${prefix}/policies/evaluate`, { preHandler: requireAdmin }, async (req: any, reply) => {
        const evaluator = req.appScope?.policyEvaluator;
        if (!evaluator?.evaluatePolicy) {
          return sendNotImplemented(req, reply, 'IAM policy evaluation');
        }
        const validated = validatePolicyEvaluationBody(req.body);
        const decision = await evaluator.evaluatePolicy(validated);
        return reply.status(200).send(decision);
      });
    }
  }

  public registerRoutes(ctx: RouteRegistrationContext): void {
    this.mountOnPrefix(ctx.app, ctx.prefix, true);
  }

  public registerTransitionalRoutes(app: FastifyInstance): void {
    this.mountOnPrefix(app, '/api', false);
    this.mountOnPrefix(app, '/api/apps/:appId', false);
  }
}
