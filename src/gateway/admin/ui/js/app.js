// Application Navigation & Lifecycle

// URL Routing, Deep Linking & History API

function getAppQueryParam() {
  if (typeof window === 'undefined' || !window.location) return '';
  const searchParams = new URLSearchParams(window.location.search);
  const activeName = typeof getActiveAppName === 'function' ? getActiveAppName() : 'default';
  if (activeName && activeName !== 'default') {
    searchParams.set('app', activeName);
  } else {
    searchParams.delete('app');
  }
  const q = searchParams.toString();
  return q ? `?${q}` : '';
}

function updateUrl(targetPath, replace = false) {
  if (typeof window === 'undefined' || !window.history || !window.location) return;
  const targetUrl = targetPath + getAppQueryParam();
  const currentUrl = window.location.pathname + window.location.search;
  if (currentUrl === targetUrl) return;

  if (replace) {
    window.history.replaceState({ path: targetPath }, '', targetUrl);
  } else {
    window.history.pushState({ path: targetPath }, '', targetUrl);
  }
}

async function parseUrlAndNavigate(initial = false) {
  if (typeof window === 'undefined' || !window.location) return;

  // Resolve and synchronize active application from URL query parameter (?app=<nameOrId>)
  const searchParams = new URLSearchParams(window.location.search || '');
  const requestedAppName = searchParams.get('app');

  if (requestedAppName) {
    let targetApp = (state.apps || []).find(a => a.name === requestedAppName || a.id === requestedAppName || (requestedAppName === 'default' && a.isDefault));
    if (!targetApp) {
      try {
        await fetchApps();
        targetApp = (state.apps || []).find(a => a.name === requestedAppName || a.id === requestedAppName || (requestedAppName === 'default' && a.isDefault));
      } catch (_) {}
    }
    const currentName = typeof getActiveAppName === 'function' ? getActiveAppName() : 'default';
    if (targetApp && currentName !== targetApp.name) {
      state.activeApp = targetApp;
      try {
        localStorage.setItem('nodestack_active_app', JSON.stringify(targetApp));
      } catch (_) {}
      updateAppSwitcherUI();
      updateDocsLinks(targetApp.name);
      try {
        await loadCollections();
      } catch (_) {}
      if (typeof loadCronStats === 'function') {
        try { await loadCronStats(); } catch (_) {}
      }
    }
  } else if (!initial && state.activeApp && state.activeApp.name !== 'default') {
    // Navigating back/forward (popstate) to a route without ?app= query parameter; restore default app
    const defaultApp = (state.apps || []).find(a => a.isDefault || a.name === 'default') || { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
    if (state.activeApp.name !== defaultApp.name) {
      state.activeApp = defaultApp;
      try {
        localStorage.setItem('nodestack_active_app', JSON.stringify(defaultApp));
      } catch (_) {}
      updateAppSwitcherUI();
      updateDocsLinks(defaultApp.name);
      try {
        await loadCollections();
      } catch (_) {}
      if (typeof loadCronStats === 'function') {
        try { await loadCronStats(); } catch (_) {}
      }
    }
  }

  const pathname = window.location.pathname || '/';

  // Normalise route:
  // e.g. '/_/' -> ''
  // '/_/collections' -> 'collections'
  // '/_/collections/users/schema' -> 'collections/users/schema'
  let route = pathname;
  if (route.startsWith('/_')) {
    route = route.slice(2);
  }
  if (route.startsWith('/')) {
    route = route.slice(1);
  }
  if (route.endsWith('/')) {
    route = route.slice(0, -1);
  }

  const parts = route ? route.split('/').map(p => decodeURIComponent(p)) : [];

  if (parts.length === 0 || parts[0] === 'home') {
    await selectNav('home', false);
    return;
  }

  const root = parts[0];

  if (root === 'collections') {
    if (parts.length === 1) {
      await selectNav('collections', false);
    } else {
      const colName = parts[1];
      const tab = (parts[2] === 'schema') ? 'schema' : 'records';
      const allCols = Array.isArray(state.collections)
        ? state.collections
        : (state.collections && Array.isArray(state.collections.items) ? state.collections.items : []);
      const colExists = allCols.some(c => c.name === colName);
      if (colExists) {
        await selectCollection(colName, false, tab);
      } else {
        await selectNav('collections', false);
      }
    }
  } else if (root === 'functions') {
    if (typeof functionsState !== 'undefined') {
      functionsState.subTab = (parts[1] === 'logs') ? 'logs' : 'functions';
      if (parts.length < 2 || parts[1] === 'logs') {
        functionsState.currentView = 'list';
        functionsState.activeFunctionForEdit = null;
      }
    }
    await selectNav('functions', false);
    if (parts.length >= 2 && parts[1] && parts[1] !== 'logs') {
      if (typeof openFunctionEditor === 'function') {
        await openFunctionEditor(parts[1], false);
      }
    } else if (parts[1] === 'logs') {
      if (typeof switchFunctionsTab === 'function') switchFunctionsTab('logs', false);
    } else {
      if (typeof switchFunctionsTab === 'function') switchFunctionsTab('functions', false);
    }
  } else if (root === 'flows') {
    if (typeof flowsState !== 'undefined') {
      flowsState.subTab = (parts[1] === 'executions') ? 'executions' : 'flows';
      if (parts.length < 2 || parts[1] === 'executions') {
        flowsState.currentView = 'list';
        flowsState.activeFlowForEdit = null;
        if (typeof designerState !== 'undefined') {
          designerState.activeFlow = null;
          designerState.latestExecution = null;
          designerState.isTestDrawerOpen = false;
        }
      }
    }
    await selectNav('flows', false);
    if (parts.length >= 2 && parts[1]) {
      if (parts[1] === 'executions') {
        if (typeof switchFlowsTab === 'function') switchFlowsTab('executions', false);
      } else {
        if (typeof openFlowDesigner === 'function') await openFlowDesigner(parts[1], false, false);
      }
    } else {
      if (typeof closeFlowDesigner === 'function' && typeof flowsState !== 'undefined' && flowsState.currentView === 'designer') {
        closeFlowDesigner(false);
      } else if (typeof switchFlowsTab === 'function') {
        switchFlowsTab('flows', false);
      }
    }
  } else if (root === 'queues') {
    const isMessages = parts[1] === 'messages' || parts[1] === 'jobs';
    if (typeof queuesState !== 'undefined') {
      queuesState.subTab = isMessages ? 'messages' : 'queues';
    }
    await selectNav('queues', false);
    if (isMessages) {
      if (typeof switchQueuesTab === 'function') switchQueuesTab('messages', false);
    } else {
      if (typeof switchQueuesTab === 'function') switchQueuesTab('queues', false);
    }
  } else if (root === 'schedules') {
    const isHistory = parts[1] === 'history' || parts[1] === 'runs';
    if (typeof cronState !== 'undefined') {
      cronState.subTab = isHistory ? 'history' : 'schedules';
    }
    await selectNav('schedules', false);
    if (isHistory) {
      if (typeof switchCronTab === 'function') switchCronTab('history', false);
    } else {
      if (typeof switchCronTab === 'function') switchCronTab('schedules', false);
    }
  } else if (root === 'webhooks') {
    if (typeof webhooksState !== 'undefined') {
      webhooksState.subTab = (parts[1] === 'deliveries') ? 'deliveries' : 'webhooks';
    }
    await selectNav('webhooks', false);
    if (parts[1] === 'deliveries') {
      if (typeof switchWebhooksTab === 'function') switchWebhooksTab('deliveries', false);
    } else {
      if (typeof switchWebhooksTab === 'function') switchWebhooksTab('webhooks', false);
    }
  } else if (root === 'plugins') {
    if (parts.length >= 2 && state.pluginNavItems && state.pluginNavItems.some(p => p.id === parts[1])) {
      await selectNav(parts[1], false);
    } else {
      await selectNav('plugins', false);
    }
  } else if (root === 'analytics') {
    if (typeof auditState !== 'undefined') {
      auditState.subTab = 'metrics';
    }
    await selectNav('logs', false);
    if (typeof switchLogsSubTab === 'function') switchLogsSubTab('metrics', false);
    updateUrl('/_/logs/metrics', true);
  } else if (root === 'auth') {
    if (typeof authState !== 'undefined') {
      authState.subTab =
        parts[1] === 'users'
          ? 'users'
          : parts[1] === 'api-keys'
            ? 'api-keys'
            : parts[1] === 'policies'
              ? 'policies'
              : parts[1] === 'roles'
                ? 'roles'
                : 'identity';
    }
    await selectNav('auth', false);
  } else if (root === 'api-keys') {
    if (typeof authState !== 'undefined') {
      authState.subTab = 'api-keys';
    }
    await selectNav('auth', false);
    updateUrl('/_/auth/api-keys', true);
  } else if (root === 'backups') {
    await selectNav('backups', false);
  } else if (root === 'logs') {
    const subTab = (parts[1] === 'audit') ? 'audit' : (parts[1] === 'metrics' ? 'metrics' : 'traffic');
    if (typeof auditState !== 'undefined') {
      auditState.subTab = subTab;
    }
    await selectNav('logs', false);
    if (typeof switchLogsSubTab === 'function') switchLogsSubTab(subTab, false);
  } else if (root === 'admins') {
    await selectNav('admins', false);
  } else if (root === 'config') {
    if (typeof backupUiState !== 'undefined') {
      backupUiState.hostSubTab =
        parts[1] === 'topology'
          ? 'topology'
          : parts[1] === 'schedules'
            ? 'schedules'
            : parts[1] === 'storage' || parts[1] === 's3'
              ? 'config'
              : 'host';
    }
    await selectNav('config', false);
  } else if (root === "database") {
    await selectNav("database", false);
  } else if (state.pluginNavItems && state.pluginNavItems.some(p => p.id === root)) {
    await selectNav(root, false);
  } else {
    await selectNav('home', false);
  }
}

let isRouterInitialized = false;

function initRouter() {
  if (typeof window === 'undefined' || isRouterInitialized) return;
  isRouterInitialized = true;

  window.addEventListener('popstate', async () => {
    // Gracefully dismiss open modals, drawers, or command palette on Back/Forward navigation
    if (typeof closeModal === 'function') closeModal();
    if (typeof closeRecordDrawer === 'function') closeRecordDrawer();
    if (typeof closeWebhookModal === 'function') closeWebhookModal();
    if (typeof closeWebhookDrawer === 'function') closeWebhookDrawer();
    if (typeof closeFunctionModal === 'function') closeFunctionModal();
    if (typeof closeFlowModal === 'function') closeFlowModal();
    if (typeof closeFlowExecutionDrawer === 'function') closeFlowExecutionDrawer();
    if (typeof closeQueueModal === 'function') closeQueueModal();
    if (typeof closeQueueDrawer === 'function') closeQueueDrawer();
    if (typeof closeApiKeyDrawer === 'function') closeApiKeyDrawer();
    if (typeof closeApiKeySecretModal === 'function') closeApiKeySecretModal();
    if (typeof closeIamUserDrawer === 'function') closeIamUserDrawer();
    if (typeof closeUserAccessDrawer === 'function') closeUserAccessDrawer();
    if (typeof closeCommandPalette === 'function') closeCommandPalette();
    if (typeof closeScheduleDrawer === 'function') closeScheduleDrawer();

    await parseUrlAndNavigate(false);
  });
}


function showPageView(viewName) {
  const views = ['home', 'collections', 'view-designer', 'plugins', 'webhooks', 'functions', 'flows', 'queues', 'schedules', 'auth', 'backups', 'database', 'logs', 'admins', 'config'];
  for (const v of views) {
    const el = document.getElementById('page-view-' + v);
    if (el) {
      if (v === 'collections' || v === 'plugins' || v === 'flows') {
        el.style.display = (v === viewName) ? 'flex' : 'none';
      } else {
        el.style.display = (v === viewName) ? 'block' : 'none';
      }
    }
  }
}

function clearSidebarNavActive() {
  const navIds = ['nav-home', 'nav-collections', 'nav-plugins', 'nav-webhooks', 'nav-functions', 'nav-flows', 'nav-queues', 'nav-schedules', 'nav-auth', 'nav-backups', 'nav-database', 'nav-logs'];
  for (const id of navIds) {
    document.getElementById(id)?.classList.remove('active');
  }
  if (state.pluginNavItems && Array.isArray(state.pluginNavItems)) {
    for (const item of state.pluginNavItems) {
      document.getElementById('nav-' + item.id)?.classList.remove('active');
    }
  }
  document.querySelectorAll('.sidebar-nav-item.active').forEach(el => el.classList.remove('active'));
}

async function selectNav(nav, pushState = true) {
  if (
    state.activeNav === 'view-designer' &&
    nav !== 'view-designer' &&
    typeof isViewDesignerDirty === 'function' &&
    isViewDesignerDirty()
  ) {
    if (typeof confirmLeaveViewDesigner === 'function') {
      confirmLeaveViewDesigner(() => selectNav(nav, pushState));
      return;
    }
  }
  if (nav === 'analytics') {
    if (typeof auditState !== 'undefined') {
      auditState.subTab = 'metrics';
    }
    return selectNav('logs', pushState);
  }
  if (nav === 'api-keys') {
    if (typeof authState !== 'undefined') {
      authState.subTab = 'api-keys';
      authState._skipIdentityReset = true;
    }
    return selectNav('auth', pushState);
  }
  state.activeNav = nav;

  if (nav !== 'logs' && typeof stopAnalyticsAutoRefresh === 'function') {
    stopAnalyticsAutoRefresh();
  }
  if (nav !== 'logs' && typeof stopLiveTail === 'function') {
    stopLiveTail();
  }

  clearSidebarNavActive();

  const colActions = document.getElementById('collection-actions');
  if (colActions && nav !== 'collection') {
    colActions.innerHTML = '';
  }

  if (nav !== 'collection') {
    state.collectionTab = 'records';
    if (typeof syncCollectionTabButtons === 'function') {
      syncCollectionTabButtons('records');
    }
  }

  if (pushState) {
    if (typeof closeModal === 'function') closeModal();
    if (typeof closeRecordDrawer === 'function') closeRecordDrawer();
    if (typeof closeWebhookModal === 'function') closeWebhookModal();
    if (typeof closeWebhookDrawer === 'function') closeWebhookDrawer();
    if (typeof closeFunctionModal === 'function') closeFunctionModal();
    if (typeof closeFlowModal === 'function') closeFlowModal();
    if (typeof closeFlowExecutionDrawer === 'function') closeFlowExecutionDrawer();
    if (typeof closeQueueModal === 'function') closeQueueModal();
    if (typeof closeQueueDrawer === 'function') closeQueueDrawer();
    if (typeof closeApiKeyDrawer === 'function') closeApiKeyDrawer();
    if (typeof closeApiKeySecretModal === 'function') closeApiKeySecretModal();
    if (typeof closeIamUserDrawer === 'function') closeIamUserDrawer();
    if (typeof closeUserAccessDrawer === 'function') closeUserAccessDrawer();
    if (typeof closeCommandPalette === 'function') closeCommandPalette();
    if (typeof closeScheduleDrawer === 'function') closeScheduleDrawer();
  }

  if (nav === 'home') {
    state.activeCollection = null;
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('home');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-home')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Overview';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderHomeView === 'function') renderHomeView();
  } else if (nav === 'collections') {
    state.activeCollection = null;
    state.collectionTab = 'records';
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('collections');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('nav-collections')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Collections';
    document.getElementById('view-title').style.display = 'none';
    const badgeEl = document.getElementById('view-badge');
    if (badgeEl) {
      badgeEl.textContent = '';
      badgeEl.style.display = 'none';
    }
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderCollectionsHubView === 'function') renderCollectionsHubView();
  } else if (nav === 'plugins') {
    state.activeCollection = null;
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('plugins');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('nav-plugins')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Plugins';
    document.getElementById('view-title').style.display = 'none';
    const badgeEl = document.getElementById('view-badge');
    if (badgeEl) {
      badgeEl.textContent = '';
      badgeEl.style.display = 'none';
    }
    document.getElementById('view-actions').innerHTML = '';
    const railBackBtn = document.getElementById('btn-all-plugins-rail');
    if (railBackBtn) {
      railBackBtn.style.display = 'none';
    }
    if (typeof renderPluginNavItems === 'function') renderPluginNavItems();
    if (typeof renderPluginsHubView === 'function') renderPluginsHubView();
  } else if (nav === 'webhooks') {
    state.activeCollection = null;
    if (pushState && typeof webhooksState !== 'undefined') {
      webhooksState.subTab = 'webhooks';
    }
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('webhooks');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-webhooks')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Webhooks Manager';
    document.getElementById('view-title').style.display = 'none';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderWebhooksView === 'function') renderWebhooksView();
  } else if (nav === 'functions') {
    state.activeCollection = null;
    if (pushState) {
      if (typeof functionsState !== 'undefined') {
        functionsState.subTab = 'functions';
        functionsState.currentView = 'list';
        functionsState.activeFunctionForEdit = null;
      }
      if (typeof closeFunctionEditor === 'function') closeFunctionEditor(false);
    }
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('functions');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-functions')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Functions';
    document.getElementById('view-title').style.display = 'none';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderFunctionsView === 'function') renderFunctionsView();
  } else if (nav === 'flows') {
    state.activeCollection = null;
    if (pushState) {
      if (typeof flowsState !== 'undefined') {
        flowsState.subTab = 'flows';
        flowsState.currentView = 'list';
        flowsState.activeFlowForEdit = null;
      }
      if (typeof designerState !== 'undefined') {
        designerState.activeFlow = null;
        designerState.latestExecution = null;
        designerState.isTestDrawerOpen = false;
      }
      if (typeof closeFlowDesigner === 'function') closeFlowDesigner(false);
    }
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('flows');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-flows')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Functions Flow';
    document.getElementById('view-title').style.display = 'none';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderFlowsView === 'function') renderFlowsView();
    if (typeof loadFlows === 'function') loadFlows().then(() => { if (typeof renderFlowsView === 'function') renderFlowsView(); });
  } else if (nav === 'queues') {
    state.activeCollection = null;
    if (pushState && typeof queuesState !== 'undefined') {
      queuesState.subTab = 'queues';
    }
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('queues');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-queues')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Queues Manager';
    document.getElementById('view-title').style.display = 'none';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderQueuesView === 'function') renderQueuesView();
  } else if (nav === 'schedules') {
    state.activeCollection = null;
    if (pushState && typeof cronState !== 'undefined') {
      cronState.subTab = 'schedules';
    }
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('schedules');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-schedules')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Schedules Manager';
    document.getElementById('view-title').style.display = 'none';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderSchedulesView === 'function') renderSchedulesView();
  } else if (nav === 'auth') {
    state.activeCollection = null;
    if (typeof authState !== 'undefined') {
      if (authState._skipIdentityReset) {
        authState._skipIdentityReset = false;
      } else if (pushState) {
        authState.subTab = 'identity';
      }
    }
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('auth');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-auth')?.classList.add('active');
    document.getElementById('view-title').textContent = 'IAM';
    document.getElementById('view-title').style.display = 'none';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderAuthView === 'function') renderAuthView();
    const currentAuthSubTab = (typeof authState !== 'undefined' && authState.subTab) || 'identity';
    if (currentAuthSubTab === 'users' && typeof loadIamUsers === 'function') {
      loadIamUsers();
    } else if (currentAuthSubTab === 'api-keys' && typeof loadApiKeys === 'function') {
      loadApiKeys();
    } else if (currentAuthSubTab === 'policies' && typeof loadPolicies === 'function') {
      loadPolicies();
    } else if (currentAuthSubTab === 'roles' && typeof loadRoles === 'function') {
      loadRoles();
    }
    if (typeof refreshAuthTabCounts === 'function') {
      refreshAuthTabCounts({ skipSubTab: currentAuthSubTab });
    }
  } else if (nav === 'backups') {
    state.activeCollection = null;
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('backups');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-backups')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Backups';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof loadBackupsTabData === 'function') loadBackupsTabData();
    else if (typeof renderBackupsView === 'function') renderBackupsView();
  } else if (nav === 'database') {
    state.activeCollection = null;
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('database');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('sidebar-database-link')?.classList.add('active');
    document.getElementById('nav-database')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Database Engine';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof databaseState !== 'undefined' && !databaseState.showConfirmSwitch && !databaseState.isSwitching) {
      databaseState.selectedProvider = databaseState.status?.provider ? databaseState.status.provider.toLowerCase() : null;
    }
    if (typeof renderDatabaseView === 'function') renderDatabaseView();
    if (typeof fetchDatabaseStatus === 'function') {
      fetchDatabaseStatus().then((status) => {
        if (typeof databaseState !== 'undefined' && !databaseState.showConfirmSwitch && !databaseState.isSwitching && status?.provider) {
          databaseState.selectedProvider = status.provider.toLowerCase();
        }
        if (state.activeNav === 'database' && typeof renderDatabaseView === 'function') {
          renderDatabaseView();
        }
      });
    }
  } else if (nav === 'admins') {
    state.activeCollection = null;
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('admins');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('view-title').textContent = 'Super-Admins';
    document.getElementById('view-title').style.display = 'none';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof renderSuperAdminsView === 'function') renderSuperAdminsView();
    if (typeof loadSuperAdmins === 'function') loadSuperAdmins();
  } else if (nav === 'config') {
    state.activeCollection = null;
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('config');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('view-title').textContent = 'Global Config';
    document.getElementById('view-title').style.display = 'none';
    document.getElementById('view-actions').innerHTML = '';
    if (typeof loadHostConfigTabData === 'function') loadHostConfigTabData();
    else if (typeof renderHostConfigView === 'function') renderHostConfigView();
  } else if (nav === 'logs') {
    state.activeCollection = null;
    if (pushState && typeof auditState !== 'undefined') {
      auditState.subTab = 'metrics';
    }
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('logs');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('view-badge').style.display = 'none';
    document.getElementById('nav-logs')?.classList.add('active');
    document.getElementById('view-title').textContent = 'Observability';
    if (typeof renderLogsView === 'function') renderLogsView();
    if (typeof loadLogsSubTab === 'function') {
      loadLogsSubTab();
    } else if (typeof loadLogs === 'function') {
      loadLogs();
    }
    const activeSubTab = typeof auditState !== 'undefined' ? auditState.subTab : 'metrics';
    if (activeSubTab === 'metrics' && typeof analyticsState !== 'undefined' && analyticsState.autoRefreshEnabled && typeof startAnalyticsAutoRefresh === 'function') {
      startAnalyticsAutoRefresh();
    } else if (activeSubTab !== 'metrics' && typeof stopAnalyticsAutoRefresh === 'function') {
      stopAnalyticsAutoRefresh();
    }

  } else if (state.pluginNavItems && state.pluginNavItems.some(p => p.id === nav || (nav === 'resend' && p.id === 'resend-email'))) {
    state.activeCollection = null;
    if (typeof renderCollectionsList === 'function') renderCollectionsList();
    showPageView('plugins');
    document.getElementById('collection-tabs').style.display = 'none';
    document.getElementById('nav-plugins')?.classList.add('active');
    document.getElementById('nav-' + nav)?.classList.add('active');
    const pluginItem = state.pluginNavItems.find(p => p.id === nav || (nav === 'resend' && p.id === 'resend-email'));
    if (typeof renderPluginView === 'function') renderPluginView(pluginItem);
  }
  if (typeof updateBreadcrumbs === 'function') updateBreadcrumbs();

  if (pushState) {
    if (nav === 'home') {
      updateUrl('/_/');
    } else if (nav === 'collections') {
      updateUrl('/_/collections');
    } else if (nav === 'webhooks') {
      updateUrl('/_/webhooks');
    } else if (nav === 'functions') {
      updateUrl('/_/functions');
    } else if (nav === 'flows') {
      updateUrl('/_/flows');
    } else if (nav === 'queues') {
      updateUrl('/_/queues');
    } else if (nav === 'schedules') {
      updateUrl('/_/schedules');
    } else if (nav === 'auth') {
      const subTab = typeof authState !== 'undefined' ? authState.subTab : 'identity';
      updateUrl(
        subTab === 'users'
          ? '/_/auth/users'
          : subTab === 'api-keys'
            ? '/_/auth/api-keys'
            : subTab === 'policies'
              ? '/_/auth/policies'
              : subTab === 'roles'
                ? '/_/auth/roles'
                : '/_/auth'
      );
    } else if (nav === 'backups') {
      updateUrl('/_/backups');
    } else if (nav === 'database') {
      updateUrl('/_/database');
    } else if (nav === 'admins') {
      updateUrl('/_/admins');
    } else if (nav === 'config') {
      updateUrl('/_/config');
    } else if (nav === 'logs') {
      const subTab = typeof auditState !== 'undefined' ? auditState.subTab : 'metrics';
      updateUrl(subTab === 'audit' ? '/_/logs/audit' : (subTab === 'traffic' ? '/_/logs' : '/_/logs/metrics'));
    } else if (nav === 'plugins') {
      updateUrl('/_/plugins');
    } else if (state.pluginNavItems && state.pluginNavItems.some(p => p.id === nav || (nav === 'resend' && p.id === 'resend-email'))) {
      updateUrl('/_/plugins/' + encodeURIComponent(nav));
    }
  }
}

