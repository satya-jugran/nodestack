import * as crypto from 'crypto';
import { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import { SchemaService } from '../../modules/datastore/schema/SchemaService';
import { FileStorageService } from '../../modules/storage/files/FileStorageService';
import { EventBus } from '../../kernel/events/EventBus';
import { RealtimeService } from '../../modules/messaging/realtime/RealtimeService';
import { FunctionService } from '../../modules/compute/functions/FunctionService';
import { FlowService } from '../../modules/workflows/flows/FlowService';
import type { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import { ConflictError, NotFoundError } from '../../kernel/errors/AppError';
import { generateId } from '../../kernel/id';
import { RecordValidator } from '../../modules/datastore/records/RecordValidator';
import { STARTER_TEMPLATES } from './definitions';
import {
  TemplateDefinition,
  TemplateSummary,
  ApplyTemplateOptions,
  ApplyTemplateResult,
  TemplateSeedContext,
  SeedRecordResult,
} from './types';

export class TemplateService {
  constructor(
    private db: DatabaseService,
    private schemaService: SchemaService,
    private fileStorageService: FileStorageService,
    private eventBus: EventBus,
    private realtimeService: RealtimeService,
    private functionService?: FunctionService,
    private flowService?: FlowService,
    private authzService?: AuthorizationService
  ) {}

  /**
   * Returns list of all available starter templates
   */
  public list(): TemplateSummary[] {
    return STARTER_TEMPLATES.map((t) => ({
      id: t.id,
      name: t.name,
      tagline: t.tagline,
      description: t.description,
      icon: t.icon,
      badge: t.badge,
      aliases: t.aliases,
      collections: t.collections.map((c) => c.name),
      functions: t.functions?.map((f) => f.name),
      flows: t.flows?.map((f) => f.name || f.displayName || '').filter(Boolean),
      stats: t.stats,
    }));
  }

  /**
   * Find a template by id or alias (case-insensitive)
   */
  public get(idOrAlias: string): TemplateDefinition | undefined {
    if (!idOrAlias) return undefined;
    const clean = idOrAlias.trim().toLowerCase().replace(/[\s_-]+/g, '');
    return STARTER_TEMPLATES.find((t) => {
      const matchId = t.id.toLowerCase().replace(/[\s_-]+/g, '') === clean;
      const matchAlias = t.aliases.some(
        (a) => a.toLowerCase().replace(/[\s_-]+/g, '') === clean
      );
      return matchId || matchAlias;
    });
  }

  /**
   * Find a template or throw NotFoundError
   */
  public getOrThrow(idOrAlias: string): TemplateDefinition {
    const template = this.get(idOrAlias);
    if (!template) {
      const available = STARTER_TEMPLATES.map((t) => t.id).join(', ');
      throw new NotFoundError(
        `Starter template '${idOrAlias}' not found. Available templates: ${available}`
      );
    }
    return template;
  }

  /**
   * Apply a starter template: creates collections, schemas, access rules, files, and seeded records
   */
  public async apply(
    idOrAlias: string,
    options: ApplyTemplateOptions = {}
  ): Promise<ApplyTemplateResult> {
    const startTime = Date.now();
    const template = this.getOrThrow(idOrAlias);

    return this.schemaService.runSerialized(async () => {
      const targetCollectionNames = template.collections.map((c) => c.name);

      // 1. Check existing collections
      const existingCollections = await Promise.all(
        targetCollectionNames.map((name) => this.schemaService.getCollection(name))
      );
      const allExist = existingCollections.every((c) => c !== undefined);

      if (allExist && !options.overwrite) {
        // Ensure functions & flows are also seeded if missing
        if (this.functionService && template.functions) {
          for (const fn of template.functions) {
            try {
              if (!(await this.functionService.getFunctionByName(fn.name))) {
                await this.functionService.createFunction(fn);
              }
            } catch {}
          }
        }
        if (this.flowService && template.flows) {
          for (const flow of template.flows) {
            try {
              const flowLookup = flow.name || flow.displayName || '';
              if (!flowLookup || !(await this.flowService.getFlowByName(flowLookup))) {
                await this.flowService.createFlow(flow);
              }
            } catch {}
          }
        }
        if (this.authzService && template.access) {
          for (const seed of template.access) {
            try {
              await this.authzService.ensureSystemResourceAccess(seed);
            } catch {}
          }
        }
        if (this.authzService && template.roles) {
          for (const roleDto of template.roles) {
            try {
              if (!(await this.authzService.getRole(roleDto.name))) {
                await this.authzService.createRole(roleDto);
              }
            } catch {}
          }
        }
        return {
          success: true,
          skipped: true,
          template: template.id,
          templateName: template.name,
          collections: targetCollectionNames,
          totalRecords: 0,
          totalImages: 0,
          durationMs: Date.now() - startTime,
          message: `Template '${template.name}' is already applied. Use overwrite option to re-create.`,
        };
      }

      // 2. If overwrite is requested, check for external view dependents first, then drop template-owned collections leaf-first
      if (options.overwrite) {
        const templateNames = new Set(template.collections.map((c) => c.name.toLowerCase()));
        const existingCols = [];
        for (const colDef of [...template.collections].reverse()) {
          const existing = await this.schemaService.getCollection(colDef.name);
          if (existing) {
            existingCols.push(existing);
          }
        }

        // Abort before deleting any files/tables if a user-created view depends on a template collection
        for (const existing of existingCols) {
          const dependents = await this.schemaService.findDependentViews(existing.name);
          const externalDeps = dependents.filter((d) => !templateNames.has(d.name.toLowerCase()));
          if (externalDeps.length > 0) {
            const depNames = externalDeps.map((d) => d.name);
            throw new ConflictError(
              `Cannot overwrite template '${template.name}' because external view(s) depend on '${existing.name}': ${depNames.join(', ')}. Delete or update those views first.`,
              {
                code: 'VIEW_DEPENDENCY_CONFLICT',
                operation: 'delete',
                target: existing.name,
                dependentViews: depNames,
                requiresForce: true,
                supportsCascade: false,
              }
            );
          }
        }

        // Drop only template-owned collections in dependency leaf-first order (without cascading external views)
        const deleteTemplateCollection = async (colName: string) => {
          await this.schemaService.deleteCollection(colName, {
            beforeDrop: async (target) => {
              try {
                await this.fileStorageService.deleteRecordFiles(target.id, '');
              } catch {}
            },
          });
        };

        const remaining = [...existingCols];
        while (remaining.length > 0) {
          const remainingNames = new Set(remaining.map((c) => c.name.toLowerCase()));
          let droppedIndex = -1;

          for (let i = 0; i < remaining.length; i++) {
            const candidate = remaining[i];
            const dependents = await this.schemaService.findDependentViews(candidate.name);
            const hasRemainingTemplateDep = dependents.some((d) =>
              remainingNames.has(d.name.toLowerCase())
            );
            if (!hasRemainingTemplateDep) {
              await deleteTemplateCollection(candidate.name);
              droppedIndex = i;
              break;
            }
          }

          if (droppedIndex === -1) {
            // Fallback if a circular reference prevents finding a leaf; preserve ConflictError if thrown
            const candidate = remaining.shift()!;
            await deleteTemplateCollection(candidate.name);
          } else {
            remaining.splice(droppedIndex, 1);
          }
        }
      }

      // 3. Create base/auth collections first and build collectionIdMap
      const collectionIdMap = new Map<string, string>();
      const nonViewCollections = template.collections.filter((c) => c.dto.type !== 'view');
      const viewCollections = template.collections.filter((c) => c.dto.type === 'view');

      for (const colDef of nonViewCollections) {
        let col = await this.schemaService.getCollection(colDef.name);

        if (!col) {
          // Clone DTO
          const dto = {
            ...colDef.dto,
            schema: (colDef.dto.schema || []).map((f) => {
              const fieldCopy = { ...f, options: { ...f.options } };
              // If field references a relation, resolve actual ID if available
              if (
                fieldCopy.type === 'relation' &&
                fieldCopy.options?.collectionId &&
                collectionIdMap.has(fieldCopy.options.collectionId)
              ) {
                fieldCopy.options.collectionId = collectionIdMap.get(
                  fieldCopy.options.collectionId
                )!;
              }
              return fieldCopy;
            }),
          };

          col = await this.schemaService.createCollection(dto);
        }

        collectionIdMap.set(colDef.name, col.id);
        collectionIdMap.set(col.id, col.id);
      }

      // 4. Seed records & files
      const seededRecordsMap = new Map<string, Array<Record<string, any>>>();
      const seedContext: TemplateSeedContext = {
        collectionIdMap,
        seededRecordsMap,
      };

      let totalRecords = 0;
      let totalImages = 0;

      for (const colDef of nonViewCollections) {
        const col = await this.schemaService.getCollectionOrThrow(colDef.name);
        if (col.type === 'view') {
          continue;
        }
        const qTable = this.db.dialect.quoteIdentifier(col.name);

        // Check if table already has rows (skip seeding this collection if not overwriting)
        const existingCountRow = await this.db.get<{ count: number }>(
          `SELECT COUNT(*) as count FROM ${qTable}`
        );
        if (existingCountRow && existingCountRow.count > 0 && !options.overwrite) {
          const existingRows = await this.db.all<any>(this.db.dialect.paginate(`SELECT * FROM ${qTable}`, 200, 0));
          seededRecordsMap.set(col.name, existingRows);
          continue;
        }

        const seedData = await colDef.seed(seedContext);
        const preparedRows: Array<Record<string, any>> = [];

        for (let i = 0; i < seedData.length; i++) {
          const item = seedData[i];
          let record: Record<string, any>;
          let files: Array<{ fieldName: string; filename: string; buffer: Buffer; mimeType: string }> = [];

          if ('record' in item) {
            record = { ...(item as SeedRecordResult).record };
            files = (item as SeedRecordResult).files || [];
          } else {
            record = { ...(item as Record<string, any>) };
          }

          const safeId = RecordValidator.validateRecordId(record.id);
          record.id = safeId || generateId('rec');

          const now = new Date(Date.now() - (seedData.length - i) * 60000).toISOString();
          if (!record.created) record.created = now;
          if (!record.updated) record.updated = now;

          // Process file assets
          for (const file of files) {
            try {
              const saved = await this.fileStorageService.saveFile(
                col.id,
                record.id,
                file.filename,
                file.buffer,
                file.mimeType
              );
              record[file.fieldName] = saved.filename;
              totalImages++;
            } catch (err: any) {
              console.warn(
                `[TemplateService] Could not save file '${file.filename}' for '${col.name}.${record.id}':`,
                err?.message
              );
            }
          }

          preparedRows.push(record);
        }

        // Database transaction insert
        if (preparedRows.length > 0) {
          const columnSet = new Set<string>();
          for (const row of preparedRows) {
            for (const key of Object.keys(row)) {
              columnSet.add(key);
            }
          }
          const columns = Array.from(columnSet);
          const placeholders = columns.map(() => '?').join(', ');
          const insertSql = `INSERT INTO ${qTable} (${columns
            .map((c) => this.db.dialect.quoteIdentifier(c))
            .join(', ')}) VALUES (${placeholders})`;

          await this.db.transaction(async (tx) => {
            const insertStmt = tx.prepare(insertSql);
            for (const row of preparedRows) {
              const values = columns.map((colName) =>
                row[colName] !== undefined ? row[colName] : null
              );
              await insertStmt.run(...values);
            }
          });

          // Trigger events & SSE broadcast
          for (const rec of preparedRows) {
            this.eventBus.triggerRecordAfterCreate(col.name, rec).catch(() => {});
            this.realtimeService.broadcast('create', col.name, rec);
          }

          totalRecords += preparedRows.length;
          seededRecordsMap.set(col.name, preparedRows);
        }
      }

      // 4b. Create SQL view collections after base tables are seeded
      for (const colDef of viewCollections) {
        let col = await this.schemaService.getCollection(colDef.name);
        if (!col) {
          const isViewWithoutOverrides = !colDef.dto.schema || colDef.dto.schema.length === 0;
          const dto = {
            ...colDef.dto,
            schema: isViewWithoutOverrides ? undefined : colDef.dto.schema,
          };
          col = await this.schemaService.createCollection(dto);
        }
        collectionIdMap.set(colDef.name, col.id);
        collectionIdMap.set(col.id, col.id);
      }

      // 5. Seed Functions (Lambdas)
      let totalFunctions = 0;
      if (this.functionService && template.functions && template.functions.length > 0) {
        for (const fnDto of template.functions) {
          try {
            const existing = await this.functionService.getFunctionByName(fnDto.name);
            if (!existing) {
              await this.functionService.createFunction(fnDto);
              totalFunctions++;
            } else if (options.overwrite) {
              await this.functionService.updateFunction(existing.id, fnDto);
              totalFunctions++;
            }
          } catch (err: any) {
            console.warn(`[TemplateService] Could not register function '${fnDto.name}':`, err?.message);
          }
        }
      }

      // 6. Seed Flows
      let totalFlows = 0;
      if (this.flowService && template.flows && template.flows.length > 0) {
        for (const flowDto of template.flows) {
          try {
            const flowLookup = flowDto.name || flowDto.displayName || '';
            const existing = flowLookup ? await this.flowService.getFlowByName(flowLookup) : null;
            if (!existing) {
              await this.flowService.createFlow(flowDto);
              totalFlows++;
            } else if (options.overwrite) {
              await this.flowService.updateFlow(existing.id, flowDto);
              totalFlows++;
            }
          } catch (err: any) {
            console.warn(`[TemplateService] Could not register flow '${flowDto.name || flowDto.displayName}':`, err?.message);
          }
        }
      }

      // 7. Seed Resource Access Switchboard (if declared by template)
      if (this.authzService && template.access && template.access.length > 0) {
        for (const seed of template.access) {
          try {
            await this.authzService.ensureSystemResourceAccess(seed, {
              syncIfChanged: Boolean(options.overwrite),
            });
          } catch (err: any) {
            console.warn(
              `[TemplateService] Could not register access for '${seed.resourceType}:${seed.resourceName}':`,
              err?.message
            );
          }
        }
      }

      // 8. Seed Local IAM Roles (if declared by template)
      if (this.authzService && template.roles && template.roles.length > 0) {
        for (const roleDto of template.roles) {
          try {
            const existing = await this.authzService.getRole(roleDto.name);
            if (!existing) {
              await this.authzService.createRole(roleDto);
            } else if (options.overwrite) {
              await this.authzService.updateRole(existing.id, {
                description: roleDto.description,
                permissions: roleDto.permissions,
              });
            }
          } catch (err: any) {
            console.warn(
              `[TemplateService] Could not register role '${roleDto.name}':`,
              err?.message
            );
          }
        }
      }

      const durationMs = Date.now() - startTime;

      return {
        success: true,
        skipped: false,
        template: template.id,
        templateName: template.name,
        collections: targetCollectionNames,
        totalRecords,
        totalImages,
        totalFunctions,
        totalFlows,
        durationMs,
        message: `Template '${template.name}' applied successfully (${targetCollectionNames.length} collections, ${totalRecords} records, ${totalImages} images in ${durationMs}ms)`,
      };
    });
  }
}
