import * as crypto from 'crypto';
import { DatabaseService } from '../database/DatabaseService';
import { SchemaService } from '../schema/SchemaService';
import { CollectionModel } from '../schema/models/Collection';
import { RuleEngine } from '../rules/RuleEngine';
import { AuthClaims } from '../auth/AuthService';
import { AppError, ConflictError, NotFoundError } from '../core/errors/AppError';
import {
  AccessPolicyModel,
  CollectionListDecision,
  CreateAccessPolicyDto,
  ListPoliciesFilter,
  POLICY_ACTIONS_BY_RESOURCE,
  POLICY_RESOURCE_TYPES,
  POLICY_SUBJECT_TYPES,
  PermissionCatalog,
  PermissionCatalogEntry,
  PolicyAction,
  PolicyResourceType,
  PolicyRowScope,
  PolicySubjectType,
  SimulateAccessInput,
  SimulateAccessResult,
  UpdateAccessPolicyDto,
  AuthorizationDecision,
} from './types';

const VIEW_DISALLOWED_ACTIONS = new Set(['create', 'update', 'delete', 'import']);

export class AuthorizationService {
  private policyCache: AccessPolicyModel[] | null = null;
  private loadPromise: Promise<AccessPolicyModel[]> | null = null;
  private cacheVersion = 0;

  constructor(
    private readonly db: DatabaseService,
    private readonly schema: SchemaService,
    private readonly ruleEngine: RuleEngine
  ) {}

  public clearCache(): void {
    this.cacheVersion++;
    this.policyCache = null;
    this.loadPromise = null;
  }

  private hasSyncDriver(): boolean {
    const activeDriver =
      typeof (this.db as any).getDriver === 'function'
        ? (this.db as any).getDriver()
        : (this.db as any).getRootDriver?.();
    return Boolean(activeDriver && typeof (activeDriver as any).prepareSync === 'function');
  }

  private mapRow(row: any): AccessPolicyModel {
    let actions: PolicyAction[] = [];
    if (Array.isArray(row.actions)) {
      actions = row.actions;
    } else if (typeof row.actions === 'string') {
      try {
        const parsed = JSON.parse(row.actions || '[]');
        actions = Array.isArray(parsed) ? parsed : [];
      } catch {
        actions = [];
      }
    }

    const rowScope: PolicyRowScope = row.rowScope === 'filtered' ? 'filtered' : 'all';
    const condition =
      typeof row.rowCondition === 'string' && row.rowCondition.trim().length > 0
        ? row.rowCondition.trim()
        : null;

    return {
      id: String(row.id),
      name: String(row.name || ''),
      description: String(row.description || ''),
      enabled: Boolean(row.enabled),
      subjectType: row.subjectType as PolicySubjectType,
      subjectValue: row.subjectValue !== null && row.subjectValue !== undefined ? String(row.subjectValue) : null,
      resourceType: row.resourceType as PolicyResourceType,
      resourceName: String(row.resourceName || '*'),
      actions,
      rowScope,
      condition,
      system: Boolean(row.system),
      created: String(row.created || ''),
      updated: String(row.updated || ''),
    };
  }

  private async loadAllPolicies(): Promise<AccessPolicyModel[]> {
    if (this.policyCache !== null) {
      return this.policyCache;
    }
    if (this.loadPromise) {
      return this.loadPromise;
    }

    const loadVersion = this.cacheVersion;
    let promise: Promise<AccessPolicyModel[]> | null = null;
    promise = (async () => {
      try {
        const rows = await this.db.all<any>(
          'SELECT * FROM _access_policies ORDER BY created ASC, id ASC'
        );
        const mapped = (rows || []).map((r) => this.mapRow(r));
        if (this.cacheVersion === loadVersion) {
          this.policyCache = mapped;
        }
        return mapped;
      } catch (err: any) {
        // If table doesn't exist yet during early bootstrap, fail closed with empty list
        const msg = String(err?.message || '').toLowerCase();
        if (msg.includes('no such table') || msg.includes('does not exist') || msg.includes('invalid object name')) {
          return [];
        }
        throw err;
      } finally {
        if (this.loadPromise === promise) {
          this.loadPromise = null;
        }
      }
    })();

    this.loadPromise = promise;
    return promise;
  }

  private async getEnabledPolicies(): Promise<AccessPolicyModel[]> {
    const all = await this.loadAllPolicies();
    return all.filter((p) => p.enabled);
  }

  public async listPolicies(filter?: ListPoliciesFilter): Promise<AccessPolicyModel[]> {
    const all = await this.loadAllPolicies();
    if (!filter) return [...all];

    return all.filter((p) => {
      if (filter.resourceType && p.resourceType !== filter.resourceType) return false;
      if (filter.resourceName && p.resourceName.toLowerCase() !== filter.resourceName.trim().toLowerCase()) {
        return false;
      }
      if (filter.subjectType && p.subjectType !== filter.subjectType) return false;
      if (
        filter.subjectValue !== undefined &&
        (p.subjectValue || '').toLowerCase() !== String(filter.subjectValue).trim().toLowerCase()
      ) {
        return false;
      }
      if (filter.enabled !== undefined && p.enabled !== filter.enabled) return false;
      return true;
    });
  }

