// ==========================================
// Resource Access Switchboard & Canonical Scopes
// ==========================================

const ACCESS_RESOURCE_LABELS = {
  collection: 'Collection',
  function: 'Function',
  flow: 'Flow',
  queue: 'Queue',
  cron: 'Cron Schedule',
  app: 'App Admin',
};

const ACCESS_SUBJECT_LABELS = {
  public: 'Public',
  authenticated: 'Authenticated',
  permissioned: 'Permissioned',
};

const POLICY_ACTIONS_BY_TYPE = {
  collection: ['list', 'view', 'create', 'update', 'delete', 'export', 'import'],
  function: ['invoke'],
  flow: ['execute'],
  queue: ['send', 'read', 'delete'],
  cron: ['read', 'trigger'],
  app: ['admin'],
};

const policiesState = {
  resources: [],
  catalog: null,
  loading: false,
  filterResourceType: '',
  filterStatus: 'all', // 'all' | 'allowed' | 'denied'
  search: '',
  editingResource: null, // { resourceId, resourceType, resourceName, displayName, enabled, rules: [...], meta }
  simResult: null,
  showCatalog: false,
  showSimulator: false,
};

if (typeof window !== 'undefined') {
  window.policiesState = policiesState;
}

function getPoliciesApiPrefix() {
  return '/api/auth';
}

function computeCanonicalScope(resourceType, resourceName, action, rowScope) {
  const act = String(action || '').trim().toLowerCase();
  if (resourceType === 'app') return 'app:admin';
  const cleanName = String(resourceName || '').trim().toLowerCase();
  if (resourceType === 'collection' && rowScope === 'filtered') {
    return `${resourceType}:${cleanName}:${act}:own`;
  }
  return `${resourceType}:${cleanName}:${act}`;
}

