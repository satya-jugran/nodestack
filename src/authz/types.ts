export type PolicySubjectType = 'public' | 'authenticated' | 'scope' | 'role';

export type PolicyResourceType =
  | 'collection'
  | 'function'
  | 'flow'
  | 'queue'
  | 'cron'
  | 'app';

export type CollectionPolicyAction =
  | 'list'
  | 'view'
  | 'create'
  | 'update'
  | 'delete'
  | 'export'
  | 'import'
  | '*';

export type FunctionPolicyAction = 'invoke' | '*';
export type FlowPolicyAction = 'execute' | '*';
export type QueuePolicyAction = 'send' | 'read' | 'delete' | '*';
export type CronPolicyAction = 'read' | 'trigger' | '*';
export type AppPolicyAction = 'admin';

export type PolicyAction =
  | CollectionPolicyAction
  | FunctionPolicyAction
  | FlowPolicyAction
  | QueuePolicyAction
  | CronPolicyAction
  | AppPolicyAction;

export type PolicyRowScope = 'all' | 'filtered';

export const POLICY_SUBJECT_TYPES: readonly PolicySubjectType[] = [
  'public',
  'authenticated',
  'scope',
  'role',
] as const;

export const POLICY_RESOURCE_TYPES: readonly PolicyResourceType[] = [
  'collection',
  'function',
  'flow',
  'queue',
  'cron',
  'app',
] as const;

export const POLICY_ACTIONS_BY_RESOURCE: Record<PolicyResourceType, readonly string[]> = {
  collection: ['list', 'view', 'create', 'update', 'delete', 'export', 'import', '*'],
  function: ['invoke', '*'],
  flow: ['execute', '*'],
  queue: ['send', 'read', 'delete', '*'],
  cron: ['read', 'trigger', '*'],
  app: ['admin'],
};

export interface AccessPolicyModel {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  subjectType: PolicySubjectType;
  subjectValue: string | null;
  resourceType: PolicyResourceType;
  resourceName: string;
  actions: PolicyAction[];
  rowScope: PolicyRowScope;
  condition: string | null;
  system: boolean;
  created: string;
  updated: string;
}

export interface CreateAccessPolicyDto {
  id?: string;
  name: string;
  description?: string;
  enabled?: boolean;
  subjectType: PolicySubjectType;
  subjectValue?: string | null;
  resourceType: PolicyResourceType;
  resourceName: string;
  actions: PolicyAction[];
  rowScope?: PolicyRowScope;
  condition?: string | null;
  /** When true and targeting a collection with rlsEnabled=false, atomically enables RLS on that collection */
  enableRls?: boolean;
  system?: boolean;
}

export interface UpdateAccessPolicyDto {
  name?: string;
  description?: string;
  enabled?: boolean;
  subjectType?: PolicySubjectType;
  subjectValue?: string | null;
  resourceType?: PolicyResourceType;
  resourceName?: string;
  actions?: PolicyAction[];
  rowScope?: PolicyRowScope;
  condition?: string | null;
  enableRls?: boolean;
}

export interface ListPoliciesFilter {
  resourceType?: PolicyResourceType;
  resourceName?: string;
  subjectType?: PolicySubjectType;
  subjectValue?: string;
  enabled?: boolean;
}

export interface AuthorizationDecision {
  allowed: boolean;
  reason: string;
  matchedPolicyIds: string[];
}

export interface CollectionListDecision extends AuthorizationDecision {
  filter?: string;
}

export interface PermissionCatalogGrant {
  policyId: string;
  policyName: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  actions: PolicyAction[];
  rowScope: PolicyRowScope;
  condition: string | null;
}

export interface PermissionCatalogEntry {
  value: string;
  grants: PermissionCatalogGrant[];
}

export interface PermissionCatalog {
  scopes: PermissionCatalogEntry[];
  roles: PermissionCatalogEntry[];
  summary: {
    totalPolicies: number;
    enabledPolicies: number;
    uniqueScopes: number;
    uniqueRoles: number;
  };
}

export interface SimulateAccessInput {
  subjectType?: PolicySubjectType | 'admin' | 'apiKey';
  scopes?: string[];
  roles?: string[];
  apiKeyId?: string;
  userId?: string;
  identityId?: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  action: PolicyAction;
  record?: Record<string, any>;
  data?: Record<string, any>;
  clientIp?: string;
}

export interface SimulateAccessResult {
  allowed: boolean;
  status: number;
  reason: string;
  isAdmin: boolean;
  rlsEnabled?: boolean;
  resourceType: PolicyResourceType;
  resourceName: string;
  action: PolicyAction;
  matchedPolicies: Array<{
    id: string;
    name: string;
    subjectType: PolicySubjectType;
    subjectValue: string | null;
    rowScope: PolicyRowScope;
    condition: string | null;
  }>;
  effectiveRowFilter: string | null;
}
