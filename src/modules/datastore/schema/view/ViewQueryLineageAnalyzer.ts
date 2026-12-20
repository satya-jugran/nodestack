import { CollectionModel } from '../models/Collection';
import { unquoteIdentifier } from './ViewQueryLexer';
import { parseFromTokens } from './ViewQueryLineageFromParser';
import {
  ResolvedColumnRef,
  applyColumnAliases,
  buildAnalyzedRelation,
  buildBaseRelations,
  cloneSourceFieldWithoutAuthLinks,
  getSingleAuthCollection,
  mergeCompoundBranches,
  resolveColumnRef,
} from './ViewQueryLineageRelations';
import {
  AnalyzedColumn,
  AnalyzedRelation,
  CLAUSE_BOUNDARY_KEYWORDS,
  MAX_ANALYSIS_DEPTH,
  PendingLinkage,
  PositionedToken,
  SQL_IDENT_KEYWORDS,
  ScopeBinding,
  findMatchingCloseParen,
  isKeyword,
  isPunct,
  isQualifiedIdentSequence,
  isQuotedIdent,
  parseColumnRefTokens,
  parseIdentList,
  rawSliceForTokens,
  splitAliasFromItem,
  splitTopLevelCommas,
  tokenizeWithPositions,
  unwrapOuterParens,
} from './ViewQueryLineageTokens';

export type { AnalyzedColumn, AnalyzedRelation };

class LineageContext {
  private seq = 0;

  constructor(
    private readonly sql: string,
    private readonly baseRelations: Map<string, AnalyzedRelation>
  ) {}

  public nextBindingKey = (name: string): string => `${name}#${++this.seq}`;

  public analyzeQueryTokens = (
    tokens: PositionedToken[],
    cteScope: Map<string, AnalyzedRelation>,
    outerBindings: ScopeBinding[],
    depth = 0
  ): AnalyzedRelation => {
    if (depth > MAX_ANALYSIS_DEPTH || tokens.length === 0) {
      return buildAnalyzedRelation([]);
    }

    const work = unwrapOuterParens(tokens);
    if (work.length === 0) {
      return buildAnalyzedRelation([]);
    }

    const localCteScope = new Map(cteScope);
    let cursor = 0;

    if (isKeyword(work[0], 'WITH')) {
      cursor = 1;
      let isRecursive = false;
      if (isKeyword(work[cursor], 'RECURSIVE')) {
        isRecursive = true;
        cursor++;
      }

      while (cursor < work.length) {
        const nameTok = work[cursor];
        if (!nameTok || nameTok.kind !== 'ident') break;
        const cteNameLower = unquoteIdentifier(nameTok.text);
        cursor++;

        let colAliases: string[] | undefined;
        if (isPunct(work[cursor], '(')) {
          const closeIdx = findMatchingCloseParen(work, cursor);
          colAliases = parseIdentList(work.slice(cursor + 1, closeIdx));
          cursor = closeIdx < work.length ? closeIdx + 1 : work.length;
        }

        if (!isKeyword(work[cursor], 'AS')) break;
        cursor++;

        if (isKeyword(work[cursor], 'NOT') && isKeyword(work[cursor + 1], 'MATERIALIZED')) {
          cursor += 2;
        } else if (isKeyword(work[cursor], 'MATERIALIZED')) {
          cursor++;
        }

        if (!isPunct(work[cursor], '(')) break;
        const bodyClose = findMatchingCloseParen(work, cursor);
        const bodyTokens = work.slice(cursor + 1, bodyClose);
        cursor = bodyClose < work.length ? bodyClose + 1 : work.length;

        let cteRel = this.analyzeQueryTokens(bodyTokens, localCteScope, outerBindings, depth + 1);
        if (colAliases && colAliases.length > 0) {
          cteRel = applyColumnAliases(cteRel, colAliases);
        }
        localCteScope.set(cteNameLower, cteRel);

        if (isRecursive) {
          let pass2Rel = this.analyzeQueryTokens(bodyTokens, localCteScope, outerBindings, depth + 1);
          if (colAliases && colAliases.length > 0) {
            pass2Rel = applyColumnAliases(pass2Rel, colAliases);
          }
          localCteScope.set(cteNameLower, pass2Rel);
        }

        if (isPunct(work[cursor], ',')) {
          cursor++;
          continue;
        }
        break;
      }
    }

    const mainTokens = unwrapOuterParens(work.slice(cursor));
    if (mainTokens.length === 0) {
      return buildAnalyzedRelation([]);
    }

    const branches: PositionedToken[][] = [];
    let branchStart = 0;
    let pDepth = 0;
    for (let i = 0; i < mainTokens.length; i++) {
      const tok = mainTokens[i];
      if (isPunct(tok, '(')) {
        pDepth++;
        continue;
      }
      if (isPunct(tok, ')')) {
        if (pDepth > 0) pDepth--;
        continue;
      }
      if (
        pDepth === 0 &&
        (isKeyword(tok, 'UNION') || isKeyword(tok, 'INTERSECT') || isKeyword(tok, 'EXCEPT'))
      ) {
        if (i > branchStart) branches.push(mainTokens.slice(branchStart, i));
        if (isKeyword(mainTokens[i + 1], 'ALL') || isKeyword(mainTokens[i + 1], 'DISTINCT')) {
          i++;
        }
        branchStart = i + 1;
      }
    }
    if (branchStart < mainTokens.length) {
      branches.push(mainTokens.slice(branchStart));
    }

    if (branches.length === 0) {
      return buildAnalyzedRelation([]);
    }

    if (branches.length === 1) {
      const single = unwrapOuterParens(branches[0]);
      if (isKeyword(single[0], 'WITH')) {
        return this.analyzeQueryTokens(single, localCteScope, outerBindings, depth + 1);
      }
      return this.analyzeSingleSelectTokens(single, localCteScope, outerBindings, depth);
    }

    const branchRels = branches.map((b) =>
      this.analyzeQueryTokens(b, localCteScope, outerBindings, depth + 1)
    );
    return mergeCompoundBranches(branchRels);
  };

