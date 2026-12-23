import type { IOpenApiContributor } from '../../../contracts/http';
import { addDualPath, ensureTag, type OpenApiBuildContext } from '../OpenApiAggregator';

export class MessagingOpenApiContributor implements IOpenApiContributor {
  public readonly service = 'messaging';

  public contribute(spec: Record<string, any>, options: OpenApiBuildContext = {}): void {
    const msgPrefix = `${options.tenantPrefix || '/api/v1/tenants/default'}/messaging`;
    const legacyPrefix = options.legacyPrefix || '/api';
    const includeLegacy = options.includeLegacyPaths ?? false;
    const schemas = spec.components.schemas;

    ensureTag(spec, 'Messaging & Realtime', 'Outbound webhooks, queues, and Server-Sent Events realtime streams.');

    schemas.WebhookModel = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        event: { type: 'string' },
        collection: { type: 'string' },
        action: { type: 'string' },
        method: { type: 'string' },
        enabled: { type: 'boolean' },
      },
    };
    schemas.WebhookCreateRequest = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        collection: { type: 'string' },
        action: { type: 'string' },
      },
      required: ['name', 'url', 'collection'],
    };
    schemas.WebhookUpdateRequest = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        enabled: { type: 'boolean' },
      },
    };
    schemas.WebhookDeliveryModel = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        webhookId: { type: 'string' },
        status: { type: 'string' },
        responseStatus: { type: 'integer' },
        durationMs: { type: 'number' },
      },
    };
    schemas.WebhookDeliveryListResult = {
      type: 'object',
      properties: {
        page: { type: 'integer' },
        perPage: { type: 'integer' },
        totalItems: { type: 'integer' },
        items: { type: 'array', items: { $ref: '#/components/schemas/WebhookDeliveryModel' } },
      },
    };
    schemas.WebhookStatsResponse = {
      type: 'object',
      properties: {
        totalWebhooks: { type: 'integer' },
        activeWebhooks: { type: 'integer' },
        totalDeliveries: { type: 'integer' },
      },
    };
    schemas.WebhookTestRequest = {
      type: 'object',
      properties: { payload: { type: 'object', additionalProperties: true } },
    };

    addDualPath(
      spec,
      `${msgPrefix}/realtime`,
      `${legacyPrefix}/realtime`,
      {
        get: {
          tags: ['Messaging & Realtime'],
          summary: 'Open Server-Sent Events realtime connection',
          responses: { '200': { description: 'SSE event stream' } },
        },
        post: {
          tags: ['Messaging & Realtime'],
          summary: 'Update realtime topic subscriptions',
          responses: { '204': { description: 'Subscriptions updated' } },
        },
      },
      includeLegacy
    );

    addDualPath(
      spec,
      `${msgPrefix}/webhooks`,
      `${legacyPrefix}/webhooks`,
      {
        get: { tags: ['Messaging & Realtime'], summary: 'List webhooks', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Webhooks list' } } },
        post: { tags: ['Messaging & Realtime'], summary: 'Create webhook', security: [{ BearerAuth: [] }], responses: { '201': { description: 'Webhook created' } } },
      },
      includeLegacy
    );
    addDualPath(
      spec,
      `${msgPrefix}/webhooks/stats`,
      `${legacyPrefix}/webhooks/stats`,
      {
        get: { tags: ['Messaging & Realtime'], summary: 'Get webhook delivery statistics', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Stats' } } },
      },
      includeLegacy
    );
    addDualPath(
      spec,
      `${msgPrefix}/webhooks/{id}`,
      `${legacyPrefix}/webhooks/{id}`,
      {
        get: { tags: ['Messaging & Realtime'], summary: 'Get webhook by ID', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Webhook' } } },
        patch: { tags: ['Messaging & Realtime'], summary: 'Update webhook', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Updated webhook' } } },
        delete: { tags: ['Messaging & Realtime'], summary: 'Delete webhook', security: [{ BearerAuth: [] }], responses: { '204': { description: 'Webhook deleted' } } },
      },
      includeLegacy
    );
    addDualPath(
      spec,
      `${msgPrefix}/webhooks/{id}/test`,
      `${legacyPrefix}/webhooks/{id}/test`,
      {
        post: { tags: ['Messaging & Realtime'], summary: 'Send a test webhook delivery', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Test delivery result' } } },
      },
      includeLegacy
    );
    addDualPath(
      spec,
      `${msgPrefix}/webhooks/deliveries`,
      `${legacyPrefix}/webhooks/deliveries`,
      {
        get: { tags: ['Messaging & Realtime'], summary: 'List webhook deliveries', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Deliveries list' } } },
        delete: { tags: ['Messaging & Realtime'], summary: 'Prune webhook deliveries', security: [{ BearerAuth: [] }], responses: { '204': { description: 'Deliveries cleared' } } },
      },
      includeLegacy
    );
    addDualPath(
      spec,
      `${msgPrefix}/webhooks/deliveries/{id}`,
      `${legacyPrefix}/webhooks/deliveries/{id}`,
      {
        get: { tags: ['Messaging & Realtime'], summary: 'Get webhook delivery details', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Delivery details' } } },
      },
      includeLegacy
    );
    addDualPath(
      spec,
      `${msgPrefix}/webhooks/deliveries/{id}/retry`,
      `${legacyPrefix}/webhooks/deliveries/{id}/retry`,
      {
        post: { tags: ['Messaging & Realtime'], summary: 'Retry a failed webhook delivery', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Retry result' } } },
      },
      includeLegacy
    );
    addDualPath(
      spec,
      `${msgPrefix}/queues`,
      `${legacyPrefix}/queues`,
      {
        get: { tags: ['Messaging & Realtime'], summary: 'List queues', security: [{ BearerAuth: [] }], responses: { '200': { description: 'Queues list' } } },
        post: { tags: ['Messaging & Realtime'], summary: 'Create queue', security: [{ BearerAuth: [] }], responses: { '201': { description: 'Queue created' } } },
      },
      includeLegacy
    );
  }
}
