// API Client, Realtime SSE & Authentication
    function getActiveTenantSlug() {
      return (typeof state !== 'undefined' && state.activeApp && state.activeApp.name)
        ? state.activeApp.name
        : 'default';
    }

    /**
     * Resolves any Admin UI API path onto canonical NodeStack v3 `/api/v1/*` routes:
     *  - Control Plane: `/api/v1/control/*`
     *  - Tenant Data Plane: `/api/v1/tenants/:tenantId/<service>/*`
     * Dynamic plugin-owned routes (e.g. `/api/s3/*`, `/api/stripe/*`, `/api/webhooks/status`)
     * are preserved unchanged.
     */
    function resolveV1ApiPath(rawPath, activeTenantOverride) {
      if (typeof rawPath !== 'string' || !rawPath.startsWith('/api/')) {
        return rawPath;
      }
      if (rawPath.startsWith('/api/v1/')) {
        return rawPath;
      }

      const qIdx = rawPath.indexOf('?');
      const pathname = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
      const qs = qIdx >= 0 ? rawPath.slice(qIdx) : '';

      // 1. Control Plane endpoints
      if (pathname === '/api/health') return `/api/v1/control/health${qs}`;
      if (pathname === '/api/settings') return `/api/v1/control/settings${qs}`;
      if (pathname === '/api/admins' || pathname.startsWith('/api/admins/')) {
        return `/api/v1/control${pathname.slice(4)}${qs}`;
      }
      if (pathname === '/api/apps') {
        return `/api/v1/control/tenants${qs}`;
      }
      if (pathname.startsWith('/api/system/database/')) {
        return `/api/v1/control/database/${pathname.slice('/api/system/database/'.length)}${qs}`;
      }

      // Single-segment /api/apps/:slug is Control Plane tenant CRUD
      const singleAppMatch = pathname.match(/^\/api\/apps\/([^/]+)$/);
      if (singleAppMatch) {
        return `/api/v1/control/tenants/${singleAppMatch[1]}${qs}`;
      }

      // 2. Tenant Data Plane endpoints (either /api/apps/:tenant/<subpath> or /api/<subpath>)
      let tenantSlug = activeTenantOverride || getActiveTenantSlug();
      let subPath = pathname.slice(4); // strip leading '/api'
      const scopedMatch = pathname.match(/^\/api\/apps\/([^/]+)(\/.*)$/);
      if (scopedMatch) {
        tenantSlug = decodeURIComponent(scopedMatch[1]);
        subPath = scopedMatch[2];
      }

      const encodedTenant = encodeURIComponent(tenantSlug || 'default');
      const v1Tenant = (service) => `/api/v1/tenants/${encodedTenant}/${service}${subPath}${qs}`;

      // Record change history lives under Observability
      if (/^\/collections\/[^/]+\/records\/[^/]+\/history$/.test(subPath)) {
        return v1Tenant('observability');
      }
      if (
        subPath === '/logs' ||
        subPath.startsWith('/logs/') ||
        subPath === '/audit-logs' ||
        subPath.startsWith('/audit-logs/') ||
        subPath === '/metrics'
      ) {
        return v1Tenant('observability');
      }
      if (
        subPath === '/collections' ||
        subPath.startsWith('/collections/') ||
        subPath === '/snapshots' ||
        subPath.startsWith('/snapshots/') ||
        subPath === '/templates' ||
        subPath.startsWith('/templates/') ||
        subPath === '/types' ||
        subPath === '/types.d.ts'
      ) {
        return v1Tenant('datastore');
      }
      if (subPath.startsWith('/files/')) {
        return v1Tenant('storage');
      }
      if (
        subPath === '/auth' ||
        subPath.startsWith('/auth/') ||
        subPath === '/api-keys' ||
        subPath.startsWith('/api-keys/') ||
        subPath.startsWith('/policies/')
      ) {
        return v1Tenant('iam');
      }
      if (subPath === '/functions' || subPath.startsWith('/functions/')) {
        return v1Tenant('compute');
      }
      if (subPath === '/flows' || subPath.startsWith('/flows/')) {
        return v1Tenant('workflows');
      }
      if (
        subPath === '/realtime' ||
        subPath === '/queues' ||
        subPath.startsWith('/queues/') ||
        ((subPath === '/webhooks' || subPath.startsWith('/webhooks/')) && subPath !== '/webhooks/status')
      ) {
        return v1Tenant('messaging');
      }
      if (subPath === '/cron' || subPath.startsWith('/cron/')) {
        return v1Tenant('scheduler');
      }
      if (subPath === '/admin/nav-items') {
        return `/api/v1/tenants/${encodedTenant}/extensions/nav-items${qs}`;
      }
      if (
        subPath === '/plugins' ||
        subPath === '/plugins/available' ||
        /^\/plugins\/[^/]+\/(config|enable|disable)$/.test(subPath)
      ) {
        return v1Tenant('extensions');
      }

      // Preserve plugin-registered dynamic routes unchanged
      return rawPath;
    }

    async function api(path, options = {}) {
      const headers = {
        ...(options.headers || {}),
      };

      // Only set Content-Type: application/json if body is a string (e.g. JSON.stringify)
      // Do NOT set it for GET, DELETE (prevents Fastify empty body error), or FormData
      // Automatically serialize object bodies to JSON and set Content-Type
      if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
        options.body = JSON.stringify(options.body);
        headers['Content-Type'] = 'application/json';
      } else if (options.body && typeof options.body === 'string') {
        headers['Content-Type'] = 'application/json';
      }

      const resolvedPath = resolveV1ApiPath(path);
      const isAuthEndpoint = resolvedPath.includes('auth-with-password') || resolvedPath.includes('create-initial');
      if (state.token && !isAuthEndpoint) {
        headers['Authorization'] = `Bearer ${state.token}`;
      }

      // Exclude control-plane endpoints from tenant-scoped header
      const isControlEndpoint = resolvedPath.startsWith('/api/v1/control/');

      if (!isControlEndpoint && !options.skipAppHeader && !headers['x-nodestack-app'] && state.activeApp && state.activeApp.name) {
        headers['x-nodestack-app'] = state.activeApp.name;
      }

      const res = await fetch(resolvedPath, { ...options, headers });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const cloudErr =
          errData && typeof errData === 'object' && errData.error && typeof errData.error === 'object'
            ? errData.error
            : null;
        const errorCode =
          (cloudErr && typeof cloudErr.code === 'string' && cloudErr.code) ||
          (typeof errData?.code === 'string' && errData.code) ||
          (typeof errData?.data?.code === 'string' && errData.data.code) ||
          '';
        const errorMsg =
          (cloudErr && typeof cloudErr.message === 'string' && cloudErr.message) ||
          errData.message ||
          `Request failed with status ${res.status}`;

        // Detect NodeStack core admin authentication expiration via canonical @nodestackapp/contracts ErrorCode values
        // Note: IAM_ACCESS_DENIED is intentionally excluded so resource-level 403s never force-logout an admin session.
        const AUTH_EXPIRED_CODES = new Set([
          'IAM_UNAUTHENTICATED',
          'IAM_TOKEN_INVALID',
          'IAM_TOKEN_EXPIRED',
          'IAM_ADMIN_REQUIRED',
          'IAM_SUPER_ADMIN_REQUIRED',
          'HOST_ACCESS_DENIED',
        ]);
        const isCoreAuthSessionExpired =
          !options.skipAuthRedirect &&
          !isAuthEndpoint &&
          Boolean(state.token) &&
          (
            (errorCode && AUTH_EXPIRED_CODES.has(errorCode)) ||
            (!errorCode && res.status === 403 && errorMsg.includes('Only admins are authorized')) ||
            (!errorCode && res.status === 401 && (
              errorMsg === 'Authentication required to access this resource' ||
              errorMsg === 'Invalid or expired authentication token' ||
              errorMsg === 'Invalid token' ||
              errorMsg === 'Token expired' ||
              errorMsg === 'jwt expired'
            ))
          );

        if (isCoreAuthSessionExpired) {
          const sessionMsg = 'Your admin session has expired or is invalid. Please sign in again.';
          logout();
          toast(sessionMsg, 'warning');
          const error = new Error(sessionMsg);
          error.status = res.status;
          error.code = errorCode || undefined;
          error.requestId = cloudErr?.requestId;
          error.traceId = cloudErr?.traceId;
          error.data = errData;
          throw error;
        }

        // Detect if active tenant was deleted or not found via canonical error.code (TENANT_NOT_FOUND)
        const isAppNotFoundError =
          res.status === 404 &&
          (
            errorCode === 'TENANT_NOT_FOUND' ||
            errorCode === 'APP_NOT_FOUND' ||
            (!errorCode && typeof errorMsg === 'string' && (errorMsg.includes('Application ') || errorMsg.includes('application ') || errorMsg.includes('Tenant ')) && errorMsg.includes('not found'))
          );

        if (isAppNotFoundError && state.activeApp && state.activeApp.name !== 'default') {
          console.warn(`[NodeStack] Active app '${state.activeApp.name}' not found on server. Resetting to default app.`);
          state.activeApp = { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
          try {
            localStorage.setItem('nodestack_active_app', JSON.stringify(state.activeApp));
          } catch {}
          if (typeof updateAppSwitcherUI === 'function') {
            updateAppSwitcherUI();
          }
          if (typeof fetchApps === 'function') {
            fetchApps().catch(() => {});
          }
        }

        const error = new Error(errorMsg);
        error.status = res.status;
        error.code = errorCode || undefined;
        error.requestId = cloudErr?.requestId;
        error.traceId = cloudErr?.traceId;
        error.details = cloudErr?.details;
        error.data = errData;
        throw error;
      }
      if (res.status === 204) return null;
      return res.json();
    }


    function initRealtime() {
      if (typeof EventSource === 'undefined') {
        return;
      }
      if (state.realtimeEventSource) {
        state.realtimeEventSource.close();
      }

      const realtimePath = resolveV1ApiPath('/api/realtime');
      const url = state.token ? `${realtimePath}?token=${encodeURIComponent(state.token)}` : realtimePath;
      const es = new EventSource(url);
      state.realtimeEventSource = es;

      const handleConnect = async (e) => {
        const data = JSON.parse(e.data);
        const headers = { 'Content-Type': 'application/json' };
        if (state.token) {
          headers['Authorization'] = `Bearer ${state.token}`;
        }
        const body = {
          clientId: data.clientId,
          subscriptions: ['*'],
        };
        if (data.clientSecret) {
          body.clientSecret = data.clientSecret;
        }
        // Subscribe to all topics
        await fetch(realtimePath, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }).catch(() => {});

        // Refresh realtime counter on Overview if displayed
        const rtEl = document.getElementById('home-stat-realtime');
        if (rtEl) {
          api('/api/metrics').then((m) => {
            if (m?.realtime?.connectedClients !== undefined) {
              rtEl.textContent = m.realtime.connectedClients.toString();
            }
          }).catch(() => {});
        }
      };

      es.addEventListener('NS_CONNECT', handleConnect);

      es.addEventListener('SNAPSHOT_RESTORE', () => {
        toast('✨ Application snapshot restored!', 'success');
        if (typeof fetchDemoStatus === 'function') {
          fetchDemoStatus();
        }
        if (typeof loadWebhookStats === 'function') {
          loadWebhookStats();
        }
        if (typeof loadFunctionStats === 'function') {
          loadFunctionStats();
        }
        if (typeof loadFlows === 'function') {
          loadFlows();
        }
        if (typeof loadCronStats === 'function') {
          loadCronStats();
        }
        loadCollections().then(() => {
          if (state.activeCollection) {
            if (state.collectionTab === 'records') loadRecords();
            else renderSchemaView();
          } else if (state.activeNav === 'home') {
            renderHomeView();
          }
        });
      });
      es.addEventListener('SNAPSHOT_CREATE', () => {
        if (typeof fetchDemoStatus === 'function') fetchDemoStatus();
      });
      es.addEventListener('SNAPSHOT_DELETE', () => {
        if (typeof fetchDemoStatus === 'function') fetchDemoStatus();
      });

      // Listen for updates on any collection
      for (const col of state.collections) {
        es.addEventListener(col.name, (e) => {
          const payload = JSON.parse(e.data);
          toast(`[Realtime] Record ${payload.action}d in ${col.name}`, 'success');
          if (state.activeCollection && state.activeCollection.name === col.name && state.collectionTab === 'records') {
            loadRecords();
          }
        });
      }
    }

    // Load Collections

    async function init() {
      // 1. Check if admins exist
      try {
        const res = await fetch('/api/v1/control/admins/has-admins');
        const data = await res.json();
        if (res.ok && data && data.hasAdmins === false) {
          state.token = '';
          state.admin = null;
          localStorage.removeItem('nodestack_token');
          localStorage.removeItem('nodestack_admin');
          openOnboardingModal();
          return;
        }
      } catch (e) {
        console.error('Failed to check admins:', e);
      }

      // 2. Check auth & verify token with backend
      if (!state.token) {
        openLoginModal();
        return;
      }

      try {
        const meRes = await fetch('/api/v1/control/admins/me', {
          headers: { Authorization: `Bearer ${state.token}` },
        });
        if (!meRes.ok) {
          logout();
          return;
        }
        const me = await meRes.json();
        if (me && me.email) {
          state.admin = me;
          localStorage.setItem('nodestack_admin', JSON.stringify(me));
          localStorage.setItem('nodestack_last_email', me.email);
          if (typeof updateAdminUserUI === 'function') updateAdminUserUI();
        }
      } catch (e) {
        logout();
        return;
      }

      // 3. Load App & Active MVP Context
      await fetchApps();
      await loadCollections();
      if (typeof fetchDatabaseStatus === "function") {
        fetchDatabaseStatus();
      }
      if (typeof fetchDemoStatus === 'function') {
        fetchDemoStatus();
      }
      if (typeof renderPluginNavItems === 'function') {
        renderPluginNavItems();
      }
      if (typeof loadWebhookStats === 'function') {
        loadWebhookStats();
      }
      if (typeof loadFunctionStats === 'function') {
        loadFunctionStats();
      }
      if (typeof loadFlows === 'function') {
        loadFlows();
      }
      if (typeof loadQueueStats === 'function') {
        loadQueueStats();
      }
      if (typeof loadCronStats === 'function') {
        loadCronStats();
      }
      if (typeof loadApiKeys === 'function') {
        loadApiKeys();
      }
      try {
        const pRes = await fetch(resolveV1ApiPath('/api/plugins'));
        if (pRes.ok) {
          const data = await pRes.json();
          if (data) {
            if (data.navItems) {
              state.pluginNavItems = data.navItems;
              if (typeof renderPluginNavItems === 'function') renderPluginNavItems();
            }
            if (data.catalog) {
              state.pluginCatalog = data.catalog;
            }
          }
        }
      } catch (_) {}
      initRealtime();
      if (typeof initRouter === 'function') {
        initRouter();
      }
      if (typeof parseUrlAndNavigate === 'function') {
        await parseUrlAndNavigate(true);
      } else if (typeof window !== 'undefined' && typeof window.parseUrlAndNavigate === 'function') {
        await window.parseUrlAndNavigate(true);
      } else {
        selectNav('home');
      }
    }


    function openLoginModal(emailPrefill) {
      const email = emailPrefill || (state.admin && state.admin.email) || localStorage.getItem('nodestack_last_email') || '';
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop">
          <div class="modal" style="max-width:400px;">
            <div style="display:flex; justify-content:center; margin-top:0.5rem; margin-bottom:0.75rem;">
              <div style="width:50px; height:50px; border-radius:12px; background:#0c0e14; border:1px solid rgba(59,130,246,0.4); display:flex; align-items:center; justify-content:center; box-shadow:0 6px 16px -2px rgba(59,130,246,0.35);">
                <img src="/_/icon.svg" width="34" height="34" alt="NodeStack" style="display:block;" />
              </div>
            </div>
            <div class="modal-header" style="justify-content:center; text-align:center;">
              <h2 class="modal-title">NodeStack Admin Login</h2>
            </div>
            <div class="modal-body">
              <div class="form-group">
                <label class="form-label">Admin Email</label>
                <input type="email" class="form-input" id="login-email" value="${escapeHtml(email)}" required ${email ? '' : 'autofocus'}>
              </div>
              <div class="form-group">
                <label class="form-label">Password</label>
                <input type="password" class="form-input" id="login-password" required ${email ? 'autofocus' : ''}>
              </div>
            </div>
            <div class="modal-footer">
              <button class="btn btn-primary" style="width:100%;" onclick="submitLogin()">Sign In</button>
            </div>
          </div>
        </div>
      `;
    }

    async function submitLogin() {
      const email = document.getElementById('login-email').value;
      const password = document.getElementById('login-password').value;

      try {
        const res = await api('/api/v1/control/admins/auth-with-password', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        });

        state.token = res.token;
        state.admin = res.admin;
        localStorage.setItem('nodestack_token', res.token);
        localStorage.setItem('nodestack_admin', JSON.stringify(res.admin));
        if (typeof updateAdminUserUI === 'function') updateAdminUserUI();
        if (res.admin?.email) {
          localStorage.setItem('nodestack_last_email', res.admin.email);
        }
        if (typeof updateAdminUserUI === 'function') updateAdminUserUI();

        closeModal();
        if (typeof fetchApps === 'function') {
          await fetchApps();
        }
        await loadCollections();
        if (typeof renderPluginNavItems === 'function') renderPluginNavItems();
        if (typeof loadWebhookStats === 'function') loadWebhookStats();
        if (typeof loadFunctionStats === 'function') loadFunctionStats();
        if (typeof loadFlows === 'function') loadFlows();
        if (typeof loadQueueStats === 'function') loadQueueStats();
        if (typeof loadCronStats === 'function') loadCronStats();
        initRealtime();
        if (typeof parseUrlAndNavigate === 'function') {
          await parseUrlAndNavigate(false);
        } else if (typeof window !== 'undefined' && typeof window.parseUrlAndNavigate === 'function') {
          await window.parseUrlAndNavigate(false);
        } else {
          selectNav('home');
        }
        toast('Logged in successfully', 'success');
      } catch (e) {
        toast(e.message, 'error');
      }
    }

    function openOnboardingModal() {
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop">
          <div class="modal" style="max-width:440px;">
            <div style="display:flex; align-items:center; gap:0.85rem; margin-bottom:0.75rem;">
              <div style="width:46px; height:46px; border-radius:12px; background:#0c0e14; border:1px solid rgba(59,130,246,0.4); display:flex; align-items:center; justify-content:center; box-shadow:0 6px 16px -2px rgba(59,130,246,0.35); flex-shrink:0;">
                <img src="/_/icon.svg" width="30" height="30" alt="NodeStack" style="display:block;" />
              </div>
              <div>
                <h2 class="modal-title">Welcome to NodeStack 👋</h2>
                <span style="color:var(--text-muted); font-size:12px;">Create your first Superuser</span>
              </div>
            </div>
            <div class="modal-body">
              <p style="color:var(--text-muted); font-size:13px; line-height:1.4;">
                Create your first Superuser / Administrator account to take control of your backend:
              </p>
              <div class="form-group">
                <label class="form-label">Admin Email *</label>
                <input type="email" class="form-input" id="onboard-email" placeholder="admin@example.com" required>
              </div>
              <div class="form-group">
                <label class="form-label">Password * (min 8 characters)</label>
                <input type="password" class="form-input" id="onboard-password" required>
              </div>
            </div>
            <div class="modal-footer">
              <button class="btn btn-primary" style="width:100%;" onclick="submitOnboarding()">Create Admin Account & Launch</button>
            </div>
          </div>
        </div>
      `;
    }

    async function submitOnboarding() {
      const email = document.getElementById('onboard-email').value;
      const password = document.getElementById('onboard-password').value;

      try {
        const res = await api('/api/v1/control/admins/create-initial', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        });

        state.token = res.token;
        state.admin = res.admin;
        localStorage.setItem('nodestack_token', res.token);
        localStorage.setItem('nodestack_admin', JSON.stringify(res.admin));
        if (typeof updateAdminUserUI === 'function') updateAdminUserUI();

        closeModal();
        if (typeof fetchApps === 'function') {
          await fetchApps();
        }
        await loadCollections();
        if (typeof renderPluginNavItems === 'function') renderPluginNavItems();
        if (typeof loadWebhookStats === 'function') loadWebhookStats();
        if (typeof loadFunctionStats === 'function') loadFunctionStats();
        if (typeof loadFlows === 'function') loadFlows();
        if (typeof loadQueueStats === 'function') loadQueueStats();
        if (typeof loadCronStats === 'function') loadCronStats();
        initRealtime();
        if (typeof parseUrlAndNavigate === 'function') {
          await parseUrlAndNavigate(false);
        } else if (typeof window !== 'undefined' && typeof window.parseUrlAndNavigate === 'function') {
          await window.parseUrlAndNavigate(false);
        } else {
          selectNav('home');
        }
        toast('Admin account created! Welcome to NodeStack.', 'success');
      } catch (e) {
        toast(e.message, 'error');
      }
    }

    function logout() {
      const lastEmail = state.admin?.email || localStorage.getItem('nodestack_last_email') || '';
      if (lastEmail) {
        localStorage.setItem('nodestack_last_email', lastEmail);
      }
      state.token = '';
      state.admin = null;
      localStorage.removeItem('nodestack_token');
      localStorage.removeItem('nodestack_admin');
      if (typeof closeUserMenu === 'function') closeUserMenu(false);
      if (typeof updateAdminUserUI === 'function') updateAdminUserUI();
      if (state.realtimeEventSource) {
        state.realtimeEventSource.close();
      }
      openLoginModal(lastEmail);
    }
