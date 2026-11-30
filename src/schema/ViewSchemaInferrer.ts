import * as crypto from 'crypto';
import { DatabaseService } from '../database/DatabaseService';
import { ColumnMetadata } from '../database/dialects/ISqlDialect';
import { AppError } from '../core/errors/AppError';
import { CollectionModel } from './models/Collection';
import { FieldType, SchemaField } from './models/Field';
import { inferFieldType } from './SchemaInferenceService';
import { RESTRICTED_AUTH_COLUMNS } from './ViewQueryValidator';
import { AnalyzedColumn, AnalyzedRelation, analyzeViewQueryLineage } from './view/ViewQueryLineageAnalyzer';

export interface ViewInferenceParams {
  db: DatabaseService | { dialect: any; all: <T = any>(sql: string, ...params: any[]) => Promise<T[]> };
  viewName: string;
  selectSql: string;
  existingCollections: CollectionModel[];
  overrides?: SchemaField[];
  ignoreMissingOverrides?: boolean;
}

export interface ViewSchemaDiff {
  added: Array<{ name: string; type: FieldType }>;
  removed: Array<{ name: string; type: FieldType }>;
  typeChanged: Array<{ name: string; from: FieldType; to: FieldType }>;
  hasBreakingChanges: boolean;
}

export class ViewSchemaInferrer {
  /**
   * Infers SchemaField[] for a SQL view across SQLite, PostgreSQL, and MSSQL.
   * Combines source-collection projection mapping, dialect catalog/statement metadata,
   * and SQLite expression/sample-row fallbacks.
   */
  public static infer(params: ViewInferenceParams): SchemaField[] | Promise<SchemaField[]> {
    const { db, viewName, selectSql, existingCollections, overrides, ignoreMissingOverrides } = params;
    const dialect = db.dialect;

    const rootDriver = typeof (db as any).getRootDriver === 'function'
      ? (db as any).getRootDriver()
      : (db as any).getDriver?.();

    const isSyncSqlite =
      dialect.name === 'sqlite' &&
      rootDriver &&
      typeof (rootDriver as any).prepareSync === 'function';

    const analyzedRelation = analyzeViewQueryLineage(selectSql, existingCollections);

    if (isSyncSqlite) {
      const metaQuery = dialect.getViewColumnsSql(viewName);
      const rawMetaRows = (rootDriver as any).prepareSync(metaQuery.sql).all() || [];
      const columns: ColumnMetadata[] = rawMetaRows.map(metaQuery.mapRow);

      let stmtCols: Array<{ name: string; type: string | null }> = [];
      if (typeof (rootDriver as any).getQueryColumnMetadata === 'function') {
        stmtCols = (rootDriver as any).getQueryColumnMetadata(
          `SELECT * FROM ${dialect.quoteIdentifier(viewName)}`
        );
      }

      let sampleRow: Record<string, any> | undefined;
      try {
        sampleRow = (rootDriver as any)
          .prepareSync(`SELECT * FROM ${dialect.quoteIdentifier(viewName)} LIMIT 1`)
          .get();
      } catch {
        sampleRow = undefined;
      }

      return this.buildFieldsFromMetadata({
        columns,
        stmtCols,
        sampleRow,
        analyzedRelation,
        dialectName: dialect.name,
        overrides,
        ignoreMissingOverrides,
      });
    }

    return (async () => {
      const metaQuery = dialect.getViewColumnsSql(viewName);
      const rawMetaRows = await db.all<any>(metaQuery.sql, viewName);
      const columns: ColumnMetadata[] = (rawMetaRows || []).map(metaQuery.mapRow);

      return this.buildFieldsFromMetadata({
        columns,
        stmtCols: [],
        sampleRow: undefined,
        analyzedRelation,
        dialectName: dialect.name,
        overrides,
        ignoreMissingOverrides,
      });
    })();
  }

