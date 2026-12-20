import { AppError } from './errors/AppError';
import { POLICY_RESOURCE_TYPES, PolicyResourceType } from '../contracts/iam';

/**
 * Strict SQL-table-safe lowercase snake_case regex for user Collections (1..63 chars).
 */
export const COLLECTION_NAME_REGEX = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * Strict system collection regex (starts with `_`, followed by lowercase alnum/underscore).
 */
export const SYSTEM_COLLECTION_NAME_REGEX = /^_[a-z][a-z0-9_]{0,62}$/;

/**
 * Strict URL- & RFC-6749-safe resource slug/key regex for Functions, Flows, Queues, and Cron Schedules.
 * Lowercase letters, digits, hyphens, and underscores; must start with a lowercase letter (1..63 chars).
 */
export const RESOURCE_SLUG_REGEX = /^[a-z][a-z0-9_-]{0,62}$/;

/**
 * Strict DNS-label (RFC 1123 / HTTPS-subdomain safe) regex for Tenant / Application names.
 * Lowercase letters, digits, and hyphens only (no underscores); must start with a lowercase letter
 * and end with a lowercase letter or digit (1..63 chars).
 */
export const TENANT_SLUG_REGEX = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Converts an arbitrary human display name into a DNS-label safe tenant slug
 * (lowercase letters, digits, and hyphens only; no underscores or leading/trailing hyphens).
 */
export function slugifyTenantName(raw: string, fallbackPrefix = 'app'): string {
  const normalized = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');

  let slug = normalized;
  if (!slug) {
    slug = fallbackPrefix;
  } else if (!/^[a-z]/.test(slug)) {
    slug = `${fallbackPrefix}-${slug}`;
  }

  return slug.slice(0, 63).replace(/-+$/g, '') || fallbackPrefix;
}

/**
 * Validates a DNS-safe (RFC 1123 / HTTPS subdomain-safe) tenant / application slug.
 * Rejects underscores, uppercase, leading digits, trailing hyphens, and names > 63 chars.
 */
export function validateTenantSlug(raw: unknown, label = 'Tenant name'): string {
  if (typeof raw !== 'string') {
    throw new AppError(
      `${label} must be DNS-safe: start with a lowercase letter, end with a letter or digit, and contain only lowercase letters, numbers, and hyphens (-) (no underscores, max 63 chars).`,
      400
    );
  }
  const clean = raw.trim();
  if (!clean) {
    throw new AppError(`${label} is required`, 400);
  }
  const lower = clean.toLowerCase();
  if (!TENANT_SLUG_REGEX.test(lower)) {
    throw new AppError(
      `${label} '${clean}' is invalid. Must be DNS-safe: start with a lowercase letter, end with a letter or digit, and contain only lowercase letters, numbers, and hyphens (-) (no underscores, max 63 chars).`,
      400
    );
  }
  return lower;
}

/**
 * Converts an arbitrary human display name (e.g. "Customer's Checkout", "Check Email Health!")
 * into a clean URL- and scope-safe lowercase slug (e.g. "customers-checkout", "check-email-health").
 */
export function slugifyResourceName(raw: string, fallbackPrefix = 'item'): string {
  const normalized = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');

  let slug = normalized;
  if (!slug) {
    slug = fallbackPrefix;
  } else if (!/^[a-z]/.test(slug)) {
    slug = `${fallbackPrefix}-${slug}`;
  }

  return slug.slice(0, 63).replace(/[-_]+$/g, '') || fallbackPrefix;
}

/**
 * Validates and normalizes a Collection name.
 * User collections must match `^[a-z][a-z0-9_]{0,62}$` (lowercase snake_case; no leading `_`, no hyphens).
 * System collections may start with `_`.
 */
export function validateCollectionName(raw: unknown, isSystem = false): string {
  if (typeof raw !== 'string') {
    throw new AppError(
      'Collection name must start with a letter and contain only lowercase letters, numbers, and underscores',
      400
    );
  }
  const cleanName = raw.trim().toLowerCase();
  if (!cleanName) {
    throw new AppError(
      'Collection name must start with a letter and contain only lowercase letters, numbers, and underscores',
      400
    );
  }
  if (!isSystem && cleanName.startsWith('_')) {
    throw new AppError('Custom collection names cannot start with underscore (_)', 400);
  }
  const regex = isSystem ? /^_?[a-z][a-z0-9_]{0,62}$/ : COLLECTION_NAME_REGEX;
  if (!regex.test(cleanName)) {
    throw new AppError(
      'Collection name must start with a letter and contain only lowercase letters, numbers, and underscores (max 63 chars)',
      400
    );
  }
  return cleanName;
}

