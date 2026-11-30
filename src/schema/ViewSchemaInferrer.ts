import * as crypto from 'crypto';
import { DatabaseService } from '../database/DatabaseService';
import { ColumnMetadata } from '../database/dialects/ISqlDialect';
import { AppError } from '../core/errors/AppError';
import { CollectionModel } from './models/Collection';
import { FieldType, SchemaField } from './models/Field';
import { inferFieldType, isDateString } from './SchemaInferenceService';
import { RESTRICTED_AUTH_COLUMNS } from './ViewQueryValidator';
import { AnalyzedColumn, AnalyzedRelation, analyzeViewQueryLineage } from './view/ViewQueryLineageAnalyzer';
import {
  findMatchingCloseParen,
  isPunct,
  rawSliceForTokens,
  splitTopLevelCommas,
  tokenizeWithPositions,
  unwrapOuterParens,
} from './view/ViewQueryLineageTokens';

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
    const dateFieldNames = this.collectDateFieldNames(existingCollections);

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
        dateFieldNames,
        overrides,
        ignoreMissingOverrides,
      });
    }

    const runAsync = async () => {
      const metaQuery = dialect.getViewColumnsSql(viewName);
      const rawMetaRows = await db.all<any>(metaQuery.sql, viewName);
      const columns: ColumnMetadata[] = (rawMetaRows || []).map(metaQuery.mapRow);

      let sampleRow: Record<string, any> | undefined;
      if (this.shouldFetchAsyncSampleRow(columns, analyzedRelation, dialect.name, dateFieldNames)) {
        sampleRow = await this.tryFetchAsyncSampleRow(db, dialect, viewName, columns);
      }

      return this.buildFieldsFromMetadata({
        columns,
        stmtCols: [],
        sampleRow,
        analyzedRelation,
        dialectName: dialect.name,
        dateFieldNames,
        overrides,
        ignoreMissingOverrides,
      });
    };

    const activeDriver = typeof (db as any).getDriver === 'function'
      ? (db as any).getDriver()
      : rootDriver;

    if (typeof (db as any).withPrimary === 'function') {
      return (db as any).withPrimary(runAsync);
    }
    if (activeDriver && typeof (activeDriver as any).withPrimary === 'function') {
      return (activeDriver as any).withPrimary(runAsync);
    }
    return runAsync();
  }

  private static collectDateFieldNames(existingCollections: CollectionModel[]): Set<string> {
    const names = new Set<string>(['created', 'updated']);
    for (const col of existingCollections || []) {
      for (const f of col.schema || []) {
        if (f.type === 'date' && f.name) {
          names.add(f.name.toLowerCase());
        }
      }
    }
    return names;
  }

  private static resolveAnalyzedColumn(
    analyzedRelation: AnalyzedRelation,
    lowerName: string,
    colIdx: number,
    totalCols: number
  ): AnalyzedColumn | undefined {
    return (
      analyzedRelation.columnByLower.get(lowerName) ??
      (!analyzedRelation.hasUnexpandedWildcard && analyzedRelation.columns.length === totalCols
        ? analyzedRelation.columns[colIdx]
        : undefined)
    );
  }

  private static shouldFetchAsyncSampleRow(
    columns: ColumnMetadata[],
    analyzedRelation: AnalyzedRelation,
    dialectName: string,
    dateFieldNames: Set<string>
  ): boolean {
    return columns.some((col, colIdx) => {
      const lowerName = col.name.toLowerCase();
      if (RESTRICTED_AUTH_COLUMNS.has(lowerName)) return false;
      const analyzed = this.resolveAnalyzedColumn(analyzedRelation, lowerName, colIdx, columns.length);
      if (analyzed?.sourceField) return false;
      const mapped = this.mapSqlTypeToFieldType(col.type || '', dialectName);
      if (mapped && mapped !== 'text') return false;
      if (analyzed?.rawExpr) {
        return this.inferFromExpressionOrSample(analyzed.rawExpr, undefined, mapped === 'text', dateFieldNames) === 'text';
      }
      return true;
    });
  }

  private static async tryFetchAsyncSampleRow(
    db: ViewInferenceParams['db'],
    dialect: any,
    viewName: string,
    columns: ColumnMetadata[]
  ): Promise<Record<string, any> | undefined> {
    try {
      const sampleSql =
        dialect.name === 'mssql'
          ? `SELECT TOP 1 * FROM ${dialect.quoteIdentifier(viewName)}`
          : `SELECT * FROM ${dialect.quoteIdentifier(viewName)} LIMIT 1`;
      const rows = await db.all<any>(sampleSql);
      if (Array.isArray(rows) && rows.length > 0 && rows[0] && typeof rows[0] === 'object') {
        const first = rows[0];
        const hasCatalogKeys =
          !columns.some((c) => c.name.toLowerCase() === 'data_type' || c.name.toLowerCase() === 'is_nullable') &&
          ('data_type' in first || 'is_nullable' in first || 'IS_NULLABLE' in first);
        if (!hasCatalogKeys) {
          return first;
        }
      }
    } catch {
      // ignore sample fetch failures (e.g., mocks that only implement metadata queries)
    }
    return undefined;
  }

  private static buildFieldsFromMetadata(ctx: {
    columns: ColumnMetadata[];
    stmtCols: Array<{ name: string; type: string | null }>;
    sampleRow?: Record<string, any>;
    analyzedRelation: AnalyzedRelation;
    dialectName: string;
    dateFieldNames: Set<string>;
    overrides?: SchemaField[];
    ignoreMissingOverrides?: boolean;
  }): SchemaField[] {
    const {
      columns,
      stmtCols,
      sampleRow,
      analyzedRelation,
      dialectName,
      dateFieldNames,
      overrides,
      ignoreMissingOverrides,
    } = ctx;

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

    const fields: SchemaField[] = [];

    for (let colIdx = 0; colIdx < columns.length; colIdx++) {
      const col = columns[colIdx];
      const lowerName = col.name.toLowerCase();
      if (RESTRICTED_AUTH_COLUMNS.has(lowerName)) {
        throw new AppError(`View query cannot project restricted auth column '${col.name}'`, 400);
      }

      const analyzed = this.resolveAnalyzedColumn(analyzedRelation, lowerName, colIdx, columns.length);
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
        const isTextDeclared = mappedFromSql === 'text';
        if (mappedFromSql && !isTextDeclared) {
          fieldType = mappedFromSql;
        } else if (analyzed?.rawExpr) {
          fieldType = this.inferFromExpressionOrSample(
            analyzed.rawExpr,
            sampleRow?.[col.name],
            isTextDeclared,
            dateFieldNames
          );
        } else if (sampleRow && sampleRow[col.name] !== undefined && sampleRow[col.name] !== null) {
          fieldType = this.inferSampledFieldType(sampleRow[col.name], isTextDeclared);
        } else {
          fieldType = mappedFromSql || 'text';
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

      const fieldId = `f_${crypto.createHash('sha256').update(lowerName).digest('hex').substring(0, 8)}`;

      fields.push({
        id: fieldId,
        name: col.name,
        type: fieldType,
        required: Boolean(col.notNull),
        ...(fieldOptions ? { options: fieldOptions } : {}),
      });
    }

    return this.applyOverrides(fields, overrides, ignoreMissingOverrides);
  }

  /**
   * Applies saved or caller-provided SchemaField overrides (id, type, options) onto inferred
   * view fields while preserving auth-email masking/linkage metadata.
   */
  public static applyOverrides(
    fields: SchemaField[],
    overrides?: SchemaField[],
    ignoreMissingOverrides = false
  ): SchemaField[] {
    if (!Array.isArray(overrides) || overrides.length === 0) {
      return fields;
    }

    const colNames = new Set(fields.map((f) => f.name.toLowerCase()));
    const overrideMap = new Map<string, SchemaField>();
    for (const ov of overrides) {
      const clean = ov.name?.trim().toLowerCase();
      if (!clean) continue;
      if (colNames.size > 0 && !colNames.has(clean)) {
        if (ignoreMissingOverrides) continue;
        throw new AppError(`View override field '${ov.name}' is not returned by viewQuery`, 400);
      }
      overrideMap.set(clean, ov);
    }

    return fields.map((field) => {
      const ov = overrideMap.get(field.name.toLowerCase());
      if (!ov) return field;

      const fieldType = ov.type || field.type;
      let fieldOptions = field.options ? { ...field.options } : undefined;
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

      return {
        ...field,
        id: ov.id || field.id,
        type: fieldType,
        ...(fieldOptions ? { options: fieldOptions } : {}),
      };
    });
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

  private static inferSampledFieldType(sampleVal: any, isTextDeclared: boolean): FieldType {
    const sampled = inferFieldType([sampleVal]);
    if (isTextDeclared && sampled !== 'date' && sampled !== 'json') {
      return 'text';
    }
    return sampled;
  }

  private static parseFunctionCall(expr: string): { name: string; args: string[] } | null {
    const tokens = unwrapOuterParens(tokenizeWithPositions(expr));
    if (tokens.length < 3 || tokens[0].kind !== 'ident' || !isPunct(tokens[1], '(')) {
      return null;
    }
    const closeIdx = findMatchingCloseParen(tokens, 1);
    if (closeIdx !== tokens.length - 1) {
      return null;
    }
    const argLists = splitTopLevelCommas(tokens.slice(2, closeIdx));
    return {
      name: tokens[0].text.toLowerCase(),
      args: argLists.map((toks) => rawSliceForTokens(expr, toks)),
    };
  }

  private static unquoteSqlStringLiteral(raw: string): string | null {
    const t = raw.trim();
    if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
      return t.slice(1, -1).replace(/''/g, "'");
    }
    return null;
  }

  private static exprHasDateIndicator(expr: string, dateFieldNames: Set<string>): boolean {
    if (
      /\b(?:TRY_CAST|CAST)\s*\([\s\S]+?\bAS\s+(?:DATE|DATETIME|DATETIME2|SMALLDATETIME|DATETIMEOFFSET|TIMESTAMP|TIMESTAMPTZ)\b/i.test(expr) ||
      /::\s*(?:date|timestamp|timestamptz|timestamp\s+with\s+time\s+zone|timestamp\s+without\s+time\s+zone)\b/i.test(expr) ||
      /\b(?:GETDATE|GETUTCDATE|SYSDATETIME|SYSUTCDATETIME|CURRENT_TIMESTAMP|CURRENT_DATE|NOW|DATEADD|DATEDIFF|DATEFROMPARTS|DATETIMEFROMPARTS|EOMONTH|SWITCHOFFSET|TODATETIMEOFFSET|DATE_TRUNC|TO_TIMESTAMP|TO_DATE|STRFTIME|DATETIME|DATE)\s*\(/i.test(expr) ||
      /\b(?:CURRENT_TIMESTAMP|CURRENT_DATE)\b/i.test(expr)
    ) {
      return true;
    }
    const withoutLiterals = expr.replace(/'(?:''|[^'])*'/g, '');
    for (const fieldName of dateFieldNames) {
      const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|[^a-zA-Z0-9_])${escaped}(?:$|[^a-zA-Z0-9_])`, 'i').test(withoutLiterals)) {
        return true;
      }
    }
    return false;
  }

  private static inferFromExpressionOrSample(
    rawExpr: string,
    sampleVal: any,
    isTextDeclared = false,
    dateFieldNames: Set<string> = new Set(['created', 'updated'])
  ): FieldType {
    const expr = (rawExpr || '').trim();
    const fnCall = this.parseFunctionCall(expr);

    if (fnCall) {
      const { name, args } = fnCall;

      // Cross-dialect date & date-formatting functions
      if (
        name === 'strftime' ||
        name === 'datetime' ||
        name === 'date' ||
        name === 'date_trunc' ||
        name === 'to_date' ||
        name === 'to_timestamp' ||
        name === 'date_format'
      ) {
        return 'date';
      }

      if (name === 'to_char') {
        const fmt = args[1] ? this.unquoteSqlStringLiteral(args[1]) : null;
        if (fmt !== null) {
          const cleanedFmt = fmt.replace(/"[^"]*"/g, '');
          if (/(?:YYYY|YY|IYYY|MONTH|MON|MM|DD|HH24|HH12|HH|MI|SS|\b(?:DAY|DY|DDD|MS|US|TZ|OF|IW|WW|AM|PM|AD|BC)\b)/i.test(cleanedFmt)) {
            return 'date';
          }
          if (!isTextDeclared && sampleVal !== undefined && sampleVal !== null && sampleVal !== '') {
            return this.inferSampledFieldType(sampleVal, true);
          }
          return 'text';
        }
        if (args[0] && this.exprHasDateIndicator(args[0], dateFieldNames)) {
          return 'date';
        }
      }

      if (name === 'convert' && args.length >= 2) {
        const targetType = args[0].trim();
        if (/^(?:DATE|DATETIME|DATETIME2|SMALLDATETIME|DATETIMEOFFSET)\b/i.test(targetType)) {
          return 'date';
        }
        if (/^BIT\b/i.test(targetType)) {
          return 'bool';
        }
        if (/^(?:INT|BIGINT|SMALLINT|TINYINT|FLOAT|REAL|DECIMAL|NUMERIC|MONEY|SMALLMONEY)\b/i.test(targetType)) {
          return 'number';
        }
        if (/^(?:N?VAR)?CHAR\b|^N?TEXT\b/i.test(targetType)) {
          const styleNum = args[2] !== undefined ? Number(args[2].trim()) : NaN;
          if ((!isNaN(styleNum) && styleNum >= 3) || this.exprHasDateIndicator(args[1], dateFieldNames)) {
            return 'date';
          }
        }
      }

      if (name === 'format' && args.length >= 2) {
        const fmt = this.unquoteSqlStringLiteral(args[1]);
        if (fmt !== null) {
          if (
            /^[dfFgGmMoOrRstTuUyY]$/.test(fmt) ||
            /(?:yyyy|yy|MM|dd|HH|hh|mm|ss|fff|tt)/.test(fmt)
          ) {
            return 'date';
          }
        } else if (this.exprHasDateIndicator(args[0], dateFieldNames)) {
          return 'date';
        }
      }

      // Cross-dialect JSON builder/query expressions
      if (
        name === 'json_object' ||
        name === 'json_array' ||
        name === 'json_group_array' ||
        name === 'json_group_object' ||
        name === 'json_build_object' ||
        name === 'json_build_array' ||
        name === 'json_agg' ||
        name === 'jsonb_build_object' ||
        name === 'jsonb_build_array' ||
        name === 'jsonb_agg' ||
        name === 'jsonb_object' ||
        name === 'row_to_json' ||
        name === 'to_json' ||
        name === 'to_jsonb' ||
        name === 'json_query'
      ) {
        return 'json';
      }

      if (name === 'coalesce' || name === 'ifnull' || name === 'isnull') {
        if (
          args.some((arg) => {
            const lit = this.unquoteSqlStringLiteral(arg);
            if (lit !== null) return isDateString(lit);
            return this.inferFromExpressionOrSample(arg, undefined, isTextDeclared, dateFieldNames) === 'date';
          })
        ) {
          return 'date';
        }
      }
    }

    if (
      /^(?:CAST|TRY_CAST)\s*\([\s\S]+?\bAS\s+(?:DATE|DATETIME|DATETIME2|SMALLDATETIME|DATETIMEOFFSET|TIMESTAMP|TIMESTAMPTZ)\s*\)$/i.test(expr) ||
      /::\s*(?:date|timestamp|timestamptz|timestamp\s+with\s+time\s+zone|timestamp\s+without\s+time\s+zone)\s*$/i.test(expr)
    ) {
      return 'date';
    }

    const literal = this.unquoteSqlStringLiteral(expr);
    if (literal !== null && isDateString(literal)) {
      return 'date';
    }

    const isExplicitTextCast =
      /^(?:CAST|TRY_CAST)\s*\([\s\S]+?\bAS\s+(?:N?VAR)?CHAR(?:\s*\([^)]*\))?\s*\)$/i.test(expr) ||
      /^(?:CAST|TRY_CAST)\s*\([\s\S]+?\bAS\s+(?:N?TEXT|CLOB)\s*\)$/i.test(expr) ||
      /::\s*(?:text|varchar|character\s+varying|char)\s*$/i.test(expr);

    if (!isTextDeclared && !isExplicitTextCast) {
      if (
        /^(COUNT|SUM|AVG|TOTAL|LENGTH|CHAR_LENGTH|INSTR|ROUND|ABS|CEIL|FLOOR|CAST\s*\([\s\S]+AS\s+(?:INT|INTEGER|REAL|FLOAT|NUMERIC|DECIMAL))\s*\(/i.test(expr) ||
        /^(COALESCE|IFNULL|ISNULL)\s*\([\s\S]+,\s*-?\d+(?:\.\d+)?\s*\)$/i.test(expr)
      ) {
        return 'number';
      }
      if (/^EXISTS\s*\(/i.test(expr) || /\bCASE\s+WHEN\b[\s\S]*\bTHEN\s+(?:1|0|TRUE|FALSE)\b/i.test(expr)) {
        return 'bool';
      }
    }

    if (sampleVal !== undefined && sampleVal !== null && sampleVal !== '') {
      return this.inferSampledFieldType(sampleVal, isTextDeclared || isExplicitTextCast);
    }

    // Check basic arithmetic expression outside function calls (e.g. a * b, price + tax)
    if (!isTextDeclared && !isExplicitTextCast && /[+\-*/]/.test(expr) && !/\|\|/.test(expr) && !/'/.test(expr)) {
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
