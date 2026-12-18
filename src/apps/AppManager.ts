import * as fs from 'fs';
import { AppRegistry } from './AppRegistry';
import { AppScope } from './AppScope';
import { AppModel, CreateAppDto, UpdateAppDto } from './models/App';
import { ConfigService } from '../core/config/ConfigService';
import { AppError, NotFoundError } from '../core/errors/AppError';
import { DatabaseService } from '../database/DatabaseService';
import { IDatabaseDriver } from '../database/drivers/IDatabaseDriver';
import { NodeSqliteDriver } from '../database/drivers/NodeSqliteDriver';
import {
  ecommerceTemplate,
  ECOMMERCE_ROLES,
  SHOPPER_ROLE_NAME,
  STORE_MANAGER_ROLE_NAME,
  getStoreManagerEmail,
  SEEDED_PRODUCT_VARIANTS,
} from '../templates/definitions';

export type DatabaseDriverFactory = (app: AppModel, defaultDbPath: string) => IDatabaseDriver;

export class AppManager {
  private appCache: Map<string, AppScope> = new Map();
  private readyScopes = new WeakSet<AppScope>();
  private scopeReadyPromises = new WeakMap<AppScope, Promise<void>>();
  private onScopeInitHandlers: Array<(scope: AppScope) => void | Promise<void>> = [];
  private demoInitPromise?: Promise<AppScope | undefined>;

  constructor(
    public readonly registry: AppRegistry,
    public readonly config: ConfigService,
    private customDriver?: IDatabaseDriver,
    private driverFactory?: DatabaseDriverFactory
  ) {}

  public onScopeInit(handler: (scope: AppScope) => void | Promise<void>): void {
    this.onScopeInitHandlers.push(handler);
    for (const scope of this.getCachedScopes()) {
      if (this.readyScopes.has(scope)) {
        void Promise.resolve()
          .then(() => handler(scope))
          .catch((err: any) => {
            console.warn(`[AppManager] onScopeInit handler error: ${err?.message || err}`);
          });
      }
    }
  }

  public getCachedScopes(): AppScope[] {
    return Array.from(new Set(this.appCache.values()));
  }

  public getCached(nameOrId?: string): AppScope | undefined {
    const target = (nameOrId || 'default').trim();
    return this.appCache.get(target);
  }

  public async switchAppDriver(appName: string, newDriver?: IDatabaseDriver): Promise<void> {
    const targetName = (appName || 'default').trim();
    const scope = await this.get(targetName);
    let appDriver: IDatabaseDriver;

    if (newDriver) {
      if (newDriver.dialect.name === 'sqlite' && (newDriver as any).getPath?.() !== ':memory:') {
        const appDbPath = this.config.getAppDbPath(targetName);
        if (targetName === 'default' && (newDriver as any).getPath?.() === appDbPath) {
          appDriver = newDriver;
        } else {
          appDriver = await newDriver.withSchema(targetName);
        }
      } else {
        appDriver = await newDriver.withSchema(targetName);
      }
    } else {
      const appDbPath = this.config.getAppDbPath(targetName);
      appDriver = new NodeSqliteDriver(appDbPath, {
        baseDir: this.config.appsDir,
      });
    }

    await scope.db.switchDriver(appDriver);
    await scope.init(true);
  }

  public async switchDriver(newDriver?: IDatabaseDriver, appName?: string): Promise<void> {
    if (appName) {
      return this.switchAppDriver(appName, newDriver);
    }
    const oldRootDriver = this.customDriver;
    try {
      this.customDriver = newDriver;
      for (const scope of this.getCachedScopes()) {
        if (newDriver) {
          let appDriver: IDatabaseDriver;
          if (newDriver.dialect.name === 'sqlite' && (newDriver as any).getPath?.() !== ':memory:') {
            const appDbPath = this.config.getAppDbPath(scope.app.name);
            if (scope.app.name === 'default' && (newDriver as any).getPath?.() === appDbPath) {
              appDriver = newDriver;
            } else {
              appDriver = await newDriver.withSchema(scope.app.name);
            }
          } else {
            appDriver = await newDriver.withSchema(scope.app.name);
          }
          await scope.db.switchDriver(appDriver);
        } else {
          const appDbPath = this.config.getAppDbPath(scope.app.name);
          const sqliteDriver = new NodeSqliteDriver(appDbPath, {
            baseDir: this.config.appsDir,
          });
          await scope.db.switchDriver(sqliteDriver);
        }
        await scope.init(true);
      }
      if (oldRootDriver && oldRootDriver !== newDriver) {
        try {
          await oldRootDriver.close();
        } catch {
          // ignore
        }
      }
    } catch (err) {
      this.customDriver = oldRootDriver;
      throw err;
    }
  }

