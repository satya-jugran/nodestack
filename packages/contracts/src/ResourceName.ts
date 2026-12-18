/**
 * Immutable NodeStack Resource Name (NRN).
 *
 * Canonical 6-segment format:
 *   `nrn:<partition>:<service>:<region>:<tenant>:<resource-path>`
 *
 * Examples:
 *  - `nrn:ns:datastore:local:crm:collection/orders`
 *  - `nrn:ns:datastore:local:crm:collection/orders/record/rec_01J...`
 *  - `nrn:ns:storage:us-east-1:crm:bucket/avatars/*`
 *  - `nrn:ns:compute:local:crm:function/send-email`
 *  - `nrn:ns:workflows:local:crm:flow/checkout`
 *  - `nrn:ns:messaging:local:crm:queue/email-jobs`
 *  - `nrn:ns:scheduler:local:crm:schedule/daily-backup`
 *  - `nrn:ns:iam:local:crm:role/store-manager`
 */

export const DEFAULT_NRN_PARTITION = 'ns';
export const DEFAULT_NRN_REGION = 'local';

export const NRN_SEGMENT_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const NRN_WILDCARD_SEGMENT_REGEX = /^(\*|[a-z0-9][a-z0-9_*?-]{0,62})$/;
export const NRN_RESOURCE_PATH_REGEX = /^[a-z0-9_*?./:@-]{1,256}$/i;

export interface ResourceNameParts {
  readonly partition: string;
  readonly service: string;
  readonly region: string;
  readonly tenant: string;
  readonly resource: string;
}

export interface CreateResourceNameInput {
  readonly partition?: string;
  readonly service: string;
  readonly region?: string;
  readonly tenant: string;
  readonly resource: string;
}

/**
 * Iterative two-pointer glob matcher supporting `*` (0+ chars) and `?` (any 1 char).
 * Strictly O(N * M) worst-case with zero regex backtracking (immune to ReDoS).
 */
function globMatch(pattern: string, text: string): boolean {
  let pIdx = 0;
  let sIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (sIdx < text.length) {
    if (pIdx < pattern.length && (pattern[pIdx] === '?' || pattern[pIdx] === text[sIdx])) {
      pIdx++;
      sIdx++;
    } else if (pIdx < pattern.length && pattern[pIdx] === '*') {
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

  while (pIdx < pattern.length && pattern[pIdx] === '*') {
    pIdx++;
  }

  return pIdx === pattern.length;
}

export class ResourceName implements ResourceNameParts {
  public readonly partition: string;
  public readonly service: string;
  public readonly region: string;
  public readonly tenant: string;
  public readonly resource: string;

  private constructor(parts: ResourceNameParts) {
    this.partition = parts.partition;
    this.service = parts.service;
    this.region = parts.region;
    this.tenant = parts.tenant;
    this.resource = parts.resource;
    Object.freeze(this);
  }

  public static create(input: CreateResourceNameInput): ResourceName {
    const partition =
      input.partition === undefined
        ? DEFAULT_NRN_PARTITION
        : String(input.partition).trim().toLowerCase();
    const service = String(input.service ?? '').trim().toLowerCase();
    const region =
      input.region === undefined
        ? DEFAULT_NRN_REGION
        : String(input.region).trim().toLowerCase();
    const tenant = String(input.tenant ?? '').trim().toLowerCase();
    const resource = String(input.resource ?? '').trim();

    if (!partition || !NRN_WILDCARD_SEGMENT_REGEX.test(partition)) {
      throw new Error(`Invalid NRN partition: '${partition}'`);
    }
    if (!service || !NRN_WILDCARD_SEGMENT_REGEX.test(service)) {
      throw new Error(`Invalid NRN service: '${service}'`);
    }
    if (!region || !NRN_WILDCARD_SEGMENT_REGEX.test(region)) {
      throw new Error(`Invalid NRN region: '${region}'`);
    }
    if (!tenant || !NRN_WILDCARD_SEGMENT_REGEX.test(tenant)) {
      throw new Error(`Invalid NRN tenant: '${tenant}'`);
    }
    if (!resource || !NRN_RESOURCE_PATH_REGEX.test(resource) || resource.includes('..')) {
      throw new Error(`Invalid NRN resource path: '${resource}'`);
    }

    return new ResourceName({ partition, service, region, tenant, resource });
  }

  /**
   * Parses a canonical 6-segment NRN string (`nrn:partition:service:region:tenant:resource`).
   * Rejects empty segments rather than coercing them to defaults. Returns `null` if invalid.
   */
  public static tryParse(raw: string): ResourceName | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed.startsWith('nrn:')) return null;

    // Split only the first 5 colons so `resource` may contain colons (e.g. `_system:flow:flw_1`)
    const segments: string[] = [];
    let cursor = 0;
    for (let i = 0; i < 5; i++) {
      const idx = trimmed.indexOf(':', cursor);
      if (idx === -1) return null;
      segments.push(trimmed.slice(cursor, idx));
      cursor = idx + 1;
    }
    segments.push(trimmed.slice(cursor));

    if (segments.length !== 6 || segments[0] !== 'nrn') return null;
    if (segments.some((seg) => seg.trim().length === 0)) return null;

    try {
      return ResourceName.create({
        partition: segments[1],
        service: segments[2],
        region: segments[3],
        tenant: segments[4],
        resource: segments[5],
      });
    } catch {
      return null;
    }
  }

  public static parse(raw: string): ResourceName {
    const parsed = ResourceName.tryParse(raw);
    if (!parsed) {
      throw new Error(`Invalid NodeStack Resource Name (NRN): '${raw}'`);
    }
    return parsed;
  }

  public static isValid(raw: string): boolean {
    return ResourceName.tryParse(raw) !== null;
  }

  public get resourceType(): string {
    const slashIdx = this.resource.indexOf('/');
    return slashIdx === -1 ? this.resource : this.resource.slice(0, slashIdx);
  }

  public get resourceKey(): string {
    const slashIdx = this.resource.indexOf('/');
    return slashIdx === -1 ? '' : this.resource.slice(slashIdx + 1);
  }

  public toString(): string {
    return `nrn:${this.partition}:${this.service}:${this.region}:${this.tenant}:${this.resource}`;
  }

  public toJSON(): string {
    return this.toString();
  }

  public equals(other: ResourceName | string): boolean {
    const otherStr = typeof other === 'string' ? other : other.toString();
    return this.toString() === otherStr;
  }

  /**
   * Checks whether this concrete (or patterned) NRN matches a given NRN wildcard pattern.
   * Supports `*` and `?` wildcards per segment as well as global `*` in linear/polynomial time.
   */
  public matches(pattern: string | ResourceName): boolean {
    const patternStr = typeof pattern === 'string' ? pattern.trim() : pattern.toString();
    if (patternStr === '*' || patternStr === 'nrn:*') {
      return true;
    }
    const parsedPattern = typeof pattern === 'string' ? ResourceName.tryParse(patternStr) : pattern;
    if (!parsedPattern) {
      return false;
    }

    return (
      globMatch(parsedPattern.partition, this.partition) &&
      globMatch(parsedPattern.service, this.service) &&
      globMatch(parsedPattern.region, this.region) &&
      globMatch(parsedPattern.tenant, this.tenant) &&
      globMatch(parsedPattern.resource, this.resource)
    );
  }
}
