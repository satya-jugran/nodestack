// ==========================================
// IAM Users Management Tab & Slide-Over Drawer
// ==========================================

const iamUsersState = {
  users: [],
  totalItems: 0,
  totalUsersCount: 0,
  totalPages: 1,
  page: 1,
  perPage: 25,
  loaded: false,
  loading: false,
  search: '',
  filterSource: 'all', // 'all' | 'local' | 'oauth2' | 'external_oidc'
  filterStatus: 'all', // 'all' | 'active' | 'disabled' | 'verified' | 'unverified'
  filterRoleId: '',
  editingUser: null, // null | { isNew, id, email, displayName, avatar, verified, disabled, authSource, hasPassword, metadataText, metadataError, roleIds: Set, identities: [], loadingDetail }
  saving: false,
  availableRoles: [],
};

if (typeof window !== 'undefined') {
  window.iamUsersState = iamUsersState;
}

function getIamUsersApiPrefix() {
  return '/api/auth/users';
}

function updateIamUsersTabBadge() {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('auth-tab-users-count');
  if (!el) return;
  const count = Number(iamUsersState.totalUsersCount || 0);
  el.textContent = String(count);
  el.style.display = count > 0 ? 'inline-block' : 'none';
}

function resetIamUsersState() {
  iamUsersState.users = [];
  iamUsersState.totalItems = 0;
  iamUsersState.totalUsersCount = 0;
  iamUsersState.totalPages = 1;
  iamUsersState.page = 1;
  iamUsersState.loaded = false;
  iamUsersState.search = '';
  iamUsersState.filterSource = 'all';
  iamUsersState.filterStatus = 'all';
  iamUsersState.filterRoleId = '';
  iamUsersState.editingUser = null;
  iamUsersState.availableRoles = [];
  updateIamUsersTabBadge();
}

async function loadIamUsers(pageOrOptions) {
  let silent = false;
  let refreshTotal = false;
  if (pageOrOptions && typeof pageOrOptions === 'object') {
    silent = Boolean(pageOrOptions.silent);
    refreshTotal = Boolean(pageOrOptions.refreshTotal);
    if (pageOrOptions.page !== undefined) {
      iamUsersState.page = Math.max(1, Number(pageOrOptions.page) || 1);
    }
  } else if (pageOrOptions !== undefined) {
    iamUsersState.page = Math.max(1, Number(pageOrOptions) || 1);
  }
  iamUsersState.loading = true;
  if (!silent) {
    renderIamUsersView();
  }

  try {
    const params = new URLSearchParams();
    params.set('page', String(iamUsersState.page));
    params.set('perPage', String(iamUsersState.perPage));
    const hasSearch = Boolean(iamUsersState.search && iamUsersState.search.trim());
    const hasFilter =
      hasSearch ||
      (iamUsersState.filterSource && iamUsersState.filterSource !== 'all') ||
      (iamUsersState.filterStatus && iamUsersState.filterStatus !== 'all') ||
      Boolean(iamUsersState.filterRoleId);
    if (hasSearch) {
      params.set('search', iamUsersState.search.trim());
    }
    if (iamUsersState.filterSource && iamUsersState.filterSource !== 'all') {
      params.set('authSource', iamUsersState.filterSource);
    }
    if (iamUsersState.filterStatus && iamUsersState.filterStatus !== 'all') {
      params.set('status', iamUsersState.filterStatus);
    }
    if (iamUsersState.filterRoleId) {
      params.set('roleId', iamUsersState.filterRoleId);
    }

    const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';
    const [usersRes, rolesRes, unfilteredTotalRes] = await Promise.all([
      api(`${getIamUsersApiPrefix()}?${params.toString()}`),
      activeMode !== 'external_oidc'
        ? api('/api/auth/roles').catch(() => ({ items: [] }))
        : Promise.resolve({ items: [] }),
      hasFilter && (refreshTotal || !iamUsersState.loaded)
        ? api(`${getIamUsersApiPrefix()}?page=1&perPage=1`).catch(() => null)
        : Promise.resolve(null),
    ]);

    iamUsersState.users = Array.isArray(usersRes?.items) ? usersRes.items : [];
    iamUsersState.totalItems = Number(usersRes?.totalItems ?? iamUsersState.users.length);
    if (!hasFilter) {
      iamUsersState.totalUsersCount = iamUsersState.totalItems;
    } else if (unfilteredTotalRes && Number.isFinite(Number(unfilteredTotalRes.totalItems))) {
      iamUsersState.totalUsersCount = Number(unfilteredTotalRes.totalItems);
    }
    iamUsersState.totalPages = Math.max(1, Number(usersRes?.totalPages ?? 1));
    iamUsersState.page = Math.min(iamUsersState.page, iamUsersState.totalPages);
    iamUsersState.loaded = true;
    iamUsersState.availableRoles = Array.isArray(rolesRes?.items) ? rolesRes.items : [];
    if (activeMode !== 'external_oidc' && typeof rolesState !== 'undefined' && Array.isArray(rolesRes?.items)) {
      rolesState.roles = rolesRes.items;
      if (typeof updateRolesTabBadge === 'function') updateRolesTabBadge();
    }
    updateIamUsersTabBadge();
  } catch (err) {
    if (!silent && typeof toast === 'function') {
      toast('Failed to load IAM users: ' + (err.message || String(err)), 'error');
    }
  } finally {
    iamUsersState.loading = false;
    if (!silent) {
      renderIamUsersView();
    }
  }
}

