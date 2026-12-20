import { unquoteIdentifier } from './ViewQueryLexer';
import { applyColumnAliases } from './ViewQueryLineageRelations';
import {
  AnalyzedRelation,
  CLAUSE_BOUNDARY_KEYWORDS,
  NON_FROM_ALIAS_KEYWORDS,
  PositionedToken,
  ScopeBinding,
  findMatchingCloseParen,
  isKeyword,
  isPunct,
  isQuotedIdent,
  parseIdentList,
  unwrapOuterParens,
} from './ViewQueryLineageTokens';

export interface FromParseParams {
  fromTokens: PositionedToken[];
  cteScope: Map<string, AnalyzedRelation>;
  outerBindings: ScopeBinding[];
  depth: number;
  baseRelations: Map<string, AnalyzedRelation>;
  nextBindingKey: (name: string) => string;
  analyzeSubquery: (
    tokens: PositionedToken[],
    cteScope: Map<string, AnalyzedRelation>,
    outerBindings: ScopeBinding[],
    depth: number
  ) => AnalyzedRelation;
}

function skipModifiers(fromTokens: PositionedToken[], startPos: number): number {
  let pos = startPos;
  while (pos < fromTokens.length) {
    const t = fromTokens[pos];
    if (isKeyword(t, 'WITH') && isKeyword(fromTokens[pos + 1], 'ORDINALITY')) {
      pos += 2;
      continue;
    }
    if (isKeyword(t, 'WITH') && isPunct(fromTokens[pos + 1], '(')) {
      const close = findMatchingCloseParen(fromTokens, pos + 1);
      pos = close < fromTokens.length ? close + 1 : fromTokens.length;
      continue;
    }
    if (isKeyword(t, 'INDEXED') && isKeyword(fromTokens[pos + 1], 'BY') && fromTokens[pos + 2]?.kind === 'ident') {
      pos += 3;
      continue;
    }
    if (isKeyword(t, 'NOT') && isKeyword(fromTokens[pos + 1], 'INDEXED')) {
      pos += 2;
      continue;
    }
    if (isKeyword(t, 'TABLESAMPLE') && fromTokens[pos + 1]?.kind === 'ident' && isPunct(fromTokens[pos + 2], '(')) {
      const close = findMatchingCloseParen(fromTokens, pos + 2);
      pos = close < fromTokens.length ? close + 1 : fromTokens.length;
      if (isKeyword(fromTokens[pos], 'REPEATABLE') && isPunct(fromTokens[pos + 1], '(')) {
        const repClose = findMatchingCloseParen(fromTokens, pos + 1);
        pos = repClose < fromTokens.length ? repClose + 1 : fromTokens.length;
      }
      continue;
    }
    break;
  }
  return pos;
}

function consumeOptionalAliasAndCols(
  fromTokens: PositionedToken[],
  pos: number
): { aliasLower?: string; colAliases?: string[]; nextPos: number } {
  if (pos >= fromTokens.length) return { nextPos: pos };
  let hasAs = false;
  let identPos = pos;
  if (isKeyword(fromTokens[pos], 'AS')) {
    hasAs = true;
    identPos = pos + 1;
  }
  const candTok = fromTokens[identPos];
  if (!candTok || candTok.kind !== 'ident') {
    return { nextPos: pos };
  }
  const quoted = isQuotedIdent(candTok);
  const upper = candTok.text.toUpperCase();
  if (!hasAs && !quoted && NON_FROM_ALIAS_KEYWORDS.has(upper)) {
    return { nextPos: pos };
  }
  if (hasAs && !quoted && CLAUSE_BOUNDARY_KEYWORDS.has(upper)) {
    return { nextPos: pos };
  }

  const aliasLower = unquoteIdentifier(candTok.text);
  let nextPos = identPos + 1;
  let colAliases: string[] | undefined;
  if (isPunct(fromTokens[nextPos], '(')) {
    const close = findMatchingCloseParen(fromTokens, nextPos);
    colAliases = parseIdentList(fromTokens.slice(nextPos + 1, close));
    nextPos = close < fromTokens.length ? close + 1 : fromTokens.length;
  }
  return { aliasLower, colAliases, nextPos };
}

