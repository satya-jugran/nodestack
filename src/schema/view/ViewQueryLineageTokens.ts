import { SchemaField } from '../models/Field';
import { SqlToken, tokenizeSql, unquoteIdentifier } from './ViewQueryLexer';

export interface AnalyzedColumn {
  outputName: string;
  rawExpr: string;
  sourceField?: SchemaField;
  authEmail?: boolean;
  authCollection?: string;
  authIdField?: string;
  authEmailVisibilityField?: string;
  hidden?: boolean;
}

export interface AnalyzedRelation {
  columns: AnalyzedColumn[];
  columnByLower: Map<string, AnalyzedColumn>;
  hasUnexpandedWildcard: boolean;
}

export interface PositionedToken {
  kind: SqlToken['kind'];
  text: string;
  start: number;
  end: number;
}

export interface ScopeBinding {
  bindingKey: string;
  bindingName: string;
  relation?: AnalyzedRelation;
}

export interface PendingLinkage {
  colIndex: number;
  bindingKey: string;
  neededIdCol?: string;
  neededVisCol?: string;
}

export interface ParsedColumnRef {
  qualifierLower?: string;
  columnLower: string;
  columnOriginal: string;
}

export const MAX_ANALYSIS_DEPTH = 32;

export const LITERAL_KEYWORDS = new Set([
  'NULL', 'TRUE', 'FALSE', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME',
  'LOCALTIME', 'LOCALTIMESTAMP',
]);

export const CLAUSE_BOUNDARY_KEYWORDS = new Set([
  'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH',
  'UNION', 'EXCEPT', 'INTERSECT', 'FOR', 'INTO', 'SET', 'OPTION', 'QUALIFY',
  'VALUES', 'SELECT', 'RETURNING',
]);

export const NON_FROM_ALIAS_KEYWORDS = new Set([
  ...CLAUSE_BOUNDARY_KEYWORDS,
  'FROM', 'ON', 'USING', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS',
  'FULL', 'NATURAL', 'STRAIGHT_JOIN', 'APPLY', 'AS', 'WITH', 'INDEXED', 'NOT',
  'TABLESAMPLE', 'LATERAL', 'ONLY', 'ROWS', 'WHEN', 'THEN', 'ELSE', 'END',
  'AND', 'OR',
]);

export const NON_SELECT_ALIAS_KEYWORDS = new Set([
  ...LITERAL_KEYWORDS,
  'END', 'AND', 'OR', 'NOT', 'IS', 'IN', 'LIKE', 'ILIKE', 'SIMILAR', 'GLOB',
  'MATCH', 'REGEXP', 'BETWEEN', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE',
  'COLLATE', 'OVER', 'FILTER', 'DISTINCT', 'ALL', 'FROM', 'WHERE', 'GROUP',
  'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'UNION', 'EXCEPT',
  'INTERSECT', 'FOR', 'INTO', 'QUALIFY', 'ASC', 'DESC', 'NULLS', 'FIRST',
  'LAST', 'AT', 'ZONE',
]);

export const EXPR_PREFIX_KEYWORDS = new Set([
  'AND', 'OR', 'NOT', 'IS', 'IN', 'AS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'CAST',
  'COLLATE', 'LIKE', 'ILIKE', 'SIMILAR', 'GLOB', 'MATCH', 'REGEXP', 'TO',
  'BETWEEN', 'ESCAPE', 'OVER', 'FILTER', 'FROM', 'AT', 'ZONE', 'DISTINCT',
  'ALL', 'EXISTS', 'SELECT', 'UNION', 'EXCEPT', 'INTERSECT', 'DIV', 'MOD',
  'TYPEOF',
]);

export const SQL_IDENT_KEYWORDS = new Set([
  ...LITERAL_KEYWORDS,
  ...CLAUSE_BOUNDARY_KEYWORDS,
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AND', 'OR', 'NOT', 'IS', 'IN',
  'LIKE', 'ILIKE', 'SIMILAR', 'TO', 'GLOB', 'MATCH', 'REGEXP', 'BETWEEN',
  'EXISTS', 'CAST', 'AS', 'COLLATE', 'ESCAPE', 'OVER', 'PARTITION', 'BY',
  'FILTER', 'DISTINCT', 'ALL', 'ANY', 'SOME', 'FROM', 'ASC', 'DESC', 'NULLS',
  'FIRST', 'LAST', 'AT', 'TIME', 'ZONE', 'INTERVAL', 'YEAR', 'MONTH', 'DAY',
  'HOUR', 'MINUTE', 'SECOND', 'TEXT', 'INTEGER', 'INT', 'BIGINT', 'REAL',
  'FLOAT', 'NUMERIC', 'DECIMAL', 'BOOLEAN', 'BOOL', 'VARCHAR', 'CHAR',
  'NVARCHAR', 'JSON', 'JSONB', 'DATE', 'DATETIME', 'TIMESTAMP', 'TIMESTAMPTZ',
  'BIT',
]);

export function isQuotedIdent(tok: PositionedToken | undefined): boolean {
  if (!tok || tok.kind !== 'ident') return false;
  return tok.text.startsWith('"') || tok.text.startsWith('[') || tok.text.startsWith('`');
}

export function unquoteIdentifierPreserveCase(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/""/g, '"');
  }
  if (t.startsWith('[') && t.endsWith(']') && t.length >= 2) {
    return t.slice(1, -1).replace(/\]\]/g, ']');
  }
  if (t.startsWith('`') && t.endsWith('`') && t.length >= 2) {
    return t.slice(1, -1).replace(/``/g, '`');
  }
  return t;
}

