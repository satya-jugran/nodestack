// ==========================================
// Global Command Palette (Ctrl + K / Cmd + K)
// ==========================================

let commandPaletteActiveIndex = 0;
let commandPaletteFilteredItems = [];

function cpIcon(innerSvg) {
  return `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${innerSvg}</svg>`;
}

const CP_ICONS = {
  collection: cpIcon('<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>'),
  systemTable: cpIcon('<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>'),
  home: cpIcon('<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline>'),
  plugins: cpIcon('<rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect>'),
  webhooks: cpIcon('<path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c0-2.21 1.79-4 4-4h5.99c1.1 0 1.95-.94 2.48-1.9A4 4 0 0 1 22 13c0 2.21-1.79 4-4 4z"></path><circle cx="6" cy="17" r="1"></circle><circle cx="18" cy="13" r="1"></circle>'),
  functions: cpIcon('<polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline>'),
  flows: cpIcon('<circle cx="12" cy="5" r="3"></circle><line x1="12" y1="8" x2="12" y2="12"></line><circle cx="6" cy="19" r="3"></circle><circle cx="18" cy="19" r="3"></circle><path d="M12 12h-6v4"></path><path d="M12 12h6v4"></path>'),
  queues: cpIcon('<line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line>'),
  schedules: cpIcon('<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>'),
  iam: cpIcon('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>'),
  apiKeys: cpIcon('<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"></path>'),
  snapshots: cpIcon('<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path><circle cx="12" cy="13" r="4"></circle>'),
  observability: cpIcon('<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline>'),
  metrics: cpIcon('<line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line>'),
  database: cpIcon('<ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path>'),
  appDefault: cpIcon('<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>'),
  appTenant: cpIcon('<polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline>'),
  trash: cpIcon('<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>'),
  plus: cpIcon('<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>'),
  export: cpIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>'),
  import: cpIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line>'),
  file: cpIcon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line>'),
  templates: cpIcon('<rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="3" y1="9" x2="21" y2="9"></line><line x1="9" y1="21" x2="9" y2="9"></line>'),
  docs: cpIcon('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path>'),
  themeSystem: cpIcon('<rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line>'),
  themeLight: cpIcon('<circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>'),
  themeDark: cpIcon('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>'),
  chevronRight: cpIcon('<polyline points="9 18 15 12 9 6"></polyline>'),
};

