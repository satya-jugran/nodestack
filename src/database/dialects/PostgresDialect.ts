import { ColumnMetadata, DatabaseProvider, ISqlDialect } from './ISqlDialect';
import { matchDollarQuoteTag } from '../../schema/view/ViewQueryLexer';

export interface RewritePlaceholdersOptions {
  rewritePlaceholders?: boolean;
  quoteCamelCase?: boolean;
}

const PAREN_TARGET_KEYWORDS = new Set([
  'INTO',
  'TABLE',
  'REFERENCES',
  'CONSTRAINT',
  'WITH',
  'ON',
]);

function isNonFunctionParenTarget(sql: string, identStart: number): boolean {
  let k = identStart - 1;
  while (k >= 0 && /\s/.test(sql[k])) k--;
  if (k < 0) return false;
  if (sql[k] === ',') {
    // Comma inside WITH cte1 (...), cte2 (...)
    return false;
  }
  if (!/[a-zA-Z0-9_]/.test(sql[k])) return false;
  let end = k + 1;
  while (k >= 0 && /[a-zA-Z0-9_]/.test(sql[k])) k--;
  const prevWord = sql.slice(k + 1, end).toUpperCase();
  return PAREN_TARGET_KEYWORDS.has(prevWord);
}

export function rewritePlaceholdersToNumbered(
  sql: string,
  formatter: (index: number) => string,
  options?: RewritePlaceholdersOptions
): string {
  const shouldRewritePlaceholders = options?.rewritePlaceholders !== false;
  const shouldQuoteCamelCase = options?.quoteCamelCase !== false;
  let inSingleQuote = false;
  let inEscapeSingleQuote = false;
  let inDollarTag: string | null = null;
  let inDoubleQuote = false;
  let inLineComment = false;
  let blockCommentDepth = 0;
  let result = '';
  let paramIndex = 1;

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      result += char;
      if (char === '\n') inLineComment = false;
      continue;
    }

    if (blockCommentDepth > 0) {
      if (char === '/' && next === '*') {
        blockCommentDepth++;
        result += '/*';
        i++;
      } else if (char === '*' && next === '/') {
        blockCommentDepth--;
        result += '*/';
        i++;
      } else {
        result += char;
      }
      continue;
    }

    if (inDollarTag !== null) {
      if (sql.startsWith(inDollarTag, i)) {
        result += inDollarTag;
        i += inDollarTag.length - 1;
        inDollarTag = null;
      } else {
        result += char;
      }
      continue;
    }

    if (inEscapeSingleQuote) {
      if (char === '\\' && i + 1 < sql.length) {
        result += char + next;
        i++;
      } else if (char === "'" && next === "'") {
        result += "''";
        i++;
      } else if (char === "'") {
        result += char;
        inEscapeSingleQuote = false;
      } else {
        result += char;
      }
      continue;
    }

    if (inSingleQuote) {
      result += char;
      if (char === "'") {
        if (next === "'") {
          result += next;
          i++;
        } else {
          inSingleQuote = false;
        }
      }
      continue;
    }

    if (inDoubleQuote) {
      result += char;
      if (char === '"') {
        if (next === '"') {
          result += next;
          i++;
        } else {
          inDoubleQuote = false;
        }
      }
      continue;
    }

    if (char === '-' && next === '-') {
      inLineComment = true;
      result += '--';
      i++;
      continue;
    }
    if (char === '/' && next === '*') {
      blockCommentDepth = 1;
      result += '/*';
      i++;
      continue;
    }

    if ((char === 'E' || char === 'e') && next === "'" && (i === 0 || !/[a-zA-Z0-9_]/.test(sql[i - 1]))) {
      inEscapeSingleQuote = true;
      result += char + next;
      i++;
      continue;
    }

    if (char === '$') {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        inDollarTag = tag;
        result += tag;
        i += tag.length - 1;
        continue;
      }
    }

    if (char === "'") {
      inSingleQuote = true;
      result += char;
      continue;
    }

    if (char === '"') {
      inDoubleQuote = true;
      result += char;
      continue;
    }

    if (char === '?' && shouldRewritePlaceholders) {
      result += formatter(paramIndex++);
      continue;
    }

    // Preserve and quote unquoted camelCase identifiers (e.g. listRule, passwordHash, authorName, author_firstName)
    if (shouldQuoteCamelCase && /[a-zA-Z_]/.test(char)) {
      const prevChar = i > 0 ? sql[i - 1] : '';
      const prevTwo = i >= 2 ? sql.slice(i - 2, i) : '';
      if (!/[a-zA-Z0-9_"\[]/.test(prevChar) && prevTwo !== '::') {
        let word = '';
        let j = i;
        while (j < sql.length && /[a-zA-Z0-9_]/.test(sql[j])) {
          word += sql[j];
          j++;
        }
        if (/^[a-z][a-z0-9_]*[A-Z][a-zA-Z0-9_]*$/.test(word)) {
          let k = j;
          while (k < sql.length && /\s/.test(sql[k])) k++;
          const isFunctionCall = sql[k] === '(' && !isNonFunctionParenTarget(sql, i);
          if (!isFunctionCall) {
            result += `"${word}"`;
            i = j - 1;
            continue;
          }
        }
      }
    }

    result += char;
  }

  return result;
}

