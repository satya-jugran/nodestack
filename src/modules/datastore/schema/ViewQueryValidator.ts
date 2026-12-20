import { ValidationError } from '../../../kernel/errors/AppError';
import { CollectionOptions, ViewDialect } from './models/Collection';
import {
  FORBIDDEN_KEYWORDS,
  RESTRICTED_AUTH_COLUMNS,
  isRestrictedCatalogSchema,
  isRestrictedFunction,
  isRestrictedSystemTable,
} from './view/ViewQuerySecurityRules';
import {
  IDENT_PART,
  extractIdentifierParts,
  matchDollarQuoteTag,
  stripCommentsAndLiterals,
  stripCommentsAndStringLiteralsOnly,
  unquoteIdentifier,
} from './view/ViewQueryLexer';
import {
  ExtractedTableReference,
  extractCteNames,
  extractReferencedCollections,
  extractTableReferences,
} from './view/ViewQueryReferenceExtractor';
import { rewriteCollectionReference } from './view/ViewQueryRewriter';

export { RESTRICTED_AUTH_COLUMNS };
export type { ExtractedTableReference };

export class ViewQueryValidator {
  /**
   * Resolves the effective SQL query for the active dialect from options.viewQueries.
   */
  public static resolveViewQuery(options?: CollectionOptions, dialectName?: string): string {
    if (!options || typeof options !== 'object') {
      return '';
    }
    const dialectKey = (dialectName || 'sqlite').toLowerCase() as ViewDialect;
    const sql = options.viewQueries?.[dialectKey];
    return typeof sql === 'string' ? sql : '';
  }

  /**
   * Validates and normalizes a declarative SQL SELECT query for a specific dialect.
   * Returns the normalized SQL (without trailing semicolon).
   */
  public static validate(
    rawQuery: string,
    dialectName: string = 'sqlite',
    viewName?: string,
    authCollections?: Set<string>
  ): string {
    if (typeof rawQuery !== 'string' || !rawQuery.trim()) {
      throw new ValidationError(`View collections require a non-empty options.viewQueries.${dialectName} SELECT statement`);
    }

    const trimmed = rawQuery.trim().replace(/;\s*$/, '').trim();
    if (!trimmed) {
      throw new ValidationError('View query cannot be empty');
    }

    const stripped = stripCommentsAndLiterals(trimmed, dialectName, true);
    const noStringSql = stripCommentsAndStringLiteralsOnly(trimmed, dialectName, true);

    if (stripped.includes(';')) {
      throw new ValidationError('View query must be a single SQL SELECT statement (multiple statements are not allowed)');
    }

    const leadingMatch = stripped.trimStart().match(/^([a-zA-Z_]+)/);
    const leadingKeyword = leadingMatch ? leadingMatch[1].toUpperCase() : '';
    if (leadingKeyword !== 'SELECT' && leadingKeyword !== 'WITH') {
      throw new ValidationError('View query must start with SELECT or WITH');
    }

    // Check forbidden keywords outside string literals, quoted identifiers, and comments
    const tokens = stripped.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) || [];
    for (const token of tokens) {
      const upper = token.toUpperCase();
      if (FORBIDDEN_KEYWORDS.has(upper)) {
        throw new ValidationError(`View query contains forbidden keyword '${upper}'`);
      }
    }

