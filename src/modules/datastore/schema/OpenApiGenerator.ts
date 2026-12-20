import type { IOpenApiContributor } from '../../../contracts/http';
import { OpenApiAggregator } from '../../../gateway/openapi/OpenApiAggregator';
import { createBuiltInOpenApiContributors } from '../../../gateway/openapi/contributors';
import type { CollectionModel } from './models/Collection';
import type { SchemaService } from './SchemaService';

export interface OpenApiGeneratorOptions {
  title?: string;
  version?: string;
  description?: string;
  serverUrl?: string;
  appName?: string;
  appDisplayName?: string;
  includeLegacyPaths?: boolean;
}

/**
 * Tenant-scoped OpenAPI 3.0.3 facade composing `MULTI_TOKENS.OpenApiContributor`s
 * through `OpenApiAggregator` with live collection schemas from `SchemaService`.
 */
export class OpenApiGenerator {
  private readonly contributorsSource?:
    | readonly IOpenApiContributor[]
    | (() => readonly IOpenApiContributor[]);

  constructor(
    private schemaService: SchemaService,
    private defaultOptions: OpenApiGeneratorOptions = {},
    contributors?: readonly IOpenApiContributor[] | (() => readonly IOpenApiContributor[])
  ) {
    this.contributorsSource = contributors;
  }

  private resolveAggregator(): OpenApiAggregator {
    const resolved =
      typeof this.contributorsSource === 'function'
        ? this.contributorsSource()
        : this.contributorsSource;
    return new OpenApiAggregator(
      resolved && resolved.length > 0 ? resolved : createBuiltInOpenApiContributors()
    );
  }

  public async generate(options?: OpenApiGeneratorOptions): Promise<Record<string, any>> {
    const collections = await this.schemaService.getAllCollections();
    return this.resolveAggregator().build({
      ...this.defaultOptions,
      ...options,
      collections,
    });
  }

  public async generateJson(pretty = true, options?: OpenApiGeneratorOptions): Promise<string> {
    const spec = await this.generate(options);
    return JSON.stringify(spec, null, pretty ? 2 : undefined);
  }

  public static generateFromCollections(
    collections: CollectionModel[],
    options: OpenApiGeneratorOptions = {},
    contributors?: readonly IOpenApiContributor[]
  ): Record<string, any> {
    const aggregator = new OpenApiAggregator(
      contributors && contributors.length > 0 ? contributors : createBuiltInOpenApiContributors()
    );
    return aggregator.build({
      ...options,
      collections,
    });
  }
}
