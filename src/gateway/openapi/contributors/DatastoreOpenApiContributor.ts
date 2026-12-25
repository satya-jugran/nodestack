import type { IOpenApiContributor } from '../../../contracts/http';
import type { CollectionModel } from '../../../modules/datastore/schema/models/Collection';
import type { SchemaField } from '../../../modules/datastore/schema/models/Field';
import { addDualPath, ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

export class DatastoreOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'datastore';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const dsPrefix = `${options.tenantPrefix || '/api/v1/tenants/default'}/datastore`;
    const legacyPrefix = options.legacyPrefix || '/api';
    const includeLegacy = options.includeLegacyPaths ?? false;
    const schemas = spec.components.schemas;

    ensureTag(spec, 'Datastore & Storage', 'Collections, dynamic records CRUD, files, backups, and codegen.');

    schemas.CollectionField = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        type: { type: 'string' },
        required: { type: 'boolean' },
        unique: { type: 'boolean' },
        isPII: { type: 'boolean' },
        options: { type: 'object', additionalProperties: true },
      },
    };
    schemas.CollectionModel = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        displayName: { type: 'string' },
        type: { type: 'string', enum: ['base', 'view'] },
        system: { type: 'boolean' },
        rlsEnabled: { type: 'boolean' },
        schema: { type: 'array', items: { $ref: '#/components/schemas/CollectionField' } },
      },
    };
    schemas.CollectionListResult = {
      type: 'array',
      items: { $ref: '#/components/schemas/CollectionModel' },
    };

    addDualPath(
      spec,
      `${dsPrefix}/collections`,
      `${legacyPrefix}/collections`,
      {
        get: {
          tags: ['Datastore & Storage'],
          summary: 'List collections',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Collections list' } },
        },
        post: {
          tags: ['Datastore & Storage'],
          summary: 'Create collection',
          security: [{ BearerAuth: [] }],
          responses: { '201': { description: 'Collection created' } },
        },
      },
      includeLegacy
    );

    const colMutationParams = [
      { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'force', in: 'query', required: false, schema: { type: 'boolean' } },
      { name: 'cascade', in: 'query', required: false, schema: { type: 'boolean' } },
    ];

    addDualPath(
      spec,
      `${dsPrefix}/collections/{collection}`,
      `${legacyPrefix}/collections/{collection}`,
      {
        get: {
          tags: ['Datastore & Storage'],
          summary: 'Get collection schema',
          security: [{ BearerAuth: [] }],
          parameters: [{ name: 'collection', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Collection schema' } },
        },
        patch: {
          tags: ['Datastore & Storage'],
          summary: 'Update collection schema',
          security: [{ BearerAuth: [] }],
          parameters: colMutationParams,
          responses: {
            '200': { description: 'Collection updated' },
            '400': { description: 'Invalid collection update or cascade without force' },
            '409': { description: 'View dependency conflict or name collision' },
          },
        },
        delete: {
          tags: ['Datastore & Storage'],
          summary: 'Delete collection',
          security: [{ BearerAuth: [] }],
          parameters: colMutationParams,
          responses: {
            '204': { description: 'Collection deleted' },
            '400': { description: 'Invalid collection delete or cascade without force' },
            '409': { description: 'View dependency conflict' },
          },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${options.tenantPrefix || '/api/v1/tenants/default'}/storage/files/{collection}/{recordId}/{filename}`,
      `${legacyPrefix}/files/{collection}/{recordId}/{filename}`,
      {
        get: {
          tags: ['Datastore & Storage'],
          summary: 'Download or stream stored record file',
          responses: { '200': { description: 'Binary file stream' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${dsPrefix}/types`,
      `${legacyPrefix}/types`,
      {
        get: {
          tags: ['Datastore & Storage'],
          summary: 'Generate TypeScript schema definitions',
          responses: { '200': { description: 'TypeScript declaration file' } },
        },
      },
      includeLegacy
    );

    const tenantRoot = options.tenantPrefix || '/api/v1/tenants/default';
    addDualPath(
      spec,
      `${options.controlPrefix || '/api/v1/control'}/openapi.json`,
      '/api/openapi.json',
      {
        get: {
          tags: ['Datastore & Storage'],
          summary: 'Get live control-plane OpenAPI 3.0.3 JSON specification',
          responses: { '200': { description: 'OpenAPI 3.0.3 JSON' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${tenantRoot}/openapi.json`,
      legacyPrefix !== '/api' ? `${legacyPrefix}/openapi.json` : null,
      {
        get: {
          tags: ['Datastore & Storage'],
          summary: 'Get live tenant-scoped OpenAPI 3.0.3 JSON specification',
          responses: { '200': { description: 'OpenAPI 3.0.3 JSON' } },
        },
      },
      includeLegacy
    );

    const collections = (options.collections || []).filter(
      (col) => !col.name?.startsWith('_') && !col.system
    );
    for (const col of collections) {
      this.contributeCollection(spec, col, dsPrefix, legacyPrefix, includeLegacy);
    }
  }

  private contributeCollection(
    spec: Record<string, any>,
    col: CollectionModel,
    dsPrefix: string,
    legacyPrefix: string,
    includeLegacy: boolean
  ): void {
    const schemas = spec.components.schemas;
    const pascal = DatastoreOpenApiContributor.toPascalCase(col.name);
    const tagName = `Collection: ${col.name}`;
    ensureTag(spec, tagName, `CRUD operations for '${col.name}' records.`);

    const isView = col.type === 'view';
    const hasViewId = isView ? (col.schema || []).some((f) => f.name === 'id') : true;

    const recordProps: Record<string, any> = isView
      ? {}
      : {
          id: { type: 'string', example: 'rec_01j...' },
          created: { type: 'string', format: 'date-time' },
          updated: { type: 'string', format: 'date-time' },
          expand: { type: 'object', additionalProperties: true },
        };
    const createProps: Record<string, any> = {};
    const multipartProps: Record<string, any> = {};
    const requiredFields: string[] = [];
    let hasFileField = false;

    for (const field of col.schema || []) {
      const mapped = DatastoreOpenApiContributor.mapFieldToOpenApi(field);
      recordProps[field.name] = mapped;
      createProps[field.name] = mapped;

      if (field.required) {
        requiredFields.push(field.name);
      }

      if (field.type === 'file') {
        hasFileField = true;
        const isMulti = Boolean(field.options?.maxSelect && field.options.maxSelect > 1);
        multipartProps[field.name] = isMulti
          ? { type: 'array', items: { type: 'string', format: 'binary' } }
          : { type: 'string', format: 'binary' };
      } else {
        multipartProps[field.name] = mapped;
      }
    }

    schemas[`${pascal}Record`] = { type: 'object', properties: recordProps };
    if (!isView) {
      schemas[`${pascal}Create`] = {
        type: 'object',
        properties: createProps,
        ...(requiredFields.length > 0 ? { required: requiredFields } : {}),
      };
      schemas[`${pascal}Update`] = { type: 'object', properties: createProps };
    }
    schemas[`${pascal}ListResult`] = {
      type: 'object',
      properties: {
        page: { type: 'integer' },
        perPage: { type: 'integer' },
        totalItems: { type: 'integer' },
        totalPages: { type: 'integer' },
        items: { type: 'array', items: { $ref: `#/components/schemas/${pascal}Record` } },
      },
    };

    const accessDesc = col.rlsEnabled
      ? 'Access control: RLS enabled (evaluated via IAM Switchboard & declarative policies).'
      : 'Access control: Admin only (RLS disabled).';

    const listParams = [
      { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
      { name: 'perPage', in: 'query', schema: { type: 'integer', default: 30 } },
      { name: 'filter', in: 'query', schema: { type: 'string' } },
      { name: 'sort', in: 'query', schema: { type: 'string' } },
      { name: 'expand', in: 'query', schema: { type: 'string' } },
    ];

    const collectionSecurity = [{ BearerAuth: [] }, {}];
    const listPathOps: Record<string, any> = {
      get: {
        tags: [tagName],
        summary: `List ${col.name} records`,
        description: accessDesc,
        security: collectionSecurity,
        parameters: listParams,
        responses: {
          '200': {
            description: `Paginated ${col.name} records`,
            content: { 'application/json': { schema: { $ref: `#/components/schemas/${pascal}ListResult` } } },
          },
        },
      },
    };

    if (!isView) {
      const createContent: Record<string, any> = {
        'application/json': { schema: { $ref: `#/components/schemas/${pascal}Create` } },
      };
      if (hasFileField) {
        createContent['multipart/form-data'] = {
          schema: { type: 'object', properties: multipartProps },
        };
      }
      listPathOps.post = {
        tags: [tagName],
        summary: `Create ${col.name} record`,
        description: accessDesc,
        security: collectionSecurity,
        requestBody: { required: true, content: createContent },
        responses: {
          '201': {
            description: `Created ${col.name} record`,
            content: { 'application/json': { schema: { $ref: `#/components/schemas/${pascal}Record` } } },
          },
        },
      };
    }

    addDualPath(
      spec,
      `${dsPrefix}/collections/${col.name}/records`,
      `${legacyPrefix}/collections/${col.name}/records`,
      listPathOps,
      includeLegacy
    );

    if (hasViewId) {
      const singleOps: Record<string, any> = {
        get: {
          tags: [tagName],
          summary: `Get ${col.name} record`,
          description: accessDesc,
          security: collectionSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: `${col.name} record`,
              content: { 'application/json': { schema: { $ref: `#/components/schemas/${pascal}Record` } } },
            },
          },
        },
      };
      if (!isView) {
        const updateContent: Record<string, any> = {
          'application/json': { schema: { $ref: `#/components/schemas/${pascal}Update` } },
        };
        if (hasFileField) {
          updateContent['multipart/form-data'] = {
            schema: { type: 'object', properties: multipartProps },
          };
        }
        singleOps.patch = {
          tags: [tagName],
          summary: `Update ${col.name} record`,
          description: accessDesc,
          security: collectionSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: updateContent,
          },
          responses: {
            '200': {
              description: `Updated ${col.name} record`,
              content: { 'application/json': { schema: { $ref: `#/components/schemas/${pascal}Record` } } },
            },
          },
        };
        singleOps.delete = {
          tags: [tagName],
          summary: `Delete ${col.name} record`,
          description: accessDesc,
          security: collectionSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '204': { description: 'Record deleted' } },
        };
      }

      addDualPath(
        spec,
        `${dsPrefix}/collections/${col.name}/records/{id}`,
        `${legacyPrefix}/collections/${col.name}/records/{id}`,
        singleOps,
        includeLegacy
      );
    }
  }

  public static mapFieldToOpenApi(field: SchemaField): Record<string, any> {
    const isMulti = Boolean(field.options?.maxSelect && field.options.maxSelect > 1);
    let baseSchema: Record<string, any>;

    switch (field.type) {
      case 'text':
        baseSchema = {
          type: 'string',
          ...(field.defaultValue !== undefined && field.defaultValue !== null ? { default: field.defaultValue } : {}),
        };
        break;
      case 'number':
        baseSchema = {
          type: 'number',
          ...(field.defaultValue !== undefined && field.defaultValue !== null
            ? { default: Number(field.defaultValue) }
            : {}),
          ...(field.options?.min !== undefined ? { minimum: field.options.min } : {}),
          ...(field.options?.max !== undefined ? { maximum: field.options.max } : {}),
        };
        break;
      case 'bool':
        baseSchema = {
          type: 'boolean',
          ...(field.defaultValue !== undefined && field.defaultValue !== null
            ? { default: Boolean(field.defaultValue) }
            : {}),
        };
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
        return isMulti
          ? { type: 'array', items: { type: 'string', description: 'Stored file filename' } }
          : { type: 'string', description: 'Stored file filename' };
      case 'relation':
        return isMulti
          ? {
              type: 'array',
              items: { type: 'string' },
              description: `Array of target record IDs (Collection: '${field.options?.collectionId || 'unknown'}')`,
            }
          : {
              type: 'string',
              description: `Target record ID (Collection: '${field.options?.collectionId || 'unknown'}')`,
            };
      default:
        baseSchema = { type: 'string' };
    }

    return isMulti ? { type: 'array', items: baseSchema } : baseSchema;
  }

  public static toPascalCase(str: string): string {
    if (!str) return 'Item';
    const cleaned = str.replace(/[^a-zA-Z0-9]+(.)/g, (_, chr) => chr.toUpperCase());
    const result = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    return /^[a-zA-Z_$]/.test(result) ? result : `Col_${result}`;
  }
}
