import type { IOpenApiContributor } from '../../../contracts/http';
import { addDualPath, ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

export class SchedulerOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'scheduler';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const schedPrefix = `${options.tenantPrefix || '/api/v1/tenants/default'}/scheduler`;
    const legacyPrefix = options.legacyPrefix || '/api';
    const includeLegacy = options.includeLegacyPaths ?? false;

    ensureTag(spec, 'Scheduler (Cron)', 'Recurring cron schedules, manual triggers, and run history.');

    addDualPath(
      spec,
      `${schedPrefix}/cron/schedules`,
      `${legacyPrefix}/cron/schedules`,
      {
        get: { tags: ['Scheduler (Cron)'], summary: 'List cron schedules', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Schedules list' } } },
        post: { tags: ['Scheduler (Cron)'], summary: 'Create cron schedule', security: [{ BearerAuth: [] }], responses: { '201': { description: 'Schedule created' } } },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${schedPrefix}/cron/schedules/{id}/trigger`,
      `${legacyPrefix}/cron/schedules/{id}/trigger`,
      {
        post: {
          tags: ['Scheduler (Cron)'],
          summary: 'Manually trigger a cron schedule',
          security: [{ BearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Triggered run result' } },
        },
      },
      includeLegacy
    );
  }
}
