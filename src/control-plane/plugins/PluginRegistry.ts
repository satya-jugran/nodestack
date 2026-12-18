import { NotFoundError } from '../../core/errors/AppError';
import type {
  AdminNavItem,
  INodeStackPlugin,
  NodeStackPlugin,
  PluginMetadata,
  RegisteredPluginRecord,
} from '../../core/plugins/types';
import type { DatabaseService } from '../../database/DatabaseService';
import { stripePlugin } from '../../plugins/stripe';
import { s3StoragePlugin } from '../../plugins/s3';
import { resendPlugin } from '../../plugins/resend';
import { chatNotificationsPlugin } from '../../plugins/chat-notifications';
import { algoliaPlugin } from '../../plugins/algolia';

export interface OfficialPluginMetadata {
  id: string;
  name: string;
  packageName: string;
  title: string;
  category: string;
  description: string;
  icon: string;
  badge: string;
  isInstalled: boolean;
  hasConfig: boolean;
  collections: string[];
}

export interface OfficialPluginDef {
  id: string;
  name: string;
  packageName: string;
  title: string;
  category: string;
  description: string;
  icon: string;
  badge: string;
  collections: string[];
  factory: () => INodeStackPlugin;
}

export const OFFICIAL_PLUGINS: OfficialPluginDef[] = [
  {
    id: 'stripe',
    name: 'stripe',
    packageName: '@nodestackapp/plugin-stripe',
    title: 'Stripe Payments',
    category: 'Payments & Checkout',
    description: 'Process checkout sessions, customer billing portals, and verify webhook signatures with audit logs.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="4" width="22" height="16" rx="2" ry="2"/><line x1="1" y1="10" x2="23" y2="10"/></svg>`,
    badge: 'PAYMENTS',
    collections: ['_stripe_payments'],
    factory: () => stripePlugin(),
  },
  {
    id: 's3-storage',
    name: 's3-storage',
    packageName: '@nodestackapp/plugin-s3',
    title: 'S3 Cloud Storage',
    category: 'Object Storage & CDN',
    description: 'AWS S3, MinIO, and Cloudflare R2 object storage with SigV4 presigned upload URLs and file tracking.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`,
    badge: 'STORAGE',
    collections: ['_s3_uploads'],
    factory: () => s3StoragePlugin(),
  },
  {
    id: 'resend',
    name: 'resend',
    packageName: '@nodestackapp/plugin-resend',
    title: 'Resend Transactional Email',
    category: 'Communications',
    description: 'Transactional email delivery via Resend API with safe dry-run mode and delivery logs in SQLite.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`,
    badge: 'EMAIL',
    collections: ['_email_logs'],
    factory: () => resendPlugin(),
  },
  {
    id: 'chat-notifications',
    name: 'chat-notifications',
    packageName: '@nodestackapp/plugin-chat-notifications',
    title: 'Chat Notifications (Discord & Slack)',
    category: 'Automation & Alerts',
    description: 'Real-time outbound notifications to Discord and Slack channels on database mutations with payload logs.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
    badge: 'CHAT',
    collections: ['_chat_notification_logs'],
    factory: () => chatNotificationsPlugin(),
  },
  {
    id: 'algolia',
    name: 'algolia',
    packageName: '@nodestackapp/plugin-algolia',
    title: 'Algolia Search Sync',
    category: 'Search & Discovery',
    description: 'Realtime search indexing on record mutations, background sync queues, and batch re-indexing.',
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
    badge: 'SEARCH',
    collections: ['_algolia_sync_queue'],
    factory: () => algoliaPlugin(),
  },
];

export function getPluginAlias(name: string): string | undefined {
  if (name === 'webhooks') return 'chat-notifications';
  if (name === 'chat-notifications') return 'webhooks';
  return undefined;
}

/**
 * In-memory registry of loaded plugins, function-plugin deduplication,
 * alias resolution, official catalog metadata, and admin navigation projection.
 */
export class PluginRegistry {
  private readonly plugins = new Map<string, RegisteredPluginRecord>();
  private readonly registeredFunctions = new Set<Function>();
  private readonly runtimeLoadedOfficialPlugins = new Set<string>();
  private anonymousCounter = 1;

  public normalizeAndValidate(pluginOrFn: NodeStackPlugin): INodeStackPlugin {
    let plugin: INodeStackPlugin;
    if (typeof pluginOrFn === 'function') {
      if (this.registeredFunctions.has(pluginOrFn)) {
        throw new Error('[PluginManager] This plugin function is already registered.');
      }
      const fnName = pluginOrFn.name || `plugin_${this.anonymousCounter++}`;
      plugin = { name: fnName, register: pluginOrFn };
    } else {
      plugin = pluginOrFn;
    }

    if (!plugin || typeof plugin !== 'object' || !plugin.name) {
      throw new Error('[PluginManager] Invalid plugin provided: must have a valid name');
    }

    if (this.plugins.has(plugin.name)) {
      throw new Error(
        `[PluginManager] Plugin "${plugin.name}" is already registered. Duplicate plugin registrations are not permitted.`
      );
    }

    if (typeof pluginOrFn === 'function') {
      this.registeredFunctions.add(pluginOrFn);
    }

    if (plugin.dependencies && plugin.dependencies.length > 0) {
      for (const dep of plugin.dependencies) {
        if (!this.plugins.has(dep)) {
          throw new Error(
            `[PluginManager] Plugin "${plugin.name}" requires dependent plugin "${dep}" which has not been registered.`
          );
        }
      }
    }

    return plugin;
  }