  public async getPolicy(id: string): Promise<AccessPolicyModel | undefined> {
    const all = await this.loadAllPolicies();
    return all.find((p) => p.id === id);
  }

  public async getPolicyOrThrow(id: string): Promise<AccessPolicyModel> {
    const policy = await this.getPolicy(id);
    if (!policy) {
      throw new NotFoundError(`Access policy '${id}' not found`);
    }
    return policy;
  }

  private normalizeAndValidatePolicy(
    input: {
      name: string;
      description?: string;
      enabled: boolean;
      subjectType: PolicySubjectType;
      subjectValue?: string | null;
      resourceType: PolicyResourceType;
      resourceName: string;
      actions: PolicyAction[];
      rowScope?: PolicyRowScope;
      condition?: string | null;
    },
    targetCollection?: CollectionModel
  ): {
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
  } {
    const name = String(input.name || '').trim();
    if (!name) {
      throw new AppError('Policy name is required', 400);
    }

    const description = String(input.description || '').trim();

    if (!POLICY_SUBJECT_TYPES.includes(input.subjectType)) {
      throw new AppError(
        `Invalid subjectType '${String(input.subjectType)}'. Expected one of: ${POLICY_SUBJECT_TYPES.join(', ')}`,
        400
      );
    }

    if (!POLICY_RESOURCE_TYPES.includes(input.resourceType)) {
      throw new AppError(
        `Invalid resourceType '${String(input.resourceType)}'. Expected one of: ${POLICY_RESOURCE_TYPES.join(', ')}`,
        400
      );
    }

    // Security invariant: never allow public or generic authenticated to elevate to App Admin
    if (input.resourceType === 'app' && (input.subjectType === 'public' || input.subjectType === 'authenticated')) {
      throw new AppError(
        `App admin policies require subjectType 'scope' or 'role' (cannot grant app admin to '${input.subjectType}')`,
        400
      );
    }

    let subjectValue: string | null = null;
    if (input.subjectType === 'scope' || input.subjectType === 'role') {
      const cleanVal = String(input.subjectValue || '').trim();
      if (!cleanVal) {
        throw new AppError(`subjectValue is required when subjectType is '${input.subjectType}'`, 400);
      }
      if (cleanVal.length > 150) {
        throw new AppError('subjectValue must be at most 150 characters', 400);
      }
      subjectValue = cleanVal;
    } else if (input.subjectValue !== undefined && input.subjectValue !== null && String(input.subjectValue).trim() !== '') {
      throw new AppError(`subjectValue must be empty/null when subjectType is '${input.subjectType}'`, 400);
    }

    let resourceName = String(input.resourceName || '').trim();
    if (input.resourceType === 'app') {
      resourceName = '*';
    } else if (!resourceName) {
      throw new AppError('resourceName is required (entity name or "*")', 400);
    }

    if (!Array.isArray(input.actions) || input.actions.length === 0) {
      throw new AppError('At least one action is required', 400);
    }

    const allowedActions = new Set(POLICY_ACTIONS_BY_RESOURCE[input.resourceType]);
    const normalizedActions: PolicyAction[] = [];
    const seen = new Set<string>();
    for (const rawAct of input.actions) {
      const act = String(rawAct || '').trim().toLowerCase();
      if (!allowedActions.has(act)) {
        throw new AppError(
          `Invalid action '${rawAct}' for resourceType '${input.resourceType}'. Allowed: ${Array.from(allowedActions).join(', ')}`,
          400
        );
      }
      if (!seen.has(act)) {
        seen.add(act);
        normalizedActions.push(act as PolicyAction);
      }
    }

    if (targetCollection && targetCollection.type === 'view') {
      const disallowed = normalizedActions.filter((a) => VIEW_DISALLOWED_ACTIONS.has(a));
      if (disallowed.length > 0) {
        throw new AppError(
          `View collection '${targetCollection.name}' is read-only and does not support actions: ${disallowed.join(', ')}`,
          400
        );
      }
    }

    const rawCondition =
      input.condition !== undefined && input.condition !== null ? String(input.condition).trim() : '';

    let rowScope: PolicyRowScope = 'all';
    let condition: string | null = null;

    if (input.resourceType === 'collection') {
      rowScope = input.rowScope || (rawCondition ? 'filtered' : 'all');
      if (rowScope !== 'all' && rowScope !== 'filtered') {
        throw new AppError(`Invalid rowScope '${String(rowScope)}'. Expected 'all' or 'filtered'`, 400);
      }
      if (rowScope === 'filtered') {
        if (!rawCondition) {
          throw new AppError("condition is required when rowScope is 'filtered'", 400);
        }
        condition = rawCondition;
        this.validateConditionExpression(condition, targetCollection);
      } else {
        if (rawCondition) {
          throw new AppError("condition must be null/empty when rowScope is 'all'", 400);
        }
        condition = null;
      }
    } else {
      if (input.rowScope && input.rowScope !== 'all') {
        throw new AppError(`rowScope 'filtered' is only supported for 'collection' resources`, 400);
      }
      if (rawCondition) {
        throw new AppError(`condition is only supported for 'collection' resources`, 400);
      }
      rowScope = 'all';
      condition = null;
    }

    return {
      name,
      description,
      enabled: Boolean(input.enabled),
      subjectType: input.subjectType,
      subjectValue,
      resourceType: input.resourceType,
      resourceName,
      actions: normalizedActions,
      rowScope,
      condition,
    };
  }