let iamUsersSearchTimer = null;
function onIamUsersSearchInput(val) {
  iamUsersState.search = val;
  iamUsersState.page = 1;
  if (iamUsersSearchTimer) clearTimeout(iamUsersSearchTimer);
  iamUsersSearchTimer = setTimeout(() => {
    loadIamUsers(1);
  }, 220);
}

function clearIamUsersFilters() {
  iamUsersState.search = '';
  iamUsersState.filterSource = 'all';
  iamUsersState.filterStatus = 'all';
  iamUsersState.filterRoleId = '';
  iamUsersState.page = 1;
  loadIamUsers(1);
}

function formatIamUserSourceBadge(authSource) {
  const src = String(authSource || 'local').toLowerCase();
  if (src === 'external_oidc' || src === 'oidc') {
    return '<span class="badge app-switcher-auth-pill is-oidc" style="font-size: 10.5px;">OIDC</span>';
  }
  if (src === 'oauth2') {
    return '<span class="badge app-switcher-auth-pill is-hybrid" style="font-size: 10.5px;">OAuth2</span>';
  }
  return '<span class="badge app-switcher-default-badge" style="font-size: 10.5px;">Local</span>';
}

function formatIamUserDate(iso) {
  if (!iso) return '<span style="color: var(--text-muted);">Never</span>';
  try {
    return escapeHtml(new Date(iso).toLocaleString());
  } catch {
    return escapeHtml(String(iso));
  }
}

