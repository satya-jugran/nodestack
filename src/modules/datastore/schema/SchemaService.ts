import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseService } from '../database/DatabaseService';
import type {
  CollectionModel,
  CreateCollectionDto,
  UpdateCollectionDto,
  ViewDialect,
} from './models/Collection';
import type { SchemaField } from './models/Field';
import { AppError, ConflictError, ForbiddenError } from '../../../kernel/errors/AppError';
import { generateId } from '../../../kernel/id';
import { validateCollectionName as validateCanonicalCollectionName } from '../../../kernel/resourceId';
import type { FtsService } from '../records/FtsService';
import { BackupJournalManager } from '../../backups/BackupJournalManager';
import { TableCatalog } from '../../backups/TableCatalog';
import { ViewSchemaInferrer } from './ViewSchemaInferrer';
import { CollectionRepository } from '../CollectionRepository';
import { SchemaDdlExecutor } from '../SchemaDdlExecutor';
import {
  ViewCollectionManager,
  type ViewPreviewResult,
} from '../ViewCollectionManager';

export interface CollectionPolicyLifecycleHooks {
  onCollectionDeleted?: (name: string) => Promise<void>;
  onCollectionRenamed?: (oldName: string, newName: string) => Promise<void>;
  onCollectionRlsChanged?: (name: string, rlsEnabled: boolean) => Promise<void>;
}

/**
 * Serialized Datastore Schema facade composing `CollectionRepository`,
 * `SchemaDdlExecutor`, and `ViewCollectionManager`.
 */
export class SchemaService {
  private schemaMutationQueue: Promise<void> = Promise.resolve();
  private readonly serializedStorage = new AsyncLocalStorage<boolean>();
  private pendingSerializedOps = 0;
  private policyHooks?: CollectionPolicyLifecycleHooks;
  private readonly isProduction?: () => boolean;
  private readonly repo: CollectionRepository;
  private readonly ddl: SchemaDdlExecutor;
  private readonly views: ViewCollectionManager;

  constructor(
    private readonly db: DatabaseService,
    private ftsService?: FtsService,
    appName = 'default',
    options?: {
      isProduction?: () => boolean;
      policyLifecycleHooks?: CollectionPolicyLifecycleHooks;
    }
  ) {
    this.isProduction = options?.isProduction;
    this.policyHooks = options?.policyLifecycleHooks;
    this.repo = new CollectionRepository(db, appName);
    this.ddl = new SchemaDdlExecutor(db);
    this.views = new ViewCollectionManager(db, this.repo, this.ddl);
  }

  public setPolicyLifecycleHooks(hooks: CollectionPolicyLifecycleHooks): void {
    this.policyHooks = hooks;
  }

  public setFtsService(ftsService: FtsService): void {
    this.ftsService = ftsService;
  }