  public findScopeByDb(db: DatabaseService): AppScope | undefined {
    for (const scope of this.getCachedScopes()) {
      if (scope.db === db || (scope.db as any)?.driver === (db as any)?.driver) {
        return scope;
      }
    }
    return undefined;
  }

  /**
   * Synchronously constructs and caches the default AppScope in memory without
   * performing any database I/O. Call `await init()` to initialize persistence.
   */
  public prepareDefaultScope(): AppScope {
    const existing = this.appCache.get('default') || this.appCache.get('app_default');
    if (existing) {
      return existing;
    }
    return this.createAndCacheScope(this.registry.getDefaultAppModel());
  }

  public async init(): Promise<AppScope> {
    await this.registry.init();
    const defaultScope = this.prepareDefaultScope();
    const persistedDefault = await this.registry.getApp('default');
    if (persistedDefault) {
      await defaultScope.reloadAuthConfig(persistedDefault);
    }
    await this.ensureScopeReady(defaultScope);
    return defaultScope;
  }

  public async ensureDemoAppInitialized(
    force = false,
    options?: { overwrite?: boolean }
  ): Promise<AppScope | undefined> {
    if (this.demoInitPromise && !force && !options?.overwrite) {
      return this.demoInitPromise;
    }
    this.demoInitPromise = this.doEnsureDemoAppInitialized(options);
    return this.demoInitPromise;
  }