function getAllCommandPaletteItems() {
  const items = [];

  // 1. Collections (User & System)
  for (const col of state.collections || []) {
    const isSys = typeof isSystemCollection === 'function' ? isSystemCollection(col) : Boolean(col.system || col.name?.startsWith('_'));
    items.push({
      id: `col-${col.name}`,
      title: col.name,
      description: `Jump to ${col.name} (${col.type}) collection`,
      category: isSys ? 'System Tables' : 'Collections',
      badge: col.type.toUpperCase(),
      icon: isSys ? CP_ICONS.systemTable : CP_ICONS.collection,
      keywords: [col.name, col.name.toLowerCase(), 'collection', 'jump', col.type, isSys ? 'system' : 'user'],
      action: () => {
        if (typeof selectCollection === 'function') {
          selectCollection(col.name);
        }
      }
    });
  }

  // 2. Navigation items
  items.push({
    id: 'nav-home',
    title: 'Overview',
    description: 'Server status, collections list, quick stats',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.home,
    keywords: ['home', 'dashboard', 'overview'],
    action: () => selectNav('home')
  });

  items.push({
    id: 'nav-collections',
    title: 'Collections',
    description: 'Dedicated database collections directory, tables & schema',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.collection,
    keywords: ['collections', 'database', 'tables', 'schema', 'records'],
    action: () => selectNav('collections')
  });

  items.push({
    id: 'nav-plugins',
    title: 'Plugins',
    description: 'Dedicated official extensions & community plugins directory',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.plugins,
    keywords: ['plugins', 'extensions', 'addons', 'stripe', 's3', 'resend', 'chat notifications', 'discord', 'slack', 'webhooks', 'algolia'],
    action: () => selectNav('plugins')
  });

  items.push({
    id: 'nav-webhooks',
    title: 'Webhooks Manager',
    description: 'Configure outbound webhooks, signatures and retry delivery logs',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.webhooks,
    keywords: ['webhooks', 'webhook', 'outbound', 'events', 'deliveries', 'retry'],
    action: () => selectNav('webhooks')
  });

  items.push({
    id: 'nav-functions',
    title: 'Serverless Functions',
    description: 'Sandboxed QuickJS serverless functions, API routes and event hooks',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.functions,
    keywords: ['functions', 'serverless', 'compute', 'quickjs', 'wasm', 'sandbox', 'api', 'hooks', 'code'],
    action: () => selectNav('functions')
  });

  items.push({
    id: 'nav-flows',
    title: 'Functions Flow',
    description: 'Visual state machine orchestrator and pipeline designer',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.flows,
    keywords: ['flows', 'flow', 'pipeline', 'workflow', 'orchestrator', 'state machine', 'designer'],
    action: () => selectNav('flows')
  },
  {
    id: 'nav-queues',
    title: 'Queues Manager',
    description: 'Configure message queues, serverless function workers, DLQs and inspect messages',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.queues,
    keywords: ['queues', 'queue', 'jobs', 'messages', 'dlq', 'dead letter', 'worker', 'background', 'concurrency'],
    action: () => selectNav('queues')
  },
  {
    id: 'nav-schedules',
    title: 'Schedules Manager',
    description: 'Configure cron schedules, timezone wall-clock triggers, and automated background jobs',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.schedules,
    keywords: ['schedules', 'cron', 'timer', 'scheduled', 'triggers', 'backup', 'automation', 'misfire'],
    action: () => selectNav('schedules')
  },
  {
    id: 'nav-auth',
    title: 'IAM',
    description: 'Configure Identity, Access Control, Local Roles, and API Keys',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.iam,
    keywords: ['iam', 'auth', 'authentication', 'oidc', 'jwks', 'witsauth', 'sso', 'jwt', 'dpop', 'identity', 'access', 'roles'],
    action: () => selectNav('auth')
  },
  {
    id: 'nav-api-keys',
    title: 'API Keys',
    description: 'Create scoped machine-to-machine API keys across Collections, Functions, Flows and Queues',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.apiKeys,
    keywords: ['api', 'keys', 'tokens', 'm2m', 'scopes', 'permissions', 'auth'],
    action: () => selectNav('api-keys')
  });

  items.push({
    id: 'nav-backups',
    title: 'Backups',
    description: 'Manage app backups, live point-in-time restore & GDPR erasures for the active app',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.snapshots,
    keywords: ['backups', 'backup', 'restore', 'gdpr', 'erasure', 'app', 'tenant', 'disaster', 'recovery'],
    action: () => selectNav('backups')
  });

  items.push({
    id: 'nav-config',
    title: 'Global Config — Host Backups & Storage',
    description: 'Manage server-wide host backups, schedules, S3 storage & global retention policy',
    category: 'Navigation',
    badge: 'GLOBAL',
    icon: CP_ICONS.snapshots,
    keywords: ['config', 'global', 'host', 'backups', 's3', 'storage', 'retention', 'schedules'],
    action: () => (typeof openGlobalHostBackupsConfig === 'function' ? openGlobalHostBackupsConfig('host') : selectNav('config'))
  });

  items.push({
    id: 'nav-logs',
    title: 'Observability',
    description: 'Metrics, logs explorer, live tail, retention policies and audit trail',
    category: 'Navigation',
    badge: 'PAGE',
    icon: CP_ICONS.observability,
    keywords: ['observability', 'metrics', 'analytics', 'telemetry', 'latency', 'uptime', 'logs', 'tail', 'audit', 'traffic', 'requests', 'errors', 'debug'],
    action: () => selectNav('logs')
  });

  items.push({
    id: 'nav-logs-metrics',
    title: 'Observability: Metrics',
    description: 'Realtime telemetry, latency, uptime, storage and request throughput',
    category: 'Navigation',
    badge: 'TAB',
    icon: CP_ICONS.metrics,
    keywords: ['metrics', 'analytics', 'telemetry', 'stats', 'traffic', 'latency', 'uptime', 'throughput'],
    action: () => {
      if (typeof auditState !== 'undefined') auditState.subTab = 'metrics';
      selectNav('logs', false);
      if (typeof switchLogsSubTab === 'function') switchLogsSubTab('metrics');
    }
  });

    items.push({
    id: "nav-database",
    title: "Database Engine Settings",
    description: "Configure and switch between SQLite, PostgreSQL, and SQL Server",
    category: "System",
    badge: "CONFIG",
    icon: CP_ICONS.database,
    keywords: ["database", "db", "postgres", "postgresql", "mssql", "sql server", "sqlite", "cluster", "migrate", "switch database"],
    action: () => selectNav('database')
  });

  // 2.5 Plugin navigation items
  if (state.pluginNavItems && state.pluginNavItems.length > 0) {
    for (const p of state.pluginNavItems) {
      items.push({
        id: 'plugin-' + p.id,
        title: p.title,
        description: (p.view && typeof p.view === 'object' && p.view.description) ? p.view.description : `Plugin extension: ${p.title}`,
        category: 'Plugins',
        badge: p.badge || 'PLUGIN',
        icon: CP_ICONS.plugins,
        keywords: [p.id, p.title.toLowerCase(), 'plugin', 'extension'],
        action: () => selectNav(p.id)
      });
    }
  }

  // 2.8 Application Switcher & Actions
  if (Array.isArray(state.apps) && state.apps.length > 0) {
    for (const app of state.apps) {
      const appTitle = app.displayName || app.name;
      items.push({
        id: `app-switch-${app.name}`,
        title: `Switch App: ${appTitle}`,
        description: `Switch active application context to ${appTitle} (${app.name})`,
        category: 'Applications',
        badge: app.isDefault ? 'DEFAULT' : (app.environment === 'production' ? 'PROD' : 'APP'),
        icon: app.isDefault ? CP_ICONS.appDefault : CP_ICONS.appTenant,
        keywords: ['app', 'application', 'switch', appTitle.toLowerCase(), app.name.toLowerCase()],
        action: () => {
          if (typeof selectApp === 'function') {
            selectApp(app.name);
          }
        }
      });
      if (!app.isDefault && app.name !== 'default') {
        items.push({
          id: `app-delete-${app.name}`,
          title: `Delete App: ${appTitle}`,
          description: `Permanently delete application ${appTitle} (${app.name}) and its database`,
          category: 'Applications',
          badge: 'DANGER',
          icon: CP_ICONS.trash,
          keywords: ['delete app', 'remove app', 'delete application', 'drop app', app.name.toLowerCase(), appTitle.toLowerCase()],
          action: () => {
            if (typeof promptDeleteApp === 'function') {
              promptDeleteApp(app.name, appTitle);
            }
          }
        });
      }
    }
  }

  items.push({
    id: 'action-create-app',
    title: 'Create New Application...',
    description: 'Create a new isolated application scope with dedicated database and storage',
    category: 'Applications',
    badge: 'NEW',
    icon: CP_ICONS.plus,
    keywords: ['create app', 'new app', 'new application', 'application', 'tenant'],
    action: () => {
      if (typeof openCreateAppModal === 'function') {
        openCreateAppModal();
      }
    }
  });

  // 3. Actions: Export
  if (state.activeCollection) {
    items.push({
      id: 'action-export-json',
      title: `Export ${state.activeCollection.name} (JSON)`,
      description: `Download ${state.activeCollection.name} records as JSON format`,
      category: 'Actions',
      badge: 'EXPORT',
      icon: CP_ICONS.export,
      keywords: ['export', 'export json', 'download', 'json', 'current collection', state.activeCollection.name],
      action: () => {
        if (typeof exportData === 'function') {
          exportData('json');
        }
      }
    });
    items.push({
      id: 'action-export-csv',
      title: `Export ${state.activeCollection.name} (CSV)`,
      description: `Download ${state.activeCollection.name} records as CSV spreadsheet`,
      category: 'Actions',
      badge: 'EXPORT',
      icon: CP_ICONS.file,
      keywords: ['export', 'export csv', 'download', 'csv', 'current collection', state.activeCollection.name],
      action: () => {
        if (typeof exportData === 'function') {
          exportData('csv');
        }
      }
    });
  } else {
    items.push({
      id: 'action-export',
      title: 'Export Collection Records',
      description: 'Trigger data export (requires active collection)',
      category: 'Actions',
      badge: 'EXPORT',
      icon: CP_ICONS.export,
      keywords: ['export', 'download', 'json', 'csv'],
      action: () => {
        toast('Please select a collection first to export records', 'info');
      }
    });
  }

  // 4. Actions: New Collection
  items.push({
    id: 'action-new-collection',
    title: 'New Collection',
    description: 'Create a new schema from scratch',
    category: 'Actions',
    badge: 'CREATE',
    icon: CP_ICONS.plus,
    keywords: ['new', 'create', 'collection', 'add collection', 'new collection'],
    action: () => {
      if (typeof openNewCollectionModal === 'function') {
        openNewCollectionModal();
      }
    }
  });

  items.push({
    id: 'action-new-webhook',
    title: 'New Webhook',
    description: 'Configure an outbound HTTP webhook on collection events',
    category: 'Actions',
    badge: 'CREATE',
    icon: CP_ICONS.webhooks,
    keywords: ['new webhook', 'create webhook', 'webhook', 'outbound', 'signature'],
    action: () => {
      selectNav('webhooks');
      setTimeout(() => {
        if (typeof openCreateWebhookModal === 'function') openCreateWebhookModal();
      }, 50);
    }
  });

  // 5. Actions: Starter Templates
  items.push({
    id: 'action-templates',
    title: 'Starter Templates',
    description: 'Pre-seeded recipes (E-Commerce, Blog, CRM)',
    category: 'Actions',
    badge: 'RECIPE',
    icon: CP_ICONS.templates,
    keywords: ['templates', 'starter templates', 'ecommerce', 'blog', 'crm', 'recipe'],
    action: () => {
      if (typeof openTemplatesModal === 'function') {
        openTemplatesModal();
      }
    }
  });

  // 6. Actions: Import JSON
  items.push({
    id: 'action-import-json',
    title: 'Import JSON Schema',
    description: 'Generate database schema from JSON sample',
    category: 'Actions',
    badge: 'IMPORT',
    icon: CP_ICONS.import,
    keywords: ['import', 'json', 'schema', 'upload'],
    action: () => {
      if (typeof openImportJsonModal === 'function') {
        openImportJsonModal();
      }
    }
  });

  // 7. Action: New Record (if collection active)
  if (state.activeCollection) {
    items.push({
      id: 'action-new-record',
      title: `Create Record in ${state.activeCollection.name}`,
      description: `Insert a new row into ${state.activeCollection.name}`,
      category: 'Actions',
      badge: 'RECORD',
      icon: CP_ICONS.plus,
      keywords: ['new record', 'create record', 'add record', 'insert', 'row'],
      action: () => {
        if (typeof openNewRecordModal === 'function') {
          openNewRecordModal();
        }
      }
    });
  }

  // 8. Action: OpenAPI Docs
  items.push({
    id: 'action-docs',
    title: 'API Docs (OpenAPI)',
    description: 'Interactive OpenAPI 3.0 Reference & testing sandbox',
    category: 'Documentation',
    badge: 'DOCS',
    icon: CP_ICONS.docs,
    keywords: ['docs', 'openapi', 'swagger', 'api reference'],
    action: () => {
      if (typeof openDocsWithApp === 'function') {
        openDocsWithApp();
      } else {
        const slug = (typeof getActiveAppName === 'function')
          ? getActiveAppName()
          : (state?.activeApp?.name || (typeof state?.activeApp === 'string' ? state.activeApp : 'default'));
        const app = slug && slug !== 'default' ? `?app=${encodeURIComponent(slug)}` : '';
        window.open(`/_/docs${app}`, '_blank');
      }
    }
  });


  // 9. Appearance & Theme
  items.push({
    id: 'theme-system',
    title: 'Theme: System (Auto)',
    description: 'Sync admin appearance with your operating system preference',
    category: 'Appearance',
    badge: 'THEME',
    icon: CP_ICONS.themeSystem,
    keywords: ['theme', 'appearance', 'system', 'auto', 'mode', 'color'],
    action: () => {
      if (typeof setTheme === 'function') setTheme('system');
    }
  });

  items.push({
    id: 'theme-light',
    title: 'Theme: Light Mode',
    description: 'Switch admin portal to clean light appearance',
    category: 'Appearance',
    badge: 'THEME',
    icon: CP_ICONS.themeLight,
    keywords: ['theme', 'appearance', 'light', 'white', 'day', 'mode', 'color'],
    action: () => {
      if (typeof setTheme === 'function') setTheme('light');
    }
  });

  items.push({
    id: 'theme-dark',
    title: 'Theme: Dark Mode',
    description: 'Switch admin portal to dark night appearance',
    category: 'Appearance',
    badge: 'THEME',
    icon: CP_ICONS.themeDark,
    keywords: ['theme', 'appearance', 'dark', 'black', 'night', 'mode', 'color'],
    action: () => {
      if (typeof setTheme === 'function') setTheme('dark');
    }
  });

  return items;
}