  public runSerialized<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.serializedStorage.getStore()) {
      return Promise.resolve().then(fn);
    }
    this.pendingSerializedOps++;
    const run = this.schemaMutationQueue.then(
      () => this.serializedStorage.run(true, fn),
      () => this.serializedStorage.run(true, fn)
    );
    const release = () => {
      this.pendingSerializedOps = Math.max(0, this.pendingSerializedOps - 1);
    };
    this.schemaMutationQueue = run.then(release, release);
    return run;
  }

  public async getAllCollections(): Promise<CollectionModel[]> {
    return this.repo.getAll();
  }

  public async getCollection(nameOrId: string): Promise<CollectionModel | undefined> {
    return this.repo.getByNameOrId(nameOrId);
  }

  public async getCollectionOrThrow(nameOrId: string): Promise<CollectionModel> {
    return this.repo.getOrThrow(nameOrId);
  }

  public static sortViewsTopologically<T extends { name: string; type?: string; options?: any }>(
    views: T[],
    dialectName?: string
  ): T[] {
    return ViewCollectionManager.sortViewsTopologically(views, dialectName);
  }

  public validateSchemaFields(schema: SchemaField[]): void {
    this.ddl.validateSchemaFields(schema);
  }

  public async createCollection(dto: CreateCollectionDto): Promise<CollectionModel> {
    return this.runSerialized(async () => {
      const params = this.prepareCreateParams(dto);
      if (await this.getCollection(params.cleanName)) {
        throw new ConflictError(`Collection with name '${params.cleanName}' already exists`);
      }

      return this.db.transaction(async (tx) => {
        const activeDriver = tx || this.db.getDriver();
        let finalSchema = params.schema;
        if (params.type === 'view') {
          const existingCols = await this.getAllCollections();
          const authCols = this.views.getAuthCollectionNames(existingCols);
          const viewSql = this.views.validateViewQueriesForOptions(
            params.options,
            this.db.dialect?.name,
            params.cleanName,
            authCols
          );
          await this.ddl.recreateSqlView(params.cleanName, params.cleanName, viewSql, {
            inTransaction: true,
          });
          finalSchema = await ViewSchemaInferrer.infer({
            db: this.db,
            viewName: params.cleanName,
            selectSql: viewSql,
            existingCollections: existingCols,
            overrides: dto.schema,
          });
        } else {
          await this.ddl.createSqlTable(params.cleanName, params.schema);
        }

        const created = await this.repo.insert({
          id: params.id,
          name: params.cleanName,
          displayName: params.displayName,
          type: params.type,
          system: params.isSystem,
          schema: finalSchema,
          indexes: params.indexes,
          rlsEnabled: params.effectiveRlsEnabled,
          options: params.options,
          now: params.now,
        });

        if (params.type === 'view') {
          await BackupJournalManager.recordDdl(
            activeDriver,
            created.name,
            'create_view',
            {
              id: created.id,
              displayName: created.displayName,
              rlsEnabled: created.rlsEnabled,
              schema: created.schema,
              options: created.options,
            },
            true
          );
        } else {
          await BackupJournalManager.installTriggersForTable(activeDriver, created.name, false, true);
          await BackupJournalManager.recordDdl(
            activeDriver,
            created.name,
            'create_collection',
            {
              id: created.id,
              displayName: created.displayName,
              type: 'base',
              system: created.system,
              pk: TableCatalog.getPrimaryKeys(created.name),
              rlsEnabled: created.rlsEnabled,
              schema: created.schema,
              indexes: created.indexes,
              options: created.options,
            },
            true
          );
        }

        if (this.ftsService && params.type !== 'view') {
          await this.ftsService.syncCollection(created);
        }
        return created;
      });
    });
  }

  public async registerSystemCollection(dto: CreateCollectionDto): Promise<CollectionModel> {
    return this.runSerialized(async () => {
      const cleanName = validateCanonicalCollectionName(dto.name, true);
      const existing = await this.getCollection(cleanName);

      if (existing) {
        if (!existing.system) {
          throw new ConflictError(
            `Cannot register system collection '${cleanName}': a non-system collection with this name already exists.`
          );
        }
        const currentSchema = existing.schema || [];
        const currentNames = new Set(currentSchema.map((f) => f.name.toLowerCase()));
        const fieldsToAdd = (dto.schema || [])
          .filter((f) => !currentNames.has(f.name.toLowerCase()))
          .map((f) => ({ ...f, id: f.id || generateId('fld') }));

        if (fieldsToAdd.length > 0) {
          return await this.updateCollection(
            existing.id,
            {
              schema: [...currentSchema, ...fieldsToAdd],
            },
            { allowSystemSchemaMutation: true }
          );
        }
        return existing;
      }

      return await this.createCollection({
        rlsEnabled: false,
        ...dto,
        name: cleanName,
        system: true,
      });
    });
  }

  public async findDependentViews(nameOrId: string): Promise<CollectionModel[]> {
    const col = await this.getCollectionOrThrow(nameOrId);
    const allCols = await this.getAllCollections();
    return this.views.computeDependentViews(allCols, col.name);
  }

  public async assertNoViewDependents(
    nameOrId: string,
    operation: 'delete' | 'rename' | 'modify',
    options?: { force?: boolean; cascade?: boolean }
  ): Promise<void> {
    const force = this.resolveStrictBooleanFlag('force', options?.force);
    const cascade = this.resolveStrictBooleanFlag('cascade', options?.cascade);
    this.validateForceAndCascade(force, cascade);
    const col = await this.getCollectionOrThrow(nameOrId);
    if (force && !(operation === 'delete' && !cascade && this.db.dialect?.name === 'postgres')) {
      return;
    }
    const dependents = this.views.computeDependentViews(await this.getAllCollections(), col.name);
    if (dependents.length > 0) {
      if (!force) {
        throw this.views.buildViewDependencyConflict(col.name, operation, dependents);
      }
      throw this.views.buildPostgresCascadeRequiredConflict(col.name, 'delete', dependents);
    }
  }

  public async updateCollection(
    nameOrId: string,
    dto: UpdateCollectionDto,
    options?: { force?: boolean; cascade?: boolean; allowSystemSchemaMutation?: boolean }
  ): Promise<CollectionModel> {
    return this.runSerialized(async () => {
      const force = this.resolveStrictBooleanFlag('force', options?.force, dto.force);
      const cascade = this.resolveStrictBooleanFlag('cascade', options?.cascade, dto.cascade);
      this.validateForceAndCascade(force, cascade);

      const current = await this.getCollectionOrThrow(nameOrId);
      let targetName = current.name;
      const now = new Date().toISOString();

      const cleanNewName = this.resolveRenameTargetName(current, dto.name);
      this.assertSystemCollectionUpdateAllowed(
        current,
        dto,
        Boolean(options?.allowSystemSchemaMutation)
      );
      if (cleanNewName) {
        const existing = await this.getCollection(cleanNewName);
        if (existing && existing.id !== current.id) {
          throw new ConflictError(`Collection '${cleanNewName}' already exists`);
        }
      }

      const plan = this.views.resolveUpdateDependencyPlan(
        current,
        dto,
        cleanNewName,
        await this.getAllCollections(),
        force,
        cascade
      );

      let newSchema = dto.schema !== undefined ? dto.schema : current.schema;
      if (dto.schema && current.type !== 'view') {
        this.ddl.validateSchemaFields(dto.schema);
      }

      const rlsEnabled = dto.rlsEnabled !== undefined ? Boolean(dto.rlsEnabled) : current.rlsEnabled;
      const optionsVal = dto.options !== undefined ? dto.options : current.options;
      const indexes = dto.indexes !== undefined ? dto.indexes : current.indexes;
      if (current.type === 'view' && Array.isArray(indexes) && indexes.length > 0) {
        throw new AppError('View collections cannot define physical indexes', 400);
      }

      return this.db.transaction(async (tx) => {
        const activeDriver = tx || this.db.getDriver();
        if (plan.shouldRefreshDependents && plan.refreshableDependents.length > 0) {
          for (const dep of [...plan.refreshableDependents].reverse()) {
            await this.ddl.dropView(dep.name);
          }
        }

        if (current.type === 'view') {
          if (cleanNewName && cleanNewName !== current.name) targetName = cleanNewName;
          const allCols = await this.getAllCollections();
          const viewSql = this.views.validateViewQueriesForOptions(
            optionsVal,
            this.db.dialect?.name,
            cleanNewName || current.name,
            this.views.getAuthCollectionNames(allCols)
          );
          await this.ddl.recreateSqlView(
            current.name,
            targetName,
            viewSql,
            {
              inTransaction: true,
              dependents: plan.dependents,
              allowDropOnIncompatibleReplace: !(plan.dependents.length > 0 && !cascade),
              skipReplaceIfRenameOnly: plan.isRename && !plan.isViewQueryEdit,
            },
            (t, op, deps, reason) =>
              this.views.buildPostgresCascadeRequiredConflict(t, op, deps, reason)
          );
          newSchema = await ViewSchemaInferrer.infer({
            db: this.db,
            viewName: targetName,
            selectSql: viewSql,
            existingCollections: allCols.filter((c) => c.id !== current.id),
            overrides: dto.schema !== undefined ? dto.schema : current.schema,
            ignoreMissingOverrides: dto.schema === undefined,
          });
        } else {
          if (cleanNewName && cleanNewName !== current.name) {
            if (this.ftsService) await this.ftsService.dropCollectionFts(current.name);
            await BackupJournalManager.dropTriggersForTable(activeDriver, current.name, true);
            await this.ddl.renameTable(current.name, cleanNewName);
            targetName = cleanNewName;
          }
          if (dto.schema) {
            await this.ddl.syncTableColumns(targetName, current.schema, newSchema);
          }
          if ((cleanNewName && cleanNewName !== current.name) || dto.schema) {
            await BackupJournalManager.installTriggersForTable(activeDriver, targetName, false, true);
          }
        }

        const nextDisplayName =
          dto.displayName !== undefined
            ? String(dto.displayName || '').trim() || targetName
            : current.displayName === current.name && targetName !== current.name
              ? targetName
              : current.displayName;

        const updated = await this.repo.updateRow({
          id: current.id,
          name: targetName,
          displayName: nextDisplayName,
          schema: newSchema,
          indexes,
          rlsEnabled,
          options: optionsVal,
          now,
        });

        if (updated.type === 'view') {
          await BackupJournalManager.recordDdl(
            activeDriver,
            updated.name,
            'update_view',
            {
              oldName: current.name,
              newName: updated.name,
              id: updated.id,
              displayName: updated.displayName,
              rlsEnabled: updated.rlsEnabled,
              schema: updated.schema,
              options: updated.options,
            },
            true
          );
        } else {
          const ddlAction = targetName !== current.name ? 'rename_collection' : 'update_collection';
          await BackupJournalManager.recordDdl(
            activeDriver,
            updated.name,
            ddlAction,
            {
              oldName: current.name,
              newName: targetName,
              id: updated.id,
              displayName: updated.displayName,
              type: 'base',
              system: updated.system,
              pk: TableCatalog.getPrimaryKeys(targetName),
              rlsEnabled: updated.rlsEnabled,
              schema: updated.schema,
              indexes: updated.indexes,
              options: updated.options,
            },
            true
          );
        }

        if (targetName !== current.name) {
          await this.policyHooks?.onCollectionRenamed?.(current.name, targetName);
        }
        if (Boolean(rlsEnabled) !== Boolean(current.rlsEnabled)) {
          await this.policyHooks?.onCollectionRlsChanged?.(targetName, Boolean(rlsEnabled));
        }
        if (this.ftsService && updated.type !== 'view') {
          await this.ftsService.syncCollection(updated);
        }

        if (plan.shouldRefreshDependents && plan.refreshableDependents.length > 0) {
          await this.views.replayDependentViews(
            plan.refreshableDependents,
            current.name,
            targetName,
            plan.isRename,
            now,
            { deleteIncompatible: plan.deleteIncompatible }
          );
        } else if (
          this.db.dialect?.name === 'postgres' &&
          plan.isRename &&
          plan.dependents.length > 0 &&
          force &&
          !cascade
        ) {
          await this.views.syncPostgresDependentViewQueriesOnRename(
            plan.dependents,
            current.name,
            targetName,
            now
          );
        }

        return updated;
      });
    });
  }

  public async deleteCollection(
    nameOrId: string,
    options?: {
      force?: boolean;
      cascade?: boolean;
      beforeDrop?: (col: CollectionModel, dependents: CollectionModel[]) => Promise<void> | void;
    }
  ): Promise<void> {
    return this.runSerialized(async () => {
      if (nameOrId.startsWith('_')) {
        throw new AppError('Cannot delete system collection', 400);
      }
      const force = this.resolveStrictBooleanFlag('force', options?.force);
      const cascade = this.resolveStrictBooleanFlag('cascade', options?.cascade);
      this.validateForceAndCascade(force, cascade);

      const current = await this.getCollectionOrThrow(nameOrId);
      if (current.system) {
        throw new AppError('Cannot delete system collection', 400);
      }
      const dependents = this.views.computeDependentViews(
        await this.getAllCollections(),
        current.name
      );
      this.views.assertDeletableDependents(current, dependents, force, cascade);

      if (options?.beforeDrop) {
        await options.beforeDrop(current, dependents);
      }

      await this.db.transaction(async (tx) => {
        const activeDriver = tx || this.db.getDriver();
        if (dependents.length > 0 && force && cascade) {
          for (const dep of [...dependents].reverse()) {
            await this.ddl.dropView(dep.name);
            await this.repo.deleteRow(dep.id);
            await BackupJournalManager.recordDdl(
              activeDriver,
              dep.name,
              'delete_view',
              {
                name: dep.name,
                cascade: true,
              },
              true
            );
            await this.policyHooks?.onCollectionDeleted?.(dep.name);
          }
        }
        if (this.ftsService && current.type !== 'view') {
          await this.ftsService.dropCollectionFts(current.name);
        }
        if (current.type !== 'view') {
          await BackupJournalManager.dropTriggersForTable(activeDriver, current.name, true);
        }
        try {
          if (current.type === 'view') {
            await this.ddl.dropView(current.name, cascade);
          } else {
            await this.ddl.dropTable(current.name, cascade);
          }
        } catch (err: any) {
          if (this.db.dialect?.name === 'postgres' && err?.code === '2BP01') {
            throw this.views.buildPostgresCascadeRequiredConflict(
              current.name,
              'delete',
              dependents
            );
          }
          throw err;
        }
        await this.repo.deleteRow(current.id);
        await BackupJournalManager.recordDdl(
          activeDriver,
          current.name,
          current.type === 'view' ? 'delete_view' : 'delete_collection',
          { name: current.name, cascade },
          true
        );
        await this.policyHooks?.onCollectionDeleted?.(current.name);
      });
    });
  }

  public async previewViewQuery(params: {
    name?: string;
    viewQueries?: Partial<Record<ViewDialect, string>>;
    dialect?: ViewDialect;
    limit?: number;
  }): Promise<ViewPreviewResult> {
    return this.runSerialized(() => this.views.previewViewQuery(params));
  }

  private prepareCreateParams(dto: CreateCollectionDto) {
    const isSystem = Boolean(dto.system);
    const cleanName = validateCanonicalCollectionName(dto.name, isSystem);

    if (dto.id !== undefined && dto.id !== null && String(dto.id).trim() !== '') {
      if (!/^[a-zA-Z0-9_-]+$/.test(String(dto.id).trim())) {
        throw new AppError(
          'Collection ID must only contain alphanumeric characters, underscores, and hyphens',
          400
        );
      }
    }

    const rawType = dto.type || 'base';
    if ((rawType as string) === 'auth') {
      throw new AppError(
        "Collection type 'auth' has been removed. Users are managed via the unified IAM '_users' system table and /api/auth/* endpoints.",
        400
      );
    }
    if (rawType !== 'base' && rawType !== 'view') {
      throw new AppError(
        `Invalid collection type '${String(rawType)}'. Supported types are 'base' and 'view'.`,
        400
      );
    }

    const indexes = dto.indexes || [];
    if (rawType === 'view') {
      if (indexes.length > 0) {
        throw new AppError('View collections cannot define physical indexes', 400);
      }
    } else if (dto.schema && Array.isArray(dto.schema)) {
      this.ddl.validateSchemaFields(dto.schema);
    }

    const displayName =
      dto.displayName !== undefined && dto.displayName !== null && String(dto.displayName).trim() !== ''
        ? String(dto.displayName).trim()
        : cleanName;

    return {
      isSystem,
      cleanName,
      displayName,
      id: (dto.id && String(dto.id).trim()) || generateId('col'),
      now: new Date().toISOString(),
      type: rawType as 'base' | 'view',
      indexes,
      options: dto.options || {},
      schema: (dto.schema || []).map((f) => ({ ...f, id: f.id || generateId('fld') })),
      effectiveRlsEnabled: Boolean(dto.rlsEnabled),
    };
  }

  private normalizeSchemaForComparison(schema?: any[]): string {
    return JSON.stringify(
      (schema || []).map((f) => ({
        name: String(f?.name ?? ''),
        type: String(f?.type ?? ''),
        required: Boolean(f?.required),
        unique: Boolean(f?.unique),
        adminOnly: Boolean(f?.adminOnly),
        isPII: typeof f?.isPII === 'boolean' ? f.isPII : undefined,
        defaultValue: f?.defaultValue === undefined ? null : f.defaultValue,
        options: f?.options && typeof f.options === 'object' ? f.options : {},
      }))
    );
  }

  private assertSystemCollectionUpdateAllowed(
    current: CollectionModel,
    dto: UpdateCollectionDto,
    allowSystemSchemaMutation: boolean
  ): void {
    if (!current.system || allowSystemSchemaMutation) return;

    if (dto.schema !== undefined) {
      const currentNorm = this.normalizeSchemaForComparison(current.schema);
      const nextNorm = this.normalizeSchemaForComparison(dto.schema);
      if (nextNorm !== currentNorm) {
        throw new AppError(
          `Cannot modify schema of system collection '${current.name}'`,
          400
        );
      }
    }

    if (dto.displayName !== undefined) {
      const nextDisplayName = String(dto.displayName || '').trim() || current.name;
      const currentDisplayName = String(current.displayName || '').trim() || current.name;
      if (nextDisplayName !== currentDisplayName) {
        throw new AppError(
          `Cannot modify display name of system collection '${current.name}'`,
          400
        );
      }
    }

    if (dto.indexes !== undefined) {
      if (JSON.stringify(dto.indexes || []) !== JSON.stringify(current.indexes || [])) {
        throw new AppError(
          `Cannot modify indexes of system collection '${current.name}'`,
          400
        );
      }
    }

    if (dto.options !== undefined) {
      if (JSON.stringify(dto.options || {}) !== JSON.stringify(current.options || {})) {
        throw new AppError(
          `Cannot modify options of system collection '${current.name}'`,
          400
        );
      }
    }
  }

  private resolveRenameTargetName(current: CollectionModel, rawName: unknown): string | undefined {
    if (rawName === undefined) return undefined;
    if (typeof rawName !== 'string') {
      throw new AppError(
        'Collection name must only contain alphanumeric characters and underscores',
        400
      );
    }
    const normalizedName = rawName.trim().toLowerCase();
    if (normalizedName === current.name) return undefined;
    if (current.system) throw new AppError('Cannot rename system collections', 400);
    if (this.isProduction?.()) {
      throw new ForbiddenError(
        `Cannot rename collection '${current.name}' while the application is in production mode. Update displayName or switch the application to development mode.`,
        { code: 'PRODUCTION_IMMUTABLE' }
      );
    }
    return validateCanonicalCollectionName(normalizedName, false);
  }

  private resolveStrictBooleanFlag(
    name: 'force' | 'cascade',
    primary?: unknown,
    fallback?: unknown
  ): boolean {
    if (primary !== undefined && typeof primary !== 'boolean') {
      throw new AppError(`Invalid value for '${name}': expected a boolean`, 400);
    }
    if (fallback !== undefined && typeof fallback !== 'boolean') {
      throw new AppError(`Invalid value for '${name}': expected a boolean`, 400);
    }
    const effective = primary !== undefined ? primary : fallback;
    return effective === true;
  }

  private validateForceAndCascade(force?: boolean, cascade?: boolean): void {
    if (cascade && !force) {
      throw new AppError("Option 'cascade=true' requires 'force=true'", 400);
    }
  }
}
