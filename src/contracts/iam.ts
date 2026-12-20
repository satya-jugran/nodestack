import type {
  PolicyEvaluationDecision,
  PolicyEvaluationRequest,
  PolicyStatement,
} from '@nodestackapp/contracts';

export const SYSTEM_USERS_COLLECTION = '_users';
export const SYSTEM_USERS_COLLECTION_ID = 'c_users_system';

export type PolicyResourceType =
  | 'collection'
  | 'function'
  | 'flow'
  | 'queue'
  | 'cron'
  | 'app';

export const POLICY_RESOURCE_TYPES: readonly PolicyResourceType[] = [
  'collection',
  'function',
  'flow',
  'queue',
  'cron',
  'app',
] as const;

export interface AuthClaims {
  id: string;
  email: string;
  verified?: boolean;
  displayName?: string | null;
  avatar?: string | null;
  principalType?: 'user' | 'admin' | 'api_key';
  tokenKey: string;
  isAdmin: boolean;
  elevatedByPolicy?: boolean;
  isSuperAdmin?: boolean;
  isTenantScoped?: boolean;
  isApiKey?: boolean;
  apiKeyId?: string;
  apiKeyName?: string;
  scopes?: string[];
  allowedIps?: string[];
  appId?: string;
  appName?: string;
  authProvider?: 'local' | 'external_oidc' | 'api_key';
  issuer?: string;
  subject?: string;
  emailVerified?: boolean;
  clientId?: string;
  jti?: string;
  amr?: string[];
  actor?: {
    sub: string;
    ticket_ref?: string;
    act?: any;
  };
  exp?: number;
  iat?: number;
  [key: string]: any;
}

/**
 * Safe public/profile projection returned when expanding a `relation -> _users` field.
 * `email` is included ONLY when the caller is an Admin or the user themselves.
 */
export interface ExpandedUserDto {
  id: string;
  displayName: string | null;
  avatar: string | null;
  verified: boolean;
  created: string;
  email?: string | null;
}

/**
 * Pure projection helper for `_users` relation expansion (breaks RecordSanitizer -> UserService cycle).
 */
export function projectExpandedUser(
  row: Record<string, any>,
  callerAuth?: AuthClaims | any
): ExpandedUserDto {
  const isOwner = Boolean(
    callerAuth?.id && row.id && callerAuth.id === row.id && !callerAuth?.isApiKey
  );
  const isAdmin = Boolean(callerAuth?.isAdmin);
  const dto: ExpandedUserDto = {
    id: String(row.id),
    displayName: row.displayName ?? null,
    avatar: row.avatar ?? null,
    verified:
      typeof row.verified === 'boolean'
        ? row.verified
        : row.verified === 1 || row.verified === '1' || row.verified === 'true',
    created: String(row.created || ''),
  };
  if (isOwner || isAdmin) {
    dto.email = row.email ?? null;
  }
  return dto;
}

/**
 * Policy Decision Point (PDP) port implemented by IAM AuthorizationService / PolicyEvaluator.
 * Used across Datastore, Compute, Workflows, Messaging, Scheduler, Storage, and Gateway.
 */
export interface IPolicyEvaluator {
  // Universal v3 declarative IAM evaluation
  evaluatePolicy?(request: PolicyEvaluationRequest): Promise<PolicyEvaluationDecision>;
  registerStatements?(statements: readonly PolicyStatement[]): void;

  // Current resource-access & RBAC surface used by services
  isAppAdmin(auth: AuthClaims | null | undefined): Promise<boolean>;
  getUserPermissions(userId: string): Promise<string[]>;
  getUserRoles(userId: string): Promise<any[]>;
  getEffectiveUserPermissions(userId: string): Promise<string[]>;
  getUserAccessDetail(userId: string): Promise<any>;
  setUserPermissions(userId: string, permissions: string[]): Promise<any>;
  setUserRoles(userId: string, roleIds: string[]): Promise<any[]>;
  resolveRoleIdsOrThrow(roleIds: string[]): Promise<any[]>;
  deleteUserPermissions(userId: string): Promise<void>;
  invalidateUserPermissionsCache(userId?: string): void;
  clearCache(): void;

  authorizeEntity(
    auth: AuthClaims | null | undefined,
    resourceType: any,
    resourceName: string,
    action: string
  ): Promise<{ allowed: boolean; reason: string; matchedRuleIds: string[] }>;
  authorizeCollectionList(
    auth: AuthClaims | null | undefined,
    collection: any
  ): Promise<{ allowed: boolean; reason: string; matchedRuleIds: string[]; filter?: string }>;
  authorizeCollectionRecord(
    auth: AuthClaims | null | undefined,
    collection: any,
    action: any,
    record?: Record<string, any>
  ): Promise<{ allowed: boolean; reason: string; matchedRuleIds: string[] }>;
  deleteResourceAccess(resourceType: any, resourceName: string): Promise<void>;
  renameResourceAccess(resourceType: any, oldName: string, newName: string): Promise<void>;
  syncCollectionRlsState(collectionName: string, rlsEnabled: boolean): Promise<void>;
  [key: string]: any;
}

export interface IAuthVerifier {
  verifyToken(token: string): Promise<AuthClaims>;
  verifyClaims(claims: AuthClaims): Promise<boolean>;
  invalidateTokenCache?(): void;
}

export interface IUserDirectory {
  getById(id: string): Promise<any>;
  getAuthSnapshot(id: string): Promise<any>;
  invalidateCache?(userId?: string): void;
}

export interface PermissionActionDefinition {
  readonly service: string;
  readonly resourceType: string;
  readonly actions: readonly string[];
  readonly description?: string;
}

/**
 * Multi-bound contributor letting each IServiceModule declare
 * its own IAM service namespace, resource types, and actions dynamically.
 */
export interface IPermissionContributor {
  readonly service: string;
  getPermissionDefinitions(): readonly PermissionActionDefinition[];
}
