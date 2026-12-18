import {
  PolicyCondition,
  PolicyEvaluationDecision,
  PolicyEvaluationRequest,
  PolicyStatement,
  PrincipalMatcher,
  ResourceName,
} from '@nodestackapp/contracts';

/**
 * Iterative two-pointer glob matcher supporting `*` (0+ chars) and `?` (any 1 char).
 * Runs in O(N * M) worst-case with zero regex backtracking.
 */
export function matchGlob(pattern: string, value: string, caseInsensitive = false): boolean {
  const p = caseInsensitive ? pattern.toLowerCase() : pattern;
  const s = caseInsensitive ? value.toLowerCase() : value;

  let pIdx = 0;
  let sIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (sIdx < s.length) {
    if (pIdx < p.length && (p[pIdx] === '?' || p[pIdx] === s[sIdx])) {
      pIdx++;
      sIdx++;
    } else if (pIdx < p.length && p[pIdx] === '*') {
      starIdx = pIdx;
      matchIdx = sIdx;
      pIdx++;
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1;
      matchIdx++;
      sIdx = matchIdx;
    } else {
      return false;
    }
  }

  while (pIdx < p.length && p[pIdx] === '*') {
    pIdx++;
  }

  return pIdx === p.length;
}

function normalizeIp(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    result = (result * 256) + octet;
  }
  return result >>> 0;
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
  let ip = rawIp.trim().toLowerCase();
  if (!ip || ip.includes(':::')) return null;

  // Handle embedded IPv4 suffix (e.g. ::ffff:192.0.2.128)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4ToUint32(ip.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const groups = seg.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  let fullGroups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]);
    const right = parseGroups(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    fullGroups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const groups = parseGroups(ip);
    if (!groups || groups.length !== 8) return null;
    fullGroups = groups;
  }

  let value = 0n;
  for (const group of fullGroups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

type IpMatchOutcome = 'match' | 'no_match' | 'invalid_pattern';

function evaluateIpOrCidr(actualRaw: unknown, expectedRaw: string): IpMatchOutcome {
  const expected = normalizeIp(expectedRaw);
  if (!expected) return 'invalid_pattern';

  const slashIdx = expected.indexOf('/');
  if (slashIdx === -1) {
    const expV4 = parseIpv4ToUint32(expected);
    const expV6 = expV4 === null ? parseIpv6ToBigInt(expected) : null;
    if (expV4 === null && expV6 === null) {
      return 'invalid_pattern';
    }
    if (typeof actualRaw !== 'string' || !actualRaw.trim()) return 'no_match';
    const actual = normalizeIp(actualRaw);
    if (expV4 !== null) {
      const actV4 = parseIpv4ToUint32(actual);
      return actV4 !== null && actV4 === expV4 ? 'match' : 'no_match';
    }
    const actV6 = parseIpv6ToBigInt(actual);
    return actV6 !== null && actV6 === expV6 ? 'match' : 'no_match';
  }

  // Reject multiple slashes
  if (expected.indexOf('/', slashIdx + 1) !== -1) {
    return 'invalid_pattern';
  }

  const networkIp = expected.slice(0, slashIdx);
  const prefixStr = expected.slice(slashIdx + 1);
  if (!/^\d{1,3}$/.test(prefixStr)) return 'invalid_pattern';
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0) return 'invalid_pattern';

  const networkV4 = parseIpv4ToUint32(networkIp);
  if (networkV4 !== null) {
    if (prefix > 32) return 'invalid_pattern';
    if (typeof actualRaw !== 'string' || !actualRaw.trim()) return 'no_match';
    const actualV4 = parseIpv4ToUint32(normalizeIp(actualRaw));
    if (actualV4 === null) return 'no_match';
    if (prefix === 0) return 'match';
    const mask = (~0 << (32 - prefix)) >>> 0;
    return ((actualV4 & mask) >>> 0) === ((networkV4 & mask) >>> 0) ? 'match' : 'no_match';
  }

  const networkV6 = parseIpv6ToBigInt(networkIp);
  if (networkV6 !== null) {
    if (prefix > 128) return 'invalid_pattern';
    if (typeof actualRaw !== 'string' || !actualRaw.trim()) return 'no_match';
    const actualV6 = parseIpv6ToBigInt(normalizeIp(actualRaw));
    if (actualV6 === null) return 'no_match';
    if (prefix === 0) return 'match';
    const shift = BigInt(128 - prefix);
    return (actualV6 >> shift) === (networkV6 >> shift) ? 'match' : 'no_match';
  }

  return 'invalid_pattern';
}