function renderIamUsersTableHtml() {
  if (iamUsersState.loading) {
    return '<div style="padding: 2rem; text-align: center; color: var(--text-muted);">Loading users...</div>';
  }

  const users = iamUsersState.users || [];
  if (users.length === 0) {
    const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';
    const hasFilters = Boolean(
      iamUsersState.search ||
      iamUsersState.filterSource !== 'all' ||
      iamUsersState.filterStatus !== 'all' ||
      iamUsersState.filterRoleId
    );
    return `
      <div style="padding: 2.5rem; text-align: center; color: var(--text-muted);">
        <p style="margin: 0 0 0.5rem 0; font-weight: 600; color: var(--text-heading);">
          ${hasFilters ? 'No matching users found' : 'No IAM users yet'}
        </p>
        <p style="margin: 0 0 1rem 0; font-size: 13px;">
          ${hasFilters
            ? 'Try adjusting or clearing your search and filter criteria.'
            : activeMode === 'external_oidc'
              ? 'External OIDC users are automatically provisioned here on their first verified token sign-in.'
              : 'Create your first user or enable self-registration under IAM → Identity.'}
        </p>
        ${hasFilters
          ? '<button type="button" class="btn btn-secondary btn-sm" onclick="clearIamUsersFilters()">Clear Filters</button>'
          : activeMode !== 'external_oidc'
            ? '<button type="button" class="btn btn-primary btn-sm" onclick="openIamUserDrawer(null)">+ Create First User</button>'
            : ''}
      </div>
    `;
  }

  return `
    <div tabindex="0" role="region" aria-label="IAM Users Directory" style="overflow-x: auto;">
      <table class="data-table" style="width: 100%; border-collapse: collapse;">
        <thead>
          <tr>
            <th scope="col" style="text-align: left; padding: 10px 14px;">User</th>
            <th scope="col" style="text-align: left; padding: 10px 14px;">Source</th>
            <th scope="col" style="text-align: left; padding: 10px 14px;">Status</th>
            <th scope="col" style="text-align: left; padding: 10px 14px;">Roles</th>
            <th scope="col" style="text-align: left; padding: 10px 14px;">Last Login</th>
            <th scope="col" style="text-align: right; padding: 10px 14px;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${users.map((u) => {
            const safeId = escapeHtml(u.id);
            const displayLabel = u.displayName || u.email || u.id;
            const roles = Array.isArray(u.roles) ? u.roles : [];
            return `
              <tr style="border-top: 1px solid var(--border-subtle);" data-user-id="${safeId}">
                <td style="padding: 11px 14px;">
                  <div style="font-weight: 600; color: var(--text-heading); font-size: 13.5px;">
                    ${escapeHtml(displayLabel)}
                  </div>
                  ${u.email && u.email !== displayLabel ? `
                    <div style="font-size: 12px; color: var(--text-main); margin-top: 1px;">${escapeHtml(u.email)}</div>
                  ` : ''}
                  <div style="font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); margin-top: 2px;">
                    <span style="cursor: pointer;" title="Click to copy User ID" onclick="copyTextToClipboard(${escapeHtml(JSON.stringify(u.id))})">${safeId}</span>
                  </div>
                </td>
                <td style="padding: 11px 14px; white-space: nowrap;">
                  ${formatIamUserSourceBadge(u.authSource)}
                  ${Number(u.identitiesCount || 0) > 0 ? `
                    <span class="badge" style="font-size: 10px; margin-left: 4px;" title="Linked external identities">${Number(u.identitiesCount)} linked</span>
                  ` : ''}
                </td>
                <td style="padding: 11px 14px; white-space: nowrap;">
                  <div style="display: flex; gap: 5px; flex-wrap: wrap;">
                    ${u.disabled
                      ? '<span class="badge badge-delete" style="font-size: 10.5px;">Disabled</span>'
                      : '<span class="badge badge-get" style="font-size: 10.5px;">Active</span>'}
                    ${u.verified
                      ? '<span class="badge" style="font-size: 10.5px; background: rgba(59, 130, 246, 0.14); color: #2563eb;">Verified</span>'
                      : '<span class="badge" style="font-size: 10.5px; background: rgba(148, 163, 184, 0.16); color: var(--text-muted);">Unverified</span>'}
                  </div>
                </td>
                <td style="padding: 11px 14px;">
                  ${u.authSource === 'external_oidc' ? `
                    <span style="font-size: 11.5px; color: var(--text-muted);">JWT Scopes</span>
                  ` : roles.length > 0 ? `
                    <div style="display: flex; gap: 4px; flex-wrap: wrap;">
                      ${roles.slice(0, 3).map((r) => `<span class="badge" style="font-size: 10.5px;">${escapeHtml(r.name)}</span>`).join('')}
                      ${roles.length > 3 ? `<span style="font-size: 11px; color: var(--text-muted);">+${roles.length - 3}</span>` : ''}
                    </div>
                  ` : '<span style="font-size: 12px; color: var(--text-muted);">—</span>'}
                </td>
                <td style="padding: 11px 14px; font-size: 12px; color: var(--text-muted); white-space: nowrap;">
                  ${formatIamUserDate(u.lastLoginAt)}
                </td>
                <td style="padding: 11px 14px; text-align: right; white-space: nowrap;">
                  <div style="display: inline-flex; gap: 5px; flex-wrap: wrap; justify-content: flex-end;">
                    <button type="button" class="btn btn-secondary btn-sm" onclick="openIamUserDrawer(${escapeHtml(JSON.stringify(u.id))})">Edit</button>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="openIamUserAccessFromRow(${escapeHtml(JSON.stringify(u.id))})">Access</button>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="toggleIamUserDisabled(${escapeHtml(JSON.stringify(u.id))}, ${!u.disabled})">${u.disabled ? 'Enable' : 'Disable'}</button>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="revokeIamUserSessions(${escapeHtml(JSON.stringify(u.id))})">Revoke</button>
                    <button type="button" class="btn btn-danger btn-sm" onclick="deleteIamUser(${escapeHtml(JSON.stringify(u.id))})">Delete</button>
                  </div>
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderIamUsersView() {
  const mount = document.getElementById('auth-users-mount');
  if (!mount) return;

  const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';
  const isOidcOnly = activeMode === 'external_oidc';
  const hasFilters = Boolean(
    iamUsersState.search ||
    iamUsersState.filterSource !== 'all' ||
    iamUsersState.filterStatus !== 'all' ||
    iamUsersState.filterRoleId
  );

  const total = iamUsersState.totalItems || 0;
  const start = total === 0 ? 0 : (iamUsersState.page - 1) * iamUsersState.perPage + 1;
  const end = Math.min(iamUsersState.page * iamUsersState.perPage, total);

  mount.innerHTML = `
    <div class="auth-page-container">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 14px; margin-bottom: 1rem; border-radius: 8px; background: var(--bg-card-hover); border: 1px solid var(--border-subtle); font-size: 12.5px; color: var(--text-muted);">
        <span>
          <strong>Tenant IAM Directory:</strong> Users below belong to the active application. To add or manage host-wide platform operators, open Super-Admins.
        </span>
        <button type="button" class="btn btn-secondary btn-sm" onclick="selectNav('admins')">Manage Super-Admins</button>
      </div>
      <div class="webhooks-header" style="margin-bottom: 1rem;">
        <div class="webhooks-title-area">
          <h2>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
            IAM Users
          </h2>
          <p>
            Unified principal directory (<code>_users</code>) spanning local accounts, social OAuth2 sign-ins, and JIT-provisioned External OIDC identities.
          </p>
        </div>
        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="loadIamUsers()">Refresh</button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            id="btn-create-iam-user"
            ${isOidcOnly ? 'disabled title="Users are JIT-provisioned automatically on first External OIDC sign-in"' : ''}
            onclick="openIamUserDrawer(null)"
          >+ Create User</button>
        </div>
      </div>

      ${isOidcOnly ? `
        <div class="card" style="padding: 0.75rem 1rem; margin-bottom: 1rem; background: rgba(59, 130, 246, 0.06); border: 1px solid rgba(59, 130, 246, 0.25); font-size: 12.5px; color: var(--text-main);">
          <strong>External OIDC Mode:</strong> Users are provisioned automatically on first verified OIDC token sign-in. You can inspect profiles, view linked identities, edit metadata, or disable/revoke accounts here.
        </div>
      ` : ''}

      <search class="card" style="display: block; padding: 0.85rem 1rem; margin-bottom: 1rem;">
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <input
            type="search"
            id="iam-users-search"
            class="form-input"
            aria-label="Search users by email, display name, or ID"
            style="flex: 1; min-width: 220px; max-width: 340px;"
            placeholder="Search email, name, or usr_ ID..."
            value="${escapeHtml(iamUsersState.search)}"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            oninput="onIamUsersSearchInput(this.value)"
          />
          <select
            id="iam-users-filter-source"
            class="form-select"
            aria-label="Filter by authentication source"
            style="width: auto; min-width: 140px;"
            onchange="iamUsersState.filterSource = this.value; loadIamUsers(1);"
          >
            <option value="all" ${iamUsersState.filterSource === 'all' ? 'selected' : ''}>All Sources</option>
            <option value="local" ${iamUsersState.filterSource === 'local' ? 'selected' : ''}>Local</option>
            <option value="oauth2" ${iamUsersState.filterSource === 'oauth2' ? 'selected' : ''}>OAuth2</option>
            <option value="external_oidc" ${iamUsersState.filterSource === 'external_oidc' ? 'selected' : ''}>External OIDC</option>
          </select>
          <select
            id="iam-users-filter-status"
            class="form-select"
            aria-label="Filter by account status"
            style="width: auto; min-width: 140px;"
            onchange="iamUsersState.filterStatus = this.value; loadIamUsers(1);"
          >
            <option value="all" ${iamUsersState.filterStatus === 'all' ? 'selected' : ''}>All Statuses</option>
            <option value="active" ${iamUsersState.filterStatus === 'active' ? 'selected' : ''}>Active</option>
            <option value="disabled" ${iamUsersState.filterStatus === 'disabled' ? 'selected' : ''}>Disabled</option>
            <option value="verified" ${iamUsersState.filterStatus === 'verified' ? 'selected' : ''}>Verified</option>
            <option value="unverified" ${iamUsersState.filterStatus === 'unverified' ? 'selected' : ''}>Unverified</option>
          </select>
          ${!isOidcOnly && (iamUsersState.availableRoles || []).length > 0 ? `
            <select
              id="iam-users-filter-role"
              class="form-select"
              aria-label="Filter by assigned role"
              style="width: auto; min-width: 150px;"
              onchange="iamUsersState.filterRoleId = this.value; loadIamUsers(1);"
            >
              <option value="">All Roles</option>
              ${iamUsersState.availableRoles.map((r) => `
                <option value="${escapeHtml(r.id)}" ${iamUsersState.filterRoleId === r.id ? 'selected' : ''}>${escapeHtml(r.name)}</option>
              `).join('')}
            </select>
          ` : ''}
          ${hasFilters ? '<button type="button" class="btn btn-secondary btn-sm" onclick="clearIamUsersFilters()">Clear Filters</button>' : ''}
        </div>
      </search>

      <div class="card" id="iam-users-table-mount">
        ${renderIamUsersTableHtml()}
        ${total > 0 ? `
          <div style="display: flex; align-items: center; justify-content: space-between; padding: 0.75rem 1rem; border-top: 1px solid var(--border-subtle); font-size: 12px; color: var(--text-muted); flex-wrap: wrap; gap: 8px;">
            <span>Showing <strong>${start}–${end}</strong> of <strong>${total}</strong> users</span>
            <div style="display: flex; align-items: center; gap: 6px;">
              <button type="button" class="btn btn-secondary btn-sm" ${iamUsersState.page <= 1 ? 'disabled' : ''} onclick="loadIamUsers(${iamUsersState.page - 1})">Previous</button>
              <span>Page ${iamUsersState.page} of ${iamUsersState.totalPages}</span>
              <button type="button" class="btn btn-secondary btn-sm" ${iamUsersState.page >= iamUsersState.totalPages ? 'disabled' : ''} onclick="loadIamUsers(${iamUsersState.page + 1})">Next</button>
            </div>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

function openIamUserAccessFromRow(userId) {
  const u = (iamUsersState.users || []).find((item) => item.id === userId) || { id: userId };
  if (typeof openUserAccessDrawer === 'function') {
    openUserAccessDrawer(u);
  }
}

function handleIamUserDrawerKeyDown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    closeIamUserDrawer();
  }
}