function computeRuleCanonicalScopes(resourceType, resourceName, rule) {
  if (!rule || rule.subject !== 'permissioned') return [];
  const rowScope = resourceType === 'collection' && rule.rowScope === 'filtered' ? 'filtered' : 'all';
  const out = [];
  for (const act of rule.actions || []) {
    const s = computeCanonicalScope(resourceType, resourceName, act, rowScope);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

function computeResourceCanonicalScopes(resourceType, resourceName, rules) {
  const out = [];
  for (const r of rules || []) {
    for (const s of computeRuleCanonicalScopes(resourceType, resourceName, r)) {
      if (!out.includes(s)) out.push(s);
    }
  }
  return out;
}

async function loadPolicies() {
  policiesState.loading = true;
  renderPoliciesView();
  try {
    const [accRes, catRes] = await Promise.all([
      api(`${getPoliciesApiPrefix()}/access`),
      api(`${getPoliciesApiPrefix()}/permissions`).catch(() => null),
    ]);
    policiesState.resources = Array.isArray(accRes?.items) ? accRes.items : [];
    policiesState.catalog = catRes || null;
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to load resource access configuration: ' + (err.message || String(err)), 'error');
    }
  } finally {
    policiesState.loading = false;
    updatePoliciesTabBadge();
    renderPoliciesView();
  }
}

function updatePoliciesTabBadge() {
  const el = document.getElementById('auth-tab-policies-count');
  if (!el) return;
  const count = policiesState.resources.filter((r) => r.enabled).length;
  el.textContent = String(count);
  el.style.display = count > 0 ? 'inline-block' : 'none';
}

function openPoliciesForResource(resourceType, resourceName) {
  policiesState.filterResourceType = resourceType || '';
  policiesState.search = resourceName || '';
  if (typeof authState !== 'undefined') {
    authState.subTab = 'policies';
    authState._skipIdentityReset = true;
  }
  if (typeof selectNav === 'function') {
    selectNav('auth', true);
  } else if (typeof switchAuthSubTab === 'function') {
    switchAuthSubTab('policies', true);
  }
}

function formatRuleSummaryBadges(entry) {
  if (!entry.enabled) {
    return '<span class="badge" style="background: rgba(148, 163, 184, 0.16); color: var(--text-muted); font-size: 11px;">Admin-only</span>';
  }
  if (!entry.rules || entry.rules.length === 0) {
    return '<span class="badge badge-warning">Allowed — no rules configured yet</span>';
  }
  return entry.rules
    .map((r) => {
      const style =
        r.subject === 'public'
          ? 'background: rgba(245, 158, 11, 0.15); color: #d97706;'
          : r.subject === 'authenticated'
            ? 'background: rgba(59, 130, 246, 0.15); color: #2563eb;'
            : 'background: rgba(16, 185, 129, 0.15); color: #059669;';
      const label = ACCESS_SUBJECT_LABELS[r.subject] || r.subject;
      const acts = (r.actions || []).join(', ');
      const rlsTag = entry.resourceType === 'collection' && r.rowScope === 'filtered' ? ' · RLS' : '';
      return `<span class="badge" style="${style} font-size: 11px;">${escapeHtml(label)}: ${escapeHtml(acts)}${rlsTag}</span>`;
    })
    .join(' ');
}

function getFilteredPoliciesResources() {
  return policiesState.resources.filter((r) => {
    if (policiesState.filterResourceType && r.resourceType !== policiesState.filterResourceType) return false;
    if (policiesState.filterStatus === 'allowed' && !r.enabled) return false;
    if (policiesState.filterStatus === 'denied' && r.enabled) return false;
    if (policiesState.search) {
      const q = policiesState.search.trim().toLowerCase();
      if (q) {
        const hay = `${r.resourceId || ''} ${r.resourceType} ${r.resourceName} ${r.displayName} ${(r.canonicalScopes || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
    }
    return true;
  });
}

function renderPoliciesTableHtml() {
  const filtered = getFilteredPoliciesResources();
  if (policiesState.loading) {
    return `<div style="padding: 2rem; text-align: center; color: var(--text-muted);">Loading access control rules...</div>`;
  }
  if (filtered.length === 0) {
    return `
      <div style="padding: 2.5rem; text-align: center; color: var(--text-muted);">
        <p style="margin: 0 0 0.5rem 0; font-weight: 600; color: var(--text-heading);">No matching resources</p>
        <p style="margin: 0; font-size: 13px;">Create a Collection, Function, Flow, Queue, or Cron schedule to configure non-admin access here.</p>
      </div>
    `;
  }
  return `
    <table class="data-table" style="width: 100%; border-collapse: collapse;">
      <thead>
        <tr>
          <th style="text-align: left; padding: 10px 14px;">Resource</th>
          <th style="text-align: left; padding: 10px 14px;">Type</th>
          <th style="text-align: left; padding: 10px 14px;">Access</th>
          <th style="text-align: left; padding: 10px 14px;">Canonical Scopes</th>
          <th style="text-align: right; padding: 10px 14px;">Actions</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.map((entry) => `
          <tr style="border-top: 1px solid var(--border-subtle);">
            <td style="padding: 11px 14px;">
              <div style="font-weight: 600; color: var(--text-heading); font-size: 13px; font-family: var(--font-mono);">
                ${escapeHtml(entry.displayName)}
              </div>
              ${entry.resourceId ? `
                <div style="font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); cursor: pointer;" title="Click to copy Resource ID" onclick="copyTextToClipboard(${escapeHtml(JSON.stringify(entry.resourceId))})">${escapeHtml(entry.resourceId)}</div>
              ` : (entry.resourceName !== entry.displayName ? `
                <div style="font-size: 11px; color: var(--text-muted); font-family: var(--font-mono);">${escapeHtml(entry.resourceName)}</div>
              ` : '')}
            </td>
            <td style="padding: 11px 14px;">
              <span class="badge" style="font-size: 11px;">${escapeHtml(ACCESS_RESOURCE_LABELS[entry.resourceType] || entry.resourceType)}</span>
            </td>
            <td style="padding: 11px 14px;">
              <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                ${formatRuleSummaryBadges(entry)}
              </div>
            </td>
            <td style="padding: 11px 14px;">
              ${entry.canonicalScopes && entry.canonicalScopes.length > 0 ? `
                <div style="display: flex; gap: 4px; flex-wrap: wrap; align-items: center;">
                  ${entry.canonicalScopes.slice(0, 3).map((s) => `
                    <code style="font-size: 11px; background: var(--bg-input); border: 1px solid var(--border-subtle); padding: 2px 6px; border-radius: 4px; cursor: pointer;" title="Click to copy" onclick="copyTextToClipboard(${escapeHtml(JSON.stringify(s))})">${escapeHtml(s)}</code>
                  `).join('')}
                  ${entry.canonicalScopes.length > 3 ? `<span style="font-size: 11px; color: var(--text-muted);">+${entry.canonicalScopes.length - 3} more</span>` : ''}
                </div>
              ` : '<span style="font-size: 12px; color: var(--text-muted);">—</span>'}
            </td>
            <td style="padding: 11px 14px; text-align: right; white-space: nowrap;">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                onclick="openResourceAccessDrawer(${escapeHtml(JSON.stringify(entry.resourceType))}, ${escapeHtml(JSON.stringify(entry.resourceName))})"
              >Configure</button>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

function updatePoliciesClearButton() {
  const clearMount = document.getElementById('access-control-clear-mount');
  if (!clearMount) return;
  const hasFilters = Boolean(policiesState.filterResourceType || policiesState.search || policiesState.filterStatus !== 'all');
  clearMount.innerHTML = hasFilters
    ? `<button type="button" id="access-control-clear-btn" class="btn btn-secondary btn-sm" onclick="clearPoliciesFilters()">Clear Filters</button>`
    : '';
}

function onPoliciesSearchInput(value) {
  policiesState.search = value;
  const tableMount = document.getElementById('access-control-table-mount');
  if (tableMount) {
    tableMount.innerHTML = renderPoliciesTableHtml();
    updatePoliciesClearButton();
  } else {
    renderPoliciesView();
  }
}

function clearPoliciesFilters() {
  policiesState.filterResourceType = '';
  policiesState.filterStatus = 'all';
  policiesState.search = '';
  renderPoliciesView();
}

function renderPoliciesView() {
  const mount = document.getElementById('auth-policies-mount');
  if (!mount) return;

  const hasFilters = Boolean(policiesState.filterResourceType || policiesState.search || policiesState.filterStatus !== 'all');

  mount.innerHTML = `
    <div class="auth-page-container">
      <div class="webhooks-header" style="margin-bottom: 1rem;">
        <div class="webhooks-title-area">
          <h2>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            Access Control
          </h2>
          <p>
            Every resource defaults to <strong>Deny (Admin-only)</strong>. Toggle a resource <strong>Allow</strong> to configure
            <code>Public</code>, <code>Authenticated</code>, or <code>Permissioned</code> (canonical scope) access across Local Auth, External OIDC, and API Keys.
          </p>
        </div>
        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-toggle-simulator" onclick="togglePoliciesSimulator()">
            Access Simulator
          </button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="loadPolicies()">Refresh</button>
        </div>
      </div>

      <div class="card" style="padding: 0.85rem 1rem; margin-bottom: 1rem;">
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <input
            type="text"
            id="access-control-search"
            class="form-input"
            style="flex: 1; min-width: 240px; max-width: 360px;"
            placeholder="Filter resources or canonical scopes..."
            value="${escapeHtml(policiesState.search)}"
            oninput="onPoliciesSearchInput(this.value)"
          />
          <select class="form-select" style="width: auto; min-width: 170px;" onchange="policiesState.filterResourceType = this.value; renderPoliciesView();">
            <option value="">All Resource Types</option>
            ${['collection', 'function', 'flow', 'queue', 'cron', 'app'].map((rt) => `<option value="${rt}" ${policiesState.filterResourceType === rt ? 'selected' : ''}>${ACCESS_RESOURCE_LABELS[rt] || rt}</option>`).join('')}
          </select>
          <select class="form-select" style="width: auto; min-width: 155px;" onchange="policiesState.filterStatus = this.value; renderPoliciesView();">
            <option value="all" ${policiesState.filterStatus === 'all' ? 'selected' : ''}>All Statuses</option>
            <option value="allowed" ${policiesState.filterStatus === 'allowed' ? 'selected' : ''}>Allowed (ON)</option>
            <option value="denied" ${policiesState.filterStatus === 'denied' ? 'selected' : ''}>Admin-only (OFF)</option>
          </select>
          <span id="access-control-clear-mount">
            ${hasFilters ? `<button type="button" id="access-control-clear-btn" class="btn btn-secondary btn-sm" onclick="clearPoliciesFilters()">Clear Filters</button>` : ''}
          </span>
        </div>
      </div>

      <div class="card" id="access-control-table-mount" style="overflow-x: auto;">
        ${renderPoliciesTableHtml()}
      </div>
    </div>
  `;
}

function getSimFormState() {
  if (!policiesState.simForm) {
    const firstCol = (policiesState.resources || []).find((r) => r.resourceType === 'collection');
    policiesState.simForm = {
      subjectType: 'permissioned',
      scopes: '',
      resourceType: 'collection',
      resourceName: firstCol ? firstCol.resourceName : '',
      action: 'list',
    };
  }
  return policiesState.simForm;
}

function handleSimDrawerKeyDown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    closeAccessSimulatorDrawer();
  }
}

function closeAccessSimulatorDrawer() {
  policiesState.showSimulator = false;
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleSimDrawerKeyDown);
  }
  const root = document.getElementById('drawer-root');
  if (root && document.getElementById('sim-drawer-panel')) {
    root.innerHTML = '';
  }
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(false);
  }
}

function openAccessSimulatorDrawer() {
  policiesState.showSimulator = true;
  renderAccessSimulatorDrawer();
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(true);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleSimDrawerKeyDown);
    window.addEventListener('keydown', handleSimDrawerKeyDown);
  }
}

function renderAccessSimulatorDrawer() {
  let root = document.getElementById('drawer-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'drawer-root';
    document.body.appendChild(root);
  }

  const res = policiesState.simResult;
  const form = getSimFormState();
  const rt = form.resourceType || 'collection';
  const resourcesForType = (policiesState.resources || []).filter((r) => r.resourceType === rt);
  const actions = POLICY_ACTIONS_BY_TYPE[rt] || [];
  if (!actions.includes(form.action) && actions.length > 0) {
    form.action = actions[0];
  }
  if (rt === 'app') {
    form.resourceName = '*';
  } else if (resourcesForType.length > 0 && !resourcesForType.some((r) => r.resourceName === form.resourceName)) {
    form.resourceName = resourcesForType[0].resourceName;
  }

  const inputStyle =
    'width: 100%; box-sizing: border-box; font-size: 13px; color: var(--text-heading); background: var(--bg-card); border: 1.5px solid var(--border-strong, #cbd5e1); box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);';
  const labelStyle =
    'display: block; margin: 0 0 5px 0; font-size: 12px; font-weight: 600; color: var(--text-heading);';

  root.innerHTML = `
    <div id="sim-drawer-backdrop" class="drawer-backdrop open" onclick="if(event.target===this) closeAccessSimulatorDrawer()"></div>
    <aside
      id="sim-drawer-panel"
      class="record-drawer webhook-drawer open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sim-drawer-title"
      tabindex="-1"
      style="width: 540px; max-width: 96vw;"
    >
      <div class="drawer-header">
        <div class="drawer-title-area" style="display: flex; align-items: center; gap: 11px;">
          <div style="width: 36px; height: 36px; border-radius: 9px; background: var(--bg-input); border: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3"/></svg>
          </div>
          <div>
            <h2 id="sim-drawer-title" class="drawer-title" style="margin: 0; font-size: 15px;">Access Simulator</h2>
            <div style="font-size: 12px; color: var(--text-muted); margin-top: 2px;">Dry-run an authorization check against current rules</div>
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" onclick="closeAccessSimulatorDrawer()" aria-label="Close simulator">✕</button>
      </div>

      <form onsubmit="event.preventDefault(); runPolicySimulation();" style="display: flex; flex-direction: column; flex: 1; min-height: 0;">
        <div class="drawer-body" style="flex: 1; overflow-y: auto; gap: 1.15rem; padding: 1.25rem 1.4rem;">
          <!-- Caller / Subject -->
          <div style="display: flex; flex-direction: column; gap: 12px;">
            <div class="drawer-section-title" style="margin: 0;">Caller</div>

            <div style="min-width: 0;">
              <label class="form-label" for="sim-subject-type" style="${labelStyle}">Subject</label>
              <select id="sim-subject-type" class="form-select" style="${inputStyle}" onchange="onSimFieldChange('subjectType', this.value)">
                <option value="public" ${form.subjectType === 'public' ? 'selected' : ''}>Public (Anonymous)</option>
                <option value="authenticated" ${form.subjectType === 'authenticated' ? 'selected' : ''}>Authenticated User</option>
                <option value="permissioned" ${form.subjectType === 'permissioned' ? 'selected' : ''}>Permissioned (Canonical Scopes)</option>
                <option value="admin" ${form.subjectType === 'admin' ? 'selected' : ''}>Admin</option>
              </select>
            </div>

            ${form.subjectType === 'permissioned' ? `
              <div style="min-width: 0;">
                <label class="form-label" for="sim-subject-values" style="${labelStyle}">Scopes (space or comma separated)</label>
                <input
                  id="sim-subject-values"
                  type="text"
                  class="form-input"
                  style="${inputStyle} font-family: var(--font-mono);"
                  placeholder="e.g. collection:orders:list collection:orders:view"
                  value="${escapeHtml(form.scopes)}"
                  oninput="getSimFormState().scopes = this.value;"
                />
              </div>
            ` : ''}
          </div>

          <hr style="border: none; border-top: 1px solid var(--border-subtle); margin: 0;" />

          <!-- Target Resource -->
          <div style="display: flex; flex-direction: column; gap: 12px;">
            <div class="drawer-section-title" style="margin: 0;">Target Resource</div>

            <div style="display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px;">
              <div style="min-width: 0;">
                <label class="form-label" for="sim-resource-type" style="${labelStyle}">Resource Type</label>
                <select id="sim-resource-type" class="form-select" style="${inputStyle}" onchange="onSimResourceTypeChange(this.value)">
                  ${['collection', 'function', 'flow', 'queue', 'cron', 'app'].map((t) => `<option value="${t}" ${t === rt ? 'selected' : ''}>${ACCESS_RESOURCE_LABELS[t] || t}</option>`).join('')}
                </select>
              </div>

              <div style="min-width: 0;">
                <label class="form-label" for="sim-resource-name" style="${labelStyle}">Resource</label>
                ${rt === 'app' ? `
                  <input id="sim-resource-name" type="text" class="form-input" style="${inputStyle} font-family: var(--font-mono);" value="*" readonly />
                ` : resourcesForType.length > 0 ? `
                  <select id="sim-resource-name" class="form-select" style="${inputStyle} font-family: var(--font-mono);" onchange="getSimFormState().resourceName = this.value;">
                    ${resourcesForType.map((r) => `<option value="${escapeHtml(r.resourceName)}" ${r.resourceName === form.resourceName ? 'selected' : ''}>${escapeHtml(r.displayName)}</option>`).join('')}
                  </select>
                ` : `
                  <input id="sim-resource-name" type="text" class="form-input" style="${inputStyle} font-family: var(--font-mono);" placeholder="e.g. orders" value="${escapeHtml(form.resourceName)}" oninput="getSimFormState().resourceName = this.value;" />
                `}
              </div>
            </div>

            <div style="min-width: 0;">
              <label class="form-label" for="sim-action" style="${labelStyle}">Action</label>
              <select id="sim-action" class="form-select" style="${inputStyle}" onchange="getSimFormState().action = this.value;">
                ${actions.map((a) => `<option value="${a}" ${a === form.action ? 'selected' : ''}>${a}</option>`).join('')}
              </select>
            </div>
          </div>

          ${res ? `
            <hr style="border: none; border-top: 1px solid var(--border-subtle); margin: 0;" />
            <div style="padding: 0.9rem 1rem; border-radius: 8px; background: ${res.allowed ? 'rgba(16, 185, 129, 0.08)' : 'rgba(239, 68, 68, 0.08)'}; border: 1px solid ${res.allowed ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'};">
              <div style="font-weight: 700; font-size: 13.5px; color: ${res.allowed ? '#059669' : '#dc2626'};">
                ${res.allowed ? 'ALLOW (200)' : 'DENY (403)'}
              </div>
              <div style="font-size: 12.5px; color: var(--text-heading); margin-top: 4px;">${escapeHtml(res.reason || '')}</div>
              ${res.effectiveRowFilter ? `<div style="font-size: 12px; color: var(--text-muted); margin-top: 6px;">RLS Filter: <code style="color: var(--text-heading);">${escapeHtml(res.effectiveRowFilter)}</code></div>` : ''}
              ${res.matchedRules && res.matchedRules.length > 0 ? `<div style="font-size: 11.5px; color: var(--text-muted); margin-top: 6px;">Matched: ${res.matchedRules.map((m) => escapeHtml(`${m.subject} [${m.actions.join(', ')}]`)).join(' · ')}</div>` : ''}
            </div>
          ` : ''}
        </div>

        <div class="drawer-footer" style="padding: 0.9rem 1.4rem; border-top: 1px solid var(--border-subtle); display: flex; justify-content: flex-end; gap: 0.65rem; background: var(--bg-card);">
          <button type="button" class="btn btn-secondary btn-sm" onclick="closeAccessSimulatorDrawer()">Close</button>
          <button type="submit" class="btn btn-primary btn-sm" style="font-weight: 600;">Run Simulation</button>
        </div>
      </form>
    </aside>
  `;
}

function onSimFieldChange(field, value) {
  const form = getSimFormState();
  form[field] = value;
  renderAccessSimulatorDrawer();
}

function onSimResourceTypeChange(rt) {
  const form = getSimFormState();
  form.resourceType = rt;
  const actions = POLICY_ACTIONS_BY_TYPE[rt] || [];
  form.action = actions[0] || '';
  const list = (policiesState.resources || []).filter((r) => r.resourceType === rt);
  form.resourceName = rt === 'app' ? '*' : (list[0]?.resourceName || '');
  renderAccessSimulatorDrawer();
}

async function runPolicySimulation() {
  const form = getSimFormState();
  const subjectType = document.getElementById('sim-subject-type')?.value || form.subjectType || 'permissioned';
  const scopesInput = document.getElementById('sim-subject-values')?.value ?? form.scopes ?? '';
  form.subjectType = subjectType;
  form.scopes = scopesInput;
  const rawVals = String(scopesInput)
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const resourceType = document.getElementById('sim-resource-type')?.value || form.resourceType || 'collection';
  const resourceName = resourceType === 'app' ? '*' : (document.getElementById('sim-resource-name')?.value?.trim() || form.resourceName || '');
  const action = document.getElementById('sim-action')?.value || form.action || 'list';
  form.resourceType = resourceType;
  form.resourceName = resourceName;
  form.action = action;

  try {
    policiesState.simResult = await api(`${getPoliciesApiPrefix()}/simulate`, {
      method: 'POST',
      body: JSON.stringify({
        subjectType,
        scopes: subjectType === 'permissioned' ? rawVals : [],
        resourceType,
        resourceName,
        action,
      }),
    });
    renderAccessSimulatorDrawer();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Simulation failed: ' + (err.message || String(err)), 'error');
    }
  }
}

function togglePoliciesSimulator() {
  if (policiesState.showSimulator) {
    closeAccessSimulatorDrawer();
  } else {
    openAccessSimulatorDrawer();
  }
}

// ==========================================
// Switchboard Inline Toggle & Slide-Over Drawer
// ==========================================

function makeDefaultRuleForResource(resourceType) {
  const defaultActions =
    resourceType === 'collection'
      ? ['list', 'view']
      : [...(POLICY_ACTIONS_BY_TYPE[resourceType] || [])];
  return {
    id: `rule_${Math.random().toString(36).slice(2, 10)}`,
    subject: 'permissioned',
    actions: defaultActions,
    rowScope: 'all',
    condition: '',
  };
}

async function toggleResourceAccess(resourceType, resourceName, allow) {
  const entry = policiesState.resources.find(
    (r) => r.resourceType === resourceType && r.resourceName.toLowerCase() === resourceName.toLowerCase()
  );
  if (!entry) return;

  // Turning ON a resource that has no rules yet -> open the config drawer pre-toggled ON
  if (allow && (!entry.rules || entry.rules.length === 0)) {
    openResourceAccessDrawer(resourceType, resourceName, true);
    renderPoliciesView();
    return;
  }

  try {
    await api(
      `${getPoliciesApiPrefix()}/access/${encodeURIComponent(resourceType)}/${encodeURIComponent(resourceName)}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          enabled: Boolean(allow),
          rules: entry.rules || [],
        }),
      }
    );
    if (typeof toast === 'function') {
      toast(`${entry.displayName} is now ${allow ? 'Allowed' : 'Denied (Admin-only)'}`, 'success');
    }
    if (resourceType === 'collection' && typeof loadCollections === 'function') {
      await loadCollections();
    }
    await loadPolicies();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to update access switch: ' + (err.message || String(err)), 'error');
    }
    renderPoliciesView();
  }
}