function consumeJoinKeyword(fromTokens: PositionedToken[], pos: number): number | null {
  if (pos >= fromTokens.length) return null;
  if (isKeyword(fromTokens[pos], 'STRAIGHT_JOIN') || isKeyword(fromTokens[pos], 'JOIN')) {
    return pos + 1;
  }
  if (
    (isKeyword(fromTokens[pos], 'CROSS') || isKeyword(fromTokens[pos], 'OUTER')) &&
    isKeyword(fromTokens[pos + 1], 'APPLY')
  ) {
    return pos + 2;
  }
  let p = pos;
  if (isKeyword(fromTokens[p], 'NATURAL')) p++;
  if (
    isKeyword(fromTokens[p], 'LEFT') ||
    isKeyword(fromTokens[p], 'RIGHT') ||
    isKeyword(fromTokens[p], 'FULL')
  ) {
    p++;
    if (isKeyword(fromTokens[p], 'OUTER')) p++;
    return isKeyword(fromTokens[p], 'JOIN') ? p + 1 : null;
  }
  if (isKeyword(fromTokens[p], 'INNER') || isKeyword(fromTokens[p], 'CROSS')) {
    p++;
    return isKeyword(fromTokens[p], 'JOIN') ? p + 1 : null;
  }
  if (p > pos && isKeyword(fromTokens[p], 'JOIN')) {
    return p + 1;
  }
  return null;
}