function closeIamUserDrawer() {
  iamUsersState.editingUser = null;
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleIamUserDrawerKeyDown);
  }
  const root = document.getElementById('drawer-root');
  if (root && document.getElementById('iam-user-drawer-panel')) {
    root.innerHTML = '';
  }
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(false);
  }
}

async function openIamUserDrawer(userId) {
  const isNew = !userId;
  const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';

  iamUsersState.editingUser = {
    isNew,
    id: userId || null,
    email: '',
    displayName: '',
    avatar: '',
    password: '',
    verified: false,
    disabled: false,
    authSource: activeMode === 'external_oidc' ? 'external_oidc' : 'local',
    hasPassword: false,
    metadataText: '{}',
    metadataError: '',
    roleIds: new Set(),
    identities: [],
    loadingDetail: !isNew,
    error: '',
  };

  renderIamUserDrawer();
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(true);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleIamUserDrawerKeyDown);
    window.addEventListener('keydown', handleIamUserDrawerKeyDown);
  }

  if (isNew) {
    if (activeMode !== 'external_oidc' && iamUsersState.availableRoles.length === 0) {
      try {
        const rolesRes = await api('/api/auth/roles');
        iamUsersState.availableRoles = Array.isArray(rolesRes?.items) ? rolesRes.items : [];
        if (iamUsersState.editingUser?.isNew) renderIamUserDrawer();
      } catch {}
    }
    return;
  }

  try {
    const [detail, idRes] = await Promise.all([
      api(`${getIamUsersApiPrefix()}/${encodeURIComponent(userId)}`),
      api(`${getIamUsersApiPrefix()}/${encodeURIComponent(userId)}/identities`).catch(() => ({ items: [] })),
    ]);

    if (!iamUsersState.editingUser || iamUsersState.editingUser.id !== userId) return;

    iamUsersState.editingUser.email = detail.email || '';
    iamUsersState.editingUser.displayName = detail.displayName || '';
    iamUsersState.editingUser.avatar = detail.avatar || '';
    iamUsersState.editingUser.verified = Boolean(detail.verified);
    iamUsersState.editingUser.disabled = Boolean(detail.disabled);
    iamUsersState.editingUser.authSource = detail.authSource || 'local';
    iamUsersState.editingUser.hasPassword = Boolean(detail.hasPassword);
    iamUsersState.editingUser.metadataText = JSON.stringify(detail.metadata || {}, null, 2);
    iamUsersState.editingUser.roleIds = new Set(Array.isArray(detail.roleIds) ? detail.roleIds : []);
    iamUsersState.editingUser.identities = Array.isArray(idRes?.items)
      ? idRes.items
      : (Array.isArray(detail.identities) ? detail.identities : []);
    iamUsersState.editingUser.loadingDetail = false;
    renderIamUserDrawer();
  } catch (err) {
    if (!iamUsersState.editingUser || iamUsersState.editingUser.id !== userId) return;
    iamUsersState.editingUser.loadingDetail = false;
    iamUsersState.editingUser.error = err.message || String(err);
    renderIamUserDrawer();
  }
}