function handlePolicyDrawerKeyDown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    closePolicyModal();
  }
}

function openResourceAccessDrawer(resourceType, resourceName, forceEnable = false) {
  const entry = policiesState.resources.find(
    (r) => r.resourceType === resourceType && r.resourceName.toLowerCase() === resourceName.toLowerCase()
  );
  const existingRules = (entry?.rules || []).map((r) => ({
    id: r.id,
    subject: r.subject,
    actions: [...(r.actions || [])],
    rowScope: r.rowScope === 'filtered' ? 'filtered' : 'all',
    condition: r.condition || '',
  }));

  const enabled = forceEnable ? true : Boolean(entry?.enabled);
  const rules =
    existingRules.length > 0
      ? existingRules
      : [makeDefaultRuleForResource(resourceType)];

  policiesState.editingResource = {
    resourceId: entry?.resourceId || '',
    resourceType,
    resourceName: resourceType === 'app' ? '*' : resourceName,
    displayName: entry?.displayName || (resourceType === 'app' ? 'App Admin' : resourceName),
    enabled,
    rules,
    meta: entry?.meta || {},
  };
  renderPolicyModal();
}

// Keep alias for compatibility with existing triggers
function openPolicyModal(resourceType, resourceName) {
  if (resourceType && resourceName) {
    openResourceAccessDrawer(resourceType, resourceName);
  } else if (policiesState.resources.length > 0) {
    const first = policiesState.resources[0];
    openResourceAccessDrawer(first.resourceType, first.resourceName);
  }
}

function closePolicyModal() {
  policiesState.editingResource = null;
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handlePolicyDrawerKeyDown);
  }
  const root = document.getElementById('drawer-root');
  if (root && document.getElementById('policy-drawer-panel')) {
    root.innerHTML = '';
  }
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(false);
  }
}

function syncDrawerRulesFromDom() {
  const ed = policiesState.editingResource;
  if (!ed) return;
  const enabledEl = document.getElementById('access-drawer-enabled');
  if (enabledEl) ed.enabled = Boolean(enabledEl.checked);

  ed.rules.forEach((rule, idx) => {
    const subjRadio = document.querySelector(`input[name="access-rule-subject-${idx}"]:checked`);
    const subjEl = document.getElementById(`access-rule-subject-${idx}`);
    if (subjRadio) {
      rule.subject = subjRadio.value;
    } else if (subjEl) {
      rule.subject = subjEl.value;
    }
    const actionCheckboxes = document.querySelectorAll(`.access-rule-action-cb[data-rule-idx="${idx}"]`);
    if (actionCheckboxes.length > 0) {
      rule.actions = Array.from(actionCheckboxes)
        .filter((el) => el.checked)
        .map((el) => el.value);
    } else {
      const singleAction = POLICY_ACTIONS_BY_TYPE[ed.resourceType] || [];
      if (singleAction.length === 1) {
        rule.actions = [singleAction[0]];
      }
    }
    if (ed.resourceType === 'collection') {
      const rowScopeEl = document.querySelector(`input[name="access-rule-rowscope-${idx}"]:checked`);
      if (rowScopeEl) rule.rowScope = rowScopeEl.value;
      const condEl = document.getElementById(`access-rule-condition-${idx}`);
      if (condEl) rule.condition = condEl.value;
    } else {
      rule.rowScope = 'all';
      rule.condition = '';
    }
  });
}

function onAccessDrawerFieldChange() {
  syncDrawerRulesFromDom();
  renderPolicyModal();
}

function addAccessDrawerRule() {
  syncDrawerRulesFromDom();
  const ed = policiesState.editingResource;
  if (!ed) return;
  ed.rules.push(makeDefaultRuleForResource(ed.resourceType));
  renderPolicyModal();
}

function removeAccessDrawerRule(idx) {
  syncDrawerRulesFromDom();
  const ed = policiesState.editingResource;
  if (!ed) return;
  ed.rules.splice(idx, 1);
  if (ed.rules.length === 0) {
    ed.rules.push(makeDefaultRuleForResource(ed.resourceType));
  }
  renderPolicyModal();
}

function renderPolicyModal() {
  const ed = policiesState.editingResource;
  if (!ed) return;

  let root = document.getElementById('drawer-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'drawer-root';
    document.body.appendChild(root);
  }

  const isCollection = ed.resourceType === 'collection';
  const isViewCollection = isCollection && ed.meta?.collectionType === 'view';
  const isApp = ed.resourceType === 'app';
  const allowedActions = (POLICY_ACTIONS_BY_TYPE[ed.resourceType] || []).filter(
    (a) => !(isViewCollection && ['create', 'update', 'delete', 'import'].includes(a))
  );
  const hasMultipleActions = allowedActions.length > 1;
  const generatedScopes = ed.enabled
    ? computeResourceCanonicalScopes(ed.resourceType, ed.resourceName, ed.rules)
    : [];

  const subjectOptions = isApp
    ? [{ value: 'permissioned', label: 'Permissioned', desc: 'Requires app:admin scope' }]
    : [
        { value: 'public', label: 'Public', desc: 'Anyone, no sign-in required' },
        { value: 'authenticated', label: 'Authenticated', desc: 'Any signed-in user' },
        { value: 'permissioned', label: 'Permissioned', desc: 'Requires canonical scope' },
      ];

  root.innerHTML = `
    <div id="policy-drawer-backdrop" class="drawer-backdrop open" onclick="if(event.target===this) closePolicyModal()"></div>
    <aside
      id="policy-drawer-panel"
      class="record-drawer webhook-drawer open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="policy-drawer-title"
      tabindex="-1"
      style="width: 580px; max-width: 96vw;"
    >
      <div class="drawer-header">
        <div class="drawer-title-area" style="display: flex; align-items: center; gap: 10px;">
          <div style="width: 34px; height: 34px; border-radius: 8px; background: var(--bg-input); border: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          </div>
          <div>
            <div style="display: flex; align-items: center; gap: 8px;">
              <h2 id="policy-drawer-title" class="drawer-title" style="margin: 0; font-family: var(--font-mono); font-size: 15px;">${escapeHtml(ed.displayName)}</h2>
              <span class="badge" style="font-size: 10.5px;">${escapeHtml(ACCESS_RESOURCE_LABELS[ed.resourceType] || ed.resourceType)}</span>
            </div>
            <div style="font-size: 11.5px; color: var(--text-muted); margin-top: 2px;">
              ${ed.resourceId
                ? `<code style="font-size: 11px; cursor: pointer;" title="Click to copy Resource ID" onclick="copyTextToClipboard(${escapeHtml(JSON.stringify(ed.resourceId))})">${escapeHtml(ed.resourceId)}</code>`
                : 'Configure non-admin access &amp; canonical scopes'}
            </div>
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" onclick="closePolicyModal()" aria-label="Close drawer">✕</button>
      </div>

      <form id="policy-drawer-form" onsubmit="savePolicyModal(event)" style="display: flex; flex-direction: column; flex: 1; min-height: 0;">
        <div class="drawer-body" style="flex: 1; overflow-y: auto; gap: 1rem;">
          <!-- Master Switch -->
          <div style="display: flex; flex-direction: row; align-items: center; justify-content: space-between; gap: 16px; padding: 0.9rem 1rem; border-radius: 8px; background: ${ed.enabled ? 'rgba(16, 185, 129, 0.06)' : 'var(--bg-input)'}; border: 1px solid ${ed.enabled ? 'rgba(16, 185, 129, 0.28)' : 'var(--border-subtle)'};">
            <div style="min-width: 0;">
              <div style="font-weight: 600; font-size: 13.5px; color: var(--text-heading);">Non-Admin Access</div>
              <div style="font-size: 12px; color: var(--text-muted); margin-top: 2px;">
                ${ed.enabled
                  ? 'Enabled — access is granted only when a rule below matches.'
                  : 'Disabled — strictly Admin-only. All non-admin requests are rejected.'}
              </div>
            </div>
            <label class="toggle-switch" style="gap: 8px; flex-shrink: 0;">
              <input id="access-drawer-enabled" type="checkbox" class="toggle-checkbox" ${ed.enabled ? 'checked' : ''} onchange="onAccessDrawerFieldChange()" />
              <span class="toggle-slider"></span>
              <span style="font-size: 12px; font-weight: 700; min-width: 34px; color: ${ed.enabled ? '#16a34a' : 'var(--text-muted)'};">
                ${ed.enabled ? 'Allow' : 'Deny'}
              </span>
            </label>
          </div>

          ${ed.enabled ? `
            <!-- Access Rules -->
            ${ed.rules.map((rule, idx) => `
              <div class="drawer-card" style="gap: 0.9rem;">
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
                  <div style="display: flex; align-items: center; gap: 8px;">
                    <div class="drawer-section-title" style="margin: 0;">${isCollection ? `Rule #${idx + 1}` : 'Access Rule'}</div>
                    ${!hasMultipleActions && allowedActions.length === 1 ? `
                      <span class="badge" style="font-size: 10.5px; font-family: var(--font-mono);">action: ${escapeHtml(allowedActions[0])}</span>
                    ` : ''}
                  </div>
                  ${isCollection && ed.rules.length > 1 ? `
                    <button type="button" class="btn btn-danger btn-sm" style="padding: 2px 8px; font-size: 11px;" onclick="removeAccessDrawerRule(${idx})">Remove</button>
                  ` : ''}
                </div>

                <!-- Subject Mode Selector -->
                <div class="form-group" style="margin: 0;">
                  <label class="form-label">Who can access</label>
                  <div style="display: grid; grid-template-columns: repeat(${subjectOptions.length}, minmax(0, 1fr)); gap: 8px;">
                    ${subjectOptions.map((opt) => {
                      const active = rule.subject === opt.value;
                      return `
                        <label style="display: flex; flex-direction: column; gap: 2px; padding: 0.6rem 0.7rem; border-radius: 7px; border: 1.5px solid ${active ? 'var(--accent-primary)' : 'var(--border-subtle)'}; background: ${active ? 'rgba(59, 130, 246, 0.06)' : 'var(--bg-card)'}; cursor: pointer; transition: border-color 0.15s ease;">
                          <div style="display: flex; align-items: center; gap: 6px;">
                            <input
                              type="radio"
                              name="access-rule-subject-${idx}"
                              value="${opt.value}"
                              ${active ? 'checked' : ''}
                              onchange="onAccessDrawerFieldChange()"
                              style="margin: 0;"
                            />
                            <strong style="font-size: 12.5px; color: var(--text-heading);">${opt.label}</strong>
                          </div>
                          <span style="font-size: 11px; color: var(--text-muted); padding-left: 19px; line-height: 1.3;">${opt.desc}</span>
                        </label>
                      `;
                    }).join('')}
                  </div>
                </div>

                ${hasMultipleActions ? `
                  <div class="form-group" style="margin: 0;">
                    <label class="form-label">Allowed Actions</label>
                    <div class="policy-action-grid">
                      ${allowedActions.map((act) => `
                        <label class="policy-action-chip">
                          <input
                            type="checkbox"
                            class="access-rule-action-cb"
                            data-rule-idx="${idx}"
                            value="${act}"
                            ${(rule.actions || []).includes(act) ? 'checked' : ''}
                            onchange="onAccessDrawerFieldChange()"
                          />
                          <span>${act}</span>
                        </label>
                      `).join('')}
                    </div>
                  </div>
                ` : ''}

                ${isCollection ? `
                  <div class="form-group" style="margin: 0;">
                    <label class="form-label">Row Scope (RLS)</label>
                    <div class="policy-radio-grid">
                      <label class="policy-radio-card">
                        <input
                          type="radio"
                          name="access-rule-rowscope-${idx}"
                          value="all"
                          ${rule.rowScope !== 'filtered' ? 'checked' : ''}
                          onchange="onAccessDrawerFieldChange()"
                        />
                        <span class="policy-radio-body">
                          <strong>All Rows</strong>
                          <span>Unfiltered table access</span>
                        </span>
                      </label>
                      <label class="policy-radio-card">
                        <input
                          type="radio"
                          name="access-rule-rowscope-${idx}"
                          value="filtered"
                          ${rule.rowScope === 'filtered' ? 'checked' : ''}
                          onchange="onAccessDrawerFieldChange()"
                        />
                        <span class="policy-radio-body">
                          <strong>Filtered Rows (RLS)</strong>
                          <span>Match condition${rule.subject === 'permissioned' ? ' (:own scope)' : ''}</span>
                        </span>
                      </label>
                    </div>
                    ${rule.rowScope === 'filtered' ? `
                      <div style="margin-top: 8px;">
                        <label class="form-label" for="access-rule-condition-${idx}">Filter Expression *</label>
                        <input
                          id="access-rule-condition-${idx}"
                          type="text"
                          class="form-input"
                          style="font-family: var(--font-mono);"
                          required
                          placeholder="e.g. owner = @request.auth.id"
                          value="${escapeHtml(rule.condition || '')}"
                        />
                        <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px;">
                          ${['owner = @request.auth.id', 'user = @request.auth.id', 'id = @request.auth.id', 'status = "published"'].map((preset) => `
                            <button type="button" class="btn btn-secondary btn-sm" style="font-size: 11px; padding: 2px 8px; font-family: var(--font-mono);" onclick="document.getElementById('access-rule-condition-${idx}').value=${escapeHtml(JSON.stringify(preset))}">${escapeHtml(preset)}</button>
                          `).join('')}
                        </div>
                      </div>
                    ` : ''}
                  </div>
                ` : ''}
              </div>
            `).join('')}

            ${isCollection ? `
              <div>
                <button type="button" class="btn btn-secondary btn-sm" onclick="addAccessDrawerRule()">+ Add Rule</button>
              </div>
            ` : ''}

            ${generatedScopes.length > 0 ? `
              <div style="padding: 0.85rem 1rem; border-radius: 8px; background: var(--bg-input); border: 1px solid var(--border-subtle); border-left: 3px solid var(--accent-primary);">
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px;">
                  <div class="drawer-section-title" style="margin: 0;">Required Canonical Scopes</div>
                  <button type="button" class="btn btn-secondary btn-sm" style="font-size: 11px; padding: 3px 9px;" onclick="copyTextToClipboard(${escapeHtml(JSON.stringify(generatedScopes.join(' ')))})">Copy${generatedScopes.length > 1 ? ' All' : ''}</button>
                </div>
                <div style="font-size: 11.5px; color: var(--text-muted); margin-bottom: 8px;">Assign in WitsAuth Audience, Local User Permissions, or API Keys (click any scope to copy):</div>
                <div style="display: flex; flex-wrap: wrap; gap: 6px;">
                  ${generatedScopes.map((s) => `<code style="font-size: 11.5px; color: var(--accent-primary); background: var(--bg-card); border: 1px solid var(--border-subtle); padding: 3px 8px; border-radius: 5px; cursor: pointer;" title="Click to copy" onclick="copyTextToClipboard(${escapeHtml(JSON.stringify(s))})">${escapeHtml(s)}</code>`).join('')}
                </div>
              </div>
            ` : ''}
          ` : ''}
        </div>

        <div class="drawer-footer" style="padding: 0.9rem 1.25rem; border-top: 1px solid var(--border-subtle); display: flex; justify-content: flex-end; gap: 0.65rem; background: var(--bg-card);">
          <button type="button" class="btn btn-secondary btn-sm" onclick="closePolicyModal()">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm" style="font-weight: 600;">Save Access Config</button>
        </div>
      </form>
    </aside>
  `;

  if (typeof setAppShellInert === 'function') {
    setAppShellInert(true);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handlePolicyDrawerKeyDown);
    window.addEventListener('keydown', handlePolicyDrawerKeyDown);
  }
}

async function savePolicyModal(event) {
  if (event && event.preventDefault) event.preventDefault();
  syncDrawerRulesFromDom();
  const ed = policiesState.editingResource;
  if (!ed) return;

  // When toggling OFF (Deny / Admin-only), preserve valid configured rules so
  // temporarily disabling a resource does not wipe previously saved RLS rules.
  const rulesToSave = ed.enabled
    ? ed.rules
    : (ed.rules || []).filter(
        (r) =>
          r &&
          Array.isArray(r.actions) &&
          r.actions.length > 0 &&
          !(ed.resourceType === 'collection' && r.rowScope === 'filtered' && !String(r.condition || '').trim())
      );
  if (ed.enabled) {
    for (const r of rulesToSave) {
      if (!r.actions || r.actions.length === 0) {
        if (typeof toast === 'function') toast('Select at least one action for each rule', 'error');
        return;
      }
      if (ed.resourceType === 'collection' && r.rowScope === 'filtered' && !String(r.condition || '').trim()) {
        if (typeof toast === 'function') toast('Enter an RLS condition for Filtered Rows rules', 'error');
        return;
      }
    }
  }

  try {
    await api(
      `${getPoliciesApiPrefix()}/access/${encodeURIComponent(ed.resourceType)}/${encodeURIComponent(ed.resourceName)}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          enabled: Boolean(ed.enabled),
          rules: rulesToSave.map((r) => ({
            id: r.id,
            subject: r.subject,
            actions: r.actions,
            rowScope: ed.resourceType === 'collection' ? r.rowScope : 'all',
            condition: ed.resourceType === 'collection' && r.rowScope === 'filtered' ? String(r.condition || '').trim() : null,
          })),
        }),
      }
    );
    if (typeof toast === 'function') toast('Resource access saved', 'success');
    closePolicyModal();
    if (ed.resourceType === 'collection' && typeof loadCollections === 'function') {
      await loadCollections();
    }
    await loadPolicies();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to save resource access: ' + (err.message || String(err)), 'error');
    }
  }
}

function copyTextToClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => {
      if (typeof toast === 'function') toast('Copied to clipboard', 'success');
    }).catch(() => {});
  }
}

// ==========================================
// IAM User Permissions Editor (for IAM → Users drawers)
// ==========================================

const drawerUserPermState = {
  userId: '',
  userLabel: '',
  authSource: 'local',
  loading: false,
  error: '',
  requestSeq: 0,
  selectedType: 'collection',
  selectedResource: '',
  availableRoles: [],
  selectedRoleIds: new Set(),
  initialRoleIds: new Set(),
  selected: new Set(),
  initialSelected: new Set(),
  // Map<resourceType, Array<{ resourceName, displayName, scopes: string[] }>>
  resourcesByType: { collection: [], function: [], flow: [], queue: [], cron: [], app: [] },
};

const USER_PERM_ACTION_ORDER = [
  'list',
  'view',
  'create',
  'update',
  'delete',
  'export',
  'import',
  'invoke',
  'execute',
  'send',
  'read',
  'trigger',
  'admin',
];

function sortCanonicalScopesNaturally(scopes) {
  const rank = (scope) => {
    const parts = String(scope || '').split(':');
    const isOwn = parts[parts.length - 1] === 'own';
    const act = isOwn ? parts[parts.length - 2] : parts[parts.length - 1];
    const idx = USER_PERM_ACTION_ORDER.indexOf(act);
    return (idx === -1 ? 99 : idx) * 2 + (isOwn ? 1 : 0);
  };
  return [...scopes].sort((a, b) => {
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : String(a).localeCompare(String(b));
  });
}

function buildResourcesByTypeFromCatalog(catResources, extraScopes = []) {
  const byTypeMap = {
    collection: new Map(),
    function: new Map(),
    flow: new Map(),
    queue: new Map(),
    cron: new Map(),
    app: new Map(),
  };

  for (const res of catResources || []) {
    const rt = byTypeMap[res.resourceType] ? res.resourceType : 'collection';
    const scopes = Array.isArray(res.scopes) ? [...res.scopes] : [];
    if (scopes.length === 0) continue;
    byTypeMap[rt].set(res.resourceName, {
      resourceName: res.resourceName,
      displayName: res.displayName || res.resourceName,
      scopes: new Set(scopes),
    });
  }

  for (const scope of extraScopes || []) {
    const meta = parseCanonicalScopeMeta(scope);
    const bucket = byTypeMap[meta.resourceType] || byTypeMap.collection;
    if (!bucket.has(meta.resourceName)) {
      bucket.set(meta.resourceName, {
        resourceName: meta.resourceName,
        displayName: meta.displayName,
        scopes: new Set(),
      });
    }
    bucket.get(meta.resourceName).scopes.add(scope);
  }

  const grouped = { collection: [], function: [], flow: [], queue: [], cron: [], app: [] };
  for (const rt of Object.keys(grouped)) {
    grouped[rt] = Array.from(byTypeMap[rt].values())
      .map((r) => ({
        resourceName: r.resourceName,
        displayName: r.displayName,
        scopes: sortCanonicalScopesNaturally(Array.from(r.scopes)),
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }
  return grouped;
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function isDrawerUserPermDirty() {
  return (
    !setsEqual(drawerUserPermState.selected, drawerUserPermState.initialSelected) ||
    !setsEqual(drawerUserPermState.selectedRoleIds, drawerUserPermState.initialRoleIds)
  );
}

function getInheritedRoleScopesMap() {
  // Map<scope, string[]> (role names granting this scope)
  const map = new Map();
  for (const role of drawerUserPermState.availableRoles || []) {
    if (!drawerUserPermState.selectedRoleIds.has(role.id)) continue;
    for (const p of role.permissions || []) {
      if (!map.has(p)) map.set(p, []);
      map.get(p).push(role.name);
    }
  }
  return map;
}

function handleUserAccessDrawerKeyDown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    closeUserAccessDrawer();
  }
}

function closeUserAccessDrawer() {
  drawerUserPermState.requestSeq += 1;
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleUserAccessDrawerKeyDown);
  }
  const root = document.getElementById('drawer-root');
  if (root && document.getElementById('user-access-drawer-panel')) {
    root.innerHTML = '';
  }
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(false);
  }
}

function openUserAccessDrawer(userOrId) {
  const userId = typeof userOrId === 'string' ? userOrId : (userOrId?.id || '');
  const userLabel = typeof userOrId === 'object' && userOrId
    ? (userOrId.email || userOrId.displayName || userOrId.id || '')
    : userId;
  const authSource = (typeof userOrId === 'object' && userOrId?.authSource) ? userOrId.authSource : 'local';

  drawerUserPermState.userId = userId;
  drawerUserPermState.userLabel = userLabel;
  drawerUserPermState.authSource = authSource;
  drawerUserPermState.loading = true;
  drawerUserPermState.error = '';
  drawerUserPermState.availableRoles = [];
  drawerUserPermState.selectedRoleIds = new Set();
  drawerUserPermState.initialRoleIds = new Set();
  drawerUserPermState.selected = new Set();
  drawerUserPermState.initialSelected = new Set();
  drawerUserPermState.resourcesByType = { collection: [], function: [], flow: [], queue: [], cron: [], app: [] };

  renderUserAccessDrawer();
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(true);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleUserAccessDrawerKeyDown);
    window.addEventListener('keydown', handleUserAccessDrawerKeyDown);
  }

  loadDrawerUserPermissions(userId);
}

function parseCanonicalScopeMeta(scope) {
  const s = String(scope || '').trim();
  if (s === 'app:admin') {
    return { resourceType: 'app', resourceName: '*', displayName: 'App Admin', actionLabel: 'admin' };
  }
  const parts = s.split(':');
  const validTypes = ['collection', 'function', 'flow', 'queue', 'cron', 'app'];
  const rt = validTypes.includes(parts[0]) ? parts[0] : 'collection';
  const rName = parts[1] || '*';
  const rest = parts.slice(2).join(':') || s;
  return {
    resourceType: rt,
    resourceName: rName,
    displayName: rName,
    actionLabel: rest.endsWith(':own') ? `${rest.slice(0, -4)} (RLS)` : rest,
  };
}

