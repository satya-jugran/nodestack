import * as crypto from 'crypto';
import type {
  PolicyEvaluationDecision,
  PolicyEvaluationRequest,
  PolicyStatement,
} from '@nodestackapp/contracts';
import { DatabaseService } from '../../datastore/database/DatabaseService';
import type { ISchemaCatalog } from '../../../contracts/datastore';
import type { ICacheStore, IPubSubBus } from '../../../contracts/distributed';
import { CollectionModel } from '../../datastore/schema/models/Collection';
import { RuleEngine } from '../../datastore/rules/RuleEngine';
import type { AuthClaims } from '../../../contracts/iam';
import { AppError, ForbiddenError, NotFoundError } from '../../../kernel/errors/AppError';
import { generateId } from '../../../kernel/id';
import { formatResourceId } from '../../../kernel/resourceId';
import { PolicyEvaluator } from '../PolicyEvaluator';
import { PermissionCatalogRegistry } from '../PermissionCatalogRegistry';
import { SwitchboardAdapter } from '../SwitchboardAdapter';
import { PolicyRepository } from '../PolicyRepository';
import { RoleRepository } from '../RoleRepository';
import {
  ACCESS_SUBJECT_MODES,
  AccessRowScope,
  AccessSubjectMode,
  AuthorizationDecision,
  CollectionListDecision,
  CreateLocalRoleDto,
  LocalRoleModel,
  POLICY_ACTIONS_BY_RESOURCE,
  POLICY_RESOURCE_TYPES,
  PermissionCatalog,
  PermissionCatalogResource,
  PolicyAction,
  PolicyResourceType,
  ResourceAccessModel,
  ResourceAccessRule,
  ResourceAccessRuleInput,
  ResourceAccessSeed,
  SetResourceAccessDto,
  SimulateAccessInput,
  SimulateAccessResult,
  SwitchboardFilter,
  SwitchboardResourceEntry,
  UpdateLocalRoleDto,
  UserAccessDetail,
} from './types';
import {
  deriveScopesForRule,
  deriveScopesForRules,
  getAvailableScopesForResource,
  getCanonicalScope,
  isValidCanonicalScopeString,
  matchesCanonicalScope,
  rewriteResourceScope,
} from './canonicalScopes';

const VIEW_DISALLOWED_ACTIONS = new Set(['create', 'update', 'delete', 'import']);

export interface AuthorizationServiceOptions {
  readonly region?: string;
  readonly getRegion?: () => string | undefined;
  readonly cache?: ICacheStore;
  readonly pubSub?: IPubSubBus;
  readonly policyEvaluator?: PolicyEvaluator;
  readonly permissionCatalog?: PermissionCatalogRegistry;
  readonly policyRepository?: PolicyRepository;
  readonly roleRepository?: RoleRepository;
  readonly onChange?: () => void;
}

export class AuthorizationService {
  private readonly staticRegion: string;
  private readonly getRegionFn?: () => string | undefined;
  private readonly pubSub?: IPubSubBus;
  private readonly originId: string;
  private readonly policyEvaluator: PolicyEvaluator;
  private readonly permissionCatalog: PermissionCatalogRegistry;
  private readonly policyRepo: PolicyRepository;
  private readonly roleRepo: RoleRepository;
  private onChangeCallback?: () => void;
  private unsubscribeInvalidation?: () => void;

  constructor(
    private readonly db: DatabaseService,
    private readonly schema: ISchemaCatalog,
    private readonly ruleEngine: RuleEngine,
    private readonly appName: string = 'default',
    options: AuthorizationServiceOptions = {}
  ) {
    this.staticRegion = options.region || 'local';
    this.getRegionFn = options.getRegion;
    this.pubSub = options.pubSub;
    this.originId = options.policyRepository?.getOriginId() || crypto.randomUUID();
    this.policyEvaluator = options.policyEvaluator ?? new PolicyEvaluator();
    this.permissionCatalog = options.permissionCatalog ?? new PermissionCatalogRegistry();
    this.policyRepo =
      options.policyRepository ??
      new PolicyRepository(this.db, {
        appName: this.appName,
        cache: options.cache,
        pubSub: options.pubSub,
        originId: this.originId,
      });
    this.roleRepo =
      options.roleRepository ??
      new RoleRepository(this.db, {
        appName: this.appName,
        cache: options.cache,
        pubSub: options.pubSub,
        originId: this.originId,
      });
    this.onChangeCallback = options.onChange;
  }

  private resolveCurrentRegion(): string {
    return this.getRegionFn?.() || this.staticRegion || 'local';
  }

  public async init(): Promise<void> {
    if (!this.pubSub || this.unsubscribeInvalidation) return;
    this.unsubscribeInvalidation = await this.pubSub.subscribe<{
      type?: string;
      originId?: string;
      userId?: string;
    }>(this.policyRepo.getInvalidationChannel(), (payload) => {
      if (payload?.originId && payload.originId === this.originId) {
        return;
      }
      if (payload?.type === 'user_perms_invalidated') {
        this.roleRepo.clearLocalCache(payload.userId);
        return;
      }
      this.policyRepo.clearLocalCache();
      this.roleRepo.clearLocalCache();
      try {
        this.onChangeCallback?.();
      } catch {
        // ignore listener errors
      }
    });
  }

  public async dispose(): Promise<void> {
    if (this.unsubscribeInvalidation) {
      const unsub = this.unsubscribeInvalidation;
      this.unsubscribeInvalidation = undefined;
      await Promise.resolve(unsub()).catch(() => {});
    }
    this.policyRepo.clearLocalCache();
    this.roleRepo.clearLocalCache();
  }

  public getPolicyEvaluator(): PolicyEvaluator {
    return this.policyEvaluator;
  }

  public getPermissionCatalogRegistry(): PermissionCatalogRegistry {
    return this.permissionCatalog;
  }

  public registerStatements(statements: readonly PolicyStatement[]): void {
    this.policyEvaluator.registerStatements(statements);
  }