export function splitTopLevel(sql: string, delimiter: string = ','): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    const next = sql[i + 1];

    if (inSingleQuote) {
      current += char;
      if (char === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          inSingleQuote = false;
        }
      }
      continue;
    }

    if (inDoubleQuote) {
      current += char;
      if (char === '"') {
        if (next === '"') {
          current += next;
          i++;
        } else {
          inDoubleQuote = false;
        }
      }
      continue;
    }

    if (char === "'") {
      inSingleQuote = true;
      current += char;
      continue;
    }

    if (char === '"') {
      inDoubleQuote = true;
      current += char;
      continue;
    }

    if (char === '(') {
      depth++;
      current += char;
      continue;
    }

    if (char === ')') {
      if (depth > 0) depth--;
      current += char;
      continue;
    }

    if (char === delimiter && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }

    current += char;
  }

  if (current.trim().length > 0) {
    parts.push(current);
  }

  return parts;
}

export class PostgresDialect implements ISqlDialect {
  public readonly name: DatabaseProvider = 'postgres';
  public readonly supportsReturning = true;
  public readonly supportsNativeJson = true;

  public quoteIdentifier(id: string): string {
    const trimmed = id.trim();
    const clean = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
      ? trimmed.slice(1, -1).replace(/""/g, '"')
      : (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length >= 2
        ? trimmed.slice(1, -1)
        : trimmed);
    return `"${clean.replace(/"/g, '""')}"`;
  }

  public placeholder(index: number): string {
    return `$${index}`;
  }

  public rewritePlaceholders(sql: string): string {
    return rewritePlaceholdersToNumbered(sql, (idx) => `$${idx}`);
  }

  public mapFieldType(
    type: string,
    _options?: { isPrimaryKey?: boolean; isUnique?: boolean; isIndexed?: boolean }
  ): string {
    switch (type) {
      case 'number':
        return 'DOUBLE PRECISION';
      case 'bool':
        return 'BOOLEAN';
      case 'json':
        return 'JSONB';
      case 'file':
      case 'relation':
      case 'date':
      case 'email':
      case 'url':
      case 'select':
      case 'text':
      default:
        return 'TEXT';
    }
  }