  private static buildFieldsFromMetadata(ctx: {
    columns: ColumnMetadata[];
    stmtCols: Array<{ name: string; type: string | null }>;
    sampleRow?: Record<string, any>;
    analyzedRelation: AnalyzedRelation;
    dialectName: string;
    overrides?: SchemaField[];
    ignoreMissingOverrides?: boolean;
  }): SchemaField[] {
    const { columns, stmtCols, sampleRow, analyzedRelation, dialectName, overrides, ignoreMissingOverrides } = ctx;

    const stmtTypeByCol = new Map<string, string>();
    for (const sc of stmtCols) {
      if (sc.name && sc.type) {
        stmtTypeByCol.set(sc.name.toLowerCase(), sc.type);
      }
    }

    const dbColNameByLower = new Map<string, string>();
    for (const c of columns) {
      dbColNameByLower.set(c.name.toLowerCase(), c.name);
    }

    const overrideMap = new Map<string, SchemaField>();
    if (Array.isArray(overrides)) {
      const colNames = new Set(columns.map((c) => c.name.toLowerCase()));
      for (const ov of overrides) {
        const clean = ov.name?.trim().toLowerCase();
        if (!clean) continue;
        if (colNames.size > 0 && !colNames.has(clean)) {
          if (ignoreMissingOverrides) continue;
          throw new AppError(`View override field '${ov.name}' is not returned by viewQuery`, 400);
        }
        overrideMap.set(clean, ov);
      }
    }

    const fields: SchemaField[] = [];

    for (let colIdx = 0; colIdx < columns.length; colIdx++) {
      const col = columns[colIdx];
      const lowerName = col.name.toLowerCase();
      if (RESTRICTED_AUTH_COLUMNS.has(lowerName)) {
        throw new AppError(`View query cannot project restricted auth column '${col.name}'`, 400);
      }

      const analyzed: AnalyzedColumn | undefined =
        analyzedRelation.columnByLower.get(lowerName) ??
        (!analyzedRelation.hasUnexpandedWildcard && analyzedRelation.columns.length === columns.length
          ? analyzedRelation.columns[colIdx]
          : undefined);
      const sourceField = analyzed?.sourceField;

      let fieldType: FieldType;
      let fieldOptions: Record<string, any> | undefined;

      if (sourceField) {
        fieldType = sourceField.type;
        if (sourceField.options) {
          const {
            authEmail: _ae,
            authCollection: _ac,
            authIdField: _aid,
            authEmailVisibilityField: _avis,
            ...restOpts
          } = sourceField.options;
          if (Object.keys(restOpts).length > 0) {
            fieldOptions = restOpts;
          }
        }
        if (analyzed?.hidden || (sourceField as any).hidden || (sourceField as any).private) {
          fieldOptions = { ...(fieldOptions || {}), hidden: true };
        }
      } else {
        const declaredType = col.type || stmtTypeByCol.get(lowerName) || '';
        const mappedFromSql = this.mapSqlTypeToFieldType(declaredType, dialectName);
        if (mappedFromSql) {
          fieldType = mappedFromSql;
        } else if (analyzed?.rawExpr) {
          fieldType = this.inferFromExpressionOrSample(analyzed.rawExpr, sampleRow?.[col.name]);
        } else if (sampleRow && sampleRow[col.name] !== undefined && sampleRow[col.name] !== null) {
          fieldType = inferFieldType([sampleRow[col.name]]);
        } else {
          fieldType = 'text';
        }
        if (analyzed?.hidden) {
          fieldOptions = { ...(fieldOptions || {}), hidden: true };
        }
      }

      // Apply authEmail tagging and alias-scoped linkage unconditionally (including compound branches)
      if (analyzed?.authEmail) {
        const authOpts: Record<string, any> = { authEmail: true };
        if (analyzed.authCollection) {
          authOpts.authCollection = analyzed.authCollection;
        }
        if (analyzed.authIdField) {
          const dbIdCol = dbColNameByLower.get(analyzed.authIdField.toLowerCase());
          if (dbIdCol) {
            authOpts.authIdField = dbIdCol;
          }
        }
        if (analyzed.authEmailVisibilityField) {
          const dbVisCol = dbColNameByLower.get(analyzed.authEmailVisibilityField.toLowerCase());
          if (dbVisCol) {
            authOpts.authEmailVisibilityField = dbVisCol;
          }
        }
        fieldOptions = { ...(fieldOptions || {}), ...authOpts };
      }

      const ov = overrideMap.get(lowerName);
      if (ov) {
        if (ov.type) fieldType = ov.type;
        if (ov.options) {
          const {
            authEmail: _ae,
            authCollection: _ac,
            authIdField: _aid,
            authEmailVisibilityField: _avis,
            ...safeOverrideOpts
          } = ov.options;
          const preservedAuth: Record<string, any> = fieldOptions?.authEmail
            ? {
                authEmail: true,
                ...(fieldOptions.authCollection ? { authCollection: fieldOptions.authCollection } : {}),
                ...(fieldOptions.authIdField ? { authIdField: fieldOptions.authIdField } : {}),
                ...(fieldOptions.authEmailVisibilityField
                  ? { authEmailVisibilityField: fieldOptions.authEmailVisibilityField }
                  : {}),
              }
            : {};
          fieldOptions = { ...(fieldOptions || {}), ...safeOverrideOpts, ...preservedAuth };
        }
      }

      const fieldId =
        ov?.id ||
        `f_${crypto.createHash('sha256').update(lowerName).digest('hex').substring(0, 8)}`;

      fields.push({
        id: fieldId,
        name: col.name,
        type: fieldType,
        required: Boolean(col.notNull),
        ...(fieldOptions ? { options: fieldOptions } : {}),
      });
    }

    return fields;
  }

