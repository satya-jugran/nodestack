import type { IOpenApiContributor } from '../../../contracts/http';
import { addDualPath, ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

export class IamOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'iam';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const iamPrefix = `${options.tenantPrefix || '/api/v1/tenants/default'}/iam`;
    const legacyPrefix = options.legacyPrefix || '/api';
    const includeLegacy = options.includeLegacyPaths ?? false;
    const schemas = spec.components.schemas;

    ensureTag(spec, 'IAM & Auth', 'End-user authentication, OIDC, roles, policies, and API keys.');

    this.registerSchemas(schemas);

    const jsonRef = (ref: string) => ({
      'application/json': { schema: { $ref: `#/components/schemas/${ref}` } },
    });

    addDualPath(
      spec,
      `${iamPrefix}/auth/config`,
      `${legacyPrefix}/auth/config`,
      {
        get: {
          tags: ['IAM & Auth'],
          summary: 'Get tenant authentication configuration',
          responses: { '200': { description: 'Auth config', content: jsonRef('PublicAppAuthConfig') } },
        },
        put: {
          tags: ['IAM & Auth'],
          summary: 'Update tenant authentication configuration',
          security: [{ BearerAuth: [] }],
          requestBody: { required: true, content: jsonRef('AppAuthConfig') },
          responses: { '200': { description: 'Updated auth config' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${iamPrefix}/auth/register`,
      `${legacyPrefix}/auth/register`,
      {
        post: {
          tags: ['IAM & Auth'],
          summary: 'Register a new end-user account',
          requestBody: { required: true, content: jsonRef('RegisterRequest') },
          responses: { '201': { description: 'User registered', content: jsonRef('AuthResponse') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${iamPrefix}/auth/login`,
      `${legacyPrefix}/auth/login`,
      {
        post: {
          tags: ['IAM & Auth'],
          summary: 'Authenticate user with email and password',
          requestBody: { required: true, content: jsonRef('LoginRequest') },
          responses: { '200': { description: 'Authenticated', content: jsonRef('AuthResponse') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${iamPrefix}/auth/me`,
      `${legacyPrefix}/auth/me`,
      {
        get: {
          tags: ['IAM & Auth'],
          summary: 'Get authenticated user profile',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'User profile', content: jsonRef('UserModel') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${iamPrefix}/auth/refresh`,
      `${legacyPrefix}/auth/refresh`,
      {
        post: {
          tags: ['IAM & Auth'],
          summary: 'Refresh authenticated user token',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Refreshed token', content: jsonRef('AuthResponse') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${iamPrefix}/auth/logout`,
      `${legacyPrefix}/auth/logout`,
      {
        post: {
          tags: ['IAM & Auth'],
          summary: 'Revoke active user session',
          security: [{ BearerAuth: [] }],
          responses: { '204': { description: 'Session revoked' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${iamPrefix}/auth/users`,
      `${legacyPrefix}/auth/users`,
      {
        get: {
          tags: ['IAM & Auth'],
          summary: 'List directory users',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Users list', content: jsonRef('UserListResult') } },
        },
        post: {
          tags: ['IAM & Auth'],
          summary: 'Create a directory user',
          security: [{ BearerAuth: [] }],
          responses: { '201': { description: 'User created', content: jsonRef('UserModel') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${iamPrefix}/policies/evaluate`,
      null,
      {
        post: {
          tags: ['IAM & Auth'],
          summary: 'Evaluate a declarative IAM policy request against tenant policies',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Policy decision' } },
        },
      },
      false
    );

    addDualPath(
      spec,
      `${iamPrefix}/api-keys`,
      `${legacyPrefix}/api-keys`,
      {
        get: {
          tags: ['IAM & Auth'],
          summary: 'List tenant API keys',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'API keys list' } },
        },
        post: {
          tags: ['IAM & Auth'],
          summary: 'Create a scoped API key',
          security: [{ BearerAuth: [] }],
          responses: { '201': { description: 'API key created' } },
        },
      },
      includeLegacy
    );
  }

  private registerSchemas(schemas: Record<string, any>): void {
    schemas.ExternalOidcConfig = {
      type: 'object',
      properties: {
        issuer: { type: 'string', format: 'uri', example: 'https://auth.example.com' },
        jwksUri: { type: 'string', format: 'uri' },
        audience: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        allowedClientIds: { type: 'array', items: { type: 'string' } },
        acceptedTokenTypes: { type: 'array', items: { type: 'string' } },
        algorithms: { type: 'array', items: { type: 'string' } },
        claims: { type: 'object', additionalProperties: { type: 'string' } },
        adminRoles: { type: 'array', items: { type: 'string' } },
        adminScopes: { type: 'array', items: { type: 'string' } },
        clockToleranceSec: { type: 'integer', minimum: 0, maximum: 300 },
        jwksCacheTtlSec: { type: 'integer', minimum: 10, maximum: 86400 },
        requireDpop: { type: 'boolean' },
        profileCollection: { type: 'string' },
      },
      required: ['issuer', 'audience'],
    };

    schemas.AppAuthConfig = {
      type: 'object',
      properties: {
        oidc: { $ref: '#/components/schemas/ExternalOidcConfig' },
        allowSuperAdminBypass: { type: 'boolean', default: true },
        allowSelfRegistration: { type: 'boolean', default: true },
        autoLinkVerifiedEmail: { type: 'boolean', default: true },
        minPasswordLength: { type: 'integer', minimum: 8, maximum: 128, default: 8 },
        requireVerifiedEmail: { type: 'boolean', default: false },
        defaultRoleIds: { type: 'array', items: { type: 'string' } },
      },
    };

    schemas.PublicAppAuthConfig = {
      type: 'object',
      properties: {
        authMode: { type: 'string', enum: ['local', 'external_oidc', 'hybrid'], example: 'local' },
        allowSelfRegistration: { type: 'boolean', default: true },
        requireVerifiedEmail: { type: 'boolean', default: false },
        minPasswordLength: { type: 'integer', default: 8 },
        oidc: { type: 'object', additionalProperties: true },
      },
      required: ['authMode', 'allowSelfRegistration', 'requireVerifiedEmail', 'minPasswordLength'],
    };

    schemas.UserModel = {
      type: 'object',
      properties: {
        id: { type: 'string', example: 'usr_01j...' },
        email: { type: 'string', format: 'email', nullable: true },
        displayName: { type: 'string', nullable: true },
        avatar: { type: 'string', nullable: true },
        verified: { type: 'boolean' },
        disabled: { type: 'boolean' },
        authSource: { type: 'string', enum: ['local', 'oauth2', 'external_oidc'] },
        metadata: { type: 'object', additionalProperties: true },
        lastLoginAt: { type: 'string', format: 'date-time', nullable: true },
        created: { type: 'string', format: 'date-time' },
        updated: { type: 'string', format: 'date-time' },
      },
    };

    schemas.ExpandedUser = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        displayName: { type: 'string', nullable: true },
        avatar: { type: 'string', nullable: true },
        verified: { type: 'boolean' },
        email: { type: 'string', format: 'email', nullable: true },
        created: { type: 'string', format: 'date-time' },
      },
    };

    schemas.ExternalIdentity = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        userId: { type: 'string' },
        providerType: { type: 'string' },
        provider: { type: 'string' },
        issuer: { type: 'string' },
        subject: { type: 'string' },
        email: { type: 'string', format: 'email', nullable: true },
        lastSeenAt: { type: 'string', format: 'date-time', nullable: true },
      },
    };

    schemas.AuthResponse = {
      type: 'object',
      properties: {
        token: { type: 'string' },
        user: { $ref: '#/components/schemas/UserModel' },
      },
    };

    schemas.RegisterRequest = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', format: 'password' },
        displayName: { type: 'string' },
      },
      required: ['email', 'password'],
    };

    schemas.LoginRequest = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', format: 'password' },
      },
      required: ['email', 'password'],
    };

    schemas.UserListResult = {
      type: 'object',
      properties: {
        page: { type: 'integer' },
        perPage: { type: 'integer' },
        totalItems: { type: 'integer' },
        totalPages: { type: 'integer' },
        items: { type: 'array', items: { $ref: '#/components/schemas/UserModel' } },
      },
    };
  }
}