function renderUserAccessDrawer() {
  let root = document.getElementById('drawer-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'drawer-root';
    document.body.appendChild(root);
  }

  const resourceTypes = ['collection', 'function', 'flow', 'queue', 'cron', 'app'];
  const currentType = resourceTypes.includes(drawerUserPermState.selectedType)
    ? drawerUserPermState.selectedType
    : 'collection';
  const resourcesForType = drawerUserPermState.resourcesByType[currentType] || [];

  let currentRes = resourcesForType.find((r) => r.resourceName === drawerUserPermState.selectedResource) || null;
  if (!currentRes && resourcesForType.length > 0) {
    currentRes = resourcesForType[0];
    drawerUserPermState.selectedResource = currentRes.resourceName;
  } else if (!currentRes) {
    drawerUserPermState.selectedResource = '';
  }

  const inheritedMap = getInheritedRoleScopesMap();
  const effectiveSet = new Set([...drawerUserPermState.selected, ...inheritedMap.keys()]);
  const totalEffective = effectiveSet.size;
  const totalDirect = drawerUserPermState.selected.size;
  const totalRoles = drawerUserPermState.selectedRoleIds.size;
  const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';
  const isOidcManaged = drawerUserPermState.authSource === 'external_oidc' || activeMode === 'external_oidc';
  const dirty = !drawerUserPermState.loading && !isOidcManaged && isDrawerUserPermDirty();

  // Group effective permissions by resource
  const effectiveGrouped = new Map();
  for (const scope of effectiveSet) {
    const meta = parseCanonicalScopeMeta(scope);
    const key = `${meta.resourceType}:${meta.resourceName}`;
    if (!effectiveGrouped.has(key)) {
      const catEntry = (drawerUserPermState.resourcesByType[meta.resourceType] || []).find(
        (r) => r.resourceName === meta.resourceName
      );
      effectiveGrouped.set(key, {
        resourceType: meta.resourceType,
        resourceName: meta.resourceName,
        displayName: catEntry?.displayName || meta.displayName,
        scopes: [],
      });
    }
    effectiveGrouped.get(key).scopes.push(scope);
  }
  const effectiveGroups = Array.from(effectiveGrouped.values())
    .map((g) => ({
      ...g,
      scopes: sortCanonicalScopesNaturally(g.scopes),
    }))
    .sort((a, b) => {
      const rtDiff = resourceTypes.indexOf(a.resourceType) - resourceTypes.indexOf(b.resourceType);
      return rtDiff !== 0 ? rtDiff : a.displayName.localeCompare(b.displayName);
    });

  root.innerHTML = `
    <div id="user-access-drawer-backdrop" class="drawer-backdrop open" onclick="if(event.target===this) closeUserAccessDrawer()"></div>
    <aside
      id="user-access-drawer-panel"
      class="record-drawer webhook-drawer open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="user-access-drawer-title"
      tabindex="-1"
      style="width: 560px; max-width: 96vw;"
    >
      <div class="drawer-header">
        <div class="drawer-title-area" style="display: flex; align-items: center; gap: 11px; min-width: 0;">
          <div style="width: 36px; height: 36px; border-radius: 9px; background: var(--bg-input); border: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          </div>
          <div style="min-width: 0;">
            <h2 id="user-access-drawer-title" class="drawer-title" style="margin: 0; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              ${escapeHtml(drawerUserPermState.userLabel || drawerUserPermState.userId)}
            </h2>
            <div style="font-size: 12px; color: var(--text-muted); margin-top: 2px; display: flex; align-items: center; gap: 6px;">
              <span>User Access</span>
              <span aria-hidden="true">&middot;</span>
              <span style="font-family: var(--font-mono); font-size: 11.5px;">${escapeHtml(drawerUserPermState.userId)}</span>
            </div>
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" onclick="closeUserAccessDrawer()" aria-label="Close drawer">✕</button>
      </div>

      <div class="drawer-body" style="flex: 1; overflow-y: auto; gap: 1.2rem; padding: 1.25rem 1.4rem;">
        ${drawerUserPermState.loading ? `
          <div style="padding: 2rem; text-align: center; color: var(--text-muted); font-size: 13px;">Loading user permissions...</div>
        ` : drawerUserPermState.error ? `
          <div style="padding: 0.9rem 1rem; border-radius: 8px; background: rgba(239, 68, 68, 0.08); border: 1px solid rgba(239, 68, 68, 0.25); color: #dc2626; font-size: 12.5px;">
            Failed to load permissions: ${escapeHtml(drawerUserPermState.error)}
          </div>
        ` : isOidcManaged ? `
          <div style="padding: 1rem 1.1rem; border-radius: 8px; background: rgba(59, 130, 246, 0.07); border: 1px solid rgba(59, 130, 246, 0.28); font-size: 13px; color: var(--text-main); line-height: 1.5;">
            <strong style="color: var(--text-heading); display: block; margin-bottom: 4px;">External OIDC Authorization Active</strong>
            This user's authorization is governed by canonical scopes present in their verified upstream OIDC JWT (e.g. WitsAuth / Auth0 / Keycloak) rather than local NodeStack roles or direct permissions.
          </div>
        ` : `
          <!-- Section 1: Assigned Roles (Local Auth) -->
          <div style="display: flex; flex-direction: column; gap: 0.65rem;">
            <div style="display: flex; align-items: center; justify-content: space-between;">
              <div class="drawer-section-title" style="margin: 0;">Assigned Roles (${totalRoles})</div>
              <button
                type="button"
                onclick="closeUserAccessDrawer(); if(typeof selectNav==='function'){ selectNav('auth', false); } if(typeof switchAuthSubTab==='function'){ switchAuthSubTab('roles'); }"
                style="border: none; background: transparent; color: var(--accent-primary); font-size: 12px; font-weight: 600; cursor: pointer; padding: 2px 4px;"
              >Manage Roles &rarr;</button>
            </div>
            ${drawerUserPermState.availableRoles.length === 0 ? `
              <div style="font-size: 12px; color: var(--text-muted);">
                No local roles created yet. Create reusable permission bundles under <strong>IAM → Roles</strong>.
              </div>
            ` : `
              <div style="display: flex; flex-wrap: wrap; gap: 10px 18px; padding: 2px;">
                ${drawerUserPermState.availableRoles.map((role) => {
                  const checked = drawerUserPermState.selectedRoleIds.has(role.id);
                  const permCount = (role.permissions || []).length;
                  return `
                    <label
                      style="display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 13px; color: ${checked ? 'var(--text-heading)' : 'var(--text-muted)'}; font-weight: ${checked ? '600' : '400'}; user-select: none;"
                      title="${escapeHtml((role.permissions || []).join(', ') || 'No permissions')}"
                    >
                      <input
                        type="checkbox"
                        class="drawer-user-role-cb"
                        value="${escapeHtml(role.id)}"
                        ${checked ? 'checked' : ''}
                        onchange="toggleDrawerUserRole(${escapeHtml(JSON.stringify(role.id))}, this.checked)"
                        style="width: 15px; height: 15px; margin: 0; accent-color: var(--accent-primary); cursor: pointer;"
                      />
                      <span>${escapeHtml(role.name)}</span>
                      <span style="font-size: 11px; color: var(--text-muted); font-weight: 400;">(${permCount})</span>
                    </label>
                  `;
                }).join('')}
              </div>
            `}
          </div>

          <hr style="border: none; border-top: 1px solid var(--border-subtle); margin: 0;" />

          <!-- Section 2: Direct Permissions (Optional Overrides) -->
          <div style="display: flex; flex-direction: column; gap: 0.9rem;">
            <div class="drawer-section-title" style="margin: 0;">Direct Permissions (Optional Overrides)</div>

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
              <div style="display: flex; flex-direction: column; gap: 5px;">
                <label class="form-label" for="drawer-user-perm-type" style="display: block; margin: 0; font-size: 12px; font-weight: 600; color: var(--text-heading);">Resource Type</label>
                <select
                  id="drawer-user-perm-type"
                  class="form-select"
                  style="width: 100%; font-size: 13px; font-weight: 500; color: var(--text-heading); background: var(--bg-card); border: 1.5px solid var(--border-strong, #cbd5e1); box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);"
                  onchange="onDrawerUserPermTypeChange(this.value)"
                >
                  ${resourceTypes.map((rt) => {
                    const list = drawerUserPermState.resourcesByType[rt] || [];
                    const label = ACCESS_RESOURCE_LABELS[rt] || rt;
                    return `<option value="${rt}" ${rt === currentType ? 'selected' : ''}>${escapeHtml(label)} (${list.length})</option>`;
                  }).join('')}
                </select>
              </div>

              <div style="display: flex; flex-direction: column; gap: 5px;">
                <label class="form-label" for="drawer-user-perm-resource" style="display: block; margin: 0; font-size: 12px; font-weight: 600; color: var(--text-heading);">Resource</label>
                <select
                  id="drawer-user-perm-resource"
                  class="form-select"
                  style="width: 100%; font-size: 13px; font-weight: 500; color: var(--text-heading); background: var(--bg-card); border: 1.5px solid var(--border-strong, #cbd5e1); box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);"
                  ${resourcesForType.length === 0 ? 'disabled' : ''}
                  onchange="onDrawerUserPermResourceChange(this.value)"
                >
                  ${resourcesForType.length === 0
                    ? `<option value="">No permissioned ${escapeHtml((ACCESS_RESOURCE_LABELS[currentType] || currentType).toLowerCase())}s</option>`
                    : resourcesForType.map((res) => {
                        const selCount = res.scopes.filter((s) => effectiveSet.has(s)).length;
                        const tag = selCount > 0 ? ` (${selCount}/${res.scopes.length})` : '';
                        return `<option value="${escapeHtml(res.resourceName)}" ${res.resourceName === drawerUserPermState.selectedResource ? 'selected' : ''}>${escapeHtml(res.displayName)}${tag}</option>`;
                      }).join('')}
                </select>
              </div>
            </div>

            ${currentRes ? `
              <div style="display: flex; flex-direction: column; gap: 8px; padding-top: 2px;">
                <div style="display: flex; align-items: center; justify-content: space-between;">
                  <span style="font-size: 12px; color: var(--text-muted);">
                    Actions for <code style="font-size: 12px; color: var(--text-heading); font-weight: 600;">${escapeHtml(currentRes.displayName)}</code>
                  </span>
                  <button
                    type="button"
                    onclick="toggleAllDrawerUserPermForCurrentResource()"
                    style="border: none; background: transparent; color: var(--accent-primary); font-size: 12px; font-weight: 600; cursor: pointer; padding: 2px 4px;"
                  >${currentRes.scopes.every((s) => drawerUserPermState.selected.has(s)) ? 'Clear Direct' : 'Select All'}</button>
                </div>
                <div style="display: flex; flex-wrap: wrap; gap: 10px 18px; padding: 4px 2px;">
                  ${currentRes.scopes.map((scope) => {
                    const meta = parseCanonicalScopeMeta(scope);
                    const isDirect = drawerUserPermState.selected.has(scope);
                    const viaRoles = inheritedMap.get(scope) || [];
                    const isInherited = viaRoles.length > 0;
                    return `
                      <label style="display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 13px; color: ${isDirect || isInherited ? 'var(--text-heading)' : 'var(--text-muted)'}; font-weight: ${isDirect ? '500' : '400'}; user-select: none;" title="${escapeHtml(isInherited ? `${scope} (inherited from ${viaRoles.join(', ')})` : scope)}">
                        <input
                          type="checkbox"
                          class="drawer-user-perm-cb"
                          value="${escapeHtml(scope)}"
                          ${isDirect ? 'checked' : ''}
                          onchange="toggleDrawerUserPermScope(${escapeHtml(JSON.stringify(scope))}, this.checked)"
                          style="width: 15px; height: 15px; margin: 0; accent-color: var(--accent-primary); cursor: pointer;"
                        />
                        <span style="font-family: var(--font-mono); font-size: 12.5px;">${escapeHtml(meta.actionLabel)}</span>
                        ${isInherited && !isDirect ? `<span style="font-size: 10.5px; color: var(--accent-primary); font-family: inherit;">(role)</span>` : ''}
                      </label>
                    `;
                  }).join('')}
                </div>
              </div>
            ` : `
              <div style="padding: 0.9rem; text-align: center; font-size: 12px; color: var(--text-muted); border: 1px dashed var(--border-subtle); border-radius: 7px;">
                No permissioned ${escapeHtml((ACCESS_RESOURCE_LABELS[currentType] || currentType).toLowerCase())} resources are enabled yet. Enable one under <strong>IAM → Access</strong>.
              </div>
            `}
          </div>

          <hr style="border: none; border-top: 1px solid var(--border-subtle); margin: 0;" />

          <!-- Section 3: Effective Permissions Summary (Roles + Direct) -->
          <div style="display: flex; flex-direction: column; gap: 0.7rem;">
            <div style="display: flex; align-items: center; justify-content: space-between;">
              <div class="drawer-section-title" style="margin: 0;">Effective Permissions (${totalEffective})</div>
              ${totalDirect > 0 || totalRoles > 0 ? `
                <button
                  type="button"
                  onclick="clearAllDrawerUserPermissions()"
                  style="border: none; background: transparent; color: #dc2626; font-size: 12px; font-weight: 600; cursor: pointer; padding: 2px 4px;"
                >Revoke All</button>
              ` : ''}
            </div>

            ${totalEffective === 0 ? `
              <div style="font-size: 12.5px; color: var(--text-muted); padding: 0.25rem 0;">
                No canonical permissions assigned. This user can only access <strong>Public</strong> or <strong>Authenticated</strong> resources.
              </div>
            ` : `
              <div style="display: flex; flex-direction: column; max-height: 240px; overflow-y: auto;">
                ${effectiveGroups.map((grp, idx) => `
                  <div style="padding: 9px 2px; ${idx > 0 ? 'border-top: 1px solid var(--border-subtle);' : ''}">
                    <div style="display: flex; align-items: center; gap: 7px; margin-bottom: 6px;">
                      <button
                        type="button"
                        onclick="focusDrawerUserPermResource(${escapeHtml(JSON.stringify(grp.resourceType))}, ${escapeHtml(JSON.stringify(grp.resourceName))})"
                        title="Edit ${escapeHtml(grp.displayName)} permissions above"
                        style="border: none; background: transparent; padding: 0; font-family: var(--font-mono); font-size: 12.5px; font-weight: 600; color: var(--text-heading); cursor: pointer; text-align: left;"
                      >${escapeHtml(grp.displayName)}</button>
                      <span style="font-size: 11px; color: var(--text-muted);">(${escapeHtml(ACCESS_RESOURCE_LABELS[grp.resourceType] || grp.resourceType)})</span>
                    </div>
                    <div style="display: flex; flex-wrap: wrap; gap: 6px;">
                      ${grp.scopes.map((scope) => {
                        const meta = parseCanonicalScopeMeta(scope);
                        const isDirect = drawerUserPermState.selected.has(scope);
                        const viaRoles = inheritedMap.get(scope) || [];
                        return `
                          <span style="display: inline-flex; align-items: center; gap: 5px; font-family: var(--font-mono); font-size: 11.5px; padding: 3px 8px; border-radius: 5px; background: ${viaRoles.length > 0 && !isDirect ? 'rgba(59, 130, 246, 0.08)' : 'var(--bg-input)'}; border: 1px solid ${viaRoles.length > 0 && !isDirect ? 'rgba(59, 130, 246, 0.24)' : 'var(--border-subtle)'}; color: var(--text-heading);" title="${escapeHtml(viaRoles.length > 0 ? `${scope} · via role: ${viaRoles.join(', ')}` : scope)}">
                            ${escapeHtml(meta.actionLabel)}
                            ${viaRoles.length > 0 ? `<span style="font-family: inherit; font-size: 10px; color: var(--accent-primary);">${escapeHtml(viaRoles[0])}</span>` : ''}
                            ${isDirect ? `
                              <button
                                type="button"
                                aria-label="Remove direct permission ${escapeHtml(scope)}"
                                onclick="toggleDrawerUserPermScope(${escapeHtml(JSON.stringify(scope))}, false)"
                                style="border: none; background: transparent; color: var(--text-muted); cursor: pointer; padding: 0 1px; font-size: 13px; line-height: 1;"
                              >&times;</button>
                            ` : ''}
                          </span>
                        `;
                      }).join('')}
                    </div>
                  </div>
                `).join('')}
              </div>
            `}
          </div>
        `}
      </div>

      <div class="drawer-footer" style="padding: 0.9rem 1.4rem; border-top: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: space-between; gap: 0.65rem; background: var(--bg-card);">
        <span style="font-size: 12px; color: ${dirty ? '#d97706' : 'var(--text-muted)'}; display: inline-flex; align-items: center; gap: 6px; font-weight: ${dirty ? '600' : '400'};">
          ${dirty ? '<span style="width: 7px; height: 7px; border-radius: 50%; background: #f59e0b; display: inline-block;"></span> Unsaved changes' : `${totalRoles} role${totalRoles === 1 ? '' : 's'} &middot; ${totalEffective} effective`}
        </span>
        <div style="display: flex; gap: 0.6rem;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="closeUserAccessDrawer()">Cancel</button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            style="font-weight: 600;"
            ${drawerUserPermState.loading || isOidcManaged || !dirty ? 'disabled' : ''}
            onclick="saveDrawerUserPermissions(${escapeHtml(JSON.stringify(drawerUserPermState.userId))})"
          >Save Access</button>
        </div>
      </div>
    </aside>
  `;
}

