/**
 * Universal AWS-style IAM policy contracts shared across Server, Client SDK, CLI, and Plugins.
 */

export type PolicyEffect = 'allow' | 'deny';

export type PrincipalMatcher =
  | 'public'
  | 'authenticated'
  | `user:${string}`
  | `role:${string}`
  | `apiKey:${string}`
  | `service:${string}`
  | '*';

export interface PolicyCondition {
  /** Optional row-level / attribute filter expression evaluated by RuleEngine */
  readonly rule?: string | null;
  /** Optional row scope hint ('all' | 'filtered') */
  readonly rowScope?: 'all' | 'filtered';
  /** Optional attribute equality / operator checks (e.g. IpAddress, StringEquals) */
  readonly operators?: Record<string, Record<string, string | string[] | boolean | number>>;
}

export interface PolicyStatement {
  readonly sid?: string;
  readonly effect: PolicyEffect;
  readonly principals?: readonly PrincipalMatcher[];
  /** Action strings in `<service>:<action>` format, supporting wildcards e.g. `datastore:record:*` */
  readonly actions: readonly string[];
  /** ResourceArn (NRN) patterns supporting wildcards e.g. `nrn:ns:datastore:*:crm:collection/orders` */
  readonly resources: readonly string[];
  readonly condition?: PolicyCondition;
}

export interface PolicyDocument {
  readonly version: '2026-01-01';
  readonly statements: readonly PolicyStatement[];
}

export interface PolicyEvaluationRequest {
  readonly action: string;
  readonly resource: string; // Concrete ResourceArn string
  readonly principal: {
    readonly id?: string;
    readonly type: 'anonymous' | 'user' | 'admin' | 'super_admin' | 'api_key' | 'service';
    readonly roles?: readonly string[];
    readonly scopes?: readonly string[];
    readonly isAdmin?: boolean;
    readonly isSuperAdmin?: boolean;
  };
  readonly context?: Record<string, unknown>;
}

export interface PolicyEvaluationDecision {
  readonly allowed: boolean;
  readonly effect: 'allow' | 'explicit_deny' | 'implicit_deny';
  readonly reason: string;
  readonly matchedStatementIds: readonly string[];
  readonly rowFilter?: string;
}

export interface TenantMetadata {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly orgId: string;
  readonly region: string;
  readonly environment: 'development' | 'staging' | 'production';
  readonly status: 'active' | 'suspended' | 'provisioning' | 'deleting';
  readonly isDefault: boolean;
}

export type RuntimeRole =
  | 'all-in-one'
  | 'control-plane'
  | 'api-gateway'
  | 'worker'
  | 'scheduler';
