import { FilterCodec } from '../records/FilterCodec';

export interface RuleEvaluationContext {
  auth?: {
    id: string;
    email?: string;
    isAdmin?: boolean;
    [key: string]: any;
  } | null;
  record?: Record<string, any>;
  data?: Record<string, any>;
  query?: Record<string, any>;
}

export class RuleEngine {
  /**
   * Extracts record field names referenced by a rule expression
   * (excluding literals and @request.* tokens).
   */
  public static extractReferencedFields(rule: string | null | undefined): string[] {
    if (!rule || !rule.trim()) {
      return [];
    }
    const engine = new RuleEngine();
    const fields = new Set<string>();
    engine.collectFieldsFromExpr(rule.trim(), fields);
    return Array.from(fields);
  }

  private collectFieldsFromExpr(expr: string, outFields: Set<string>): void {
    const orParts = this.splitTopLevel(expr, '||');
    if (orParts.length > 1) {
      for (const p of orParts) this.collectFieldsFromExpr(p.trim(), outFields);
      return;
    }

    const andParts = this.splitTopLevel(expr, '&&');
    if (andParts.length > 1) {
      for (const p of andParts) this.collectFieldsFromExpr(p.trim(), outFields);
      return;
    }

    const trimmed = expr.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('(') && trimmed.endsWith(')') && this.isFullyEnclosed(trimmed)) {
      this.collectFieldsFromExpr(trimmed.slice(1, -1).trim(), outFields);
      return;
    }