function resolveContextValue(
  context: Record<string, unknown> | undefined,
  principal: PolicyEvaluationRequest['principal'],
  key: string
): unknown {
  if (context && Object.prototype.hasOwnProperty.call(context, key)) {
    return context[key];
  }
  if (context && key.includes('.')) {
    const segments = key.split('.');
    let cursor: unknown = context;
    let found = true;
    for (const seg of segments) {
      if (cursor === null || cursor === undefined || typeof cursor !== 'object') {
        found = false;
        break;
      }
      if (!Object.prototype.hasOwnProperty.call(cursor, seg)) {
        found = false;
        break;
      }
      cursor = (cursor as Record<string, unknown>)[seg];
    }
    if (found) return cursor;
  }

  // Fallback to implicit principal attributes
  switch (key) {
    case 'principal.id':
      return principal.id;
    case 'principal.type':
      return principal.type;
    case 'principal.scopes':
      return principal.scopes;
    case 'principal.roles':
      return principal.roles;
    case 'principal.isAdmin':
      return principal.isAdmin;
    case 'principal.isSuperAdmin':
      return principal.isSuperAdmin;
    default:
      return undefined;
  }
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toStrictBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return null;
}

function evaluateSingleOperatorValue(
  operator: string,
  actual: unknown,
  expected: string | boolean | number
): boolean {
  switch (operator) {
    case 'StringEquals':
      return actual !== undefined && actual !== null && String(actual) === String(expected);
    case 'StringNotEquals':
      return actual === undefined || actual === null || String(actual) !== String(expected);
    case 'StringEqualsIgnoreCase':
      return (
        actual !== undefined &&
        actual !== null &&
        String(actual).toLowerCase() === String(expected).toLowerCase()
      );
    case 'StringLike':
      return actual !== undefined && actual !== null && matchGlob(String(expected), String(actual), false);
    case 'StringNotLike':
      return actual === undefined || actual === null || !matchGlob(String(expected), String(actual), false);
    case 'Bool': {
      const actualBool = toStrictBoolean(actual);
      const expectedBool = toStrictBoolean(expected);
      return actualBool !== null && expectedBool !== null && actualBool === expectedBool;
    }
    case 'NumericEquals': {
      const a = toFiniteNumber(actual);
      const b = toFiniteNumber(expected);
      return a !== null && b !== null && a === b;
    }
    case 'NumericNotEquals': {
      const a = toFiniteNumber(actual);
      const b = toFiniteNumber(expected);
      return a !== null && b !== null && a !== b;
    }
    case 'NumericGreaterThan': {
      const a = toFiniteNumber(actual);
      const b = toFiniteNumber(expected);
      return a !== null && b !== null && a > b;
    }
    case 'NumericGreaterThanEquals': {
      const a = toFiniteNumber(actual);
      const b = toFiniteNumber(expected);
      return a !== null && b !== null && a >= b;
    }
    case 'NumericLessThan': {
      const a = toFiniteNumber(actual);
      const b = toFiniteNumber(expected);
      return a !== null && b !== null && a < b;
    }
    case 'NumericLessThanEquals': {
      const a = toFiniteNumber(actual);
      const b = toFiniteNumber(expected);
      return a !== null && b !== null && a <= b;
    }
    case 'IpAddress':
      return evaluateIpOrCidr(actual, String(expected)) === 'match';
    case 'NotIpAddress': {
      const outcome = evaluateIpOrCidr(actual, String(expected));
      // Fail closed on malformed CIDR/IP patterns rather than silently allowing
      return outcome === 'no_match';
    }
    default:
      // Fail closed on unknown operators
      return false;
  }
}

const NEGATED_OPERATORS = new Set(['StringNotEquals', 'StringNotLike', 'NumericNotEquals', 'NotIpAddress']);

