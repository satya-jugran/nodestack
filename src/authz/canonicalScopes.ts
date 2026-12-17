import {
  AccessRowScope,
  POLICY_ACTIONS_BY_RESOURCE,
  PolicyAction,
  PolicyResourceType,
  ResourceAccessRule,
} from './types';

const RESOURCE_PREFIX_MAP: Record<PolicyResourceType, string> = {
  collection: 'collections',
  function: 'functions',
  flow: 'flows',
  queue: 'queues',
  cron: 'cron',
  app: 'app',
};

/**
 * Deterministic RFC 6749 whitespace-free canonical OAuth scope string for a resource action.
 * Examples:
 *  - collection (all):      collections:deals:list
 *  - collection (filtered): collections:deals:list:own
 *  - function:              functions:send-email:invoke
 *  - flow:                  flows:approve-order:execute
 *  - queue:                 queues:emails:send
 *  - cron:                  cron:<id>:trigger
 *  - app:                   app:admin
 */
export function getCanonicalScope(
  resourceType: PolicyResourceType,
  resourceName: string,
  action: string,
  rowScope: AccessRowScope = 'all'
): string {
  const cleanAction = String(action || '').trim().toLowerCase();
  if (resourceType === 'app') {
    return 'app:admin';
  }
  const prefix = RESOURCE_PREFIX_MAP[resourceType];
  const cleanName = String(resourceName || '').trim().replace(/\s+/g, '_');
  if (resourceType === 'collection' && rowScope === 'filtered') {
    return `${prefix}:${cleanName}:${cleanAction}:own`;
  }
  return `${prefix}:${cleanName}:${cleanAction}`;
}

/**
 * Resource-scoped wildcard variant (NEVER bare '*').
 * Examples:
 *  - collection (all):      collections:deals:*
 *  - collection (filtered): collections:deals:*:own
 *  - function:              functions:send-email:*
 *  - app:                   null (no wildcard for app:admin)
 */
export function getCanonicalWildcardScope(
  resourceType: PolicyResourceType,
  resourceName: string,
  rowScope: AccessRowScope = 'all'
): string | null {
  if (resourceType === 'app') {
    return null;
  }
  const prefix = RESOURCE_PREFIX_MAP[resourceType];
  const cleanName = String(resourceName || '').trim().replace(/\s+/g, '_');
  if (!cleanName) return null;
  if (resourceType === 'collection' && rowScope === 'filtered') {
    return `${prefix}:${cleanName}:*:own`;
  }
  return `${prefix}:${cleanName}:*`;
}

/**
 * Checks whether callerScopes satisfies the canonical scope for (resourceType, resourceName, action, rowScope).
 * Bare '*' NEVER matches.
 */
export function matchesCanonicalScope(
  callerScopes: string[] | undefined | null,
  resourceType: PolicyResourceType,
  resourceName: string,
  action: string,
  rowScope: AccessRowScope = 'all'
): boolean {
  if (!Array.isArray(callerScopes) || callerScopes.length === 0) {
    return false;
  }
  const exact = getCanonicalScope(resourceType, resourceName, action, rowScope).toLowerCase();
  const wildcard = getCanonicalWildcardScope(resourceType, resourceName, rowScope)?.toLowerCase() ?? null;

  for (const raw of callerScopes) {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean || clean === '*') continue;
    if (clean === exact) return true;
    if (wildcard && clean === wildcard) return true;
  }
  return false;
}

/**
 * Derives the deduplicated list of canonical scopes required by a single rule (empty for public/authenticated).
 */
export function deriveScopesForRule(
  resourceType: PolicyResourceType,
  resourceName: string,
  rule: Pick<ResourceAccessRule, 'subject' | 'actions' | 'rowScope'>
): string[] {
  if (rule.subject !== 'permissioned') {
    return [];
  }
  const scopes = new Set<string>();
  const rowScope: AccessRowScope = resourceType === 'collection' && rule.rowScope === 'filtered' ? 'filtered' : 'all';
  for (const act of rule.actions || []) {
    scopes.add(getCanonicalScope(resourceType, resourceName, act, rowScope));
  }
  return Array.from(scopes);
}

/**
 * Derives all deduplicated canonical scopes active for a list of rules on a resource.
 */
export function deriveScopesForRules(
  resourceType: PolicyResourceType,
  resourceName: string,
  rules: Array<Pick<ResourceAccessRule, 'subject' | 'actions' | 'rowScope'>>
): string[] {
  const scopes = new Set<string>();
  for (const rule of rules || []) {
    for (const s of deriveScopesForRule(resourceType, resourceName, rule)) {
      scopes.add(s);
    }
  }
  return Array.from(scopes);
}

/**
 * Lists all possible canonical scopes for a resource (used in Switchboard / UI checklists).
 */
export function getAvailableScopesForResource(
  resourceType: PolicyResourceType,
  resourceName: string,
  includeCollectionOwn = true
): string[] {
  const actions: readonly PolicyAction[] = POLICY_ACTIONS_BY_RESOURCE[resourceType] || [];
  const scopes: string[] = [];
  for (const action of actions) {
    scopes.push(getCanonicalScope(resourceType, resourceName, action, 'all'));
    if (resourceType === 'collection' && includeCollectionOwn) {
      scopes.push(getCanonicalScope(resourceType, resourceName, action, 'filtered'));
    }
  }
  return scopes;
}

/**
 * Validates that a user-assigned canonical permission string is well-formed (RFC 6749 token, no whitespace, no bare '*').
 */
export function isValidCanonicalScopeString(scope: string): boolean {
  const clean = String(scope || '').trim();
  if (!clean || clean === '*' || /\s/.test(clean)) {
    return false;
  }
  if (clean.toLowerCase() === 'app:admin') {
    return true;
  }
  // Format: <prefix>:<name>:<action>[:own]
  return /^(collections|functions|flows|queues|cron):[^:\s]+:([a-z]+|\*)(:own)?$/i.test(clean);
}
