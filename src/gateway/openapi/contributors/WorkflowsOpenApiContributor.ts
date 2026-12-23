import type { IOpenApiContributor } from '../../../contracts/http';
import { addDualPath, ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

export class WorkflowsOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'workflows';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const wfPrefix = `${options.tenantPrefix || '/api/v1/tenants/default'}/workflows`;
    const legacyPrefix = options.legacyPrefix || '/api';
    const includeLegacy = options.includeLegacyPaths ?? false;

    ensureTag(spec, 'Workflows (Flows)', 'Durable state-machine workflows and execution tracking.');

    addDualPath(
      spec,
      `${wfPrefix}/flows`,
      `${legacyPrefix}/flows`,
      {
        get: { tags: ['Workflows (Flows)'], summary: 'List flows', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Flows list' } } },
        post: { tags: ['Workflows (Flows)'], summary: 'Create flow', security: [{ BearerAuth: [] }], responses: { '201': { description: 'Flow created' } } },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${wfPrefix}/flows/{id}/execute`,
      `${legacyPrefix}/flows/{id}/execute`,
      {
        post: {
          tags: ['Workflows (Flows)'],
          summary: 'Execute a state-machine flow (sync or async)',
          responses: {
            '200': { description: 'Completed synchronous execution' },
            '202': { description: 'Accepted asynchronous execution with pollUrl' },
          },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${wfPrefix}/flows/executions/{executionId}`,
      `${legacyPrefix}/flows/executions/{executionId}`,
      {
        get: {
          tags: ['Workflows (Flows)'],
          summary: 'Get workflow execution state and step logs',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Execution details' } },
        },
      },
      includeLegacy
    );
  }
}
