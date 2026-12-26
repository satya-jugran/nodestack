import type { IOpenApiContributor } from '../../../contracts/http';
import { addDualPath, ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

export class ControlPlaneOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'control';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const controlPrefix = options.controlPrefix || '/api/v1/control';
    // Host-level control-plane legacy endpoints are always mounted under '/api' (never '/api/apps/:appId')
    const legacyPrefix = '/api';
    const includeLegacy = options.includeLegacyPaths ?? false;
    const schemas = spec.components.schemas;

    ensureTag(spec, 'Control Plane', 'Host health, settings, super-admin auth, and tenant lifecycle.');

    schemas.HealthResponse = {
      type: 'object',
      properties: {
        status: { type: 'string', example: 'ok' },
        version: { type: 'string', example: '3.1.0' },
        role: { type: 'string', example: 'all-in-one' },
        appName: { type: 'string', example: 'NodeStack' },
        uptime: { type: 'number', example: 1234.5 },
      },
    };
    schemas.SettingsResponse = {
      type: 'object',
      properties: {
        appName: { type: 'string', example: 'NodeStack' },
        dev: { type: 'boolean', example: true },
        demoMode: { type: 'boolean', example: false },
      },
    };
    schemas.AdminModel = {
      type: 'object',
      properties: {
        id: { type: 'string', example: 'adm_01j...' },
        email: { type: 'string', format: 'email' },
        displayName: { type: 'string', nullable: true },
        avatar: { type: 'string', nullable: true },
        verified: { type: 'boolean' },
        disabled: { type: 'boolean' },
        lastLoginAt: { type: 'string', format: 'date-time', nullable: true },
        created: { type: 'string', format: 'date-time' },
        updated: { type: 'string', format: 'date-time' },
      },
    };
    schemas.AdminListResponse = {
      type: 'object',
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/AdminModel' } },
        totalItems: { type: 'integer' },
      },
    };
    schemas.UpdateAdminRequest = {
      type: 'object',
      properties: {
        displayName: { type: 'string', nullable: true },
        avatar: { type: 'string', nullable: true },
        password: { type: 'string', format: 'password' },
        disabled: { type: 'boolean' },
      },
    };
    schemas.UpdateAdminMeRequest = {
      type: 'object',
      properties: {
        displayName: { type: 'string', nullable: true },
        avatar: { type: 'string', nullable: true },
        oldPassword: { type: 'string', format: 'password' },
        password: { type: 'string', format: 'password' },
      },
    };
    schemas.AdminAuthResponse = {
      type: 'object',
      properties: {
        token: { type: 'string' },
        admin: { $ref: '#/components/schemas/AdminModel' },
      },
    };
    schemas.AuthWithPasswordRequest = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', format: 'password' },
      },
      required: ['email', 'password'],
    };
    schemas.CreateInitialAdminRequest = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', format: 'password' },
        displayName: { type: 'string', nullable: true },
      },
      required: ['email', 'password'],
    };
    schemas.TenantModel = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        displayName: { type: 'string' },
        orgId: { type: 'string', example: 'org_default' },
        region: { type: 'string', example: 'local' },
        environment: { type: 'string', enum: ['development', 'staging', 'production'] },
        status: { type: 'string', enum: ['active', 'suspended', 'provisioning', 'deleting'] },
        nrn: { type: 'string', example: 'nrn:ns:control:local:crm:tenant/crm' },
      },
    };

    const jsonRef = (ref: string) => ({ 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } });

    addDualPath(
      spec,
      '/api/v1/health',
      null,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'Role-neutral liveness health probe (available on all HTTP roles)',
          responses: { '200': { description: 'Node is healthy', content: jsonRef('HealthResponse') } },
        },
      },
      false
    );

    addDualPath(
      spec,
      `${controlPrefix}/health`,
      `${legacyPrefix}/health`,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'Health check',
          responses: { '200': { description: 'Host is healthy', content: jsonRef('HealthResponse') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/settings`,
      `${legacyPrefix}/settings`,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'Get host settings',
          responses: { '200': { description: 'Public settings', content: jsonRef('SettingsResponse') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/admins/has-admins`,
      `${legacyPrefix}/admins/has-admins`,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'Check whether an initial super-admin exists',
          responses: { '200': { description: 'Admin initialization status' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/admins/create-initial`,
      `${legacyPrefix}/admins/create-initial`,
      {
        post: {
          tags: ['Control Plane'],
          summary: 'Create the initial super-admin account',
          requestBody: { required: true, content: jsonRef('CreateInitialAdminRequest') },
          responses: { '201': { description: 'Initial super-admin created', content: jsonRef('AdminAuthResponse') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/admins/auth-with-password`,
      `${legacyPrefix}/admins/auth-with-password`,
      {
        post: {
          tags: ['Control Plane'],
          summary: 'Authenticate super-admin with email and password',
          requestBody: { required: true, content: jsonRef('AuthWithPasswordRequest') },
          responses: { '200': { description: 'Authenticated', content: jsonRef('AdminAuthResponse') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/admins/me`,
      `${legacyPrefix}/admins/me`,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'Get authenticated super-admin profile',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Admin profile', content: jsonRef('AdminModel') } },
        },
        patch: {
          tags: ['Control Plane'],
          summary: 'Update authenticated super-admin profile or password',
          security: [{ BearerAuth: [] }],
          requestBody: { required: true, content: jsonRef('UpdateAdminMeRequest') },
          responses: { '200': { description: 'Updated admin profile', content: jsonRef('AdminModel') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/admins`,
      `${legacyPrefix}/admins`,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'List all super-admin accounts',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Super-admins list', content: jsonRef('AdminListResponse') } },
        },
        post: {
          tags: ['Control Plane'],
          summary: 'Create a super-admin account',
          security: [{ BearerAuth: [] }],
          requestBody: { required: true, content: jsonRef('CreateInitialAdminRequest') },
          responses: {
            '201': {
              description: 'Admin created',
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      { $ref: '#/components/schemas/AdminAuthResponse' },
                      { $ref: '#/components/schemas/AdminModel' },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/admins/{id}`,
      `${legacyPrefix}/admins/{id}`,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'Get a super-admin account by ID',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Admin profile', content: jsonRef('AdminModel') } },
        },
        patch: {
          tags: ['Control Plane'],
          summary: 'Update a super-admin account',
          security: [{ BearerAuth: [] }],
          requestBody: { required: true, content: jsonRef('UpdateAdminRequest') },
          responses: { '200': { description: 'Updated admin profile', content: jsonRef('AdminModel') } },
        },
        delete: {
          tags: ['Control Plane'],
          summary: 'Delete a super-admin account',
          security: [{ BearerAuth: [] }],
          responses: { '204': { description: 'Admin deleted' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/admins/{id}/revoke-sessions`,
      `${legacyPrefix}/admins/{id}/revoke-sessions`,
      {
        post: {
          tags: ['Control Plane'],
          summary: 'Revoke all active sessions for a super-admin',
          security: [{ BearerAuth: [] }],
          responses: { '204': { description: 'Sessions revoked' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/tenants`,
      `${legacyPrefix}/apps`,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'List all tenants',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Tenants list' } },
        },
        post: {
          tags: ['Control Plane'],
          summary: 'Provision a new tenant',
          security: [{ BearerAuth: [] }],
          responses: { '201': { description: 'Tenant created', content: jsonRef('TenantModel') } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${controlPrefix}/tenants/{tenantId}`,
      `${legacyPrefix}/apps/{appId}`,
      {
        get: {
          tags: ['Control Plane'],
          summary: 'Get tenant metadata',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Tenant details', content: jsonRef('TenantModel') } },
        },
        patch: {
          tags: ['Control Plane'],
          summary: 'Update tenant configuration',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Tenant updated', content: jsonRef('TenantModel') } },
        },
        delete: {
          tags: ['Control Plane'],
          summary: 'Delete a tenant',
          security: [{ BearerAuth: [] }],
          responses: { '204': { description: 'Tenant deleted' } },
        },
      },
      includeLegacy
    );
  }
}
