import type { AppRegistry } from '../tenants/AppRegistry';
import type { AppScope } from '../tenants/AppScope';
import {
  ecommerceTemplate,
  ECOMMERCE_ROLES,
  SHOPPER_ROLE_NAME,
  STORE_MANAGER_ROLE_NAME,
  getStoreManagerEmail,
  SEEDED_PRODUCT_VARIANTS,
} from './definitions';

export interface DemoScopeResolver {
  get(nameOrId?: string): Promise<AppScope>;
}

/**
 * Control-plane provisioner responsible for idempotently bootstrapping, repairing,
 * and resetting the built-in `ecommerce-demo` showcase tenant.
 * Extracted out of AppManager to keep tenant orchestration focused and decoupled.
 */
export class DemoProvisioner {
  private demoInitPromise?: Promise<AppScope | undefined>;

  constructor(private readonly registry: AppRegistry) {}

  public resetCache(): void {
    this.demoInitPromise = undefined;
  }

  public async ensureDemoAppInitialized(
    scopeResolver: DemoScopeResolver,
    force = false,
    options?: { overwrite?: boolean }
  ): Promise<AppScope | undefined> {
    if (this.demoInitPromise && !force && !options?.overwrite) {
      return this.demoInitPromise;
    }
    this.demoInitPromise = this.doEnsureDemoAppInitialized(scopeResolver, options);
    return this.demoInitPromise;
  }

  /**
   * Resets the built-in `ecommerce-demo` showcase tenant back to its clean seeded baseline
   * without relying on legacy SQLite snapshots.
   */
  public async resetDemoApp(scopeResolver: DemoScopeResolver): Promise<AppScope | undefined> {
    this.demoInitPromise = undefined;
    const demoApp = await this.registry.getApp('ecommerce-demo');
    if (demoApp) {
      const scope = await scopeResolver.get('ecommerce-demo');
      const allCols = await scope.schema.getAllCollections();
      // Drop view collections first so base collections can be deleted cleanly
      const views = allCols.filter((c) => !c.system && c.type === 'view');
      const bases = allCols.filter((c) => !c.system && c.type !== 'view');
      for (const col of [...views, ...bases]) {
        try {
          await scope.schema.deleteCollection(col.id, { force: true, cascade: true });
        } catch {
          // best-effort cleanup before fresh template overwrite
        }
      }
    }
    const scope = await this.ensureDemoAppInitialized(scopeResolver, true, { overwrite: true });
    if (scope) {
      await scope.eventBus.emit('backup:restore', {
        tenant: 'ecommerce-demo',
        reason: 'demo-reset',
      });
    }
    return scope;
  }

  private async doEnsureDemoAppInitialized(
    scopeResolver: DemoScopeResolver,
    options?: { overwrite?: boolean }
  ): Promise<AppScope | undefined> {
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

      const scope = await scopeResolver.get('ecommerce-demo');

      // Idempotently apply ecommerce template: bootstraps or repairs missing collections,
      // serverless functions, and orchestration flows even on partially initialized scopes.
      await scope.templates.apply('ecommerce', { overwrite: Boolean(options?.overwrite) });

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
        console.warn(`[DemoProvisioner] Pre-seeding demo users note: ${err.message}`);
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
              { id: 'f_cart_user', name: 'user', type: 'relation', required: true, options: { collectionId: '_users' } },
              { id: 'f_cart_prod', name: 'product', type: 'relation', required: true, options: { collectionId: 'products' } },
              { id: 'f_cart_qty', name: 'quantity', type: 'number', required: true },
              { id: 'f_cart_var_id', name: 'variantId', type: 'text' },
              { id: 'f_cart_var_label', name: 'variantLabel', type: 'text' },
              { id: 'f_cart_var_opts', name: 'variantOptions', type: 'json' },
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
        console.warn(`[DemoProvisioner] cart_items collection note: ${err.message}`);
      }

      // Ensure products collection has optional originalPrice and variant JSON fields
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
        console.warn(`[DemoProvisioner] products migration note: ${err.message}`);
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
        console.warn(`[DemoProvisioner] variant function migration note: ${err.message}`);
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
        console.warn(`[DemoProvisioner] reviews helpfulVotes migration note: ${err.message}`);
      }

      return scope;
    } catch (err: any) {
      console.warn(`[DemoProvisioner] ensureDemoAppInitialized warning: ${err.message}`);
      return undefined;
    }
  }
}