  private async doEnsureDemoAppInitialized(options?: { overwrite?: boolean }): Promise<AppScope | undefined> {
    try {
      let demoApp = await this.registry.getApp('ecommerce-demo');
      if (!demoApp) {
        demoApp = await this.registry.createApp({
          name: 'ecommerce-demo',
          displayName: 'E-Commerce Demo',
          description: 'Retail storefront showcase pre-seeded with catalog, serverless lambdas, and event-driven flows',
          icon: 'shopping-bag',
        });
      }

      const scope = await this.get('ecommerce-demo');

      // Idempotently apply ecommerce template: bootstraps or repairs missing collections,
      // serverless functions, and orchestration flows even on partially initialized scopes.
      await scope.templates.apply('ecommerce', { overwrite: Boolean(options?.overwrite) });

      // Ensure baseline snapshot exists and includes current views for Reset to Demo State
      const requiredDemoViews = [
        'product_social_proof',
        'manager_order_insights',
        'manager_catalog_insights',
      ];
      const existingSnapshots = scope.snapshots.listSnapshots();
      const baselineSnapshot = existingSnapshots.find((s) => s.name === 'ecommerce-demo-baseline');
      const baselineMissingViews = Boolean(
        baselineSnapshot &&
          requiredDemoViews.some(
            (viewName) => !baselineSnapshot.collections?.some((c) => c.name === viewName)
          )
      );

      if (existingSnapshots.length === 0 || baselineMissingViews) {
        try {
          if (baselineSnapshot && baselineMissingViews) {
            await scope.snapshots.deleteSnapshot(baselineSnapshot.id);
          }
          await scope.snapshots.createSnapshot({
            name: 'ecommerce-demo-baseline',
            description: 'Baseline state for ecommerce-demo storefront and lambdas',
          });
        } catch (snapErr: any) {
          console.warn(`[AppManager] Creating baseline snapshot note: ${snapErr.message}`);
        }
      }

      // Pre-seed or synchronize IAM roles, demo customer & store manager accounts in unified _users IAM directory
      try {
        await scope.users.ensureSystemCollection();

        // 1. Ensure Store Manager & Shopper Local IAM Roles exist with canonical permissions
        const roleIdByName = new Map<string, string>();
        for (const roleDto of ECOMMERCE_ROLES) {
          let role = await scope.authz.getRole(roleDto.name);
          if (!role) {
            role = await scope.authz.createRole(roleDto);
          } else {
            role = await scope.authz.updateRole(role.id, {
              description: roleDto.description,
              permissions: roleDto.permissions,
            });
          }
          roleIdByName.set(roleDto.name, role.id);
        }
        const shopperRoleId = roleIdByName.get(SHOPPER_ROLE_NAME);
        const managerRoleId = roleIdByName.get(STORE_MANAGER_ROLE_NAME);

        // Configure Shopper as default signup role for ecommerce-demo (if not already set)
        if (shopperRoleId) {
          const currentAuthCfg = demoApp.authConfig || {};
          if (!Array.isArray(currentAuthCfg.defaultRoleIds) || currentAuthCfg.defaultRoleIds.length === 0) {
            try {
              const updatedApp = await this.registry.updateApp(demoApp.id, {
                authConfig: {
                  ...currentAuthCfg,
                  defaultRoleIds: [shopperRoleId],
                },
              });
              scope.app = updatedApp;
              demoApp = updatedApp;
            } catch {
              // non-fatal
            }
          }
        }

        // 2. Provision Alex Vance (Shopper role)
        const demoEmail = 'alex.vance@nodestack.dev';
        const existingDemo = await scope.users.getRawByEmail(demoEmail);
        let demoUserId = 'usr_alex_vance';
        if (!existingDemo) {
          const created = await scope.users.createUser(
            {
              id: 'usr_alex_vance',
              email: demoEmail,
              password: 'DemoPassword123!',
              displayName: 'Alex Vance',
              verified: true,
              ...(shopperRoleId ? { roleIds: [shopperRoleId] } : {}),
            },
            { isAdmin: true }
          );
          demoUserId = created.id;
        } else {
          demoUserId = existingDemo.id;
          await scope.users.updateUser(
            existingDemo.id,
            {
              password: 'DemoPassword123!',
              displayName: 'Alex Vance',
              verified: true,
              disabled: false,
            },
            { isAdmin: true }
          );
          if (shopperRoleId) {
            const currentRoles = await scope.authz.getUserRoles(demoUserId);
            if (currentRoles.length === 0) {
              await scope.authz.setUserRoles(demoUserId, [shopperRoleId]);
            }
          }
        }

        // 3. Provision Store Manager (Store Manager role — grants canonical permissioned scopes)
        const managerEmail = getStoreManagerEmail();
        const managerPassword = process.env.STORE_MANAGER_PASSWORD || 'StoreManagerSecret2026!';
        const existingManager = await scope.users.getRawByEmail(managerEmail);
        let managerUserId = 'usr_store_manager';
        if (!existingManager) {
          const created = await scope.users.createUser(
            {
              id: 'usr_store_manager',
              email: managerEmail,
              password: managerPassword,
              displayName: 'Store Manager',
              verified: true,
              ...(managerRoleId ? { roleIds: [managerRoleId] } : {}),
            },
            { isAdmin: true }
          );
          managerUserId = created.id;
        } else {
          managerUserId = existingManager.id;
          await scope.users.updateUser(
            existingManager.id,
            {
              password: managerPassword,
              displayName: 'Store Manager',
              verified: true,
              disabled: false,
            },
            { isAdmin: true }
          );
          if (managerRoleId) {
            const currentRoles = await scope.authz.getUserRoles(managerUserId);
            if (!currentRoles.some((r) => r.id === managerRoleId)) {
              await scope.authz.setUserRoles(managerUserId, [
                ...currentRoles.map((r) => r.id),
                managerRoleId,
              ]);
            }
          }
        }

        // 4. Synchronize Switchboard access rules to canonical IAM permissioned scopes
        for (const seed of ecommerceTemplate.access || []) {
          if (seed.resourceType === 'collection') {
            const col = await scope.schema.getCollection(seed.resourceName);
            if (!col) continue;
          }
          await scope.authz.ensureSystemResourceAccess(seed, { syncIfChanged: true });
        }
      } catch (err: any) {
        console.warn(`[AppManager] Pre-seeding demo users note: ${err.message}`);
      }

      // Ensure cart_items collection exists for persistent shopping cart
      try {
        const hasCartCol = await scope.schema.getCollection('cart_items');
        if (!hasCartCol) {
          await scope.schema.createCollection({
            name: 'cart_items',
            type: 'base',
            rlsEnabled: true,
            schema: [
              {
                id: 'f_cart_user',
                name: 'user',
                type: 'relation',
                required: true,
                options: { collectionId: '_users' },
              },
              {
                id: 'f_cart_prod',
                name: 'product',
                type: 'relation',
                required: true,
                options: { collectionId: 'products' },
              },
              {
                id: 'f_cart_qty',
                name: 'quantity',
                type: 'number',
                required: true,
              },
              {
                id: 'f_cart_var_id',
                name: 'variantId',
                type: 'text',
              },
              {
                id: 'f_cart_var_label',
                name: 'variantLabel',
                type: 'text',
              },
              {
                id: 'f_cart_var_opts',
                name: 'variantOptions',
                type: 'json',
              },
            ],
          });
        } else {
          const cartMissingFields = [
            { id: 'f_cart_var_id', name: 'variantId', type: 'text' as const },
            { id: 'f_cart_var_label', name: 'variantLabel', type: 'text' as const },
            { id: 'f_cart_var_opts', name: 'variantOptions', type: 'json' as const },
          ].filter((f) => !hasCartCol.schema.some((existing) => existing.name === f.name));
          if (cartMissingFields.length > 0) {
            await scope.schema.updateCollection(hasCartCol.id, {
              schema: [...hasCartCol.schema, ...cartMissingFields],
            });
          }
        }
      } catch (err: any) {
        console.warn(`[AppManager] cart_items collection note: ${err.message}`);
      }

      // Ensure products collection has optional originalPrice field for item-level discounts
      try {
        const prodCol = await scope.schema.getCollection('products');
        if (prodCol && !prodCol.schema.some((f) => f.name === 'originalPrice')) {
          const updatedSchema = [...prodCol.schema];
          const priceIdx = updatedSchema.findIndex((f) => f.name === 'price');
          const origField = { id: 'f_prod_orig_price', name: 'originalPrice', type: 'number' as const };
          if (priceIdx >= 0) {
            updatedSchema.splice(priceIdx + 1, 0, origField);
          } else {
            updatedSchema.push(origField);
          }
          await scope.schema.updateCollection(prodCol.id, { schema: updatedSchema });

          const seededOriginalPrices: Record<string, number> = {
            prod_02: 229.0,
            prod_05: 99.99,
            prod_08: 119.0,
            prod_12: 199.0,
            prod_14: 95.0,
            prod_18: 110.0,
          };
          for (const [id, origPrice] of Object.entries(seededOriginalPrices)) {
            await scope.db.run(
              'UPDATE products SET originalPrice = ? WHERE id = ? AND (originalPrice IS NULL OR originalPrice = 0) AND price < ?',
              origPrice,
              id,
              origPrice
            );
          }
        }

        // Ensure products collection has variantOptions and variants JSON fields
        const latestProdCol = await scope.schema.getCollection('products');
        if (latestProdCol) {
          const missingVariantFields = [
            { id: 'f_prod_var_opts', name: 'variantOptions', type: 'json' as const },
            { id: 'f_prod_variants', name: 'variants', type: 'json' as const },
          ].filter((f) => !latestProdCol.schema.some((existing) => existing.name === f.name));
          if (missingVariantFields.length > 0) {
            await scope.schema.updateCollection(latestProdCol.id, {
              schema: [...latestProdCol.schema, ...missingVariantFields],
            });
            for (const [id, spec] of Object.entries(SEEDED_PRODUCT_VARIANTS)) {
              await scope.db.run(
                'UPDATE products SET variantOptions = ?, variants = ? WHERE id = ? AND (variants IS NULL OR variants = "")',
                JSON.stringify(spec.variantOptions),
                JSON.stringify(spec.variants),
                id
              );
            }
          }
        }
      } catch (err: any) {
        console.warn(`[AppManager] products originalPrice migration note: ${err.message}`);
      }

      // Upgrade validate-order and update-inventory functions if running legacy pre-variant versions
      try {
        for (const fnName of ['validate-order', 'update-inventory']) {
          const templateFn = ecommerceTemplate.functions?.find((f) => f.name === fnName);
          const existingFn = await scope.functions.getFunctionByName(fnName);
          if (templateFn && existingFn && !existingFn.code.includes('variantId')) {
            await scope.functions.updateFunction(existingFn.id, {
              code: templateFn.code,
              description: templateFn.description,
            });
          }
        }
      } catch (err: any) {
        console.warn(`[AppManager] variant function migration note: ${err.message}`);
      }

      // Ensure reviews collection has helpfulVotes numeric field for existing demo databases
      try {
        const reviewsCol = await scope.schema.getCollection('reviews');
        if (reviewsCol) {
          const hasHelpful = reviewsCol.schema.some((f) => f.name === 'helpfulVotes');
          const userField = reviewsCol.schema.find((f) => f.name === 'user');
          const needsUserRelax = Boolean(userField?.required);
          if (!hasHelpful || needsUserRelax) {
            const nextSchema = reviewsCol.schema.map((f) =>
              f.name === 'user' && f.required ? { ...f, required: false } : f
            );
            if (!hasHelpful) {
              nextSchema.push({ id: 'f_rev_helpful', name: 'helpfulVotes', type: 'number' });
            }
            await scope.schema.updateCollection(reviewsCol.id, {
              schema: nextSchema,
            });
            if (!hasHelpful) {
              await scope.db.run('UPDATE reviews SET helpfulVotes = 0 WHERE helpfulVotes IS NULL');
            }
          }
        }
      } catch (err: any) {
        console.warn(`[AppManager] reviews helpfulVotes migration note: ${err.message}`);
      }

      return scope;
    } catch (err: any) {
      console.warn(`[AppManager] ensureDemoAppInitialized warning: ${err.message}`);
      return undefined;
    }
  }

