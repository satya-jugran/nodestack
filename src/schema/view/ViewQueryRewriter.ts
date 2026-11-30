import { ValidationError } from '../../core/errors/AppError';
import {
  stripCommentsAndStringLiteralsOnly,
  tokenizeSql,
  unquoteIdentifier,
} from './ViewQueryLexer';
import {
  extractCteNames,
  extractTableReferences,
} from './ViewQueryReferenceExtractor';

/**
 * Rewrites references to a renamed collection (`oldName` -> `newName`) in FROM/JOIN/APPLY table positions
 * and unaliased `oldName.column` qualifiers while preserving string literals, comments, and CTEs.
 */
export function rewriteCollectionReference(rawQuery: string, oldName: string, newName: string): string {
  if (typeof rawQuery !== 'string' || !rawQuery.trim()) return rawQuery;
  const oldLower = typeof oldName === 'string' ? oldName.trim().toLowerCase() : '';
  const cleanNew = typeof newName === 'string' ? newName.trim() : '';
  if (!oldLower || !cleanNew || oldLower === cleanNew.toLowerCase()) return rawQuery;
  if (!/^[a-zA-Z0-9_]+$/.test(cleanNew)) {
    throw new ValidationError('Collection name must only contain alphanumeric characters and underscores');
  }

  const noStringSql = stripCommentsAndStringLiteralsOnly(rawQuery);
  const cteNames = extractCteNames(noStringSql);
  const refs = extractTableReferences(noStringSql);
  const hasShadowingAlias = refs.some(
    (r) => !r.isFunction && r.alias === oldLower && r.tableName !== oldLower
  );
  const shouldRewriteQualifier = !cteNames.has(oldLower) && !hasShadowingAlias;

  const formatReplacement = (originalToken: string): string => {
    if (originalToken.startsWith('"') && originalToken.endsWith('"')) {
      return `"${cleanNew.replace(/"/g, '""')}"`;
    }
    if (originalToken.startsWith('[') && originalToken.endsWith(']')) {
      return `[${cleanNew.replace(/\]/g, ']]')}]`;
    }
    if (originalToken.startsWith('`') && originalToken.endsWith('`')) {
      return `\`${cleanNew.replace(/`/g, '``')}\``;
    }
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cleanNew)) {
      return `"${cleanNew}"`;
    }
    return cleanNew;
  };

  const tokens = tokenizeSql(rawQuery);

  const nonWsIndices: number[] = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    if (tokens[idx].kind !== 'ws' && tokens[idx].kind !== 'verbatim') {
      nonWsIndices.push(idx);
    }
  }

  const clauseBoundaryKeywords = new Set([
    'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH',
    'UNION', 'EXCEPT', 'INTERSECT', 'FOR', 'INTO', 'SET', 'OPTION', 'QUALIFY',
    'VALUES', 'SELECT', 'RETURNING', 'FROM',
  ]);
  const joinKeywords = new Set([
    'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'FULL', 'NATURAL', 'STRAIGHT_JOIN', 'APPLY',
  ]);
  const sqlKeywords = new Set([
    ...clauseBoundaryKeywords,
    ...joinKeywords,
    'ON', 'USING', 'AS', 'WITH', 'INDEXED', 'NOT', 'TABLESAMPLE', 'LATERAL', 'ONLY', 'ROWS',
  ]);

  const skipTokenParens = (startPos: number): number => {
    if (startPos >= nonWsIndices.length || tokens[nonWsIndices[startPos]].text !== '(') {
      return startPos;
    }
    let depth = 1;
    let p = startPos + 1;
    while (p < nonWsIndices.length && depth > 0) {
      const t = tokens[nonWsIndices[p]].text;
      if (t === '(') depth++;
      else if (t === ')') depth--;
      p++;
    }
    return p;
  };

  const skipTokenModifiers = (p: number): number => {
    while (p < nonWsIndices.length) {
      const up = tokens[nonWsIndices[p]].text.toUpperCase();
      if (up === 'WITH' && p + 1 < nonWsIndices.length) {
        const nextTok = tokens[nonWsIndices[p + 1]].text;
        if (nextTok.toUpperCase() === 'ORDINALITY') {
          p += 2;
          continue;
        }
        if (nextTok === '(') {
          p = skipTokenParens(p + 1);
          continue;
        }
      }
      if (up === 'INDEXED' && p + 2 < nonWsIndices.length && tokens[nonWsIndices[p + 1]].text.toUpperCase() === 'BY') {
        p += 3;
        continue;
      }
      if (up === 'NOT' && p + 1 < nonWsIndices.length && tokens[nonWsIndices[p + 1]].text.toUpperCase() === 'INDEXED') {
        p += 2;
        continue;
      }
      if (up === 'TABLESAMPLE' && p + 2 < nonWsIndices.length && tokens[nonWsIndices[p + 2]].text === '(') {
        p = skipTokenParens(p + 2);
        if (p + 1 < nonWsIndices.length && tokens[nonWsIndices[p]].text.toUpperCase() === 'REPEATABLE' && tokens[nonWsIndices[p + 1]].text === '(') {
          p = skipTokenParens(p + 1);
        }
        continue;
      }
      break;
    }
    return p;
  };

  const skipTokenAlias = (p: number): number => {
    if (p >= nonWsIndices.length) return p;
    const tok = tokens[nonWsIndices[p]];
    if (tok.kind === 'ident' && tok.text.toUpperCase() === 'AS') {
      if (p + 1 < nonWsIndices.length && tokens[nonWsIndices[p + 1]].kind === 'ident') {
        p += 2;
        p = skipTokenParens(p);
      }
      return p;
    }
    if (tok.kind === 'ident' && !sqlKeywords.has(tok.text.toUpperCase())) {
      p += 1;
      p = skipTokenParens(p);
    }
    return p;
  };

  // 1. Rewrite FROM / JOIN / APPLY table identifiers (including after derived tables & TVFs)
  for (let n = 0; n < nonWsIndices.length; n++) {
    const tok = tokens[nonWsIndices[n]];
    if (tok.kind !== 'ident') continue;
    const upper = tok.text.toUpperCase();
    const prevUpper = n > 0 ? tokens[nonWsIndices[n - 1]].text.toUpperCase() : '';
    const isApply = upper === 'APPLY' && (prevUpper === 'CROSS' || prevUpper === 'OUTER');
    if (upper !== 'FROM' && upper !== 'JOIN' && !isApply) continue;
    if (upper === 'FROM' && (prevUpper === 'DISTINCT' || prevUpper === 'ROWS')) continue;

    let pos = n + 1;
    const isFrom = upper === 'FROM';
    while (pos < nonWsIndices.length) {
      // Skip leading LATERAL / ONLY / ROWS FROM
      while (pos < nonWsIndices.length) {
        const leadUp = tokens[nonWsIndices[pos]].text.toUpperCase();
        if (leadUp === 'LATERAL' || leadUp === 'ONLY') {
          pos += 1;
          continue;
        }
        if (
          leadUp === 'ROWS' &&
          pos + 2 < nonWsIndices.length &&
          tokens[nonWsIndices[pos + 1]].text.toUpperCase() === 'FROM' &&
          tokens[nonWsIndices[pos + 2]].text === '('
        ) {
          pos += 2;
          continue;
        }
        break;
      }
      if (pos >= nonWsIndices.length) break;

      const firstTok = tokens[nonWsIndices[pos]];
      if (firstTok.text === '(') {
        pos = skipTokenParens(pos);
        pos = skipTokenModifiers(pos);
        pos = skipTokenAlias(pos);
        pos = skipTokenModifiers(pos);
      } else {
        if (firstTok.kind !== 'ident' || sqlKeywords.has(firstTok.text.toUpperCase())) break;

        // Consume optional schema qualifiers: schema.table
        let lastIdentPos = pos;
        while (
          lastIdentPos + 2 < nonWsIndices.length &&
          tokens[nonWsIndices[lastIdentPos + 1]].text === '.' &&
          tokens[nonWsIndices[lastIdentPos + 2]].kind === 'ident'
        ) {
          lastIdentPos += 2;
        }

        const isTvf = lastIdentPos + 1 < nonWsIndices.length && tokens[nonWsIndices[lastIdentPos + 1]].text === '(';
        if (isTvf) {
          pos = skipTokenParens(lastIdentPos + 1);
          pos = skipTokenModifiers(pos);
          pos = skipTokenAlias(pos);
          pos = skipTokenModifiers(pos);
        } else {
          const tableTokIdx = nonWsIndices[lastIdentPos];
          const tableTok = tokens[tableTokIdx];
          const hasSchemaQualifier = lastIdentPos > pos;
          if (unquoteIdentifier(tableTok.text) === oldLower && (hasSchemaQualifier || !cteNames.has(oldLower))) {
            tokens[tableTokIdx] = { ...tableTok, text: formatReplacement(tableTok.text) };
          }
          pos = lastIdentPos + 1;
          pos = skipTokenModifiers(pos);
          pos = skipTokenAlias(pos);
          pos = skipTokenModifiers(pos);
        }
      }

      if (!isFrom) break;

      // Advance past optional USING (...) or ON <expr> before checking for comma-join
      while (pos < nonWsIndices.length) {
        const nextText = tokens[nonWsIndices[pos]].text;
        const nextUp = nextText.toUpperCase();
        if (nextUp === 'USING') {
          pos = skipTokenParens(pos + 1);
          continue;
        }
        if (nextUp === 'ON') {
          pos += 1;
          let depth = 0;
          while (pos < nonWsIndices.length) {
            const t = tokens[nonWsIndices[pos]].text;
            if (t === '(') {
              depth++;
            } else if (t === ')') {
              if (depth === 0) break;
              depth--;
            } else if (depth === 0) {
              const tUp = t.toUpperCase();
              if (t === ',' || t === ';' || clauseBoundaryKeywords.has(tUp)) break;
              if (joinKeywords.has(tUp)) {
                const isJoinOrApply =
                  tUp !== 'LEFT' && tUp !== 'RIGHT'
                    ? true
                    : !(pos + 1 < nonWsIndices.length && tokens[nonWsIndices[pos + 1]].text === '(');
                if (isJoinOrApply) break;
              }
            }
            pos++;
          }
          continue;
        }
        break;
      }

      if (pos < nonWsIndices.length && tokens[nonWsIndices[pos]].text === ',') {
        pos += 1;
        continue;
      }
      break;
    }
  }

  // 2. Rewrite unaliased `oldName.column` qualifiers
  if (shouldRewriteQualifier) {
    for (let n = 0; n + 1 < nonWsIndices.length; n++) {
      const tokIdx = nonWsIndices[n];
      const nextTokIdx = nonWsIndices[n + 1];
      const tok = tokens[tokIdx];
      const nextTok = tokens[nextTokIdx];
      if (tok.kind === 'ident' && nextTok.text === '.' && unquoteIdentifier(tok.text) === oldLower) {
        tokens[tokIdx] = { ...tok, text: formatReplacement(tok.text) };
      }
    }
  }

  return tokens.map((t) => t.text).join('');
}