function filterCommandPaletteItems(query) {
  const all = getAllCommandPaletteItems();
  const q = (query || '').trim().toLowerCase();
  if (!q) {
    return all;
  }

  const scored = [];
  for (const item of all) {
    let score = 0;
    const titleLower = item.title.toLowerCase();

    if (titleLower === q) {
      score += 100;
    } else if (titleLower.startsWith(q)) {
      score += 70;
    } else if (titleLower.includes(q)) {
      score += 40;
    }

    for (const kw of item.keywords || []) {
      if (kw === q) {
        score = Math.max(score, 90);
      } else if (kw.startsWith(q)) {
        score = Math.max(score, 60);
      } else if (kw.includes(q)) {
        score = Math.max(score, 30);
      }
    }

    if (item.description && item.description.toLowerCase().includes(q)) {
      score = Math.max(score, 20);
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map(s => s.item);
}

function renderCommandPaletteResultsHtml(items, selectedIndex) {
  if (!items || items.length === 0) {
    return `<div class="command-palette-empty">No matching commands or collections found</div>`;
  }

  return items.map((item, idx) => `
    <div 
      class="command-palette-item ${idx === selectedIndex ? 'selected' : ''}" 
      id="command-palette-item-${idx}"
      onclick="executeCommandPaletteItem(${idx})"
      onmouseenter="setCommandPaletteActiveIndex(${idx})"
      data-index="${idx}"
      role="option"
      aria-selected="${idx === selectedIndex ? 'true' : 'false'}"
      tabindex="-1"
    >
      <div class="command-palette-item-left">
        <div class="command-palette-item-icon" aria-hidden="true">${item.icon || CP_ICONS.chevronRight}</div>
        <div class="command-palette-item-text">
          <div class="command-palette-item-title">${escapeHtml(item.title)}</div>
          <div class="command-palette-item-desc">${escapeHtml(item.description)}</div>
        </div>
      </div>
      <div class="command-palette-item-badge">${escapeHtml(item.badge || item.category)}</div>
    </div>
  `).join('');
}

function openCommandPalette() {
  commandPaletteActiveIndex = 0;
  commandPaletteFilteredItems = filterCommandPaletteItems('');
  const root = document.getElementById('command-palette-root');
  if (!root) return;

  root.innerHTML = `
    <div class="command-palette-backdrop" id="command-palette-backdrop" onclick="handleCommandPaletteBackdrop(event)" onkeydown="if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeCommandPalette();}">
      <div class="command-palette-modal" role="dialog" aria-modal="true" aria-label="Command Palette">
        <div class="command-palette-header">
          <svg class="command-palette-search-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input 
            type="text" 
            id="command-palette-input" 
            class="command-palette-input" 
            placeholder="Type a command or jump to... (e.g. users, metrics, export, new)" 
            autocomplete="off" 
            spellcheck="false"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded="${commandPaletteFilteredItems.length > 0 ? 'true' : 'false'}"
            aria-haspopup="listbox"
            aria-controls="command-palette-results"
            ${commandPaletteFilteredItems.length > 0 ? 'aria-activedescendant="command-palette-item-0"' : ''}
            oninput="handleCommandPaletteInput(this.value)"
            onkeydown="handleCommandPaletteKeyDown(event)"
          />
          <span class="command-palette-esc-badge" onclick="closeCommandPalette()" role="button" aria-label="Close command palette">ESC</span>
        </div>
        <div class="command-palette-results" id="command-palette-results" role="listbox" aria-label="Commands and collections">
          ${renderCommandPaletteResultsHtml(commandPaletteFilteredItems, 0)}
        </div>
        <div class="command-palette-footer">
          <div class="command-palette-footer-shortcuts">
            <span><kbd class="palette-kbd">↑</kbd><kbd class="palette-kbd">↓</kbd> navigate</span>
            <span><kbd class="palette-kbd">↵</kbd> select</span>
            <span><kbd class="palette-kbd">esc</kbd> close</span>
          </div>
          <div style="font-size:10px; opacity:0.7;">NodeStack Quick Jump</div>
        </div>
      </div>
    </div>
  `;

  setTimeout(() => {
    const input = document.getElementById('command-palette-input');
    if (input) input.focus();
  }, 20);
}

function closeCommandPalette() {
  const root = document.getElementById('command-palette-root');
  if (root) root.innerHTML = '';
}

function handleCommandPaletteBackdrop(e) {
  if (e.target && e.target.id === 'command-palette-backdrop') {
    closeCommandPalette();
  }
}

function toggleCommandPalette() {
  const root = document.getElementById('command-palette-root');
  if (root && root.innerHTML.trim().length > 0) {
    closeCommandPalette();
  } else {
    openCommandPalette();
  }
}

function handleCommandPaletteInput(val) {
  commandPaletteActiveIndex = 0;
  commandPaletteFilteredItems = filterCommandPaletteItems(val);
  const container = document.getElementById('command-palette-results');
  const input = document.getElementById('command-palette-input');

  if (container) {
    container.innerHTML = renderCommandPaletteResultsHtml(commandPaletteFilteredItems, 0);
  }

  if (input) {
    if (commandPaletteFilteredItems.length > 0) {
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-activedescendant', 'command-palette-item-0');
    } else {
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }
  }
}

function handleCommandPaletteKeyDown(e) {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (commandPaletteFilteredItems.length > 0) {
      commandPaletteActiveIndex = (commandPaletteActiveIndex + 1) % commandPaletteFilteredItems.length;
      updateCommandPaletteActiveItem();
    }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (commandPaletteFilteredItems.length > 0) {
      commandPaletteActiveIndex = (commandPaletteActiveIndex - 1 + commandPaletteFilteredItems.length) % commandPaletteFilteredItems.length;
      updateCommandPaletteActiveItem();
    }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    executeCommandPaletteItem(commandPaletteActiveIndex);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeCommandPalette();
  }
}

function updateCommandPaletteActiveItem() {
  const input = document.getElementById('command-palette-input');
  const items = document.querySelectorAll('.command-palette-item');
  let activeId = null;

  items.forEach((el, idx) => {
    if (idx === commandPaletteActiveIndex) {
      el.classList.add('selected');
      el.setAttribute('aria-selected', 'true');
      activeId = el.id;
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
    } else {
      el.classList.remove('selected');
      el.setAttribute('aria-selected', 'false');
    }
  });

  if (input) {
    if (activeId) {
      input.setAttribute('aria-activedescendant', activeId);
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }
}

function setCommandPaletteActiveIndex(idx) {
  commandPaletteActiveIndex = idx;
  const input = document.getElementById('command-palette-input');
  const items = document.querySelectorAll('.command-palette-item');
  let activeId = null;

  items.forEach((el, i) => {
    if (i === idx) {
      el.classList.add('selected');
      el.setAttribute('aria-selected', 'true');
      activeId = el.id;
    } else {
      el.classList.remove('selected');
      el.setAttribute('aria-selected', 'false');
    }
  });

  if (input) {
    if (activeId) {
      input.setAttribute('aria-activedescendant', activeId);
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }
}

function executeCommandPaletteItem(index) {
  const item = commandPaletteFilteredItems[index];
  if (!item) return;
  closeCommandPalette();
  if (typeof item.action === 'function') {
    item.action();
  }
}

// Expose helpers on window for browser event handlers & tests
if (typeof window !== 'undefined') {
  window.openCommandPalette = openCommandPalette;
  window.closeCommandPalette = closeCommandPalette;
  window.toggleCommandPalette = toggleCommandPalette;
  window.getAllCommandPaletteItems = getAllCommandPaletteItems;
  window.filterCommandPaletteItems = filterCommandPaletteItems;
  window.executeCommandPaletteItem = executeCommandPaletteItem;
  window.handleCommandPaletteInput = handleCommandPaletteInput;
  window.handleCommandPaletteKeyDown = handleCommandPaletteKeyDown;
  window.setCommandPaletteActiveIndex = setCommandPaletteActiveIndex;
}