  private analyzeSingleSelectTokens(
    tokens: PositionedToken[],
    cteScope: Map<string, AnalyzedRelation>,
    outerBindings: ScopeBinding[],
    depth: number
  ): AnalyzedRelation {
    if (tokens.length === 0 || !isKeyword(tokens[0], 'SELECT')) {
      return buildAnalyzedRelation([]);
    }

    let cursor = 1;
    if (isKeyword(tokens[cursor], 'DISTINCT')) {
      cursor++;
      if (isKeyword(tokens[cursor], 'ON') && isPunct(tokens[cursor + 1], '(')) {
        const close = findMatchingCloseParen(tokens, cursor + 1);
        cursor = close < tokens.length ? close + 1 : tokens.length;
      }
    } else if (isKeyword(tokens[cursor], 'ALL')) {
      cursor++;
    }

    if (isKeyword(tokens[cursor], 'TOP')) {
      cursor++;
      if (isPunct(tokens[cursor], '(')) {
        const close = findMatchingCloseParen(tokens, cursor);
        cursor = close < tokens.length ? close + 1 : tokens.length;
      } else if (cursor < tokens.length) {
        cursor++;
      }
      if (isKeyword(tokens[cursor], 'PERCENT')) cursor++;
      if (isKeyword(tokens[cursor], 'WITH') && isKeyword(tokens[cursor + 1], 'TIES')) cursor += 2;
    }

    let pDepth = 0;
    let fromIdx = -1;
    let selectEndIdx = tokens.length;
    for (let i = cursor; i < tokens.length; i++) {
      const t = tokens[i];
      if (isPunct(t, '(')) {
        pDepth++;
        continue;
      }
      if (isPunct(t, ')')) {
        if (pDepth > 0) pDepth--;
        continue;
      }
      if (pDepth === 0) {
        if (
          isKeyword(t, 'FROM') &&
          !isKeyword(tokens[i - 1], 'DISTINCT') &&
          !isKeyword(tokens[i - 1], 'ROWS')
        ) {
          fromIdx = i;
          selectEndIdx = i;
          break;
        }
        if (t.kind === 'ident' && !isQuotedIdent(t) && CLAUSE_BOUNDARY_KEYWORDS.has(t.text.toUpperCase())) {
          selectEndIdx = i;
          break;
        }
      }
    }

    const selectListTokens = tokens.slice(cursor, selectEndIdx);
    let fromTokens: PositionedToken[] = [];
    if (fromIdx >= 0) {
      let fromEnd = tokens.length;
      pDepth = 0;
      for (let i = fromIdx + 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (isPunct(t, '(')) {
          pDepth++;
          continue;
        }
        if (isPunct(t, ')')) {
          if (pDepth > 0) pDepth--;
          continue;
        }
        if (
          pDepth === 0 &&
          t.kind === 'ident' &&
          !isQuotedIdent(t) &&
          CLAUSE_BOUNDARY_KEYWORDS.has(t.text.toUpperCase())
        ) {
          fromEnd = i;
          break;
        }
      }
      fromTokens = tokens.slice(fromIdx + 1, fromEnd);
    }

    const localBindings = parseFromTokens({
      fromTokens,
      cteScope,
      outerBindings,
      depth,
      baseRelations: this.baseRelations,
      nextBindingKey: this.nextBindingKey,
      analyzeSubquery: this.analyzeQueryTokens,
    });

    const selectItems = splitTopLevelCommas(selectListTokens);
    const columns: AnalyzedColumn[] = [];
    const projectedColByBinding = new Map<string, string>();
    const pendingLinks: PendingLinkage[] = [];
    let hasUnexpandedWildcard = false;

    const recordProjectedCol = (bindingKey: string, sourceColLower: string, outName: string) => {
      if (!outName) return;
      const key = `${bindingKey}.${sourceColLower}`;
      if (!projectedColByBinding.has(key)) {
        projectedColByBinding.set(key, outName);
      }
    };

    const expandBindingColumns = (binding: ScopeBinding) => {
      if (!binding.relation) {
        hasUnexpandedWildcard = true;
        return;
      }
      for (const rc of binding.relation.columns) {
        const colIdx = columns.length;
        const outName = rc.outputName;
        recordProjectedCol(binding.bindingKey, outName.toLowerCase(), outName);
        columns.push({
          outputName: outName,
          rawExpr: rc.rawExpr,
          ...(rc.sourceField ? { sourceField: cloneSourceFieldWithoutAuthLinks(rc.sourceField) } : {}),
          ...(rc.hidden ? { hidden: true } : {}),
          ...(rc.authEmail ? { authEmail: true } : {}),
          ...(rc.authCollection ? { authCollection: rc.authCollection } : {}),
        });
        if (rc.authEmail) {
          pendingLinks.push({
            colIndex: colIdx,
            bindingKey: binding.bindingKey,
            neededIdCol: rc.authIdField?.toLowerCase(),
            neededVisCol: rc.authEmailVisibilityField?.toLowerCase(),
          });
        }
      }
    };

    for (const itemTokens of selectItems) {
      if (itemTokens.length === 0) continue;

      if (itemTokens.length === 1 && isPunct(itemTokens[0], '*')) {
        if (localBindings.length === 0) {
          hasUnexpandedWildcard = true;
          continue;
        }
        for (const b of localBindings) expandBindingColumns(b);
        continue;
      }

      if (
        itemTokens.length >= 3 &&
        isPunct(itemTokens[itemTokens.length - 1], '*') &&
        isPunct(itemTokens[itemTokens.length - 2], '.')
      ) {
        const qualTokens = itemTokens.slice(0, -2);
        if (isQualifiedIdentSequence(qualTokens)) {
          const qualifierLower = unquoteIdentifier(qualTokens[qualTokens.length - 1].text);
          const matchingBindings = localBindings.filter((b) => b.bindingName === qualifierLower);
          if (matchingBindings.length === 1 && matchingBindings[0].relation) {
            expandBindingColumns(matchingBindings[0]);
          } else {
            hasUnexpandedWildcard = true;
          }
          continue;
        }
      }

      const { exprTokens, explicitOutputName } = splitAliasFromItem(itemTokens);
      if (exprTokens.length === 0) continue;

      const coreTokens = unwrapOuterParens(exprTokens);
      const rawExpr = rawSliceForTokens(this.sql, exprTokens);
      const colRef = parseColumnRefTokens(coreTokens);

      if (colRef) {
        const outputName = explicitOutputName || colRef.columnOriginal;
        const resolved = resolveColumnRef(colRef, localBindings, outerBindings);

        if (resolved.kind === 'unique_local') {
          const { binding, col: rc } = resolved;
          const colIdx = columns.length;
          recordProjectedCol(binding.bindingKey, colRef.columnLower, outputName);
          columns.push({
            outputName,
            rawExpr,
            ...(rc.sourceField ? { sourceField: cloneSourceFieldWithoutAuthLinks(rc.sourceField) } : {}),
            ...(rc.hidden ? { hidden: true } : {}),
            ...(rc.authEmail ? { authEmail: true } : {}),
            ...(rc.authCollection ? { authCollection: rc.authCollection } : {}),
          });
          if (rc.authEmail) {
            pendingLinks.push({
              colIndex: colIdx,
              bindingKey: binding.bindingKey,
              neededIdCol: rc.authIdField?.toLowerCase(),
              neededVisCol: rc.authEmailVisibilityField?.toLowerCase(),
            });
          }
          continue;
        }

        if (resolved.kind === 'unique_outer') {
          const { col: rc } = resolved;
          columns.push({
            outputName,
            rawExpr,
            ...(rc.sourceField ? { sourceField: cloneSourceFieldWithoutAuthLinks(rc.sourceField) } : {}),
            ...(rc.hidden ? { hidden: true } : {}),
            ...(rc.authEmail ? { authEmail: true } : {}),
            ...(rc.authCollection ? { authCollection: rc.authCollection } : {}),
          });
          continue;
        }

        if (resolved.kind === 'ambiguous') {
          const authMatches = resolved.matches.filter((m) => m.col.authEmail);
          const anyHidden = resolved.matches.some((m) => m.col.hidden);
          const singleAuthCol = getSingleAuthCollection(authMatches.map((m) => m.col.authCollection));
          columns.push({
            outputName,
            rawExpr,
            ...(anyHidden ? { hidden: true } : {}),
            ...(authMatches.length > 0 ? { authEmail: true } : {}),
            ...(singleAuthCol ? { authCollection: singleAuthCol } : {}),
          });
          continue;
        }

        columns.push({ outputName, rawExpr });
        continue;
      }

      const exprResult = this.analyzeExpressionTokens(
        exprTokens,
        localBindings,
        outerBindings,
        cteScope,
        depth
      );
      const colIdx = columns.length;
      columns.push({
        outputName: explicitOutputName,
        rawExpr,
        ...(exprResult.authEmail ? { authEmail: true } : {}),
        ...(exprResult.authCollection ? { authCollection: exprResult.authCollection } : {}),
      });
      if (exprResult.singleLocalLink) {
        pendingLinks.push({
          colIndex: colIdx,
          bindingKey: exprResult.singleLocalLink.bindingKey,
          neededIdCol: exprResult.singleLocalLink.neededIdCol,
          neededVisCol: exprResult.singleLocalLink.neededVisCol,
        });
      }
    }

    for (const link of pendingLinks) {
      const col = columns[link.colIndex];
      if (!col || !col.authEmail) continue;
      if (link.neededIdCol) {
        const mappedIdCol = projectedColByBinding.get(`${link.bindingKey}.${link.neededIdCol}`);
        if (mappedIdCol) col.authIdField = mappedIdCol;
      }
      if (link.neededVisCol) {
        const mappedVisCol = projectedColByBinding.get(`${link.bindingKey}.${link.neededVisCol}`);
        if (mappedVisCol) col.authEmailVisibilityField = mappedVisCol;
      }
    }

    return buildAnalyzedRelation(columns, hasUnexpandedWildcard);
  }