function renderDrawerUserPermissions() {
  renderUserAccessDrawer();
}

function toggleDrawerUserRole(roleId, checked) {
  if (checked) {
    drawerUserPermState.selectedRoleIds.add(roleId);
  } else {
    drawerUserPermState.selectedRoleIds.delete(roleId);
  }
  renderUserAccessDrawer();
}

function focusDrawerUserPermResource(resourceType, resourceName) {
  drawerUserPermState.selectedType = resourceType;
  drawerUserPermState.selectedResource = resourceName;
  renderUserAccessDrawer();
}

function onDrawerUserPermTypeChange(type) {
  drawerUserPermState.selectedType = type;
  const list = drawerUserPermState.resourcesByType[type] || [];
  drawerUserPermState.selectedResource = list.length > 0 ? list[0].resourceName : '';
  renderUserAccessDrawer();
}

function onDrawerUserPermResourceChange(resourceName) {
  drawerUserPermState.selectedResource = resourceName;
  renderUserAccessDrawer();
}

function toggleAllDrawerUserPermForCurrentResource() {
  const list = drawerUserPermState.resourcesByType[drawerUserPermState.selectedType] || [];
  const res = list.find((r) => r.resourceName === drawerUserPermState.selectedResource);
  if (!res) return;
  const allChecked = res.scopes.every((s) => drawerUserPermState.selected.has(s));
  for (const s of res.scopes) {
    if (allChecked) drawerUserPermState.selected.delete(s);
    else drawerUserPermState.selected.add(s);
  }
  renderUserAccessDrawer();
}

function clearAllDrawerUserPermissions() {
  drawerUserPermState.selected.clear();
  drawerUserPermState.selectedRoleIds.clear();
  renderUserAccessDrawer();
}

function toggleDrawerUserPermScope(scope, checked) {
  if (checked) {
    drawerUserPermState.selected.add(scope);
  } else {
    drawerUserPermState.selected.delete(scope);
  }
  renderUserAccessDrawer();
}

async function loadDrawerUserPermissions(userId) {
  const seq = ++drawerUserPermState.requestSeq;
  drawerUserPermState.loading = true;
  drawerUserPermState.error = '';
  try {
    const [userRes, rolesRes, catRes] = await Promise.all([
      api(`${getPoliciesApiPrefix()}/users/${encodeURIComponent(userId)}/permissions`),
      api(`${getPoliciesApiPrefix()}/roles`).catch(() => ({ items: [] })),
      api(`${getPoliciesApiPrefix()}/permissions`).catch(() => ({ scopes: [], resources: [] })),
    ]);

    // Guard against stale async responses after switching users or closing the drawer
    if (
      seq !== drawerUserPermState.requestSeq ||
      drawerUserPermState.userId !== userId ||
      !document.getElementById('user-access-drawer-panel')
    ) {
      return;
    }

    const assignedDirect = Array.isArray(userRes?.permissions) ? userRes.permissions : [];
    const assignedRoleIds = Array.isArray(userRes?.roleIds) ? userRes.roleIds : [];
    const availableRoles = Array.isArray(rolesRes?.items) ? rolesRes.items : [];
    const catResources = Array.isArray(catRes?.resources) ? catRes.resources : [];

    const allRoleScopes = availableRoles.flatMap((r) => (Array.isArray(r.permissions) ? r.permissions : []));
    const grouped = buildResourcesByTypeFromCatalog(catResources, [...assignedDirect, ...allRoleScopes]);

    const resourceTypes = ['collection', 'function', 'flow', 'queue', 'cron', 'app'];
    const firstNonEmpty = resourceTypes.find((rt) => grouped[rt].length > 0) || 'collection';

    drawerUserPermState.userId = userId;
    drawerUserPermState.availableRoles = availableRoles;
    drawerUserPermState.selectedRoleIds = new Set(assignedRoleIds);
    drawerUserPermState.initialRoleIds = new Set(assignedRoleIds);
    drawerUserPermState.selected = new Set(assignedDirect);
    drawerUserPermState.initialSelected = new Set(assignedDirect);
    drawerUserPermState.resourcesByType = grouped;
    drawerUserPermState.selectedType = firstNonEmpty;
    drawerUserPermState.selectedResource = grouped[firstNonEmpty][0]?.resourceName || '';
    drawerUserPermState.loading = false;

    renderUserAccessDrawer();
  } catch (err) {
    if (
      seq !== drawerUserPermState.requestSeq ||
      drawerUserPermState.userId !== userId ||
      !document.getElementById('user-access-drawer-panel')
    ) {
      return;
    }
    drawerUserPermState.loading = false;
    drawerUserPermState.error = err.message || String(err);
    renderUserAccessDrawer();
  }
}

async function saveDrawerUserPermissions(userId) {
  const permissions = Array.from(drawerUserPermState.selected);
  const roleIds = Array.from(drawerUserPermState.selectedRoleIds);

  try {
    await api(
      `${getPoliciesApiPrefix()}/users/${encodeURIComponent(userId)}/permissions`,
      {
        method: 'PUT',
        body: JSON.stringify({ permissions, roleIds }),
      }
    );
    if (typeof toast === 'function') toast('User access updated', 'success');
    closeUserAccessDrawer();
    if (typeof loadIamUsers === 'function' && typeof authState !== 'undefined' && authState.subTab === 'users') {
      await loadIamUsers();
    }
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to save user access: ' + (err.message || String(err)), 'error');
    }
  }
}

// ==========================================
// Local Auth Roles Tab & Role Editor Drawer
// ==========================================

const rolesState = {
  roles: [],
  loading: false,
  editing: null, // { id: string | null, name, description, selected: Set, initialSelected: Set, initialName, initialDesc, selectedType, selectedResource, resourcesByType }
};

function updateRolesTabBadge() {
  const el = document.getElementById('auth-tab-roles-count');
  if (!el) return;
  const count = (rolesState.roles || []).length;
  el.textContent = String(count);
  el.style.display = count > 0 ? 'inline-block' : 'none';
}

async function loadRoles() {
  rolesState.loading = true;
  renderRolesView();
  try {
    const res = await api(`${getPoliciesApiPrefix()}/roles`);
    rolesState.roles = Array.isArray(res?.items) ? res.items : [];
    rolesState.loading = false;
    updateRolesTabBadge();
    renderRolesView();
  } catch (err) {
    rolesState.loading = false;
    renderRolesView();
    if (typeof toast === 'function') {
      toast('Failed to load roles: ' + (err.message || String(err)), 'error');
    }
  }
}

