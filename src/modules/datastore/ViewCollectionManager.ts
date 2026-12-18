import * as crypto from 'node:crypto';
import type { DatabaseService } from '../../database/DatabaseService';
import type {
  CollectionModel,
  CollectionOptions,
  UpdateCollectionDto,
  ViewDialect,
} from '../../schema/models/Collection';
import type { SchemaField } from '../../schema/models/Field';
import { AppError, ConflictError } from '../../core/errors/AppError';
import { ViewQueryValidator } from '../../schema/ViewQueryValidator';
import { ViewSchemaDiff, ViewSchemaInferrer } from '../../schema/ViewSchemaInferrer';
import { CollectionRepository } from './CollectionRepository';
import type { SchemaDdlExecutor } from './SchemaDdlExecutor';

class PreviewRollbackSignal<T> extends Error {
  constructor(public readonly result: T) {
    super('Preview transaction rollback');
  }
}

export interface ViewPreviewResult {
  valid: boolean;
  staticOnly?: boolean;
  activeDialect: string;
  error?: string;
  schema: SchemaField[];
  rows: Array<Record<string, any>>;
  schemaDiff?: ViewSchemaDiff;
  ruleWarnings?: string[];
}

export interface UpdateDependencyPlan {
  isRename: boolean;
  isViewQueryEdit: boolean;
  depOperation: 'rename' | 'modify' | null;
  dependents: CollectionModel[];
  shouldRefreshDependents: boolean;
  refreshableDependents: CollectionModel[];
  deleteIncompatible: boolean;
}

const PG_INCOMPAT_CODES = new Set([
  '42703', '42P01', '42883', '42804', '42P10', '42P16', '42702', '42601',
]);
const MSSQL_INCOMPAT_NUMBERS = new Set([102, 156, 207, 208, 209, 241, 245, 4511, 8114]);

/**
 * Manages SQL view query validation, previewing, topological dependency graphs (Kahn's algorithm),
 * cascade replaying, and PostgreSQL rename query synchronization.
 */
export class ViewCollectionManager {
  constructor(
    private readonly db: DatabaseService,
    private readonly repo: CollectionRepository,
    private readonly ddl: SchemaDdlExecutor
  ) {}

  public getAuthCollectionNames(_collections?: CollectionModel[]): Set<string> {
    return new Set<string>(['_users']);
  }

  public validateViewQueriesForOptions(
    options: CollectionOptions,
    activeDialectName: string,
    viewName: string,
    authCols?: Set<string>
  ): string {
    const activeQuery = ViewQueryValidator.resolveViewQuery(options, activeDialectName);
    const validatedActive = ViewQueryValidator.validate(activeQuery, activeDialectName, viewName, authCols);

    const viewQueries = options?.viewQueries;
    if (viewQueries && typeof viewQueries === 'object') {
      for (const d of ['sqlite', 'postgres', 'mssql'] as ViewDialect[]) {
        if (d === activeDialectName) continue;
        const sql = viewQueries[d];
        if (typeof sql === 'string' && sql.trim()) {
          ViewQueryValidator.validate(sql, d, viewName, authCols);
        }
      }
    }
    return validatedActive;
  }

