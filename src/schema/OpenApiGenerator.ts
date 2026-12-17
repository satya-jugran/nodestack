import { CollectionModel } from './models/Collection';
import { SchemaField } from './models/Field';
import { SchemaService } from './SchemaService';

export interface OpenApiGeneratorOptions {
  title?: string;
  version?: string;
  description?: string;
  serverUrl?: string;
  appName?: string;
  appDisplayName?: string;
}

export class OpenApiGenerator {
  constructor(
    private schemaService: SchemaService,
    private defaultOptions: OpenApiGeneratorOptions = {}
  ) {}

  /**
   * Generates the OpenAPI 3.0 specification object from the current collections schema.
   */
  public generate(options?: OpenApiGeneratorOptions): any {
    const collections = this.schemaService.getAllCollections();
    const handleCollections = (cols: CollectionModel[]) => {
      return OpenApiGenerator.generateFromCollections(cols, {
        ...this.defaultOptions,
        ...options,
      });
    };
    if (collections && typeof (collections as any).then === 'function') {
      return (collections as any).then(handleCollections);
    }
    return handleCollections(collections);
  }

  public generateJson(pretty = true, options?: OpenApiGeneratorOptions): any {
    const spec = this.generate(options);
    if (spec && typeof (spec as any).then === 'function') {
      return (spec as any).then((s: any) => JSON.stringify(s, null, pretty ? 2 : undefined));
    }
    return JSON.stringify(spec, null, pretty ? 2 : undefined);
  }