  private validateConditionExpression(condition: string, collection?: CollectionModel): void {
    // Check balanced parentheses & quotes
    let depth = 0;
    let inQuote: string | null = null;
    for (let i = 0; i < condition.length; i++) {
      const ch = condition[i];
      if (inQuote) {
        if (ch === '\\') {
          i++;
        } else if (ch === inQuote) {
          inQuote = null;
        }
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth < 0) {
          throw new AppError(`Invalid condition syntax (unbalanced parentheses): '${condition}'`, 400);
        }
      }
    }
    if (inQuote) {
      throw new AppError(`Invalid condition syntax (unclosed string literal): '${condition}'`, 400);
    }
    if (depth !== 0) {
      throw new AppError(`Invalid condition syntax (unbalanced parentheses): '${condition}'`, 400);
    }

    if (collection) {
      const allowedFields = this.buildAllowedFields(collection);
      const referenced = RuleEngine.extractReferencedFields(condition);
      for (const field of referenced) {
        if (!allowedFields.has(field)) {
          throw new AppError(
            `Condition references unknown field '${field}' on collection '${collection.name}'`,
            400
          );
        }
      }
    }
  }

  public async createPolicy(dto: CreateAccessPolicyDto): Promise<AccessPolicyModel> {
    let targetCollection: CollectionModel | undefined;
    const enabled = dto.enabled !== undefined ? Boolean(dto.enabled) : true;

    if (dto.resourceType === 'collection' && dto.resourceName && dto.resourceName.trim() !== '*') {
      const col = await Promise.resolve(this.schema.getCollection(dto.resourceName.trim()));
      if (!col) {
        throw new NotFoundError(`Collection '${dto.resourceName}' not found`);
      }
      targetCollection = col;

      if (!col.rlsEnabled) {
        if (dto.enableRls === true) {
          targetCollection = await Promise.resolve(this.schema.updateCollection(col.id, { rlsEnabled: true }));
        } else if (enabled) {
          throw new AppError(
            `Collection '${col.name}' has RLS disabled (Admin-only). Enable RLS on the collection (or pass enableRls: true) before creating non-admin access policies.`,
            400,
            { code: 'RLS_DISABLED' }
          );
        }
      }
    }

    const normalized = this.normalizeAndValidatePolicy(
      {
        name: dto.name,
        description: dto.description,
        enabled,
        subjectType: dto.subjectType,
        subjectValue: dto.subjectValue,
        resourceType: dto.resourceType,
        resourceName: targetCollection ? targetCollection.name : dto.resourceName,
        actions: dto.actions,
        rowScope: dto.rowScope,
        condition: dto.condition,
      },
      targetCollection
    );

    const id = dto.id?.trim() || `pol_${crypto.randomBytes(8).toString('hex')}`;
    const existing = await this.getPolicy(id);
    if (existing) {
      throw new ConflictError(`Access policy with id '${id}' already exists`);
    }

    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO _access_policies (
          id, name, description, enabled, subjectType, subjectValue,
          resourceType, resourceName, actions, rowScope, rowCondition,
          system, created, updated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        normalized.name,
        normalized.description,
        normalized.enabled ? 1 : 0,
        normalized.subjectType,
        normalized.subjectValue,
        normalized.resourceType,
        normalized.resourceName,
        JSON.stringify(normalized.actions),
        normalized.rowScope,
        normalized.condition,
        dto.system ? 1 : 0,
        now,
        now
      );

    this.clearCache();
    return this.getPolicyOrThrow(id);
  }

  public async ensureSystemPolicy(
    dto: CreateAccessPolicyDto & { id: string },
    options?: { syncIfChanged?: boolean }
  ): Promise<AccessPolicyModel> {
    const existing = await this.getPolicy(dto.id);
    if (existing) {
      if (options?.syncIfChanged) {
        const desiredActions = [...dto.actions].map((a) => String(a).trim()).sort();
        const currentActions = [...existing.actions].map((a) => String(a).trim()).sort();
        const desiredCondition =
          typeof dto.condition === 'string' && dto.condition.trim().length > 0 ? dto.condition.trim() : null;
        const desiredRowScope: PolicyRowScope = dto.rowScope === 'filtered' ? 'filtered' : 'all';
        const desiredSubjectValue =
          dto.subjectType === 'public' || dto.subjectType === 'authenticated'
            ? null
            : dto.subjectValue !== undefined && dto.subjectValue !== null
              ? String(dto.subjectValue).trim()
              : null;
        const desiredEnabled = dto.enabled !== undefined ? Boolean(dto.enabled) : true;

        const changed =
          existing.name !== dto.name.trim() ||
          existing.enabled !== desiredEnabled ||
          existing.subjectType !== dto.subjectType ||
          existing.subjectValue !== desiredSubjectValue ||
          existing.resourceType !== dto.resourceType ||
          existing.resourceName !== dto.resourceName.trim() ||
          existing.rowScope !== desiredRowScope ||
          existing.condition !== desiredCondition ||
          JSON.stringify(currentActions) !== JSON.stringify(desiredActions);

        if (changed) {
          return this.updatePolicy(
            existing.id,
            {
              name: dto.name,
              description: dto.description,
              enabled: desiredEnabled,
              subjectType: dto.subjectType,
              subjectValue: desiredSubjectValue,
              resourceType: dto.resourceType,
              resourceName: dto.resourceName,
              actions: dto.actions,
              rowScope: desiredRowScope,
              condition: desiredCondition,
              enableRls: dto.enableRls,
            },
            { allowSystem: true }
          );
        }
      }
      return existing;
    }
    return this.createPolicy({
      ...dto,
      system: true,
    });
  }

  public async updatePolicy(
    id: string,
    dto: UpdateAccessPolicyDto,
    options?: { allowSystem?: boolean }
  ): Promise<AccessPolicyModel> {
    const current = await this.getPolicyOrThrow(id);
    if (current.system && !options?.allowSystem) {
      throw new AppError(`System policy '${current.name}' cannot be modified`, 403);
    }

    const nextResourceType = dto.resourceType !== undefined ? dto.resourceType : current.resourceType;
    const nextResourceName = dto.resourceName !== undefined ? dto.resourceName : current.resourceName;
    const nextEnabled = dto.enabled !== undefined ? Boolean(dto.enabled) : current.enabled;
    const nextSubjectType = dto.subjectType !== undefined ? dto.subjectType : current.subjectType;
    const nextSubjectValue =
      dto.subjectValue !== undefined
        ? dto.subjectValue
        : nextSubjectType === 'public' || nextSubjectType === 'authenticated'
          ? null
          : current.subjectValue;

    let targetCollection: CollectionModel | undefined;
    if (nextResourceType === 'collection' && nextResourceName.trim() !== '*') {
      const col = await Promise.resolve(this.schema.getCollection(nextResourceName.trim()));
      if (!col) {
        throw new NotFoundError(`Collection '${nextResourceName}' not found`);
      }
      targetCollection = col;
      if (!col.rlsEnabled) {
        if (dto.enableRls === true) {
          targetCollection = await Promise.resolve(this.schema.updateCollection(col.id, { rlsEnabled: true }));
        } else if (nextEnabled) {
          throw new AppError(
            `Collection '${col.name}' has RLS disabled (Admin-only). Enable RLS on the collection (or pass enableRls: true) before activating access policies.`,
            400,
            { code: 'RLS_DISABLED' }
          );
        }
      }
    }

    const nextRowScope = dto.rowScope !== undefined ? dto.rowScope : current.rowScope;
    const nextCondition =
      dto.condition !== undefined
        ? dto.condition
        : nextRowScope === 'all'
          ? null
          : current.condition;

    const normalized = this.normalizeAndValidatePolicy(
      {
        name: dto.name !== undefined ? dto.name : current.name,
        description: dto.description !== undefined ? dto.description : current.description,
        enabled: nextEnabled,
        subjectType: nextSubjectType,
        subjectValue: nextSubjectValue,
        resourceType: nextResourceType,
        resourceName: targetCollection ? targetCollection.name : nextResourceName,
        actions: dto.actions !== undefined ? dto.actions : current.actions,
        rowScope: nextRowScope,
        condition: nextCondition,
      },
      targetCollection
    );

    const now = new Date().toISOString();
    await this.db
      .prepare(
        `UPDATE _access_policies SET
          name = ?,
          description = ?,
          enabled = ?,
          subjectType = ?,
          subjectValue = ?,
          resourceType = ?,
          resourceName = ?,
          actions = ?,
          rowScope = ?,
          rowCondition = ?,
          updated = ?
        WHERE id = ?`
      )
      .run(
        normalized.name,
        normalized.description,
        normalized.enabled ? 1 : 0,
        normalized.subjectType,
        normalized.subjectValue,
        normalized.resourceType,
        normalized.resourceName,
        JSON.stringify(normalized.actions),
        normalized.rowScope,
        normalized.condition,
        now,
        current.id
      );

    this.clearCache();
    return this.getPolicyOrThrow(current.id);
  }

  public async deletePolicy(id: string, options?: { allowSystem?: boolean }): Promise<void> {
    const current = await this.getPolicyOrThrow(id);
    if (current.system && !options?.allowSystem) {
      throw new AppError(`System policy '${current.name}' cannot be deleted`, 403);
    }
    await this.db.prepare('DELETE FROM _access_policies WHERE id = ?').run(current.id);
    this.clearCache();
  }

  public deletePoliciesForResourceSync(resourceType: PolicyResourceType, resourceName: string): void {
    try {
      this.db
        .prepareSync('DELETE FROM _access_policies WHERE resourceType = ? AND LOWER(resourceName) = LOWER(?)')
        .run(resourceType, resourceName);
      this.clearCache();
    } catch {
      // ignore if table not initialized
    }
  }

  public async deletePoliciesForResource(resourceType: PolicyResourceType, resourceName: string): Promise<void> {
    if (this.hasSyncDriver()) {
      this.deletePoliciesForResourceSync(resourceType, resourceName);
      return;
    }
    try {
      await this.db
        .prepare('DELETE FROM _access_policies WHERE resourceType = ? AND LOWER(resourceName) = LOWER(?)')
        .run(resourceType, resourceName);
      this.clearCache();
    } catch {
      // ignore if table not initialized
    }
  }

  public renameResourcePoliciesSync(
    resourceType: PolicyResourceType,
    oldName: string,
    newName: string
  ): void {
    if (!oldName || !newName || oldName === newName) return;
    try {
      const now = new Date().toISOString();
      this.db
        .prepareSync(
          'UPDATE _access_policies SET resourceName = ?, updated = ? WHERE resourceType = ? AND LOWER(resourceName) = LOWER(?)'
        )
        .run(newName, now, resourceType, oldName);
      this.clearCache();
    } catch {
      // ignore if table not initialized
    }
  }

  public async renameResourcePolicies(
    resourceType: PolicyResourceType,
    oldName: string,
    newName: string
  ): Promise<void> {
    if (!oldName || !newName || oldName === newName) return;
    if (this.hasSyncDriver()) {
      this.renameResourcePoliciesSync(resourceType, oldName, newName);
      return;
    }
    try {
      const now = new Date().toISOString();
      await this.db
        .prepare(
          'UPDATE _access_policies SET resourceName = ?, updated = ? WHERE resourceType = ? AND LOWER(resourceName) = LOWER(?)'
        )
        .run(newName, now, resourceType, oldName);
      this.clearCache();
    } catch {
      // ignore if table not initialized
    }
  }

  private matchesSubject(policy: AccessPolicyModel, auth: AuthClaims | null | undefined): boolean {
    switch (policy.subjectType) {
      case 'public':
        return true;
      case 'authenticated':
        return Boolean(auth && auth.id);
      case 'scope': {
        if (!auth || !auth.id || !policy.subjectValue || !Array.isArray(auth.scopes)) {
          return false;
        }
        return auth.scopes.some((s) => String(s).trim() === policy.subjectValue);
      }
      case 'role': {
        if (!auth || !auth.id || !policy.subjectValue) {
          return false;
        }
        // Cryptographically verified roles (e.g. external OIDC token claims) apply to all resource types including app:admin.
        if (Array.isArray(auth.roles) && auth.roles.some((r) => String(r).trim() === policy.subjectValue)) {
          return true;
        }
        // Local hydrated role values are ONLY trusted when the collection's `role` field is schema-enforced `adminOnly: true`,
        // and are never allowed to grant `app:admin` elevation.
        if (
          policy.resourceType !== 'app' &&
          Array.isArray(auth.trustedLocalRoles) &&
          auth.trustedLocalRoles.some((r) => String(r).trim() === policy.subjectValue)
        ) {
          return true;
        }
        return false;
      }
      default:
        return false;
    }
  }

  private matchesResourceAndAction(
    policy: AccessPolicyModel,
    resourceType: PolicyResourceType,
    resourceName: string,
    action: string
  ): boolean {
    if (policy.resourceType !== resourceType) return false;
    const pRes = policy.resourceName.trim().toLowerCase();
    const tRes = resourceName.trim().toLowerCase();
    if (pRes !== '*' && pRes !== tRes) return false;

    const targetAction = action.trim().toLowerCase();
    return policy.actions.some((a) => {
      const clean = String(a).trim().toLowerCase();
      return clean === '*' || clean === targetAction;
    });
  }

  private async findMatchingPolicies(
    auth: AuthClaims | null | undefined,
    resourceType: PolicyResourceType,
    resourceName: string,
    action: string
  ): Promise<AccessPolicyModel[]> {
    const enabled = await this.getEnabledPolicies();
    return enabled.filter(
      (p) =>
        this.matchesResourceAndAction(p, resourceType, resourceName, action) &&
        this.matchesSubject(p, auth)
    );
  }

  /**
   * Evaluates whether a verified caller should be elevated to App-level `isAdmin: true`
   * via an enabled `resourceType: 'app', actions: ['admin']` policy.
   * NEVER elevates `isSuperAdmin`.
   */
  public async isAppAdmin(auth: AuthClaims | null | undefined): Promise<boolean> {
    if (!auth || !auth.id) return false;
    if (auth.isAdmin) return true;
    const matches = await this.findMatchingPolicies(auth, 'app', '*', 'admin');
    return matches.length > 0;
  }

  /**
   * Unified authorization check for non-collection entities (`function`, `flow`, `queue`, `cron`).
   */
  public async authorizeEntity(
    auth: AuthClaims | null | undefined,
    resourceType: 'function' | 'flow' | 'queue' | 'cron',
    resourceName: string,
    action: PolicyAction
  ): Promise<AuthorizationDecision> {
    if (auth?.isAdmin) {
      return {
        allowed: true,
        reason: 'Admin access',
        matchedPolicyIds: [],
      };
    }

    const matches = await this.findMatchingPolicies(auth, resourceType, resourceName, action);
    if (matches.length === 0) {
      return {
        allowed: false,
        reason: `Access denied: no policy grants '${action}' on ${resourceType} '${resourceName}'`,
        matchedPolicyIds: [],
      };
    }

    return {
      allowed: true,
      reason: `Allowed by policy '${matches[0].name}'`,
      matchedPolicyIds: matches.map((m) => m.id),
    };
  }

  public buildAllowedFields(col: CollectionModel): Set<string> {
    const allowed = new Set<string>(['id', 'created', 'updated']);
    if (col.type === 'auth') {
      allowed.add('email');
      allowed.add('emailVisibility');
      allowed.add('verified');
    }
    for (const f of col.schema || []) {
      allowed.add(f.name);
    }
    return allowed;
  }

  /**
   * Authorizes collection `list` or `export` queries, enforcing the PoLP `rlsEnabled` gate
   * and compiling matching `filtered` policy conditions into a SQL-safe filter string.
   */
  public async authorizeCollectionList(
    auth: AuthClaims | null | undefined,
    collection: CollectionModel,
    queryOptions: Record<string, any> | undefined,
    allowedFields?: Set<string>,
    action: 'list' | 'export' = 'list'
  ): Promise<CollectionListDecision> {
    if (auth?.isAdmin) {
      return {
        allowed: true,
        reason: 'Admin access',
        matchedPolicyIds: [],
      };
    }

    if (!collection.rlsEnabled) {
      return {
        allowed: false,
        reason: `Collection '${collection.name}' has RLS disabled (Admin-only)`,
        matchedPolicyIds: [],
      };
    }

    const matches = await this.findMatchingPolicies(auth, 'collection', collection.name, action);
    if (matches.length === 0) {
      return {
        allowed: false,
        reason: `Access denied: no policy grants '${action}' on collection '${collection.name}'`,
        matchedPolicyIds: [],
      };
    }

    if (matches.some((m) => m.rowScope === 'all')) {
      return {
        allowed: true,
        reason: 'Allowed full collection access via policy',
        matchedPolicyIds: matches.map((m) => m.id),
      };
    }

    const conditions = matches
      .map((m) => m.condition)
      .filter((c): c is string => Boolean(c && c.trim()));

    if (conditions.length === 0) {
      return {
        allowed: false,
        reason: 'Matching filtered policies have no valid row condition',
        matchedPolicyIds: [],
      };
    }

    const combinedExpr =
      conditions.length === 1 ? conditions[0] : conditions.map((c) => `(${c})`).join(' || ');

    const fields = allowedFields || this.buildAllowedFields(collection);
    const listRes = this.ruleEngine.buildListFilter(combinedExpr, { auth, query: queryOptions }, fields);

    if (!listRes.allowed) {
      return {
        allowed: false,
        reason: `Row-level security condition denied '${action}' on collection '${collection.name}'`,
        matchedPolicyIds: [],
      };
    }

    return {
      allowed: true,
      filter: listRes.filter,
      reason: listRes.filter
        ? `Allowed with RLS filter (${matches.length} matching ${matches.length === 1 ? 'policy' : 'policies'})`
        : 'Allowed by policy',
      matchedPolicyIds: matches.map((m) => m.id),
    };
  }

  /**
   * Authorizes collection record-level operations (`view`, `create`, `update`, `delete`, `import`,
   * Files, Realtime subscriptions/events), enforcing `collection.rlsEnabled` first.
   */
  public async authorizeCollectionRecord(
    auth: AuthClaims | null | undefined,
    collection: CollectionModel,
    action: 'list' | 'view' | 'create' | 'update' | 'delete' | 'export' | 'import',
    context: {
      record?: Record<string, any>;
      data?: Record<string, any>;
      query?: Record<string, any>;
      /** When true (e.g. Realtime subscribe before a specific record exists), checks coarse policy presence only */
      coarseOnly?: boolean;
    } = {}
  ): Promise<AuthorizationDecision> {
    if (auth?.isAdmin) {
      return {
        allowed: true,
        reason: 'Admin access',
        matchedPolicyIds: [],
      };
    }

    if (!collection.rlsEnabled) {
      return {
        allowed: false,
        reason: `Collection '${collection.name}' has RLS disabled (Admin-only)`,
        matchedPolicyIds: [],
      };
    }

    const matches = await this.findMatchingPolicies(auth, 'collection', collection.name, action);
    if (matches.length === 0) {
      return {
        allowed: false,
        reason: `Access denied: no policy grants '${action}' on collection '${collection.name}'`,
        matchedPolicyIds: [],
      };
    }

    if (context.coarseOnly || matches.some((m) => m.rowScope === 'all')) {
      return {
        allowed: true,
        reason: context.coarseOnly ? 'Allowed by matching collection policy' : 'Allowed full collection access via policy',
        matchedPolicyIds: matches.map((m) => m.id),
      };
    }

    const satisfiedIds: string[] = [];
    for (const policy of matches) {
      if (!policy.condition) continue;
      const ok = this.ruleEngine.evaluate(policy.condition, {
        auth,
        record: context.record,
        data: context.data,
        query: context.query,
      });
      if (ok) {
        satisfiedIds.push(policy.id);
      }
    }

    if (satisfiedIds.length === 0) {
      return {
        allowed: false,
        reason: `Row-level security condition denied '${action}' on collection '${collection.name}'`,
        matchedPolicyIds: [],
      };
    }

    return {
      allowed: true,
      reason: 'Allowed by RLS policy condition',
      matchedPolicyIds: satisfiedIds,
    };
  }

  /**
   * Returns a deduplicated catalog of all `scope` and `role` strings referenced by enabled policies
   * so admins / external IdPs (WitsAuth, Auth0, Keycloak) / MCP agents know exact permissions to provision.
   */
  public async getPermissionCatalog(): Promise<PermissionCatalog> {
    const all = await this.loadAllPolicies();
    const enabled = all.filter((p) => p.enabled);

    const scopeMap = new Map<string, PermissionCatalogEntry>();
    const roleMap = new Map<string, PermissionCatalogEntry>();

    for (const p of enabled) {
      if ((p.subjectType !== 'scope' && p.subjectType !== 'role') || !p.subjectValue) {
        continue;
      }
      const targetMap = p.subjectType === 'scope' ? scopeMap : roleMap;
      let entry = targetMap.get(p.subjectValue);
      if (!entry) {
        entry = { value: p.subjectValue, grants: [] };
        targetMap.set(p.subjectValue, entry);
      }
      entry.grants.push({
        policyId: p.id,
        policyName: p.name,
        resourceType: p.resourceType,
        resourceName: p.resourceName,
        actions: [...p.actions],
        rowScope: p.rowScope,
        condition: p.condition,
      });
    }

    const scopes = Array.from(scopeMap.values()).sort((a, b) => a.value.localeCompare(b.value));
    const roles = Array.from(roleMap.values()).sort((a, b) => a.value.localeCompare(b.value));

    return {
      scopes,
      roles,
      summary: {
        totalPolicies: all.length,
        enabledPolicies: enabled.length,
        uniqueScopes: scopes.length,
        uniqueRoles: roles.length,
      },
    };
  }

  /**
   * Dry-run simulator for testing any subject (Public, Authenticated, OIDC Scopes/Roles, Admin, or API Key)
   * against any NodeStack entity and action.
   */
  public async simulate(
    input: SimulateAccessInput,
    resolveApiKey?: (keyId: string) => Promise<AuthClaims | null>
  ): Promise<SimulateAccessResult> {
    const resourceType = input.resourceType;
    const resourceName = resourceType === 'app' ? '*' : String(input.resourceName || '').trim();
    const action = input.action;

    if (!POLICY_RESOURCE_TYPES.includes(resourceType)) {
      throw new AppError(`Invalid resourceType '${String(resourceType)}'`, 400);
    }
    const allowedActions = new Set(POLICY_ACTIONS_BY_RESOURCE[resourceType]);
    if (!allowedActions.has(String(action || '').toLowerCase())) {
      throw new AppError(`Invalid action '${String(action)}' for resourceType '${resourceType}'`, 400);
    }

    let syntheticAuth: AuthClaims | null = null;
    if (input.subjectType === 'apiKey' && input.apiKeyId && resolveApiKey) {
      syntheticAuth = await resolveApiKey(input.apiKeyId);
      if (!syntheticAuth) {
        throw new NotFoundError(`API Key '${input.apiKeyId}' not found`);
      }
    } else if (input.subjectType === 'admin') {
      syntheticAuth = {
        id: input.userId || 'sim_admin',
        email: 'admin@simulated.local',
        collection: '_admins',
        tokenKey: 'sim',
        isAdmin: true,
        isSuperAdmin: false,
      };
    } else if (input.subjectType && input.subjectType !== 'public') {
      syntheticAuth = {
        id: input.userId || 'sim_user_1',
        identityId: input.identityId || 'id_sim_user_1',
        email: 'user@simulated.local',
        collection: '_external_oidc',
        tokenKey: 'sim',
        isAdmin: false,
        isSuperAdmin: false,
        authProvider: 'external_oidc',
        scopes: Array.isArray(input.scopes) ? input.scopes.map((s) => String(s).trim()).filter(Boolean) : [],
        roles: Array.isArray(input.roles) ? input.roles.map((r) => String(r).trim()).filter(Boolean) : [],
      };
    } else if ((input.scopes && input.scopes.length > 0) || (input.roles && input.roles.length > 0)) {
      syntheticAuth = {
        id: input.userId || 'sim_user_1',
        identityId: input.identityId || 'id_sim_user_1',
        email: 'user@simulated.local',
        collection: '_external_oidc',
        tokenKey: 'sim',
        isAdmin: false,
        isSuperAdmin: false,
        authProvider: 'external_oidc',
        scopes: (input.scopes || []).map((s) => String(s).trim()).filter(Boolean),
        roles: (input.roles || []).map((r) => String(r).trim()).filter(Boolean),
      };
    }

    // Check app:admin elevation
    if (syntheticAuth && !syntheticAuth.isAdmin) {
      const elevated = await this.isAppAdmin(syntheticAuth);
      if (elevated) {
        syntheticAuth = { ...syntheticAuth, isAdmin: true };
      }
    }

    const isAdmin = Boolean(syntheticAuth?.isAdmin);

    if (resourceType === 'app') {
      const matches = await this.findMatchingPolicies(syntheticAuth, 'app', '*', 'admin');
      return {
        allowed: isAdmin,
        status: isAdmin ? 200 : 403,
        reason: isAdmin
          ? matches.length > 0
            ? `Elevated to App Admin via policy '${matches[0].name}'`
            : 'Caller already has Admin privileges'
          : 'No app:admin policy matches the simulated subject',
        isAdmin,
        resourceType,
        resourceName: '*',
        action,
        matchedPolicies: matches.map((m) => ({
          id: m.id,
          name: m.name,
          subjectType: m.subjectType,
          subjectValue: m.subjectValue,
          rowScope: m.rowScope,
          condition: m.condition,
        })),
        effectiveRowFilter: null,
      };
    }

    if (resourceType === 'collection') {
      const col = await Promise.resolve(this.schema.getCollection(resourceName));
      if (!col) {
        throw new NotFoundError(`Collection '${resourceName}' not found`);
      }

      const matches = await this.findMatchingPolicies(syntheticAuth, 'collection', col.name, action);
      const decision =
        action === 'list' || action === 'export'
          ? await this.authorizeCollectionList(syntheticAuth, col, undefined, undefined, action)
          : await this.authorizeCollectionRecord(syntheticAuth, col, action as any, {
              record: input.record,
              data: input.data,
              coarseOnly: !input.record && !input.data,
            });

      return {
        allowed: decision.allowed,
        status: decision.allowed ? 200 : 403,
        reason: decision.reason,
        isAdmin,
        rlsEnabled: col.rlsEnabled,
        resourceType,
        resourceName: col.name,
        action,
        matchedPolicies: matches
          .filter((m) => decision.matchedPolicyIds.length === 0 || decision.matchedPolicyIds.includes(m.id))
          .map((m) => ({
            id: m.id,
            name: m.name,
            subjectType: m.subjectType,
            subjectValue: m.subjectValue,
            rowScope: m.rowScope,
            condition: m.condition,
          })),
        effectiveRowFilter: 'filter' in decision ? (decision as CollectionListDecision).filter || null : null,
      };
    }

    const matches = await this.findMatchingPolicies(syntheticAuth, resourceType, resourceName, action);
    const decision = await this.authorizeEntity(syntheticAuth, resourceType, resourceName, action);
    return {
      allowed: decision.allowed,
      status: decision.allowed ? 200 : 403,
      reason: decision.reason,
      isAdmin,
      resourceType,
      resourceName,
      action,
      matchedPolicies: matches.map((m) => ({
        id: m.id,
        name: m.name,
        subjectType: m.subjectType,
        subjectValue: m.subjectValue,
        rowScope: m.rowScope,
        condition: m.condition,
      })),
      effectiveRowFilter: null,
    };
  }
}