// ==========================================
// Collapsible Sidebar & Floating Tooltips
// ==========================================

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'nodestack_sidebar_collapsed';

function isSidebarCollapsed() {
  if (typeof document === 'undefined') return false;
  const sidebar = document.getElementById('app-sidebar');
  return (
    document.documentElement.classList.contains('sidebar-collapsed') ||
    Boolean(sidebar && sidebar.classList.contains('collapsed'))
  );
}

function hideSidebarTooltip() {
  if (typeof document === 'undefined') return;
  const tip = document.getElementById('sidebar-tooltip');
  if (!tip) return;
  tip.classList.remove('is-visible');
  tip.setAttribute('aria-hidden', 'true');
}

function showSidebarTooltip(targetEl) {
  if (typeof document === 'undefined' || !targetEl || !isSidebarCollapsed()) {
    hideSidebarTooltip();
    return;
  }
  const tip = document.getElementById('sidebar-tooltip');
  if (!tip) return;

  const label = targetEl.getAttribute('data-tooltip') || targetEl.getAttribute('aria-label') || '';
  if (!label) {
    hideSidebarTooltip();
    return;
  }

  // Include active count or status pill inside the collapsed tooltip when present
  let badgeText = '';
  const badgeEl = targetEl.querySelector('.sidebar-count-badge, .sidebar-status-pill');
  if (badgeEl && badgeEl.style.display !== 'none') {
    badgeText = (badgeEl.textContent || '').trim();
  }

  tip.innerHTML = badgeText
    ? `<span>${escapeHtml(label)}</span><span class="sidebar-tooltip-badge">${escapeHtml(badgeText)}</span>`
    : `<span>${escapeHtml(label)}</span>`;

  const rect = targetEl.getBoundingClientRect();
  const top = Math.round(rect.top + rect.height / 2);
  const left = Math.round(rect.right + 10);
  tip.style.top = `${top}px`;
  tip.style.left = `${left}px`;
  tip.setAttribute('aria-hidden', 'false');
  tip.classList.add('is-visible');
}