  /**
   * Pure static generator that transforms a list of CollectionModel into
   * a compliant OpenAPI 3.0.3 specification object.
   */
  public static generateFromCollections(
    collections: CollectionModel[],
    options: OpenApiGeneratorOptions = {}
  ): Record<string, any> {
    const title = options.title || 'NodeStack API';
    const version = options.version || '2.11.0';
    const description =
      options.description ||
      'Interactive OpenAPI 3.0 specification for NodeStack backend. Dynamically generated from collection schemas.';
    const serverUrl = options.serverUrl || '/';
    const isScoped = Boolean(options.appName && options.appName !== 'default');
    const apiPrefix = isScoped ? `/api/apps/${options.appName}` : '/api';

    // Filter out internal system tables (prefixed with '_' or system: true)
    const publicCollections = collections.filter(
      (col) => !col.name?.startsWith('_') && !col.system
    );

    const tags: Array<{ name: string; description: string }> = [];
    const paths: Record<string, any> = {};
    const schemas: Record<string, any> = {};

    // 1. Common Shared Schemas
    schemas.ErrorResponse = {
      type: 'object',
      properties: {
        statusCode: { type: 'integer', example: 400 },
        code: { type: 'string', example: 'EXTERNAL_AUTH_ENFORCED' },
        message: { type: 'string', example: 'Validation error or invalid request' },
        data: { type: 'object', additionalProperties: true },
      },
      required: ['statusCode', 'message'],
    };

    schemas.ExternalOidcConfig = {
      type: 'object',
      properties: {
        issuer: { type: 'string', format: 'uri', example: 'https://auth.example.com' },
        jwksUri: { type: 'string', format: 'uri', example: 'https://auth.example.com/.well-known/jwks.json' },
        audience: {
          oneOf: [
            { type: 'string', example: 'https://api.example.com' },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        allowedClientIds: { type: 'array', items: { type: 'string' } },
        acceptedTokenTypes: { type: 'array', items: { type: 'string' } },
        algorithms: { type: 'array', items: { type: 'string' } },
        claims: {
          type: 'object',
          properties: {
            subject: { type: 'string' },
            email: { type: 'string' },
            emailVerified: { type: 'string' },
            name: { type: 'string' },
            picture: { type: 'string' },
            scopes: { type: 'string' },
            roles: { type: 'string' },
            actor: { type: 'string' },
          },
        },
        adminRoles: { type: 'array', items: { type: 'string' } },
        adminScopes: { type: 'array', items: { type: 'string' } },
        clockToleranceSec: { type: 'integer', minimum: 0, maximum: 300 },
        jwksCacheTtlSec: { type: 'integer', minimum: 10, maximum: 86400 },
        requireDpop: { type: 'boolean' },
        introspection: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            endpoint: { type: 'string', format: 'uri' },
            clientId: { type: 'string' },
            clientSecret: { type: 'string', nullable: true, description: 'Encrypted at rest; returned as [REDACTED] in API responses.' },
            cacheTtlSec: { type: 'integer', minimum: 0, maximum: 3600 },
          },
          required: ['enabled', 'endpoint', 'clientId'],
        },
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
        oidc: {
          type: 'object',
          properties: {
            issuer: { type: 'string', format: 'uri', example: 'https://auth.example.com' },
            audience: {
              oneOf: [
                { type: 'string', example: 'https://api.example.com' },
                { type: 'array', items: { type: 'string' } },
              ],
            },
            profileCollection: { type: 'string' },
            adminRoles: { type: 'array', items: { type: 'string' } },
            adminScopes: { type: 'array', items: { type: 'string' } },
          },
          required: ['issuer', 'audience'],
        },
      },
      required: ['authMode', 'allowSelfRegistration', 'requireVerifiedEmail', 'minPasswordLength'],
    };

    schemas.UserModel = {
      type: 'object',
      properties: {
        id: { type: 'string', readOnly: true, example: 'usr_01J...' },
        email: { type: 'string', format: 'email', nullable: true, example: 'user@example.com' },
        displayName: { type: 'string', nullable: true, example: 'Jane Doe' },
        avatar: { type: 'string', nullable: true },
        verified: { type: 'boolean', default: false },
        disabled: { type: 'boolean', default: false },
        authSource: { type: 'string', enum: ['local', 'oauth2', 'external_oidc'] },
        metadata: { type: 'object', nullable: true, additionalProperties: true },
        lastLoginAt: { type: 'string', format: 'date-time', nullable: true },
        created: { type: 'string', format: 'date-time', readOnly: true },
        updated: { type: 'string', format: 'date-time', readOnly: true },
      },
      required: ['id', 'verified', 'disabled', 'authSource', 'created', 'updated'],
    };

    schemas.ExpandedUser = {
      type: 'object',
      properties: {
        id: { type: 'string', example: 'usr_01J...' },
        displayName: { type: 'string', nullable: true },
        avatar: { type: 'string', nullable: true },
        verified: { type: 'boolean' },
        created: { type: 'string', format: 'date-time' },
        email: { type: 'string', format: 'email', nullable: true, description: 'Included only for admins or self.' },
      },
      required: ['id', 'verified', 'created'],
    };

    schemas.ExternalIdentity = {
      type: 'object',
      properties: {
        id: { type: 'string', example: 'ext_01J...' },
        userId: { type: 'string', example: 'usr_01J...' },
        providerType: { type: 'string', enum: ['oauth2', 'external_oidc'] },
        provider: { type: 'string', example: 'google' },
        issuer: { type: 'string', nullable: true },
        subject: { type: 'string' },
        email: { type: 'string', format: 'email', nullable: true },
        emailVerified: { type: 'boolean' },
        lastSeenAt: { type: 'string', format: 'date-time' },
        created: { type: 'string', format: 'date-time' },
        updated: { type: 'string', format: 'date-time' },
      },
      required: ['id', 'userId', 'providerType', 'provider', 'subject'],
    };

    schemas.AuthResponse = {
      type: 'object',
      properties: {
        token: { type: 'string', description: 'JWT authentication token' },
        user: { $ref: '#/components/schemas/UserModel' },
      },
      required: ['token', 'user'],
    };

    schemas.RegisterRequest = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email', example: 'user@example.com' },
        password: { type: 'string', format: 'password', minLength: 8 },
        displayName: { type: 'string' },
        avatar: { type: 'string' },
      },
      required: ['email', 'password'],
    };

    schemas.LoginRequest = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email', example: 'user@example.com' },
        identity: { type: 'string', description: 'Alias for email' },
        password: { type: 'string', format: 'password' },
      },
      required: ['password'],
    };

    schemas.UserListResult = {
      type: 'object',
      properties: {
        page: { type: 'integer', example: 1 },
        perPage: { type: 'integer', example: 30 },
        totalItems: { type: 'integer', example: 1 },
        totalPages: { type: 'integer', example: 1 },
        items: { type: 'array', items: { $ref: '#/components/schemas/UserModel' } },
      },
      required: ['page', 'perPage', 'totalItems', 'totalPages', 'items'],
    };

    schemas.AdminModel = {
      type: 'object',
      properties: {
        id: { type: 'string', readOnly: true, example: 'admin_123' },
        email: { type: 'string', format: 'email', example: 'admin@nodestack.io' },
        avatar: { type: 'string', nullable: true },
        created: { type: 'string', format: 'date-time', readOnly: true },
        updated: { type: 'string', format: 'date-time', readOnly: true },
      },
      required: ['id', 'email'],
    };

    schemas.AdminAuthResponse = {
      type: 'object',
      properties: {
        token: { type: 'string', description: 'JWT authentication token' },
        admin: { $ref: '#/components/schemas/AdminModel' },
      },
      required: ['token', 'admin'],
    };

    schemas.AuthWithPasswordRequest = {
      type: 'object',
      properties: {
        identity: { type: 'string', description: 'Email address or username', example: 'user@example.com' },
        password: { type: 'string', format: 'password', example: 'supersecret123' },
      },
      required: ['identity', 'password'],
    };

    schemas.CreateInitialAdminRequest = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email', example: 'admin@example.com' },
        password: { type: 'string', format: 'password', example: 'supersecret123' },
      },
      required: ['email', 'password'],
    };

    schemas.HealthResponse = {
      type: 'object',
      properties: {
        status: { type: 'string', example: 'ok' },
        version: { type: 'string', example: '2.11.0' },
        appName: { type: 'string', example: 'NodeStack' },
        uptime: { type: 'number', example: 123.45 },
        memory: { type: 'object', additionalProperties: true },
      },
      required: ['status', 'version', 'appName'],
    };

    schemas.SettingsResponse = {
      type: 'object',
      properties: {
        appName: { type: 'string', example: 'NodeStack' },
        version: { type: 'string', example: '2.11.0' },
      },
      required: ['appName', 'version'],
    };

    schemas.LogEntry = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        created: { type: 'string', format: 'date-time' },
        category: { type: 'string', example: 'http' },
        stream: { type: 'string', example: 'api' },
        level: { type: 'string', enum: ['debug', 'info', 'warn', 'error', 'fatal'], example: 'info' },
        message: { type: 'string', nullable: true },
        traceId: { type: 'string', nullable: true },
        requestId: { type: 'string', nullable: true },
        appName: { type: 'string', nullable: true },
        method: { type: 'string', example: 'GET' },
        url: { type: 'string', example: '/api/health' },
        status: { type: 'integer', example: 200 },
        duration: { type: 'number', example: 1.25 },
        ip: { type: 'string', example: '127.0.0.1', nullable: true },
        authId: { type: 'string', nullable: true },
        authCollection: { type: 'string', nullable: true },
        userAgent: { type: 'string', nullable: true },
        data: { type: 'object', nullable: true },
        source: { type: 'string', enum: ['hot', 'archive'] },
      },
    };

    schemas.LogListResult = {
      type: 'object',
      properties: {
        page: { type: 'integer', example: 1 },
        perPage: { type: 'integer', example: 50 },
        totalItems: { type: 'integer', example: 100 },
        totalPages: { type: 'integer', example: 2 },
        items: {
          type: 'array',
          items: { $ref: '#/components/schemas/LogEntry' },
        },
      },
      required: ['page', 'perPage', 'totalItems', 'totalPages', 'items'],
    };

    schemas.HourlyDataPoint = {
      type: 'object',
      properties: {
        timestamp: { type: 'string', format: 'date-time' },
        hourKey: { type: 'string', example: '2026-09-23T07' },
        label: { type: 'string', example: '07:00' },
        totalRequests: { type: 'integer', example: 120 },
        errorRequests: { type: 'integer', example: 2 },
        successRequests: { type: 'integer', example: 118 },
        errorRate: { type: 'number', example: 1.67 },
        avgDuration: { type: 'number', example: 4.2 },
      },
      required: ['timestamp', 'hourKey', 'label', 'totalRequests', 'errorRequests', 'successRequests', 'errorRate', 'avgDuration'],
    };

    schemas.AnalyticsMetricsResponse = {
      type: 'object',
      properties: {
        database: {
          type: 'object',
          properties: {
            sizeBytes: { type: 'integer', example: 124500 },
            sizeFormatted: { type: 'string', example: '121.58 KB' },
            walSizeBytes: { type: 'integer', example: 0 },
            totalRecords: { type: 'integer', example: 450 },
            collectionsBreakdown: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  collection: { type: 'string' },
                  type: { type: 'string' },
                  count: { type: 'integer', nullable: true },
                },
              },
            },
          },
        },
        realtime: {
          type: 'object',
          properties: {
            connectedClients: { type: 'integer', example: 3 },
          },
        },
        traffic24h: {
          type: 'object',
          properties: {
            totalRequests: { type: 'integer', example: 1540 },
            totalErrors: { type: 'integer', example: 12 },
            overallErrorRate: { type: 'number', example: 0.78 },
            avgDuration: { type: 'number', example: 3.5 },
            peakHourRequests: { type: 'integer', example: 240 },
            series: {
              type: 'array',
              items: { $ref: '#/components/schemas/HourlyDataPoint' },
            },
          },
        },
        system: {
          type: 'object',
          properties: {
            uptime: { type: 'number' },
            memoryUsage: { type: 'object' },
          },
        },
      },
    };

    schemas.CollectionField = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        type: {
          type: 'string',
          enum: ['text', 'number', 'bool', 'email', 'url', 'date', 'select', 'json', 'file', 'relation'],
        },
        required: { type: 'boolean' },
        unique: { type: 'boolean' },
        defaultValue: {},
        options: { type: 'object', additionalProperties: true },
      },
      required: ['name', 'type'],
    };

    schemas.CollectionModel = {
      type: 'object',
      properties: {
        id: { type: 'string', readOnly: true },
        name: { type: 'string' },
        type: { type: 'string', enum: ['base', 'view'] },
        system: { type: 'boolean' },
        schema: {
          type: 'array',
          items: { $ref: '#/components/schemas/CollectionField' },
        },
        indexes: { type: 'array', items: { type: 'string' } },
        rlsEnabled: { type: 'boolean', description: 'When false (default), collection is strictly Admin-only (PoLP). When true, non-admin access is controlled by _resource_access.' },
        options: { type: 'object' },
        created: { type: 'string', format: 'date-time', readOnly: true },
        updated: { type: 'string', format: 'date-time', readOnly: true },
      },
      required: ['name', 'type', 'schema'],
    };

    schemas.CollectionListResult = {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { $ref: '#/components/schemas/CollectionModel' },
        },
        totalItems: { type: 'integer' },
      },
      required: ['items', 'totalItems'],
    };

    schemas.WebhookModel = {
      type: 'object',
      properties: {
        id: { type: 'string', readOnly: true },
        name: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        collection: { type: 'string', description: 'Collection name or *' },
        event: { type: 'string', description: 'Event e.g. created, updated, deleted, or *' },
        action: { type: 'string' },
        method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE', 'GET', 'HEAD'] },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        secret: { type: 'string', nullable: true, description: 'HMAC-SHA256 signature secret for X-NodeStack-Signature' },
        enabled: { type: 'boolean' },
        created: { type: 'string', format: 'date-time', readOnly: true },
        updated: { type: 'string', format: 'date-time', readOnly: true },
      },
      required: ['id', 'name', 'url', 'collection', 'event'],
    };

    schemas.WebhookCreateRequest = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        collection: { type: 'string', default: '*' },
        event: { type: 'string', default: 'created' },
        action: { type: 'string' },
        method: { type: 'string', default: 'POST', enum: ['POST', 'PUT', 'PATCH', 'DELETE', 'GET', 'HEAD'] },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        secret: { type: 'string', nullable: true },
        enabled: { type: 'boolean', default: true },
      },
      required: ['name', 'url'],
    };

    schemas.WebhookUpdateRequest = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        collection: { type: 'string' },
        event: { type: 'string' },
        action: { type: 'string' },
        method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE', 'GET', 'HEAD'] },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        secret: { type: 'string', nullable: true },
        enabled: { type: 'boolean' },
      },
    };

    schemas.WebhookDeliveryModel = {
      type: 'object',
      properties: {
        id: { type: 'string', readOnly: true },
        webhookId: { type: 'string' },
        webhookName: { type: 'string' },
        event: { type: 'string' },
        collection: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        status: { type: 'string', enum: ['success', 'failed'] },
        responseStatus: { type: 'integer', description: 'HTTP response status code returned by target endpoint' },
        durationMs: { type: 'integer', description: 'Delivery duration in milliseconds' },
        attempt: { type: 'integer' },
        requestHeaders: { type: 'object', additionalProperties: true },
        requestPayload: { type: 'object', additionalProperties: true },
        responseHeaders: { type: 'object', additionalProperties: true, nullable: true },
        responseBody: { type: 'string', nullable: true },
        error: { type: 'string', nullable: true },
        created: { type: 'string', format: 'date-time', readOnly: true },
      },
      required: ['id', 'webhookId', 'status', 'responseStatus', 'durationMs', 'created'],
    };

    schemas.WebhookDeliveryListResult = {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { $ref: '#/components/schemas/WebhookDeliveryModel' },
        },
        totalItems: { type: 'integer' },
        totalPages: { type: 'integer' },
        page: { type: 'integer' },
        perPage: { type: 'integer' },
      },
      required: ['items', 'totalItems', 'totalPages', 'page', 'perPage'],
    };

    schemas.WebhookStatsResponse = {
      type: 'object',
      properties: {
        totalWebhooks: { type: 'integer' },
        activeWebhooks: { type: 'integer' },
        totalDeliveries: { type: 'integer' },
        successDeliveries: { type: 'integer' },
        failedDeliveries: { type: 'integer' },
        successRate: { type: 'string' },
      },
      required: ['totalWebhooks', 'activeWebhooks', 'totalDeliveries', 'successDeliveries', 'failedDeliveries', 'successRate'],
    };

    schemas.WebhookTestRequest = {
      type: 'object',
      properties: {
        payload: { type: 'object', additionalProperties: true, description: 'Optional sample payload to dispatch' },
      },
    };

    // 2. Collection-Specific Schemas & Paths
    for (const col of publicCollections) {
      const pascal = this.toPascalCase(col.name);
      const recordSchemaName = `${pascal}Record`;
      const createSchemaName = `${pascal}Create`;
      const updateSchemaName = `${pascal}Update`;
      const listSchemaName = `${pascal}ListResult`;

      tags.push({
        name: col.name,
        description: `Operations for the '${col.name}' collection (${col.type} type)`,
      });

      const isView = col.type === 'view';
      const hasViewId = !isView || col.schema.some((f) => f.name === 'id');

      // --- Build Record Properties ---
      const recordProps: Record<string, any> = isView
        ? {}
        : {
            id: { type: 'string', readOnly: true, example: `r_${Math.random().toString(36).slice(2, 8)}` },
            created: { type: 'string', format: 'date-time', readOnly: true },
            updated: { type: 'string', format: 'date-time', readOnly: true },
          };

      const createProps: Record<string, any> = {};
      const updateProps: Record<string, any> = {};
      const multipartCreateProps: Record<string, any> = {};
      const createRequired: string[] = [];
      const viewRequired: string[] = [];
      let hasFileFields = false;

      const systemFieldsToSkip = isView
        ? new Set<string>()
        : new Set(['id', 'created', 'updated']);

      for (const field of col.schema) {
        if (systemFieldsToSkip.has(field.name)) continue;

        const openApiField = this.mapFieldToOpenApi(field);
        recordProps[field.name] = isView ? { ...openApiField, readOnly: true } : openApiField;
        createProps[field.name] = openApiField;
        updateProps[field.name] = openApiField;

        if (field.type === 'file') {
          hasFileFields = true;
          const isMulti = Boolean(field.options?.maxSelect && field.options.maxSelect > 1);
          multipartCreateProps[field.name] = isMulti
            ? { type: 'array', items: { type: 'string', format: 'binary' } }
            : { type: 'string', format: 'binary' };
        } else {
          multipartCreateProps[field.name] = openApiField;
        }

        if (field.required) {
          createRequired.push(field.name);
        }
        if (isView && (field.required || field.name === 'id')) {
          viewRequired.push(field.name);
        }
      }

      // Record schema includes optional expand property
      recordProps.expand = {
        type: 'object',
        additionalProperties: true,
        description: 'Expanded relations if requested via the ?expand query parameter',
      };

      const recordRequired = isView ? viewRequired : ['id', 'created', 'updated'];
      schemas[recordSchemaName] = {
        type: 'object',
        properties: recordProps,
        ...(recordRequired.length > 0 ? { required: recordRequired } : {}),
      };

      if (!isView) {
        schemas[createSchemaName] = {
          type: 'object',
          properties: createProps,
          ...(createRequired.length > 0 ? { required: createRequired } : {}),
        };

        schemas[updateSchemaName] = {
          type: 'object',
          properties: updateProps,
        };
      }

      schemas[listSchemaName] = {
        type: 'object',
        properties: {
          page: { type: 'integer', example: 1 },
          perPage: { type: 'integer', example: 30 },
          totalItems: { type: 'integer', example: 1 },
          totalPages: { type: 'integer', example: 1 },
          items: {
            type: 'array',
            items: { $ref: `#/components/schemas/${recordSchemaName}` },
          },
        },
        required: ['page', 'perPage', 'totalItems', 'totalPages', 'items'],
      };

      // --- Paths for this collection ---
      const recordsPath = `${apiPrefix}/collections/${col.name}/records`;
      const recordItemPath = `${apiPrefix}/collections/${col.name}/records/{id}`;

      // 1. List Records (GET)
      paths[recordsPath] = paths[recordsPath] || {};
      paths[recordsPath].get = {
        tags: [col.name],
        summary: `List ${col.name} records`,
        description: `Returns a paginated list of **${col.name}** records.\n\n**Access:** ${col.rlsEnabled ? 'RLS enabled (controlled by `_resource_access`)' : 'Admin only (RLS disabled)'}`,
        security: [{ BearerAuth: [] }, {}],
        parameters: [
          {
            name: 'page',
            in: 'query',
            schema: { type: 'integer', default: 1, minimum: 1 },
            description: 'Page number',
          },
          {
            name: 'perPage',
            in: 'query',
            schema: { type: 'integer', default: 30, minimum: 1, maximum: 500 },
            description: 'Number of records per page',
          },
          {
            name: 'sort',
            in: 'query',
            schema: { type: 'string' },
            description: 'Fields to sort by. Prefix with - for descending order (e.g. `-created,title`).',
          },
          {
            name: 'filter',
            in: 'query',
            schema: { type: 'string' },
            description: 'Filter expression (e.g. `status = "active" && views > 10`).',
          },
          {
            name: 'search',
            in: 'query',
            schema: { type: 'string' },
            description: 'Full-text search query across indexed text fields with BM25 ranking (e.g. `typescript backend`).',
          },
          {
            name: 'expand',
            in: 'query',
            schema: { type: 'string' },
            description: 'Comma-separated relation field names to expand.',
          },
          {
            name: 'fields',
            in: 'query',
            schema: { type: 'string' },
            description: 'Comma-separated field names to return.',
          },
          {
            name: 'mock_delay',
            in: 'query',
            schema: { type: 'string', example: '1500' },
            description: 'Simulate mobile/network latency in milliseconds (e.g. 1500 or 500-1500).',
          },
          {
            name: 'mock_error',
            in: 'query',
            schema: { type: 'integer', example: 500 },
            description: 'Simulate an HTTP error status code (e.g. 500, 503, 404).',
          },
          {
            name: 'mock_fail_rate',
            in: 'query',
            schema: { type: 'number', example: 0.2 },
            description: 'Simulate random network failure probability between 0.0 and 1.0 (e.g. 0.2 for 20% drops).',
          },
        ],
        responses: {
          '200': {
            description: `List of ${col.name} records`,
            content: {
              'application/json': {
                schema: { $ref: `#/components/schemas/${listSchemaName}` },
              },
            },
          },
          '400': {
            description: 'Invalid query parameters or filter syntax',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Forbidden by access rule',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      };

      // 2. Create Record (POST)
      if (!isView) {
      const postRequestContent: Record<string, any> = {
        'application/json': {
          schema: { $ref: `#/components/schemas/${createSchemaName}` },
        },
      };

      if (hasFileFields) {
        postRequestContent['multipart/form-data'] = {
          schema: {
            type: 'object',
            properties: multipartCreateProps,
            ...(createRequired.length > 0 ? { required: createRequired } : {}),
          },
        };
      }

      paths[recordsPath].post = {
        tags: [col.name],
        summary: `Create ${col.name} record`,
        description: `Creates a new record in **${col.name}**.\n\n**Access:** ${col.rlsEnabled ? 'RLS enabled (controlled by `_resource_access`)' : 'Admin only (RLS disabled)'}`,
        security: [{ BearerAuth: [] }, {}],
        requestBody: {
          required: true,
          content: postRequestContent,
        },
        responses: {
          '201': {
            description: 'Record successfully created',
            content: {
              'application/json': {
                schema: { $ref: `#/components/schemas/${recordSchemaName}` },
              },
            },
          },
          '400': {
            description: 'Validation failed or missing required fields',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Forbidden by access rule',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      };
      }

      // 3. Get One Record (GET)
      if (hasViewId) {
      paths[recordItemPath] = paths[recordItemPath] || {};
      paths[recordItemPath].get = {
        tags: [col.name],
        summary: `Get ${col.name} record by ID`,
        description: `Retrieves a single **${col.name}** record by its unique ID.\n\n**Access:** ${col.rlsEnabled ? 'RLS enabled (controlled by `_resource_access`)' : 'Admin only (RLS disabled)'}`,
        security: [{ BearerAuth: [] }, {}],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'Unique record identifier',
          },
          {
            name: 'expand',
            in: 'query',
            schema: { type: 'string' },
            description: 'Comma-separated relation field names to expand.',
          },
          {
            name: 'fields',
            in: 'query',
            schema: { type: 'string' },
            description: 'Comma-separated field names to return.',
          },
        ],
        responses: {
          '200': {
            description: 'Record retrieved successfully',
            content: {
              'application/json': {
                schema: { $ref: `#/components/schemas/${recordSchemaName}` },
              },
            },
          },
          '403': {
            description: 'Forbidden by access rule',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Record not found',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      };
      }

      // 4. Update Record (PATCH)
      if (!isView) {
      const patchRequestContent: Record<string, any> = {
        'application/json': {
          schema: { $ref: `#/components/schemas/${updateSchemaName}` },
        },
      };

      if (hasFileFields) {
        patchRequestContent['multipart/form-data'] = {
          schema: {
            type: 'object',
            properties: multipartCreateProps,
          },
        };
      }

      paths[recordItemPath].patch = {
        tags: [col.name],
        summary: `Update ${col.name} record`,
        description: `Partially updates an existing **${col.name}** record.\n\n**Access:** ${col.rlsEnabled ? 'RLS enabled (controlled by `_resource_access`)' : 'Admin only (RLS disabled)'}`,
        security: [{ BearerAuth: [] }, {}],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'Unique record identifier',
          },
        ],
        requestBody: {
          required: true,
          content: patchRequestContent,
        },
        responses: {
          '200': {
            description: 'Record updated successfully',
            content: {
              'application/json': {
                schema: { $ref: `#/components/schemas/${recordSchemaName}` },
              },
            },
          },
          '400': {
            description: 'Validation failed',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Forbidden by access rule',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Record not found',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      };

      // 5. Delete Record (DELETE)
      paths[recordItemPath].delete = {
        tags: [col.name],
        summary: `Delete ${col.name} record`,
        description: `Deletes a single **${col.name}** record.\n\n**Access:** ${col.rlsEnabled ? 'RLS enabled (controlled by `_resource_access`)' : 'Admin only (RLS disabled)'}`,
        security: [{ BearerAuth: [] }, {}],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'Unique record identifier',
          },
        ],
        responses: {
          '204': {
            description: 'Record successfully deleted (No Content)',
          },
          '403': {
            description: 'Forbidden by access rule',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Record not found',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      };
      }
    }

    // 3. Auth Core Endpoints
    tags.push({ name: 'Auth', description: 'Unified end-user and admin authentication endpoints' });
    tags.push({ name: 'IAM Users', description: 'Admin IAM user management endpoints' });

    paths['/api/admins/has-admins'] = {
      get: {
        tags: ['Auth'],
        summary: 'Check if initial superuser exists',
        description: 'Returns whether at least one superuser/admin account has been created.',
        responses: {
          '200': {
            description: 'Check status',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { hasAdmins: { type: 'boolean' } },
                  required: ['hasAdmins'],
                },
              },
            },
          },
        },
      },
    };

    paths['/api/admins'] = {
      post: {
        tags: ['Auth'],
        summary: 'Create admin account or initial superuser',
        description: 'Creates the initial superuser account if no admins exist, or creates a new admin if authenticated as admin.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateInitialAdminRequest' },
            },
          },
        },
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
          '400': {
            description: 'Validation error',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Forbidden if admins exist and caller is not admin',
          },
        },
      },
    };

    paths['/api/admins/create-initial'] = {
      post: {
        tags: ['Auth'],
        summary: 'Create initial superuser account',
        description: 'Creates the initial superuser account. Only available if no admins exist.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateInitialAdminRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Superuser created and logged in',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AdminAuthResponse' },
              },
            },
          },
          '400': {
            description: 'Admin already initialized or validation error',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    };

    paths['/api/admins/request-verification'] = {
      post: {
        tags: ['Auth'],
        summary: 'Request admin email verification',
        description: 'Generates and emits an email verification token for an admin account.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { email: { type: 'string', format: 'email' } },
                required: ['email'],
              },
            },
          },
        },
        responses: {
          '200': { description: 'Verification email sent successfully' },
          '400': { description: 'Invalid email' },
          '404': { description: 'Admin not found' },
          '429': { description: 'Too many requests' },
        },
      },
    };

    paths['/api/admins/confirm-verification'] = {
      post: {
        tags: ['Auth'],
        summary: 'Confirm admin email verification',
        description: 'Confirms admin email verification using a signed token.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { token: { type: 'string' } },
                required: ['token'],
              },
            },
          },
        },
        responses: {
          '200': { description: 'Admin verified successfully' },
          '400': { description: 'Invalid or expired verification token' },
          '429': { description: 'Too many requests' },
        },
      },
    };

    paths[`${apiPrefix}/auth/config`] = {
      get: {
        tags: ['Auth'],
        summary: 'Get authentication configuration',
        description:
          'Returns the active authentication mode (`local`, `external_oidc`, or `hybrid`), registration/password policy flags, and safe public OIDC metadata (extended policy fields when called by an Admin).',
        responses: {
          '200': {
            description: 'Authentication configuration',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PublicAppAuthConfig' },
              },
            },
          },
        },
      },
      put: {
        tags: ['Auth'],
        summary: 'Update app auth policy settings (Admin)',
        description:
          'Updates registration, email-linking, password length, and default role settings for this application.',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/AppAuthConfig' },
            },
          },
        },
        responses: {
          '200': { description: 'Updated auth configuration' },
          '403': { description: 'Admin access required' },
        },
      },
    };

    paths[`${apiPrefix}/auth/register`] = {
      post: {
        tags: ['Auth'],
        summary: 'Register a new user account',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RegisterRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Registered and authenticated user',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } },
          },
          '403': { description: 'Self-registration disabled or external_oidc enforced' },
          '409': { description: 'Email already registered' },
        },
      },
    };

    paths[`${apiPrefix}/auth/login`] = {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate user with email and password',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/LoginRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Authentication successful',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } },
          },
          '400': { description: 'Invalid credentials' },
          '403': { description: 'Account disabled, unverified, or external_oidc enforced' },
        },
      },
    };

    paths[`${apiPrefix}/auth/refresh`] = {
      post: {
        tags: ['Auth'],
        summary: 'Refresh local user JWT token',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': {
            description: 'Refreshed token and user profile',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } },
          },
          '401': { description: 'Unauthorized' },
        },
      },
    };

    paths[`${apiPrefix}/auth/logout`] = {
      post: {
        tags: ['Auth'],
        summary: 'Logout and revoke current user sessions',
        security: [{ BearerAuth: [] }],
        responses: { '204': { description: 'Logged out' }, '401': { description: 'Unauthorized' } },
      },
    };

    paths[`${apiPrefix}/auth/me`] = {
      get: {
        tags: ['Auth'],
        summary: 'Get authenticated user profile',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': {
            description: 'Current user profile',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/UserModel' } } },
          },
          '401': { description: 'Unauthorized' },
        },
      },
      patch: {
        tags: ['Auth'],
        summary: 'Update authenticated user profile',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  displayName: { type: 'string', nullable: true },
                  avatar: { type: 'string', nullable: true },
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', format: 'password' },
                  oldPassword: { type: 'string', format: 'password' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Updated user profile',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/UserModel' } } },
          },
          '401': { description: 'Unauthorized' },
        },
      },
    };

    paths[`${apiPrefix}/auth/me/identities`] = {
      get: {
        tags: ['Auth'],
        summary: 'List linked external identities for current user',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': {
            description: 'Linked identities',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    items: { type: 'array', items: { $ref: '#/components/schemas/ExternalIdentity' } },
                    totalItems: { type: 'integer' },
                  },
                  required: ['items', 'totalItems'],
                },
              },
            },
          },
        },
      },
    };

    paths[`${apiPrefix}/auth/me/identities/{id}`] = {
      delete: {
        tags: ['Auth'],
        summary: 'Unlink an external identity from current user',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '204': { description: 'Identity unlinked' }, '400': { description: 'Cannot unlink sole sign-in method' } },
      },
    };

    paths[`${apiPrefix}/auth/methods`] = {
      get: {
        tags: ['Auth'],
        summary: 'List available authentication methods and OAuth2 providers',
        responses: { '200': { description: 'Available auth methods and OAuth2 PKCE initiation data' } },
      },
    };

    paths[`${apiPrefix}/auth/oauth2`] = {
      post: {
        tags: ['Auth'],
        summary: 'Complete OAuth2 PKCE login and obtain JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  provider: { type: 'string' },
                  code: { type: 'string' },
                  codeVerifier: { type: 'string' },
                  redirectUri: { type: 'string' },
                  state: { type: 'string' },
                },
                required: ['provider', 'code', 'codeVerifier', 'redirectUri', 'state'],
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Authenticated via OAuth2',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } },
          },
          '409': { description: 'Account linking required' },
        },
      },
    };

    paths[`${apiPrefix}/auth/request-verification`] = {
      post: {
        tags: ['Auth'],
        summary: 'Request email verification for user',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { type: 'object', properties: { email: { type: 'string', format: 'email' } }, required: ['email'] },
            },
          },
        },
        responses: { '200': { description: 'Verification token generated' } },
      },
    };

    paths[`${apiPrefix}/auth/confirm-verification`] = {
      post: {
        tags: ['Auth'],
        summary: 'Confirm user email verification',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
            },
          },
        },
        responses: { '200': { description: 'Email verified' } },
      },
    };

    paths[`${apiPrefix}/auth/users`] = {
      get: {
        tags: ['IAM Users'],
        summary: 'List IAM users (Admin)',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'perPage', in: 'query', schema: { type: 'integer', default: 30 } },
          { name: 'search', in: 'query', schema: { type: 'string' } },
          { name: 'authSource', in: 'query', schema: { type: 'string', enum: ['local', 'oauth2', 'external_oidc'] } },
          { name: 'disabled', in: 'query', schema: { type: 'boolean' } },
          { name: 'verified', in: 'query', schema: { type: 'boolean' } },
          { name: 'roleId', in: 'query', schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'Paginated IAM users list',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/UserListResult' } } },
          },
        },
      },
      post: {
        tags: ['IAM Users'],
        summary: 'Create IAM user (Admin)',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', format: 'password' },
                  displayName: { type: 'string' },
                  avatar: { type: 'string' },
                  verified: { type: 'boolean' },
                  disabled: { type: 'boolean' },
                  metadata: { type: 'object', additionalProperties: true },
                  roleIds: { type: 'array', items: { type: 'string' } },
                  permissions: { type: 'array', items: { type: 'string' } },
                },
                required: ['email', 'password'],
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'User created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/UserModel' } } },
          },
        },
      },
    };

    paths[`${apiPrefix}/auth/users/{id}`] = {
      get: {
        tags: ['IAM Users'],
        summary: 'Get IAM user details (Admin)',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'IAM user detail with roles, permissions, and identities',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/UserModel' } } },
          },
        },
      },
      patch: {
        tags: ['IAM Users'],
        summary: 'Update IAM user (Admin)',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Updated IAM user',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/UserModel' } } },
          },
        },
      },
      delete: {
        tags: ['IAM Users'],
        summary: 'Delete IAM user (Admin)',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '204': { description: 'User deleted' } },
      },
    };

    paths[`${apiPrefix}/auth/users/{id}/revoke-sessions`] = {
      post: {
        tags: ['IAM Users'],
        summary: 'Revoke all active sessions for a user (Admin)',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Sessions revoked' } },
      },
    };

    paths[`${apiPrefix}/auth/users/{id}/identities`] = {
      get: {
        tags: ['IAM Users'],
        summary: 'List external identities linked to a user (Admin)',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Linked identities',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    items: { type: 'array', items: { $ref: '#/components/schemas/ExternalIdentity' } },
                    totalItems: { type: 'integer' },
                  },
                  required: ['items', 'totalItems'],
                },
              },
            },
          },
        },
      },
    };

    paths[`${apiPrefix}/auth/users/{id}/identities/{identityId}`] = {
      delete: {
        tags: ['IAM Users'],
        summary: 'Unlink an external identity from a user (Admin)',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'identityId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { '204': { description: 'Identity unlinked' } },
      },
    };

    paths['/api/admins/auth-with-password'] = {
      post: {
        tags: ['Auth'],
        summary: 'Superuser / Admin login',
        description: 'Authenticates a superuser with email and password, returning a JWT token.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/AuthWithPasswordRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Login successful',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AdminAuthResponse' },
              },
            },
          },
          '400': {
            description: 'Invalid credentials',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    };

    paths['/api/admins/me'] = {
      get: {
        tags: ['Auth'],
        summary: 'Get current logged-in superuser',
        description: 'Returns profile details for the authenticated superuser.',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': {
            description: 'Current superuser details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AdminModel' },
              },
            },
          },
          '401': {
            description: 'Unauthorized or missing superuser token',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    };

    // 4. Schema Collections Management Endpoints
    tags.push({ name: 'Collections', description: 'Collection schema management (Admin only)' });

    paths[`${apiPrefix}/collections`] = {
      get: {
        tags: ['Collections'],
        summary: 'List all collections',
        description: 'Lists all collection schemas currently defined in NodeStack.',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': {
            description: 'List of collections',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CollectionListResult' },
              },
            },
          },
          '401': { description: 'Unauthorized' },
        },
      },
      post: {
        tags: ['Collections'],
        summary: 'Create a new collection',
        description: 'Creates a new collection schema and underlying SQLite table.',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CollectionModel' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Collection created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CollectionModel' },
              },
            },
          },
          '400': { description: 'Validation failed' },
          '401': { description: 'Unauthorized' },
        },
      },
    };

    paths[`${apiPrefix}/collections/infer-schema`] = {
      post: {
        tags: ['Collections'],
        summary: 'Infer schema from JSON',
        description: 'Analyzes a raw JSON object or array and automatically infers field types (text, number, bool, date, json).',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: {
                  data: {
                    description: 'Raw JSON object or array of objects',
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Inferred schema result',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    suggestedName: { type: 'string' },
                    fields: { type: 'array', items: { $ref: '#/components/schemas/SchemaField' } },
                    recordCount: { type: 'integer' },
                    sampleRecords: { type: 'array', items: { type: 'object' } },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid JSON payload' },
          '401': { description: 'Unauthorized' },
        },
      },
    };

    paths[`${apiPrefix}/collections/import-json`] = {
      post: {
        tags: ['Collections'],
        summary: 'Paste JSON → Instant API',
        description: 'Infers schema, creates collection & SQLite columns, and populates records instantly in 1 second.',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'data'],
                properties: {
                  name: { type: 'string', description: 'Name of the collection to create' },
                  data: { description: 'Raw JSON object or array of objects to import' },
                  type: { type: 'string', enum: ['base', 'auth'], default: 'base' },
                  schemaOverrides: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/SchemaField' },
                    description: 'Optional schema field overrides',
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Collection created and records imported',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    collection: { $ref: '#/components/schemas/CollectionModel' },
                    recordCount: { type: 'integer' },
                    records: { type: 'array', items: { type: 'object' } },
                    inferredFields: { type: 'array', items: { $ref: '#/components/schemas/SchemaField' } },
                    durationMs: { type: 'number' },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation failed or invalid JSON' },
          '401': { description: 'Unauthorized' },
          '409': { description: 'Collection already exists' },
        },
      },
    };

    paths[`${apiPrefix}/collections/{collection}`] = {
      get: {
        tags: ['Collections'],
        summary: 'Get collection details',
        description: 'Returns schema definition for a specific collection.',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'Collection details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CollectionModel' },
              },
            },
          },
          '404': { description: 'Collection not found' },
        },
      },
      patch: {
        tags: ['Collections'],
        summary: 'Update collection schema',
        description: 'Updates schema fields, rules, and indexes for an existing collection.',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'force', in: 'query', required: false, schema: { type: 'boolean' }, description: 'Override SQL view dependency checks on rename or view query edits' },
          { name: 'cascade', in: 'query', required: false, schema: { type: 'boolean' }, description: 'Requires force=true. Rewrite references on rename or revalidate/clean up dependent views on edit' },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CollectionModel' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Collection updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CollectionModel' },
              },
            },
          },
          '400': { description: 'Invalid schema update' },
          '404': { description: 'Collection not found' },
          '409': { description: 'SQL view dependency conflict (pass force=true to proceed)' },
        },
      },
      delete: {
        tags: ['Collections'],
        summary: 'Delete collection',
        description: 'Permanently deletes a collection and drops its SQLite table.',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'force', in: 'query', required: false, schema: { type: 'boolean' }, description: 'Override SQL view dependency checks' },
          { name: 'cascade', in: 'query', required: false, schema: { type: 'boolean' }, description: 'Requires force=true. Cascade-delete dependent SQL views' },
        ],
        responses: {
          '204': { description: 'Collection deleted' },
          '400': { description: 'Cannot delete system collection or invalid cascade usage' },
          '404': { description: 'Collection not found' },
          '409': { description: 'SQL view dependency conflict (pass force=true to proceed)' },
        },
      },
    };

    // 5. File Storage Endpoints
    tags.push({ name: 'Files', description: 'File serving and download endpoints' });

    paths[`${apiPrefix}/files/{collection}/{recordId}/{filename}`] = {
      get: {
        tags: ['Files'],
        summary: 'Download / view file',
        description: 'Downloads or displays a file stored in a record. Access is controlled by collection RLS and `view` access policies.',
        parameters: [
          { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'recordId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'filename', in: 'path', required: true, schema: { type: 'string' } },
          {
            name: 'download',
            in: 'query',
            schema: { type: 'string', enum: ['0', '1'] },
            description: 'Set to 1 to force browser attachment download.',
          },
        ],
        responses: {
          '200': {
            description: 'File stream content',
            content: {
              '*/*': {
                schema: { type: 'string', format: 'binary' },
              },
            },
          },
          '403': { description: 'Forbidden by access rule' },
          '404': { description: 'File or record not found' },
        },
      },
    };

    // 6. Realtime Endpoints
    tags.push({ name: 'Realtime', description: 'Realtime Server-Sent Events (SSE) streaming' });

    paths[`${apiPrefix}/realtime`] = {
      get: {
        tags: ['Realtime'],
        summary: 'Connect to Realtime SSE event stream',
        description: 'Establishes a persistent Server-Sent Events (SSE) connection for real-time record updates.',
        security: [{ BearerAuth: [] }, {}],
        responses: {
          '200': {
            description: 'SSE stream connection established',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
              },
            },
          },
        },
      },
      post: {
        tags: ['Realtime'],
        summary: 'Set client subscriptions',
        description: 'Configures collection subscriptions for an active realtime connection. Requires matching caller authentication or the per-connection clientSecret received from NS_CONNECT.',
        security: [{ BearerAuth: [] }, {}],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  clientId: { type: 'string', example: 'client_xyz' },
                  clientSecret: { type: 'string', description: 'Per-connection secret issued during NS_CONNECT' },
                  subscriptions: {
                    type: 'array',
                    items: { type: 'string' },
                    example: ['posts', 'users'],
                  },
                },
                required: ['clientId', 'subscriptions'],
              },
            },
          },
        },
        responses: {
          '204': { description: 'Subscriptions configured' },
          '401': { description: 'Missing authentication or realtime client secret' },
          '403': { description: 'Caller does not own this realtime client or invalid clientSecret' },
          '404': { description: 'Client disconnected or not found' },
        },
      },
    };

    // 7. System Endpoints
    tags.push({ name: 'System', description: 'System health, logs, settings, and developer utilities' });

    paths['/api/health'] = {
      get: {
        tags: ['System'],
        summary: 'Health check',
        description: 'Returns server status, version, uptime, and memory usage metrics.',
        responses: {
          '200': {
            description: 'Server is healthy',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/HealthResponse' },
              },
            },
          },
        },
      },
    };

    paths['/api/settings'] = {
      get: {
        tags: ['System'],
        summary: 'Application settings',
        description: 'Returns basic server configuration details.',
        responses: {
          '200': {
            description: 'Settings information',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SettingsResponse' },
              },
            },
          },
        },
      },
    };

    paths['/api/logs'] = {
      get: {
        tags: ['System'],
        summary: 'Query observability logs',
        description: 'Returns categorized hot and/or archive logs with structured filtering (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'perPage', in: 'query', schema: { type: 'integer', default: 50 } },
          { name: 'category', in: 'query', schema: { type: 'string' } },
          { name: 'stream', in: 'query', schema: { type: 'string' } },
          { name: 'level', in: 'query', schema: { type: 'string' } },
          { name: 'traceId', in: 'query', schema: { type: 'string' } },
          { name: 'search', in: 'query', schema: { type: 'string' } },
          { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'durationOp', in: 'query', schema: { type: 'string', enum: ['gt', 'gte', 'lt', 'lte', 'eq', 'neq'], default: 'gte' } },
          { name: 'durationMs', in: 'query', schema: { type: 'number', minimum: 0 } },
          { name: 'source', in: 'query', schema: { type: 'string', enum: ['hot', 'archive', 'both'], default: 'hot' } },
        ],
        responses: {
          '200': {
            description: 'Log entries',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/LogListResult' },
              },
            },
          },
          '401': { description: 'Unauthorized' },
        },
      },
      delete: {
        tags: ['System'],
        summary: 'Clear request logs',
        description: 'Truncates the request audit log history table (Admin only). Can optionally clear only logs older than a specified number of days.',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'olderThanDays',
            in: 'query',
            required: false,
            schema: { type: 'number', minimum: 0 },
            description: 'Optionally clear only request logs older than this number of days. If omitted, all request logs are cleared.',
          },
        ],
        responses: {
          '200': {
            description: 'Request logs pruned by age',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    deletedCount: { type: 'integer' },
                    olderThanDays: { type: 'number' },
                  },
                },
              },
            },
          },
          '204': { description: 'All request logs cleared successfully' },
          '400': {
            description: 'Bad Request (invalid olderThanDays parameter)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };

    paths['/api/metrics'] = {
      get: {
        tags: ['System'],
        summary: 'Analytics & system metrics',
        description: 'Returns active record count, database size on disk, realtime connected clients, and 24h request throughput and error rate graphs (Admin only).',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': {
            description: 'Analytics metrics',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AnalyticsMetricsResponse' },
              },
            },
          },
          '403': { description: 'Forbidden (Admin only)' },
        },
      },
    };

    // 8.5 Webhooks Endpoints (Admin only)
    tags.push({ name: 'Webhooks', description: 'Outbound webhooks management, delivery tracking, and manual retry' });

    paths[`${apiPrefix}/webhooks`] = {
      get: {
        tags: ['Webhooks'],
        summary: 'List configured webhooks',
        description: 'Returns all outbound webhooks configured in NodeStack (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'collection', in: 'query', schema: { type: 'string' }, description: 'Filter by collection' },
          { name: 'event', in: 'query', schema: { type: 'string' }, description: 'Filter by event' },
          { name: 'enabled', in: 'query', schema: { type: 'boolean' }, description: 'Filter by enabled status' },
        ],
        responses: {
          '200': {
            description: 'Webhooks list',
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/WebhookModel' },
                },
              },
            },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
      post: {
        tags: ['Webhooks'],
        summary: 'Create outbound webhook',
        description: 'Registers a new outbound webhook with collection, event, endpoint URL, custom headers, and HMAC-SHA256 secret (Admin only).',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/WebhookCreateRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Webhook created successfully',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookModel' },
              },
            },
          },
          '400': {
            description: 'Invalid request',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };

    paths[`${apiPrefix}/webhooks/stats`] = {
      get: {
        tags: ['Webhooks'],
        summary: 'Get webhook statistics',
        description: 'Returns aggregate webhook and delivery metrics including active count, total deliveries, and success rate (Admin only).',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': {
            description: 'Webhook statistics',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookStatsResponse' },
              },
            },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };

    paths[`${apiPrefix}/webhooks/{id}`] = {
      get: {
        tags: ['Webhooks'],
        summary: 'Get webhook by ID',
        description: 'Fetches details of a specific configured webhook by its ID (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Webhook configuration',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookModel' },
              },
            },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '404': {
            description: 'Webhook not found',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
      patch: {
        tags: ['Webhooks'],
        summary: 'Update webhook',
        description: 'Updates configuration of an existing webhook (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/WebhookUpdateRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Webhook updated successfully',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookModel' },
              },
            },
          },
          '400': {
            description: 'Invalid request',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '404': {
            description: 'Webhook not found',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
      delete: {
        tags: ['Webhooks'],
        summary: 'Delete webhook',
        description: 'Permanently removes a webhook configuration (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '204': { description: 'Webhook deleted successfully' },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '404': {
            description: 'Webhook not found',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };

    paths[`${apiPrefix}/webhooks/{id}/test`] = {
      post: {
        tags: ['Webhooks'],
        summary: 'Test webhook dispatch',
        description: 'Sends a sample test payload to the webhook endpoint and logs the response (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/WebhookTestRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Test delivery result',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookDeliveryModel' },
              },
            },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '404': {
            description: 'Webhook not found',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };

    paths[`${apiPrefix}/webhooks/deliveries`] = {
      get: {
        tags: ['Webhooks'],
        summary: 'List webhook delivery logs',
        description: 'Returns paginated delivery logs with response codes, duration, headers, and payload (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'webhookId', in: 'query', schema: { type: 'string' }, description: 'Filter by webhook ID' },
          { name: 'collection', in: 'query', schema: { type: 'string' }, description: 'Filter by collection' },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['all', 'success', 'failed'] }, description: 'Filter by status' },
          { name: 'search', in: 'query', schema: { type: 'string' }, description: 'Search query' },
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'perPage', in: 'query', schema: { type: 'integer', default: 25 } },
        ],
        responses: {
          '200': {
            description: 'Delivery logs',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookDeliveryListResult' },
              },
            },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
      delete: {
        tags: ['Webhooks'],
        summary: 'Clear delivery logs',
        description: 'Deletes delivery log records from the delivery history table (Admin only). Can optionally clear only logs older than a specified number of days.',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'olderThanDays',
            in: 'query',
            required: false,
            schema: { type: 'number', minimum: 0 },
            description: 'Optionally clear only delivery logs older than this number of days. If omitted, all delivery logs are cleared.',
          },
        ],
        responses: {
          '200': {
            description: 'Delivery logs cleared',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    deletedCount: { type: 'integer' },
                  },
                },
              },
            },
          },
          '400': {
            description: 'Bad Request (invalid olderThanDays parameter)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };

    paths[`${apiPrefix}/webhooks/deliveries/{id}`] = {
      get: {
        tags: ['Webhooks'],
        summary: 'Get delivery log details',
        description: 'Fetches complete request and response payload data for a single delivery log (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Delivery log details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookDeliveryModel' },
              },
            },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '404': {
            description: 'Delivery log not found',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };

    paths[`${apiPrefix}/webhooks/deliveries/{id}/retry`] = {
      post: {
        tags: ['Webhooks'],
        summary: 'Retry webhook delivery',
        description: 'Manually re-dispatches a delivery attempt to the target endpoint (Admin only).',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Retried delivery result',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/WebhookDeliveryModel' },
              },
            },
          },
          '401': {
            description: 'Unauthorized',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Forbidden (Admin only)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '404': {
            description: 'Delivery log not found',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };

    paths[`${apiPrefix}/types`] = {
      get: {
        tags: ['System'],
        summary: 'Get TypeScript type definitions',
        description: 'Returns TypeScript interface definitions generated from the current SQLite collection schema.',
        responses: {
          '200': {
            description: 'TypeScript definitions',
            content: {
              'text/plain': {
                schema: { type: 'string' },
              },
            },
          },
        },
      },
    };

    paths[`${apiPrefix}/openapi.json`] = {
      get: {
        tags: ['System'],
        summary: 'OpenAPI 3.0 specification JSON',
        description: 'Returns this OpenAPI 3.0 specification in JSON format.',
        responses: {
          '200': {
            description: 'OpenAPI 3.0 specification object',
            content: {
              'application/json': {
                schema: { type: 'object' },
              },
            },
          },
        },
      },
    };

    // Construct final OpenAPI document
    return {
      openapi: '3.0.3',
      info: {
        title,
        version,
        description,
      },
      servers: [
        {
          url: serverUrl,
          description: options.appName && options.appName !== 'default'
            ? `${options.appDisplayName || options.appName} Server`
            : 'NodeStack Server',
        },
      ],
      tags,
      paths,
      components: {
        securitySchemes: {
          BearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description:
              'JWT authorization token obtained from `/api/admins/auth-with-password`, `/api/collections/{collection}/auth-with-password`, or an External OIDC Identity Provider when `authMode` is `external_oidc` or `hybrid`.',
          },
        },
        schemas,
      },
    };
  }

  private static mapFieldToOpenApi(field: SchemaField): Record<string, any> {
    const isMulti = Boolean(field.options?.maxSelect && field.options.maxSelect > 1);

    let baseSchema: Record<string, any> = {};

    switch (field.type) {
      case 'text':
        baseSchema = { type: 'string' };
        if (field.defaultValue !== undefined && field.defaultValue !== null) {
          baseSchema.default = field.defaultValue;
        }
        break;
      case 'number':
        baseSchema = { type: 'number' };
        if (field.defaultValue !== undefined && field.defaultValue !== null) {
          baseSchema.default = Number(field.defaultValue);
        }
        if (field.options?.min !== undefined) baseSchema.minimum = field.options.min;
        if (field.options?.max !== undefined) baseSchema.maximum = field.options.max;
        break;
      case 'bool':
        baseSchema = { type: 'boolean' };
        if (field.defaultValue !== undefined && field.defaultValue !== null) {
          baseSchema.default = Boolean(field.defaultValue);
        }
        break;
      case 'email':
        baseSchema = { type: 'string', format: 'email' };
        break;
      case 'url':
        baseSchema = { type: 'string', format: 'uri' };
        break;
      case 'date':
        baseSchema = { type: 'string', format: 'date-time' };
        break;
      case 'select': {
        const values = Array.isArray(field.options?.values) ? field.options.values : [];
        if (isMulti) {
          return {
            type: 'array',
            items: { type: 'string', ...(values.length > 0 ? { enum: values } : {}) },
          };
        }
        return {
          type: 'string',
          ...(values.length > 0 ? { enum: values } : {}),
          ...(field.defaultValue !== undefined ? { default: field.defaultValue } : {}),
        };
      }
      case 'json':
        return { type: 'object', additionalProperties: true };
      case 'file':
        if (isMulti) {
          return {
            type: 'array',
            items: { type: 'string', description: 'Stored file filename' },
          };
        }
        return { type: 'string', description: 'Stored file filename' };
      case 'relation':
        if (isMulti) {
          return {
            type: 'array',
            items: { type: 'string' },
            description: `Array of target record IDs (Collection: '${field.options?.collectionId || 'unknown'}')`,
          };
        }
        return {
          type: 'string',
          description: `Target record ID (Collection: '${field.options?.collectionId || 'unknown'}')`,
        };
      default:
        baseSchema = { type: 'string' };
    }

    if (isMulti) {
      return {
        type: 'array',
        items: baseSchema,
      };
    }

    return baseSchema;
  }

  private static describeRule(rule: string | null | undefined): string {
    if (rule === null || rule === undefined) {
      return '`Admin only` 🔒';
    }
    if (rule === '') {
      return '`Public` 🌐 (Anyone can perform this action)';
    }
    return `\`${rule}\` 🔑 (Requires authentication satisfying rule condition)`;
  }

  private static toPascalCase(str: string): string {
    if (!str) return 'Item';
    const cleaned = str.replace(/[^a-zA-Z0-9]+(.)/g, (_, chr) => chr.toUpperCase());
    const result = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    return /^[a-zA-Z_$]/.test(result) ? result : `Col_${result}`;
  }
}