  public async list(): Promise<AppModel[]> {
    const apps = await this.registry.getAllApps();
    const result: AppModel[] = [];

    for (const app of apps) {
      const scope = this.appCache.get(app.name) || this.appCache.get(app.id);
      if (scope) {
        try {
          const collections = await scope.schema.getAllCollections();
          const cols = collections || [];
          const collectionsCount = cols.filter((c: any) => !c.system).length;
          let recordsCount = 0;
          for (const col of cols) {
            if (!col.system) {
              const countRow = await scope.db.get<{ count: number }>(`SELECT COUNT(*) as count FROM ${scope.db.dialect.quoteIdentifier(col.name)}`);
              recordsCount += Number(countRow?.count || 0);
            }
          }
          let dbSizeBytes = 0;
          if (scope.db.dialect?.name === 'postgres') {
            try {
              const targetSchema = (scope.db as any).getSchemaName?.() || 
                (typeof (scope.db.getDriver?.() as any)?.getSchemaName === 'function' ? (scope.db.getDriver() as any).getSchemaName() : (app.name === 'default' ? 'public' : `app_${app.name}`));
              const sizeRow = await scope.db.get<{ size: number | string }>(
                `SELECT COALESCE(SUM(pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename))), 0) as size ` +
                `FROM pg_tables WHERE schemaname = current_schema() OR schemaname = '${targetSchema.replace(/'/g, "''")}'`
              );
              if (sizeRow?.size !== undefined && sizeRow.size !== null) {
                dbSizeBytes = Number(sizeRow.size);
              }
            } catch {}
          } else if (scope.db.dialect?.name === 'mssql') {
            try {
              const targetSchema = (scope.db as any).getSchemaName?.() || 
                (typeof (scope.db.getDriver?.() as any)?.getSchemaName === 'function' ? (scope.db.getDriver() as any).getSchemaName() : (app.name === 'default' ? 'dbo' : `app_${app.name}`));
              const sizeRow = await scope.db.get<{ size: number | string }>(
                `SELECT COALESCE(SUM(a.total_pages) * 8 * 1024, 0) as size ` +
                `FROM sys.tables t ` +
                `JOIN sys.schemas s ON t.schema_id = s.schema_id ` +
                `JOIN sys.indexes i ON t.object_id = i.object_id ` +
                `JOIN sys.partitions p ON i.object_id = p.object_id AND i.index_id = p.index_id ` +
                `JOIN sys.allocation_units a ON p.partition_id = a.container_id ` +
                `WHERE s.name = '${targetSchema.replace(/'/g, "''")}' OR s.name = SCHEMA_NAME()`
              );
              if (sizeRow?.size !== undefined && sizeRow.size !== null) {
                dbSizeBytes = Number(sizeRow.size);
              }
            } catch {}
          } else {
            const appDbPath = this.config.getAppDbPath(app.name);
            dbSizeBytes = fs.existsSync(appDbPath) ? fs.statSync(appDbPath).size : 0;
          }
          result.push({
            ...app,
            stats: {
              collectionsCount,
              recordsCount,
              storageSizeBytes: 0,
              dbSizeBytes,
            },
          });
        } catch {
          result.push(app);
        }
      } else {
        result.push(app);
      }
    }

    return result;
  }