function matchesConditionOperators(
  condition: PolicyCondition | undefined,
  context: Record<string, unknown> | undefined,
  principal: PolicyEvaluationRequest['principal']
): boolean {
  if (!condition?.operators) return true;
  const operatorEntries = Object.entries(condition.operators);
  if (operatorEntries.length === 0) return true;

  for (const [operator, keyMap] of operatorEntries) {
    if (!keyMap || typeof keyMap !== 'object') return false;
    for (const [ctxKey, expectedRaw] of Object.entries(keyMap)) {
      const actual = resolveContextValue(context, principal, ctxKey);
      const expectedList = Array.isArray(expectedRaw) ? expectedRaw : [expectedRaw];
      if (expectedList.length === 0) return false;

      if (Array.isArray(actual)) {
        if (NEGATED_OPERATORS.has(operator)) {
          const allPass = actual.every((item) =>
            expectedList.every((exp) => evaluateSingleOperatorValue(operator, item, exp))
          );
          if (!allPass) return false;
        } else {
          const anyPass = actual.some((item) =>
            expectedList.some((exp) => evaluateSingleOperatorValue(operator, item, exp))
          );
          if (!anyPass) return false;
        }
        continue;
      }

      if (NEGATED_OPERATORS.has(operator)) {
        // For negated operators, EVERY listed value must satisfy the negation
        const allPass = expectedList.every((exp) => evaluateSingleOperatorValue(operator, actual, exp));
        if (!allPass) return false;
      } else {
        // For positive operators, ANY listed value matching satisfies the key
        const anyPass = expectedList.some((exp) => evaluateSingleOperatorValue(operator, actual, exp));
        if (!anyPass) return false;
      }
    }
  }
  return true;
}

function matchesSinglePrincipal(
  matcher: PrincipalMatcher,
  principal: PolicyEvaluationRequest['principal']
): boolean {
  if (matcher === '*' || matcher === 'public') {
    return true;
  }
  if (matcher === 'authenticated') {
    return principal.type !== 'anonymous' && Boolean(principal.id);
  }
  if (matcher.startsWith('user:')) {
    const target = matcher.slice(5);
    if (principal.type === 'anonymous' || !principal.id) return false;
    return target === '*' || principal.id === target;
  }
  if (matcher.startsWith('role:')) {
    const targetRole = matcher.slice(5).trim().toLowerCase();
    if (!targetRole || !Array.isArray(principal.roles)) return false;
    return principal.roles.some((r) => String(r).trim().toLowerCase() === targetRole);
  }
  if (matcher.startsWith('apiKey:')) {
    const targetKey = matcher.slice(7);
    if (principal.type !== 'api_key' || !principal.id) return false;
    return targetKey === '*' || principal.id === targetKey;
  }
  if (matcher.startsWith('service:')) {
    const targetSvc = matcher.slice(8);
    if (principal.type !== 'service' || !principal.id) return false;
    return targetSvc === '*' || principal.id === targetSvc;
  }
  return false;
}

function matchesPrincipals(
  principals: readonly PrincipalMatcher[] | undefined,
  principal: PolicyEvaluationRequest['principal']
): boolean {
  if (!principals || principals.length === 0) {
    return true;
  }
  return principals.some((matcher) => matchesSinglePrincipal(matcher, principal));
}

function matchesActions(patterns: readonly string[], action: string): boolean {
  const cleanAction = String(action || '').trim();
  if (!cleanAction || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => {
    const cleanPattern = String(pattern || '').trim();
    return cleanPattern.length > 0 && matchGlob(cleanPattern, cleanAction, true);
  });
}

function matchesResources(patterns: readonly string[], resourceName: ResourceName): boolean {
  if (!Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => resourceName.matches(pattern));
}

/**
 * Universal declarative IAM Policy Decision Point (PDP).
 *
 * Evaluation order:
 *   1. Explicit Deny (unconditional override — applies even to super-admins)
 *   2. Explicit Allow (aggregating optional row-level filters)
 *   3. Super-Admin implicit allow fallback (only when no Explicit Deny matched)
 *   4. Default (Implicit) Deny
 */
export class PolicyEvaluator {
  private statements: PolicyStatement[] = [];

  constructor(initialStatements: readonly PolicyStatement[] = []) {
    if (initialStatements.length > 0) {
      this.statements = [...initialStatements];
    }
  }

  public registerStatements(statements: readonly PolicyStatement[]): void {
    if (!Array.isArray(statements) || statements.length === 0) return;
    this.statements.push(...statements);
  }

  public replaceStatements(statements: readonly PolicyStatement[]): void {
    this.statements = [...statements];
  }

