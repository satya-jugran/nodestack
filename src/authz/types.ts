export type AccessSubjectMode = 'public' | 'authenticated' | 'permissioned';
export type AccessRowScope = 'all' | 'filtered';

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
  | 'import';

export type FunctionPolicyAction = 'invoke';
export type FlowPolicyAction = 'execute';
export type QueuePolicyAction = 'send' | 'read' | 'delete';
export type CronPolicyAction = 'read' | 'trigger';
export type AppPolicyAction = 'admin';

export type PolicyAction =
  | CollectionPolicyAction
  | FunctionPolicyAction
  | FlowPolicyAction
  | QueuePolicyAction
  | CronPolicyAction
  | AppPolicyAction;

export const ACCESS_SUBJECT_MODES: readonly AccessSubjectMode[] = [
  'public',
  'authenticated',
  'permissioned',
] as const;

export const POLICY_RESOURCE_TYPES: readonly PolicyResourceType[] = [
  'collection',
  'function',
  'flow',
  'queue',
  'cron',
  'app',
] as const;

export const POLICY_ACTIONS_BY_RESOURCE: Record<PolicyResourceType, readonly PolicyAction[]> = {
  collection: ['list', 'view', 'create', 'update', 'delete', 'export', 'import'],
  function: ['invoke'],
  flow: ['execute'],
  queue: ['send', 'read', 'delete'],
  cron: ['read', 'trigger'],
  app: ['admin'],
};

export interface ResourceAccessRuleInput {
  id?: string;
  subject: AccessSubjectMode;
  actions: PolicyAction[];
  rowScope?: AccessRowScope;
  condition?: string | null;
}

export interface ResourceAccessRule {
  id: string;
  subject: AccessSubjectMode;
  actions: PolicyAction[];
  rowScope: AccessRowScope;
  condition: string | null;
}

export interface ResourceAccessModel {
  id: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  enabled: boolean;
  rules: ResourceAccessRule[];
  canonicalScopes: string[];
  system: boolean;
  created: string;
  updated: string;
}

export interface SetResourceAccessDto {
  enabled: boolean;
  rules: ResourceAccessRuleInput[];
  system?: boolean;
}

export interface ResourceAccessSeed extends SetResourceAccessDto {
  resourceType: PolicyResourceType;
  resourceName: string;
}

export interface SwitchboardFilter {
  resourceType?: PolicyResourceType;
  search?: string;
  status?: 'all' | 'allowed' | 'denied';
}

export interface SwitchboardResourceEntry {
  resourceId: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  displayName: string;
  enabled: boolean;
  rules: ResourceAccessRule[];
  canonicalScopes: string[];
  availableScopes: string[];
  system: boolean;
  meta?: Record<string, any>;
}

export interface AuthorizationDecision {
  allowed: boolean;
  reason: string;
  matchedRuleIds: string[];
}

export interface CollectionListDecision extends AuthorizationDecision {
  filter?: string;
}

export interface PermissionCatalogResource {
  resourceId: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  displayName: string;
  enabled: boolean;
  scopes: string[];
}

export interface PermissionCatalog {
  scopes: string[];
  resources: PermissionCatalogResource[];
  summary: {
    totalResources: number;
    allowedResources: number;
    deniedResources: number;
    activeScopes: number;
  };
}

export interface LocalRoleModel {
  id: string;
  name: string;
  description: string | null;
  permissions: string[];
  memberCount?: number;
  created: string;
  updated: string;
}

export interface CreateLocalRoleDto {
  name: string;
  description?: string | null;
  permissions: string[];
}

export interface UpdateLocalRoleDto {
  name?: string;
  description?: string | null;
  permissions?: string[];
}

export interface UserAccessDetail {
  collection: string;
  recordId: string;
  roleIds: string[];
  roles: LocalRoleModel[];
  permissions: string[];
  effectivePermissions: string[];
}

export interface SimulateAccessInput {
  subjectType?: AccessSubjectMode | 'admin' | 'apiKey' | 'localUser';
  scopes?: string[];
  apiKeyId?: string;
  userId?: string;
  userCollection?: string;
  identityId?: string;
  email?: string;
  resourceType: PolicyResourceType;
  resourceName: string;
  action: string;
  record?: Record<string, any>;
  data?: Record<string, any>;
}

export interface SimulateAccessResult {
  allowed: boolean;
  reason: string;
  matchedRules: Array<{
    id: string;
    subject: AccessSubjectMode;
    actions: PolicyAction[];
    rowScope: AccessRowScope;
    condition: string | null;
    canonicalScopes: string[];
  }>;
  effectiveRowFilter?: string | null;
  evaluatedAuth?: {
    id: string | null;
    isAdmin: boolean;
    isSuperAdmin?: boolean;
    scopes?: string[];
  } | null;
}