  public async has(slugOrId: string): Promise<boolean> {
    if (this.appCache.has(slugOrId)) return true;
    const app = await this.registry.getApp(slugOrId);
    return Boolean(app);
  }

  public async get(nameOrId?: string): Promise<AppScope> {
    const target = (nameOrId || 'default').trim();

    let scope = this.appCache.get(target);
    if (!scope) {
      let appModel = await this.registry.getApp(target);

      if (!appModel) {
        if (target === 'default' || target === 'app_default') {
          appModel = this.registry.getDefaultAppModel();
        } else {
          throw new NotFoundError(`Application '${target}' not found`);
        }
      }

      scope = this.createAndCacheScope(appModel);
    }

    await this.ensureScopeReady(scope);
    return scope;
  }

  private async ensureScopeReady(scope: AppScope): Promise<void> {
    await scope.ensureInitialized();
    if (this.readyScopes.has(scope)) {
      return;
    }
    let readyPromise = this.scopeReadyPromises.get(scope);
    if (!readyPromise) {
      readyPromise = (async () => {
        for (const handler of [...this.onScopeInitHandlers]) {
          try {
            await handler(scope);
          } catch (err: any) {
            console.warn(`[AppManager] onScopeInit handler error: ${err?.message || err}`);
          }
        }
        this.readyScopes.add(scope);
      })().finally(() => {
        this.scopeReadyPromises.delete(scope);
      });
      this.scopeReadyPromises.set(scope, readyPromise);
    }
    await readyPromise;
  }