  public static mapSqlTypeToFieldType(sqlType: string, dialectName: string): FieldType | null {
    const t = (sqlType || '').trim().toLowerCase();
    if (!t) return null;

    if (t.includes('bool') || t === 'bit') {
      return 'bool';
    }
    if (t.includes('json')) {
      return 'json';
    }
    if (t.includes('timestamp') || t.includes('datetime') || t === 'date' || t === 'smalldatetime') {
      return 'date';
    }
    if (
      t.includes('int') ||
      t.includes('numeric') ||
      t.includes('decimal') ||
      t.includes('float') ||
      t.includes('double') ||
      t.includes('real') ||
      t.includes('money') ||
      t === 'number'
    ) {
      return 'number';
    }
    if (
      dialectName !== 'sqlite' &&
      (t.includes('char') || t.includes('text') || t.includes('clob') || t === 'uniqueidentifier' || t === 'uuid')
    ) {
      return 'text';
    }
    if (dialectName === 'sqlite' && (t === 'text' || t.includes('char') || t.includes('clob'))) {
      return 'text';
    }

    return null;
  }

  private static inferFromExpressionOrSample(rawExpr: string, sampleVal: any): FieldType {
    const expr = (rawExpr || '').trim();
    if (
      /^(COUNT|SUM|AVG|TOTAL|LENGTH|CHAR_LENGTH|INSTR|ROUND|ABS|CEIL|FLOOR|CAST\s*\([\s\S]+AS\s+(?:INT|INTEGER|REAL|FLOAT|NUMERIC|DECIMAL))\s*\(/i.test(expr) ||
      /^(COALESCE|IFNULL|ISNULL)\s*\([\s\S]+,\s*-?\d+(?:\.\d+)?\s*\)$/i.test(expr)
    ) {
      return 'number';
    }
    if (/^EXISTS\s*\(/i.test(expr) || /\bCASE\s+WHEN\b[\s\S]*\bTHEN\s+(?:1|0|TRUE|FALSE)\b/i.test(expr)) {
      return 'bool';
    }
    if (/^(?:strftime|datetime|date)\s*\(/i.test(expr)) {
      return 'date';
    }
    if (/^(?:json_object|json_array|json_group_array|json_group_object)\s*\(/i.test(expr)) {
      return 'json';
    }
    if (sampleVal !== undefined && sampleVal !== null && sampleVal !== '') {
      return inferFieldType([sampleVal]);
    }
    // Check basic arithmetic expression outside function calls (e.g. a * b, price + tax)
    if (/[+\-*/]/.test(expr) && !/\|\|/.test(expr) && !/'/.test(expr)) {
      return 'number';
    }
    return 'text';
  }

  /**
   * Computes column additions, removals, and type changes between two view schemas.
   */
  public static diffSchemas(oldSchema: SchemaField[], newSchema: SchemaField[]): ViewSchemaDiff {
    const oldMap = new Map<string, SchemaField>();
    for (const f of oldSchema || []) {
      oldMap.set(f.name.toLowerCase(), f);
    }
    const newMap = new Map<string, SchemaField>();
    for (const f of newSchema || []) {
      newMap.set(f.name.toLowerCase(), f);
    }

    const added: Array<{ name: string; type: FieldType }> = [];
    const removed: Array<{ name: string; type: FieldType }> = [];
    const typeChanged: Array<{ name: string; from: FieldType; to: FieldType }> = [];

    for (const f of newSchema || []) {
      const prev = oldMap.get(f.name.toLowerCase());
      if (!prev) {
        added.push({ name: f.name, type: f.type });
      } else if (prev.type !== f.type) {
        typeChanged.push({ name: f.name, from: prev.type, to: f.type });
      }
    }

    for (const f of oldSchema || []) {
      if (!newMap.has(f.name.toLowerCase())) {
        removed.push({ name: f.name, type: f.type });
      }
    }

    return {
      added,
      removed,
      typeChanged,
      hasBreakingChanges: removed.length > 0 || typeChanged.length > 0,
    };
  }

  /**
   * Throws an error if a target-dialect view schema has drifted from the expected schema.
   */
  public static assertNoSchemaDrift(
    expectedSchema: SchemaField[],
    actualSchema: SchemaField[],
    viewName: string
  ): void {
    const diff = this.diffSchemas(expectedSchema, actualSchema);
    if (diff.added.length === 0 && diff.removed.length === 0 && diff.typeChanged.length === 0) {
      return;
    }
    const parts: string[] = [];
    if (diff.removed.length > 0) {
      parts.push(`missing columns: ${diff.removed.map((c) => c.name).join(', ')}`);
    }
    if (diff.added.length > 0) {
      parts.push(`unexpected columns: ${diff.added.map((c) => c.name).join(', ')}`);
    }
    if (diff.typeChanged.length > 0) {
      parts.push(`type mismatches: ${diff.typeChanged.map((c) => `${c.name} (${c.from} -> ${c.to})`).join(', ')}`);
    }
    throw new AppError(`Schema drift detected for view '${viewName}': ${parts.join('; ')}`, 400);
  }
}