function validateIamUserMetadataInput(el, showError) {
  const ed = iamUsersState.editingUser;
  if (!ed || !el) return true;
  const raw = String(el.value || '').trim();
  const errEl = document.getElementById('iam-user-metadata-error');

  if (!raw) {
    ed.metadataText = '{}';
    ed.metadataError = '';
    el.removeAttribute('aria-invalid');
    if (errEl) {
      errEl.textContent = '';
      errEl.style.display = 'none';
    }
    return true;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Metadata must be a JSON object (e.g. {"plan": "pro"})');
    }
    ed.metadataText = el.value;
    ed.metadataError = '';
    el.removeAttribute('aria-invalid');
    if (errEl) {
      errEl.textContent = '';
      errEl.style.display = 'none';
    }
    return true;
  } catch (e) {
    ed.metadataText = el.value;
    const msg = e.message || 'Invalid JSON syntax';
    if (showError) {
      ed.metadataError = msg;
      el.setAttribute('aria-invalid', 'true');
      if (errEl) {
        errEl.textContent = msg;
        errEl.style.display = 'block';
      }
    }
    return false;
  }
}

function toggleIamUserPasswordVisibility() {
  const input = document.getElementById('iam-user-password');
  const btn = document.getElementById('iam-user-password-toggle');
  if (!input || !btn) return;
  const nextVisible = input.type === 'password';
  input.type = nextVisible ? 'text' : 'password';
  btn.setAttribute('aria-pressed', nextVisible ? 'true' : 'false');
  btn.textContent = nextVisible ? 'Hide' : 'Show';
}