function setSidebarCollapsed(collapsed, persist = true) {
  if (typeof document === 'undefined') return;
  const isCollapsed = Boolean(collapsed);
  document.documentElement.classList.toggle('sidebar-collapsed', isCollapsed);

  const sidebar = document.getElementById('app-sidebar');
  if (sidebar) {
    sidebar.classList.toggle('collapsed', isCollapsed);
    sidebar.querySelectorAll('[data-tooltip]').forEach((el) => {
      if (isCollapsed) {
        if (el.hasAttribute('title')) {
          el.setAttribute('data-orig-title', el.getAttribute('title') || '');
          el.removeAttribute('title');
        }
      } else if (el.hasAttribute('data-orig-title')) {
        el.setAttribute('title', el.getAttribute('data-orig-title') || '');
        el.removeAttribute('data-orig-title');
      }
    });
  }

  const toggleBtn = document.getElementById('btn-sidebar-toggle');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
    toggleBtn.setAttribute('aria-label', isCollapsed ? 'Expand sidebar' : 'Collapse sidebar');
    toggleBtn.setAttribute('title', isCollapsed ? 'Expand sidebar (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)');
  }

  hideSidebarTooltip();

  if (persist) {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, isCollapsed ? 'true' : 'false');
    } catch (_) {}
  }
}