  public async previewViewQuery(params: {
    name?: string;
    viewQueries?: Partial<Record<ViewDialect, string>>;
    dialect?: ViewDialect;
    limit?: number;
  }): Promise<ViewPreviewResult> {
    const dialect = this.db.dialect;
    const activeDialect = (dialect?.name || 'sqlite') as ViewDialect;
    const targetDialect = (params.dialect || activeDialect) as ViewDialect;
    const limit = Math.max(1, Math.min(50, Number(params.limit) || 25));
    const cleanViewName = params.name ? params.name.trim().toLowerCase() : undefined;
    const rawQuery = params.viewQueries?.[targetDialect] || '';

    const authCols = this.getAuthCollectionNames(await this.repo.getAll());
    let validatedSql: string;
    try {
      validatedSql = ViewQueryValidator.validate(rawQuery, targetDialect, cleanViewName, authCols);
    } catch (err: any) {
      return {
        valid: false,
        staticOnly: targetDialect !== activeDialect,
        activeDialect,
        error: err?.message || 'Invalid view query',
        schema: [],
        rows: [],
      };
    }

    if (targetDialect !== activeDialect) {
      return { valid: true, staticOnly: true, activeDialect, schema: [], rows: [] };
    }

    const tempViewName = `_nodestack_preview_${crypto.randomBytes(4).toString('hex')}`;
    const previewSelect = dialect.paginate(
      `SELECT * FROM ${dialect.quoteIdentifier(tempViewName)}`,
      limit,
      0
    );

    try {
      await this.db.transaction(async () => {
        let result: ViewPreviewResult;
        try {
          const existingCols = await this.repo.getAll();
          await this.ddl.recreateSqlView(tempViewName, tempViewName, validatedSql, {
            inTransaction: true,
          });
          const inferred = await ViewSchemaInferrer.infer({
            db: this.db,
            viewName: tempViewName,
            selectSql: validatedSql,
            existingCollections: existingCols,
          });
          const rows = (await this.db.all<Record<string, any>>(previewSelect)) || [];
          const existingView = cleanViewName
            ? existingCols.find((c) => c.name === cleanViewName && c.type === 'view')
            : undefined;
          result = {
            valid: true,
            activeDialect,
            schema: inferred,
            rows,
            ...(existingView
              ? {
                  schemaDiff: ViewSchemaInferrer.diffSchemas(existingView.schema, inferred),
                  ruleWarnings: [] as string[],
                }
              : {}),
          };
        } catch (err: any) {
          result = {
            valid: false,
            activeDialect,
            error: err?.message || 'Failed to execute view query',
            schema: [],
            rows: [],
          };
        }
        throw new PreviewRollbackSignal(result);
      });
    } catch (err: any) {
      if (err instanceof PreviewRollbackSignal) return err.result;
      return {
        valid: false,
        activeDialect,
        error: err?.message || 'Failed to execute view query',
        schema: [],
        rows: [],
      };
    }

    return {
      valid: false,
      activeDialect,
      error: 'Failed to execute view query',
      schema: [],
      rows: [],
    };
  }

  public buildViewDependencyConflict(
    targetName: string,
    operation: 'delete' | 'rename' | 'modify',
    dependents: CollectionModel[]
  ): ConflictError {
    const depNames = dependents.map((d) => d.name);
    return new ConflictError(
      `Cannot ${operation} '${targetName}' because ${depNames.length} view(s) depend on it: ${depNames.join(', ')}. Pass force=true to proceed.`,
      {
        code: 'VIEW_DEPENDENCY_CONFLICT',
        operation,
        target: targetName,
        dependentViews: depNames,
        requiresForce: true,
        supportsCascade: true,
      }
    );
  }

  public buildPostgresCascadeRequiredConflict(
    targetName: string,
    operation: 'delete' | 'modify',
    dependents: CollectionModel[],
    reason?: string
  ): ConflictError {
    const depNames = dependents.map((d) => d.name);
    const depSuffix = depNames.length > 0 ? `: ${depNames.join(', ')}` : '';
    const detail =
      reason ||
      `Cannot ${operation} '${targetName}' on PostgreSQL without cascade=true because dependent SQL view(s) exist${depSuffix}`;
    return new ConflictError(
      `${detail}. Pass force=true and cascade=true to cascade-update or delete dependent views.`,
      {
        code: 'VIEW_DEPENDENCY_CASCADE_REQUIRED',
        operation,
        target: targetName,
        dependentViews: depNames,
        requiresForce: true,
        requiresCascade: true,
        supportsCascade: true,
        dialect: 'postgres',
      }
    );
  }

  public assertDeletableDependents(
    current: CollectionModel,
    dependents: CollectionModel[],
    force: boolean,
    cascade: boolean
  ): void {
    if (dependents.length === 0) return;
    if (!force) {
      throw this.buildViewDependencyConflict(current.name, 'delete', dependents);
    }
    if (!cascade && this.db.dialect?.name === 'postgres') {
      throw this.buildPostgresCascadeRequiredConflict(current.name, 'delete', dependents);
    }
  }

