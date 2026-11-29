import { ValidationError } from '../../core/errors/AppError';

export const IDENT_PART =
  '(?:"(?:[^"]|"")+"|\\[(?:[^\\]]|\\]\\])+\\]|`(?:[^`]|``)+`|[a-zA-Z_][a-zA-Z0-9_]*)';

export interface SqlScanOptions {
  dialectName?: string;
  rejectUnterminated?: boolean;
}

export interface SqlToken {
  kind: 'verbatim' | 'ident' | 'punct' | 'ws';
  text: string;
}

export function unquoteIdentifier(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/""/g, '"').toLowerCase();
  }
  if (t.startsWith('[') && t.endsWith(']') && t.length >= 2) {
    return t.slice(1, -1).replace(/\]\]/g, ']').toLowerCase();
  }
  if (t.startsWith('`') && t.endsWith('`') && t.length >= 2) {
    return t.slice(1, -1).replace(/``/g, '`').toLowerCase();
  }
  return t.toLowerCase();
}

export function extractIdentifierParts(qualified: string): string[] {
  const partRe = new RegExp(IDENT_PART, 'g');
  const parts: string[] = [];
  let pm: RegExpExecArray | null;
  while ((pm = partRe.exec(qualified)) !== null) {
    parts.push(unquoteIdentifier(pm[0]));
  }
  return parts;
}

export function skipQuotedIdentifier(sql: string, index: number): number {
  const ch = sql[index];
  if (ch === '"') {
    let j = index + 1;
    while (j < sql.length) {
      if (sql[j] === '"' && sql[j + 1] === '"') j += 2;
      else if (sql[j] === '"') return j + 1;
      else j++;
    }
    return sql.length;
  }
  if (ch === '[') {
    let j = index + 1;
    while (j < sql.length) {
      if (sql[j] === ']' && sql[j + 1] === ']') j += 2;
      else if (sql[j] === ']') return j + 1;
      else j++;
    }
    return sql.length;
  }
  if (ch === '`') {
    let j = index + 1;
    while (j < sql.length) {
      if (sql[j] === '`' && sql[j + 1] === '`') j += 2;
      else if (sql[j] === '`') return j + 1;
      else j++;
    }
    return sql.length;
  }
  return index + 1;
}