function toggleSidebar() {
  setSidebarCollapsed(!isSidebarCollapsed(), true);
}

function handleSidebarNavKeyDown(e, nav) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    selectNav(nav);
  }
}

let isSidebarInitialized = false;

function initSidebar() {
  if (typeof document === 'undefined' || isSidebarInitialized) return;
  isSidebarInitialized = true;

  let storedCollapsed = false;
  try {
    storedCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
  } catch (_) {}
  setSidebarCollapsed(storedCollapsed, false);

  const sidebar = document.getElementById('app-sidebar');
  if (sidebar) {
    const findTooltipTarget = (node) =>
      node && typeof node.closest === 'function'
        ? node.closest('.sidebar-nav-item[data-tooltip], .theme-picker-btn[data-tooltip]')
        : null;

    sidebar.addEventListener('mouseover', (e) => {
      if (!isSidebarCollapsed()) return;
      const item = findTooltipTarget(e.target);
      if (item) {
        showSidebarTooltip(item);
      }
    });

    sidebar.addEventListener('mouseout', (e) => {
      const fromItem = findTooltipTarget(e.target);
      const toItem = findTooltipTarget(e.relatedTarget);
      if (fromItem && fromItem !== toItem) {
        hideSidebarTooltip();
      }
    });

    sidebar.addEventListener('focusin', (e) => {
      if (!isSidebarCollapsed()) return;
      const item = findTooltipTarget(e.target);
      if (item) {
        showSidebarTooltip(item);
      }
    });

    sidebar.addEventListener('focusout', (e) => {
      const fromItem = findTooltipTarget(e.target);
      const toItem = findTooltipTarget(e.relatedTarget);
      if (fromItem && fromItem !== toItem) {
        hideSidebarTooltip();
      }
    });

    const navList = sidebar.querySelector('.sidebar-nav-list');
    if (navList) {
      navList.addEventListener('scroll', hideSidebarTooltip, { passive: true });
    }
  }
}

