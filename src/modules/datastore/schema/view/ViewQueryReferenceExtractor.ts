import {
  IDENT_PART,
  extractIdentifierParts,
  findMatchingParen,
  skipQuotedIdentifier,
  stripCommentsAndStringLiteralsOnly,
  unquoteIdentifier,
} from './ViewQueryLexer';

export interface ExtractedTableReference {
  tableName: string;
  schemaName?: string;
  qualifiers?: string[];
  alias?: string;
  isFunction?: boolean;
}

/**
 * Extracts referenced tables and table-valued functions (resolving schema/catalog-qualified names
 * such as main._admins, [dbo].[users], or pg_catalog.pg_tables) and optional aliases across
 * FROM, JOIN, CROSS/OUTER APPLY, parenthesized joins, and comma-joins after derived tables/TVFs.
 */
export function extractTableReferences(sql: string): ExtractedTableReference[] {
  const noStringSql = stripCommentsAndStringLiteralsOnly(sql);
  const refs: ExtractedTableReference[] = [];
  const seen = new Set<string>();

  const clauseBoundaryKeywords = new Set([
    'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH',
    'UNION', 'EXCEPT', 'INTERSECT', 'FOR', 'INTO', 'SET', 'OPTION', 'QUALIFY',
    'VALUES', 'SELECT', 'RETURNING', 'FROM',
  ]);
  const nonAliasKeywords = new Set([
    ...clauseBoundaryKeywords,
    'ON', 'USING', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'FULL', 'NATURAL',
    'STRAIGHT_JOIN', 'APPLY', 'AS', 'WITH', 'INDEXED', 'NOT', 'TABLESAMPLE',
    'LATERAL', 'ONLY', 'ROWS', 'WHEN', 'THEN', 'ELSE', 'END', 'AND', 'OR',
  ]);

  const qualifiedIdentRegex = new RegExp(`^(${IDENT_PART}(?:\\s*\\.\\s*${IDENT_PART})*)`);
  const aliasRegex = new RegExp(`^(?:AS\\s+)?(${IDENT_PART})`, 'i');
  const indexedByRegex = new RegExp(`^(?:INDEXED\\s+BY\\s+${IDENT_PART}|NOT\\s+INDEXED)\\b`, 'i');
  const tablesampleRegex = new RegExp(`^TABLESAMPLE\\s+${IDENT_PART}\\s*\\(`, 'i');
  const repeatableRegex = /^REPEATABLE\s*\(/i;
  const joinOpRegex =
    /^(?:NATURAL\s+(?:(?:LEFT|RIGHT|FULL)(?:\s+OUTER)?\s+|INNER\s+)?JOIN|(?:(?:LEFT|RIGHT|FULL)(?:\s+OUTER)?|INNER|CROSS)\s+JOIN|(?:CROSS|OUTER)\s+APPLY|STRAIGHT_JOIN|JOIN)\b/i;
  const clauseBoundaryRegex =
    /^(?:WHERE|GROUP|HAVING|WINDOW|ORDER|LIMIT|OFFSET|FETCH|UNION|EXCEPT|INTERSECT|FOR|INTO|SET|OPTION|QUALIFY|VALUES|SELECT|RETURNING|FROM)\b/i;
  const functionFromKeywords = new Set(['EXTRACT', 'TRIM', 'SUBSTRING', 'OVERLAY']);

  const addRef = (ref: ExtractedTableReference) => {
    const key = `${(ref.qualifiers || []).join('.')}.${ref.tableName}|${ref.alias || ''}|${ref.isFunction ? '1' : '0'}`;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(ref);
    }
  };

  const skipWs = (seg: string, pos: number): number => {
    while (pos < seg.length && /\s/.test(seg[pos])) pos++;
    return pos;
  };

  const skipModifiers = (seg: string, pos: number): number => {
    while (pos < seg.length) {
      pos = skipWs(seg, pos);
      const rest = seg.slice(pos);
      if (/^WITH\s+ORDINALITY\b/i.test(rest)) {
        pos += rest.match(/^WITH\s+ORDINALITY\b/i)![0].length;
        continue;
      }
      const withParen = rest.match(/^WITH\s*\(/i);
      if (withParen) {
        const openIdx = pos + withParen[0].length - 1;
        const closeIdx = findMatchingParen(seg, openIdx);
        pos = closeIdx < seg.length ? closeIdx + 1 : seg.length;
        continue;
      }
      const idxMatch = rest.match(indexedByRegex);
      if (idxMatch) {
        pos += idxMatch[0].length;
        continue;
      }
      const tsMatch = rest.match(tablesampleRegex);
      if (tsMatch) {
        const openIdx = pos + tsMatch[0].length - 1;
        const closeIdx = findMatchingParen(seg, openIdx);
        pos = closeIdx < seg.length ? closeIdx + 1 : seg.length;
        pos = skipWs(seg, pos);
        const repMatch = seg.slice(pos).match(repeatableRegex);
        if (repMatch) {
          const repOpen = pos + repMatch[0].length - 1;
          const repClose = findMatchingParen(seg, repOpen);
          pos = repClose < seg.length ? repClose + 1 : seg.length;
        }
        continue;
      }
      break;
    }
    return pos;
  };

  const consumeOptionalAlias = (seg: string, pos: number): { alias?: string; nextPos: number } => {
    pos = skipWs(seg, pos);
    const rest = seg.slice(pos);
    const m = aliasRegex.exec(rest);
    if (!m) return { nextPos: pos };

    const hasAs = /^AS\b/i.test(m[0]);
    const rawIdent = m[1];
    const isQuoted =
      rawIdent.startsWith('"') || rawIdent.startsWith('[') || rawIdent.startsWith('`');
    const cand = unquoteIdentifier(rawIdent);
    if (!hasAs && !isQuoted && nonAliasKeywords.has(cand.toUpperCase())) {
      return { nextPos: pos };
    }
    // Guard malformed `AS <clause_keyword>` when unquoted
    if (hasAs && !isQuoted && clauseBoundaryKeywords.has(cand.toUpperCase())) {
      return { nextPos: pos };
    }

    pos += m[0].length;
    pos = skipWs(seg, pos);
    if (pos < seg.length && seg[pos] === '(') {
      const closeIdx = findMatchingParen(seg, pos);
      pos = closeIdx < seg.length ? closeIdx + 1 : seg.length;
    }
    return { alias: cand, nextPos: pos };
  };

  const parseFromClause = (segment: string, startCursor: number): void => {
    let cursor = startCursor;
    while (cursor < segment.length) {
      cursor = skipWs(segment, cursor);
      if (cursor >= segment.length) break;

      // Skip leading PostgreSQL factor modifiers: LATERAL, ONLY, ROWS FROM (...)
      let skippedLeading = true;
      while (skippedLeading && cursor < segment.length) {
        skippedLeading = false;
        cursor = skipWs(segment, cursor);
        const leadRest = segment.slice(cursor);
        const rowsFromMatch = leadRest.match(/^ROWS\s+FROM\s*(?=\()/i);
        if (rowsFromMatch) {
          cursor += rowsFromMatch[0].length;
          skippedLeading = true;
          continue;
        }
        const latOnlyMatch = leadRest.match(/^(?:LATERAL|ONLY)\b/i);
        if (latOnlyMatch) {
          const after = skipWs(segment, cursor + latOnlyMatch[0].length);
          const afterRest = segment.slice(after);
          if (
            afterRest.startsWith('(') ||
            (qualifiedIdentRegex.test(afterRest) &&
              !nonAliasKeywords.has((afterRest.match(/^[a-zA-Z_][a-zA-Z0-9_]*/)?.[0] || '').toUpperCase()))
          ) {
            cursor = after;
            skippedLeading = true;
          }
        }
      }

      cursor = skipWs(segment, cursor);
      if (cursor >= segment.length) break;
      const ch = segment[cursor];
      if (ch === ')' || ch === ';') break;

      if (ch === '(') {
        const closeIdx = findMatchingParen(segment, cursor);
        const inner = segment.slice(cursor + 1, closeIdx);
        cursor = closeIdx < segment.length ? closeIdx + 1 : segment.length;

        const beforeCount = refs.length;
        if (!/^\s*(?:SELECT|WITH|VALUES)\b/i.test(inner)) {
          parseFromClause(inner, 0);
        }

        cursor = skipModifiers(segment, cursor);
        const aliasRes = consumeOptionalAlias(segment, cursor);
        cursor = aliasRes.nextPos;
        cursor = skipModifiers(segment, cursor);

        if (aliasRes.alias && refs.length === beforeCount + 1 && !refs[beforeCount].alias) {
          const target = refs[beforeCount];
          target.alias = aliasRes.alias;
          const keyWithAlias = `${(target.qualifiers || []).join('.')}.${target.tableName}|${target.alias}|${target.isFunction ? '1' : '0'}`;
          seen.add(keyWithAlias);
        }
      } else {
        const rest = segment.slice(cursor);
        const qm = qualifiedIdentRegex.exec(rest);
        if (!qm) break;

        const rawQual = qm[1];
        if (!rawQual.includes('.') && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(rawQual)) {
          if (nonAliasKeywords.has(rawQual.toUpperCase())) break;
        }

        const parts = extractIdentifierParts(rawQual);
        if (parts.length === 0) break;
        const tableName = parts[parts.length - 1];
        const qualifiers = parts.slice(0, -1);
        const schemaName = qualifiers[qualifiers.length - 1];

        cursor += rawQual.length;
        cursor = skipWs(segment, cursor);

        if (cursor < segment.length && segment[cursor] === '(') {
          const closeIdx = findMatchingParen(segment, cursor);
          cursor = closeIdx < segment.length ? closeIdx + 1 : segment.length;
          cursor = skipModifiers(segment, cursor);
          const aliasRes = consumeOptionalAlias(segment, cursor);
          cursor = aliasRes.nextPos;
          cursor = skipModifiers(segment, cursor);
          addRef({
            tableName,
            ...(schemaName ? { schemaName } : {}),
            ...(qualifiers.length > 0 ? { qualifiers } : {}),
            ...(aliasRes.alias ? { alias: aliasRes.alias } : {}),
            isFunction: true,
          });
        } else {
          cursor = skipModifiers(segment, cursor);
          const aliasRes = consumeOptionalAlias(segment, cursor);
          cursor = aliasRes.nextPos;
          cursor = skipModifiers(segment, cursor);
          addRef({
            tableName,
            ...(schemaName ? { schemaName } : {}),
            ...(qualifiers.length > 0 ? { qualifiers } : {}),
            ...(aliasRes.alias ? { alias: aliasRes.alias } : {}),
          });
        }
      }

      // Post-factor loop: handle ',', JOIN/APPLY operators, USING (...), and ON <expr>
      let continueFromList = false;
      while (cursor < segment.length) {
        cursor = skipWs(segment, cursor);
        if (cursor >= segment.length) break;

        if (segment[cursor] === ',') {
          cursor += 1;
          continueFromList = true;
          break;
        }

        const postRest = segment.slice(cursor);
        const joinMatch = joinOpRegex.exec(postRest);
        if (joinMatch) {
          cursor += joinMatch[0].length;
          continueFromList = true;
          break;
        }

        if (/^USING\b/i.test(postRest)) {
          cursor += 5;
          cursor = skipWs(segment, cursor);
          if (cursor < segment.length && segment[cursor] === '(') {
            const closeIdx = findMatchingParen(segment, cursor);
            cursor = closeIdx < segment.length ? closeIdx + 1 : segment.length;
          }
          continue;
        }

        if (/^ON\b/i.test(postRest)) {
          cursor += 2;
          let depth = 0;
          while (cursor < segment.length) {
            const c = segment[cursor];
            if (c === '"' || c === '[' || c === '`') {
              cursor = skipQuotedIdentifier(segment, cursor);
              continue;
            }
            if (c === '(') {
              depth++;
              cursor++;
              continue;
            }
            if (c === ')') {
              if (depth === 0) break;
              depth--;
              cursor++;
              continue;
            }
            if (depth === 0) {
              if (c === ',' || c === ';') break;
              const isWordBoundary =
                (cursor === 0 || !/[a-zA-Z0-9_]/.test(segment[cursor - 1])) &&
                /[a-zA-Z_]/.test(c);
              if (isWordBoundary) {
                const ahead = segment.slice(cursor);
                if (joinOpRegex.test(ahead) || clauseBoundaryRegex.test(ahead)) {
                  break;
                }
              }
            }
            cursor++;
          }
          continue;
        }

        break;
      }

      if (!continueFromList) break;
    }
  };

  // Walk SQL outside quoted identifiers to locate FROM, JOIN, and CROSS/OUTER APPLY at any nesting depth
  const parenFuncStack: Array<string | null> = [];
  let lastWordUpper: string | null = null;
  let i = 0;
  while (i < noStringSql.length) {
    const ch = noStringSql[i];
    if (ch === '"' || ch === '[' || ch === '`') {
      i = skipQuotedIdentifier(noStringSql, i);
      lastWordUpper = null;
      continue;
    }
    if (ch === '(') {
      parenFuncStack.push(lastWordUpper);
      lastWordUpper = null;
      i++;
      continue;
    }
    if (ch === ')') {
      if (parenFuncStack.length > 0) parenFuncStack.pop();
      lastWordUpper = null;
      i++;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch) && (i === 0 || !/[a-zA-Z0-9_]/.test(noStringSql[i - 1]))) {
      let end = i + 1;
      while (end < noStringSql.length && /[a-zA-Z0-9_]/.test(noStringSql[end])) end++;
      const wordUpper = noStringSql.slice(i, end).toUpperCase();
      const priorWord = lastWordUpper;

      if (wordUpper === 'FROM') {
        const topFunc = parenFuncStack[parenFuncStack.length - 1] ?? null;
        const isFuncFrom = topFunc !== null && functionFromKeywords.has(topFunc);
        const isDistinctOrRowsFrom = priorWord === 'DISTINCT' || priorWord === 'ROWS';
        if (!isFuncFrom && !isDistinctOrRowsFrom) {
          parseFromClause(noStringSql, end);
        }
      } else if (wordUpper === 'JOIN') {
        parseFromClause(noStringSql, end);
      } else if (wordUpper === 'APPLY' && (priorWord === 'CROSS' || priorWord === 'OUTER')) {
        parseFromClause(noStringSql, end);
      }

      lastWordUpper = wordUpper;
      i = end;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastWordUpper = null;
    }
    i++;
  }

  return refs;
}

/**
 * Extracts CTE names declared in WITH ... clauses so they are not treated as physical tables/views.
 */
export function extractCteNames(noStringSql: string): Set<string> {
  const cteNames = new Set<string>();
  const withRe = /\bWITH\b(?:\s+RECURSIVE\b)?/gi;
  let wm: RegExpExecArray | null;
  while ((wm = withRe.exec(noStringSql)) !== null) {
    let cursor = wm.index + wm[0].length;
    while (cursor < noStringSql.length) {
      const rest = noStringSql.slice(cursor);
      const nameMatch = rest.match(
        new RegExp(
          `^\\s*(${IDENT_PART})\\s*(?:\\([^)]*\\)\\s*)?AS(?:\\s+(?:NOT\\s+)?MATERIALIZED)?\\s*\\(`,
          'i'
        )
      );
      if (!nameMatch) break;

      cteNames.add(unquoteIdentifier(nameMatch[1]));
      const openIdx = cursor + nameMatch[0].length - 1;
      const closeIdx = findMatchingParen(noStringSql, openIdx);
      cursor = closeIdx < noStringSql.length ? closeIdx + 1 : noStringSql.length;

      const commaMatch = noStringSql.slice(cursor).match(/^\s*,/);
      if (!commaMatch) break;
      cursor += commaMatch[0].length;
    }
  }

  return cteNames;
}

/**
 * Extracts referenced collection names from a SQL query, excluding CTE aliases and comments/literals.
 */
export function extractReferencedCollections(rawQuery: string, knownCollections: Iterable<string>): string[] {
  if (typeof rawQuery !== 'string' || !rawQuery.trim()) {
    return [];
  }
  const knownSet = new Set(
    Array.from(knownCollections, (name) => String(name).trim().toLowerCase())
  );
  const noStringSql = stripCommentsAndStringLiteralsOnly(rawQuery);
  const cteNames = extractCteNames(noStringSql);
  const refs = extractTableReferences(noStringSql);
  const found = new Set<string>();

  for (const ref of refs) {
    if (!ref.isFunction && !cteNames.has(ref.tableName) && knownSet.has(ref.tableName)) {
      found.add(ref.tableName);
    }
  }
  return Array.from(found);
}