  public clearStatements(): void {
    this.statements = [];
  }

  public getStatements(): readonly PolicyStatement[] {
    return [...this.statements];
  }

  public evaluate(
    request: PolicyEvaluationRequest,
    extraStatements: readonly PolicyStatement[] = []
  ): PolicyEvaluationDecision {
    if (!request || typeof request !== 'object') {
      return {
        allowed: false,
        effect: 'implicit_deny',
        reason: 'Denied: policy evaluation request is required',
        matchedStatementIds: [],
      };
    }

    if (!request.principal || typeof request.principal !== 'object') {
      return {
        allowed: false,
        effect: 'implicit_deny',
        reason: 'Denied: principal is required',
        matchedStatementIds: [],
      };
    }

    const resourceName = ResourceName.tryParse(request.resource);
    if (!resourceName) {
      return {
        allowed: false,
        effect: 'implicit_deny',
        reason: `Denied: invalid resource NRN '${request.resource}'`,
        matchedStatementIds: [],
      };
    }

    const action = String(request.action || '').trim();
    if (!action) {
      return {
        allowed: false,
        effect: 'implicit_deny',
        reason: 'Denied: action is required',
        matchedStatementIds: [],
      };
    }

    const allStatements =
      extraStatements.length > 0 ? [...this.statements, ...extraStatements] : this.statements;

    const explicitDenies: PolicyStatement[] = [];
    const explicitAllows: PolicyStatement[] = [];

    for (const stmt of allStatements) {
      if (!stmt || (stmt.effect !== 'allow' && stmt.effect !== 'deny')) continue;
      if (!matchesPrincipals(stmt.principals, request.principal)) continue;
      if (!matchesActions(stmt.actions, action)) continue;
      if (!matchesResources(stmt.resources, resourceName)) continue;
      if (!matchesConditionOperators(stmt.condition, request.context, request.principal)) continue;

      if (stmt.effect === 'deny') {
        explicitDenies.push(stmt);
      } else {
        explicitAllows.push(stmt);
      }
    }

    // 1. Explicit Deny always wins (including over allow statements and super-admins)
    if (explicitDenies.length > 0) {
      const denyIds = explicitDenies.map((s, idx) => s.sid || `deny_${idx + 1}`);
      return {
        allowed: false,
        effect: 'explicit_deny',
        reason: `Explicitly denied by ${explicitDenies.length} policy statement(s)`,
        matchedStatementIds: denyIds,
      };
    }

    // 2. Explicit Allow
    if (explicitAllows.length > 0) {
      const allowIds = explicitAllows.map((s, idx) => s.sid || `allow_${idx + 1}`);
      const hasUnfilteredAllow = explicitAllows.some(
        (s) => !s.condition?.rule || s.condition.rowScope === 'all'
      );

      let rowFilter: string | undefined;
      if (!hasUnfilteredAllow) {
        const rules = explicitAllows
          .map((s) => (typeof s.condition?.rule === 'string' ? s.condition.rule.trim() : ''))
          .filter((r) => r.length > 0);
        if (rules.length === 1) {
          rowFilter = rules[0];
        } else if (rules.length > 1) {
          rowFilter = rules.map((r) => `(${r})`).join(' || ');
        }
      }

      return {
        allowed: true,
        effect: 'allow',
        reason: `Allowed by ${explicitAllows.length} policy statement(s)`,
        matchedStatementIds: allowIds,
        ...(rowFilter ? { rowFilter } : {}),
      };
    }

    // 3. Super-Admin implicit allow (only reached when no Explicit Deny matched)
    if (request.principal.isSuperAdmin === true || request.principal.type === 'super_admin') {
      return {
        allowed: true,
        effect: 'allow',
        reason: 'Allowed: super_admin principal (no explicit deny)',
        matchedStatementIds: [],
      };
    }

    // 4. Default (Implicit) Deny
    return {
      allowed: false,
      effect: 'implicit_deny',
      reason: `Denied: no policy statement allows '${action}' on '${resourceName.toString()}'`,
      matchedStatementIds: [],
    };
  }

  public async evaluatePolicy(
    request: PolicyEvaluationRequest,
    extraStatements: readonly PolicyStatement[] = []
  ): Promise<PolicyEvaluationDecision> {
    return this.evaluate(request, extraStatements);
  }
}