// ==========================================
// Top-Right User Account & Logout Menu
// ==========================================

function updateAdminUserUI() {
  if (typeof document === 'undefined') return;
  const email = (typeof state !== 'undefined' && state.admin && state.admin.email)
    ? String(state.admin.email).trim()
    : '';
  const displayName = (typeof state !== 'undefined' && state.admin && state.admin.displayName)
    ? String(state.admin.displayName).trim()
    : '';
  const label = displayName || email;
  const initial = label ? label.charAt(0).toUpperCase() : 'A';

  const triggerLabelEl = document.getElementById('admin-user-email');
  if (triggerLabelEl) {
    triggerLabelEl.textContent = label || 'Admin';
  }
  const menuEmailEl = document.getElementById('user-menu-email');
  if (menuEmailEl) {
    menuEmailEl.textContent = email || 'Not signed in';
  }
  const avatarEl = document.getElementById('user-avatar-initial');
  if (avatarEl) {
    avatarEl.textContent = initial;
  }
  const avatarLgEl = document.getElementById('user-menu-avatar-lg');
  if (avatarLgEl) {
    avatarLgEl.textContent = initial;
  }
  const triggerBtn = document.getElementById('btn-user-menu');
  if (triggerBtn) {
    triggerBtn.title = email ? `${email} — Account & Logout` : 'Account & Logout';
  }
  const manageAdminsBtn = document.getElementById('btn-header-manage-admins');
  if (manageAdminsBtn) {
    const isSuper = typeof state === 'undefined' || !state.admin || state.admin.isSuperAdmin !== false;
    manageAdminsBtn.style.display = isSuper ? '' : 'none';
  }
}

