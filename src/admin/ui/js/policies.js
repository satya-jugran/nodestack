// ==========================================
// Central Access Policies, Permission Catalog & Unified Simulator
// ==========================================

const POLICY_RESOURCE_LABELS = {
  collection: 'Collection',
  function: 'Function',
  flow: 'Flow',
  queue: 'Queue',
  cron: 'Cron Schedule',
  app: 'App Admin',
};

const POLICY_SUBJECT_LABELS = {
  public: 'Public',
  authenticated: 'Authenticated',
  scope: 'Scope / Permission',
  role: 'Role Claim',
};

const POLICY_ACTIONS_BY_TYPE = {
  collection: ['list', 'view', 'create', 'update', 'delete', 'export', 'import', '*'],
  function: ['invoke', '*'],
  flow: ['execute', '*'],
  queue: ['send', 'read', 'delete', '*'],
  cron: ['read', 'trigger', '*'],
  app: ['admin'],
};

const policiesState = {
  policies: [],
  catalog: null,
  loading: false,
  filterResourceType: '',
  filterResourceName: '',
  filterSubjectType: '',
  search: '',
  entities: {
    collection: [],
    function: [],
    flow: [],
    queue: [],
    cron: [],
  },
  editingPolicy: null,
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

async function loadPolicies() {
  policiesState.loading = true;
  renderPoliciesView();
  try {
    const [polRes, catRes] = await Promise.all([
      api(`${getPoliciesApiPrefix()}/policies`),
      api(`${getPoliciesApiPrefix()}/permissions`).catch(() => null),
    ]);
    policiesState.policies = Array.isArray(polRes?.items) ? polRes.items : [];
    policiesState.catalog = catRes || null;
    await loadPolicyEntityLists();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to load access policies: ' + (err.message || String(err)), 'error');
    }
  } finally {
    policiesState.loading = false;
    updatePoliciesTabBadge();
    renderPoliciesView();
  }
}

async function loadPolicyEntityLists() {
  const cols = (typeof state !== 'undefined' && Array.isArray(state.collections)) ? state.collections : [];
  policiesState.entities.collection = cols.map((c) => ({
    name: c.name,
    rlsEnabled: Boolean(c.rlsEnabled),
    type: c.type,
    system: Boolean(c.system),
  }));

  const [fns, fls, qs, crs] = await Promise.all([
    api('/api/functions').catch(() => ({ items: [] })),
    api('/api/flows').catch(() => ({ items: [] })),
    api('/api/queues').catch(() => ({ items: [] })),
    api('/api/cron/schedules').catch(() => ({ items: [] })),
  ]);

  policiesState.entities.function = (Array.isArray(fns) ? fns : fns?.items || []).map((x) => ({ name: x.name }));
  policiesState.entities.flow = (Array.isArray(fls) ? fls : fls?.items || []).map((x) => ({ name: x.name }));
  policiesState.entities.queue = (Array.isArray(qs) ? qs : qs?.items || qs?.queues || []).map((x) => ({ name: x.name }));
  policiesState.entities.cron = (Array.isArray(crs) ? crs : crs?.items || crs?.schedules || []).map((x) => ({
    name: x.id || x.name,
    label: x.name ? `${x.name} (${x.id})` : x.id,
  }));
}

function updatePoliciesTabBadge() {
  const el = document.getElementById('auth-tab-policies-count');
  if (!el) return;
  const count = policiesState.policies.filter((p) => p.enabled).length;
  el.textContent = String(count);
  el.style.display = count > 0 ? 'inline-block' : 'none';
}