  private createAndCacheScope(appModel: AppModel): AppScope {
    // Check if cached under other key (id vs name)
    if (this.appCache.has(appModel.name)) {
      return this.appCache.get(appModel.name)!;
    }
    if (this.appCache.has(appModel.id)) {
      return this.appCache.get(appModel.id)!;
    }

    // Non-default applications start on SQLite by default unless driverFactory explicitly overrides
    const driverToUse = (appModel.name === 'default' || appModel.isDefault) ? this.customDriver : undefined;
    const scope = AppScope.create(
      appModel,
      this.config,
      this.registry,
      driverToUse,
      this.driverFactory
    );
    this.appCache.set(appModel.name, scope);
    this.appCache.set(appModel.id, scope);

    if (appModel.name === 'default' || appModel.isDefault) {
      const propagateToTenants = (filter: any) => {
        for (const otherScope of this.getCachedScopes()) {
          if (otherScope !== scope) {
            otherScope.realtime.revokeClientsByIdentity({
              ...filter,
              onlySuperAdmin: true,
            });
          }
        }
      };
      scope.auth.onSessionRevoked(propagateToTenants);
      scope.apiKeys.onKeyRevoked(propagateToTenants);
    }

    return scope;
  }

  public async create(dto: CreateAppDto): Promise<AppScope> {
    const appModel = await this.registry.createApp(dto);
    const scope = await this.get(appModel.name);
    await scope.queue.start();
    await scope.cron.start();

    if (dto.template && dto.template.trim()) {
      try {
        await scope.templates.apply(dto.template.trim());
      } catch (err: any) {
        // Template application is best-effort on creation
        console.warn(`Template '${dto.template}' failed to apply: ${err.message}`);
      }
    }

    return scope;
  }

  public async update(nameOrId: string, dto: UpdateAppDto): Promise<AppModel> {
    const updated = await this.registry.updateApp(nameOrId, dto);
    const cached = this.appCache.get(updated.name) || this.appCache.get(updated.id);
    if (cached) {
      await cached.reloadAuthConfig(updated);
    }
    return updated;
  }

  public async delete(nameOrId: string): Promise<void> {
    const target = await this.registry.getAppOrThrow(nameOrId);
    if (target.isDefault || target.name === 'default') {
      throw new AppError('Cannot delete the default application', 400);
    }

    if (target.name === 'ecommerce-demo') {
      this.demoInitPromise = undefined;
    }

    const cached = this.appCache.get(target.name) || this.appCache.get(target.id);
    if (cached) {
      await cached.closeAsync();
      this.appCache.delete(target.name);
      this.appCache.delete(target.id);
    }

    await this.registry.deleteApp(target.id);

    const appDir = this.config.getAppDir(target.name);
    if (fs.existsSync(appDir)) {
      try {
        fs.rmSync(appDir, { recursive: true, force: true });
      } catch {
        // ignore locked cleanup
      }
    }
  }

  public getLoadedScopes(): AppScope[] {
    return Array.from(new Set(this.appCache.values()));
  }

  public async closeAllAsync(): Promise<void> {
    const closed = new Set<AppScope>();
    for (const scope of this.appCache.values()) {
      if (!closed.has(scope)) {
        await scope.closeAsync();
        closed.add(scope);
      }
    }
    if (this.customDriver) {
      try {
        await this.customDriver.close();
      } catch {}
    }
    this.appCache.clear();
    await this.registry.close();
  }
}