function renderIamUserDrawer() {
  const ed = iamUsersState.editingUser;
  if (!ed) return;

  let root = document.getElementById('drawer-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'drawer-root';
    document.body.appendChild(root);
  }

  const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';
  const minPwLen = Math.max(8, Number(state?.activeApp?.authConfig?.minPasswordLength || 8));
  const isOidcUser = ed.authSource === 'external_oidc' || activeMode === 'external_oidc';

  root.innerHTML = `
    <div id="iam-user-drawer-backdrop" class="drawer-backdrop open" onclick="if(event.target===this) closeIamUserDrawer()"></div>
    <aside
      id="iam-user-drawer-panel"
      class="record-drawer webhook-drawer open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="iam-user-drawer-title"
      tabindex="-1"
      style="width: 560px; max-width: 96vw;"
    >
      <div class="drawer-header">
        <div class="drawer-title-area" style="display: flex; align-items: center; gap: 11px; min-width: 0;">
          <div style="width: 36px; height: 36px; border-radius: 9px; background: var(--bg-input); border: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          </div>
          <div style="min-width: 0;">
            <h2 id="iam-user-drawer-title" class="drawer-title" style="margin: 0; font-size: 15px;">
              ${ed.isNew ? 'Create IAM User' : 'Edit IAM User'}
            </h2>
            <div style="font-size: 11.5px; color: var(--text-muted); margin-top: 2px; font-family: var(--font-mono);">
              ${ed.isNew ? 'New _users principal' : escapeHtml(ed.id || '')}
            </div>
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" onclick="closeIamUserDrawer()" aria-label="Close drawer">✕</button>
      </div>

      <form id="iam-user-drawer-form" aria-labelledby="iam-user-drawer-title" onsubmit="saveIamUserDrawer(event)" style="display: flex; flex-direction: column; flex: 1; min-height: 0;" novalidate>
        <div class="drawer-body" style="flex: 1; overflow-y: auto; gap: 1rem; padding: 1.25rem 1.4rem;">
          ${ed.loadingDetail ? `
            <div style="padding: 2rem; text-align: center; color: var(--text-muted);">Loading user details...</div>
          ` : ed.error ? `
            <div role="alert" style="padding: 0.9rem 1rem; border-radius: 8px; background: rgba(239, 68, 68, 0.08); border: 1px solid rgba(239, 68, 68, 0.25); color: #dc2626; font-size: 12.5px;">
              ${escapeHtml(ed.error)}
            </div>
          ` : `
            <div id="iam-user-form-error" role="alert" aria-live="polite" style="display: none; padding: 0.75rem 0.9rem; border-radius: 7px; background: rgba(239, 68, 68, 0.08); border: 1px solid rgba(239, 68, 68, 0.25); color: #dc2626; font-size: 12.5px;"></div>

            <div class="form-group" style="margin: 0;">
              <label class="form-label" for="iam-user-email">Email ${ed.isNew ? '<span aria-hidden="true">*</span>' : ''}</label>
              <input
                type="email"
                id="iam-user-email"
                name="email"
                class="form-input"
                autocomplete="email"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                placeholder="user@example.com"
                value="${escapeHtml(ed.email)}"
                ${ed.isNew ? 'required' : ''}
              />
            </div>

            <div class="form-group" style="margin: 0;">
              <label class="form-label" for="iam-user-display-name">Display Name</label>
              <input
                type="text"
                id="iam-user-display-name"
                name="displayName"
                class="form-input"
                autocomplete="name"
                placeholder="Jane Doe"
                value="${escapeHtml(ed.displayName)}"
              />
            </div>

            <div class="form-group" style="margin: 0;">
              <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
                <label class="form-label" for="iam-user-password" style="margin: 0;">
                  ${ed.isNew ? 'Password <span aria-hidden="true">*</span>' : 'Reset Password (Optional)'}
                </label>
                ${!isOidcUser ? `
                  <button type="button" id="iam-user-password-toggle" class="btn btn-secondary btn-sm" aria-pressed="false" style="padding: 1px 7px; font-size: 11px;" onclick="toggleIamUserPasswordVisibility()">Show</button>
                ` : ''}
              </div>
              <input
                type="password"
                id="iam-user-password"
                name="password"
                class="form-input"
                autocomplete="new-password"
                minlength="${minPwLen}"
                aria-describedby="iam-user-password-hint"
                placeholder="${isOidcUser ? 'Managed by External OIDC provider' : (ed.isNew ? `Minimum ${minPwLen} characters` : 'Leave blank to keep current password')}"
                ${isOidcUser ? 'disabled' : (ed.isNew ? 'required' : '')}
              />
              <div id="iam-user-password-hint" style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">
                ${isOidcUser
                  ? 'External OIDC accounts authenticate via your Identity Provider and cannot set local passwords.'
                  : `Minimum ${minPwLen} characters. Changing a password immediately rotates active sessions.`}
              </div>
            </div>

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; padding: 0.75rem 0.9rem; border-radius: 8px; background: var(--bg-input); border: 1px solid var(--border-subtle);">
              <label style="display: inline-flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer;">
                <input type="checkbox" id="iam-user-verified" name="verified" ${ed.verified ? 'checked' : ''} style="width: 15px; height: 15px; accent-color: var(--accent-primary);" />
                <span>Email Verified</span>
              </label>
              <label style="display: inline-flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer;">
                <input type="checkbox" id="iam-user-disabled" name="disabled" ${ed.disabled ? 'checked' : ''} style="width: 15px; height: 15px; accent-color: #ef4444;" />
                <span>Account Disabled</span>
              </label>
            </div>

            ${ed.isNew && activeMode !== 'external_oidc' && (iamUsersState.availableRoles || []).length > 0 ? `
              <fieldset style="border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.8rem 0.95rem; margin: 0;">
                <legend class="form-label" style="padding: 0 4px; margin-bottom: 0; font-size: 12px;">Initial Local Roles (Optional)</legend>
                <div style="display: flex; flex-wrap: wrap; gap: 10px 16px; margin-top: 6px;">
                  ${iamUsersState.availableRoles.map((role) => `
                    <label style="display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; cursor: pointer;">
                      <input type="checkbox" class="iam-user-init-role-cb" value="${escapeHtml(role.id)}" ${ed.roleIds.has(role.id) ? 'checked' : ''} style="width: 14px; height: 14px; accent-color: var(--accent-primary);" />
                      <span>${escapeHtml(role.name)}</span>
                    </label>
                  `).join('')}
                </div>
              </fieldset>
            ` : ''}

            <div class="form-group" style="margin: 0;">
              <label class="form-label" for="iam-user-metadata">Metadata (JSON Object)</label>
              <textarea
                id="iam-user-metadata"
                name="metadata"
                class="form-textarea"
                rows="4"
                aria-describedby="iam-user-metadata-error"
                style="font-family: var(--font-mono); font-size: 12px; width: 100%;"
                oninput="validateIamUserMetadataInput(this, false)"
                onblur="validateIamUserMetadataInput(this, true)"
              >${escapeHtml(ed.metadataText)}</textarea>
              <div id="iam-user-metadata-error" role="alert" style="display: ${ed.metadataError ? 'block' : 'none'}; color: #dc2626; font-size: 11.5px; margin-top: 4px;">
                ${escapeHtml(ed.metadataError || '')}
              </div>
            </div>

            ${!ed.isNew ? `
              <hr style="border: none; border-top: 1px solid var(--border-subtle); margin: 0;" />
              <div style="display: flex; flex-direction: column; gap: 0.6rem;">
                <div class="drawer-section-title" style="margin: 0;">Linked External Identities (${(ed.identities || []).length})</div>
                ${(ed.identities || []).length === 0 ? `
                  <div style="font-size: 12px; color: var(--text-muted);">No external OAuth2 or OIDC identities linked to this user.</div>
                ` : `
                  <div style="display: flex; flex-direction: column; gap: 6px;">
                    ${ed.identities.map((ident) => `
                      <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0.6rem 0.75rem; border-radius: 7px; background: var(--bg-input); border: 1px solid var(--border-subtle);">
                        <div style="min-width: 0;">
                          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                            <span class="badge" style="font-size: 10px;">${escapeHtml(ident.providerType)}</span>
                            <strong style="font-size: 12.5px; color: var(--text-heading);">${escapeHtml(ident.provider)}</strong>
                          </div>
                          <div style="font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); margin-top: 2px; overflow: hidden; text-overflow: ellipsis;">
                            ${escapeHtml(ident.issuer)} · ${escapeHtml(ident.subject)}
                          </div>
                          ${ident.email ? `<div style="font-size: 11px; color: var(--text-muted);">${escapeHtml(ident.email)}</div>` : ''}
                        </div>
                        <button
                          type="button"
                          class="btn btn-danger btn-sm"
                          style="font-size: 11px; flex-shrink: 0;"
                          onclick="unlinkIamUserIdentity(${escapeHtml(JSON.stringify(ed.id))}, ${escapeHtml(JSON.stringify(ident.id))}, ${escapeHtml(JSON.stringify(ident.provider))})"
                        >Unlink</button>
                      </div>
                    `).join('')}
                  </div>
                `}
              </div>
            ` : ''}
          `}
        </div>

        <div class="drawer-footer" style="padding: 0.9rem 1.4rem; border-top: 1px solid var(--border-subtle); display: flex; justify-content: flex-end; gap: 0.65rem; background: var(--bg-card);">
          <button type="button" class="btn btn-secondary btn-sm" onclick="closeIamUserDrawer()">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm" id="btn-save-iam-user" ${ed.loadingDetail || iamUsersState.saving ? 'disabled' : ''}>
            ${iamUsersState.saving ? 'Saving...' : (ed.isNew ? 'Create User' : 'Save Changes')}
          </button>
        </div>
      </form>
    </aside>
  `;
}