/**
 * Validates a URL- and RFC-6749-safe resource key/slug for Apps, Functions, Flows, Queues, and Cron Schedules.
 */
export function validateResourceKey(
  raw: unknown,
  label = 'Resource identifier',
  options?: { allowSystemPrefix?: boolean }
): string {
  if (typeof raw !== 'string') {
    throw new AppError(
      `${label} must start with a lowercase letter and contain only lowercase letters, numbers, hyphens, and underscores`,
      400
    );
  }
  const clean = raw.trim();
  if (!clean) {
    throw new AppError(`${label} is required`, 400);
  }

  // Internal system queues (e.g. _system:flow:flw_...) bypass user slug rules when explicitly flagged
  if (options?.allowSystemPrefix && clean.startsWith('_system:')) {
    if (/\s/.test(clean)) {
      throw new AppError(`${label} cannot contain whitespace`, 400);
    }
    return clean;
  }

  const lower = clean.toLowerCase();
  if (lower.startsWith('_')) {
    throw new AppError(`${label} cannot start with underscore (_) — reserved for internal system resources`, 400);
  }
  if (!RESOURCE_SLUG_REGEX.test(lower)) {
    throw new AppError(
      `${label} '${clean}' is invalid. Must start with a letter and contain only lowercase letters, numbers, hyphens (-), and underscores (_) (max 63 chars, no spaces or colons).`,
      400
    );
  }
  return lower;
}

/**
 * Formats a globally unique NodeStack Resource Identifier:
 * `ns:<appName>:<resourceType>:<resourceKey>`
 *
 * Examples:
 *  - `ns:crm-app:collection:order_items`
 *  - `ns:crm-app:function:send-email`
 *  - `ns:crm-app:flow:customers-checkout`
 *  - `ns:crm-app:queue:email-jobs`
 *  - `ns:crm-app:cron:check-email-health`
 *  - `ns:crm-app:app:*`
 */
export function formatResourceId(
  appName: string,
  resourceType: PolicyResourceType,
  resourceKey: string
): string {
  const cleanApp = String(appName || 'default').trim().toLowerCase() || 'default';
  const key = resourceType === 'app' ? '*' : String(resourceKey || '').trim().toLowerCase();
  return `ns:${cleanApp}:${resourceType}:${key}`;
}

export interface ParsedResourceId {
  appName: string;
  resourceType: PolicyResourceType;
  resourceKey: string;
}

/**
 * Parses a NodeStack Resource Identifier (`ns:<appName>:<resourceType>:<resourceKey>`).
 * Returns null if the string is not a valid resource identifier.
 */
export function parseResourceId(resourceId: string): ParsedResourceId | null {
  if (typeof resourceId !== 'string') return null;
  const parts = resourceId.trim().split(':');
  if (parts.length !== 4 || parts[0] !== 'ns') return null;

  const appName = parts[1].toLowerCase();
  const resourceType = parts[2].toLowerCase() as PolicyResourceType;
  const resourceKey = parts[3].toLowerCase();

  if (!appName || !RESOURCE_SLUG_REGEX.test(appName)) return null;
  if (!POLICY_RESOURCE_TYPES.includes(resourceType)) return null;
  if (resourceType === 'app') {
    if (resourceKey !== '*') return null;
    return { appName, resourceType, resourceKey: '*' };
  }
  if (resourceType === 'collection') {
    if (!COLLECTION_NAME_REGEX.test(resourceKey) && !SYSTEM_COLLECTION_NAME_REGEX.test(resourceKey)) {
      return null;
    }
    return { appName, resourceType, resourceKey };
  }
  if (!RESOURCE_SLUG_REGEX.test(resourceKey)) return null;
  return { appName, resourceType, resourceKey };
}
