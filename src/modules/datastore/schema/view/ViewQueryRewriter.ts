import { ValidationError } from '../../../../kernel/errors/AppError';
import {
  SQL_FUNCTION_FROM_KEYWORDS,
  SQL_NON_ALIAS_KEYWORDS,
  advancePastUsingAndOn,
  isUnquotedSqlIdent,
  matchSqlJoinOrApplyOperator,
  skipLeadingFromModifiers,
  skipSqlTokenAlias,
  skipSqlTokenModifiers,
  skipSqlTokenParens,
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

  // 1. Rewrite FROM / JOIN / APPLY table identifiers (including after derived tables & TVFs)
  const parenFuncStack: Array<string | null> = [];
  const visitedJoinOps = new Set<number>();
  let lastWordUpper: string | null = null;
  for (let n = 0; n < nonWsIndices.length; n++) {
    const tok = tokens[nonWsIndices[n]];
    if (tok.text === '(') {
      parenFuncStack.push(lastWordUpper);
      lastWordUpper = null;
      continue;
    }
    if (tok.text === ')') {
      if (parenFuncStack.length > 0) parenFuncStack.pop();
      lastWordUpper = null;
      continue;
    }
    if (tok.kind !== 'ident') {
      lastWordUpper = null;
      continue;
    }

    const upper = tok.text.toUpperCase();
    const prevUpper = n > 0 && tokens[nonWsIndices[n - 1]].kind === 'ident'
      ? tokens[nonWsIndices[n - 1]].text.toUpperCase()
      : '';
    const unquoted = isUnquotedSqlIdent(tokens, nonWsIndices, n);
    lastWordUpper = unquoted ? upper : null;

    if (!unquoted) continue;
    const isApply = upper === 'APPLY' && (prevUpper === 'CROSS' || prevUpper === 'OUTER');
    if (upper !== 'FROM' && upper !== 'JOIN' && !isApply) continue;
    if (upper === 'FROM') {
      const topFunc = parenFuncStack[parenFuncStack.length - 1] ?? null;
      if (topFunc !== null && SQL_FUNCTION_FROM_KEYWORDS.has(topFunc)) continue;
      if (prevUpper === 'DISTINCT' || prevUpper === 'ROWS') continue;
    } else if (visitedJoinOps.has(n)) {
      continue;
    }

    let pos = n + 1;
    const isFrom = upper === 'FROM';
    while (pos < nonWsIndices.length) {
      pos = skipLeadingFromModifiers(tokens, nonWsIndices, pos);
      if (pos >= nonWsIndices.length) break;

      const firstTok = tokens[nonWsIndices[pos]];
      if (firstTok.text === '(') {
        pos = skipSqlTokenParens(tokens, nonWsIndices, pos);
        pos = skipSqlTokenModifiers(tokens, nonWsIndices, pos);
        pos = skipSqlTokenAlias(tokens, nonWsIndices, pos);
        pos = skipSqlTokenModifiers(tokens, nonWsIndices, pos);
      } else {
        if (firstTok.kind !== 'ident') break;
        if (isUnquotedSqlIdent(tokens, nonWsIndices, pos) && SQL_NON_ALIAS_KEYWORDS.has(firstTok.text.toUpperCase())) break;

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
          pos = skipSqlTokenParens(tokens, nonWsIndices, lastIdentPos + 1);
        } else {
          const tableTokIdx = nonWsIndices[lastIdentPos];
          const tableTok = tokens[tableTokIdx];
          const hasSchemaQualifier = lastIdentPos > pos;
          if (unquoteIdentifier(tableTok.text) === oldLower && (hasSchemaQualifier || !cteNames.has(oldLower))) {
            tokens[tableTokIdx] = { ...tableTok, text: formatReplacement(tableTok.text) };
          }
          pos = lastIdentPos + 1;
        }
        pos = skipSqlTokenModifiers(tokens, nonWsIndices, pos);
        pos = skipSqlTokenAlias(tokens, nonWsIndices, pos);
        pos = skipSqlTokenModifiers(tokens, nonWsIndices, pos);
      }

      if (!isFrom) break;

      pos = advancePastUsingAndOn(tokens, nonWsIndices, pos);
      if (pos < nonWsIndices.length && tokens[nonWsIndices[pos]].text === ',') {
        pos += 1;
        continue;
      }
      const joinOp = matchSqlJoinOrApplyOperator(tokens, nonWsIndices, pos);
      if (joinOp) {
        visitedJoinOps.add(joinOp.opPos);
        pos = joinOp.nextPos;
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
