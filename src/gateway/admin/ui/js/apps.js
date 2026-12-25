// Multi-Application / MVP Management & App Switcher

async function fetchApps() {
  if (!state.token) {
    updateAppSwitcherUI();
    return;
  }
  try {
    const res = await api('/api/apps');
    state.apps = (res && res.items) ? res.items : [];
    
    // Check if URL specified an app
    const urlAppParam = (typeof window !== 'undefined' && window.location)
      ? new URLSearchParams(window.location.search || '').get('app')
      : null;

    if (urlAppParam && state.apps.some(a => a.name === urlAppParam || a.id === urlAppParam || (urlAppParam === 'default' && a.isDefault))) {
      const matched = state.apps.find(a => a.name === urlAppParam || a.id === urlAppParam || (urlAppParam === 'default' && a.isDefault));
      state.activeApp = matched;
      try {
        localStorage.setItem('nodestack_active_app', JSON.stringify(matched));
      } catch {}
    } else if (!state.activeApp || !state.apps.some(a => a.name === state.activeApp.name || a.id === state.activeApp.id)) {
      const defaultApp = state.apps.find(a => a.isDefault) || state.apps[0] || { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
      state.activeApp = defaultApp;
      try {
        localStorage.setItem('nodestack_active_app', JSON.stringify(defaultApp));
      } catch {}
    } else {
      // Sync latest properties (name, displayName, environment, stats)
      const fresh = state.apps.find(a => a.name === state.activeApp.name || a.id === state.activeApp.id);
      if (fresh) {
        state.activeApp = fresh;
      }
    }

    updateAppSwitcherUI();
  } catch (err) {
    console.warn('[NodeStack] fetchApps error:', err);
    // If apps endpoint fails or active app was not found, fallback to default
    if (!state.activeApp || (err && (err.status === 404 || err.message?.includes('Application ')))) {
      state.activeApp = { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
      try {
        localStorage.setItem('nodestack_active_app', JSON.stringify(state.activeApp));
      } catch {}
    }
    updateAppSwitcherUI();
  }
}

function renderEnvBadgeHtml(env) {
  const isProd = env === 'production';
  if (isProd) {
    return `<span class="badge app-env-pill is-prod" style="font-size: 9.5px; font-weight: 700; padding: 1px 6px; border-radius: 999px; background: rgba(239, 68, 68, 0.14); color: #ef4444; border: 1px solid rgba(239, 68, 68, 0.35);">PROD</span>`;
  }
  return `<span class="badge app-env-pill is-dev" style="font-size: 9.5px; font-weight: 700; padding: 1px 6px; border-radius: 999px; background: var(--bg-subtle, rgba(100,116,139,0.12)); color: var(--text-muted); border: 1px solid var(--border-subtle);">DEV</span>`;
}

function updateAppSwitcherUI() {
  const labelEl = document.getElementById('app-switcher-label');
  const iconEl = document.getElementById('app-switcher-icon');
  const envPillEl = document.getElementById('app-switcher-env-badge');
  const itemsContainer = document.getElementById('app-switcher-items');

  if (labelEl && state.activeApp) {
    labelEl.textContent = state.activeApp.displayName || state.activeApp.name || 'Default App';
  }
  if (iconEl && state.activeApp) {
    iconEl.textContent = state.activeApp.isDefault ? '⚡' : '🚀';
  }
  if (envPillEl) {
    const isProd = state.activeApp?.environment === 'production';
    envPillEl.textContent = isProd ? 'PROD' : 'DEV';
    envPillEl.className = `badge app-switcher-env-pill ${isProd ? 'is-prod' : 'is-dev'}`;
    envPillEl.style.background = isProd ? 'rgba(239, 68, 68, 0.14)' : 'var(--bg-subtle, rgba(100,116,139,0.12))';
    envPillEl.style.color = isProd ? '#ef4444' : 'var(--text-muted)';
    envPillEl.style.border = isProd ? '1px solid rgba(239, 68, 68, 0.35)' : '1px solid var(--border-subtle)';
    envPillEl.title = isProd
      ? 'Production mode: resource names are immutable and mock data generation is disabled'
      : 'Development mode: resource names can be renamed and mock data generation is enabled';
  }

  updateDocsLinks();
  if (typeof updateSidebarAuthBadge === 'function') {
    updateSidebarAuthBadge();
  }

  if (!itemsContainer) return;

  const apps = Array.isArray(state.apps) && state.apps.length > 0
    ? state.apps
    : (state.activeApp ? [state.activeApp] : [{ id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true }]);

  itemsContainer.innerHTML = apps.map(app => {
    const appKey = app.name || app.id;
    const appTitle = app.displayName || app.name || 'Default App';
    const isActive = state.activeApp && (state.activeApp.name === app.name || state.activeApp.id === app.id);
    const isDefault = Boolean(app.isDefault || app.name === 'default');

    return `
      <div 
        class="app-switcher-item ${isActive ? 'active' : ''}" 
        onclick="selectApp('${escapeHtml(appKey)}')"
      >
        <div class="app-switcher-item-left">
          <span>${isDefault ? '⚡' : '🚀'}</span>
          <span class="app-switcher-item-name">${escapeHtml(appTitle)}</span>
          ${renderEnvBadgeHtml(app.environment || 'development')}
          ${isDefault ? '<span class="badge app-switcher-default-badge">default</span>' : ''}
        </div>
        <div class="app-switcher-item-right">
          ${isActive ? '<span class="app-switcher-check">✓</span>' : ''}
          <button 
            type="button" 
            class="btn-edit-app" 
            title="Configure '${escapeHtml(appTitle)}' settings" 
            aria-label="Configure ${escapeHtml(appTitle)} settings"
            data-app-name="${escapeHtml(appKey)}" 
            onclick="event.stopPropagation(); openEditAppModal(this.getAttribute('data-app-name'))"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3"></circle>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
            </svg>
          </button>
          ${!isDefault ? `
            <button 
              type="button" 
              class="btn-delete-app" 
              title="Delete application '${escapeHtml(appTitle)}'" 
              aria-label="Delete application ${escapeHtml(appTitle)}"
              data-app-name="${escapeHtml(appKey)}" data-app-display-name="${escapeHtml(appTitle)}" onclick="event.stopPropagation(); promptDeleteApp(this.getAttribute('data-app-name'), this.getAttribute('data-app-display-name'))"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');
}

function toggleAppSwitcher(e) {
  if (e) e.stopPropagation();
  if (typeof closeUserMenu === 'function') {
    closeUserMenu(false);
  }
  const menu = document.getElementById('app-switcher-menu');
  if (!menu) return;

  const isVisible = menu.style.display === 'block';
  menu.style.display = isVisible ? 'none' : 'block';

  if (!isVisible) {
    if (typeof updateAppSwitcherUI === 'function') {
      updateAppSwitcherUI();
    }
    if (typeof fetchApps === 'function') {
      fetchApps().catch(() => {});
    }
    const closeListener = (evt) => {
      if (!menu.contains(evt.target)) {
        menu.style.display = 'none';
        document.removeEventListener('click', closeListener);
      }
    };
    setTimeout(() => document.addEventListener('click', closeListener), 0);
  }
}

function closeAppSwitcher() {
  const menu = document.getElementById('app-switcher-menu');
  if (menu) menu.style.display = 'none';
}

async function selectApp(nameOrId) {
  const app = (state.apps || []).find(a => a.name === nameOrId || a.id === nameOrId);
  if (!app) return;

  if (
    state.activeApp?.name !== app.name &&
    state.activeNav === 'view-designer' &&
    typeof isViewDesignerDirty === 'function' &&
    isViewDesignerDirty()
  ) {
    closeAppSwitcher();
    if (typeof confirmLeaveViewDesigner === 'function') {
      confirmLeaveViewDesigner(() => selectApp(nameOrId));
      return;
    }
  }

  state.activeApp = app;
  localStorage.setItem('nodestack_active_app', JSON.stringify(app));
  updateAppSwitcherUI();
  closeAppSwitcher();

  if (typeof toast === 'function') {
    toast(`Active App: ${app.displayName || app.name}`, 'info');
  }

  // Refresh active context
  state.collections = [];
  state.activeCollection = null;
  if (typeof webhooksState !== 'undefined') {
    webhooksState.webhooks = [];
    webhooksState.deliveries = [];
  }
  if (typeof apiKeysState !== 'undefined') {
    apiKeysState.keys = [];
    if (typeof updateSidebarApiKeysBadge === 'function') updateSidebarApiKeysBadge([]);
  }
  if (typeof policiesState !== 'undefined') {
    policiesState.resources = [];
    policiesState.catalog = null;
    policiesState.simResult = null;
    policiesState.editingResource = null;
    if (typeof updatePoliciesTabBadge === 'function') updatePoliciesTabBadge();
  }
  if (typeof rolesState !== 'undefined') {
    rolesState.roles = [];
    rolesState.editing = null;
    if (typeof updateRolesTabBadge === 'function') updateRolesTabBadge();
  }
  if (typeof resetIamUsersState === 'function') resetIamUsersState();
  if (typeof closePolicyModal === 'function') closePolicyModal();
  if (typeof closeAccessSimulatorDrawer === 'function') closeAccessSimulatorDrawer();
  if (typeof closeRoleDrawer === 'function') closeRoleDrawer();
  if (typeof closeIamUserDrawer === 'function') closeIamUserDrawer();
  if (typeof closeUserAccessDrawer === 'function') closeUserAccessDrawer();
  if (typeof authState !== 'undefined' && authState.subTab === 'roles' && (app.authMode || 'local') === 'external_oidc') {
    authState.subTab = 'identity';
  }
  if (typeof cronState !== 'undefined') {
    cronState.schedules = [];
    cronState.runs = [];
    cronState.functionsList = [];
    cronState.flowsList = [];
    cronState.stats = { totalSchedules: 0, activeSchedules: 0, successfulRuns: 0, failedRuns: 0, skippedRuns: 0, byTarget: { function: 0, flow: 0, backup: 0 } };
  }
  if (typeof closeScheduleDrawer === 'function') {
    closeScheduleDrawer();
  }
  const wasLiveTail = typeof cwLogState !== 'undefined' ? Boolean(cwLogState.liveTail) : false;
  if (typeof stopLiveTail === 'function') {
    stopLiveTail();
  }
  if (typeof closeLogRetentionModal === 'function') {
    closeLogRetentionModal();
  }
  if (typeof cwLogState !== 'undefined') {
    cwLogState.page = 1;
    cwLogState.totalItems = 0;
    cwLogState.totalPages = 1;
    cwLogState.stream = 'all';
    cwLogState.traceId = '';
    cwLogState.items = [];
    cwLogState.groups = [];
    cwLogState.histogram = [];
    if (cwLogState.expandedIds && typeof cwLogState.expandedIds.clear === 'function') {
      cwLogState.expandedIds.clear();
    }
  }
  if (typeof auditState !== 'undefined') {
    auditState.page = 1;
    auditState.collection = '';
    auditState.totalItems = 0;
    auditState.totalPages = 1;
  }

  try {
    if (typeof loadCollections === 'function') {
      await loadCollections();
    }
    if (typeof fetchBackupOverview === 'function') {
      await fetchBackupOverview();
    }
    if (typeof fetchDatabaseStatus === 'function') {
      await fetchDatabaseStatus(true);
    }
    if (typeof onViewDesignerAppSwitched === 'function') {
      onViewDesignerAppSwitched();
    }
    if (typeof loadWebhookStats === 'function') {
      await loadWebhookStats();
    }
    if (typeof loadWebhooksList === 'function' && state.activeNav === 'webhooks') {
      await loadWebhooksList();
    }
    if (typeof loadFunctionStats === 'function') {
      await loadFunctionStats();
    }
    if (typeof loadFunctionsList === 'function' && state.activeNav === 'functions') {
      await loadFunctionsList();
    }
    if (typeof loadFlows === 'function') {
      await loadFlows();
    }
    if (typeof renderFlowsView === 'function' && state.activeNav === 'flows') {
      renderFlowsView();
    }
    if (typeof loadQueueStats === 'function') {
      await loadQueueStats();
    }
    if (typeof renderQueuesView === 'function' && state.activeNav === 'queues') {
      renderQueuesView();
    }
    if (typeof loadApiKeys === 'function') {
      await loadApiKeys();
    }
    if (typeof loadCronStats === 'function') {
      await loadCronStats();
    }
    if (typeof loadCronData === 'function' && state.activeNav === 'schedules') {
      await loadCronData();
    }

    // Refresh plugin catalog and nav items for the switched app
    try {
      if (typeof api === 'function') {
        const pluginData = await api('/api/plugins');
        if (pluginData) {
          state.pluginNavItems = pluginData.navItems || [];
          state.pluginCatalog = pluginData.catalog || [];
          if (typeof renderPluginNavItems === 'function') renderPluginNavItems();
        }
      }
    } catch {}

    if (state.activeNav === 'home' && typeof renderHomeView === 'function') {
      renderHomeView();
    } else if (state.activeNav === 'schedules' && typeof renderSchedulesView === 'function') {
      renderSchedulesView();
    } else if (state.activeNav === 'backups' && typeof loadBackupsTabData === 'function') {
      loadBackupsTabData();
    } else if (state.activeNav === 'database' && typeof renderDatabaseView === 'function') {
      renderDatabaseView();
    } else if (state.activeNav === 'webhooks' && typeof renderWebhooksView === 'function') {
      renderWebhooksView();
    } else if (state.activeNav === 'functions' && typeof renderFunctionsView === 'function') {
      renderFunctionsView();
    } else if (state.activeNav === 'collection' && typeof renderCollectionsHubView === 'function') {
      renderCollectionsHubView();
    } else if (state.activeNav === 'logs') {
      if (typeof renderLogsView === 'function') renderLogsView();
      if (typeof loadLogsSubTab === 'function') {
        await loadLogsSubTab();
      } else if (typeof loadLogs === 'function') {
        await loadLogs();
      }
      if (wasLiveTail && (!auditState || auditState.subTab === 'traffic') && typeof startLiveTail === 'function') {
        startLiveTail();
      }
    } else if (state.activeNav === 'auth') {
      if (typeof renderAuthView === 'function') renderAuthView();
      if (typeof updateBreadcrumbs === 'function') updateBreadcrumbs();
      const currentAuthSubTab = (typeof authState !== 'undefined' && authState.subTab) || 'identity';
      const authLoadTasks = [];
      if (currentAuthSubTab === 'users' && typeof loadIamUsers === 'function') {
        authLoadTasks.push(loadIamUsers());
      } else if (currentAuthSubTab === 'api-keys' && typeof loadApiKeys === 'function') {
        authLoadTasks.push(loadApiKeys());
      } else if (currentAuthSubTab === 'policies' && typeof loadPolicies === 'function') {
        authLoadTasks.push(loadPolicies());
      } else if (currentAuthSubTab === 'roles' && (app.authMode || 'local') !== 'external_oidc' && typeof loadRoles === 'function') {
        authLoadTasks.push(loadRoles());
      }
      if (typeof refreshAuthTabCounts === 'function') {
        authLoadTasks.push(refreshAuthTabCounts({ skipSubTab: currentAuthSubTab }));
      }
      await Promise.all(authLoadTasks);
    } else if (state.activeNav === 'plugins' && typeof renderPluginsHubView === 'function') {
      renderPluginsHubView();
    } else if (state.pluginNavItems && state.pluginNavItems.some(i => i.id === state.activeNav)) {
      const pluginItem = state.pluginNavItems.find(i => i.id === state.activeNav);
      if (pluginItem && typeof renderPluginView === 'function') {
        renderPluginView(pluginItem);
      }
    }
    updateDocsLinks(app.name);
    if (typeof window !== 'undefined' && window.location) {
      updateUrl(window.location.pathname, true);
    }
  } catch (err) {
    if (typeof toast === 'function') {
      toast(`Failed to switch application: ${err.message}`, 'error');
    }
  }
}

function getActiveAppName() {
  if (typeof state === 'undefined' || !state.activeApp) return 'default';
  if (typeof state.activeApp === 'string') return state.activeApp;
  return state.activeApp.name || state.activeApp.id || 'default';
}
window.getActiveAppName = getActiveAppName;

function isActiveAppProduction() {
  return Boolean(typeof state !== 'undefined' && state?.activeApp?.environment === 'production');
}
window.isActiveAppProduction = isActiveAppProduction;

function previewAppName(raw) {
  const input = String(raw || '').trim();
  if (!input) return '';
  const normalized = input
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  let key = normalized;
  if (!key) {
    key = 'app';
  } else if (!/^[a-z]/.test(key)) {
    key = `app-${key}`;
  }
  return key.slice(0, 63).replace(/-+$/g, '') || 'app';
}

function updateDocsLinks(appName) {
  const name = (typeof appName === 'string' && appName)
    ? appName
    : getActiveAppName();
  const docsUrl = name && name !== 'default' ? `/_/docs?app=${encodeURIComponent(name)}` : '/_/docs';
  const navDocs = document.getElementById('nav-docs');
  if (navDocs) navDocs.href = docsUrl;
  const pluginDocs = document.getElementById('plugin-docs-link');
  if (pluginDocs) pluginDocs.href = docsUrl;
}
window.updateDocsLinks = updateDocsLinks;

function openDocsWithApp(e) {
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
  const name = getActiveAppName();
  const url = name && name !== 'default' ? `/_/docs?app=${encodeURIComponent(name)}` : '/_/docs';
  window.open(url, '_blank');
}
window.openDocsWithApp = openDocsWithApp;

function openCreateAppModal() {
  closeAppSwitcher();
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;

  modalRoot.innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeCreateAppModal()">
      <div class="modal" style="max-width: 520px;">
        <div class="modal-header">
          <h2 class="modal-title">Create New App</h2>
          <button type="button" class="btn btn-secondary btn-sm" onclick="closeCreateAppModal()">✕</button>
        </div>
        <form onsubmit="handleCreateAppSubmit(event)" style="display: flex; flex-direction: column; flex: 1; min-height: 0; margin: 0;">
          <div class="modal-body">
            <div class="form-group">
              <label class="form-label" for="new-app-display-name">Display Name *</label>
              <input 
                type="text" 
                id="new-app-display-name" 
                class="form-input" 
                placeholder="e.g. SaaS CRM Launchpad" 
                required 
                oninput="handleAppDisplayNameInput(this.value)"
              />
            </div>

            <div class="form-group">
              <label class="form-label" for="new-app-name">Name <span style="font-weight: 400; color: var(--text-muted);">(URL &amp; API identifier, optional)</span></label>
              <input 
                type="text" 
                id="new-app-name" 
                class="form-input" 
                placeholder="e.g. saas-crm" 
                data-edited=""
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                oninput="this.dataset.edited = this.value.trim() ? '1' : '';"
                style="font-family: var(--font-mono, monospace);"
              />
              <div style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">DNS-safe (lowercase letters, digits, hyphens only — no underscores). Immutable once created.</div>
            </div>

            <div class="form-group">
              <label class="form-label" for="new-app-environment">Environment</label>
              <select id="new-app-environment" class="form-select">
                <option value="development" selected>Development</option>
                <option value="production">Production</option>
              </select>
            </div>

            <div class="form-group">
              <label class="form-label" for="new-app-desc">Description (Optional)</label>
              <textarea 
                id="new-app-desc" 
                class="form-textarea" 
                rows="2" 
                placeholder="Brief description of this app..." 
                style="min-height: 64px; font-family: inherit;"
              ></textarea>
            </div>

            <div class="form-group" style="margin-bottom: 0.5rem;">
              <label class="form-label" for="new-app-template">Starter Template (Optional)</label>
              <select 
                id="new-app-template" 
                class="form-select"
              >
                <option value="">Blank / Clean (Unified IAM Users ready)</option>
                <option value="ecommerce">E-Commerce (categories, products, orders, reviews, favorites, cart)</option>
                <option value="crm">CRM (contacts, deals, companies, activities)</option>
                <option value="blog">Blog / Editorial (articles, authors, tags, comments)</option>
              </select>
            </div>

            <div style="font-size: 11.5px; color: var(--text-muted); margin-top: 0.25rem;">
              New apps default to Local authentication. You can enable External OIDC or Hybrid mode anytime under <strong>IAM</strong>.
            </div>
          </div>

          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" onclick="closeCreateAppModal()">Cancel</button>
            <button type="submit" class="btn btn-primary" id="btn-submit-create-app">Create App</button>
          </div>
        </form>
      </div>
    </div>
  `;

  setTimeout(() => {
    document.getElementById('new-app-display-name')?.focus();
  }, 50);
}

function handleAppDisplayNameInput(val) {
  const nameInput = document.getElementById('new-app-name');
  if (nameInput && !nameInput.dataset.edited) {
    const preview = previewAppName(val);
    nameInput.placeholder = preview ? `Auto: ${preview}` : 'e.g. saas-crm';
  }
}

function closeCreateAppModal() {
  const modalRoot = document.getElementById('modal-root');
  if (modalRoot) modalRoot.innerHTML = '';
}

async function handleCreateAppSubmit(event) {
  event.preventDefault();
  const displayName = document.getElementById('new-app-display-name')?.value?.trim();
  const nameInput = document.getElementById('new-app-name');
  const name = nameInput && nameInput.dataset.edited === '1' && nameInput.value.trim()
    ? nameInput.value.trim()
    : undefined;
  const environment = document.getElementById('new-app-environment')?.value || 'development';
  const description = document.getElementById('new-app-desc')?.value?.trim();
  const template = document.getElementById('new-app-template')?.value?.trim();
  const submitBtn = document.getElementById('btn-submit-create-app');

  if (!displayName && !name) return;

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating...';
  }

  try {
    const created = await api('/api/apps', {
      method: 'POST',
      body: JSON.stringify({
        displayName,
        ...(name ? { name } : {}),
        environment,
        description,
        template,
      }),
    });

    closeCreateAppModal();
    if (typeof toast === 'function') {
      toast(`Application '${created.displayName || created.name}' created!`, 'success');
    }

    await fetchApps();
    await selectApp(created.name || created.id);
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to create application: ' + err.message, 'error');
    }
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Create App';
    }
  }
}

async function openAppAuthenticationFromModal(nameOrId) {
  closeEditAppModal();
  if (nameOrId && (!state.activeApp || (state.activeApp.name !== nameOrId && state.activeApp.id !== nameOrId))) {
    await selectApp(nameOrId);
  }
  if (typeof authState !== 'undefined') {
    authState.subTab = 'identity';
  }
  if (typeof selectNav === 'function') {
    await selectNav('auth');
  }
}

function handleEditAppEnvironmentChange(originalEnv, nextEnv) {
  const warnBox = document.getElementById('edit-app-downgrade-confirm-box');
  const confirmCheck = document.getElementById('edit-app-downgrade-confirm');
  if (!warnBox) return;
  const isDowngrade = originalEnv === 'production' && nextEnv === 'development';
  warnBox.style.display = isDowngrade ? 'block' : 'none';
  if (confirmCheck) {
    confirmCheck.required = isDowngrade;
    if (!isDowngrade) confirmCheck.checked = false;
  }
}
window.handleEditAppEnvironmentChange = handleEditAppEnvironmentChange;

function openEditAppModal(nameOrId) {
  closeAppSwitcher();
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;

  const targetName = nameOrId || getActiveAppName();
  const app =
    (Array.isArray(state.apps) ? state.apps.find((a) => a.name === targetName || a.id === targetName) : null) ||
    (state.activeApp && (state.activeApp.name === targetName || state.activeApp.id === targetName) ? state.activeApp : null);

  if (!app) {
    if (typeof toast === 'function') {
      toast(`Application '${targetName}' not found`, 'error');
    }
    return;
  }

  const targetKey = app.name || app.id || targetName;
  const currentEnv = app.environment === 'production' ? 'production' : 'development';

  modalRoot.innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeEditAppModal()">
      <div class="modal" style="max-width: 520px;">
        <div class="modal-header">
          <div style="display: flex; align-items: center; gap: 8px;">
            <h2 class="modal-title">App Settings</h2>
            <span class="badge" style="font-family: var(--font-mono, monospace); font-size: 11px;">${escapeHtml(app.name)}</span>
            ${renderEnvBadgeHtml(currentEnv)}
          </div>
          <button type="button" class="btn btn-secondary btn-sm" onclick="closeEditAppModal()">✕</button>
        </div>
        <form id="edit-app-form" style="display: flex; flex-direction: column; flex: 1; min-height: 0; margin: 0;">
          <div class="modal-body">
            <div class="form-group">
              <label class="form-label" for="edit-app-display-name">Display Name *</label>
              <input
                type="text"
                id="edit-app-display-name"
                class="form-input"
                value="${escapeHtml(app.displayName || app.name || '')}"
                required
              />
            </div>

            <div class="form-group">
              <label class="form-label" for="edit-app-name-readonly">Name <span style="font-weight: 400; color: var(--text-muted);">(immutable URL &amp; API identifier)</span></label>
              <input
                type="text"
                id="edit-app-name-readonly"
                class="form-input"
                value="${escapeHtml(app.name || '')}"
                disabled
                style="font-family: var(--font-mono, monospace); opacity: 0.72;"
              />
            </div>

            <div class="form-group">
              <label class="form-label" for="edit-app-environment">Environment <span style="font-weight: 400; color: var(--text-muted);">(Super-Admin only)</span></label>
              <select
                id="edit-app-environment"
                class="form-select"
                data-original-env="${escapeHtml(currentEnv)}"
                onchange="handleEditAppEnvironmentChange(this.dataset.originalEnv, this.value)"
              >
                <option value="development" ${currentEnv === 'development' ? 'selected' : ''}>Development</option>
                <option value="production" ${currentEnv === 'production' ? 'selected' : ''}>Production</option>
              </select>
              <div style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">
                Production mode locks canonical resource <code>name</code> renames (Collections, Functions, Flows, Crons) to prevent breaking API URLs and external OIDC scopes, and disables mock data generation.
              </div>
              <div id="edit-app-downgrade-confirm-box" style="display: none; margin-top: 8px; padding: 10px 12px; border-radius: 6px; border: 1px solid rgba(239, 68, 68, 0.35); background: rgba(239, 68, 68, 0.08); font-size: 12px;">
                <div style="font-weight: 600; color: #ef4444; margin-bottom: 6px;">Confirm switch from Production to Development</div>
                <label style="display: flex; align-items: flex-start; gap: 8px; cursor: pointer; font-size: 11.5px; color: var(--text-main);">
                  <input type="checkbox" id="edit-app-downgrade-confirm" style="margin-top: 2px;" />
                  <span>I understand this unlocks resource identifier renames and mock data generation for <strong>${escapeHtml(app.name)}</strong>.</span>
                </label>
              </div>
            </div>

            <div class="form-group">
              <label class="form-label" for="edit-app-desc">Description</label>
              <textarea
                id="edit-app-desc"
                class="form-textarea"
                rows="2"
                placeholder="Brief description of this app..."
                style="min-height: 60px; font-family: inherit;"
              >${escapeHtml(app.description || '')}</textarea>
            </div>

            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border-subtle); background: var(--bg-card-hover); font-size: 12px;">
              <div>
                <div style="font-weight: 600; color: var(--text-heading);">Authentication &amp; OIDC</div>
                <div style="font-size: 11px; color: var(--text-muted);">Current mode: <strong>${escapeHtml(app.authMode || 'local')}</strong></div>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" data-app-name="${escapeHtml(targetKey)}" onclick="openAppAuthenticationFromModal(this.getAttribute('data-app-name'))">
                Open IAM →
              </button>
            </div>
          </div>

          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" onclick="closeEditAppModal()">Cancel</button>
            <button type="submit" class="btn btn-primary" id="btn-submit-edit-app">Save Changes</button>
          </div>
        </form>
      </div>
    </div>
  `;

  const form = document.getElementById('edit-app-form');
  if (form) {
    form.addEventListener('submit', (evt) => handleEditAppSubmit(evt, targetKey));
  }

  setTimeout(() => {
    document.getElementById('edit-app-display-name')?.focus();
  }, 50);
}

function closeEditAppModal() {
  const modalRoot = document.getElementById('modal-root');
  if (modalRoot) modalRoot.innerHTML = '';
}

async function handleEditAppSubmit(event, nameOrId) {
  event.preventDefault();
  const displayNameInput = document.getElementById('edit-app-display-name');
  const envSelect = document.getElementById('edit-app-environment');
  const downgradeConfirm = document.getElementById('edit-app-downgrade-confirm');
  const descInput = document.getElementById('edit-app-desc');
  const submitBtn = document.getElementById('btn-submit-edit-app');

  const displayName = displayNameInput?.value?.trim();
  const environment = envSelect?.value || 'development';
  const originalEnv = envSelect?.dataset?.originalEnv || 'development';
  const description = descInput?.value?.trim() || '';

  if (!displayName) {
    displayNameInput?.focus();
    return;
  }

  if (originalEnv === 'production' && environment === 'development' && downgradeConfirm && !downgradeConfirm.checked) {
    if (typeof toast === 'function') {
      toast('Please confirm switching from Production to Development.', 'warning');
    }
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Saving...';
  }

  try {
    const updated = await api('/api/apps/' + encodeURIComponent(nameOrId), {
      method: 'PATCH',
      body: JSON.stringify({ displayName, environment, description }),
    });

    closeEditAppModal();
    if (typeof toast === 'function') {
      toast(`Saved settings for '${updated?.displayName || displayName}'`, 'success');
    }

    if (state.activeApp && (state.activeApp.name === nameOrId || state.activeApp.id === nameOrId) && updated) {
      state.activeApp = updated;
      try {
        localStorage.setItem('nodestack_active_app', JSON.stringify(updated));
      } catch {}
    }

    await fetchApps();
    updateAppSwitcherUI();
    if (state.activeNav === 'collection') {
      if (state.collectionTab === 'schema' && typeof renderSchemaView === 'function') {
        renderSchemaView();
      } else if (typeof renderRecordsView === 'function') {
        renderRecordsView();
      }
    } else if (state.activeNav === 'view-designer' && typeof renderViewDesigner === 'function') {
      renderViewDesigner();
    } else if (state.activeNav === 'functions' && typeof functionsState !== 'undefined' && functionsState?.currentView === 'editor' && functionsState?.activeFunctionForEdit && typeof renderFunctionEditorView === 'function') {
      renderFunctionEditorView(functionsState.activeFunctionForEdit);
    } else if (state.activeNav === 'flows' && typeof flowsState !== 'undefined' && flowsState?.currentView === 'designer' && typeof designerState !== 'undefined' && designerState?.activeFlow && typeof renderFlowDesignerWorkbench === 'function') {
      renderFlowDesignerWorkbench(designerState.activeFlow);
    } else if (state.activeNav === 'schedules' && typeof cronState !== 'undefined' && cronState?.activeScheduleForEdit && typeof renderScheduleDrawer === 'function') {
      renderScheduleDrawer();
    }
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to update application: ' + (err.message || String(err)), 'error');
    }
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Save Changes';
    }
  }
}

function promptDeleteApp(name, displayName) {
  closeAppSwitcher();
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;
  const label = displayName || name;

  modalRoot.innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeDeleteAppModal()">
      <div class="modal" style="max-width: 440px;">
        <div class="modal-header" style="border-bottom-color: rgba(239, 68, 68, 0.2);">
          <div style="display: flex; align-items: center; gap: 0.5rem;">
            <span style="font-size: 18px;">⚠️</span>
            <h2 class="modal-title" style="color: #ef4444; font-size: 16px;">Delete Application</h2>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" onclick="closeDeleteAppModal()">✕</button>
        </div>
        <div class="modal-body" style="padding: 1.25rem; display: flex; flex-direction: column; gap: 1rem;">
          <p style="font-size: 13px; color: var(--text-main); line-height: 1.5; margin: 0;">
            Are you sure you want to permanently delete application <strong style="color: var(--text-heading); font-family: var(--font-mono);">${escapeHtml(label)}</strong> (<code style="font-size: 12px; color: var(--accent-primary);">${escapeHtml(name)}</code>)?
          </p>
          <div style="background: var(--accent-danger-subtle); border: 1px solid var(--accent-danger); border-radius: 6px; padding: 0.75rem; font-size: 12px; color: var(--text-main); line-height: 1.45;">
            <strong style="color: var(--accent-danger);">Warning:</strong> This will permanently delete its SQLite database, files in storage, and schema collections. This action cannot be undone.
          </div>
        </div>
        <div class="modal-footer" style="padding: 0.75rem 1.25rem;">
          <button type="button" class="btn btn-secondary" onclick="closeDeleteAppModal()">Cancel</button>
          <button type="button" class="btn btn-danger" id="btn-confirm-delete-app">
            Delete Application
          </button>
        </div>
      </div>
    </div>
  `;

  const confirmBtn = document.getElementById('btn-confirm-delete-app');
  if (confirmBtn) {
    confirmBtn.addEventListener('click', () => submitDeleteApp(name, label));
  }

  setTimeout(() => {
    document.getElementById('btn-confirm-delete-app')?.focus();
  }, 50);
}

function closeDeleteAppModal() {
  const modalRoot = document.getElementById('modal-root');
  if (modalRoot) modalRoot.innerHTML = '';
}

async function submitDeleteApp(name, displayName) {
  const btn = document.getElementById('btn-confirm-delete-app');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `
      <div style="width:12px; height:12px; border:2px solid #ffffff; border-top-color:transparent; border-radius:50%; animation:spin 0.6s linear infinite; display:inline-block; margin-right:4px;"></div>
      <span>Deleting...</span>
    `;
  }

  try {
    await api('/api/apps/' + encodeURIComponent(name), {
      method: 'DELETE',
    });

    closeDeleteAppModal();
    if (typeof toast === 'function') {
      toast(`Application '${displayName || name}' deleted successfully`, 'success');
    }

    const isActiveDeleted = state.activeApp && (state.activeApp.name === name || state.activeApp.id === name);

    await fetchApps();

    if (isActiveDeleted) {
      const defaultApp = (state.apps && state.apps.find(a => a.isDefault || a.name === 'default')) || { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
      state.activeApp = defaultApp;
      try {
        localStorage.setItem('nodestack_active_app', JSON.stringify(defaultApp));
      } catch {}
      await selectApp(defaultApp.name || defaultApp.id);
    }
  } catch (err) {
    if (typeof toast === 'function') {
      toast(`Failed to delete application: ${err.message || String(err)}`, 'error');
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Delete Application';
    }
  }
}

window.openCreateAppModal = openCreateAppModal;
window.closeCreateAppModal = closeCreateAppModal;
window.handleCreateAppSubmit = handleCreateAppSubmit;
window.openEditAppModal = openEditAppModal;
window.closeEditAppModal = closeEditAppModal;
window.handleEditAppSubmit = handleEditAppSubmit;
window.openAppAuthenticationFromModal = openAppAuthenticationFromModal;
window.promptDeleteApp = promptDeleteApp;
window.closeDeleteAppModal = closeDeleteAppModal;
window.submitDeleteApp = submitDeleteApp;