function openPoliciesForResource(resourceType, resourceName) {
  policiesState.filterResourceType = resourceType || '';
  policiesState.filterResourceName = resourceName || '';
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

function formatPolicySubjectBadge(p) {
  if (p.subjectType === 'public') {
    return '<span class="badge" style="background: rgba(245, 158, 11, 0.15); color: #d97706;">Public</span>';
  }
  if (p.subjectType === 'authenticated') {
    return '<span class="badge badge-primary">Authenticated</span>';
  }
  if (p.subjectType === 'scope') {
    return `<span class="badge" style="background: rgba(16, 185, 129, 0.15); color: #059669; font-family: var(--font-mono);">scope: ${escapeHtml(p.subjectValue || '')}</span>`;
  }
  if (p.subjectType === 'role') {
    return `<span class="badge" style="background: rgba(99, 102, 241, 0.15); color: #4f46e5; font-family: var(--font-mono);">role: ${escapeHtml(p.subjectValue || '')}</span>`;
  }
  return escapeHtml(p.subjectType || '');
}

function formatPolicyResourceBadge(p) {
  const typeLabel = p.resourceType === 'app' ? 'app' : p.resourceType;
  const target = p.resourceType === 'app' ? 'App Admin (*)' : p.resourceName;
  let rlsWarn = '';
  if (p.resourceType === 'collection' && p.resourceName !== '*') {
    const colMeta = policiesState.entities.collection.find((c) => c.name === p.resourceName);
    if (colMeta && !colMeta.rlsEnabled) {
      rlsWarn = ' <span class="badge badge-danger" title="Collection RLS is currently disabled — non-admins are blocked">RLS OFF</span>';
    }
  }
  return `<span style="font-family: var(--font-mono); font-size: 12px;"><strong>${escapeHtml(typeLabel)}</strong>:${escapeHtml(target)}</span>${rlsWarn}`;
}

function renderPoliciesView() {
  const mount = document.getElementById('auth-policies-mount');
  if (!mount) return;

  const filtered = policiesState.policies.filter((p) => {
    if (policiesState.filterResourceType && p.resourceType !== policiesState.filterResourceType) return false;
    if (policiesState.filterResourceName && p.resourceName.toLowerCase() !== policiesState.filterResourceName.toLowerCase()) return false;
    if (policiesState.filterSubjectType && p.subjectType !== policiesState.filterSubjectType) return false;
    if (policiesState.search) {
      const q = policiesState.search.toLowerCase();
      const hay = `${p.name} ${p.description} ${p.resourceType} ${p.resourceName} ${p.subjectType} ${p.subjectValue || ''} ${(p.actions || []).join(' ')} ${p.condition || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const catalog = policiesState.catalog;
  const uniqueScopes = catalog?.scopes || [];
  const uniqueRoles = catalog?.roles || [];

  mount.innerHTML = `
    <div class="auth-page-container">
      <div class="webhooks-header" style="margin-bottom: 1rem;">
        <div class="webhooks-title-area">
          <h2>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            Access Policies (PoLP)
          </h2>
          <p>
            Deny-by-default authorization across Collections, Functions, Flows, Queues, Crons, and App Admin.
            Collections stay <strong>Admin-only</strong> until RLS is enabled.
          </p>
        </div>
        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="togglePoliciesCatalog()">
            IdP Permission Catalog (${uniqueScopes.length + uniqueRoles.length})
          </button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="togglePoliciesSimulator()">
            Access Simulator
          </button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-new-policy" onclick="openPolicyModal()">
            + New Policy
          </button>
        </div>
      </div>

      ${policiesState.showCatalog ? renderPermissionCatalogPanel(uniqueScopes, uniqueRoles) : ''}
      ${policiesState.showSimulator ? renderAccessSimulatorPanel() : ''}

      <div class="card" style="padding: 1rem; margin-bottom: 1rem;">
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <input
            type="text"
            class="form-input"
            style="max-width: 240px;"
            placeholder="Search policies, scopes, entities..."
            value="${escapeHtml(policiesState.search)}"
            oninput="policiesState.search = this.value; renderPoliciesView();"
          />
          <select class="form-select" style="max-width: 185px;" onchange="policiesState.filterResourceType = this.value; policiesState.filterResourceName = ''; renderPoliciesView();">
            <option value="">All Resource Types</option>
            ${['collection', 'function', 'flow', 'queue', 'cron', 'app'].map((rt) => `<option value="${rt}" ${policiesState.filterResourceType === rt ? 'selected' : ''}>${POLICY_RESOURCE_LABELS[rt] || rt}</option>`).join('')}
          </select>
          <select class="form-select" style="max-width: 185px;" onchange="policiesState.filterSubjectType = this.value; renderPoliciesView();">
            <option value="">All Subjects</option>
            ${['public', 'authenticated', 'scope', 'role'].map((st) => `<option value="${st}" ${policiesState.filterSubjectType === st ? 'selected' : ''}>${POLICY_SUBJECT_LABELS[st] || st}</option>`).join('')}
          </select>
          ${policiesState.filterResourceName ? `
            <span class="badge badge-primary" style="display: inline-flex; align-items: center; gap: 6px;">
              Entity: ${escapeHtml(policiesState.filterResourceName)}
              <button type="button" style="background:none;border:none;color:inherit;cursor:pointer;padding:0;font-weight:bold;" onclick="policiesState.filterResourceName=''; renderPoliciesView();">&times;</button>
            </span>
          ` : ''}
          <button type="button" class="btn btn-secondary btn-sm" style="margin-left: auto;" onclick="loadPolicies()">Refresh</button>
        </div>
      </div>

      <div class="card" style="overflow-x: auto;">
        ${policiesState.loading ? `
          <div style="padding: 2rem; text-align: center; color: var(--text-muted);">Loading access policies...</div>
        ` : filtered.length === 0 ? `
          <div style="padding: 2.5rem; text-align: center; color: var(--text-muted);">
            <p style="margin: 0 0 0.75rem 0; font-weight: 600; color: var(--text-heading);">No matching access policies</p>
            <p style="margin: 0 0 1rem 0; font-size: 13px;">By default (PoLP), all entities are strictly Admin-only until you add an explicit policy.</p>
            <button type="button" class="btn btn-primary btn-sm" onclick="openPolicyModal()">+ Create First Policy</button>
          </div>
        ` : `
          <table class="data-table" style="width: 100%; border-collapse: collapse;">
            <thead>
              <tr>
                <th style="text-align: left; padding: 10px 12px;">Policy</th>
                <th style="text-align: left; padding: 10px 12px;">Subject</th>
                <th style="text-align: left; padding: 10px 12px;">Resource</th>
                <th style="text-align: left; padding: 10px 12px;">Actions</th>
                <th style="text-align: left; padding: 10px 12px;">Row Scope / RLS</th>
                <th style="text-align: right; padding: 10px 12px;">Controls</th>
              </tr>
            </thead>
            <tbody>
              ${filtered.map((p) => `
                <tr style="border-top: 1px solid var(--border-subtle); ${p.enabled ? '' : 'opacity: 0.55;'}">
                  <td style="padding: 10px 12px;">
                    <div style="font-weight: 600; color: var(--text-heading); font-size: 13px;">
                      ${escapeHtml(p.name)}
                      ${p.system ? '<span class="badge" style="margin-left: 6px; font-size: 10px;">System</span>' : ''}
                      ${!p.enabled ? '<span class="badge" style="margin-left: 6px; font-size: 10px;">Disabled</span>' : ''}
                    </div>
                    ${p.description ? `<div style="font-size: 11.5px; color: var(--text-muted); margin-top: 2px;">${escapeHtml(p.description)}</div>` : ''}
                  </td>
                  <td style="padding: 10px 12px;">${formatPolicySubjectBadge(p)}</td>
                  <td style="padding: 10px 12px;">${formatPolicyResourceBadge(p)}</td>
                  <td style="padding: 10px 12px;">
                    <div style="display: flex; gap: 4px; flex-wrap: wrap;">
                      ${(p.actions || []).map((a) => `<span class="badge" style="font-family: var(--font-mono); font-size: 11px;">${escapeHtml(a)}</span>`).join('')}
                    </div>
                  </td>
                  <td style="padding: 10px 12px;">
                    ${p.resourceType !== 'collection'
                      ? '<span style="font-size: 12px; color: var(--text-muted);">—</span>'
                      : p.rowScope === 'filtered'
                        ? `<code style="font-size: 11.5px; background: var(--bg-card-hover); padding: 2px 6px; border-radius: 4px;">${escapeHtml(p.condition || '')}</code>`
                        : '<span class="badge badge-warning" title="Grants access to all rows in the collection">All Rows</span>'
                    }
                  </td>
                  <td style="padding: 10px 12px; text-align: right; white-space: nowrap;">
                    ${p.system ? '<span style="font-size: 11px; color: var(--text-muted);">Managed</span>' : `
                      <button type="button" class="btn btn-secondary btn-sm" onclick="openPolicyModal('${escapeHtml(p.id)}')">Edit</button>
                      <button type="button" class="btn btn-danger btn-sm" style="margin-left: 4px;" onclick="deleteAccessPolicy('${escapeHtml(p.id)}')">Delete</button>
                    `}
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

function renderPermissionCatalogPanel(scopes, roles) {
  const scopeListText = scopes.map((s) => s.value).join('\n');
  return `
    <div class="card" style="padding: 1rem 1.25rem; margin-bottom: 1rem; border-left: 3px solid var(--accent-primary);">
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.75rem;">
        <div>
          <strong style="font-size: 13.5px; color: var(--text-heading);">External IdP</strong>
          <div style="font-size: 12px; color: var(--text-muted);">Create these exact permission strings on this app's Audience in your external IdP (or assign these roles in your OIDC IdP).</div>
        </div>
        ${scopes.length > 0 ? `<button type="button" class="btn btn-secondary btn-sm" onclick="copyTextToClipboard(${JSON.stringify(scopeListText)})">Copy Scopes</button>` : ''}
      </div>
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 1rem;">
        <div>
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); margin-bottom: 6px;">Scopes (Permissions)</div>
          ${scopes.length === 0 ? '<div style="font-size: 12px; color: var(--text-muted);">No scope-based policies configured yet.</div>' : scopes.map((s) => `
            <div style="padding: 6px 8px; background: var(--bg-card-hover); border-radius: 6px; margin-bottom: 6px;">
              <code style="font-weight: 600; color: var(--accent-primary);">${escapeHtml(s.value)}</code>
              <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">
                ${s.grants.map((g) => `${escapeHtml(g.resourceType)}:${escapeHtml(g.resourceName)} [${escapeHtml(g.actions.join(', '))}]`).join(' · ')}
              </div>
            </div>
          `).join('')}
        </div>
        <div>
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); margin-bottom: 6px;">Roles (OIDC <code>roles</code> claim)</div>
          ${roles.length === 0 ? '<div style="font-size: 12px; color: var(--text-muted);">No role-claim policies configured yet.</div>' : roles.map((r) => `
            <div style="padding: 6px 8px; background: var(--bg-card-hover); border-radius: 6px; margin-bottom: 6px;">
              <code style="font-weight: 600; color: #4f46e5;">${escapeHtml(r.value)}</code>
              <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">
                ${r.grants.map((g) => `${escapeHtml(g.resourceType)}:${escapeHtml(g.resourceName)} [${escapeHtml(g.actions.join(', '))}]`).join(' · ')}
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}

function renderAccessSimulatorPanel() {
  const res = policiesState.simResult;
  return `
    <div class="card" style="padding: 1rem 1.25rem; margin-bottom: 1rem; border-left: 3px solid #6366f1;">
      <div style="font-weight: 600; font-size: 13.5px; color: var(--text-heading); margin-bottom: 0.75rem;">Unified Access Simulator</div>
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; align-items: end;">
        <div>
          <label class="form-label" style="font-size: 11px;">Subject</label>
          <select id="sim-subject-type" class="form-select">
            <option value="public">Public (Anonymous)</option>
            <option value="authenticated">Authenticated User</option>
            <option value="scope" selected>OIDC / API Key Scope</option>
            <option value="role">OIDC Role</option>
            <option value="admin">Admin</option>
          </select>
        </div>
        <div>
          <label class="form-label" style="font-size: 11px;">Scopes / Roles (comma-sep)</label>
          <input id="sim-subject-values" type="text" class="form-input" placeholder="e.g. deals:read, app:admin" />
        </div>
        <div>
          <label class="form-label" style="font-size: 11px;">Resource Type</label>
          <select id="sim-resource-type" class="form-select" onchange="onSimResourceTypeChange(this.value)">
            ${['collection', 'function', 'flow', 'queue', 'cron', 'app'].map((rt) => `<option value="${rt}">${POLICY_RESOURCE_LABELS[rt] || rt}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="form-label" style="font-size: 11px;">Resource Name</label>
          <input id="sim-resource-name" type="text" class="form-input" placeholder="e.g. deals or *" />
        </div>
        <div>
          <label class="form-label" style="font-size: 11px;">Action</label>
          <select id="sim-action" class="form-select">
            ${POLICY_ACTIONS_BY_TYPE.collection.filter((a) => a !== '*').map((a) => `<option value="${a}">${a}</option>`).join('')}
          </select>
        </div>
        <div>
          <button type="button" class="btn btn-primary btn-sm" style="width: 100%;" onclick="runPolicySimulation()">Simulate</button>
        </div>
      </div>
      ${res ? `
        <div style="margin-top: 0.85rem; padding: 0.75rem 1rem; border-radius: 6px; background: ${res.allowed ? 'rgba(16, 185, 129, 0.1)' : 'rgba(239, 68, 68, 0.1)'}; border: 1px solid ${res.allowed ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'};">
          <div style="font-weight: 700; font-size: 13px; color: ${res.allowed ? '#059669' : '#dc2626'};">
            ${res.allowed ? 'ALLOW (200)' : 'DENY (403)'} — ${escapeHtml(res.reason || '')}
          </div>
          ${res.effectiveRowFilter ? `<div style="font-size: 12px; margin-top: 4px;">Effective SQL RLS Filter: <code>${escapeHtml(res.effectiveRowFilter)}</code></div>` : ''}
          ${res.matchedPolicies && res.matchedPolicies.length > 0 ? `<div style="font-size: 11.5px; color: var(--text-muted); margin-top: 4px;">Matched: ${res.matchedPolicies.map((m) => escapeHtml(m.name)).join(', ')}</div>` : ''}
        </div>
      ` : ''}
    </div>
  `;
}

function onSimResourceTypeChange(rt) {
  const actSel = document.getElementById('sim-action');
  if (!actSel) return;
  const actions = (POLICY_ACTIONS_BY_TYPE[rt] || ['*']).filter((a) => a !== '*');
  actSel.innerHTML = actions.map((a) => `<option value="${a}">${a}</option>`).join('');
}

async function runPolicySimulation() {
  const subjectType = document.getElementById('sim-subject-type')?.value || 'scope';
  const rawVals = (document.getElementById('sim-subject-values')?.value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const resourceType = document.getElementById('sim-resource-type')?.value || 'collection';
  const resourceName = resourceType === 'app' ? '*' : (document.getElementById('sim-resource-name')?.value?.trim() || '*');
  const action = document.getElementById('sim-action')?.value || 'list';

  try {
    policiesState.simResult = await api(`${getPoliciesApiPrefix()}/simulate`, {
      method: 'POST',
      body: JSON.stringify({
        subjectType,
        scopes: subjectType === 'scope' ? rawVals : [],
        roles: subjectType === 'role' ? rawVals : [],
        resourceType,
        resourceName,
        action,
      }),
    });
    renderPoliciesView();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Simulation failed: ' + (err.message || String(err)), 'error');
    }
  }
}

function togglePoliciesCatalog() {
  policiesState.showCatalog = !policiesState.showCatalog;
  renderPoliciesView();
}

function togglePoliciesSimulator() {
  policiesState.showSimulator = !policiesState.showSimulator;
  renderPoliciesView();
}

function handlePolicyDrawerKeyDown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    closePolicyModal();
  }
}

function openPolicyModal(policyId) {
  const existing = policyId ? policiesState.policies.find((p) => p.id === policyId) : null;
  policiesState.editingPolicy = existing
    ? { ...existing, actions: [...(existing.actions || [])] }
    : {
        id: null,
        name: '',
        description: '',
        enabled: true,
        subjectType: 'scope',
        subjectValue: '',
        resourceType: policiesState.filterResourceType || 'collection',
        resourceName: policiesState.filterResourceName || '',
        actions: [],
        rowScope: 'filtered',
        condition: '',
      };
  renderPolicyModal();
}

function closePolicyModal() {
  policiesState.editingPolicy = null;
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

function renderPolicyModal() {
  const p = policiesState.editingPolicy;
  if (!p) return;

  let root = document.getElementById('drawer-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'drawer-root';
    document.body.appendChild(root);
  }

  const isCollection = p.resourceType === 'collection';
  const isApp = p.resourceType === 'app';
  const needsSubjectValue = p.subjectType === 'scope' || p.subjectType === 'role';
  const allowedActions = POLICY_ACTIONS_BY_TYPE[p.resourceType] || [];
  const entityOptions = policiesState.entities[p.resourceType] || [];
  const selectedColMeta = isCollection
    ? policiesState.entities.collection.find((c) => c.name === p.resourceName)
    : null;
  const colRlsOff = Boolean(selectedColMeta && !selectedColMeta.rlsEnabled);
  const resourceLabel = POLICY_RESOURCE_LABELS[p.resourceType] || p.resourceType;

  const knownEntityNames = new Set(['*', ...entityOptions.map((e) => e.name)]);
  const useEntityDropdown = !isApp && entityOptions.length > 0 && (!p.resourceName || knownEntityNames.has(p.resourceName));

  root.innerHTML = `
    <div id="policy-drawer-backdrop" class="drawer-backdrop open" onclick="if(event.target===this) closePolicyModal()"></div>
    <aside
      id="policy-drawer-panel"
      class="record-drawer webhook-drawer open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="policy-drawer-title"
      tabindex="-1"
      style="width: 600px; max-width: 96vw;"
    >
      <div class="drawer-header">
        <div class="drawer-title-area">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          <h2 id="policy-drawer-title" class="drawer-title" style="margin: 0;">${p.id ? 'Edit Access Policy' : 'New Access Policy'}</h2>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" onclick="closePolicyModal()" aria-label="Close drawer">✕</button>
      </div>

      <form id="policy-drawer-form" onsubmit="savePolicyModal(event)" style="display: flex; flex-direction: column; flex: 1; min-height: 0;">
        <div class="drawer-body" style="flex: 1; overflow-y: auto; gap: 1rem;">
          <!-- General Details -->
          <div class="drawer-card" style="display: flex; flex-direction: column; gap: 0.85rem;">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px;">
              <div class="drawer-section-title" style="margin: 0;">General</div>
              <label class="toggle-switch" style="gap: 8px;">
                <span style="font-size: 12px; font-weight: 600; color: var(--text-muted);">Enabled</span>
                <input id="pol-enabled" type="checkbox" class="toggle-checkbox" ${p.enabled !== false ? 'checked' : ''} />
                <span class="toggle-slider"></span>
              </label>
            </div>

            <div class="form-group" style="margin: 0;">
              <label class="form-label" for="pol-name">Policy Name *</label>
              <input id="pol-name" type="text" class="form-input" required placeholder="e.g. Sales Rep Own Deals" value="${escapeHtml(p.name)}" />
            </div>

            <div class="form-group" style="margin: 0;">
              <label class="form-label" for="pol-desc">Description</label>
              <input id="pol-desc" type="text" class="form-input" placeholder="Optional note explaining who this grant is for" value="${escapeHtml(p.description || '')}" />
            </div>
          </div>

          <!-- Subject (Who) -->
          <div class="drawer-card" style="display: flex; flex-direction: column; gap: 0.85rem;">
            <div class="drawer-section-title" style="margin: 0;">Subject (Who)</div>
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
              <div class="form-group" style="margin: 0;">
                <label class="form-label" for="pol-subject-type">Subject Type *</label>
                <select id="pol-subject-type" class="form-select" onchange="onPolicyModalFieldChange('subjectType', this.value)">
                  ${!isApp ? `<option value="public" ${p.subjectType === 'public' ? 'selected' : ''}>Public (Anyone)</option>` : ''}
                  ${!isApp ? `<option value="authenticated" ${p.subjectType === 'authenticated' ? 'selected' : ''}>Authenticated User</option>` : ''}
                  <option value="scope" ${p.subjectType === 'scope' ? 'selected' : ''}>Scope / Permission</option>
                  <option value="role" ${p.subjectType === 'role' ? 'selected' : ''}>Role Claim (OIDC / Admin-only)</option>
                </select>
              </div>
              <div class="form-group" style="margin: 0;">
                <label class="form-label" for="pol-subject-value">${p.subjectType === 'role' ? 'Role Name *' : 'Scope / Permission String *'}</label>
                <input
                  id="pol-subject-value"
                  type="text"
                  class="form-input"
                  style="font-family: var(--font-mono);"
                  ${needsSubjectValue ? 'required' : 'disabled'}
                  placeholder="${needsSubjectValue ? (p.subjectType === 'role' ? 'e.g. manager' : 'e.g. deals:write') : 'Not required for this subject'}"
                  value="${needsSubjectValue ? escapeHtml(p.subjectValue || '') : ''}"
                />
              </div>
            </div>
          </div>

          <!-- Target & Actions (What) -->
          <div class="drawer-card" style="display: flex; flex-direction: column; gap: 0.85rem;">
            <div class="drawer-section-title" style="margin: 0;">Resource &amp; Actions (What)</div>
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
              <div class="form-group" style="margin: 0;">
                <label class="form-label" for="pol-resource-type">Resource Type *</label>
                <select id="pol-resource-type" class="form-select" onchange="onPolicyModalFieldChange('resourceType', this.value)">
                  ${['collection', 'function', 'flow', 'queue', 'cron', 'app'].map((rt) => `<option value="${rt}" ${p.resourceType === rt ? 'selected' : ''}>${POLICY_RESOURCE_LABELS[rt] || rt}</option>`).join('')}
                </select>
              </div>
              <div class="form-group" style="margin: 0;">
                <label class="form-label" for="pol-resource-name">Target ${escapeHtml(resourceLabel)} *</label>
                ${isApp ? `
                  <input id="pol-resource-name" type="text" class="form-input" value="*" disabled style="font-family: var(--font-mono); opacity: 0.75;" />
                ` : useEntityDropdown ? `
                  <select id="pol-resource-name" class="form-select" required onchange="onPolicyModalFieldChange('resourceName', this.value)">
                    <option value="" disabled ${!p.resourceName ? 'selected' : ''}>Select a ${escapeHtml(resourceLabel.toLowerCase())}...</option>
                    <option value="*" ${p.resourceName === '*' ? 'selected' : ''}>* (All ${escapeHtml(resourceLabel)}s)</option>
                    ${entityOptions.map((e) => {
                      const suffix = isCollection ? (e.rlsEnabled ? ' (RLS on)' : ' (Admin-only)') : '';
                      return `<option value="${escapeHtml(e.name)}" ${p.resourceName === e.name ? 'selected' : ''}>${escapeHtml((e.label || e.name) + suffix)}</option>`;
                    }).join('')}
                  </select>
                ` : `
                  <input id="pol-resource-name" list="pol-entity-datalist" type="text" class="form-input" required placeholder="Entity name or *" value="${escapeHtml(p.resourceName || '')}" onchange="onPolicyModalFieldChange('resourceName', this.value)" />
                  <datalist id="pol-entity-datalist">
                    <option value="*">* (All ${escapeHtml(resourceLabel)}s)</option>
                    ${entityOptions.map((e) => `<option value="${escapeHtml(e.name)}">${escapeHtml(e.label || e.name)}</option>`).join('')}
                  </datalist>
                `}
              </div>
            </div>

            ${colRlsOff ? `
              <div class="policy-rls-banner">
                <strong>PoLP Notice:</strong> Collection <code>${escapeHtml(p.resourceName)}</code> currently has <strong>RLS disabled (Admin-only)</strong>.
                <label style="display: flex; align-items: center; gap: 8px; margin-top: 8px; cursor: pointer; font-weight: 600;">
                  <input id="pol-enable-rls" type="checkbox" checked style="accent-color: var(--accent-primary);" />
                  <span>Enable RLS on <code>${escapeHtml(p.resourceName)}</code> when saving this policy</span>
                </label>
              </div>
            ` : ''}

            <div class="form-group" style="margin: 0;">
              <label class="form-label">Allowed Actions *</label>
              <div class="policy-action-grid">
                ${allowedActions.map((act) => `
                  <label class="policy-action-chip">
                    <input type="checkbox" class="pol-action-check" value="${act}" ${(p.actions || []).includes(act) ? 'checked' : ''} />
                    <span>${act === '*' ? '* (all)' : act}</span>
                  </label>
                `).join('')}
              </div>
            </div>
          </div>

          ${isCollection ? `
            <!-- Row-Level Security -->
            <div class="drawer-card" style="display: flex; flex-direction: column; gap: 0.85rem;">
              <div class="drawer-section-title" style="margin: 0;">Row-Level Security (Row Scope)</div>
              <div class="policy-radio-grid">
                <label class="policy-radio-card">
                  <input type="radio" name="pol-row-scope" value="filtered" ${p.rowScope === 'filtered' ? 'checked' : ''} onchange="onPolicyModalFieldChange('rowScope', 'filtered')" />
                  <span class="policy-radio-body">
                    <strong>Filtered Rows (RLS)</strong>
                    <span>Restrict access using a row condition</span>
                  </span>
                </label>
                <label class="policy-radio-card">
                  <input type="radio" name="pol-row-scope" value="all" ${p.rowScope !== 'filtered' ? 'checked' : ''} onchange="onPolicyModalFieldChange('rowScope', 'all')" />
                  <span class="policy-radio-body">
                    <strong>All Rows</strong>
                    <span>Grant access to every row in this table</span>
                  </span>
                </label>
              </div>
              ${p.rowScope === 'filtered' ? `
                <div class="form-group" style="margin: 0;">
                  <label class="form-label" for="pol-condition">Row Filter Expression *</label>
                  <input id="pol-condition" type="text" class="form-input" style="font-family: var(--font-mono);" required placeholder="e.g. owner = @request.auth.identityId" value="${escapeHtml(p.condition || '')}" />
                  <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px;">
                    ${['owner = @request.auth.identityId', 'owner = @request.auth.id', 'id = @request.auth.identityId', 'status = "published"'].map((preset) => `
                      <button type="button" class="btn btn-secondary btn-sm" style="font-size: 11px; padding: 3px 8px; font-family: var(--font-mono);" onclick="document.getElementById('pol-condition').value=${JSON.stringify(preset)}">${escapeHtml(preset)}</button>
                    `).join('')}
                  </div>
                </div>
              ` : `
                <div style="font-size: 12px; color: #d97706;">Warning: grants access to every row in the collection for the selected actions.</div>
              `}
            </div>
          ` : ''}
        </div>

        <div class="drawer-footer" style="padding: 1rem 1.5rem; border-top: 1px solid var(--border-subtle); display: flex; justify-content: flex-end; gap: 0.65rem; background: var(--bg-card);">
          <button type="button" class="btn btn-secondary btn-sm" onclick="closePolicyModal()">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm" style="font-weight: 600;">${p.id ? 'Save Policy' : 'Create Policy'}</button>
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

function onPolicyModalFieldChange(field, value) {
  const p = policiesState.editingPolicy;
  if (!p) return;
  p.name = document.getElementById('pol-name')?.value ?? p.name;
  p.description = document.getElementById('pol-desc')?.value ?? p.description;
  p.enabled = document.getElementById('pol-enabled')?.checked ?? p.enabled;
  p.subjectValue = document.getElementById('pol-subject-value')?.value ?? p.subjectValue;
  p.condition = document.getElementById('pol-condition')?.value ?? p.condition;
  p.actions = Array.from(document.querySelectorAll('.pol-action-check:checked')).map((el) => el.value);

  p[field] = value;
  if (field === 'resourceType') {
    p.actions = value === 'app' ? ['admin'] : [];
    p.resourceName = value === 'app' ? '*' : '';
    if (value === 'app' && (p.subjectType === 'public' || p.subjectType === 'authenticated')) {
      p.subjectType = 'scope';
    }
    if (value !== 'collection') {
      p.rowScope = 'all';
      p.condition = '';
    } else {
      p.rowScope = 'filtered';
    }
  }
  renderPolicyModal();
}

async function savePolicyModal(event) {
  if (event && event.preventDefault) event.preventDefault();
  const p = policiesState.editingPolicy;
  if (!p) return;

  const actions = Array.from(document.querySelectorAll('.pol-action-check:checked')).map((el) => el.value);
  if (actions.length === 0) {
    if (typeof toast === 'function') toast('Select at least one action', 'error');
    return;
  }

  const subjectType = document.getElementById('pol-subject-type')?.value || 'scope';
  const subjectValue = (subjectType === 'scope' || subjectType === 'role')
    ? (document.getElementById('pol-subject-value')?.value?.trim() || '')
    : null;
  const resourceType = document.getElementById('pol-resource-type')?.value || 'collection';
  const resourceName = resourceType === 'app' ? '*' : (document.getElementById('pol-resource-name')?.value?.trim() || '');
  const rowScope = resourceType === 'collection'
    ? (document.querySelector('input[name="pol-row-scope"]:checked')?.value || 'filtered')
    : 'all';
  const condition = resourceType === 'collection' && rowScope === 'filtered'
    ? (document.getElementById('pol-condition')?.value?.trim() || '')
    : null;
  const enableRls = Boolean(document.getElementById('pol-enable-rls')?.checked);

  const payload = {
    name: document.getElementById('pol-name')?.value?.trim() || '',
    description: document.getElementById('pol-desc')?.value?.trim() || '',
    enabled: Boolean(document.getElementById('pol-enabled')?.checked),
    subjectType,
    subjectValue,
    resourceType,
    resourceName,
    actions,
    rowScope,
    condition,
    ...(enableRls ? { enableRls: true } : {}),
  };

  try {
    if (p.id) {
      await api(`${getPoliciesApiPrefix()}/policies/${encodeURIComponent(p.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      if (typeof toast === 'function') toast('Access policy updated', 'success');
    } else {
      await api(`${getPoliciesApiPrefix()}/policies`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (typeof toast === 'function') toast('Access policy created', 'success');
    }
    closePolicyModal();
    if (enableRls && typeof loadCollections === 'function') {
      await loadCollections();
    }
    await loadPolicies();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to save policy: ' + (err.message || String(err)), 'error');
    }
  }
}

async function deleteAccessPolicy(id) {
  if (typeof confirm === 'function' && !confirm('Delete this access policy?')) return;
  try {
    await api(`${getPoliciesApiPrefix()}/policies/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (typeof toast === 'function') toast('Access policy deleted', 'success');
    await loadPolicies();
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to delete policy: ' + (err.message || String(err)), 'error');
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

if (typeof window !== 'undefined') {
  window.loadPolicies = loadPolicies;
  window.renderPoliciesView = renderPoliciesView;
  window.openPoliciesForResource = openPoliciesForResource;
  window.openPolicyModal = openPolicyModal;
  window.closePolicyModal = closePolicyModal;
  window.onPolicyModalFieldChange = onPolicyModalFieldChange;
  window.savePolicyModal = savePolicyModal;
  window.deleteAccessPolicy = deleteAccessPolicy;
  window.togglePoliciesCatalog = togglePoliciesCatalog;
  window.togglePoliciesSimulator = togglePoliciesSimulator;
  window.onSimResourceTypeChange = onSimResourceTypeChange;
  window.runPolicySimulation = runPolicySimulation;
  window.copyTextToClipboard = copyTextToClipboard;
}