export function isKeyword(tok: PositionedToken | undefined, kw: string): boolean {
  return Boolean(tok && tok.kind === 'ident' && !isQuotedIdent(tok) && tok.text.toUpperCase() === kw);
}

export function isPunct(tok: PositionedToken | undefined, ch: string): boolean {
  return Boolean(tok && tok.kind === 'punct' && tok.text === ch);
}

export function tokenizeWithPositions(sql: string): PositionedToken[] {
  const rawTokens = tokenizeSql(sql);
  const out: PositionedToken[] = [];
  let offset = 0;
  for (const tok of rawTokens) {
    const start = offset;
    const end = start + tok.text.length;
    offset = end;
    if (tok.kind === 'ws') continue;
    if (tok.kind === 'verbatim' && (tok.text.startsWith('--') || tok.text.startsWith('/*'))) {
      continue;
    }
    out.push({ kind: tok.kind, text: tok.text, start, end });
  }
  return out;
}

export function findMatchingCloseParen(tokens: PositionedToken[], openIdx: number): number {
  if (!isPunct(tokens[openIdx], '(')) return openIdx;
  let depth = 1;
  for (let i = openIdx + 1; i < tokens.length; i++) {
    if (isPunct(tokens[i], '(')) depth++;
    else if (isPunct(tokens[i], ')')) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length;
}

export function unwrapOuterParens(tokens: PositionedToken[]): PositionedToken[] {
  let start = 0;
  let end = tokens.length;
  while (end - start >= 2 && isPunct(tokens[start], '(')) {
    const close = findMatchingCloseParen(tokens, start);
    if (close === end - 1) {
      start++;
      end--;
    } else {
      break;
    }
  }
  return tokens.slice(start, end);
}

export function rawSliceForTokens(sql: string, tokens: PositionedToken[]): string {
  if (tokens.length === 0) return '';
  return sql.slice(tokens[0].start, tokens[tokens.length - 1].end).trim();
}

export function parseIdentList(tokens: PositionedToken[]): string[] {
  const names: string[] = [];
  for (const tok of tokens) {
    if (isPunct(tok, ',')) continue;
    if (tok.kind === 'ident') {
      names.push(unquoteIdentifierPreserveCase(tok.text));
    }
  }
  return names;
}

export function isQualifiedIdentSequence(tokens: PositionedToken[]): boolean {
  if (tokens.length === 0 || tokens.length % 2 === 0) return false;
  for (let i = 0; i < tokens.length; i++) {
    if (i % 2 === 0 && tokens[i].kind !== 'ident') return false;
    if (i % 2 === 1 && !isPunct(tokens[i], '.')) return false;
  }
  return true;
}

export function splitTopLevelCommas(tokens: PositionedToken[]): PositionedToken[][] {
  const items: PositionedToken[][] = [];
  let itemStart = 0;
  let pDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isPunct(t, '(')) pDepth++;
    else if (isPunct(t, ')')) {
      if (pDepth > 0) pDepth--;
    } else if (pDepth === 0 && isPunct(t, ',')) {
      items.push(tokens.slice(itemStart, i));
      itemStart = i + 1;
    }
  }
  if (itemStart < tokens.length) {
    items.push(tokens.slice(itemStart));
  }
  return items;
}

export function splitAliasFromItem(itemTokens: PositionedToken[]): {
  exprTokens: PositionedToken[];
  explicitOutputName: string;
} {
  const n = itemTokens.length;
  if (n >= 3 && isKeyword(itemTokens[n - 2], 'AS') && itemTokens[n - 1].kind === 'ident') {
    return {
      exprTokens: itemTokens.slice(0, n - 2),
      explicitOutputName: unquoteIdentifierPreserveCase(itemTokens[n - 1].text),
    };
  }

  if (n >= 2 && itemTokens[n - 1].kind === 'ident') {
    const last = itemTokens[n - 1];
    const prev = itemTokens[n - 2];
    const lastQuoted = isQuotedIdent(last);
    const lastUpper = last.text.toUpperCase();

    const validAliasName = lastQuoted || !NON_SELECT_ALIAS_KEYWORDS.has(lastUpper);
    const validPrev =
      prev.kind === 'verbatim' ||
      isPunct(prev, ')') ||
      isPunct(prev, ']') ||
      (prev.kind === 'ident' && (isQuotedIdent(prev) || !EXPR_PREFIX_KEYWORDS.has(prev.text.toUpperCase())));

    if (validAliasName && validPrev) {
      return {
        exprTokens: itemTokens.slice(0, n - 1),
        explicitOutputName: unquoteIdentifierPreserveCase(last.text),
      };
    }
  }

  return { exprTokens: itemTokens, explicitOutputName: '' };
}

export function parseColumnRefTokens(tokens: PositionedToken[]): ParsedColumnRef | null {
  if (!isQualifiedIdentSequence(tokens)) return null;
  if (tokens.length === 1) {
    const tok = tokens[0];
    if (!isQuotedIdent(tok) && LITERAL_KEYWORDS.has(tok.text.toUpperCase())) {
      return null;
    }
    return {
      columnLower: unquoteIdentifier(tok.text),
      columnOriginal: unquoteIdentifierPreserveCase(tok.text),
    };
  }
  if (tokens.length === 3 || tokens.length === 5) {
    const colTok = tokens[tokens.length - 1];
    const qualTok = tokens[tokens.length - 3];
    return {
      qualifierLower: unquoteIdentifier(qualTok.text),
      columnLower: unquoteIdentifier(colTok.text),
      columnOriginal: unquoteIdentifierPreserveCase(colTok.text),
    };
  }
  return null;
}
