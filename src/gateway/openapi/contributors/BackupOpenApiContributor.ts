import type { IOpenApiContributor } from '../../../contracts/http';
import { ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

/**
 * Contributes OpenAPI 3.1 specifications for both Control Plane (`/api/v1/control/backups/*`)
 * and Data Plane (`/api/v1/tenants/:tenantId/datastore/backups/*`) backup, compaction, GC,
 * 3-tier config, host schedules, and GDPR erasure endpoints.
 */
export class BackupOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'backups';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const controlPrefix = `${options.controlPrefix || '/api/v1/control'}/backups`;
    const tenantPrefix = `${options.tenantPrefix || '/api/v1/tenants/default'}/datastore/backups`;
    const schemas = spec.components.schemas;

    ensureTag(
      spec,
      'Backups & Compliance',
      'Incremental-forever backups, S3 offload, synthetic compaction, retention GC, and GDPR erasure.'
    );

    if (schemas.CollectionField?.properties) {
      schemas.CollectionField.properties.isPII = {
        type: 'boolean',
        description: 'Marks field as Personally Identifiable Information for GDPR anonymization and backup scrubbing.',
      };
    }

    schemas.BackupJobStatus = {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        queue: { type: 'string', enum: ['_system:backup', '_system:backup:host'] },
        status: { type: 'string' },
        result: { nullable: true },
        error: { type: 'string', nullable: true },
        createdAt: { type: 'string', format: 'date-time' },
        completedAt: { type: 'string', format: 'date-time', nullable: true },
      },
    };

    // Control Plane paths
    spec.paths[`${controlPrefix}/config`] = {
      get: {
        tags: ['Backups & Compliance'],
        summary: 'Get 3-tier backup configuration (secrets redacted)',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Backup configuration view' } },
      },
      put: {
        tags: ['Backups & Compliance'],
        summary: 'Update DB-tier backup configuration (409 if locked by .env)',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Updated configuration' }, '409': { description: 'Locked by .env' } },
      },
    };
    spec.paths[`${controlPrefix}/config/test`] = {
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Test backup storage target connectivity (local or s3)',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Connectivity test result' } },
      },
    };
    spec.paths[controlPrefix] = {
      get: {
        tags: ['Backups & Compliance'],
        summary: 'List host backups',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Host backup list' } },
      },
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Enqueue a full host backup onto _system:backup:host',
        security: [{ BearerAuth: [] }],
        responses: { '202': { description: 'Backup job enqueued' } },
      },
    };
    spec.paths[`${controlPrefix}/topology`] = {
      get: {
        tags: ['Backups & Compliance'],
        summary: 'Get chronological cross-tenant and host backup topology graph',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Backup topology graph' } },
      },
    };
    spec.paths[`${controlPrefix}/jobs/{jobId}`] = {
      get: {
        tags: ['Backups & Compliance'],
        summary: 'Get host backup job status',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Job status' }, '404': { description: 'Job not found' } },
      },
    };
    spec.paths[`${controlPrefix}/compact`] = {
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Enqueue off-DB synthetic compaction for host backups',
        security: [{ BearerAuth: [] }],
        responses: { '202': { description: 'Compaction job enqueued' } },
      },
    };
    spec.paths[`${controlPrefix}/gc`] = {
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Enqueue retention pruning and Mark-and-Sweep GC',
        security: [{ BearerAuth: [] }],
        responses: { '202': { description: 'GC job enqueued' } },
      },
    };
    spec.paths[`${controlPrefix}/schedules`] = {
      get: {
        tags: ['Backups & Compliance'],
        summary: 'List host backup schedules',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Host backup schedules' } },
      },
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Create a host backup schedule',
        security: [{ BearerAuth: [] }],
        responses: { '201': { description: 'Host backup schedule created' } },
      },
    };

    // Data Plane paths
    spec.paths[tenantPrefix] = {
      get: {
        tags: ['Backups & Compliance'],
        summary: 'List tenant backups',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Tenant backup list' } },
      },
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Enqueue a tenant backup onto _system:backup',
        security: [{ BearerAuth: [] }],
        responses: { '202': { description: 'Backup job enqueued' } },
      },
    };
    spec.paths[`${tenantPrefix}/jobs/{jobId}`] = {
      get: {
        tags: ['Backups & Compliance'],
        summary: 'Get tenant backup job status',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Job status' }, '404': { description: 'Job not found' } },
      },
    };
    spec.paths[`${tenantPrefix}/compact`] = {
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Enqueue tenant backup compaction',
        security: [{ BearerAuth: [] }],
        responses: { '202': { description: 'Compaction job enqueued' } },
      },
    };
    spec.paths[`${tenantPrefix}/gc`] = {
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Enqueue tenant retention GC',
        security: [{ BearerAuth: [] }],
        responses: { '202': { description: 'GC job enqueued' } },
      },
    };
    spec.paths[`${tenantPrefix}/erasures`] = {
      get: {
        tags: ['Backups & Compliance'],
        summary: 'List tenant compliance erasure certificates',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Erasure certificates' } },
      },
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Execute Tier 1 synchronous GDPR erasure (and optional Tier 2 queued scrub)',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': { description: 'Tier 1 synchronous erasure completed' },
          '202': { description: 'Tier 1 completed and Tier 2 archive scrub enqueued' },
        },
      },
    };
    spec.paths[`${tenantPrefix}/{id}/restore`] = {
      post: {
        tags: ['Backups & Compliance'],
        summary: 'Synchronously restore a single tenant backup under MaintenanceGate',
        security: [{ BearerAuth: [] }],
        responses: { '200': { description: 'Tenant restored' } },
      },
    };
  }
}