export function parseFromTokens(params: FromParseParams): ScopeBinding[] {
  const {
    fromTokens,
    cteScope,
    outerBindings,
    depth,
    baseRelations,
    nextBindingKey,
    analyzeSubquery,
  } = params;
  const bindings: ScopeBinding[] = [];
  if (fromTokens.length === 0) return bindings;

  let cursor = 0;
  let isLateralContext = false;

  while (cursor < fromTokens.length) {
    // Skip leading factor modifiers: LATERAL, ONLY, ROWS FROM (...)
    let skippedModifier = true;
    while (skippedModifier && cursor < fromTokens.length) {
      skippedModifier = false;
      if (isKeyword(fromTokens[cursor], 'LATERAL')) {
        isLateralContext = true;
        cursor++;
        skippedModifier = true;
        continue;
      }
      if (isKeyword(fromTokens[cursor], 'ONLY')) {
        cursor++;
        skippedModifier = true;
        continue;
      }
      if (
        isKeyword(fromTokens[cursor], 'ROWS') &&
        isKeyword(fromTokens[cursor + 1], 'FROM') &&
        isPunct(fromTokens[cursor + 2], '(')
      ) {
        cursor += 2;
        skippedModifier = true;
      }
    }

    if (cursor >= fromTokens.length) break;

    if (isPunct(fromTokens[cursor], '(')) {
      const closeIdx = findMatchingCloseParen(fromTokens, cursor);
      const inner = fromTokens.slice(cursor + 1, closeIdx);
      cursor = closeIdx < fromTokens.length ? closeIdx + 1 : fromTokens.length;

      const unwrappedInner = unwrapOuterParens(inner);
      const isSubquery =
        isKeyword(unwrappedInner[0], 'SELECT') ||
        isKeyword(unwrappedInner[0], 'WITH') ||
        isKeyword(unwrappedInner[0], 'VALUES');

      if (isSubquery) {
        const lateralOuter = isLateralContext ? [...outerBindings, ...bindings] : outerBindings;
        let rel = analyzeSubquery(inner, cteScope, lateralOuter, depth + 1);
        cursor = skipModifiers(fromTokens, cursor);
        const aliasInfo = consumeOptionalAliasAndCols(fromTokens, cursor);
        cursor = aliasInfo.nextPos;
        cursor = skipModifiers(fromTokens, cursor);
        if (aliasInfo.colAliases && aliasInfo.colAliases.length > 0) {
          rel = applyColumnAliases(rel, aliasInfo.colAliases);
        }
        const bindingName = aliasInfo.aliasLower || `__derived_${bindings.length + 1}`;
        bindings.push({
          bindingKey: nextBindingKey(bindingName),
          bindingName,
          relation: rel,
        });
      } else {
        const nestedBindings = parseFromTokens({
          ...params,
          fromTokens: inner,
        });
        cursor = skipModifiers(fromTokens, cursor);
        const aliasInfo = consumeOptionalAliasAndCols(fromTokens, cursor);
        cursor = aliasInfo.nextPos;
        cursor = skipModifiers(fromTokens, cursor);
        bindings.push(...nestedBindings);
      }
    } else {
      const parts: PositionedToken[] = [];
      while (cursor < fromTokens.length && fromTokens[cursor].kind === 'ident') {
        parts.push(fromTokens[cursor]);
        if (isPunct(fromTokens[cursor + 1], '.') && fromTokens[cursor + 2]?.kind === 'ident') {
          cursor += 2;
        } else {
          cursor++;
          break;
        }
      }
      if (parts.length === 0) break;

      const tableNameLower = unquoteIdentifier(parts[parts.length - 1].text);
      const hasQualifiers = parts.length > 1;

      if (isPunct(fromTokens[cursor], '(')) {
        const closeIdx = findMatchingCloseParen(fromTokens, cursor);
        cursor = closeIdx < fromTokens.length ? closeIdx + 1 : fromTokens.length;
        cursor = skipModifiers(fromTokens, cursor);
        const aliasInfo = consumeOptionalAliasAndCols(fromTokens, cursor);
        cursor = aliasInfo.nextPos;
        cursor = skipModifiers(fromTokens, cursor);
        const bindingName = aliasInfo.aliasLower || tableNameLower;
        bindings.push({
          bindingKey: nextBindingKey(bindingName),
          bindingName,
          relation: undefined,
        });
      } else {
        cursor = skipModifiers(fromTokens, cursor);
        const aliasInfo = consumeOptionalAliasAndCols(fromTokens, cursor);
        cursor = aliasInfo.nextPos;
        cursor = skipModifiers(fromTokens, cursor);

        let rel = !hasQualifiers
          ? cteScope.get(tableNameLower) ?? baseRelations.get(tableNameLower)
          : baseRelations.get(tableNameLower);

        if (rel && aliasInfo.colAliases && aliasInfo.colAliases.length > 0) {
          rel = applyColumnAliases(rel, aliasInfo.colAliases);
        }
        const bindingName = aliasInfo.aliasLower || tableNameLower;
        bindings.push({
          bindingKey: nextBindingKey(bindingName),
          bindingName,
          relation: rel,
        });
      }
    }

    isLateralContext = false;

    let continueList = false;
    while (cursor < fromTokens.length) {
      if (isPunct(fromTokens[cursor], ',')) {
        cursor++;
        continueList = true;
        break;
      }
      const joinNext = consumeJoinKeyword(fromTokens, cursor);
      if (joinNext !== null) {
        isLateralContext =
          (isKeyword(fromTokens[cursor], 'CROSS') && isKeyword(fromTokens[cursor + 1], 'APPLY')) ||
          (isKeyword(fromTokens[cursor], 'OUTER') && isKeyword(fromTokens[cursor + 1], 'APPLY'));
        cursor = joinNext;
        continueList = true;
        break;
      }
      if (isKeyword(fromTokens[cursor], 'USING')) {
        cursor++;
        if (isPunct(fromTokens[cursor], '(')) {
          const closeIdx = findMatchingCloseParen(fromTokens, cursor);
          cursor = closeIdx < fromTokens.length ? closeIdx + 1 : fromTokens.length;
        }
        continue;
      }
      if (isKeyword(fromTokens[cursor], 'ON')) {
        cursor++;
        let onDepth = 0;
        while (cursor < fromTokens.length) {
          const t = fromTokens[cursor];
          if (isPunct(t, '(')) {
            onDepth++;
            cursor++;
            continue;
          }
          if (isPunct(t, ')')) {
            if (onDepth === 0) break;
            onDepth--;
            cursor++;
            continue;
          }
          if (onDepth === 0 && (isPunct(t, ',') || consumeJoinKeyword(fromTokens, cursor) !== null)) {
            break;
          }
          cursor++;
        }
        continue;
      }
      break;
    }

    if (!continueList) break;
  }

  return bindings;
}
