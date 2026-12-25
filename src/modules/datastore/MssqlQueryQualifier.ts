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
  type SqlToken,
} from './schema/view/ViewQueryLexer';
import { extractCteNames } from './schema/view/ViewQueryReferenceExtractor';

const SKIP_TABLE_KEYWORDS = new Set(['VALUES', 'SELECT', 'SET', 'INSERTED', 'DELETED', 'AS']);

interface QualifierContext {
  readonly schema: string;
  readonly tokens: SqlToken[];
  readonly activeIndices: number[];
  readonly cteNames: ReadonlySet<string>;
  readonly parenFuncStack: Array<string | null>;
  readonly visitedJoinOps: Set<number>;
}

/**
 * Rewrites unqualified table/view references in MSSQL statements to `[schema].[table]`
 * while preserving CTEs, system catalogs, temp tables, TVFs, and string/comment literals.
 */
export class MssqlQueryQualifier {
  public static unquoteIdentifier(raw: string): string {
    const t = raw.trim();
    if (t.startsWith('[') && t.endsWith(']') && t.length >= 2) {
      return t.slice(1, -1).replace(/\]\]/g, ']');
    }
    if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
      return t.slice(1, -1).replace(/""/g, '"');
    }
    if (t.startsWith('`') && t.endsWith('`') && t.length >= 2) {
      return t.slice(1, -1).replace(/``/g, '`');
    }
    return t;
  }

  public static qualify(sql: string, schemaName?: string): string {
    if (!schemaName || schemaName === 'dbo') {
      return sql;
    }

    const noStringSql = stripCommentsAndStringLiteralsOnly(sql, 'mssql');
    const tokens = tokenizeSql(sql);
    const activeIndices = this.collectActiveIndices(tokens);
    const ctx: QualifierContext = {
      schema: schemaName,
      tokens,
      activeIndices,
      cteNames: extractCteNames(noStringSql),
      parenFuncStack: [],
      visitedJoinOps: new Set<number>(),
    };

    let lastWordUpper: string | null = null;
    for (let n = 0; n < activeIndices.length; n++) {
      const tokIdx = activeIndices[n];
      const tok = tokens[tokIdx];

      if (tok.text === '(') {
        ctx.parenFuncStack.push(lastWordUpper);
        lastWordUpper = null;
        continue;
      }
      if (tok.text === ')') {
        ctx.parenFuncStack.pop();
        lastWordUpper = null;
        continue;
      }
      if (tok.kind !== 'ident') {
        lastWordUpper = null;
        continue;
      }

      const upper = tok.text.toUpperCase();
      const unquoted = isUnquotedSqlIdent(tokens, activeIndices, n);
      lastWordUpper = unquoted ? upper : null;
      const prevIsDot = n > 0 && tokens[activeIndices[n - 1]].text === '.';
      if (!unquoted || prevIsDot) continue;

      const prevUpper = this.getPreviousIdentUpper(ctx, n);
      this.handleKeyword(ctx, n, tokIdx, upper, prevUpper);
    }

    return tokens.map((t) => t.text).join('');
  }

  private static collectActiveIndices(tokens: readonly SqlToken[]): number[] {
    const activeIndices: number[] = [];
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx];
      if (tok.kind === 'ws') continue;
      if (tok.kind === 'verbatim' && (tok.text.startsWith('--') || tok.text.startsWith('/*'))) {
        continue;
      }
      activeIndices.push(idx);
    }
    return activeIndices;
  }

  private static getPreviousIdentUpper(ctx: QualifierContext, n: number): string {
    if (n <= 0) return '';
    const prevTok = ctx.tokens[ctx.activeIndices[n - 1]];
    return prevTok.kind === 'ident' ? prevTok.text.toUpperCase() : '';
  }

  private static handleKeyword(
    ctx: QualifierContext,
    n: number,
    tokIdx: number,
    upper: string,
    prevUpper: string
  ): void {
    if (upper === 'SCHEMA_NAME') {
      this.qualifySchemaNameCall(ctx, n, tokIdx);
      return;
    }
    if (upper === 'OBJECT_ID' || upper === 'IDENT_CURRENT') {
      this.qualifyObjectIdCall(ctx, n);
      return;
    }
    if (upper === 'CHECKIDENT' && prevUpper === 'DBCC') {
      this.qualifyObjectIdCall(ctx, n);
      return;
    }
    if (upper === 'IDENTITY_INSERT' && prevUpper === 'SET') {
      this.qualifyNextIfBareTable(ctx, n + 1);
      return;
    }
    if (upper === 'TRIGGER') {
      this.qualifyTriggerKeyword(ctx, n, prevUpper);
      return;
    }
    const isApply = upper === 'APPLY' && (prevUpper === 'CROSS' || prevUpper === 'OUTER');
    if (upper === 'FROM' || upper === 'JOIN' || isApply) {
      this.qualifyFromJoinApply(ctx, n, upper, prevUpper);
      return;
    }
    if (
      upper === 'INTO' ||
      (upper === 'UPDATE' &&
        prevUpper !== 'ON' &&
        prevUpper !== 'AFTER' &&
        prevUpper !== 'FOR' &&
        prevUpper !== 'INSTEAD')
    ) {
      this.qualifyNextIfBareTable(ctx, n + 1);
      return;
    }
    if (upper === 'TABLE' || upper === 'VIEW') {
      this.qualifyTableOrViewKeyword(ctx, n);
      return;
    }
    if (upper === 'MERGE') {
      this.qualifyMergeTarget(ctx, n);
      return;
    }
    if (upper === 'CREATE') {
      this.qualifyCreateIndex(ctx, n);
    }
  }

  private static qualifyTableToken(ctx: QualifierContext, tokIdx: number): void {
    const tok = ctx.tokens[tokIdx];
    if (tok.kind !== 'ident') return;
    const cleanTable = this.unquoteIdentifier(tok.text);
    const upper = cleanTable.toUpperCase();
    if (
      !cleanTable ||
      ctx.cteNames.has(cleanTable.toLowerCase()) ||
      cleanTable.startsWith('sys') ||
      upper.startsWith('INFORMATION_SCHEMA') ||
      SKIP_TABLE_KEYWORDS.has(upper) ||
      cleanTable.startsWith('#')
    ) {
      return;
    }
    ctx.tokens[tokIdx] = { ...tok, text: `[${ctx.schema}].[${cleanTable}]` };
  }

  private static isAlreadyQualified(ctx: QualifierContext, pos: number): boolean {
    const prevIsDot = pos > 0 && ctx.tokens[ctx.activeIndices[pos - 1]].text === '.';
    const nextText =
      pos + 1 < ctx.activeIndices.length ? ctx.tokens[ctx.activeIndices[pos + 1]].text : '';
    return prevIsDot || nextText === '.';
  }

  private static qualifyNextIfBareTable(ctx: QualifierContext, targetPos: number): void {
    if (
      targetPos < ctx.activeIndices.length &&
      ctx.tokens[ctx.activeIndices[targetPos]].kind === 'ident' &&
      !this.isAlreadyQualified(ctx, targetPos)
    ) {
      this.qualifyTableToken(ctx, ctx.activeIndices[targetPos]);
    }
  }

  private static qualifySchemaNameCall(ctx: QualifierContext, n: number, tokIdx: number): void {
    if (
      n + 2 >= ctx.activeIndices.length ||
      ctx.tokens[ctx.activeIndices[n + 1]].text !== '(' ||
      ctx.tokens[ctx.activeIndices[n + 2]].text !== ')'
    ) {
      return;
    }
    ctx.tokens[tokIdx] = { kind: 'verbatim', text: `'${ctx.schema}'` };
    for (let k = tokIdx + 1; k <= ctx.activeIndices[n + 2]; k++) {
      ctx.tokens[k] = { ...ctx.tokens[k], text: '' };
    }
  }

  private static qualifyObjectIdCall(ctx: QualifierContext, n: number): void {
    if (n + 2 >= ctx.activeIndices.length || ctx.tokens[ctx.activeIndices[n + 1]].text !== '(') {
      return;
    }
    let litPos = n + 2;
    const candidate = ctx.tokens[ctx.activeIndices[litPos]];
    if (
      candidate.kind === 'ident' &&
      candidate.text.toUpperCase() === 'N' &&
      litPos + 1 < ctx.activeIndices.length
    ) {
      litPos += 1;
    }
    const litIdx = ctx.activeIndices[litPos];
    const litTok = ctx.tokens[litIdx];
    if (litTok.kind === 'verbatim' && litTok.text.startsWith("'") && litTok.text.endsWith("'")) {
      const inner = litTok.text.slice(1, -1);
      if (inner && !inner.includes('.') && !inner.startsWith('#')) {
        const clean = inner.replace(/[\[\]]/g, '');
        ctx.tokens[litIdx] = { ...litTok, text: `'[${ctx.schema}].[${clean}]'` };
      }
    }
  }

  private static qualifyFromJoinApply(
    ctx: QualifierContext,
    n: number,
    upper: string,
    prevUpper: string
  ): void {
    const isFrom = upper === 'FROM';
    if (isFrom) {
      const topFunc = ctx.parenFuncStack[ctx.parenFuncStack.length - 1] ?? null;
      if (topFunc !== null && SQL_FUNCTION_FROM_KEYWORDS.has(topFunc)) return;
      if (prevUpper === 'DISTINCT' || prevUpper === 'ROWS') return;
    } else if (ctx.visitedJoinOps.has(n)) {
      return;
    }

    let pos = n + 1;
    while (pos < ctx.activeIndices.length) {
      pos = skipLeadingFromModifiers(ctx.tokens, ctx.activeIndices, pos);
      if (pos >= ctx.activeIndices.length) break;

      const nextPos = this.consumeTableFactor(ctx, pos);
      if (nextPos === null) break;
      pos = nextPos;
      if (!isFrom) break;

      pos = advancePastUsingAndOn(ctx.tokens, ctx.activeIndices, pos);
      if (pos < ctx.activeIndices.length && ctx.tokens[ctx.activeIndices[pos]].text === ',') {
        pos += 1;
        continue;
      }
      const joinOp = matchSqlJoinOrApplyOperator(ctx.tokens, ctx.activeIndices, pos);
      if (!joinOp) break;
      ctx.visitedJoinOps.add(joinOp.opPos);
      pos = joinOp.nextPos;
    }
  }

  private static consumeTableFactor(ctx: QualifierContext, pos: number): number | null {
    const firstTok = ctx.tokens[ctx.activeIndices[pos]];
    if (firstTok.text === '(') {
      let next = skipSqlTokenParens(ctx.tokens, ctx.activeIndices, pos);
      next = skipSqlTokenModifiers(ctx.tokens, ctx.activeIndices, next);
      next = skipSqlTokenAlias(ctx.tokens, ctx.activeIndices, next);
      return skipSqlTokenModifiers(ctx.tokens, ctx.activeIndices, next);
    }

    if (firstTok.kind !== 'ident') return null;
    if (
      isUnquotedSqlIdent(ctx.tokens, ctx.activeIndices, pos) &&
      SQL_NON_ALIAS_KEYWORDS.has(firstTok.text.toUpperCase())
    ) {
      return null;
    }

    let lastIdentPos = pos;
    while (
      lastIdentPos + 2 < ctx.activeIndices.length &&
      ctx.tokens[ctx.activeIndices[lastIdentPos + 1]].text === '.' &&
      ctx.tokens[ctx.activeIndices[lastIdentPos + 2]].kind === 'ident'
    ) {
      lastIdentPos += 2;
    }

    const isTvf =
      lastIdentPos + 1 < ctx.activeIndices.length &&
      ctx.tokens[ctx.activeIndices[lastIdentPos + 1]].text === '(';
    let next: number;
    if (isTvf) {
      next = skipSqlTokenParens(ctx.tokens, ctx.activeIndices, lastIdentPos + 1);
    } else {
      if (lastIdentPos === pos) {
        this.qualifyTableToken(ctx, ctx.activeIndices[lastIdentPos]);
      }
      next = lastIdentPos + 1;
    }

    next = skipSqlTokenModifiers(ctx.tokens, ctx.activeIndices, next);
    next = skipSqlTokenAlias(ctx.tokens, ctx.activeIndices, next);
    return skipSqlTokenModifiers(ctx.tokens, ctx.activeIndices, next);
  }

  private static qualifyTriggerKeyword(
    ctx: QualifierContext,
    n: number,
    prevUpper: string
  ): void {
    let targetPos = n + 1;
    if (prevUpper === 'DROP') {
      if (
        targetPos + 1 < ctx.activeIndices.length &&
        isUnquotedSqlIdent(ctx.tokens, ctx.activeIndices, targetPos) &&
        ctx.tokens[ctx.activeIndices[targetPos]].text.toUpperCase() === 'IF' &&
        isUnquotedSqlIdent(ctx.tokens, ctx.activeIndices, targetPos + 1) &&
        ctx.tokens[ctx.activeIndices[targetPos + 1]].text.toUpperCase() === 'EXISTS'
      ) {
        targetPos += 2;
      }
      this.qualifyNextIfBareTable(ctx, targetPos);
      return;
    }

    if (prevUpper === 'CREATE' || prevUpper === 'ALTER') {
      this.qualifyNextIfBareTable(ctx, targetPos);
      // Advance past trigger identifier (whether bare or schema.trigger) to qualify `ON <table>`
      let p = targetPos;
      while (
        p + 2 < ctx.activeIndices.length &&
        ctx.tokens[ctx.activeIndices[p + 1]].text === '.' &&
        ctx.tokens[ctx.activeIndices[p + 2]].kind === 'ident'
      ) {
        p += 2;
      }
      const onPos = p + 1;
      if (
        onPos < ctx.activeIndices.length &&
        isUnquotedSqlIdent(ctx.tokens, ctx.activeIndices, onPos) &&
        ctx.tokens[ctx.activeIndices[onPos]].text.toUpperCase() === 'ON'
      ) {
        this.qualifyNextIfBareTable(ctx, onPos + 1);
      }
    }
  }

  private static qualifyTableOrViewKeyword(ctx: QualifierContext, n: number): void {
    let targetPos = n + 1;
    if (
      targetPos + 1 < ctx.activeIndices.length &&
      isUnquotedSqlIdent(ctx.tokens, ctx.activeIndices, targetPos) &&
      ctx.tokens[ctx.activeIndices[targetPos]].text.toUpperCase() === 'IF' &&
      isUnquotedSqlIdent(ctx.tokens, ctx.activeIndices, targetPos + 1) &&
      ctx.tokens[ctx.activeIndices[targetPos + 1]].text.toUpperCase() === 'EXISTS'
    ) {
      targetPos += 2;
    }
    this.qualifyNextIfBareTable(ctx, targetPos);
  }

  private static qualifyMergeTarget(ctx: QualifierContext, n: number): void {
    const nextPos = n + 1;
    if (nextPos >= ctx.activeIndices.length) return;
    const isInto =
      isUnquotedSqlIdent(ctx.tokens, ctx.activeIndices, nextPos) &&
      ctx.tokens[ctx.activeIndices[nextPos]].text.toUpperCase() === 'INTO';
    if (!isInto) {
      this.qualifyNextIfBareTable(ctx, nextPos);
    }
  }

  private static qualifyCreateIndex(ctx: QualifierContext, n: number): void {
    let p = n + 1;
    const matchWord = (words: readonly string[]): boolean =>
      p < ctx.activeIndices.length &&
      isUnquotedSqlIdent(ctx.tokens, ctx.activeIndices, p) &&
      words.includes(ctx.tokens[ctx.activeIndices[p]].text.toUpperCase());

    if (matchWord(['UNIQUE'])) p += 1;
    if (matchWord(['CLUSTERED', 'NONCLUSTERED'])) p += 1;
    if (!matchWord(['INDEX'])) return;
    p += 1;
    if (p >= ctx.activeIndices.length || ctx.tokens[ctx.activeIndices[p]].kind !== 'ident') return;
    p += 1;
    if (!matchWord(['ON'])) return;
    this.qualifyNextIfBareTable(ctx, p + 1);
  }
}