  public async evaluatePolicy(request: PolicyEvaluationRequest): Promise<PolicyEvaluationDecision> {
    const allAccess = await this.loadAllAccessConfigs();
    const switchboardStatements: PolicyStatement[] = [];
    const translateOpts = { tenant: this.appName, region: this.resolveCurrentRegion() };
    for (const model of allAccess.values()) {
      if (!model.enabled) continue;
      switchboardStatements.push(...SwitchboardAdapter.toPolicyStatements(model, translateOpts));
    }
    return this.policyEvaluator.evaluate(request, switchboardStatements);
  }

  public setOnChangeCallback(cb: (() => void) | undefined): void {
    this.onChangeCallback = cb;
  }

  public clearCache(): void {
    this.policyRepo.clearCache();
    this.roleRepo.clearCache();
  }

  public invalidateUserPermissionsCache(userId?: string): void {
    this.roleRepo.invalidateUserPermissionsCache(userId);
  }

  private async notifyChange(): Promise<void> {
    this.roleRepo.clearCache();
    await this.policyRepo.invalidate(true);
    try {
      this.onChangeCallback?.();
    } catch {
      // ignore listener errors
    }
  }

  private makeCacheKey(resourceType: PolicyResourceType, resourceName: string): string {
    return this.policyRepo.makeCacheKey(resourceType, resourceName);
  }

  private async loadAllAccessConfigs(): Promise<Map<string, ResourceAccessModel>> {
    return this.policyRepo.loadAll();
  }

  private buildAllowedFields(collection?: CollectionModel): Set<string> {
    const allowed = new Set<string>(['id', 'created', 'updated']);
    if (!collection) return allowed;
    if (Array.isArray(collection.schema)) {
      for (const f of collection.schema) {
        if (f && f.name) allowed.add(f.name);
      }
    }
    return allowed;
  }