function renderRolesView() {
  const mount = document.getElementById('auth-roles-mount');
  if (!mount) return;

  mount.innerHTML = `
    <div class="auth-page-container">
      <div class="webhooks-header" style="margin-bottom: 1rem;">
        <div class="webhooks-title-area">
          <h2>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
            Local Roles
          </h2>
          <p>
            Group canonical scopes into reusable roles for Local Auth users. Assign roles via the <strong>Access</strong> button on any user row; updating a role takes effect immediately without re-login.
          </p>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="loadRoles()">Refresh</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-create-role" onclick="openRoleDrawer(null)">+ New Role</button>
        </div>
      </div>

      <div class="card" style="overflow-x: auto;">
        ${rolesState.loading ? `
          <div style="padding: 2rem; text-align: center; color: var(--text-muted);">Loading roles...</div>
        ` : rolesState.roles.length === 0 ? `
          <div style="padding: 2.5rem; text-align: center; color: var(--text-muted);">
            <p style="margin: 0 0 0.5rem 0; font-weight: 600; color: var(--text-heading);">No roles created yet</p>
            <p style="margin: 0 0 1rem 0; font-size: 13px;">Bundle canonical permissions into roles like <code>Editor</code> or <code>Store Manager</code> so you can assign them to local users in one click.</p>
            <button type="button" class="btn btn-primary btn-sm" onclick="openRoleDrawer(null)">+ Create First Role</button>
          </div>
        ` : `
          <table class="data-table" style="width: 100%; border-collapse: collapse;">
            <thead>
              <tr>
                <th style="text-align: left; padding: 10px 14px;">Role</th>
                <th style="text-align: left; padding: 10px 14px;">Permissions</th>
                <th style="text-align: left; padding: 10px 14px;">Members</th>
                <th style="text-align: right; padding: 10px 14px;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${rolesState.roles.map((role) => `
                <tr style="border-top: 1px solid var(--border-subtle);">
                  <td style="padding: 11px 14px;">
                    <div style="font-weight: 600; color: var(--text-heading); font-size: 13.5px;">${escapeHtml(role.name)}</div>
                    ${role.description ? `<div style="font-size: 12px; color: var(--text-muted); margin-top: 2px;">${escapeHtml(role.description)}</div>` : ''}
                  </td>
                  <td style="padding: 11px 14px;">
                    ${role.permissions && role.permissions.length > 0 ? `
                      <div style="display: flex; gap: 4px; flex-wrap: wrap; align-items: center;">
                        ${role.permissions.slice(0, 3).map((s) => `
                          <code style="font-size: 11px; background: var(--bg-input); border: 1px solid var(--border-subtle); padding: 2px 6px; border-radius: 4px;">${escapeHtml(s)}</code>
                        `).join('')}
                        ${role.permissions.length > 3 ? `<span style="font-size: 11px; color: var(--text-muted);">+${role.permissions.length - 3} more</span>` : ''}
                      </div>
                    ` : '<span style="font-size: 12px; color: var(--text-muted);">No permissions</span>'}
                  </td>
                  <td style="padding: 11px 14px;">
                    <span class="badge" style="font-size: 11px;">${Number(role.memberCount || 0)} user${Number(role.memberCount || 0) === 1 ? '' : 's'}</span>
                  </td>
                  <td style="padding: 11px 14px; text-align: right; white-space: nowrap;">
                    <div style="display: inline-flex; gap: 6px;">
                      <button type="button" class="btn btn-secondary btn-sm" onclick="openRoleDrawer(${escapeHtml(JSON.stringify(role.id))})">Edit</button>
                      <button type="button" class="btn btn-danger btn-sm" onclick="deleteRoleItem(${escapeHtml(JSON.stringify(role.id))}, ${escapeHtml(JSON.stringify(role.name))})">Delete</button>
                    </div>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `}
      </div>
    </div>
  `;
}

function handleRoleDrawerKeyDown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    closeRoleDrawer();
  }
}

function closeRoleDrawer() {
  rolesState.editing = null;
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleRoleDrawerKeyDown);
  }
  const root = document.getElementById('drawer-root');
  if (root && document.getElementById('role-drawer-panel')) {
    root.innerHTML = '';
  }
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(false);
  }
}

async function openRoleDrawer(roleId) {
  const existing = roleId ? (rolesState.roles || []).find((r) => r.id === roleId) : null;
  const existingPerms = Array.isArray(existing?.permissions) ? existing.permissions : [];

  rolesState.editing = {
    id: existing ? existing.id : null,
    name: existing ? existing.name : '',
    description: existing?.description || '',
    loading: true,
    selected: new Set(existingPerms),
    selectedType: 'collection',
    selectedResource: '',
    resourcesByType: { collection: [], function: [], flow: [], queue: [], cron: [], app: [] },
  };

  renderRoleDrawer();
  if (typeof setAppShellInert === 'function') {
    setAppShellInert(true);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleRoleDrawerKeyDown);
    window.addEventListener('keydown', handleRoleDrawerKeyDown);
  }

  try {
    const catRes = await api(`${getPoliciesApiPrefix()}/permissions`).catch(() => ({ resources: [] }));
    const grouped = buildResourcesByTypeFromCatalog(catRes?.resources || [], existingPerms);
    const resourceTypes = ['collection', 'function', 'flow', 'queue', 'cron', 'app'];
    const firstNonEmpty = resourceTypes.find((rt) => grouped[rt].length > 0) || 'collection';

    if (rolesState.editing) {
      rolesState.editing.resourcesByType = grouped;
      rolesState.editing.selectedType = firstNonEmpty;
      rolesState.editing.selectedResource = grouped[firstNonEmpty][0]?.resourceName || '';
      rolesState.editing.loading = false;
      renderRoleDrawer();
    }
  } catch {
    if (rolesState.editing) {
      rolesState.editing.loading = false;
      renderRoleDrawer();
    }
  }
}

function syncRoleDrawerInputs() {
  const ed = rolesState.editing;
  if (!ed) return;
  const nameEl = document.getElementById('role-drawer-name');
  const descEl = document.getElementById('role-drawer-desc');
  if (nameEl) ed.name = nameEl.value;
  if (descEl) ed.description = descEl.value;
}

function renderRoleDrawer() {
  const ed = rolesState.editing;
  if (!ed) return;

  let root = document.getElementById('drawer-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'drawer-root';
    document.body.appendChild(root);
  }

  const resourceTypes = ['collection', 'function', 'flow', 'queue', 'cron', 'app'];
  const currentType = resourceTypes.includes(ed.selectedType) ? ed.selectedType : 'collection';
  const resourcesForType = ed.resourcesByType[currentType] || [];
  let currentRes = resourcesForType.find((r) => r.resourceName === ed.selectedResource) || null;
  if (!currentRes && resourcesForType.length > 0) {
    currentRes = resourcesForType[0];
    ed.selectedResource = currentRes.resourceName;
  } else if (!currentRes) {
    ed.selectedResource = '';
  }

  const totalSelected = ed.selected.size;
  const assignedGrouped = new Map();
  for (const scope of ed.selected) {
    const meta = parseCanonicalScopeMeta(scope);
    const key = `${meta.resourceType}:${meta.resourceName}`;
    if (!assignedGrouped.has(key)) {
      const catEntry = (ed.resourcesByType[meta.resourceType] || []).find((r) => r.resourceName === meta.resourceName);
      assignedGrouped.set(key, {
        resourceType: meta.resourceType,
        resourceName: meta.resourceName,
        displayName: catEntry?.displayName || meta.displayName,
        scopes: [],
      });
    }
    assignedGrouped.get(key).scopes.push(scope);
  }
  const assignedGroups = Array.from(assignedGrouped.values())
    .map((g) => ({ ...g, scopes: sortCanonicalScopesNaturally(g.scopes) }))
    .sort((a, b) => {
      const rtDiff = resourceTypes.indexOf(a.resourceType) - resourceTypes.indexOf(b.resourceType);
      return rtDiff !== 0 ? rtDiff : a.displayName.localeCompare(b.displayName);
    });

  root.innerHTML = `
    <div id="role-drawer-backdrop" class="drawer-backdrop open" onclick="if(event.target===this) closeRoleDrawer()"></div>
    <aside
      id="role-drawer-panel"
      class="record-drawer webhook-drawer open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="role-drawer-title"
      tabindex="-1"
      style="width: 560px; max-width: 96vw;"
    >
      <div class="drawer-header">
        <div class="drawer-title-area" style="display: flex; align-items: center; gap: 11px;">
          <div style="width: 36px; height: 36px; border-radius: 9px; background: var(--bg-input); border: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
          </div>
          <div>
            <h2 id="role-drawer-title" class="drawer-title" style="margin: 0; font-size: 15px;">${ed.id ? 'Edit Role' : 'New Local Role'}</h2>
            <div style="font-size: 12px; color: var(--text-muted); margin-top: 2px;">Bundle canonical permissions for local auth users</div>
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" onclick="closeRoleDrawer()" aria-label="Close drawer">✕</button>
      </div>

      <form onsubmit="saveRoleDrawer(event)" style="display: flex; flex-direction: column; flex: 1; min-height: 0;">
        <div class="drawer-body" style="flex: 1; overflow-y: auto; gap: 1.2rem; padding: 1.25rem 1.4rem;">
          <!-- Role Details -->
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div style="display: flex; flex-direction: column; gap: 5px;">
              <label class="form-label" for="role-drawer-name" style="display: block; margin: 0; font-size: 12px; font-weight: 600; color: var(--text-heading);">Role Name *</label>
              <input
                id="role-drawer-name"
                type="text"
                class="form-input"
                required
                maxlength="80"
                placeholder="e.g. Editor"
                value="${escapeHtml(ed.name)}"
                style="border: 1.5px solid var(--border-strong, #cbd5e1); background: var(--bg-card);"
              />
            </div>
            <div style="display: flex; flex-direction: column; gap: 5px;">
              <label class="form-label" for="role-drawer-desc" style="display: block; margin: 0; font-size: 12px; font-weight: 600; color: var(--text-heading);">Description</label>
              <input
                id="role-drawer-desc"
                type="text"
                class="form-input"
                placeholder="Optional note"
                value="${escapeHtml(ed.description)}"
                style="border: 1.5px solid var(--border-strong, #cbd5e1); background: var(--bg-card);"
              />
            </div>
          </div>

          <hr style="border: none; border-top: 1px solid var(--border-subtle); margin: 0;" />

          <!-- Grant Permissions Picker -->
          ${ed.loading ? `
            <div style="padding: 1.5rem; text-align: center; color: var(--text-muted); font-size: 13px;">Loading available permissions...</div>
          ` : `
            <div style="display: flex; flex-direction: column; gap: 0.9rem;">
              <div class="drawer-section-title" style="margin: 0;">Grant Permissions</div>

              <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
                <div style="display: flex; flex-direction: column; gap: 5px;">
                  <label class="form-label" for="role-perm-type" style="display: block; margin: 0; font-size: 12px; font-weight: 600; color: var(--text-heading);">Resource Type</label>
                  <select
                    id="role-perm-type"
                    class="form-select"
                    style="width: 100%; font-size: 13px; font-weight: 500; color: var(--text-heading); background: var(--bg-card); border: 1.5px solid var(--border-strong, #cbd5e1); box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);"
                    onchange="onRolePermTypeChange(this.value)"
                  >
                    ${resourceTypes.map((rt) => {
                      const list = ed.resourcesByType[rt] || [];
                      const label = ACCESS_RESOURCE_LABELS[rt] || rt;
                      return `<option value="${rt}" ${rt === currentType ? 'selected' : ''}>${escapeHtml(label)} (${list.length})</option>`;
                    }).join('')}
                  </select>
                </div>

                <div style="display: flex; flex-direction: column; gap: 5px;">
                  <label class="form-label" for="role-perm-resource" style="display: block; margin: 0; font-size: 12px; font-weight: 600; color: var(--text-heading);">Resource</label>
                  <select
                    id="role-perm-resource"
                    class="form-select"
                    style="width: 100%; font-size: 13px; font-weight: 500; color: var(--text-heading); background: var(--bg-card); border: 1.5px solid var(--border-strong, #cbd5e1); box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);"
                    ${resourcesForType.length === 0 ? 'disabled' : ''}
                    onchange="onRolePermResourceChange(this.value)"
                  >
                    ${resourcesForType.length === 0
                      ? `<option value="">No permissioned ${escapeHtml((ACCESS_RESOURCE_LABELS[currentType] || currentType).toLowerCase())}s</option>`
                      : resourcesForType.map((res) => {
                          const selCount = res.scopes.filter((s) => ed.selected.has(s)).length;
                          const tag = selCount > 0 ? ` (${selCount}/${res.scopes.length})` : '';
                          return `<option value="${escapeHtml(res.resourceName)}" ${res.resourceName === ed.selectedResource ? 'selected' : ''}>${escapeHtml(res.displayName)}${tag}</option>`;
                        }).join('')}
                  </select>
                </div>
              </div>

              ${currentRes ? `
                <div style="display: flex; flex-direction: column; gap: 8px; padding-top: 2px;">
                  <div style="display: flex; align-items: center; justify-content: space-between;">
                    <span style="font-size: 12px; color: var(--text-muted);">
                      Actions for <code style="font-size: 12px; color: var(--text-heading); font-weight: 600;">${escapeHtml(currentRes.displayName)}</code>
                    </span>
                    <button
                      type="button"
                      onclick="toggleAllRolePermForCurrentResource()"
                      style="border: none; background: transparent; color: var(--accent-primary); font-size: 12px; font-weight: 600; cursor: pointer; padding: 2px 4px;"
                    >${currentRes.scopes.every((s) => ed.selected.has(s)) ? 'Clear All' : 'Select All'}</button>
                  </div>
                  <div style="display: flex; flex-wrap: wrap; gap: 10px 18px; padding: 4px 2px;">
                    ${currentRes.scopes.map((scope) => {
                      const meta = parseCanonicalScopeMeta(scope);
                      const checked = ed.selected.has(scope);
                      return `
                        <label style="display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 13px; color: ${checked ? 'var(--text-heading)' : 'var(--text-muted)'}; font-weight: ${checked ? '500' : '400'}; user-select: none;" title="${escapeHtml(scope)}">
                          <input
                            type="checkbox"
                            value="${escapeHtml(scope)}"
                            ${checked ? 'checked' : ''}
                            onchange="toggleRolePermScope(${escapeHtml(JSON.stringify(scope))}, this.checked)"
                            style="width: 15px; height: 15px; margin: 0; accent-color: var(--accent-primary); cursor: pointer;"
                          />
                          <span style="font-family: var(--font-mono); font-size: 12.5px;">${escapeHtml(meta.actionLabel)}</span>
                        </label>
                      `;
                    }).join('')}
                  </div>
                </div>
              ` : `
                <div style="padding: 0.9rem; text-align: center; font-size: 12px; color: var(--text-muted); border: 1px dashed var(--border-subtle); border-radius: 7px;">
                  No permissioned ${escapeHtml((ACCESS_RESOURCE_LABELS[currentType] || currentType).toLowerCase())} resources enabled yet. Enable one under <strong>IAM → Access</strong>.
                </div>
              `}
            </div>

            <hr style="border: none; border-top: 1px solid var(--border-subtle); margin: 0;" />

            <!-- Role Permissions Summary -->
            <div style="display: flex; flex-direction: column; gap: 0.7rem;">
              <div style="display: flex; align-items: center; justify-content: space-between;">
                <div class="drawer-section-title" style="margin: 0;">Role Permissions (${totalSelected})</div>
                ${totalSelected > 0 ? `
                  <button
                    type="button"
                    onclick="clearAllRolePermissions()"
                    style="border: none; background: transparent; color: #dc2626; font-size: 12px; font-weight: 600; cursor: pointer; padding: 2px 4px;"
                  >Clear All</button>
                ` : ''}
              </div>

              ${totalSelected === 0 ? `
                <div style="font-size: 12.5px; color: var(--text-muted);">No permissions selected yet.</div>
              ` : `
                <div style="display: flex; flex-direction: column; max-height: 240px; overflow-y: auto;">
                  ${assignedGroups.map((grp, idx) => `
                    <div style="padding: 9px 2px; ${idx > 0 ? 'border-top: 1px solid var(--border-subtle);' : ''}">
                      <div style="display: flex; align-items: center; gap: 7px; margin-bottom: 6px;">
                        <button
                          type="button"
                          onclick="focusRolePermResource(${escapeHtml(JSON.stringify(grp.resourceType))}, ${escapeHtml(JSON.stringify(grp.resourceName))})"
                          style="border: none; background: transparent; padding: 0; font-family: var(--font-mono); font-size: 12.5px; font-weight: 600; color: var(--text-heading); cursor: pointer;"
                        >${escapeHtml(grp.displayName)}</button>
                        <span style="font-size: 11px; color: var(--text-muted);">(${escapeHtml(ACCESS_RESOURCE_LABELS[grp.resourceType] || grp.resourceType)})</span>
                      </div>
                      <div style="display: flex; flex-wrap: wrap; gap: 6px;">
                        ${grp.scopes.map((scope) => {
                          const meta = parseCanonicalScopeMeta(scope);
                          return `
                            <span style="display: inline-flex; align-items: center; gap: 5px; font-family: var(--font-mono); font-size: 11.5px; padding: 3px 8px; border-radius: 5px; background: var(--bg-input); border: 1px solid var(--border-subtle); color: var(--text-heading);" title="${escapeHtml(scope)}">
                              ${escapeHtml(meta.actionLabel)}
                              <button
                                type="button"
                                aria-label="Remove ${escapeHtml(scope)}"
                                onclick="toggleRolePermScope(${escapeHtml(JSON.stringify(scope))}, false)"
                                style="border: none; background: transparent; color: var(--text-muted); cursor: pointer; padding: 0 1px; font-size: 13px; line-height: 1;"
                              >&times;</button>
                            </span>
                          `;
                        }).join('')}
                      </div>
                    </div>
                  `).join('')}
                </div>
              `}
            </div>
          `}
        </div>

        <div class="drawer-footer" style="padding: 0.9rem 1.4rem; border-top: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: space-between; gap: 0.65rem; background: var(--bg-card);">
          <span style="font-size: 12px; color: var(--text-muted);">${totalSelected} permission${totalSelected === 1 ? '' : 's'}</span>
          <div style="display: flex; gap: 0.6rem;">
            <button type="button" class="btn btn-secondary btn-sm" onclick="closeRoleDrawer()">Cancel</button>
            <button type="submit" class="btn btn-primary btn-sm" style="font-weight: 600;">${ed.id ? 'Save Role' : 'Create Role'}</button>
          </div>
        </div>
      </form>
    </aside>
  `;
}