  public resolveUpdateDependencyPlan(
    current: CollectionModel,
    dto: UpdateCollectionDto,
    cleanNewName: string | undefined,
    allCols: CollectionModel[],
    force: boolean,
    cascade: boolean
  ): UpdateDependencyPlan {
    const isRename = Boolean(cleanNewName && cleanNewName !== current.name);
    const isViewQueryEdit =
      current.type === 'view' &&
      this.hasViewQueriesChanged(current.options?.viewQueries, dto.options?.viewQueries);
    const isBaseSchemaChange =
      current.type !== 'view' && this.hasBaseSchemaChanges(current.schema, dto.schema);
    const depOperation: 'rename' | 'modify' | null = isRename
      ? 'rename'
      : isViewQueryEdit
        ? 'modify'
        : null;

    const shouldRefreshDependents =
      Boolean(depOperation && force && cascade) || (isBaseSchemaChange && !isRename);
    const dependents =
      depOperation || shouldRefreshDependents
        ? this.computeDependentViews(allCols, current.name)
        : [];
    if (depOperation && dependents.length > 0 && !force) {
      throw this.buildViewDependencyConflict(current.name, depOperation, dependents);
    }

    const deleteIncompatible = Boolean(depOperation && force && cascade);
    const refreshableDependents = deleteIncompatible
      ? dependents
      : this.filterActiveDialectViews(dependents);

    return {
      isRename,
      isViewQueryEdit,
      depOperation,
      dependents,
      shouldRefreshDependents,
      refreshableDependents,
      deleteIncompatible,
    };
  }

  public computeDependentViews(allCols: CollectionModel[], targetName: string): CollectionModel[] {
    const cleanTarget = targetName.trim().toLowerCase();
    const { viewByName, directDepsOf, parentsOf } = ViewCollectionManager.buildViewDependencyGraph(
      allCols,
      this.db.dialect?.name
    );

    const reachable = new Set<string>();
    const bfsQueue = Array.from(directDepsOf.get(cleanTarget) || []).sort();
    for (const name of bfsQueue) reachable.add(name);
    for (let i = 0; i < bfsQueue.length; i++) {
      for (const child of Array.from(directDepsOf.get(bfsQueue[i]) || []).sort()) {
        if (!reachable.has(child)) {
          reachable.add(child);
          bfsQueue.push(child);
        }
      }
    }

    if (reachable.size === 0) return [];
    const ordered = ViewCollectionManager.kahnOrderSubgraph(reachable, parentsOf, directDepsOf);
    return ordered.map((name) => viewByName.get(name)!).filter(Boolean);
  }

  public async replayDependentViews(
    dependents: CollectionModel[],
    oldTargetName: string,
    newTargetName: string,
    isRename: boolean,
    now: string,
    options?: { deleteIncompatible?: boolean }
  ): Promise<void> {
    const deleteIncompatible = options?.deleteIncompatible !== false;
    const removedSet = new Set<string>();
    const initialCols = await this.repo.getAll();
    const collectionsById = new Map<string, CollectionModel>(initialCols.map((c) => [c.id, c]));
    const initialKnown = new Set(initialCols.map((c) => c.name.toLowerCase()));
    for (const d of dependents) initialKnown.add(d.name.toLowerCase());
    const usePgSavepoint = this.db.dialect?.name === 'postgres';

    for (const dep of dependents) {
      if (this.depReferencesRemoved(dep, removedSet, initialKnown)) {
        await this.ddl.dropView(dep.name);
        await this.repo.deleteRow(dep.id);
        collectionsById.delete(dep.id);
        removedSet.add(dep.name.toLowerCase());
        continue;
      }

      const nextOptions = isRename
        ? this.buildRewrittenViewOptions(dep, oldTargetName, newTargetName)
        : { ...(dep.options || {}) };

      if (usePgSavepoint) await this.db.exec('SAVEPOINT nodestack_dep_replay');
      try {
        const allColsNow = Array.from(collectionsById.values());
        const viewSql = this.validateViewQueriesForOptions(
          nextOptions,
          this.db.dialect?.name,
          dep.name,
          this.getAuthCollectionNames(allColsNow)
        );
        await this.ddl.recreateSqlView(dep.name, dep.name, viewSql, { inTransaction: true });
        const nextSchema = await ViewSchemaInferrer.infer({
          db: this.db,
          viewName: dep.name,
          selectSql: viewSql,
          existingCollections: allColsNow.filter((c) => c.id !== dep.id),
          overrides: dep.schema,
          ignoreMissingOverrides: true,
        });
        await this.repo.updateSchemaAndOptions(dep.id, nextSchema, nextOptions, now);
        collectionsById.set(dep.id, { ...dep, schema: nextSchema, options: nextOptions, updated: now });
        if (usePgSavepoint) await this.db.exec('RELEASE SAVEPOINT nodestack_dep_replay');
      } catch (err) {
        if (usePgSavepoint) {
          await this.db.exec('ROLLBACK TO SAVEPOINT nodestack_dep_replay');
          await this.db.exec('RELEASE SAVEPOINT nodestack_dep_replay');
        }
        if (!deleteIncompatible || !this.isDependentViewIncompatibilityError(err)) {
          throw err;
        }
        await this.ddl.dropView(dep.name);
        await this.repo.deleteRow(dep.id);
        collectionsById.delete(dep.id);
        removedSet.add(dep.name.toLowerCase());
      }
    }
  }

