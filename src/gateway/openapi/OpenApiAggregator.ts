import type { IOpenApiContributor } from '../../contracts/http';
import type { CollectionModel } from '../../modules/datastore/schema/models/Collection';

export interface OpenApiBuildContext {
  readonly title?: string;
  readonly version?: string;
  readonly description?: string;
  readonly serverUrl?: string;
  readonly appName?: string;
  readonly appDisplayName?: string;
  readonly collections?: readonly CollectionModel[];
  /** Canonical v3 Control Plane prefix (default: `/api/v1/control`) */
  readonly controlPrefix?: string;
  /** Canonical v3 Data Plane tenant prefix (default: `/api/v1/tenants/${appName || 'default'}`) */
  readonly tenantPrefix?: string;
  /** Transitional legacy prefix (`/api` or `/api/apps/${appName}`) */
  readonly legacyPrefix?: string;
  /** Whether to emit deprecated transitional `/api/*` paths alongside `/api/v1/*` (default: false) */
  readonly includeLegacyPaths?: boolean;
}

/**
 * Modular OpenAPI 3.0.3 aggregator composing `MULTI_TOKENS.OpenApiContributor` fragments
 * contributed by built-in and custom `IServiceModule`s.
 */
export class OpenApiAggregator {
  private readonly contributors: readonly IOpenApiContributor[];

  constructor(contributors: readonly IOpenApiContributor[] = []) {
    this.contributors = [...contributors];
  }

  public getContributors(): readonly IOpenApiContributor[] {
    return this.contributors;
  }

  public build(options: OpenApiBuildContext = {}): Record<string, any> {
    const title = options.title || 'NodeStack API';
    const version = options.version || '3.1.0';
    const description =
      options.description ||
      'Interactive OpenAPI 3.0.3 specification for NodeStack v3 Control & Data Plane APIs.';
    const serverUrl = options.serverUrl || '/';
    const appName = options.appName || 'default';
    const isScoped = Boolean(options.appName && options.appName !== 'default');
    const legacyPrefix = options.legacyPrefix ?? (isScoped ? `/api/apps/${appName}` : '/api');
    const controlPrefix = options.controlPrefix ?? '/api/v1/control';
    const tenantPrefix = options.tenantPrefix ?? `/api/v1/tenants/${appName}`;
    const includeLegacyPaths = options.includeLegacyPaths ?? false;

    const spec: Record<string, any> = {
      openapi: '3.0.3',
      info: {
        title,
        version,
        description,
      },
      servers: [{ url: serverUrl, description: 'Current NodeStack Host' }],
      tags: [] as Array<{ name: string; description: string }>,
      paths: {} as Record<string, any>,
      components: {
        securitySchemes: {
          BearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'JWT Bearer token (Admin or End-User) or API key (`Bearer nsk_...`).',
          },
          ApiKeyAuth: {
            type: 'apiKey',
            in: 'header',
            name: 'X-API-Key',
            description: 'Machine-to-machine scoped API key (`nsk_...`).',
          },
        },
        schemas: {
          CloudErrorResponse: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  code: { type: 'string', example: 'VALIDATION_ERROR' },
                  message: { type: 'string', example: 'Validation failed' },
                  statusCode: { type: 'integer', example: 400 },
                  requestId: { type: 'string', example: 'req_01j...' },
                  traceId: { type: 'string', example: 'trc_01j...' },
                  details: { type: 'object', additionalProperties: true },
                },
                required: ['code', 'message', 'statusCode'],
              },
            },
            required: ['error'],
          },
          ErrorResponse: {
            type: 'object',
            properties: {
              statusCode: { type: 'integer', example: 400 },
              code: { type: 'string', example: 'EXTERNAL_AUTH_ENFORCED' },
              message: { type: 'string', example: 'Validation error or invalid request' },
              data: { type: 'object', additionalProperties: true },
            },
            required: ['statusCode', 'message'],
          },
        },
      },
    };

    const contributorOptions: OpenApiBuildContext = {
      ...options,
      appName,
      controlPrefix,
      tenantPrefix,
      legacyPrefix,
      includeLegacyPaths,
    };

    for (const contributor of this.contributors) {
      contributor.contribute(spec, contributorOptions);
    }

    if (Array.isArray(spec.tags) && spec.tags.length > 1) {
      const seenTags = new Set<string>();
      spec.tags = spec.tags.filter((tag: any) => {
        const name = tag?.name;
        if (typeof name !== 'string') return true;
        if (seenTags.has(name)) return false;
        seenTags.add(name);
        return true;
      });
    }

    return spec;
  }
}

export function ensureTag(
  spec: Record<string, any>,
  name: string,
  description: string
): void {
  if (!Array.isArray(spec.tags)) spec.tags = [];
  if (!spec.tags.some((t: any) => t.name === name)) {
    spec.tags.push({ name, description });
  }
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

function ensurePathParametersForPath(
  pathTemplate: string,
  pathItem: Record<string, any>
): Record<string, any> {
  const placeholders = Array.from(pathTemplate.matchAll(/\{([^}]+)\}/g)).map((m) => m[1]);
  if (placeholders.length === 0) return pathItem;

  for (const [method, op] of Object.entries(pathItem)) {
    if (!HTTP_METHODS.has(method.toLowerCase()) || !op || typeof op !== 'object') continue;
    const existingParams: any[] = Array.isArray(op.parameters) ? [...op.parameters] : [];
    const existingPathNames = new Set(
      existingParams.filter((p) => p?.in === 'path').map((p) => p.name)
    );
    const missing = placeholders
      .filter((name) => !existingPathNames.has(name))
      .map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } }));
    if (missing.length > 0) {
      op.parameters = [...missing, ...existingParams];
    }
  }
  return pathItem;
}

export function addDualPath(
  spec: Record<string, any>,
  v1Path: string,
  legacyPath: string | null,
  operationDef: Record<string, any>,
  includeLegacy: boolean
): void {
  const v1Ops = ensurePathParametersForPath(v1Path, structuredClone(operationDef));
  spec.paths[v1Path] = { ...(spec.paths[v1Path] || {}), ...v1Ops };
  if (includeLegacy && legacyPath) {
    const legacyOps = ensurePathParametersForPath(legacyPath, structuredClone(operationDef));
    for (const [method, op] of Object.entries(legacyOps)) {
      if (HTTP_METHODS.has(method.toLowerCase()) && op && typeof op === 'object') {
        op.deprecated = true;
      }
    }
    spec.paths[legacyPath] = { ...(spec.paths[legacyPath] || {}), ...legacyOps };
  }
}