export function findMatchingParen(sql: string, openIdx: number): number {
  if (sql[openIdx] !== '(') return openIdx;
  let depth = 1;
  let i = openIdx + 1;
  while (i < sql.length && depth > 0) {
    const ch = sql[i];
    if (ch === '"' || ch === '[' || ch === '`') {
      i = skipQuotedIdentifier(sql, i);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return sql.length;
}

/**
 * Matches a PostgreSQL dollar-quote delimiter ($$ or $tag$) at `index`.
 * Rejects positional parameters ($1) and mid-identifier $ characters (foo$bar$).
 */
export function matchDollarQuoteTag(sql: string, index: number): string | null {
  if (sql[index] !== '$') return null;
  if (index > 0 && /[a-zA-Z0-9_]/.test(sql[index - 1])) return null;
  if (sql[index + 1] === '$') return '$$';
  if (index + 1 < sql.length && /[a-zA-Z_]/.test(sql[index + 1])) {
    let j = index + 2;
    while (j < sql.length && /[a-zA-Z0-9_]/.test(sql[j])) j++;
    if (j < sql.length && sql[j] === '$') {
      return sql.slice(index, j + 1);
    }
  }
  return null;
}

export function stripCommentsAndLiterals(
  sql: string,
  dialectName?: string,
  rejectUnterminated?: boolean
): string {
  return scanSql(sql, true, { dialectName, rejectUnterminated });
}

export function stripCommentsAndStringLiteralsOnly(
  sql: string,
  dialectName?: string,
  rejectUnterminated?: boolean
): string {
  return scanSql(sql, false, { dialectName, rejectUnterminated });
}

export function scanSql(
  sql: string,
  stripQuotedIdentifiers: boolean,
  options?: SqlScanOptions
): string {
  const isPostgres = (options?.dialectName || '').toLowerCase() === 'postgres';
  let out = '';
  let inSingle = false;
  let inEscapeSingle = false;
  let inDollarTag: string | null = null;
  let inDouble = false;
  let inBracket = false;
  let inBacktick = false;
  let inLineComment = false;
  let blockCommentDepth = 0;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      } else {
        out += ' ';
      }
      continue;
    }

    if (blockCommentDepth > 0) {
      if (isPostgres && ch === '/' && next === '*') {
        blockCommentDepth++;
        out += '  ';
        i++;
      } else if (ch === '*' && next === '/') {
        blockCommentDepth--;
        out += '  ';
        i++;
      } else {
        out += ' ';
      }
      continue;
    }

    if (inDollarTag !== null) {
      if (sql.startsWith(inDollarTag, i)) {
        out += ' '.repeat(inDollarTag.length);
        i += inDollarTag.length - 1;
        inDollarTag = null;
      } else {
        out += ' ';
      }
      continue;
    }

    if (inEscapeSingle) {
      if (ch === '\\' && i + 1 < sql.length) {
        out += '  ';
        i++;
      } else if (ch === "'" && next === "'") {
        out += '  ';
        i++;
      } else if (ch === "'") {
        inEscapeSingle = false;
        out += ' ';
      } else {
        out += ' ';
      }
      continue;
    }

    if (inSingle) {
      if (ch === "'" && next === "'") {
        out += '  ';
        i++;
      } else if (ch === "'") {
        inSingle = false;
        out += ' ';
      } else {
        out += ' ';
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"' && next === '"') {
        out += stripQuotedIdentifiers ? '  ' : '""';
        i++;
      } else if (ch === '"') {
        inDouble = false;
        out += stripQuotedIdentifiers ? ' ' : '"';
      } else {
        out += stripQuotedIdentifiers ? ' ' : ch;
      }
      continue;
    }

    if (inBracket) {
      if (ch === ']' && next === ']') {
        out += stripQuotedIdentifiers ? '  ' : ']]';
        i++;
      } else if (ch === ']') {
        inBracket = false;
        out += stripQuotedIdentifiers ? ' ' : ']';
      } else {
        out += stripQuotedIdentifiers ? ' ' : ch;
      }
      continue;
    }

    if (inBacktick) {
      if (ch === '`' && next === '`') {
        out += stripQuotedIdentifiers ? '  ' : '``';
        i++;
      } else if (ch === '`') {
        inBacktick = false;
        out += stripQuotedIdentifiers ? ' ' : '`';
      } else {
        out += stripQuotedIdentifiers ? ' ' : ch;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      out += '  ';
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockCommentDepth = 1;
      out += '  ';
      i++;
      continue;
    }
    if ((ch === 'E' || ch === 'e') && next === "'" && (i === 0 || !/[a-zA-Z0-9_]/.test(sql[i - 1]))) {
      inEscapeSingle = true;
      out += '  ';
      i++;
      continue;
    }
    if (ch === '$') {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        inDollarTag = tag;
        out += ' '.repeat(tag.length);
        i += tag.length - 1;
        continue;
      }
    }
    if (ch === "'") {
      inSingle = true;
      out += ' ';
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += stripQuotedIdentifiers ? ' ' : '"';
      continue;
    }
    if (ch === '[') {
      inBracket = true;
      out += stripQuotedIdentifiers ? ' ' : '[';
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      out += stripQuotedIdentifiers ? ' ' : '`';
      continue;
    }

    out += ch;
  }

  if (options?.rejectUnterminated) {
    if (inSingle || inEscapeSingle || inDollarTag !== null) {
      throw new ValidationError('View query contains an unterminated string literal');
    }
    if (inDouble || inBracket || inBacktick) {
      throw new ValidationError('View query contains an unterminated quoted identifier');
    }
    if (blockCommentDepth > 0) {
      throw new ValidationError('View query contains an unterminated block comment');
    }
  }

  return out;
}