  public async syncPostgresDependentViewQueriesOnRename(
    dependents: CollectionModel[],
    oldTargetName: string,
    newTargetName: string,
    now: string
  ): Promise<void> {
    for (const dep of dependents) {
      const pgSql = dep.options?.viewQueries?.postgres;
      if (typeof pgSql !== 'string' || !pgSql.trim()) continue;
      const rewrittenPgSql = ViewQueryValidator.rewriteCollectionReference(
        pgSql,
        oldTargetName,
        newTargetName
      );
      if (rewrittenPgSql === pgSql) continue;

      const nextOptions: CollectionOptions = {
        ...(dep.options || {}),
        viewQueries: {
          ...(dep.options?.viewQueries || {}),
          postgres: rewrittenPgSql,
        },
      };
      await this.repo.updateOptions(dep.id, nextOptions, now);
    }
  }

  public static sortViewsTopologically<T extends { name: string; type?: string; options?: any }>(
    views: T[],
    dialectName?: string
  ): T[] {
    if (views.length <= 1) return [...views];
    const { viewByName, directDepsOf, parentsOf } = this.buildViewDependencyGraph(views, dialectName);
    const ordered = this.kahnOrderSubgraph(new Set(viewByName.keys()), parentsOf, directDepsOf);
    const result = ordered.map((name) => viewByName.get(name)!).filter(Boolean);
    if (result.length < views.length) {
      const seen = new Set(result);
      for (const view of views) {
        if (!seen.has(view)) result.push(view);
      }
    }
    return result;
  }

  private static getViewQueryStrings(opts: CollectionOptions, dialectName?: string): string[] {
    if (dialectName) {
      const resolved = ViewQueryValidator.resolveViewQuery(opts, dialectName);
      if (resolved && resolved.trim()) return [resolved];
    }
    const queries = opts?.viewQueries;
    if (!queries || typeof queries !== 'object') return [];
    return Object.values(queries).filter(
      (sql): sql is string => typeof sql === 'string' && sql.trim().length > 0
    );
  }

  private static buildViewDependencyGraph<T extends { name: string; type?: string; options?: any }>(
    collections: T[],
    dialectName?: string
  ): {
    viewByName: Map<string, T>;
    directDepsOf: Map<string, Set<string>>;
    parentsOf: Map<string, Set<string>>;
  } {
    const knownCollections = new Set(
      collections.map((c) => String(c.name || '').trim().toLowerCase()).filter(Boolean)
    );
    const viewByName = new Map<string, T>();
    const directDepsOf = new Map<string, Set<string>>();
    const parentsOf = new Map<string, Set<string>>();

    for (const col of collections) {
      if (col.type !== undefined && col.type !== 'view') continue;
      const vLower = String(col.name || '').trim().toLowerCase();
      if (!vLower) continue;
      viewByName.set(vLower, col);
      const vParents = new Set<string>();
      const opts = CollectionRepository.parseOptions(col.options);
      for (const sql of this.getViewQueryStrings(opts, dialectName)) {
        for (const ref of ViewQueryValidator.extractReferencedCollections(sql, knownCollections)) {
          if (ref === vLower) continue;
          vParents.add(ref);
          if (!directDepsOf.has(ref)) directDepsOf.set(ref, new Set<string>());
          directDepsOf.get(ref)!.add(vLower);
        }
      }
      parentsOf.set(vLower, vParents);
    }

    return { viewByName, directDepsOf, parentsOf };
  }

  private static kahnOrderSubgraph(
    nodes: Set<string>,
    parentsOf: Map<string, Set<string>>,
    directDepsOf: Map<string, Set<string>>
  ): string[] {
    const inDegree = new Map<string, number>();
    for (const node of nodes) {
      let deg = 0;
      for (const p of parentsOf.get(node) || []) {
        if (nodes.has(p)) deg++;
      }
      inDegree.set(node, deg);
    }

    const ready = Array.from(nodes)
      .filter((n) => (inDegree.get(n) || 0) === 0)
      .sort();
    const ordered: string[] = [];

    while (ready.length > 0) {
      const cur = ready.shift()!;
      ordered.push(cur);
      for (const child of Array.from(directDepsOf.get(cur) || []).sort()) {
        if (!nodes.has(child)) continue;
        const nextDeg = (inDegree.get(child) || 0) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) {
          ready.push(child);
          ready.sort();
        }
      }
    }