    const addIfField = (token: string) => {
      const t = token.trim();
      if (!t || t.startsWith('@request.') || this.isLiteralToken(t)) return;
      const base = t.includes('.') ? t.split('.')[0] : t;
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(base)) {
        outFields.add(base);
      }
    };

    const operators = ['!=', '==', '>=', '<=', '?=', '?!', '=', '>', '<', '!~', '~'];
    for (const op of operators) {
      const idx = this.findOperatorIndex(trimmed, op);
      if (idx !== -1) {
        addIfField(trimmed.substring(0, idx));
        addIfField(trimmed.substring(idx + op.length));
        return;
      }
    }

    addIfField(trimmed);
  }
  /**
   * Evaluates an access rule for a request in the context of listing records.
   * - If context.auth?.isAdmin is true, returns allowed: true with no filter.
   * - If rule is null: disallowed for non-admin.
   * - If rule is "": allowed with no filter (public).
   * - Otherwise: evaluates request-level checks and resolves record-level checks into
   *   a SQL-compatible filter expression with @request values substituted.
   */
  public buildListFilter(
    rule: string | null | undefined,
    context: RuleEvaluationContext,
    schemaFields: Set<string>
  ): { allowed: boolean; filter?: string } {
    if (context.auth?.isAdmin) {
      return { allowed: true };
    }

    if (rule === null || rule === undefined) {
      return { allowed: false };
    }

    const trimmed = rule.trim();
    if (trimmed === '') {
      return { allowed: true };
    }

    try {
      return this.resolveListExpression(trimmed, context, schemaFields);
    } catch (e) {
      console.warn(`[RuleEngine] buildListFilter error for rule "${rule}":`, e);
      return { allowed: false };
    }
  }

  private resolveListExpression(
    expr: string,
    context: RuleEvaluationContext,
    schemaFields: Set<string>
  ): { allowed: boolean; filter?: string } {
    // 1. Top-level || (OR)
    const orParts = this.splitTopLevel(expr, '||');
    if (orParts.length > 1) {
      const rowFilters: string[] = [];
      for (const part of orParts) {
        const res = this.resolveListExpression(part.trim(), context, schemaFields);
        if (res.allowed && !res.filter) {
          // If an unconditional OR branch passed (e.g. admin role check), entire rule allows without row filter
          return { allowed: true };
        }
        if (res.allowed && res.filter) {
          rowFilters.push(res.filter);
        }
      }
      if (rowFilters.length === 0) {
        return { allowed: false };
      }
      return {
        allowed: true,
        filter: rowFilters.length > 1 ? `(${rowFilters.join(' || ')})` : rowFilters[0],
      };
    }

    // 2. Top-level && (AND)
    const andParts = this.splitTopLevel(expr, '&&');
    if (andParts.length > 1) {
      const rowFilters: string[] = [];
      for (const part of andParts) {
        const res = this.resolveListExpression(part.trim(), context, schemaFields);
        if (!res.allowed) {
          return { allowed: false };
        }
        if (res.filter) {
          rowFilters.push(res.filter);
        }
      }
      return {
        allowed: true,
        filter: rowFilters.length > 0 ? rowFilters.join(' && ') : undefined,
      };
    }

    // 3. Parentheses unwrapping
    const trimmed = expr.trim();
    if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
      if (this.isFullyEnclosed(trimmed)) {
        const inner = this.resolveListExpression(trimmed.slice(1, -1).trim(), context, schemaFields);
        if (!inner.allowed) return { allowed: false };
        return {
          allowed: true,
          filter: inner.filter ? `(${inner.filter})` : undefined,
        };
      }
    }

    // 4. Comparison parsing
    const operators = ['!=', '==', '>=', '<=', '?=', '?!', '=', '>', '<', '!~', '~'];
    for (const op of operators) {
      const idx = this.findOperatorIndex(trimmed, op);
      if (idx !== -1) {
        const leftExpr = trimmed.substring(0, idx).trim();
        const rightExpr = trimmed.substring(idx + op.length).trim();

        const hasRecordField =
          this.isSchemaField(leftExpr, schemaFields) || this.isSchemaField(rightExpr, schemaFields);

        if (!hasRecordField) {
          // Fail closed if either side references an unknown/unlisted field identifier
          // rather than evaluating undefined against a literal (e.g. != "banned").
          if (!this.isRequestOrLiteralToken(leftExpr) || !this.isRequestOrLiteralToken(rightExpr)) {
            return { allowed: false };
          }
          // Pure request-level check (e.g. @request.auth.id != "" or @request.auth.roles ?= "manager")
          const passes = this.evaluateComparison(trimmed, context);
          return { allowed: passes };
        } else {
          if (op === '?=' || op === '?!') {
            // Array-membership operators are not compiled into SQL row filters
            return { allowed: false };
          }
          // Row-level check: substitute @request variables
          const substitutedLeft = this.substituteVariables(leftExpr, context);
          const substitutedRight = this.substituteVariables(rightExpr, context);
          // Reject evaluation when a required @request.auth.* / @request.query.* value is missing,
          // rather than falling back to '' or SQL NULL (which QueryFilterParser compiles to IS NULL).
          if (substitutedLeft === null || substitutedRight === null) {
            return { allowed: false };
          }
          const normalizedOp = op === '==' ? '=' : op;
          return {
            allowed: true,
            filter: `${substitutedLeft} ${normalizedOp} ${substitutedRight}`,
          };
        }
      }
    }

    // 5. Single boolean or identifier check
    if (schemaFields.has(trimmed)) {
      return { allowed: true, filter: `${trimmed} = true` };
    }
    const val = this.resolveValue(trimmed, context);
    return { allowed: Boolean(val) };
  }

  /**
   * Substitutes @request.auth.* and @request.query.* tokens for row-level filter compilation.
   * Returns null when the referenced request attribute is missing/unauthenticated so the caller
   * rejects the comparison instead of matching empty strings or NULLs in SQL.
   */
  private substituteVariables(token: string, context: RuleEvaluationContext): string | null {
    const trimmed = token.trim();
    if (trimmed.startsWith('@request.auth.')) {
      const prop = trimmed.slice('@request.auth.'.length);
      const val = this.resolveNestedPath(context.auth, prop);
      if (this.isMissingRequestValue(trimmed, val)) {
        return null;
      }
      return this.formatSubstitutedValue(val);
    }
    if (trimmed.startsWith('@request.query.')) {
      const prop = trimmed.slice('@request.query.'.length);
      const val = this.resolveNestedPath(context.query, prop);
      if (this.isMissingRequestValue(trimmed, val)) {
        return null;
      }
      return this.formatSubstitutedValue(val);
    }
    return trimmed;
  }

  private formatSubstitutedValue(val: unknown): string {
    if (typeof val === 'number' || typeof val === 'boolean') {
      return String(val);
    }
    return FilterCodec.encode(String(val));
  }

  private isMissingRequestValue(token: string, val: unknown): boolean {
    if (val === undefined || val === null) {
      return true;
    }
    return token === '@request.auth.id' && val === '';
  }

  private isUnresolvedRequestOperand(expr: string, val: unknown): boolean {
    const trimmed = expr.trim();
    if (!trimmed.startsWith('@request.auth.') && !trimmed.startsWith('@request.query.')) {
      return false;
    }
    return this.isMissingRequestValue(trimmed, val);
  }

  private isRequestOrLiteralToken(token: string): boolean {
    const trimmed = token.trim();
    return trimmed.startsWith('@request.') || this.isLiteralToken(trimmed);
  }

  private isSchemaField(token: string, schemaFields: Set<string>): boolean {
    const trimmed = token.trim();
    if (!trimmed || trimmed.startsWith('@request.') || this.isLiteralToken(trimmed)) {
      return false;
    }
    if (schemaFields.has(trimmed)) {
      return true;
    }
    if (trimmed.includes('.')) {
      const base = trimmed.split('.')[0];
      return schemaFields.has(base);
    }
    return false;
  }

  private isLiteralToken(token: string): boolean {
    const trimmed = token.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    ) {
      return true;
    }
    if (!isNaN(Number(trimmed)) && trimmed !== '') {
      return true;
    }
    const lower = trimmed.toLowerCase();
    return lower === 'true' || lower === 'false' || lower === 'null';
  }
  /**
   * Evaluate an access rule against a given context.
   * - If context.auth?.isAdmin is true, always returns true.
   * - If rule is null: only admin allowed (returns false if not admin).
   * - If rule is "": publicly accessible (returns true).
   * - Otherwise: parse and evaluate the rule expression.
   */
  public evaluate(rule: string | null | undefined, context: RuleEvaluationContext): boolean {
    if (context.auth?.isAdmin) {
      return true;
    }

    if (rule === null || rule === undefined) {
      return false;
    }

    const trimmed = rule.trim();
    if (trimmed === '') {
      return true;
    }

    try {
      return this.evaluateExpression(trimmed, context);
    } catch (e) {
      console.warn(`[RuleEngine] Evaluation error for rule "${rule}":`, e);
      return false;
    }
  }

  private evaluateExpression(expr: string, context: RuleEvaluationContext): boolean {
    // 1. Split by '||' (logical OR) taking into account parenthesis depth
    const orParts = this.splitTopLevel(expr, '||');
    if (orParts.length > 1) {
      return orParts.some((part) => this.evaluateExpression(part.trim(), context));
    }

    // 2. Split by '&&' (logical AND)
    const andParts = this.splitTopLevel(expr, '&&');
    if (andParts.length > 1) {
      return andParts.every((part) => this.evaluateExpression(part.trim(), context));
    }

    // 3. Remove outer parentheses if present
    const trimmed = expr.trim();
    if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
      if (this.isFullyEnclosed(trimmed)) {
        return this.evaluateExpression(trimmed.slice(1, -1).trim(), context);
      }
    }

    // 4. Comparison evaluation
    return this.evaluateComparison(trimmed, context);
  }

  private evaluateComparison(comparisonStr: string, context: RuleEvaluationContext): boolean {
    // Supported operators in order of precedence
    const operators = ['!=', '==', '>=', '<=', '?=', '?!', '=', '>', '<', '!~', '~'];

    for (const op of operators) {
      const idx = this.findOperatorIndex(comparisonStr, op);
      if (idx !== -1) {
        const leftExpr = comparisonStr.substring(0, idx).trim();
        const rightExpr = comparisonStr.substring(idx + op.length).trim();

        const leftVal = this.resolveValue(leftExpr, context);
        const rightVal = this.resolveValue(rightExpr, context);

        // Reject comparisons between a non-literal (e.g. record/data field) and an unresolved
        // @request.auth.* / @request.query.* value so empty/null fields never match anonymous requests.
        if (
          (this.isUnresolvedRequestOperand(leftExpr, leftVal) && !this.isLiteralToken(rightExpr)) ||
          (this.isUnresolvedRequestOperand(rightExpr, rightVal) && !this.isLiteralToken(leftExpr))
        ) {
          return false;
        }

        const isBoolLike = (v: any) => typeof v === 'boolean' || v === 1 || v === 0 || v === 'true' || v === 'false' || v === '1' || v === '0';
        const toBool = (v: any): boolean => v === true || v === 1 || v === '1' || v === 'true';

        if ((typeof leftVal === 'boolean' || typeof rightVal === 'boolean') && leftVal !== undefined && leftVal !== null && rightVal !== undefined && rightVal !== null) {
          if (isBoolLike(leftVal) && isBoolLike(rightVal)) {
            const lBool = toBool(leftVal);
            const rBool = toBool(rightVal);
            if (op === '=' || op === '==') return lBool === rBool;
            if (op === '!=') return lBool !== rBool;
          }
        }

        if (leftVal === null || rightVal === null) {
          const lNull = leftVal === null || leftVal === undefined;
          const rNull = rightVal === null || rightVal === undefined;
          if (op === '=' || op === '==') return lNull && rNull;
          if (op === '!=') return lNull !== rNull;
        }

        switch (op) {
          case '=':
          case '==':
            // eslint-disable-next-line eqeqeq
            return String(leftVal ?? '') == String(rightVal ?? '');
          case '!=':
            // eslint-disable-next-line eqeqeq
            return String(leftVal ?? '') != String(rightVal ?? '');
          case '>':
            return Number(leftVal) > Number(rightVal);
          case '>=':
            return Number(leftVal) >= Number(rightVal);
          case '<':
            return Number(leftVal) < Number(rightVal);
          case '<=':
            return Number(leftVal) <= Number(rightVal);
          case '~':
            return String(leftVal ?? '').toLowerCase().includes(String(rightVal ?? '').toLowerCase());
          case '!~':
            return !String(leftVal ?? '').toLowerCase().includes(String(rightVal ?? '').toLowerCase());
          case '?=':
            return this.evaluateContainsExact(leftVal, rightVal);
          case '?!':
            if (this.isUnresolvedRequestOperand(leftExpr, leftVal)) {
              return false;
            }
            return !this.evaluateContainsExact(leftVal, rightVal);
        }
      }
    }

    // If single boolean or identifier check
    const singleVal = this.resolveValue(comparisonStr, context);
    return Boolean(singleVal);
  }

  private evaluateContainsExact(leftVal: unknown, rightVal: unknown): boolean {
    if (leftVal === undefined || leftVal === null || rightVal === undefined || rightVal === null) {
      return false;
    }
    const needle = String(rightVal);
    if (Array.isArray(leftVal)) {
      return leftVal.some((item) => String(item) === needle);
    }
    if (typeof leftVal === 'string') {
      return leftVal.trim().split(/\s+/).filter(Boolean).includes(needle);
    }
    return String(leftVal) === needle;
  }

  private resolveNestedPath(obj: any, propPath: string): any {
    if (!obj || typeof obj !== 'object' || !propPath) {
      return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(obj, propPath)) {
      return obj[propPath];
    }
    const parts = propPath.split('.');
    let current: any = obj;
    for (const part of parts) {
      if (!part || part === '__proto__' || part === 'constructor' || part === 'prototype') {
        return undefined;
      }
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined;
      }
      current = Object.prototype.hasOwnProperty.call(current, part) ? current[part] : undefined;
    }
    return current;
  }

  private resolveValue(token: string, context: RuleEvaluationContext): any {
    const trimmed = token.trim();

    // String literal in quotes
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return FilterCodec.decode(trimmed);
    }

    // Numbers
    if (!isNaN(Number(trimmed)) && trimmed !== '') {
      return Number(trimmed);
    }

    // Booleans / null
    if (trimmed.toLowerCase() === 'true') return true;
    if (trimmed.toLowerCase() === 'false') return false;
    if (trimmed.toLowerCase() === 'null') return null;

    // Path resolution: @request.auth.id, @request.auth.actor.sub, @request.data.title, status, etc.
    if (trimmed.startsWith('@request.auth.')) {
      const prop = trimmed.slice('@request.auth.'.length);
      return this.resolveNestedPath(context.auth, prop);
    }
    if (trimmed.startsWith('@request.data.')) {
      const prop = trimmed.slice('@request.data.'.length);
      return this.resolveNestedPath(context.data, prop);
    }
    if (trimmed.startsWith('@request.query.')) {
      const prop = trimmed.slice('@request.query.'.length);
      return this.resolveNestedPath(context.query, prop);
    }

    // Field on current record or incoming data payload
    if (context.record && Object.prototype.hasOwnProperty.call(context.record, trimmed)) {
      return context.record[trimmed];
    }
    if (context.data && Object.prototype.hasOwnProperty.call(context.data, trimmed)) {
      return context.data[trimmed];
    }

    return undefined;
  }

  private static isCharEscaped(str: string, index: number): boolean {
    let backslashCount = 0;
    for (let i = index - 1; i >= 0 && str[i] === '\\'; i--) {
      backslashCount++;
    }
    return backslashCount % 2 === 1;
  }
  private splitTopLevel(str: string, delimiter: string): string[] {
    const parts: string[] = [];
    let current = '';
    let depth = 0;
    let inQuote = false;
    let quoteChar = '';

    for (let i = 0; i < str.length; i++) {
      const char = str[i];

      if ((char === '"' || char === "'") && !RuleEngine.isCharEscaped(str, i)) {
        if (!inQuote) {
          inQuote = true;
          quoteChar = char;
        } else if (char === quoteChar) {
          inQuote = false;
        }
      }

      if (!inQuote) {
        if (char === '(') depth++;
        else if (char === ')') depth--;
        else if (depth === 0 && str.startsWith(delimiter, i)) {
          parts.push(current);
          current = '';
          i += delimiter.length - 1;
          continue;
        }
      }

      current += char;
    }

    if (current) parts.push(current);
    return parts;
  }

  private findOperatorIndex(str: string, op: string): number {
    let depth = 0;
    let inQuote = false;
    let quoteChar = '';

    for (let i = 0; i < str.length; i++) {
      const char = str[i];

      if ((char === '"' || char === "'") && !RuleEngine.isCharEscaped(str, i)) {
        if (!inQuote) {
          inQuote = true;
          quoteChar = char;
        } else if (char === quoteChar) {
          inQuote = false;
        }
      }

      if (!inQuote) {
        if (char === '(') depth++;
        else if (char === ')') depth--;
        else if (depth === 0 && str.startsWith(op, i)) {
          // ensure not part of bigger operator (e.g. '=' inside '!=', '?=', '~' inside '!~')
          if (op === '=' && (str[i - 1] === '!' || str[i - 1] === '<' || str[i - 1] === '>' || str[i - 1] === '?')) {
            continue;
          }
          if (op === '~' && str[i - 1] === '!') {
            continue;
          }
          return i;
        }
      }
    }
    return -1;
  }

  private isFullyEnclosed(str: string): boolean {
    let depth = 0;
    for (let i = 0; i < str.length; i++) {
      if (str[i] === '(') depth++;
      else if (str[i] === ')') depth--;
      if (depth === 0 && i < str.length - 1) return false;
    }
    return depth === 0;
  }
}