    // Check restricted auth columns across both unquoted and quoted ("...", [...], `...`) identifiers
    const identRegex = /"((?:[^"]|"")+)"|\[((?:[^\]]|\]\])+)\]|`((?:[^`]|``)+)`|([a-zA-Z_][a-zA-Z0-9_]*)/g;
    let identMatch: RegExpExecArray | null;
    while ((identMatch = identRegex.exec(noStringSql)) !== null) {
      const ident = identMatch[1] !== undefined
        ? identMatch[1].replace(/""/g, '"')
        : identMatch[2] !== undefined
          ? identMatch[2].replace(/\]\]/g, ']')
          : identMatch[3] !== undefined
            ? identMatch[3].replace(/``/g, '`')
            : identMatch[4];
      if (ident && RESTRICTED_AUTH_COLUMNS.has(ident.toLowerCase())) {
        throw new ValidationError(`View query cannot reference restricted column '${ident}'`);
      }
    }

    // Check restricted server-side functions across unquoted and quoted identifiers
    const funcCallRe = new RegExp(`(${IDENT_PART}(?:\\s*\\.\\s*${IDENT_PART})*)\\s*\\(`, 'g');
    let funcMatch: RegExpExecArray | null;
    while ((funcMatch = funcCallRe.exec(noStringSql)) !== null) {
      const parts = extractIdentifierParts(funcMatch[1]);
      if (parts.length === 0) continue;
      const funcName = parts[parts.length - 1];
      const qualifiers = parts.slice(0, -1);
      for (const qualifier of qualifiers) {
        if (isRestrictedCatalogSchema(qualifier)) {
          throw new ValidationError(
            `View query cannot invoke restricted system function '${qualifier}.${funcName}'`
          );
        }
      }
      if (isRestrictedFunction(funcName)) {
        throw new ValidationError(`View query cannot invoke restricted function '${funcName}'`);
      }
    }

    if (/\bFOR\s+(UPDATE|SHARE|KEY\s+SHARE|NO\s+KEY\s+UPDATE)\b/i.test(stripped)) {
      throw new ValidationError('View query cannot contain row-locking clauses (FOR UPDATE / FOR SHARE)');
    }

    // Check FROM / JOIN / APPLY table references (including schema/catalog-qualified names and comma-joins)
    const cleanViewName = viewName ? viewName.trim().toLowerCase() : undefined;
    const authNames = new Set<string>(['_users']);
    if (authCollections) {
      for (const a of authCollections) {
        if (a) authNames.add(a.trim().toLowerCase());
      }
    }
    const referencedAuthAliases = new Map<string, string>();
    for (const ref of extractTableReferences(noStringSql)) {
      const tableName = ref.tableName;
      for (const qualifier of ref.qualifiers || []) {
        if (isRestrictedCatalogSchema(qualifier)) {
          throw new ValidationError(
            `View query cannot reference restricted system catalog '${qualifier}.${tableName}'`
          );
        }
      }
      if (isRestrictedSystemTable(tableName)) {
        throw new ValidationError(`View query cannot reference restricted system table '${tableName}'`);
      }
      if (!ref.isFunction && cleanViewName && tableName === cleanViewName) {
        throw new ValidationError(`View query cannot reference itself ('${cleanViewName}')`);
      }
      if (!ref.isFunction && authNames.has(tableName)) {
        referencedAuthAliases.set(tableName, tableName);
        if (ref.alias) {
          referencedAuthAliases.set(ref.alias, tableName);
        }
      }
    }

    if (referencedAuthAliases.size > 0) {
      this.assertNoAuthWildcardProjection(noStringSql, referencedAuthAliases);
    }

    // MSSQL forbids top-level ORDER BY in CREATE VIEW unless TOP or OFFSET ... FETCH is present
    if (dialectName === 'mssql' && this.hasBareTopLevelOrderBy(stripped)) {
      throw new ValidationError(
        'MSSQL views do not allow a top-level ORDER BY clause without TOP or OFFSET/FETCH. Remove ORDER BY from the MSSQL query and use ?sort=... on queries instead.'
      );
    }

    this.assertDialectCompatibleSyntax(stripped, dialectName);

    return trimmed;
  }

  /**
   * Matches a PostgreSQL dollar-quote delimiter ($$ or $tag$) at `index`.
   */
  public static matchDollarQuoteTag(sql: string, index: number): string | null {
    return matchDollarQuoteTag(sql, index);
  }

  /**
   * Extracts referenced tables and table-valued functions (resolving schema/catalog-qualified names
   * such as main._admins, [dbo].[users], or pg_catalog.pg_tables) and optional aliases across
   * FROM, JOIN, CROSS/OUTER APPLY, parenthesized joins, and comma-joins after derived tables/TVFs.
   */
  public static extractTableReferences(sql: string): ExtractedTableReference[] {
    return extractTableReferences(sql);
  }

  /**
   * Extracts CTE names declared in WITH ... clauses so they are not treated as physical tables/views.
   */
  public static extractCteNames(noStringSql: string): Set<string> {
    return extractCteNames(noStringSql);
  }

  /**
   * Extracts referenced collection names from a SQL query, excluding CTE aliases and comments/literals.
   */
  public static extractReferencedCollections(rawQuery: string, knownCollections: Iterable<string>): string[] {
    return extractReferencedCollections(rawQuery, knownCollections);
  }

  /**
   * Rewrites references to a renamed collection (`oldName` -> `newName`) in FROM/JOIN/APPLY table positions
   * and unaliased `oldName.column` qualifiers while preserving string literals, comments, and CTEs.
   */
  public static rewriteCollectionReference(rawQuery: string, oldName: string, newName: string): string {
    return rewriteCollectionReference(rawQuery, oldName, newName);
  }

  private static assertNoAuthWildcardProjection(
    noStringSql: string,
    referencedAuthAliases: Map<string, string>
  ): void {
    // Strip COUNT(*) / COUNT(ALL *) so aggregate counts do not trigger wildcard rejection
    const withoutCountStar = noStringSql.replace(/\bCOUNT\s*\(\s*(?:ALL\s+)?\*\s*\)/gi, 'COUNT(1)');

    // Check qualified wildcards: alias.*, "alias".*, [alias].*, or `alias`.*
    const qualifiedWildcardRe = new RegExp(`(${IDENT_PART})\\s*\\.\\s*\\*`, 'g');
    let qm: RegExpExecArray | null;
    while ((qm = qualifiedWildcardRe.exec(withoutCountStar)) !== null) {
      const qualifier = unquoteIdentifier(qm[1] || '');
      const authTable = referencedAuthAliases.get(qualifier);
      if (authTable) {
        throw new ValidationError(
          `View query cannot use wildcard '${qualifier}.*' on auth collection '${authTable}'. Select explicit non-sensitive columns instead.`
        );
      }
    }

    // Check bare SELECT * (or SELECT ..., * ...) in any SELECT projection clause
    const selectClauseRe =
      /\bSELECT\s+(?:DISTINCT(?:\s+ON\s*\([^)]*\))?\s+|ALL\s+)?(?:TOP\s+(?:\(\s*\d+\s*\)|\d+)(?:\s+PERCENT)?(?:\s+WITH\s+TIES)?\s+)?([\s\S]*?)\bFROM\b/gi;
    let sm: RegExpExecArray | null;
    while ((sm = selectClauseRe.exec(withoutCountStar)) !== null) {
      const clause = sm[1];
      // Remove any remaining safe qualified wildcards (e.g. orders.*, `orders`.*) before checking bare *
      const strippedQualified = clause.replace(new RegExp(`${IDENT_PART}\\s*\\.\\s*\\*`, 'g'), '');
      // Split by top-level commas and check if any projection item is bare *
      let depth = 0;
      let item = '';
      const checkItem = (rawItem: string) => {
        if (/^\*$/.test(rawItem.trim())) {
          throw new ValidationError(
            'View query cannot use wildcard SELECT * when querying an auth collection. Select explicit non-sensitive columns instead.'
          );
        }
      };
      for (let i = 0; i < strippedQualified.length; i++) {
        const ch = strippedQualified[i];
        if (ch === '(') depth++;
        else if (ch === ')' && depth > 0) depth--;
        else if (ch === ',' && depth === 0) {
          checkItem(item);
          item = '';
          continue;
        }
        item += ch;
      }
      checkItem(item);
    }
  }

  private static assertDialectCompatibleSyntax(strippedSql: string, dialectName: string): void {
    const dialect = (dialectName || 'sqlite').toLowerCase();

    if (dialect === 'sqlite') {
      if (/\bCONVERT\s*\(\s*VARCHAR/i.test(strippedSql) || /\bTRY_CAST\s*\(/i.test(strippedSql) || /\bSYSUTCDATETIME\s*\(/i.test(strippedSql) || /\bSELECT\s+TOP\s+\d+\b/i.test(strippedSql)) {
        throw new ValidationError(
          'Detected SQL Server (MSSQL) syntax in the SQLite query. Use SQLite syntax here and place MSSQL-specific SQL under the SQL Server tab.'
        );
      }
      if (/::\s*(?:jsonb|json|timestamptz|timestamp|text|int|integer|bigint|numeric|boolean|bool)\b/i.test(strippedSql) || /\bto_char\s*\(/i.test(strippedSql)) {
        throw new ValidationError(
          'Detected PostgreSQL syntax in the SQLite query. Use SQLite syntax here and place PostgreSQL-specific SQL under the PostgreSQL tab.'
        );
      }
    } else if (dialect === 'postgres') {
      if (/\bstrftime\s*\(/i.test(strippedSql)) {
        throw new ValidationError(
          'Detected SQLite strftime() in the PostgreSQL query. Use PostgreSQL to_char() or date_trunc() instead.'
        );
      }
      if (/\bCONVERT\s*\(\s*VARCHAR/i.test(strippedSql) || /\bSYSUTCDATETIME\s*\(/i.test(strippedSql) || /\bSELECT\s+TOP\s+\d+\b/i.test(strippedSql)) {
        throw new ValidationError(
          'Detected SQL Server (MSSQL) syntax in the PostgreSQL query. Use PostgreSQL syntax instead.'
        );
      }
    } else if (dialect === 'mssql') {
      if (/\bstrftime\s*\(/i.test(strippedSql)) {
        throw new ValidationError(
          'Detected SQLite strftime() in the SQL Server query. Use MSSQL CONVERT() or FORMAT() instead.'
        );
      }
      if (/::\s*(?:jsonb|json|timestamptz|timestamp|text|int|integer|bigint|numeric|boolean|bool)\b/i.test(strippedSql) || /\bto_char\s*\(/i.test(strippedSql)) {
        throw new ValidationError(
          'Detected PostgreSQL syntax in the SQL Server query. Use MSSQL CAST()/CONVERT() instead.'
        );
      }
    }
  }

  private static hasBareTopLevelOrderBy(strippedSql: string): boolean {
    let depth = 0;
    let topLevel = '';
    for (let i = 0; i < strippedSql.length; i++) {
      const ch = strippedSql[i];
      if (ch === '(') {
        depth++;
        topLevel += ' ';
      } else if (ch === ')') {
        if (depth > 0) depth--;
        topLevel += ' ';
      } else if (depth === 0) {
        topLevel += ch;
      } else {
        topLevel += ' ';
      }
    }

    if (!/\bORDER\s+BY\b/i.test(topLevel)) {
      return false;
    }
    if (/\bTOP\s*\(?/i.test(topLevel) || /\bOFFSET\b[\s\S]*\bFETCH\b/i.test(topLevel)) {
      return false;
    }
    return true;
  }
}
