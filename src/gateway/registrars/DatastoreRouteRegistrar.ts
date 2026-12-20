import type { FastifyInstance, FastifyReply } from 'fastify';
import { ErrorCode } from '@nodestackapp/contracts';
import type { RouteRegistrationContext } from '../../contracts/http';
import { ForbiddenError } from '../../kernel/errors/AppError';
import { CloudErrorSerializer } from '../CloudErrorSerializer';
import type { GatewayControllerBundle, IBuiltInRouteRegistrar } from './types';

/**
 * Datastore Data Plane route registrar (`/api/v1/tenants/:tenantId/datastore/*`).
 * Exposes collections, records, import/export, mock generation, snapshots, templates, and TypeGen.
 */
export class DatastoreRouteRegistrar implements IBuiltInRouteRegistrar {
  public readonly plane = 'data' as const;
  public readonly service = 'datastore';

  constructor(private readonly controllers: GatewayControllerBundle) {}

  private mountOnPrefix(app: FastifyInstance, prefix: string): void {
    const {
      authMiddleware,
      collectionController,
      recordController,
      snapshotController,
      templateController,
      typeGenerator,
    } = this.controllers;

    const requireAdmin = authMiddleware.requireAdmin();
    const requireSuperAdmin = authMiddleware.requireSuperAdmin();
    const requireAdminOrInitial = authMiddleware.requireAdminOrInitialSetup();

    // Collections
    app.get(`${prefix}/collections`, { preHandler: requireAdmin }, (req, reply) =>
      collectionController.list(req, reply)
    );
    app.post(`${prefix}/collections`, { preHandler: requireAdmin }, (req: any, reply) =>
      collectionController.create(req, reply)
    );
    app.post(`${prefix}/collections/infer-schema`, { preHandler: requireAdmin }, (req: any, reply) =>
      collectionController.inferSchema(req, reply)
    );
    app.post(`${prefix}/collections/import-json`, { preHandler: requireAdmin }, (req: any, reply) =>
      collectionController.importJson(req, reply)
    );
    app.post(`${prefix}/collections/preview-view`, { preHandler: requireAdmin }, (req: any, reply) =>
      collectionController.previewView(req, reply)
    );
    app.get(`${prefix}/collections/:collection`, { preHandler: requireAdmin }, (req: any, reply) =>
      collectionController.getOne(req, reply)
    );
    app.patch(`${prefix}/collections/:collection`, { preHandler: requireAdmin }, (req: any, reply) =>
      collectionController.update(req, reply)
    );
    app.delete(`${prefix}/collections/:collection`, { preHandler: requireAdmin }, (req: any, reply) =>
      collectionController.delete(req, reply)
    );

    // Pre-handler collection authorization for v1 record mutations so route-level
    // authz always executes BEFORE IdempotencyMiddleware replay.
    const authorizeV1RecordMutation =
      (action: 'create' | 'update' | 'delete') => async (req: any, reply: FastifyReply) => {
        if (!req.isV1Api || req.isMultipart?.()) return;
        await authMiddleware.handle(req, reply);
        if (reply.sent) return;
        const scope = req.appScope;
        if (!scope?.schema || !scope?.authz) return;
        const collectionName = req.params?.collection;
        if (!collectionName || collectionName === '_users') return;

        const col = await scope.schema.getCollection(collectionName);
        if (!col || col.type === 'view') return;

        if (action === 'create') {
          const data =
            req.body && typeof req.body === 'object' && !Array.isArray(req.body)
              ? (req.body as Record<string, unknown>)
              : {};
          const decision = await scope.authz.authorizeCollectionRecord(req.auth, col, 'create', {
            data,
          });
          if (!decision.allowed) {
            throw new ForbiddenError(
              decision.reason || `You are not allowed to create records in '${col.name}'`
            );
          }
          return;
        }

        // For update/delete, load existing record if present to evaluate row-level rules;
        // if absent (e.g., idempotent DELETE replay), evaluate collection-level access.
        const id = req.params?.id;
        let existingRecord: Record<string, unknown> | undefined;
        if (id && scope.db) {
          const dialect = scope.db.dialect;
          existingRecord =
            (await scope.db.get(
              `SELECT * FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('id')} = ?`,
              id
            )) || undefined;
        }
        const data =
          action === 'update' && req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : undefined;
        if (existingRecord || action === 'update') {
          const decision = await scope.authz.authorizeCollectionRecord(req.auth, col, action, {
            record: existingRecord,
            data,
          });
          if (!decision.allowed) {
            throw new ForbiddenError(
              decision.reason || `You are not allowed to ${action} records in '${col.name}'`
            );
          }
        } else if (!req.auth?.isAdmin) {
          const decision = await scope.authz.authorizeEntity(
            req.auth,
            'collection',
            col.name,
            'delete'
          );
          if (!decision.allowed) {
            throw new ForbiddenError(
              decision.reason || `You are not allowed to delete records in '${col.name}'`
            );
          }
        }
      };

    // Records
    app.get(`${prefix}/collections/:collection/records`, (req: any, reply) =>
      recordController.getList(req, reply)
    );
    app.get(`${prefix}/collections/:collection/records/:id`, (req: any, reply) =>
      recordController.getOne(req, reply)
    );
    app.post(
      `${prefix}/collections/:collection/records`,
      { preHandler: authorizeV1RecordMutation('create') },
      (req: any, reply) => recordController.create(req, reply)
    );
    app.patch(
      `${prefix}/collections/:collection/records/:id`,
      { preHandler: authorizeV1RecordMutation('update') },
      (req: any, reply) => recordController.update(req, reply)
    );
    app.delete(
      `${prefix}/collections/:collection/records/:id`,
      { preHandler: authorizeV1RecordMutation('delete') },
      (req: any, reply) => recordController.delete(req, reply)
    );
    app.get(`${prefix}/collections/:collection/export`, (req: any, reply) =>
      recordController.exportRecords(req, reply)
    );
    app.get(`${prefix}/collections/:collection/export/:format`, (req: any, reply) =>
      recordController.exportRecords(req, reply)
    );
    app.post(`${prefix}/collections/:collection/import`, (req: any, reply) =>
      recordController.importRecords(req, reply)
    );
    app.post(`${prefix}/collections/:collection/generate-mock`, { preHandler: requireAdmin }, (req: any, reply) =>
      recordController.generateMock(req, reply)
    );

    // Snapshots
    if (snapshotController) {
      app.get(`${prefix}/snapshots`, { preHandler: requireAdmin }, (req: any, reply) =>
        snapshotController.listSnapshots(req, reply)
      );
      app.post(`${prefix}/snapshots`, { preHandler: requireAdmin }, (req: any, reply) =>
        snapshotController.createSnapshot(req, reply)
      );
      app.get(`${prefix}/snapshots/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
        snapshotController.getSnapshot(req, reply)
      );
      app.post(`${prefix}/snapshots/:id/restore`, { preHandler: requireSuperAdmin }, (req: any, reply) =>
        snapshotController.restoreSnapshot(req, reply)
      );
      app.delete(`${prefix}/snapshots/:id`, { preHandler: requireAdmin }, (req: any, reply) =>
        snapshotController.deleteSnapshot(req, reply)
      );
      app.delete(`${prefix}/snapshots`, { preHandler: requireAdmin }, (req: any, reply) =>
        snapshotController.clearAllSnapshots(req, reply)
      );
    }

    // Templates
    if (templateController) {
      app.get(`${prefix}/templates`, (req, reply) => templateController.list(req, reply));
      app.get(`${prefix}/templates/:template`, (req: any, reply) => templateController.getOne(req, reply));
      app.post(`${prefix}/templates/apply`, { preHandler: requireAdminOrInitial }, (req: any, reply) =>
        templateController.apply(req, reply)
      );
      app.post(`${prefix}/templates/:template/apply`, { preHandler: requireAdminOrInitial }, (req: any, reply) =>
        templateController.applyParam(req, reply)
      );
    }

    // TypeGen
    const handleTypegen = async (req: any, reply: FastifyReply) => {
      const typegen = req.appScope?.typegen || typeGenerator;
      if (!typegen) {
        if (req.isV1Api) {
          return CloudErrorSerializer.send(reply, req, {
            statusCode: 500,
            code: ErrorCode.INTERNAL_ERROR,
            message: 'TypeGenerator is not configured',
          });
        }
        return reply.status(500).send({ message: 'TypeGenerator is not configured' });
      }
      const ts = await typegen.generate();
      reply.header('Content-Type', 'text/plain; charset=utf-8');
      return reply.send(ts);
    };
    app.get(`${prefix}/types.d.ts`, handleTypegen);
    app.get(`${prefix}/types`, handleTypegen);
  }

  public registerRoutes(ctx: RouteRegistrationContext): void {
    this.mountOnPrefix(ctx.app, ctx.prefix);
  }

  public registerTransitionalRoutes(app: FastifyInstance): void {
    this.mountOnPrefix(app, '/api');
    this.mountOnPrefix(app, '/api/apps/:appId');

    const { typeGenerator } = this.controllers;
    app.get('/_/types.d.ts', async (req: any, reply: FastifyReply) => {
      const typegen = req.appScope?.typegen || typeGenerator;
      if (!typegen) return reply.status(500).send({ message: 'TypeGenerator is not configured' });
      const ts = await typegen.generate();
      reply.header('Content-Type', 'text/plain; charset=utf-8');
      return reply.send(ts);
    });
  }
}
