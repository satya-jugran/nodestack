import type { IOpenApiContributor } from '../../../contracts/http';
import { addDualPath, ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

export class ComputeOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'compute';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const fnPrefix = `${options.tenantPrefix || '/api/v1/tenants/default'}/compute`;
    const legacyPrefix = options.legacyPrefix || '/api';
    const includeLegacy = options.includeLegacyPaths ?? false;

    ensureTag(spec, 'Compute (Functions)', 'Sandboxed serverless function management and invocation.');

    addDualPath(
      spec,
      `${fnPrefix}/functions`,
      `${legacyPrefix}/functions`,
      {
        get: { tags: ['Compute (Functions)'], summary: 'List functions', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Functions list' } } },
        post: { tags: ['Compute (Functions)'], summary: 'Create function', security: [{ BearerAuth: [] }], responses: { '201': { description: 'Function created' } } },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${fnPrefix}/functions/{name}/invoke`,
      `${legacyPrefix}/functions/{name}/invoke`,
      {
        post: {
          tags: ['Compute (Functions)'],
          summary: 'Invoke a serverless function',
          responses: { '200': { description: 'Function execution result' } },
        },
      },
      includeLegacy
    );
  }
}