/**
 * Tokenizes SQL preserving whitespace, comments, and string literals (including E'...' and $$...$$) verbatim.
 */
export function tokenizeSql(rawQuery: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < rawQuery.length) {
    const ch = rawQuery[i];
    const next = rawQuery[i + 1];

    // Line comment
    if (ch === '-' && next === '-') {
      let j = i + 2;
      while (j < rawQuery.length && rawQuery[j] !== '\n') j++;
      tokens.push({ kind: 'verbatim', text: rawQuery.slice(i, j) });
      i = j;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < rawQuery.length && !(rawQuery[j] === '*' && rawQuery[j + 1] === '/')) j++;
      j = Math.min(rawQuery.length, j + 2);
      tokens.push({ kind: 'verbatim', text: rawQuery.slice(i, j) });
      i = j;
      continue;
    }
    // PostgreSQL escape string literal E'...' / e'...'
    if ((ch === 'E' || ch === 'e') && next === "'" && (i === 0 || !/[a-zA-Z0-9_]/.test(rawQuery[i - 1]))) {
      let j = i + 2;
      while (j < rawQuery.length) {
        if (rawQuery[j] === '\\' && j + 1 < rawQuery.length) {
          j += 2;
        } else if (rawQuery[j] === "'" && rawQuery[j + 1] === "'") {
          j += 2;
        } else if (rawQuery[j] === "'") {
          j++;
          break;
        } else {
          j++;
        }
      }
      tokens.push({ kind: 'verbatim', text: rawQuery.slice(i, j) });
      i = j;
      continue;
    }
    // PostgreSQL dollar-quoted string literal $$...$$ / $tag$...$tag$
    if (ch === '$') {
      const tag = matchDollarQuoteTag(rawQuery, i);
      if (tag) {
        const closeIdx = rawQuery.indexOf(tag, i + tag.length);
        const endIdx = closeIdx === -1 ? rawQuery.length : closeIdx + tag.length;
        tokens.push({ kind: 'verbatim', text: rawQuery.slice(i, endIdx) });
        i = endIdx;
        continue;
      }
    }
    // Single-quoted string literal
    if (ch === "'") {
      let j = i + 1;
      while (j < rawQuery.length) {
        if (rawQuery[j] === "'" && rawQuery[j + 1] === "'") {
          j += 2;
        } else if (rawQuery[j] === "'") {
          j++;
          break;
        } else {
          j++;
        }
      }
      tokens.push({ kind: 'verbatim', text: rawQuery.slice(i, j) });
      i = j;
      continue;
    }
    // Double-quoted identifier
    if (ch === '"') {
      const end = skipQuotedIdentifier(rawQuery, i);
      tokens.push({ kind: 'ident', text: rawQuery.slice(i, end) });
      i = end;
      continue;
    }
    // Bracketed identifier
    if (ch === '[') {
      const end = skipQuotedIdentifier(rawQuery, i);
      tokens.push({ kind: 'ident', text: rawQuery.slice(i, end) });
      i = end;
      continue;
    }
    // Backtick-quoted identifier
    if (ch === '`') {
      const end = skipQuotedIdentifier(rawQuery, i);
      tokens.push({ kind: 'ident', text: rawQuery.slice(i, end) });
      i = end;
      continue;
    }
    // Whitespace
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < rawQuery.length && /\s/.test(rawQuery[j])) j++;
      tokens.push({ kind: 'ws', text: rawQuery.slice(i, j) });
      i = j;
      continue;
    }
    // Unquoted word / identifier
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i + 1;
      while (j < rawQuery.length && /[a-zA-Z0-9_]/.test(rawQuery[j])) j++;
      tokens.push({ kind: 'ident', text: rawQuery.slice(i, j) });
      i = j;
      continue;
    }
    // Other punctuation / digits
    tokens.push({ kind: 'punct', text: ch });
    i++;
  }
  return tokens;
}