  public set(name: string, record: RegisteredPluginRecord): void {
    this.plugins.set(name, record);
  }

  public get(name: string): RegisteredPluginRecord | undefined {
    return this.plugins.get(name);
  }

  public has(name: string): boolean {
    return this.plugins.has(name);
  }

  public delete(name: string): boolean {
    return this.plugins.delete(name);
  }

  public values(): IterableIterator<RegisteredPluginRecord> {
    return this.plugins.values();
  }

  public clear(): void {
    this.plugins.clear();
    this.registeredFunctions.clear();
  }

  public markRuntimeOfficial(name: string): void {
    this.runtimeLoadedOfficialPlugins.add(name);
  }

  public isRuntimeOfficial(name: string): boolean {
    return this.runtimeLoadedOfficialPlugins.has(name);
  }

  public findOfficialDefinition(idOrName: string): OfficialPluginDef | undefined {
    const normalized = idOrName === 'webhooks' ? 'chat-notifications' : idOrName;
    return OFFICIAL_PLUGINS.find((p) => p.id === normalized || p.name === normalized);
  }

  /**
   * Resolve a registered plugin record by exact name, adminNavItem ID, or legacy alias.
   */
  public resolvePluginRecord(name: string): { name: string; record: RegisteredPluginRecord } {
    let record = this.plugins.get(name);
    let resolvedName = name;

    if (!record) {
      for (const rec of this.plugins.values()) {
        if (rec.plugin.adminNavItems?.some((i) => i.id === name)) {
          record = rec;
          resolvedName = rec.name;
          break;
        }
      }
    }

    if (!record) {
      const alias = getPluginAlias(resolvedName);
      if (alias) {
        record = this.plugins.get(alias);
        if (record) resolvedName = alias;
      }
    }

    if (!record) {
      throw new NotFoundError(`Plugin "${name}" is not registered`);
    }

    return { name: resolvedName, record };
  }

  public hasPluginByAlias(name: string): boolean {
    if (this.plugins.has(name)) return true;
    const alias = getPluginAlias(name);
    return alias ? this.plugins.has(alias) : false;
  }

  public getPlugin<T extends INodeStackPlugin = INodeStackPlugin>(name: string): T | undefined {
    let rec = this.plugins.get(name);
    if (!rec) {
      const alias = getPluginAlias(name);
      if (alias) rec = this.plugins.get(alias);
    }
    return rec?.plugin as T | undefined;
  }

  public getAllPlugins(): INodeStackPlugin[] {
    return Array.from(this.plugins.values()).map((r) => r.plugin);
  }

  public getPluginsMetadata(): PluginMetadata[] {
    return Array.from(this.plugins.values()).map((r) => ({
      name: r.plugin.name,
      version: r.plugin.version,
      description: r.plugin.description,
    }));
  }

  public getOfficialCatalog(
    targetDb: DatabaseService,
    rootDb: DatabaseService,
    getCachedEnabled: (db: DatabaseService, pluginName: string) => boolean | undefined
  ): OfficialPluginMetadata[] {
    return OFFICIAL_PLUGINS.map((def) => {
      const isEnabledInDb = getCachedEnabled(targetDb, def.name);
      let isInstalled: boolean;
      if (isEnabledInDb !== undefined) {
        isInstalled = isEnabledInDb;
      } else if (this.runtimeLoadedOfficialPlugins.has(def.name)) {
        isInstalled = false;
      } else if (targetDb !== rootDb) {
        isInstalled = false;
      } else {
        isInstalled = this.plugins.has(def.name);
      }
      return {
        id: def.id,
        name: def.name,
        packageName: def.packageName,
        title: def.title,
        category: def.category,
        description: def.description,
        icon: def.icon,
        badge: def.badge,
        isInstalled,
        hasConfig: isInstalled ? Boolean(this.plugins.get(def.name)?.plugin.configSchema?.fields?.length) : true,
        collections: def.collections,
      };
    });
  }

  public getScopedNavItems(
    targetDb: DatabaseService,
    rootDb: DatabaseService,
    getCachedEnabled: (db: DatabaseService, pluginName: string) => boolean | undefined,
    getEffectiveConfig: (name: string, db?: DatabaseService) => Record<string, any>
  ): AdminNavItem[] {
    const catalog = this.getOfficialCatalog(targetDb, rootDb, getCachedEnabled);
    const navItems: AdminNavItem[] = [];

    for (const record of this.plugins.values()) {
      const plugin = record.plugin;
      const official = catalog.find((c) => c.name === plugin.name || c.id === plugin.name);
      if (official && !official.isInstalled) {
        continue;
      }

      let effectiveConfig: Record<string, any> = {};
      try {
        effectiveConfig = getEffectiveConfig(plugin.name, targetDb);
      } catch {
        effectiveConfig = {};
      }

      if (typeof (plugin as any).buildAdminNavItems === 'function') {
        const items = (plugin as any).buildAdminNavItems(effectiveConfig, record.context);
        if (Array.isArray(items)) {
          navItems.push(...items);
          continue;
        }
      }

      if (plugin.adminNavItems) {
        navItems.push(...plugin.adminNavItems);
      }
    }

    return navItems;
  }
}
