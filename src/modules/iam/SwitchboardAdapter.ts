import {
  DEFAULT_NRN_PARTITION,
  DEFAULT_NRN_REGION,
  PolicyStatement,
  PrincipalMatcher,
  ResourceName,
} from '@nodestackapp/contracts';
import type { PolicyResourceType, ResourceAccessModel, ResourceAccessRule } from '../../authz/types';
import { getCanonicalScope, getCanonicalWildcardScope } from '../../authz/canonicalScopes';

export const RESOURCE_TYPE_TO_SERVICE: Record<PolicyResourceType, string> = {
  collection: 'datastore',
  function: 'compute',
  flow: 'workflows',
  queue: 'messaging',
  cron: 'scheduler',
  app: 'iam',
};

export interface SwitchboardTranslateOptions {
  readonly tenant: string;
  readonly region?: string;
  readonly partition?: string;
}

/**
 * Translates Admin UI Switchboard `ResourceAccessModel` entries into
 * canonical IAM `PolicyStatement[]` using 6-segment `ResourceName`s (NRNs).
 */
export class SwitchboardAdapter {
  public static toServiceNamespace(resourceType: PolicyResourceType): string {
    return RESOURCE_TYPE_TO_SERVICE[resourceType] || resourceType;
  }

  public static toCanonicalAction(resourceType: PolicyResourceType, action: string): string {
    const service = SwitchboardAdapter.toServiceNamespace(resourceType);
    const cleanAction = String(action || '').trim().toLowerCase();
    if (cleanAction.includes(':')) return cleanAction;
    return `${service}:${cleanAction}`;
  }

  public static toResourceName(
    resourceType: PolicyResourceType,
    resourceName: string,
    options: SwitchboardTranslateOptions
  ): ResourceName {
    const service = SwitchboardAdapter.toServiceNamespace(resourceType);
    const cleanName = resourceType === 'app' ? '*' : String(resourceName || '*').trim();
    return ResourceName.create({
      partition: options.partition ?? DEFAULT_NRN_PARTITION,
      service,
      region: options.region ?? DEFAULT_NRN_REGION,
      tenant: options.tenant || 'default',
      resource: `${resourceType}/${cleanName}`,
    });
  }

  public static ruleToStatements(
    resourceType: PolicyResourceType,
    resourceName: string,
    rule: ResourceAccessRule,
    options: SwitchboardTranslateOptions
  ): PolicyStatement[] {
    const nrn = SwitchboardAdapter.toResourceName(resourceType, resourceName, options).toString();
    const rowScope = resourceType === 'collection' && rule.rowScope === 'filtered' ? 'filtered' : 'all';

    if (rule.subject === 'public') {
      return [
        {
          sid: rule.id,
          effect: 'allow',
          principals: ['public'],
          actions: rule.actions.map((a) => SwitchboardAdapter.toCanonicalAction(resourceType, a)),
          resources: [nrn],
          ...(rule.condition
            ? {
                condition: {
                  rowScope,
                  rule: rule.condition,
                },
              }
            : {}),
        },
      ];
    }

    if (rule.subject === 'authenticated') {
      return [
        {
          sid: rule.id,
          effect: 'allow',
          principals: ['authenticated'],
          actions: rule.actions.map((a) => SwitchboardAdapter.toCanonicalAction(resourceType, a)),
          resources: [nrn],
          ...(rule.condition
            ? {
                condition: {
                  rowScope,
                  rule: rule.condition,
                },
              }
            : {}),
        },
      ];
    }

    // 'permissioned': produce one statement per action requiring the matching canonical scope in principal.scopes
    const statements: PolicyStatement[] = [];
    for (const action of rule.actions) {
      const scope = getCanonicalScope(resourceType, resourceName, action, rowScope);
      const wildcard = getCanonicalWildcardScope(resourceType, resourceName, rowScope);
      const acceptedScopes = wildcard ? [scope, wildcard] : [scope];
      const principals: PrincipalMatcher[] = ['authenticated'];
      statements.push({
        sid: `${rule.id}:${action}`,
        effect: 'allow',
        principals,
        actions: [SwitchboardAdapter.toCanonicalAction(resourceType, action)],
        resources: [nrn],
        condition: {
          rowScope,
          ...(rule.condition ? { rule: rule.condition } : {}),
          operators: {
            StringEqualsIgnoreCase: {
              'principal.scopes': acceptedScopes,
            },
          },
        },
      });
    }
    return statements;
  }

  public static toPolicyStatements(
    access: ResourceAccessModel,
    options: SwitchboardTranslateOptions
  ): PolicyStatement[] {
    if (!access || !access.enabled || !Array.isArray(access.rules) || access.rules.length === 0) {
      return [];
    }
    const result: PolicyStatement[] = [];
    for (const rule of access.rules) {
      result.push(
        ...SwitchboardAdapter.ruleToStatements(
          access.resourceType,
          access.resourceName,
          rule,
          options
        )
      );
    }
    return result;
  }
}