function onRolePermTypeChange(type) {
  syncRoleDrawerInputs();
  const ed = rolesState.editing;
  if (!ed) return;
  ed.selectedType = type;
  const list = ed.resourcesByType[type] || [];
  ed.selectedResource = list.length > 0 ? list[0].resourceName : '';
  renderRoleDrawer();
}

function onRolePermResourceChange(resourceName) {
  syncRoleDrawerInputs();
  const ed = rolesState.editing;
  if (!ed) return;
  ed.selectedResource = resourceName;
  renderRoleDrawer();
}

function focusRolePermResource(resourceType, resourceName) {
  syncRoleDrawerInputs();
  const ed = rolesState.editing;
  if (!ed) return;
  ed.selectedType = resourceType;
  ed.selectedResource = resourceName;
  renderRoleDrawer();
}

function toggleRolePermScope(scope, checked) {
  syncRoleDrawerInputs();
  const ed = rolesState.editing;
  if (!ed) return;
  if (checked) ed.selected.add(scope);
  else ed.selected.delete(scope);
  renderRoleDrawer();
}

function toggleAllRolePermForCurrentResource() {
  syncRoleDrawerInputs();
  const ed = rolesState.editing;
  if (!ed) return;
  const list = ed.resourcesByType[ed.selectedType] || [];
  const res = list.find((r) => r.resourceName === ed.selectedResource);
  if (!res) return;
  const allChecked = res.scopes.every((s) => ed.selected.has(s));
  for (const s of res.scopes) {
    if (allChecked) ed.selected.delete(s);
    else ed.selected.add(s);
  }
  renderRoleDrawer();
}

function clearAllRolePermissions() {
  syncRoleDrawerInputs();
  const ed = rolesState.editing;
  if (!ed) return;
  ed.selected.clear();
  renderRoleDrawer();
}

async function saveRoleDrawer(e) {
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
  syncRoleDrawerInputs();
  const ed = rolesState.editing;
  if (!ed) return;

  const name = String(ed.name || '').trim();
  if (!name) {
    if (typeof toast === 'function') toast('Role name is required', 'error');
    return;
  }

  const payload = {
    name,
    description: String(ed.description || '').trim() || null,
    permissions: Array.from(ed.selected),
  };

  try {
    if (ed.id) {
      await api(`${getPoliciesApiPrefix()}/roles/${encodeURIComponent(ed.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      if (typeof toast === 'function') toast(`Updated role "${name}"`, 'success');
    } else {
      await api(`${getPoliciesApiPrefix()}/roles`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (typeof toast === 'function') toast(`Created role "${name}"`, 'success');
    }
    closeRoleDrawer();
    await loadRoles();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to save role: ' + (err.message || String(err)), 'error');
    }
  }
}

async function deleteRoleItem(roleId, roleName) {
  const safeName = typeof escapeHtml === 'function' ? escapeHtml(roleName || '') : (roleName || '');
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: 'Delete Local Role',
        message: `Are you sure you want to delete role <strong>${safeName}</strong>?`,
        messageText: `Delete role "${roleName}"? Users assigned this role will immediately lose its permissions.`,
        warning: 'Users assigned this role will immediately lose all permissions granted by it. This action cannot be undone.',
        warningType: 'danger',
        confirmText: 'Delete Role',
        cancelText: 'Cancel',
        variant: 'danger',
        icon: '⚠️',
      })
    : (typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(`Delete role "${roleName}"? Users assigned this role will immediately lose its permissions.`)
        : true);
  if (!confirmed) {
    return;
  }
  try {
    await api(`${getPoliciesApiPrefix()}/roles/${encodeURIComponent(roleId)}`, { method: 'DELETE' });
    if (typeof toast === 'function') toast(`Deleted role "${roleName}"`, 'success');
    await loadRoles();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to delete role: ' + (err.message || String(err)), 'error');
    }
  }
}

if (typeof window !== 'undefined') {
  window.loadPolicies = loadPolicies;
  window.renderPoliciesView = renderPoliciesView;
  window.onPoliciesSearchInput = onPoliciesSearchInput;
  window.clearPoliciesFilters = clearPoliciesFilters;
  window.openPoliciesForResource = openPoliciesForResource;
  window.openResourceAccessDrawer = openResourceAccessDrawer;
  window.openPolicyModal = openPolicyModal;
  window.closePolicyModal = closePolicyModal;
  window.toggleResourceAccess = toggleResourceAccess;
  window.onAccessDrawerFieldChange = onAccessDrawerFieldChange;
  window.addAccessDrawerRule = addAccessDrawerRule;
  window.removeAccessDrawerRule = removeAccessDrawerRule;
  window.savePolicyModal = savePolicyModal;
  window.togglePoliciesSimulator = togglePoliciesSimulator;
  window.openAccessSimulatorDrawer = openAccessSimulatorDrawer;
  window.closeAccessSimulatorDrawer = closeAccessSimulatorDrawer;
  window.onSimFieldChange = onSimFieldChange;
  window.getSimFormState = getSimFormState;
  window.onSimResourceTypeChange = onSimResourceTypeChange;
  window.runPolicySimulation = runPolicySimulation;
  window.copyTextToClipboard = copyTextToClipboard;
  window.openUserAccessDrawer = openUserAccessDrawer;
  window.closeUserAccessDrawer = closeUserAccessDrawer;
  window.loadDrawerUserPermissions = loadDrawerUserPermissions;
  window.saveDrawerUserPermissions = saveDrawerUserPermissions;
  window.toggleDrawerUserRole = toggleDrawerUserRole;
  window.focusDrawerUserPermResource = focusDrawerUserPermResource;
  window.onDrawerUserPermTypeChange = onDrawerUserPermTypeChange;
  window.onDrawerUserPermResourceChange = onDrawerUserPermResourceChange;
  window.toggleAllDrawerUserPermForCurrentResource = toggleAllDrawerUserPermForCurrentResource;
  window.clearAllDrawerUserPermissions = clearAllDrawerUserPermissions;
  window.toggleDrawerUserPermScope = toggleDrawerUserPermScope;
  window.rolesState = rolesState;
  window.loadRoles = loadRoles;
  window.renderRolesView = renderRolesView;
  window.openRoleDrawer = openRoleDrawer;
  window.closeRoleDrawer = closeRoleDrawer;
  window.saveRoleDrawer = saveRoleDrawer;
  window.deleteRoleItem = deleteRoleItem;
  window.onRolePermTypeChange = onRolePermTypeChange;
  window.onRolePermResourceChange = onRolePermResourceChange;
  window.focusRolePermResource = focusRolePermResource;
  window.toggleRolePermScope = toggleRolePermScope;
  window.toggleAllRolePermForCurrentResource = toggleAllRolePermForCurrentResource;
  window.clearAllRolePermissions = clearAllRolePermissions;
}