  private validateConditionExpression(condition: string, collection?: CollectionModel): void {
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

  private normalizeRules(
    resourceType: PolicyResourceType,
    rulesInput: ResourceAccessRuleInput[],
    collection?: CollectionModel
  ): ResourceAccessRule[] {
    if (!Array.isArray(rulesInput)) {
      throw new AppError('rules must be an array', 400);
    }

    const allowedActions = new Set<string>(POLICY_ACTIONS_BY_RESOURCE[resourceType] || []);
    const normalized: ResourceAccessRule[] = [];

    for (const raw of rulesInput) {
      if (!raw || typeof raw !== 'object') {
        throw new AppError('Each access rule must be an object', 400);
      }
      if (!ACCESS_SUBJECT_MODES.includes(raw.subject)) {
        throw new AppError(
          `Invalid subject mode '${String((raw as any).subject)}'. Must be one of: ${ACCESS_SUBJECT_MODES.join(', ')}`,
          400
        );
      }
      if (resourceType === 'app' && raw.subject !== 'permissioned') {
        throw new AppError(
          `App Admin access only permits subject mode 'permissioned' (cannot grant App Admin to '${raw.subject}')`,
          400
        );
      }
      if (!Array.isArray(raw.actions) || raw.actions.length === 0) {
        throw new AppError('Each access rule must specify at least one action', 400);
      }

      const actions: PolicyAction[] = [];
      for (const a of raw.actions) {
        const clean = String(a || '').trim().toLowerCase();
        if (!allowedActions.has(clean)) {
          throw new AppError(
            `Invalid action '${clean}' for resourceType '${resourceType}'. Allowed: ${Array.from(allowedActions).join(', ')}`,
            400
          );
        }
        if (collection?.type === 'view' && VIEW_DISALLOWED_ACTIONS.has(clean)) {
          throw new AppError(
            `Action '${clean}' is not permitted on read-only view collection '${collection.name}'`,
            400
          );
        }
        if (!actions.includes(clean as PolicyAction)) {
          actions.push(clean as PolicyAction);
        }
      }

      let rowScope: AccessRowScope = 'all';
      let condition: string | null = null;
      if (resourceType === 'collection') {
        rowScope = raw.rowScope === 'filtered' ? 'filtered' : 'all';
        if (rowScope === 'filtered') {
          condition = typeof raw.condition === 'string' ? raw.condition.trim() : '';
          if (!condition) {
            throw new AppError('A non-empty RLS condition is required when rowScope is "filtered"', 400);
          }
          this.validateConditionExpression(condition, collection);
        }
      } else if (raw.rowScope === 'filtered' || (typeof raw.condition === 'string' && raw.condition.trim().length > 0)) {
        throw new AppError(`Row-level conditions are only supported for 'collection' resources, not '${resourceType}'`, 400);
      }

      normalized.push({
        id:
          typeof raw.id === 'string' && raw.id.trim().length > 0
            ? raw.id.trim()
            : generateId('rul'),
        subject: raw.subject,
        actions,
        rowScope,
        condition,
      });
    }

    return normalized;
  }

  // ==========================================
  // Resource Access Switchboard CRUD
  // ==========================================

  public async getResourceAccess(
    resourceType: PolicyResourceType,
    resourceName: string
  ): Promise<ResourceAccessModel | null> {
    if (!POLICY_RESOURCE_TYPES.includes(resourceType)) {
      return null;
    }
    const all = await this.loadAllAccessConfigs();
    return all.get(this.makeCacheKey(resourceType, resourceName)) || null;
  }

  public async setResourceAccess(
    resourceType: PolicyResourceType,
    resourceName: string,
    dto: SetResourceAccessDto,
    options?: { allowSystem?: boolean; skipCollectionSync?: boolean }
  ): Promise<ResourceAccessModel> {
    if (!POLICY_RESOURCE_TYPES.includes(resourceType)) {
      throw new AppError(
        `Invalid resourceType '${String(resourceType)}'. Must be one of: ${POLICY_RESOURCE_TYPES.join(', ')}`,
        400
      );
    }

    const cleanName = resourceType === 'app' ? '*' : String(resourceName || '').trim();
    if (!cleanName) {
      throw new AppError('resourceName is required', 400);
    }

    let targetCollection: CollectionModel | undefined;
    if (resourceType === 'collection') {
      if (cleanName.startsWith('_') && !options?.allowSystem) {
        throw new ForbiddenError(
          `Access rules for system collection '${cleanName}' are managed internally and cannot be modified.`
        );
      }
      const col = await Promise.resolve(this.schema.getCollection(cleanName));
      if (!col) {
        throw new NotFoundError(`Collection '${cleanName}' not found`);
      }
      if ((col.system || col.name.startsWith('_')) && !options?.allowSystem) {
        throw new ForbiddenError(
          `Access rules for system collection '${col.name}' are managed internally and cannot be modified.`
        );
      }
      targetCollection = col;
    }

    const existingRow = await this.policyRepo.findRaw(resourceType, cleanName);

    const enabled = Boolean(dto.enabled);
    const canonicalName = targetCollection ? targetCollection.name : cleanName;
    const normalizedRules = this.normalizeRules(resourceType, dto.rules || [], targetCollection);
    const now = new Date().toISOString();

    await this.policyRepo.upsert({
      existingId: existingRow?.id,
      resourceType,
      resourceName: canonicalName,
      enabled,
      rules: normalizedRules,
      system: Boolean(dto.system),
      now,
    });

    // Invalidate cache BEFORE syncing Collection.rlsEnabled so lifecycle hooks never observe stale cache
    await this.notifyChange();

    // Keep Collection.rlsEnabled 1:1 synchronized with the Access Switchboard
    if (targetCollection && !options?.skipCollectionSync && Boolean(targetCollection.rlsEnabled) !== enabled) {
      await Promise.resolve(this.schema.updateCollection(targetCollection.id, { rlsEnabled: enabled }));
    }

    const saved = await this.getResourceAccess(resourceType, canonicalName);
    if (!saved) {
      throw new AppError(`Failed to load saved access config for '${resourceType}:${canonicalName}'`, 500);
    }
    return saved;
  }

  public async resetResourceAccess(
    resourceType: PolicyResourceType,
    resourceName: string,
    options?: { allowSystem?: boolean; skipCollectionSync?: boolean }
  ): Promise<void> {
    if (!POLICY_RESOURCE_TYPES.includes(resourceType)) {
      throw new AppError(`Invalid resourceType '${String(resourceType)}'`, 400);
    }
    const cleanName = resourceType === 'app' ? '*' : String(resourceName || '').trim();
    if (resourceType === 'collection') {
      const col = await Promise.resolve(this.schema.getCollection(cleanName));
      if ((col?.system || cleanName.startsWith('_')) && !options?.allowSystem) {
        throw new ForbiddenError(
          `Access rules for system collection '${col?.name || cleanName}' are managed internally and cannot be modified.`
        );
      }
    }
    await this.policyRepo.delete(resourceType, cleanName);

    await this.notifyChange();

    if (resourceType === 'collection' && !options?.skipCollectionSync) {
      const col = await Promise.resolve(this.schema.getCollection(cleanName));
      if (col && col.rlsEnabled) {
        await Promise.resolve(this.schema.updateCollection(col.id, { rlsEnabled: false }));
      }
    }
  }

  public async syncCollectionRlsState(collectionName: string, rlsEnabled: boolean): Promise<void> {
    const cleanName = String(collectionName || '').trim();
    if (!cleanName) return;
    // Query DB directly (never rely on cached map inside an active transaction/lifecycle hook)
    const existingRow = await this.policyRepo.findRaw('collection', cleanName);
    const now = new Date().toISOString();

    if (existingRow) {
      if (Boolean(existingRow.enabled) === Boolean(rlsEnabled)) return;
      await this.policyRepo.setEnabledById(existingRow.id, rlsEnabled, now);
      await this.notifyChange();
    } else if (rlsEnabled) {
      await this.policyRepo.upsert({
        resourceType: 'collection',
        resourceName: cleanName,
        enabled: true,
        rules: [],
        system: false,
        now,
      });
      await this.notifyChange();
    }
  }

  public async ensureSystemResourceAccess(
    seed: ResourceAccessSeed,
    options?: { syncIfChanged?: boolean }
  ): Promise<ResourceAccessModel> {
    const existing = await this.getResourceAccess(seed.resourceType, seed.resourceName);
    if (existing) {
      if (options?.syncIfChanged) {
        const targetCol =
          seed.resourceType === 'collection'
            ? await Promise.resolve(this.schema.getCollection(seed.resourceName))
            : undefined;
        const desiredRules = this.normalizeRules(seed.resourceType, seed.rules || [], targetCol || undefined);
        const stripIds = (rules: ResourceAccessRule[]) =>
          rules.map((r) => ({
            subject: r.subject,
            actions: [...r.actions].sort(),
            rowScope: r.rowScope,
            condition: r.condition,
          }));
        const changed =
          existing.enabled !== Boolean(seed.enabled) ||
          JSON.stringify(stripIds(existing.rules)) !== JSON.stringify(stripIds(desiredRules));
        if (changed) {
          return this.setResourceAccess(
            seed.resourceType,
            seed.resourceName,
            { enabled: seed.enabled, rules: seed.rules, system: true },
            { allowSystem: true }
          );
        }
      }
      return existing;
    }
    return this.setResourceAccess(
      seed.resourceType,
      seed.resourceName,
      { enabled: seed.enabled, rules: seed.rules, system: true },
      { allowSystem: true }
    );
  }

  public async deleteResourceAccess(resourceType: PolicyResourceType, resourceName: string): Promise<void> {
    try {
      await this.policyRepo.delete(resourceType, resourceName);
      await this.notifyChange();
    } catch {
      // ignore if table not initialized
    }
  }

  public async renameResourceAccess(
    resourceType: PolicyResourceType,
    oldName: string,
    newName: string
  ): Promise<void> {
    if (!oldName || !newName || oldName === newName) return;
    try {
      const now = new Date().toISOString();
      await this.policyRepo.rename(resourceType, oldName, newName, now);
      // Rewrite canonical scopes referencing oldName in _user_permissions, _roles, and _api_keys
      // Each table is isolated in its own try/catch so a collision or uninitialized table never aborts the others.
      try {
        const upRows = (await this.db.prepare('SELECT id, permission FROM _user_permissions').all()) as any[];
        for (const r of upRows || []) {
          const next = rewriteResourceScope(String(r.permission || ''), resourceType, oldName, newName);
          if (next !== r.permission) {
            try {
              await this.db.prepare('UPDATE _user_permissions SET permission = ? WHERE id = ?').run(next, r.id);
            } catch {
              // Unique collision: user already holds the target permission; remove redundant old row
              try {
                await this.db.prepare('DELETE FROM _user_permissions WHERE id = ?').run(r.id);
              } catch {
                // ignore
              }
            }
          }
        }
      } catch {
        // ignore if _user_permissions not initialized
      }
      try {
        const roleRows = (await this.db.prepare('SELECT id, permissions FROM _roles').all()) as any[];
        for (const r of roleRows || []) {
          const parsed = JSON.parse(r.permissions || '[]');
          if (Array.isArray(parsed)) {
            let changed = false;
            const mapped = parsed.map((s: string) => {
              const next = rewriteResourceScope(s, resourceType, oldName, newName);
              if (next !== s) changed = true;
              return next;
            });
            if (changed) {
              const deduped = Array.from(new Set(mapped));
              await this.db.prepare('UPDATE _roles SET permissions = ?, updated = ? WHERE id = ?').run(JSON.stringify(deduped), now, r.id);
            }
          }
        }
      } catch {
        // ignore if _roles not initialized
      }
      try {
        const keyRows = (await this.db.prepare('SELECT id, scopes FROM _api_keys').all()) as any[];
        for (const r of keyRows || []) {
          const parsed = JSON.parse(r.scopes || '[]');
          if (Array.isArray(parsed)) {
            let changed = false;
            const mapped = parsed.map((s: string) => {
              const next = rewriteResourceScope(s, resourceType, oldName, newName);
              if (next !== s) changed = true;
              return next;
            });
            if (changed) {
              const deduped = Array.from(new Set(mapped));
              await this.db.prepare('UPDATE _api_keys SET scopes = ?, updated = ? WHERE id = ?').run(JSON.stringify(deduped), now, r.id);
            }
          }
        }
      } catch {
        // ignore if _api_keys not initialized
      }
      await this.notifyChange();
    } catch {
      // ignore if table not initialized
    }
  }

  // ==========================================
  // Switchboard Listing & Permission Catalog
  // ==========================================

  private async safeQueryRows(sql: string): Promise<any[]> {
    try {
      return (await this.db.all<any>(sql)) || [];
    } catch {
      return [];
    }
  }

  public async listSwitchboardResources(filter?: SwitchboardFilter): Promise<SwitchboardResourceEntry[]> {
    const accessMap = await this.loadAllAccessConfigs();
    const entries: SwitchboardResourceEntry[] = [];

    // 1. Collections (exclude internal system / _-prefixed collections like _stripe_*, _webhook_logs, _identities)
    const cols = await Promise.resolve(this.schema.getAllCollections());
    for (const col of cols || []) {
      if (!col || !col.name || col.system || String(col.name).startsWith('_')) continue;
      const access = accessMap.get(this.makeCacheKey('collection', col.name));
      const enabled = Boolean(col.rlsEnabled && access?.enabled);
      const rules = access?.rules || [];
      entries.push({
        resourceId: formatResourceId(this.appName, 'collection', col.name),
        resourceType: 'collection',
        resourceName: col.name,
        displayName: col.displayName || col.name,
        enabled,
        rules,
        canonicalScopes: enabled ? deriveScopesForRules('collection', col.name, rules) : [],
        availableScopes: getAvailableScopesForResource('collection', col.name, col.type !== 'view'),
        system: Boolean(access?.system || col.system),
        meta: {
          id: col.id,
          collectionType: col.type,
          rlsEnabled: Boolean(col.rlsEnabled),
          systemCollection: Boolean(col.system),
        },
      });
    }

    // 2. Functions
    const fnRows = await this.safeQueryRows('SELECT id, name, displayName, enabled, methods FROM _functions ORDER BY name ASC');
    for (const fn of fnRows) {
      const name = String(fn.name || '').trim();
      if (!name) continue;
      const access = accessMap.get(this.makeCacheKey('function', name));
      const enabled = Boolean(access?.enabled);
      const rules = access?.rules || [];
      entries.push({
        resourceId: formatResourceId(this.appName, 'function', name),
        resourceType: 'function',
        resourceName: name,
        displayName: String(fn.displayName || '').trim() || name,
        enabled,
        rules,
        canonicalScopes: enabled ? deriveScopesForRules('function', name, rules) : [],
        availableScopes: getAvailableScopesForResource('function', name),
        system: Boolean(access?.system),
        meta: { id: fn.id, fnEnabled: Boolean(fn.enabled) },
      });
    }

    // 3. Flows
    const flowRows = await this.safeQueryRows('SELECT id, name, displayName, enabled, triggerType FROM _flows ORDER BY name ASC');
    for (const fl of flowRows) {
      const name = String(fl.name || '').trim();
      if (!name) continue;
      const access = accessMap.get(this.makeCacheKey('flow', name));
      const enabled = Boolean(access?.enabled);
      const rules = access?.rules || [];
      entries.push({
        resourceId: formatResourceId(this.appName, 'flow', name),
        resourceType: 'flow',
        resourceName: name,
        displayName: String(fl.displayName || '').trim() || name,
        enabled,
        rules,
        canonicalScopes: enabled ? deriveScopesForRules('flow', name, rules) : [],
        availableScopes: getAvailableScopesForResource('flow', name),
        system: Boolean(access?.system),
        meta: { id: fl.id, triggerType: fl.triggerType, flowEnabled: Boolean(fl.enabled) },
      });
    }

    // 4. Queues (exclude internal _system:* / isSystem queues)
    const queueRows = await this.safeQueryRows('SELECT id, name, displayName, isSystem, targetFunction FROM _queues ORDER BY name ASC');
    for (const q of queueRows) {
      const name = String(q.name || '').trim();
      if (!name || name.startsWith('_system:') || Boolean(q.isSystem)) continue;
      const access = accessMap.get(this.makeCacheKey('queue', name));
      const enabled = Boolean(access?.enabled);
      const rules = access?.rules || [];
      entries.push({
        resourceId: formatResourceId(this.appName, 'queue', name),
        resourceType: 'queue',
        resourceName: name,
        displayName: String(q.displayName || '').trim() || name,
        enabled,
        rules,
        canonicalScopes: enabled ? deriveScopesForRules('queue', name, rules) : [],
        availableScopes: getAvailableScopesForResource('queue', name),
        system: Boolean(access?.system),
        meta: { id: q.id || null, targetFunction: q.targetFunction || null },
      });
    }

    // 5. Cron Schedules
    const cronRows = await this.safeQueryRows(
      'SELECT id, name, displayName, enabled, targetType, targetId FROM _cron_schedules ORDER BY name ASC'
    );
    for (const cr of cronRows) {
      const name = String(cr.name || cr.id || '').trim();
      if (!name) continue;
      const access = accessMap.get(this.makeCacheKey('cron', name));
      const enabled = Boolean(access?.enabled);
      const rules = access?.rules || [];
      const displayName = String(cr.displayName || '').trim() || name;
      entries.push({
        resourceId: formatResourceId(this.appName, 'cron', name),
        resourceType: 'cron',
        resourceName: name,
        displayName,
        enabled,
        rules,
        canonicalScopes: enabled ? deriveScopesForRules('cron', name, rules) : [],
        availableScopes: getAvailableScopesForResource('cron', name),
        system: Boolean(access?.system),
        meta: {
          id: cr.id,
          scheduleName: displayName,
          targetType: cr.targetType,
          targetId: cr.targetId,
          scheduleEnabled: Boolean(cr.enabled),
        },
      });
    }

    // 6. App Admin (always present as a singleton resource)
    const appAccess = accessMap.get(this.makeCacheKey('app', '*'));
    const appEnabled = Boolean(appAccess?.enabled);
    const appRules = appAccess?.rules || [];
    entries.push({
      resourceId: formatResourceId(this.appName, 'app', '*'),
      resourceType: 'app',
      resourceName: '*',
      displayName: 'App Admin',
      enabled: appEnabled,
      rules: appRules,
      canonicalScopes: appEnabled ? deriveScopesForRules('app', '*', appRules) : [],
      availableScopes: getAvailableScopesForResource('app', '*'),
      system: Boolean(appAccess?.system),
      meta: { description: 'Tenant-scoped App Admin elevation (never grants host Super-Admin)' },
    });

    return entries.filter((entry) => {
      if (filter?.resourceType && entry.resourceType !== filter.resourceType) return false;
      if (filter?.status === 'allowed' && !entry.enabled) return false;
      if (filter?.status === 'denied' && entry.enabled) return false;
      if (filter?.search) {
        const q = filter.search.trim().toLowerCase();
        if (q) {
          const hay = `${entry.resourceId} ${entry.resourceType} ${entry.resourceName} ${entry.displayName} ${entry.canonicalScopes.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
      }
      return true;
    });
  }

  public async getPermissionCatalog(): Promise<PermissionCatalog> {
    const entries = await this.listSwitchboardResources();
    const scopeSet = new Set<string>();
    const resources: PermissionCatalogResource[] = [];

    let allowedResources = 0;
    for (const entry of entries) {
      if (entry.enabled) allowedResources++;
      for (const s of entry.canonicalScopes) {
        scopeSet.add(s);
      }
      if (entry.enabled && entry.canonicalScopes.length > 0) {
        resources.push({
          resourceId: entry.resourceId,
          resourceType: entry.resourceType,
          resourceName: entry.resourceName,
          displayName: entry.displayName,
          enabled: entry.enabled,
          scopes: entry.canonicalScopes,
        });
      }
    }

    const scopes = Array.from(scopeSet).sort();
    return {
      scopes,
      resources,
      summary: {
        totalResources: entries.length,
        allowedResources,
        deniedResources: entries.length - allowedResources,
        activeScopes: scopes.length,
      },
    };
  }

  // ==========================================
  // Local Auth Roles (_roles, _user_roles) & Direct Permissions (_user_permissions)
  // ==========================================

  private makeUserPermKey(userId: string): string {
    return String(userId || '').trim();
  }

  public validateCanonicalPermissions(permissions: string[]): string[] {
    return this.normalizeCanonicalPermissions(permissions);
  }

  public async resolveRoleIdsOrThrow(roleIds: string[]): Promise<LocalRoleModel[]> {
    if (!Array.isArray(roleIds)) {
      throw new AppError('roleIds must be an array of role IDs or names', 400);
    }
    const resolved: LocalRoleModel[] = [];
    const seen = new Set<string>();
    for (const raw of roleIds) {
      const ref = String(raw || '').trim();
      if (!ref) continue;
      const role = await this.getRole(ref);
      if (!role) {
        throw new NotFoundError(`Role '${ref}' not found`);
      }
      if (!seen.has(role.id)) {
        seen.add(role.id);
        resolved.push(role);
      }
    }
    return resolved;
  }

  private normalizeCanonicalPermissions(permissions: string[]): string[] {
    if (!Array.isArray(permissions)) {
      throw new AppError('permissions must be an array of canonical scope strings', 400);
    }
    const cleanPerms: string[] = [];
    const seen = new Set<string>();
    for (const raw of permissions) {
      const p = String(raw || '').trim();
      if (!p) continue;
      if (!isValidCanonicalScopeString(p)) {
        throw new AppError(
          `Invalid canonical permission '${p}'. Expected format like 'collection:deals:list', 'collection:deals:list:own', 'function:my-fn:invoke', 'flow:checkout:execute', 'cron:daily-sync:trigger', or 'app:admin'.`,
          400
        );
      }
      const lower = p.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        cleanPerms.push(p);
      }
    }
    return cleanPerms.sort();
  }

  public async listRoles(): Promise<LocalRoleModel[]> {
    return this.roleRepo.listRoles();
  }

  public async getRole(idOrName: string): Promise<LocalRoleModel | null> {
    return this.roleRepo.getRole(idOrName);
  }

  public async createRole(dto: CreateLocalRoleDto): Promise<LocalRoleModel> {
    const name = String(dto?.name || '').trim();
    if (!name) {
      throw new AppError('Role name is required', 400);
    }
    if (name.length > 80) {
      throw new AppError('Role name must be 80 characters or fewer', 400);
    }

    const existing = await this.roleRepo.findRoleByName(name);
    if (existing) {
      throw new AppError(`Role '${name}' already exists`, 409);
    }

    const cleanPerms = this.normalizeCanonicalPermissions(dto.permissions ?? []);
    const description =
      dto.description !== undefined && dto.description !== null && String(dto.description).trim().length > 0
        ? String(dto.description).trim()
        : null;
    const id = generateId('rol');
    const now = new Date().toISOString();

    await this.roleRepo.insertRole({
      id,
      name,
      description,
      permissions: cleanPerms,
      now,
    });

    await this.notifyChange();
    return {
      id,
      name,
      description,
      permissions: cleanPerms,
      memberCount: 0,
      created: now,
      updated: now,
    };
  }

  public async updateRole(idOrName: string, dto: UpdateLocalRoleDto): Promise<LocalRoleModel> {
    const current = await this.getRole(idOrName);
    if (!current) {
      throw new NotFoundError(`Role '${idOrName}' not found`);
    }

    let nextName = current.name;
    if (dto.name !== undefined) {
      nextName = String(dto.name || '').trim();
      if (!nextName) {
        throw new AppError('Role name cannot be empty', 400);
      }
      if (nextName.length > 80) {
        throw new AppError('Role name must be 80 characters or fewer', 400);
      }
      if (nextName.toLowerCase() !== current.name.toLowerCase()) {
        const collision = await this.roleRepo.findRoleByName(nextName, current.id);
        if (collision) {
          throw new AppError(`Role '${nextName}' already exists`, 409);
        }
      }
    }

    const nextDesc =
      dto.description === undefined
        ? current.description
        : dto.description !== null && String(dto.description).trim().length > 0
          ? String(dto.description).trim()
          : null;

    const nextPerms =
      dto.permissions !== undefined
        ? this.normalizeCanonicalPermissions(dto.permissions)
        : current.permissions;

    const now = new Date().toISOString();
    await this.roleRepo.updateRole({
      id: current.id,
      name: nextName,
      description: nextDesc,
      permissions: nextPerms,
      now,
    });

    await this.notifyChange();
    const updated = await this.getRole(current.id);
    return updated || { ...current, name: nextName, description: nextDesc, permissions: nextPerms, updated: now };
  }

  public async deleteRole(idOrName: string): Promise<void> {
    const current = await this.getRole(idOrName);
    if (!current) {
      throw new NotFoundError(`Role '${idOrName}' not found`);
    }
    await this.roleRepo.deleteRole(current.id);
    await this.notifyChange();
  }

  public async getUserRoles(userId: string): Promise<LocalRoleModel[]> {
    return this.roleRepo.getUserRoles(userId);
  }

  public async setUserAccess(
    userId: string,
    dto: { permissions?: string[]; roleIds?: string[] }
  ): Promise<UserAccessDetail> {
    const cleanId = String(userId || '').trim();
    if (!cleanId) {
      throw new AppError('userId is required', 400);
    }

    const userRow = await this.db.get<any>('SELECT id FROM _users WHERE id = ?', cleanId);
    if (!userRow) {
      throw new NotFoundError(`User '${cleanId}' not found`);
    }

    // Validate BOTH permissions and roleIds completely BEFORE any DB writes
    let cleanPerms: string[] | undefined;
    if (dto.permissions !== undefined) {
      cleanPerms = this.normalizeCanonicalPermissions(dto.permissions);
    }

    let resolvedRoles: LocalRoleModel[] | undefined;
    if (dto.roleIds !== undefined) {
      resolvedRoles = await this.resolveRoleIdsOrThrow(dto.roleIds);
    }

    const now = new Date().toISOString();
    await this.roleRepo.replaceUserAccess(cleanId, resolvedRoles, cleanPerms, now);

    await this.notifyChange();
    return this.getUserAccessDetail(cleanId);
  }

  public async setUserRoles(userId: string, roleIds: string[]): Promise<LocalRoleModel[]> {
    const detail = await this.setUserAccess(userId, { roleIds });
    return detail.roles;
  }

  public async getUserDirectPermissions(userId: string): Promise<string[]> {
    return this.roleRepo.getUserDirectPermissions(userId);
  }

  public async getUserAccessDetail(userId: string): Promise<UserAccessDetail> {
    const [roles, directPermissions] = await Promise.all([
      this.getUserRoles(userId),
      this.getUserDirectPermissions(userId),
    ]);
    const effectiveSet = new Set<string>(directPermissions);
    for (const role of roles) {
      for (const p of role.permissions) {
        effectiveSet.add(p);
      }
    }
    return {
      userId,
      roleIds: roles.map((r) => r.id),
      roles,
      permissions: directPermissions,
      effectivePermissions: Array.from(effectiveSet).sort(),
    };
  }

  /**
   * Returns effective canonical scopes for a local user:
   * union(direct _user_permissions, permissions of assigned _roles via _user_roles).
   */
  public async getUserPermissions(userId: string): Promise<string[]> {
    return this.roleRepo.getEffectiveUserPermissions(userId);
  }

  public async getEffectiveUserPermissions(userId: string): Promise<string[]> {
    return this.getUserPermissions(userId);
  }

  public async setUserPermissions(userId: string, permissions: string[]): Promise<string[]> {
    const detail = await this.setUserAccess(userId, { permissions });
    return detail.permissions;
  }

  public async deleteUserPermissions(userId: string): Promise<void> {
    await this.roleRepo.deleteUserPermissions(userId);
    await this.notifyChange();
  }

  // ==========================================
  // Runtime Evaluation
  // ==========================================

  private matchesRule(
    rule: ResourceAccessRule,
    resourceType: PolicyResourceType,
    resourceName: string,
    action: string,
    auth: AuthClaims | null | undefined
  ): boolean {
    const targetAction = String(action || '').trim().toLowerCase();
    if (!rule.actions.some((a) => String(a).trim().toLowerCase() === targetAction)) {
      return false;
    }

    switch (rule.subject) {
      case 'public':
        return true;
      case 'authenticated':
        return Boolean(auth && auth.id);
      case 'permissioned': {
        if (!auth || !auth.id) return false;
        const rowScope: AccessRowScope =
          resourceType === 'collection' && rule.rowScope === 'filtered' ? 'filtered' : 'all';
        return matchesCanonicalScope(auth.scopes, resourceType, resourceName, targetAction, rowScope);
      }
      default:
        return false;
    }
  }

  public async isAppAdmin(auth: AuthClaims | null | undefined): Promise<boolean> {
    if (!auth || !auth.id) return false;
    if (auth.isAdmin && !auth.elevatedByPolicy) return true;
    const appAccess = await this.getResourceAccess('app', '*');
    if (!appAccess || !appAccess.enabled) {
      return false;
    }
    return appAccess.rules.some((r) => this.matchesRule(r, 'app', '*', 'admin', auth));
  }

  public async authorizeEntity(
    auth: AuthClaims | null | undefined,
    resourceType: Exclude<PolicyResourceType, 'collection'>,
    resourceName: string,
    action: string
  ): Promise<AuthorizationDecision> {
    if (auth?.isAdmin) {
      return {
        allowed: true,
        reason: 'Allowed: admin caller bypasses access switchboard',
        matchedRuleIds: [],
      };
    }

    const access = await this.getResourceAccess(resourceType, resourceName);
    if (!access || !access.enabled) {
      return {
        allowed: false,
        reason: `Access denied: ${resourceType} '${resourceName}' is Admin-only (access disabled)`,
        matchedRuleIds: [],
      };
    }

    const matched = access.rules.filter((r) => this.matchesRule(r, resourceType, resourceName, action, auth));
    if (matched.length === 0) {
      const requiredScope = getCanonicalScope(resourceType, resourceName, action, 'all');
      return {
        allowed: false,
        reason: `Access denied: missing permission '${requiredScope}' for ${resourceType} '${resourceName}'`,
        matchedRuleIds: [],
      };
    }

    return {
      allowed: true,
      reason: `Allowed by ${matched.length} matching rule(s)`,
      matchedRuleIds: matched.map((m) => m.id),
    };
  }

  public async authorizeCollectionList(
    auth: AuthClaims | null | undefined,
    collection: CollectionModel,
    query?: Record<string, any>,
    allowedFields?: Set<string>,
    action: 'list' | 'export' = 'list'
  ): Promise<CollectionListDecision> {
    if (auth?.isAdmin) {
      return {
        allowed: true,
        reason: 'Allowed: admin caller bypasses RLS',
        matchedRuleIds: [],
      };
    }

    if (!collection.rlsEnabled) {
      return {
        allowed: false,
        reason: `Collection '${collection.name}' is Admin-only (access / RLS disabled)`,
        matchedRuleIds: [],
      };
    }

    const access = await this.getResourceAccess('collection', collection.name);
    if (!access || !access.enabled) {
      return {
        allowed: false,
        reason: `Collection '${collection.name}' is Admin-only (access disabled)`,
        matchedRuleIds: [],
      };
    }

    const matched = access.rules.filter((r) => this.matchesRule(r, 'collection', collection.name, action, auth));
    if (matched.length === 0) {
      return {
        allowed: false,
        reason: `Access denied: no matching rule grants '${action}' on collection '${collection.name}'`,
        matchedRuleIds: [],
      };
    }

    // Any All-Rows rule grants full table visibility
    const fullTableRule = matched.find((r) => r.rowScope === 'all');
    if (fullTableRule) {
      const viaLabel =
        fullTableRule.subject === 'permissioned'
          ? `scope '${getCanonicalScope('collection', collection.name, action, 'all')}'`
          : `${fullTableRule.subject} access rule`;
      return {
        allowed: true,
        reason: `Allowed (All Rows) via ${viaLabel}`,
        matchedRuleIds: matched.map((m) => m.id),
      };
    }

    const effectiveAllowedFields = allowedFields || this.buildAllowedFields(collection);
    const filters: string[] = [];
    const effectiveRuleIds: string[] = [];
    for (const rule of matched) {
      if (!rule.condition) continue;
      const decision = this.ruleEngine.buildListFilter(
        rule.condition,
        {
          auth: auth || null,
          query: query || {},
        },
        effectiveAllowedFields
      );
      if (!decision.allowed) continue;
      effectiveRuleIds.push(rule.id);
      if (!decision.filter) {
        const viaLabel =
          rule.subject === 'permissioned'
            ? `scope '${getCanonicalScope('collection', collection.name, action, rule.rowScope)}'`
            : `${rule.subject} access rule`;
        return {
          allowed: true,
          reason: `Allowed unconditionally via ${viaLabel}`,
          matchedRuleIds: effectiveRuleIds,
        };
      }
      filters.push(`(${decision.filter})`);
    }

    if (effectiveRuleIds.length === 0) {
      return {
        allowed: false,
        reason: `Access denied: row-level condition rejected '${action}' on collection '${collection.name}'`,
        matchedRuleIds: [],
      };
    }

    return {
      allowed: true,
      filter: filters.length === 1 ? filters[0].slice(1, -1) : filters.join(' || '),
      reason: `Allowed (RLS filtered) by ${effectiveRuleIds.length} rule(s)`,
      matchedRuleIds: effectiveRuleIds,
    };
  }

  public async authorizeCollectionRecord(
    auth: AuthClaims | null | undefined,
    collection: CollectionModel,
    action: 'list' | 'view' | 'create' | 'update' | 'delete' | 'export' | 'import',
    ctx: {
      record?: Record<string, any> | null;
      data?: Record<string, any> | null;
      query?: Record<string, any>;
      coarseOnly?: boolean;
    } = {}
  ): Promise<AuthorizationDecision> {
    if (auth?.isAdmin) {
      return {
        allowed: true,
        reason: 'Allowed: admin caller bypasses RLS',
        matchedRuleIds: [],
      };
    }

    if (!collection.rlsEnabled) {
      return {
        allowed: false,
        reason: `Collection '${collection.name}' is Admin-only (access / RLS disabled)`,
        matchedRuleIds: [],
      };
    }

    const access = await this.getResourceAccess('collection', collection.name);
    if (!access || !access.enabled) {
      return {
        allowed: false,
        reason: `Collection '${collection.name}' is Admin-only (access disabled)`,
        matchedRuleIds: [],
      };
    }

    const matched = access.rules.filter((r) => this.matchesRule(r, 'collection', collection.name, action, auth));
    if (matched.length === 0) {
      return {
        allowed: false,
        reason: `Access denied: no matching rule grants '${action}' on collection '${collection.name}'`,
        matchedRuleIds: [],
      };
    }

    if (ctx.coarseOnly || matched.some((r) => r.rowScope === 'all')) {
      return {
        allowed: true,
        reason: ctx.coarseOnly
          ? `Allowed (coarse gate) on collection '${collection.name}'`
          : `Allowed (All Rows) on collection '${collection.name}'`,
        matchedRuleIds: matched.map((m) => m.id),
      };
    }

    const passedRuleIds: string[] = [];
    for (const rule of matched) {
      if (!rule.condition) continue;
      const ok = this.ruleEngine.evaluate(rule.condition, {
        auth: auth || null,
        record: ctx.record ?? undefined,
        data: ctx.data ?? undefined,
        query: ctx.query || {},
      });
      if (ok) {
        passedRuleIds.push(rule.id);
      }
    }

    if (passedRuleIds.length === 0) {
      return {
        allowed: false,
        reason: `Access denied: row-level condition failed for '${action}' on collection '${collection.name}'`,
        matchedRuleIds: [],
      };
    }

    return {
      allowed: true,
      reason: `Allowed (RLS matched) by ${passedRuleIds.length} rule(s)`,
      matchedRuleIds: passedRuleIds,
    };
  }

  // ==========================================
  // Unified Access Simulator
  // ==========================================

  public async simulate(
    input: SimulateAccessInput,
    resolveApiKey?: (apiKeyId: string) => Promise<AuthClaims | null>
  ): Promise<SimulateAccessResult> {
    if (!POLICY_RESOURCE_TYPES.includes(input.resourceType)) {
      throw new AppError(`Invalid resourceType '${String(input.resourceType)}'`, 400);
    }

    let simulatedAuth: AuthClaims | null = null;
    if (input.subjectType === 'admin') {
      simulatedAuth = {
        id: 'sim_admin',
        email: input.email || 'admin@simulator.local',
        principalType: 'admin',
        tokenKey: 'sim',
        isAdmin: true,
        isSuperAdmin: true,
      };
    } else if (input.subjectType === 'apiKey' && input.apiKeyId && resolveApiKey) {
      simulatedAuth = await resolveApiKey(input.apiKeyId);
      if (!simulatedAuth) {
        throw new NotFoundError(`API key '${input.apiKeyId}' not found`);
      }
    } else if (input.subjectType === 'localUser' && input.userId) {
      const perms = await this.getUserPermissions(input.userId);
      simulatedAuth = {
        id: input.userId,
        email: input.email || 'user@simulator.local',
        principalType: 'user',
        tokenKey: 'sim',
        isAdmin: false,
        isSuperAdmin: false,
        authProvider: 'local',
        scopes: perms,
      };
    } else if (input.subjectType === 'public') {
      simulatedAuth = null;
    } else {
      simulatedAuth = {
        id: input.userId || 'usr_sim_user',
        subject: input.userId || 'sim_user',
        email: input.email || 'user@simulator.local',
        principalType: 'user',
        tokenKey: 'sim',
        isAdmin: false,
        isSuperAdmin: false,
        authProvider: 'external_oidc',
        scopes: Array.isArray(input.scopes) ? input.scopes : [],
      };
    }

    if (simulatedAuth && !simulatedAuth.isAdmin && (await this.isAppAdmin(simulatedAuth))) {
      simulatedAuth = {
        ...simulatedAuth,
        isAdmin: true,
        elevatedByPolicy: true,
        isSuperAdmin: false,
      };
    }

    const evaluatedAuthSummary = simulatedAuth
      ? {
          id: simulatedAuth.id || null,
          isAdmin: Boolean(simulatedAuth.isAdmin),
          isSuperAdmin: Boolean(simulatedAuth.isSuperAdmin),
          scopes: simulatedAuth.scopes,
        }
      : null;

    const access = await this.getResourceAccess(input.resourceType, input.resourceName);
    const mapMatched = (ids: string[]) => {
      const idSet = new Set(ids);
      return (access?.rules || [])
        .filter((r) => idSet.has(r.id))
        .map((r) => ({
          id: r.id,
          subject: r.subject,
          actions: r.actions,
          rowScope: r.rowScope,
          condition: r.condition,
          canonicalScopes: deriveScopesForRule(input.resourceType, input.resourceName, r),
        }));
    };

    if (input.resourceType === 'collection') {
      const col = await Promise.resolve(this.schema.getCollection(input.resourceName));
      if (!col) {
        throw new NotFoundError(`Collection '${input.resourceName}' not found`);
      }
      if (input.action === 'list' || input.action === 'export') {
        const dec = await this.authorizeCollectionList(simulatedAuth, col, undefined, undefined, input.action);
        return {
          allowed: dec.allowed,
          reason: dec.reason,
          matchedRules: mapMatched(dec.matchedRuleIds),
          effectiveRowFilter: dec.filter ?? null,
          evaluatedAuth: evaluatedAuthSummary,
        };
      }
      const dec = await this.authorizeCollectionRecord(
        simulatedAuth,
        col,
        input.action as 'view' | 'create' | 'update' | 'delete' | 'export' | 'import',
        { record: input.record, data: input.data }
      );
      return {
        allowed: dec.allowed,
        reason: dec.reason,
        matchedRules: mapMatched(dec.matchedRuleIds),
        effectiveRowFilter: null,
        evaluatedAuth: evaluatedAuthSummary,
      };
    }

    const dec = await this.authorizeEntity(simulatedAuth, input.resourceType, input.resourceName, input.action);
    return {
      allowed: dec.allowed,
      reason: dec.reason,
      matchedRules: mapMatched(dec.matchedRuleIds),
      effectiveRowFilter: null,
      evaluatedAuth: evaluatedAuthSummary,
    };
  }
}