function closeUserMenu(restoreFocus = false) {
  if (typeof document === 'undefined') return;
  const menu = document.getElementById('user-menu-popover');
  const trigger = document.getElementById('btn-user-menu');
  const wasOpen = Boolean(menu && menu.style.display === 'block');
  if (menu) {
    menu.style.display = 'none';
  }
  if (trigger) {
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && wasOpen) {
      trigger.focus();
    }
  }
}

function toggleUserMenu(e) {
  if (e) e.stopPropagation();
  const menu = document.getElementById('user-menu-popover');
  const trigger = document.getElementById('btn-user-menu');
  if (!menu) return;

  const isVisible = menu.style.display === 'block';
  if (typeof closeAppSwitcher === 'function') {
    closeAppSwitcher();
  }

  if (isVisible) {
    closeUserMenu(false);
  } else {
    updateAdminUserUI();
    menu.style.display = 'block';
    if (trigger) {
      trigger.setAttribute('aria-expanded', 'true');
    }
  }
}

function handleUserMenuTriggerKeyDown(e) {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    const menu = document.getElementById('user-menu-popover');
    if (menu && menu.style.display !== 'block') {
      toggleUserMenu();
    }
    document.getElementById('btn-header-logout')?.focus();
  }
}

function handleHeaderManageAdmins() {
  closeUserMenu(false);
  selectNav('admins');
}