async function saveIamUserDrawer(event) {
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  const ed = iamUsersState.editingUser;
  if (!ed || iamUsersState.saving) return;

  const formErrEl = document.getElementById('iam-user-form-error');
  const setFormError = (msg, focusEl) => {
    if (formErrEl) {
      formErrEl.textContent = msg;
      formErrEl.style.display = 'block';
    }
    if (focusEl && typeof focusEl.focus === 'function') focusEl.focus();
  };
  if (formErrEl) {
    formErrEl.style.display = 'none';
    formErrEl.textContent = '';
  }

  const emailEl = document.getElementById('iam-user-email');
  const nameEl = document.getElementById('iam-user-display-name');
  const passEl = document.getElementById('iam-user-password');
  const verifiedEl = document.getElementById('iam-user-verified');
  const disabledEl = document.getElementById('iam-user-disabled');
  const metaEl = document.getElementById('iam-user-metadata');

  const email = String(emailEl?.value || '').trim();
  const displayName = String(nameEl?.value || '').trim();
  const password = String(passEl?.value || '');
  const verified = Boolean(verifiedEl?.checked);
  const disabled = Boolean(disabledEl?.checked);

  if (ed.isNew && (!email || !email.includes('@'))) {
    setFormError('A valid email address is required.', emailEl);
    return;
  }
  if (ed.isNew && !password) {
    setFormError('Password is required when creating a local user.', passEl);
    return;
  }
  if (!validateIamUserMetadataInput(metaEl, true)) {
    setFormError('Please fix invalid JSON in Metadata before saving.', metaEl);
    return;
  }

  let metadata = {};
  const metaRaw = String(metaEl?.value || '').trim();
  if (metaRaw) {
    metadata = JSON.parse(metaRaw);
  }

  iamUsersState.saving = true;
  const saveBtn = document.getElementById('btn-save-iam-user');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';
  }

  try {
    if (ed.isNew) {
      const roleIds = Array.from(document.querySelectorAll('.iam-user-init-role-cb:checked')).map((cb) => cb.value);
      await api(getIamUsersApiPrefix(), {
        method: 'POST',
        body: JSON.stringify({
          email,
          password,
          displayName: displayName || null,
          verified,
          disabled,
          metadata,
          ...(roleIds.length > 0 ? { roleIds } : {}),
        }),
      });
      if (typeof toast === 'function') toast(`Created user "${email}"`, 'success');
    } else {
      const payload = {
        displayName: displayName || null,
        verified,
        disabled,
        metadata,
      };
      if (email) payload.email = email;
      if (password && !passEl?.disabled) payload.password = password;
      await api(`${getIamUsersApiPrefix()}/${encodeURIComponent(ed.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      if (typeof toast === 'function') toast('User updated', 'success');
    }

    closeIamUserDrawer();
    await loadIamUsers({ refreshTotal: true });
  } catch (err) {
    setFormError(err.message || String(err));
  } finally {
    iamUsersState.saving = false;
    const btnAfter = document.getElementById('btn-save-iam-user');
    if (btnAfter) {
      btnAfter.disabled = false;
      btnAfter.textContent = ed.isNew ? 'Create User' : 'Save Changes';
    }
  }
}

async function toggleIamUserDisabled(userId, nextDisabled) {
  const user = (iamUsersState.users || []).find((u) => u.id === userId);
  const label = escapeHtml(user?.email || user?.displayName || userId);
  if (nextDisabled) {
    const confirmed = typeof showConfirmDialog === 'function'
      ? await showConfirmDialog({
          title: 'Disable User Account',
          message: `Disable account <strong>${label}</strong>?`,
          messageText: `Disable account ${user?.email || userId}? Active JWTs and realtime sessions will be terminated immediately.`,
          warning: 'Active JWTs and SSE streams for this user will be invalidated immediately, and future sign-ins will be rejected with 403 ACCOUNT_DISABLED.',
          warningType: 'warning',
          confirmText: 'Disable User',
          cancelText: 'Cancel',
          variant: 'danger',
          icon: '⚠️',
        })
      : (typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm(`Disable user ${user?.email || userId}?`)
          : true);
    if (!confirmed) return;
  }

  try {
    await api(`${getIamUsersApiPrefix()}/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ disabled: Boolean(nextDisabled) }),
    });
    if (typeof toast === 'function') {
      toast(nextDisabled ? 'User disabled and sessions terminated' : 'User re-enabled', 'success');
    }
    await loadIamUsers();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to update user status: ' + (err.message || String(err)), 'error');
    }
  }
}