    if (ordered.length < nodes.size) {
      for (const node of Array.from(nodes).sort()) {
        if (!ordered.includes(node)) ordered.push(node);
      }
    }
    return ordered;
  }

  private hasViewQueriesChanged(
    prev?: Partial<Record<ViewDialect, string>>,
    next?: Partial<Record<ViewDialect, string>>
  ): boolean {
    if (next === undefined) return false;
    for (const d of ['sqlite', 'postgres', 'mssql'] as ViewDialect[]) {
      const prevSql = typeof prev?.[d] === 'string' ? prev[d]!.trim() : '';
      const nextSql = typeof next?.[d] === 'string' ? next[d]!.trim() : '';
      if (prevSql !== nextSql) return true;
    }
    return false;
  }

  private hasBaseSchemaChanges(oldSchema: SchemaField[], newSchema?: SchemaField[]): boolean {
    if (!Array.isArray(newSchema)) return false;
    const oldByLower = new Map<string, SchemaField>();
    for (const f of oldSchema || []) {
      if (f?.name) oldByLower.set(f.name.trim().toLowerCase(), f);
    }
    for (const f of newSchema) {
      const clean = f?.name?.trim().toLowerCase();
      if (!clean) continue;
      const prev = oldByLower.get(clean);
      if (!prev) return true;
      const prevHidden = Boolean(
        (prev as any).hidden || (prev as any).private || prev.options?.hidden || prev.options?.private
      );
      const nextHidden = Boolean(
        (f as any).hidden || (f as any).private || f.options?.hidden || f.options?.private
      );
      if (prev.type !== f.type || prevHidden !== nextHidden) return true;
    }
    return false;
  }

  private filterActiveDialectViews(dependents: CollectionModel[]): CollectionModel[] {
    const dialectName = this.db.dialect?.name;
    return dependents.filter((dep) =>
      Boolean(ViewQueryValidator.resolveViewQuery(dep.options, dialectName).trim())
    );
  }

  private buildRewrittenViewOptions(
    dep: CollectionModel,
    oldName: string,
    newName: string
  ): CollectionOptions {
    const nextOptions: CollectionOptions = { ...(dep.options || {}) };
    if (dep.options?.viewQueries) {
      const rewritten: Partial<Record<ViewDialect, string>> = {};
      for (const [dialectKey, sql] of Object.entries(dep.options.viewQueries)) {
        if (typeof sql === 'string' && sql.trim()) {
          rewritten[dialectKey as ViewDialect] = ViewQueryValidator.rewriteCollectionReference(
            sql,
            oldName,
            newName
          );
        }
      }
      nextOptions.viewQueries = rewritten;
    }
    return nextOptions;
  }

  private depReferencesRemoved(
    dep: CollectionModel,
    removedSet: Set<string>,
    known: Set<string>
  ): boolean {
    if (removedSet.size === 0) return false;
    for (const sql of Object.values(dep.options?.viewQueries || {})) {
      if (typeof sql !== 'string' || !sql.trim()) continue;
      for (const ref of ViewQueryValidator.extractReferencedCollections(sql, known)) {
        if (removedSet.has(ref)) return true;
      }
    }
    return false;
  }

  private isDependentViewIncompatibilityError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    if (
      err instanceof TypeError ||
      err instanceof ReferenceError ||
      err instanceof RangeError ||
      err instanceof SyntaxError
    ) {
      return false;
    }
    if (err instanceof AppError) return err.statusCode >= 400 && err.statusCode < 500;
    const anyErr = err as any;
    if (anyErr.code === 'ERR_SQLITE_ERROR' || anyErr.code === 'SQLITE_ERROR') {
      return anyErr.errcode === undefined || anyErr.errcode === 1;
    }
    if (typeof anyErr.code === 'string' && PG_INCOMPAT_CODES.has(anyErr.code)) return true;
    if (typeof anyErr.number === 'number' && MSSQL_INCOMPAT_NUMBERS.has(anyErr.number)) return true;
    return false;
  }
}