function handleHeaderConfig() {
  closeUserMenu(false);
  if (typeof openGlobalHostBackupsConfig === 'function') {
    openGlobalHostBackupsConfig('host');
  } else {
    selectNav('config');
  }
}

function handleHeaderMyAccount() {
  closeUserMenu(false);
  if (typeof openMyAccountModal === 'function') {
    openMyAccountModal();
  }
}

function handleHeaderLogout() {
  closeUserMenu(false);
  if (typeof logout === 'function') {
    logout();
  }
}

// Close dropdown menus when clicking outside
window.addEventListener('click', (e) => {
  const menu = document.getElementById('collection-create-menu');
  if (menu && !e.target.closest('#btn-collection-new-dropdown') && !e.target.closest('#collection-create-menu')) {
    menu.style.display = 'none';
  }
  const userMenu = document.getElementById('user-menu-popover');
  if (userMenu && userMenu.style.display === 'block' && !e.target.closest('#user-menu-wrapper')) {
    closeUserMenu(false);
  }
});

// Global Keydown shortcuts: Ctrl+K / Cmd+K, Ctrl+B / Cmd+B, and Escape
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
    e.preventDefault();
    if (typeof toggleCommandPalette === 'function') {
      toggleCommandPalette();
    }
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'B')) {
    const target = e.target;
    const isEditable =
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable ||
        (typeof target.closest === 'function' && Boolean(target.closest('.cm-editor'))));
    if (!isEditable) {
      e.preventDefault();
      toggleSidebar();
    }
  } else if (e.key === 'Escape') {
    const userMenu = document.getElementById('user-menu-popover');
    if (userMenu && userMenu.style.display === 'block') {
      e.preventDefault();
      closeUserMenu(true);
      return;
    }
    const appMenu = document.getElementById('app-switcher-menu');
    if (appMenu && appMenu.style.display === 'block') {
      if (typeof closeAppSwitcher === 'function') closeAppSwitcher();
    }
    if (typeof closeCollectionCreateMenu === 'function') {
      closeCollectionCreateMenu();
    }
    const root = document.getElementById('command-palette-root');
    if (root && root.innerHTML.trim().length > 0) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (typeof closeCommandPalette === 'function') {
        closeCommandPalette();
      }
      return;
    }
    const drawerRoot = document.getElementById('drawer-root');
    if (drawerRoot && drawerRoot.innerHTML.trim().length > 0) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (typeof closePluginTesterDrawer === 'function') {
        closePluginTesterDrawer();
      }
      if (typeof closeRecordDrawer === 'function') {
        closeRecordDrawer();
      }
      if (typeof closeWebhookDrawer === 'function') {
        closeWebhookDrawer();
      }
      if (typeof closeFlowExecutionDrawer === 'function') {
        closeFlowExecutionDrawer();
      }
      if (typeof closeQueueDrawer === 'function') {
        closeQueueDrawer();
      }
      if (typeof closeApiKeyDrawer === 'function') {
        closeApiKeyDrawer();
      }
      if (typeof closeIamUserDrawer === 'function') {
        closeIamUserDrawer();
      }
      if (typeof closeUserAccessDrawer === 'function') {
        closeUserAccessDrawer();
      }
      return;
    }
    const modalRoot = document.getElementById('modal-root');
    if (modalRoot && modalRoot.innerHTML.trim().length > 0) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (typeof closeWebhookModal === 'function') {
        closeWebhookModal();
      }
      if (typeof closeCreateAppModal === 'function') {
        closeCreateAppModal();
      }
      if (typeof closeEditAppModal === 'function') {
        closeEditAppModal();
      }
      if (typeof closeModal === 'function') {
        closeModal();
      }
      if (typeof closeFlowModal === 'function') {
        closeFlowModal();
      }
      if (typeof closeQueueModal === 'function') {
        closeQueueModal();
      }
      if (typeof closeApiKeySecretModal === 'function') {
        closeApiKeySecretModal();
      }
      return;
    }
  }
});