async function revokeIamUserSessions(userId) {
  const user = (iamUsersState.users || []).find((u) => u.id === userId);
  const label = escapeHtml(user?.email || user?.displayName || userId);
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: 'Revoke User Sessions',
        message: `Revoke all active sessions for <strong>${label}</strong>?`,
        messageText: `Revoke all active sessions for ${user?.email || userId}?`,
        warning: 'The user will be signed out across all devices and active realtime connections immediately.',
        warningType: 'warning',
        confirmText: 'Revoke Sessions',
        cancelText: 'Cancel',
        variant: 'danger',
        icon: '🔒',
      })
    : (typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(`Revoke all active sessions for ${user?.email || userId}?`)
        : true);
  if (!confirmed) return;

  try {
    await api(`${getIamUsersApiPrefix()}/${encodeURIComponent(userId)}/revoke-sessions`, {
      method: 'POST',
    });
    if (typeof toast === 'function') toast('All user sessions revoked', 'success');
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to revoke sessions: ' + (err.message || String(err)), 'error');
    }
  }
}

async function deleteIamUser(userId) {
  const user = (iamUsersState.users || []).find((u) => u.id === userId);
  const label = escapeHtml(user?.email || user?.displayName || userId);
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: 'Delete IAM User',
        message: `Permanently delete user <strong>${label}</strong>?`,
        messageText: `Permanently delete user ${user?.email || userId}?`,
        warning: 'This will permanently delete the user account, all linked external identities, assigned roles, and direct permissions. This action cannot be undone.',
        warningType: 'danger',
        confirmText: 'Delete User',
        cancelText: 'Cancel',
        variant: 'danger',
        icon: '⚠️',
      })
    : (typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(`Permanently delete user ${user?.email || userId}?`)
        : true);
  if (!confirmed) return;

  try {
    await api(`${getIamUsersApiPrefix()}/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    });
    if (typeof toast === 'function') toast('User deleted permanently', 'success');
    await loadIamUsers({ refreshTotal: true });
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to delete user: ' + (err.message || String(err)), 'error');
    }
  }
}

async function unlinkIamUserIdentity(userId, identityId, providerName) {
  const safeProv = escapeHtml(providerName || identityId);
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: 'Unlink External Identity',
        message: `Unlink <strong>${safeProv}</strong> identity from this user?`,
        messageText: `Unlink ${providerName || identityId} from this user?`,
        warning: 'The user will no longer be able to sign in with this external provider link unless re-linked.',
        warningType: 'warning',
        confirmText: 'Unlink Identity',
        cancelText: 'Cancel',
        variant: 'danger',
        icon: '🔗',
      })
    : (typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(`Unlink ${providerName || identityId}?`)
        : true);
  if (!confirmed) return;

  try {
    await api(`${getIamUsersApiPrefix()}/${encodeURIComponent(userId)}/identities/${encodeURIComponent(identityId)}`, {
      method: 'DELETE',
    });
    if (typeof toast === 'function') toast('External identity unlinked', 'success');
    await openIamUserDrawer(userId);
    await loadIamUsers();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to unlink identity: ' + (err.message || String(err)), 'error');
    }
  }
}

if (typeof window !== 'undefined') {
  window.iamUsersState = iamUsersState;
  window.resetIamUsersState = resetIamUsersState;
  window.updateIamUsersTabBadge = updateIamUsersTabBadge;
  window.loadIamUsers = loadIamUsers;
  window.renderIamUsersView = renderIamUsersView;
  window.onIamUsersSearchInput = onIamUsersSearchInput;
  window.clearIamUsersFilters = clearIamUsersFilters;
  window.openIamUserDrawer = openIamUserDrawer;
  window.closeIamUserDrawer = closeIamUserDrawer;
  window.saveIamUserDrawer = saveIamUserDrawer;
  window.validateIamUserMetadataInput = validateIamUserMetadataInput;
  window.toggleIamUserPasswordVisibility = toggleIamUserPasswordVisibility;
  window.openIamUserAccessFromRow = openIamUserAccessFromRow;
  window.toggleIamUserDisabled = toggleIamUserDisabled;
  window.revokeIamUserSessions = revokeIamUserSessions;
  window.deleteIamUser = deleteIamUser;
  window.unlinkIamUserIdentity = unlinkIamUserIdentity;
}
