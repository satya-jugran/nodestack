import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { TOKENS } from '../../../kernel/di/Tokens';
import { SchemaService } from '../../../modules/datastore/schema/SchemaService';
import { SchemaInferenceService, ImportJsonOptions } from '../../../modules/datastore/schema/SchemaInferenceService';
import { CollectionModel, CreateCollectionDto, UpdateCollectionDto, ViewDialect } from '../../../modules/datastore/schema/models/Collection';
import { FileStorageService } from '../../../modules/storage/files/FileStorageService';
import { AppError } from '../../../kernel/errors/AppError';

export class CollectionController extends BaseController {
  constructor(
    private schemaService: SchemaService,
    private schemaInferenceService?: SchemaInferenceService,
    private fileStorageService?: FileStorageService
  ) {
    super();
  }

  private getSchema(req: any): SchemaService {
    return this.resolveTenantService(req, TOKENS.SchemaService, this.schemaService, 'schema');
  }

  private getFiles(req: any): FileStorageService | undefined {
    return this.resolveTenantService(req, TOKENS.FileStorageService, this.fileStorageService, 'files');
  }

  private getInference(req: any): SchemaInferenceService | undefined {
    const db = this.resolveTenantService<any>(req, TOKENS.DatabaseService, undefined, 'db');
    const schema = this.resolveTenantService<SchemaService | undefined>(req, TOKENS.SchemaService, undefined, 'schema');
    const realtime = this.resolveTenantService<any>(req, TOKENS.RealtimeService, undefined, 'realtime');
    if (db && schema) {
      return new SchemaInferenceService(db, schema, realtime);
    }
    return this.schemaInferenceService;
  }

  public async list(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const schema = this.getSchema(req);
    const collections = await schema.getAllCollections();
    this.ok(reply, {
      items: collections,
      totalItems: collections.length,
    });
  }

  public async getOne(
    req: FastifyRequest<{ Params: { collection: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const schema = this.getSchema(req);
    const col = await schema.getCollectionOrThrow(req.params.collection);
    this.ok(reply, col);
  }

  public async create(
    req: FastifyRequest<{ Body: CreateCollectionDto }>,
    reply: FastifyReply
  ): Promise<void> {
    const schema = this.getSchema(req);
    const col = await schema.runSerialized(() => schema.createCollection(req.body));
    this.ok(reply, col, 201);
  }

  private parseQueryBoolFlag(name: 'force' | 'cascade', val: unknown): boolean | undefined {
    if (val === undefined) return undefined;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const str = val.trim().toLowerCase();
      if (str === '' || str === 'false' || str === '0') return false;
      if (str === 'true' || str === '1') return true;
    }
    throw new AppError(`Invalid boolean value for query parameter '${name}'`, 400);
  }

  private parseBodyBoolFlag(name: 'force' | 'cascade', val: unknown): boolean | undefined {
    if (val === undefined) return undefined;
    if (typeof val === 'boolean') return val;
    throw new AppError(`Invalid value for '${name}': expected a boolean`, 400);
  }

  private getForceCascadeOptions(req: any): { force: boolean; cascade: boolean } {
    const queryForce = this.parseQueryBoolFlag('force', req?.query?.force);
    const bodyForce = this.parseBodyBoolFlag('force', req?.body?.force);
    const queryCascade = this.parseQueryBoolFlag('cascade', req?.query?.cascade);
    const bodyCascade = this.parseBodyBoolFlag('cascade', req?.body?.cascade);

    const force = queryForce !== undefined ? queryForce : (bodyForce ?? false);
    const cascade = queryCascade !== undefined ? queryCascade : (bodyCascade ?? false);
    if (cascade && !force) {
      throw new AppError("Query parameter 'cascade=true' requires 'force=true'", 400);
    }
    return { force, cascade };
  }

  public async update(
    req: FastifyRequest<{ Params: { collection: string }; Body: UpdateCollectionDto }>,
    reply: FastifyReply
  ): Promise<void> {
    const schema = this.getSchema(req);
    const { force, cascade } = this.getForceCascadeOptions(req);
    const col = await schema.runSerialized(() =>
      schema.updateCollection(req.params.collection, req.body, { force, cascade })
    );
    this.ok(reply, col);
  }

  public async delete(
    req: FastifyRequest<{ Params: { collection: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    if (req.params.collection.startsWith('_')) {
      throw new AppError('Cannot delete system collection', 400);
    }
    const schema = this.getSchema(req);
    const files = this.getFiles(req);
    const { force, cascade } = this.getForceCascadeOptions(req);

    await schema.deleteCollection(req.params.collection, {
      force,
      cascade,
      beforeDrop: async (col: CollectionModel) => {
        if (!files) return;
        try {
          await files.deleteCollectionFiles(col.id);
        } catch (err: any) {
          throw new AppError(
            `Failed to delete storage files for collection '${req.params.collection}': ${err.message}. Aborting deletion to prevent orphaned data.`,
            500
          );
        }
      },
    });
    this.noContent(reply);
  }

  public async inferSchema(
    req: FastifyRequest<{ Body: { data: any } }>,
    reply: FastifyReply
  ): Promise<void> {
    const inference = this.getInference(req);
    if (!inference) {
      throw new Error('SchemaInferenceService is not initialized');
    }
    const result = inference.inferSchema(req.body?.data);
    this.ok(reply, result);
  }

  public async importJson(
    req: FastifyRequest<{ Body: ImportJsonOptions }>,
    reply: FastifyReply
  ): Promise<void> {
    const inference = this.getInference(req);
    if (!inference) {
      throw new Error('SchemaInferenceService is not initialized');
    }
    const result = await inference.importJson(req.body);
    this.ok(reply, result, 201);
  }

  public async previewView(
    req: FastifyRequest<{ Body: { name?: string; viewQueries?: Partial<Record<ViewDialect, string>>; dialect?: ViewDialect; limit?: number } }>,
    reply: FastifyReply
  ): Promise<void> {
    const schema = this.getSchema(req);
    const result = await schema.runSerialized(() =>
      schema.previewViewQuery({
        name: req.body?.name,
        viewQueries: req.body?.viewQueries,
        dialect: req.body?.dialect,
        limit: req.body?.limit,
      })
    );
    this.ok(reply, result);
  }
}