// Expose core navigation & lifecycle helpers on window
if (typeof window !== 'undefined') {
  window.showPageView = showPageView;
  window.clearSidebarNavActive = clearSidebarNavActive;
  window.selectNav = selectNav;
  window.getAppQueryParam = getAppQueryParam;
  window.updateUrl = updateUrl;
  window.parseUrlAndNavigate = parseUrlAndNavigate;
  window.initRouter = initRouter;
  window.isSidebarCollapsed = isSidebarCollapsed;
  window.setSidebarCollapsed = setSidebarCollapsed;
  window.toggleSidebar = toggleSidebar;
  window.initSidebar = initSidebar;
  window.handleSidebarNavKeyDown = handleSidebarNavKeyDown;
  window.showSidebarTooltip = showSidebarTooltip;
  window.hideSidebarTooltip = hideSidebarTooltip;
  window.updateAdminUserUI = updateAdminUserUI;
  window.toggleUserMenu = toggleUserMenu;
  window.closeUserMenu = closeUserMenu;
  window.handleHeaderManageAdmins = handleHeaderManageAdmins;
  window.handleHeaderConfig = handleHeaderConfig;
  window.handleHeaderMyAccount = handleHeaderMyAccount;
  window.handleHeaderLogout = handleHeaderLogout;
  window.handleUserMenuTriggerKeyDown = handleUserMenuTriggerKeyDown;

  // Mirror modular exports to window if present
  if (typeof selectCollection !== 'undefined') window.selectCollection = selectCollection;
  if (typeof switchCollectionTab !== 'undefined') window.switchCollectionTab = switchCollectionTab;
  if (typeof renderCollectionsList !== 'undefined') window.renderCollectionsList = renderCollectionsList;
  if (typeof toggleCollectionSection !== 'undefined') window.toggleCollectionSection = toggleCollectionSection;
  if (typeof handleCollectionFilterInput !== 'undefined') window.handleCollectionFilterInput = handleCollectionFilterInput;
  if (typeof clearCollectionFilter !== 'undefined') window.clearCollectionFilter = clearCollectionFilter;
  if (typeof updateBreadcrumbs !== 'undefined') window.updateBreadcrumbs = updateBreadcrumbs;
  if (typeof handleBreadcrumbClick !== 'undefined') window.handleBreadcrumbClick = handleBreadcrumbClick;
  if (typeof openCommandPalette !== 'undefined') window.openCommandPalette = openCommandPalette;
  if (typeof closeCommandPalette !== 'undefined') window.closeCommandPalette = closeCommandPalette;
  if (typeof toggleCommandPalette !== 'undefined') window.toggleCommandPalette = toggleCommandPalette;
  if (typeof getAllCommandPaletteItems !== 'undefined') window.getAllCommandPaletteItems = getAllCommandPaletteItems;
  if (typeof filterCommandPaletteItems !== 'undefined') window.filterCommandPaletteItems = filterCommandPaletteItems;
  if (typeof executeCommandPaletteItem !== 'undefined') window.executeCommandPaletteItem = executeCommandPaletteItem;
  if (typeof handleCommandPaletteInput !== 'undefined') window.handleCommandPaletteInput = handleCommandPaletteInput;
  if (typeof handleCommandPaletteKeyDown !== 'undefined') window.handleCommandPaletteKeyDown = handleCommandPaletteKeyDown;
  if (typeof setCommandPaletteActiveIndex !== 'undefined') window.setCommandPaletteActiveIndex = setCommandPaletteActiveIndex;
  if (typeof renderPluginNavItems !== 'undefined') window.renderPluginNavItems = renderPluginNavItems;
  if (typeof renderPluginView !== 'undefined') window.renderPluginView = renderPluginView;
  if (typeof openPluginTesterDrawer !== 'undefined') window.openPluginTesterDrawer = openPluginTesterDrawer;
  if (typeof closePluginTesterDrawer !== 'undefined') window.closePluginTesterDrawer = closePluginTesterDrawer;
  if (typeof executePluginTest !== 'undefined') window.executePluginTest = executePluginTest;
  if (typeof checkPluginTesterStatus !== 'undefined') window.checkPluginTesterStatus = checkPluginTesterStatus;
  if (typeof runStripeCheckoutTest !== 'undefined') window.runStripeCheckoutTest = runStripeCheckoutTest;
  if (typeof runStripeWebhookSimulation !== 'undefined') window.runStripeWebhookSimulation = runStripeWebhookSimulation;
  if (typeof runS3PresignedUrlTest !== 'undefined') window.runS3PresignedUrlTest = runS3PresignedUrlTest;
  if (typeof runS3StatusTest !== 'undefined') window.runS3StatusTest = runS3StatusTest;
  if (typeof runResendSendTest !== 'undefined') window.runResendSendTest = runResendSendTest;
  if (typeof runWebhookDispatchTest !== 'undefined') window.runWebhookDispatchTest = runWebhookDispatchTest;
  if (typeof runAlgoliaReindexTest !== 'undefined') window.runAlgoliaReindexTest = runAlgoliaReindexTest;
  if (typeof runAlgoliaProcessQueueTest !== 'undefined') window.runAlgoliaProcessQueueTest = runAlgoliaProcessQueueTest;
}

if (typeof window !== 'undefined') {
  initRouter();
  if (document.getElementById('app-sidebar')) {
    initSidebar();
    updateAdminUserUI();
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      initSidebar();
      updateAdminUserUI();
    });
  }
}

// Run on startup
window.addEventListener('DOMContentLoaded', init);