  public paginationSql(
    limitPlaceholder: string,
    offsetPlaceholder: string,
    _hasOrderBy: boolean
  ): { clause: string; paramOrder: 'limit-first' | 'offset-first' } {
    return {
      clause: `LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
      paramOrder: 'limit-first',
    };
  }

  public upsertSql(
    table: string,
    columns: string[],
    conflictTarget: string | string[],
    updateColumns: string[]
  ): string {
    const cols = columns.map((c) => this.quoteIdentifier(c)).join(', ');
    const vals = columns.map((_, i) => `$${i + 1}`).join(', ');
    const targets = Array.isArray(conflictTarget)
      ? conflictTarget.map((c) => this.quoteIdentifier(c)).join(', ')
      : this.quoteIdentifier(conflictTarget);
    if (updateColumns.length === 0) {
      return `INSERT INTO ${this.quoteIdentifier(table)} (${cols}) VALUES (${vals}) ON CONFLICT (${targets}) DO NOTHING`;
    }
    const updates = updateColumns
      .map((c) => `${this.quoteIdentifier(c)} = EXCLUDED.${this.quoteIdentifier(c)}`)
      .join(', ');

    return `INSERT INTO ${this.quoteIdentifier(table)} (${cols}) VALUES (${vals}) ON CONFLICT (${targets}) DO UPDATE SET ${updates}`;
  }

  public tableExistsSql(): string {
    return `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?`;
  }

  public getTableColumnsSql(table: string): { sql: string; mapRow: (row: any) => ColumnMetadata } {
    return {
      sql: `SELECT column_name AS name, data_type AS type, is_nullable, column_default AS default_value
            FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = ?
            ORDER BY ordinal_position ASC`,
      mapRow: (row: any) => ({
        name: row.name,
        type: row.type || '',
        notNull: row.is_nullable === 'NO',
        defaultValue: row.default_value,
        isPrimaryKey: false, // determined from constraints if needed
      }),
    };
  }

  public viewExistsSql(): string {
    return `SELECT 1 FROM information_schema.views WHERE table_schema = current_schema() AND table_name = ?`;
  }

  public getViewColumnsSql(_viewName: string): { sql: string; mapRow: (row: any) => ColumnMetadata } {
    return {
      sql: `SELECT column_name AS name, data_type AS type, udt_name, is_nullable, column_default AS default_value
            FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = ?
            ORDER BY ordinal_position ASC`,
      mapRow: (row: any) => ({
        name: row.name,
        type: row.type === 'USER-DEFINED' && row.udt_name ? row.udt_name : (row.type || row.udt_name || ''),
        notNull: row.is_nullable === 'NO',
        defaultValue: row.default_value,
        isPrimaryKey: false,
      }),
    };
  }

  public createViewSql(viewName: string, selectSql: string): string {
    return `CREATE OR REPLACE VIEW ${this.quoteIdentifier(viewName)} AS ${selectSql}`;
  }

  public dropViewIfExists(viewName: string, cascade = false): string {
    return `DROP VIEW IF EXISTS ${this.quoteIdentifier(viewName)}${cascade ? ' CASCADE' : ''}`;
  }

  public renameViewSql(oldName: string, newName: string): string {
    return `ALTER VIEW ${this.quoteIdentifier(oldName)} RENAME TO ${this.quoteIdentifier(newName)}`;
  }

  public quoteColumnDefinitions(columnsSql: string): string {
    const defs = splitTopLevel(columnsSql, ',');
    const formatted = defs.map((def) => {
      const trimmed = def.trim();
      if (!trimmed) return '';

      // 1. Named constraint: CONSTRAINT name PRIMARY KEY/UNIQUE/FOREIGN KEY (...)
      const namedConstraint = trimmed.match(
        /^CONSTRAINT\s+([a-zA-Z0-9_]+)\s+(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY)\s*\((.*?)\)([\s\S]*)$/i
      );
      if (namedConstraint) {
        const [, cName, cType, cols, rest] = namedConstraint;
        const quotedCols = splitTopLevel(cols, ',')
          .map((c) => this.quoteIdentifier(c.trim()))
          .join(', ');
        return `CONSTRAINT ${this.quoteIdentifier(cName)} ${cType.toUpperCase()} (${quotedCols})${rest}`;
      }

      // 2. Anonymous constraint: PRIMARY KEY/UNIQUE/FOREIGN KEY (...)
      const anonConstraint = trimmed.match(
        /^(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY)\s*\((.*?)\)([\s\S]*)$/i
      );
      if (anonConstraint) {
        const [, cType, cols, rest] = anonConstraint;
        const quotedCols = splitTopLevel(cols, ',')
          .map((c) => this.quoteIdentifier(c.trim()))
          .join(', ');
        return `${cType.toUpperCase()} (${quotedCols})${rest}`;
      }

      // 3. CHECK / EXCLUDE constraints
      if (/^(CHECK|EXCLUDE)\s*\(/i.test(trimmed)) {
        return trimmed;
      }

      // 4. Already double-quoted identifier
      if (trimmed.startsWith('"')) {
        return trimmed;
      }

      // 5. Bracket-quoted identifier: [colName]
      if (trimmed.startsWith('[')) {
        const bracketEnd = trimmed.indexOf(']');
        if (bracketEnd !== -1) {
          const colName = trimmed.slice(1, bracketEnd);
          return `${this.quoteIdentifier(colName)}${trimmed.slice(bracketEnd + 1)}`;
        }
      }

      // 6. Unquoted column definition: <colName> <colType> [constraints...]
      const colMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)([\s\S]*)$/);
      if (colMatch) {
        const [, colName, rest] = colMatch;
        return `${this.quoteIdentifier(colName)}${rest}`;
      }

      return trimmed;
    }).filter(Boolean);

    return formatted.join(',\n  ');
  }

  public createTableIfNotExists(table: string, columnsSql: string): string {
    const quotedColumns = this.quoteColumnDefinitions(columnsSql);
    return `CREATE TABLE IF NOT EXISTS ${this.quoteIdentifier(table)} (\n  ${quotedColumns}\n)`;
  }

  public createIndexIfNotExists(
    indexName: string,
    tableName: string,
    columnsSql: string,
    isUnique = false,
    whereClause?: string
  ): string {
    const unique = isUnique ? 'UNIQUE ' : '';
    const parts = splitTopLevel(columnsSql, ',');
    const quotedCols = parts.map((part) => {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith('"') || trimmed.startsWith('(')) {
        return trimmed;
      }
      return trimmed.replace(/^([a-zA-Z_][a-zA-Z0-9_]*)\b/, (match) => {
        return this.quoteIdentifier(match);
      });
    }).join(', ');
    const whereSql = whereClause && whereClause.trim() ? ` WHERE ${whereClause.trim()}` : '';
    return `CREATE ${unique}INDEX IF NOT EXISTS ${this.quoteIdentifier(indexName)} ON ${this.quoteIdentifier(tableName)}(${quotedCols})${whereSql}`;
  }

  public dropTableIfExists(table: string, cascade = false): string {
    return `DROP TABLE IF EXISTS ${this.quoteIdentifier(table)}${cascade ? ' CASCADE' : ''}`;
  }

  public dropIndexIfExists(indexName: string, _tableName?: string): string {
    return `DROP INDEX IF EXISTS ${this.quoteIdentifier(indexName)}`;
  }

  public renameTableSql(oldName: string, newName: string): string {
    return `ALTER TABLE ${this.quoteIdentifier(oldName)} RENAME TO ${this.quoteIdentifier(newName)}`;
  }

  public addColumnSql(table: string, columnDef: string): string {
    const trimmed = columnDef.trim();
    let quotedDef = trimmed;
    if (!trimmed.startsWith('"') && !trimmed.startsWith('[')) {
      quotedDef = trimmed.replace(/^([a-zA-Z_][a-zA-Z0-9_]*)\b/, (match) => {
        return this.quoteIdentifier(match);
      });
    } else if (trimmed.startsWith('[')) {
      const bracketEnd = trimmed.indexOf(']');
      if (bracketEnd !== -1) {
        const colName = trimmed.slice(1, bracketEnd);
        quotedDef = `${this.quoteIdentifier(colName)}${trimmed.slice(bracketEnd + 1)}`;
      }
    }
    return `ALTER TABLE ${this.quoteIdentifier(table)} ADD COLUMN ${quotedDef}`;
  }

  public dropColumnSql(table: string, columnName: string): string {
    return `ALTER TABLE ${this.quoteIdentifier(table)} DROP COLUMN IF EXISTS ${this.quoteIdentifier(columnName)}`;
  }

  public jsonExtractTextSql(column: string, jsonPath: string): string {
    const cleanPath = jsonPath.replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1');
    const segments = cleanPath.split('.').filter(Boolean);
    const pathList = segments.map((s) => `'${s.replace(/'/g, "''")}'`).join(',');
    const colExpr = column.includes('"') || column.includes('.') ? column : this.quoteIdentifier(column);
    return `(${colExpr}::jsonb #>> ARRAY[${pathList}])`;
  }

  public substringSql(expr: string, start: number, length?: number): string {
    return length !== undefined
      ? `SUBSTRING(${expr} FROM ${start} FOR ${length})`
      : `SUBSTRING(${expr} FROM ${start})`;
  }

  public nowIsoSql(): string {
    return `to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  }

  public booleanLiteral(value: boolean): string {
    return value ? 'TRUE' : 'FALSE';
  }

  public timestampType(): string {
    return 'VARCHAR(50)';
  }

  public jsonType(): string {
    return 'JSONB';
  }

  public textType(): string {
    return 'TEXT';
  }

  public paginate(baseSql: string, limit: number, offset: number): string {
    return `${baseSql} LIMIT ${limit} OFFSET ${offset}`;
  }
}
