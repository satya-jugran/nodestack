import type { IOpenApiContributor } from '../../../contracts/http';
import { addDualPath, ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

export class ObservabilityOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'observability';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const obsPrefix = `${options.tenantPrefix || '/api/v1/tenants/default'}/observability`;
    const legacyPrefix = options.legacyPrefix || '/api';
    const includeLegacy = options.includeLegacyPaths ?? false;
    const schemas = spec.components.schemas;

    ensureTag(spec, 'Observability', 'Structured logs, retention policies, audit trails, and analytics.');

    schemas.LogEntry = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        category: { type: 'string' },
        level: { type: 'string' },
        message: { type: 'string', nullable: true },
        method: { type: 'string' },
        url: { type: 'string' },
        status: { type: 'integer' },
        duration: { type: 'number' },
        traceId: { type: 'string', nullable: true },
        created: { type: 'string', format: 'date-time' },
      },
    };
    schemas.LogListResult = {
      type: 'object',
      properties: {
        page: { type: 'integer' },
        perPage: { type: 'integer' },
        totalItems: { type: 'integer' },
        items: { type: 'array', items: { $ref: '#/components/schemas/LogEntry' } },
      },
    };
    schemas.HourlyDataPoint = {
      type: 'object',
      properties: {
        hour: { type: 'string' },
        requests: { type: 'integer' },
        errors: { type: 'integer' },
      },
    };
    schemas.AnalyticsMetricsResponse = {
      type: 'object',
      properties: {
        database: {
          type: 'object',
          properties: {
            provider: { type: 'string' },
            sizeBytes: { type: 'integer' },
            sizeFormatted: { type: 'string' },
            totalRecords: { type: 'integer' },
            collectionsBreakdown: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  collection: { type: 'string' },
                  type: { type: 'string' },
                  count: { type: 'integer', nullable: true },
                  percentage: { type: 'number' },
                },
              },
            },
          },
        },
        realtime: {
          type: 'object',
          properties: {
            connectedClients: { type: 'integer' },
          },
        },
        traffic24h: {
          type: 'object',
          properties: {
            totalRequests: { type: 'integer' },
            avgDuration: { type: 'number' },
            overallErrorRate: { type: 'number' },
            peakHourRequests: { type: 'integer' },
            series: { type: 'array', items: { $ref: '#/components/schemas/HourlyDataPoint' } },
          },
        },
        system: {
          type: 'object',
          properties: {
            uptime: { type: 'number' },
          },
        },
      },
    };

    addDualPath(
      spec,
      `${obsPrefix}/logs`,
      `${legacyPrefix}/logs`,
      {
        get: {
          tags: ['Observability'],
          summary: 'List tenant logs',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Paginated logs' } },
        },
        delete: {
          tags: ['Observability'],
          summary: 'Delete logs (all or older than N days)',
          security: [{ BearerAuth: [] }],
          parameters: [
            {
              name: 'olderThanDays',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 1 },
              description: 'Optional retention cutoff in days.',
            },
          ],
          responses: {
            '200': { description: 'Deleted log count summary' },
            '204': { description: 'Logs cleared' },
            '400': { description: 'Invalid retention parameter' },
          },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${obsPrefix}/audit-logs`,
      `${legacyPrefix}/audit-logs`,
      {
        get: {
          tags: ['Observability'],
          summary: 'List immutable audit logs',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Audit logs list' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${obsPrefix}/metrics`,
      `${legacyPrefix}/metrics`,
      {
        get: {
          tags: ['Observability'],
          summary: 'Get aggregated request and storage metrics',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Analytics metrics' } },
        },
      },
      includeLegacy
    );
  }
}