  private analyzeExpressionTokens(
    exprTokens: PositionedToken[],
    localBindings: ScopeBinding[],
    outerBindings: ScopeBinding[],
    cteScope: Map<string, AnalyzedRelation>,
    depth: number
  ): {
    authEmail: boolean;
    authCollection?: string;
    singleLocalLink?: { bindingKey: string; neededIdCol?: string; neededVisCol?: string };
  } {
    let hasAuthEmail = false;
    let ambiguousSource = false;
    const authCollections: Array<string | undefined> = [];
    const localLinks: Array<{ bindingKey: string; neededIdCol?: string; neededVisCol?: string }> = [];
    const combinedOuter = [...outerBindings, ...localBindings];

    const recordResolvedAuthMatch = (resolved: ResolvedColumnRef) => {
      if (resolved.kind === 'unique_local' && resolved.col.authEmail) {
        hasAuthEmail = true;
        authCollections.push(resolved.col.authCollection);
        localLinks.push({
          bindingKey: resolved.binding.bindingKey,
          neededIdCol: resolved.col.authIdField?.toLowerCase(),
          neededVisCol: resolved.col.authEmailVisibilityField?.toLowerCase(),
        });
      } else if (resolved.kind === 'unique_outer' && resolved.col.authEmail) {
        hasAuthEmail = true;
        ambiguousSource = true;
        authCollections.push(resolved.col.authCollection);
      } else if (resolved.kind === 'ambiguous') {
        const authHits = resolved.matches.filter((m) => m.col.authEmail);
        if (authHits.length > 0) {
          hasAuthEmail = true;
          ambiguousSource = true;
          for (const h of authHits) authCollections.push(h.col.authCollection);
        }
      }
    };

    for (let i = 0; i < exprTokens.length; i++) {
      const tok = exprTokens[i];

      if (isPunct(tok, '(')) {
        const closeIdx = findMatchingCloseParen(exprTokens, i);
        const inner = exprTokens.slice(i + 1, closeIdx);
        const unwrapped = unwrapOuterParens(inner);
        if (isKeyword(unwrapped[0], 'SELECT') || isKeyword(unwrapped[0], 'WITH')) {
          const subRel = this.analyzeQueryTokens(inner, cteScope, combinedOuter, depth + 1);
          for (const sc of subRel.columns) {
            if (sc.authEmail) {
              hasAuthEmail = true;
              ambiguousSource = true;
              authCollections.push(sc.authCollection);
            }
          }
          i = closeIdx;
          continue;
        }
      }

      if (tok.kind !== 'ident') continue;

      if (
        isPunct(exprTokens[i + 1], '.') &&
        exprTokens[i + 2]?.kind === 'ident' &&
        !isPunct(exprTokens[i + 3], '(')
      ) {
        let endChain = i + 2;
        while (isPunct(exprTokens[endChain + 1], '.') && exprTokens[endChain + 2]?.kind === 'ident') {
          endChain += 2;
        }
        if (!isPunct(exprTokens[endChain + 1], '(')) {
          const qualLower = unquoteIdentifier(exprTokens[endChain - 2].text);
          const colLower = unquoteIdentifier(exprTokens[endChain].text);
          recordResolvedAuthMatch(
            resolveColumnRef({ qualifierLower: qualLower, columnLower: colLower }, localBindings, outerBindings)
          );
          i = endChain;
          continue;
        }
      }

      const prev = exprTokens[i - 1];
      const next = exprTokens[i + 1];
      if (isPunct(prev, '.') || isPunct(next, '.') || isPunct(next, '(')) continue;
      if (!isQuotedIdent(tok) && SQL_IDENT_KEYWORDS.has(tok.text.toUpperCase())) continue;

      recordResolvedAuthMatch(
        resolveColumnRef({ columnLower: unquoteIdentifier(tok.text) }, localBindings, outerBindings)
      );
    }

    if (!hasAuthEmail) {
      return { authEmail: false };
    }

    const authCollection = getSingleAuthCollection(authCollections);
    let singleLocalLink: { bindingKey: string; neededIdCol?: string; neededVisCol?: string } | undefined;
    if (!ambiguousSource && localLinks.length > 0) {
      const first = localLinks[0];
      const allMatch = localLinks.every(
        (l) =>
          l.bindingKey === first.bindingKey &&
          l.neededIdCol === first.neededIdCol &&
          l.neededVisCol === first.neededVisCol
      );
      if (allMatch) singleLocalLink = first;
    }

    return {
      authEmail: true,
      ...(authCollection ? { authCollection } : {}),
      ...(singleLocalLink ? { singleLocalLink } : {}),
    };
  }
}

export function analyzeViewQueryLineage(
  selectSql: string,
  existingCollections: CollectionModel[]
): AnalyzedRelation {
  if (typeof selectSql !== 'string' || !selectSql.trim()) {
    return buildAnalyzedRelation([]);
  }
  const tokens = tokenizeWithPositions(selectSql);
  if (tokens.length === 0) {
    return buildAnalyzedRelation([]);
  }
  const baseRelations = buildBaseRelations(existingCollections);
  const ctx = new LineageContext(selectSql, baseRelations);
  return ctx.analyzeQueryTokens(tokens, new Map(), [], 0);
}
