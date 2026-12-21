// ==========================================
// Authentication & External OIDC Management
// ==========================================

const authState = {
  subTab: 'identity', // 'identity' | 'users' | 'policies' | 'roles' | 'api-keys'
  saving: false,
};

if (typeof window !== 'undefined') {
  window.authState = authState;
}

function parseCommaList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function updateSidebarAuthBadge() {
  if (typeof document === 'undefined') return;
  const badge = document.getElementById('sidebar-auth-badge');
  if (!badge) return;

  const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';
  const modeLabel = activeMode === 'external_oidc' ? 'OIDC' : (activeMode === 'hybrid' ? 'Hybrid' : 'Local');
  if (activeMode === 'external_oidc') {
    badge.textContent = 'OIDC';
    badge.className = 'badge badge-primary sidebar-status-pill is-oidc';
    badge.style.display = 'inline-flex';
  } else if (activeMode === 'hybrid') {
    badge.textContent = 'Hybrid';
    badge.className = 'badge badge-primary sidebar-status-pill is-hybrid';
    badge.style.display = 'inline-flex';
  } else {
    badge.textContent = 'Local';
    badge.className = 'badge badge-primary sidebar-status-pill';
    badge.style.display = 'inline-flex';
  }

  const homeIamBadge = document.getElementById('home-status-iam-label');
  if (homeIamBadge) {
    homeIamBadge.textContent = modeLabel;
  }
}

function renderAppAuthFieldsHtml(prefix, app) {
  const authMode = app?.authMode || 'local';
  const authConfig = app?.authConfig || {};
  const oidc = authConfig.oidc || {};
  const introspection = oidc.introspection || {};
  const hasSavedSecret = introspection.clientSecret === '[REDACTED]';

  const audienceValue = Array.isArray(oidc.audience)
    ? oidc.audience.join(', ')
    : (oidc.audience || '');
  const allowedClientIdsValue = Array.isArray(oidc.allowedClientIds) ? oidc.allowedClientIds.join(', ') : '';

  const hasAdvancedValues = Boolean(
    oidc.jwksUri ||
    allowedClientIdsValue ||
    oidc.profileCollection ||
    authConfig.allowSuperAdminBypass === false ||
    oidc.requireDpop ||
    introspection.enabled
  );

  const allowSuperAdminBypass = authConfig.allowSuperAdminBypass !== false;
  const allowSelfRegistration = authConfig.allowSelfRegistration !== false;
  const autoLinkVerifiedEmail = authConfig.autoLinkVerifiedEmail !== false;
  const minPasswordLength = Math.max(8, Math.min(128, Number(authConfig.minPasswordLength || 8)));
  const requireVerifiedEmail = Boolean(authConfig.requireVerifiedEmail);
  const defaultRoleIds = new Set(Array.isArray(authConfig.defaultRoleIds) ? authConfig.defaultRoleIds : []);
  const availableRoles =
    typeof rolesState !== 'undefined' && Array.isArray(rolesState.roles) && rolesState.roles.length > 0
      ? rolesState.roles
      : typeof iamUsersState !== 'undefined' && Array.isArray(iamUsersState.availableRoles)
        ? iamUsersState.availableRoles
        : [];

  return `
    <fieldset class="app-auth-mode-fieldset">
      <legend class="form-label" style="margin-bottom: 6px;">Authentication Mode</legend>
      <div class="app-auth-mode-grid">
        <label class="app-auth-mode-option" for="${prefix}-auth-mode-local">
          <input
            type="radio"
            id="${prefix}-auth-mode-local"
            name="${prefix}-auth-mode"
            value="local"
            ${authMode === 'local' ? 'checked' : ''}
            onchange="onAppAuthModeChange('${prefix}', 'local')"
          />
          <span class="app-auth-mode-body">
            <strong>Local (Built-in)</strong>
            <span>NodeStack handles users &amp; passwords</span>
          </span>
        </label>

        <label class="app-auth-mode-option" for="${prefix}-auth-mode-external">
          <input
            type="radio"
            id="${prefix}-auth-mode-external"
            name="${prefix}-auth-mode"
            value="external_oidc"
            ${authMode === 'external_oidc' ? 'checked' : ''}
            onchange="onAppAuthModeChange('${prefix}', 'external_oidc')"
          />
          <span class="app-auth-mode-body">
            <strong>External OIDC</strong>
            <span>Verify JWTs via WitsAuth / Auth0 / Keycloak</span>
          </span>
        </label>

        <label class="app-auth-mode-option" for="${prefix}-auth-mode-hybrid">
          <input
            type="radio"
            id="${prefix}-auth-mode-hybrid"
            name="${prefix}-auth-mode"
            value="hybrid"
            ${authMode === 'hybrid' ? 'checked' : ''}
            onchange="onAppAuthModeChange('${prefix}', 'hybrid')"
          />
          <span class="app-auth-mode-body">
            <strong>Hybrid</strong>
            <span>Accept both external OIDC &amp; local auth</span>
          </span>
        </label>
      </div>
    </fieldset>

    <div id="${prefix}-oidc-panel" class="app-oidc-panel" style="display: ${authMode === 'local' ? 'none' : 'block'};">
      <div id="${prefix}-auth-error" class="app-auth-error" role="alert" style="display: none;"></div>

      <div class="form-group">
        <label class="form-label" for="${prefix}-oidc-issuer">Issuer URL *</label>
        <input
          type="url"
          id="${prefix}-oidc-issuer"
          class="form-input"
          placeholder="https://auth.example.com/my-project"
          value="${escapeHtml(oidc.issuer || '')}"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          style="font-family: var(--font-mono, monospace);"
        />
        <div class="form-hint" style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">
          Exact <code>iss</code> claim from your Identity Provider (JWKS URI is auto-discovered unless overridden below).
        </div>
      </div>

      <div class="form-group" style="margin-bottom: 0.5rem;">
        <label class="form-label" for="${prefix}-oidc-audience">Audience (<code>aud</code>) *</label>
        <input
          type="text"
          id="${prefix}-oidc-audience"
          class="form-input"
          placeholder="https://my-app.example.com (comma-separated for multiple)"
          value="${escapeHtml(audienceValue)}"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          style="font-family: var(--font-mono, monospace);"
        />
      </div>

      <details class="app-advanced-details" id="${prefix}-oidc-advanced" ${hasAdvancedValues ? 'open' : ''}>
        <summary>Advanced OIDC Settings (Optional)</summary>
        <div class="app-advanced-body">
          <div class="form-group">
            <label class="form-label" for="${prefix}-oidc-jwks-uri">JWKS URI Override</label>
            <input
              type="url"
              id="${prefix}-oidc-jwks-uri"
              class="form-input"
              placeholder="Auto-discovered via /.well-known/openid-configuration"
              value="${escapeHtml(oidc.jwksUri || '')}"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
              style="font-family: var(--font-mono, monospace);"
            />
          </div>

          <div class="app-oidc-two-col">
            <div class="form-group">
              <label class="form-label" for="${prefix}-oidc-client-ids">Allowed Client IDs (<code>azp</code>)</label>
              <input
                type="text"
                id="${prefix}-oidc-client-ids"
                class="form-input"
                placeholder="Leave blank to allow any client"
                value="${escapeHtml(allowedClientIdsValue)}"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
              />
            </div>

            <div class="form-group">
              <label class="form-label" for="${prefix}-oidc-profile-collection">Shadow Profile Collection</label>
              <input
                type="text"
                id="${prefix}-oidc-profile-collection"
                class="form-input"
                placeholder="e.g. profiles"
                value="${escapeHtml(oidc.profileCollection || '')}"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
              />
            </div>
          </div>

          <div class="app-oidc-checkboxes">
            <label class="app-oidc-check-row" for="${prefix}-allow-superadmin">
              <input
                type="checkbox"
                id="${prefix}-allow-superadmin"
                ${allowSuperAdminBypass ? 'checked' : ''}
              />
              <span>Allow Host Super-Admin Bypass</span>
            </label>

            <label class="app-oidc-check-row" for="${prefix}-oidc-require-dpop">
              <input
                type="checkbox"
                id="${prefix}-oidc-require-dpop"
                ${oidc.requireDpop ? 'checked' : ''}
              />
              <span>Require DPoP Proof (RFC 9449)</span>
            </label>

            <label class="app-oidc-check-row" for="${prefix}-oidc-introspection-enabled">
              <input
                type="checkbox"
                id="${prefix}-oidc-introspection-enabled"
                ${introspection.enabled ? 'checked' : ''}
                onchange="onAppIntrospectionToggle('${prefix}', this.checked)"
              />
              <span>Enable RFC 7662 Token Introspection</span>
            </label>
          </div>

          <div id="${prefix}-introspection-fields" class="app-introspection-panel" style="display: ${introspection.enabled ? 'block' : 'none'};">
            <div class="form-group">
              <label class="form-label" for="${prefix}-oidc-introspection-endpoint">Introspection Endpoint *</label>
              <input
                type="url"
                id="${prefix}-oidc-introspection-endpoint"
                class="form-input"
                placeholder="https://auth.example.com/oauth2/introspect"
                value="${escapeHtml(introspection.endpoint || '')}"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                style="font-family: var(--font-mono, monospace);"
              />
            </div>

            <div class="app-oidc-two-col">
              <div class="form-group">
                <label class="form-label" for="${prefix}-oidc-introspection-client-id">Introspection Client ID *</label>
                <input
                  type="text"
                  id="${prefix}-oidc-introspection-client-id"
                  class="form-input"
                  placeholder="client_id"
                  value="${escapeHtml(introspection.clientId || '')}"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                />
              </div>

              <div class="form-group">
                <label class="form-label" for="${prefix}-oidc-introspection-ttl">Cache TTL (sec)</label>
                <input
                  type="number"
                  id="${prefix}-oidc-introspection-ttl"
                  class="form-input"
                  min="0"
                  max="3600"
                  value="${escapeHtml(String(introspection.cacheTtlSec ?? 15))}"
                />
              </div>
            </div>

            <div class="form-group" style="margin-bottom: 0;">
              <label class="form-label" for="${prefix}-oidc-introspection-client-secret">Introspection Client Secret</label>
              <input
                type="password"
                id="${prefix}-oidc-introspection-client-secret"
                class="form-input"
                autocomplete="new-password"
                placeholder="${hasSavedSecret ? 'Secret stored — leave blank to keep current' : 'Optional client secret'}"
                value=""
              />
              ${hasSavedSecret ? `
                <label class="app-oidc-check-row" for="${prefix}-oidc-introspection-clear-secret" style="margin-top: 6px; font-size: 11.5px;">
                  <input type="checkbox" id="${prefix}-oidc-introspection-clear-secret" />
                  <span>Clear stored introspection secret</span>
                </label>
              ` : ''}
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="${prefix}-policy-panel" style="margin-top: 1.15rem; padding-top: 1rem; border-top: 1px solid var(--border-subtle); display: flex; flex-direction: column; gap: 0.75rem;">
      <div style="font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted);">
        Registration, Linking &amp; Password Policy
      </div>

      <div class="app-oidc-checkboxes" style="display: flex; flex-direction: column; gap: 8px;">
        <label class="app-oidc-check-row" for="${prefix}-allow-self-registration" id="${prefix}-self-reg-row" style="display: ${authMode === 'external_oidc' ? 'none' : 'flex'};">
          <input type="checkbox" id="${prefix}-allow-self-registration" ${allowSelfRegistration ? 'checked' : ''} />
          <span>Allow Self-Registration (<code>POST /api/auth/register</code>)</span>
        </label>

        <label class="app-oidc-check-row" for="${prefix}-auto-link-verified-email">
          <input type="checkbox" id="${prefix}-auto-link-verified-email" ${autoLinkVerifiedEmail ? 'checked' : ''} />
          <span>Auto-Link Verified Email Across Providers (OAuth2 &amp; External OIDC)</span>
        </label>

        <label class="app-oidc-check-row" for="${prefix}-require-verified-email" id="${prefix}-require-verified-row" style="display: ${authMode === 'external_oidc' ? 'none' : 'flex'};">
          <input type="checkbox" id="${prefix}-require-verified-email" ${requireVerifiedEmail ? 'checked' : ''} />
          <span>Require Verified Email Before Local Password Login</span>
        </label>
      </div>

      <div id="${prefix}-password-policy-row" style="display: ${authMode === 'external_oidc' ? 'none' : 'grid'}; grid-template-columns: minmax(0, 200px) 1fr; gap: 12px; align-items: end;">
        <div class="form-group" style="margin: 0;">
          <label class="form-label" for="${prefix}-min-password-length">Minimum Password Length</label>
          <input
            type="number"
            id="${prefix}-min-password-length"
            class="form-input"
            min="8"
            max="128"
            value="${escapeHtml(String(minPasswordLength))}"
          />
        </div>
        <div style="font-size: 11.5px; color: var(--text-muted); padding-bottom: 8px;">
          Enforced on registration, password resets, and admin user creation (8–128 characters).
        </div>
      </div>

      <div id="${prefix}-default-roles-row" style="display: ${authMode === 'external_oidc' || availableRoles.length === 0 ? 'none' : 'block'};">
        <div class="form-label" style="margin-bottom: 6px;">Default Signup Roles</div>
        <div style="display: flex; flex-wrap: wrap; gap: 8px 16px;">
          ${availableRoles.map((role) => `
            <label style="display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; cursor: pointer;">
              <input
                type="checkbox"
                class="${prefix}-default-role-cb"
                value="${escapeHtml(role.id)}"
                ${defaultRoleIds.has(role.id) ? 'checked' : ''}
                style="width: 14px; height: 14px; accent-color: var(--accent-primary);"
              />
              <span>${escapeHtml(role.name)}</span>
            </label>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}

function onAppAuthModeChange(prefix, mode) {
  const panel = document.getElementById(`${prefix}-oidc-panel`);
  const errEl = document.getElementById(`${prefix}-auth-error`);
  const isOidcOnly = mode === 'external_oidc';
  if (panel) {
    panel.style.display = mode === 'local' ? 'none' : 'block';
  }
  const selfRegRow = document.getElementById(`${prefix}-self-reg-row`);
  if (selfRegRow) selfRegRow.style.display = isOidcOnly ? 'none' : 'flex';
  const reqVerRow = document.getElementById(`${prefix}-require-verified-row`);
  if (reqVerRow) reqVerRow.style.display = isOidcOnly ? 'none' : 'flex';
  const pwRow = document.getElementById(`${prefix}-password-policy-row`);
  if (pwRow) pwRow.style.display = isOidcOnly ? 'none' : 'grid';
  const rolesRow = document.getElementById(`${prefix}-default-roles-row`);
  if (rolesRow) {
    const hasRoles = document.querySelectorAll(`.${prefix}-default-role-cb`).length > 0;
    rolesRow.style.display = !isOidcOnly && hasRoles ? 'block' : 'none';
  }
  if (errEl) {
    errEl.style.display = 'none';
    errEl.textContent = '';
  }
}

function onAppIntrospectionToggle(prefix, enabled) {
  const panel = document.getElementById(`${prefix}-introspection-fields`);
  if (panel) {
    panel.style.display = enabled ? 'block' : 'none';
  }
}

function showAppAuthError(prefix, message, focusEl) {
  const errEl = document.getElementById(`${prefix}-auth-error`);
  if (errEl) {
    errEl.textContent = message;
    errEl.style.display = 'block';
  }
  if (focusEl && typeof focusEl.focus === 'function') {
    const detailsEl = focusEl.closest ? focusEl.closest('details') : null;
    if (detailsEl) detailsEl.open = true;
    focusEl.focus();
  }
}

function isValidHttpUrl(str) {
  try {
    const parsed = new URL(str);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function collectAppAuthPayload(prefix, existingApp) {
  const checkedRadio = document.querySelector(`input[name="${prefix}-auth-mode"]:checked`);
  const authMode = checkedRadio ? checkedRadio.value : 'local';
  const errEl = document.getElementById(`${prefix}-auth-error`);
  if (errEl) {
    errEl.style.display = 'none';
    errEl.textContent = '';
  }

  const allowSelfRegEl = document.getElementById(`${prefix}-allow-self-registration`);
  const autoLinkEl = document.getElementById(`${prefix}-auto-link-verified-email`);
  const reqVerifiedEl = document.getElementById(`${prefix}-require-verified-email`);
  const minPwEl = document.getElementById(`${prefix}-min-password-length`);
  const roleCbs = document.querySelectorAll(`.${prefix}-default-role-cb`);

  const policyConfig = {};
  if (allowSelfRegEl) policyConfig.allowSelfRegistration = Boolean(allowSelfRegEl.checked);
  if (autoLinkEl) policyConfig.autoLinkVerifiedEmail = Boolean(autoLinkEl.checked);
  if (reqVerifiedEl) policyConfig.requireVerifiedEmail = Boolean(reqVerifiedEl.checked);
  if (minPwEl && minPwEl.value !== '') {
    const n = Number(minPwEl.value);
    if (!Number.isFinite(n) || n < 8 || n > 128) {
      showAppAuthError(prefix, 'Minimum password length must be between 8 and 128.', minPwEl);
      return { ok: false };
    }
    policyConfig.minPasswordLength = Math.floor(n);
  }
  if (roleCbs.length > 0) {
    policyConfig.defaultRoleIds = Array.from(roleCbs)
      .filter((cb) => cb.checked)
      .map((cb) => cb.value);
  } else if (Array.isArray(existingApp?.authConfig?.defaultRoleIds)) {
    policyConfig.defaultRoleIds = [...existingApp.authConfig.defaultRoleIds];
  }

  if (authMode === 'local') {
    return {
      ok: true,
      authMode: 'local',
      authConfig: Object.keys(policyConfig).length > 0 ? policyConfig : (existingApp ? null : undefined),
    };
  }

  const issuerInput = document.getElementById(`${prefix}-oidc-issuer`);
  const audienceInput = document.getElementById(`${prefix}-oidc-audience`);
  const jwksUriInput = document.getElementById(`${prefix}-oidc-jwks-uri`);
  const clientIdsInput = document.getElementById(`${prefix}-oidc-client-ids`);
  const profileColInput = document.getElementById(`${prefix}-oidc-profile-collection`);
  const allowSuperAdminEl = document.getElementById(`${prefix}-allow-superadmin`);
  const requireDpopEl = document.getElementById(`${prefix}-oidc-require-dpop`);
  const introspectionEnabledEl = document.getElementById(`${prefix}-oidc-introspection-enabled`);

  const issuer = issuerInput?.value?.trim() || '';
  if (!issuer || !isValidHttpUrl(issuer)) {
    showAppAuthError(prefix, 'A valid Issuer URL (http:// or https://) is required for External OIDC.', issuerInput);
    return { ok: false };
  }

  const audienceList = parseCommaList(audienceInput?.value || '');
  if (audienceList.length === 0) {
    showAppAuthError(prefix, 'At least one Audience (aud) value is required for External OIDC.', audienceInput);
    return { ok: false };
  }

  const jwksUri = jwksUriInput?.value?.trim() || '';
  if (jwksUri && !isValidHttpUrl(jwksUri)) {
    showAppAuthError(prefix, 'JWKS URI Override must be a valid http:// or https:// URL.', jwksUriInput);
    return { ok: false };
  }

  const existingOidc = existingApp?.authConfig?.oidc || {};
  const oidc = {
    issuer,
    audience: audienceList.length === 1 ? audienceList[0] : audienceList,
  };

  // Preserve API/MCP-configured fields that are not directly editable in the Admin UI
  if (Array.isArray(existingOidc.algorithms) && existingOidc.algorithms.length > 0) {
    oidc.algorithms = [...existingOidc.algorithms];
  }
  if (Array.isArray(existingOidc.acceptedTokenTypes) && existingOidc.acceptedTokenTypes.length > 0) {
    oidc.acceptedTokenTypes = [...existingOidc.acceptedTokenTypes];
  }
  if (existingOidc.claims && typeof existingOidc.claims === 'object') {
    oidc.claims = { ...existingOidc.claims };
  }
  if (existingOidc.clockToleranceSec !== undefined) {
    oidc.clockToleranceSec = existingOidc.clockToleranceSec;
  }
  if (existingOidc.jwksCacheTtlSec !== undefined) {
    oidc.jwksCacheTtlSec = existingOidc.jwksCacheTtlSec;
  }

  if (jwksUri) oidc.jwksUri = jwksUri;

  const allowedClientIds = parseCommaList(clientIdsInput?.value || '');
  if (allowedClientIds.length > 0) oidc.allowedClientIds = allowedClientIds;

  const profileCollection = profileColInput?.value?.trim() || '';
  if (profileCollection) oidc.profileCollection = profileCollection;

  if (requireDpopEl?.checked) {
    oidc.requireDpop = true;
  }

  if (introspectionEnabledEl?.checked) {
    const endpointInput = document.getElementById(`${prefix}-oidc-introspection-endpoint`);
    const clientIdInput = document.getElementById(`${prefix}-oidc-introspection-client-id`);
    const secretInput = document.getElementById(`${prefix}-oidc-introspection-client-secret`);
    const clearSecretEl = document.getElementById(`${prefix}-oidc-introspection-clear-secret`);
    const ttlInput = document.getElementById(`${prefix}-oidc-introspection-ttl`);

    const endpoint = endpointInput?.value?.trim() || '';
    const clientId = clientIdInput?.value?.trim() || '';

    if (!endpoint || !isValidHttpUrl(endpoint)) {
      showAppAuthError(prefix, 'Introspection Endpoint must be a valid http:// or https:// URL.', endpointInput);
      return { ok: false };
    }
    if (!clientId) {
      showAppAuthError(prefix, 'Introspection Client ID is required when introspection is enabled.', clientIdInput);
      return { ok: false };
    }

    const introspection = {
      enabled: true,
      endpoint,
      clientId,
    };

    const ttlRaw = ttlInput?.value?.trim();
    if (ttlRaw !== '' && ttlRaw !== undefined && Number.isFinite(Number(ttlRaw))) {
      introspection.cacheTtlSec = Math.max(0, Math.min(3600, Math.floor(Number(ttlRaw))));
    }

    const typedSecret = secretInput?.value ?? '';
    if (clearSecretEl?.checked) {
      introspection.clientSecret = '';
    } else if (typedSecret.length > 0) {
      introspection.clientSecret = typedSecret;
    } else if (existingApp?.authConfig?.oidc?.introspection?.clientSecret === '[REDACTED]') {
      introspection.clientSecret = '[REDACTED]';
    }

    oidc.introspection = introspection;
  }

  const allowSuperAdminBypass = allowSuperAdminEl ? Boolean(allowSuperAdminEl.checked) : true;

  return {
    ok: true,
    authMode,
    authConfig: {
      ...policyConfig,
      allowSuperAdminBypass,
      oidc,
    },
  };
}

function switchAuthSubTab(subTab, pushState = true) {
  const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';
  const normalized =
    subTab === 'users'
      ? 'users'
      : subTab === 'api-keys'
        ? 'api-keys'
        : subTab === 'policies'
          ? 'policies'
          : subTab === 'roles' && activeMode !== 'external_oidc'
            ? 'roles'
            : 'identity';
  authState.subTab = normalized;
  if (pushState && typeof updateUrl === 'function') {
    const targetUrl =
      authState.subTab === 'users'
        ? '/_/auth/users'
        : authState.subTab === 'api-keys'
          ? '/_/auth/api-keys'
          : authState.subTab === 'policies'
            ? '/_/auth/policies'
            : authState.subTab === 'roles'
              ? '/_/auth/roles'
              : '/_/auth';
    updateUrl(targetUrl);
  }
  if (typeof updateBreadcrumbs === 'function') {
    updateBreadcrumbs();
  }
  renderAuthView();
  if (authState.subTab === 'users' && typeof loadIamUsers === 'function') {
    loadIamUsers();
  } else if (authState.subTab === 'api-keys' && typeof loadApiKeys === 'function') {
    loadApiKeys();
  } else if (authState.subTab === 'policies' && typeof loadPolicies === 'function') {
    loadPolicies();
  } else if (authState.subTab === 'roles' && typeof loadRoles === 'function') {
    loadRoles();
  }
}

function renderAuthView() {
  const container = document.getElementById('page-view-auth');
  if (!container) return;

  const activeApp = (typeof state !== 'undefined' && state.activeApp) || {
    id: 'app_default',
    name: 'default',
    displayName: 'Default App',
    environment: 'development',
    isDefault: true,
    authMode: 'local',
  };
  const activeMode = activeApp.authMode || 'local';
  const showLocalRoles = activeMode !== 'external_oidc';

  const subTab =
    authState.subTab === 'users'
      ? 'users'
      : authState.subTab === 'api-keys'
        ? 'api-keys'
        : authState.subTab === 'policies'
          ? 'policies'
          : authState.subTab === 'roles' && showLocalRoles
            ? 'roles'
            : 'identity';
  const isIdentity = subTab === 'identity';
  const isUsers = subTab === 'users';
  const isPolicies = subTab === 'policies';
  const isRoles = subTab === 'roles';
  const isApiKeys = subTab === 'api-keys';

  const activeUsersCount =
    typeof iamUsersState !== 'undefined' && Number.isFinite(Number(iamUsersState.totalUsersCount))
      ? Number(iamUsersState.totalUsersCount)
      : typeof iamUsersState !== 'undefined' && Number.isFinite(Number(iamUsersState.totalItems))
        ? Number(iamUsersState.totalItems)
        : 0;
  const activeKeysCount =
    typeof apiKeysState !== 'undefined' && Array.isArray(apiKeysState.keys)
      ? apiKeysState.keys.filter((k) => k.status === 'active').length
      : 0;
  const activePoliciesCount =
    typeof policiesState !== 'undefined' && Array.isArray(policiesState.resources)
      ? policiesState.resources.filter((r) => r.enabled).length
      : 0;
  const activeRolesCount =
    typeof rolesState !== 'undefined' && Array.isArray(rolesState.roles)
      ? rolesState.roles.length
      : 0;

  const appName = activeApp.name || activeApp.id || 'default';
  const modePillHtml =
    activeMode === 'external_oidc'
      ? '<span class="badge app-switcher-auth-pill is-oidc">External OIDC</span>'
      : activeMode === 'hybrid'
        ? '<span class="badge app-switcher-auth-pill is-hybrid">Hybrid</span>'
        : '<span class="badge app-switcher-default-badge">Local</span>';

  const modeSummaryText =
    activeMode === 'external_oidc'
      ? 'Verifies external OIDC JWTs via JWKS and JIT-provisions principals into _users. Local password login routes return 403 EXTERNAL_AUTH_ENFORCED; nsk_ API keys remain active.'
      : activeMode === 'hybrid'
        ? 'Accepts both external OIDC JWTs (verified against JWKS) and built-in NodeStack _users passwords & OAuth2.'
        : 'Uses NodeStack unified IAM (_users & _identities) with local password, registration, and social OAuth2 endpoints (/api/auth/*).';

  container.innerHTML = `
    <div class="auth-page-shell">
      <div class="audit-subtabs-bar" style="flex-wrap: wrap; justify-content: space-between; margin-bottom: 1.25rem;">
        <div style="display: flex; align-items: center; gap: 8px;" role="tablist" aria-label="IAM sections">
          <button
            type="button"
            role="tab"
            id="auth-tab-identity"
            aria-selected="${isIdentity ? 'true' : 'false'}"
            class="audit-subtab-btn ${isIdentity ? 'active' : ''}"
            onclick="switchAuthSubTab('identity')"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            <span>Identity</span>
          </button>
          <button
            type="button"
            role="tab"
            id="auth-tab-users"
            aria-selected="${isUsers ? 'true' : 'false'}"
            class="audit-subtab-btn ${isUsers ? 'active' : ''}"
            onclick="switchAuthSubTab('users')"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
            <span>Users</span>
            <span class="badge badge-primary" id="auth-tab-users-count" style="font-size: 10px; padding: 1px 6px; ${activeUsersCount > 0 ? 'display: inline-block;' : 'display: none;'}">${activeUsersCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="auth-tab-policies"
            aria-selected="${isPolicies ? 'true' : 'false'}"
            class="audit-subtab-btn ${isPolicies ? 'active' : ''}"
            onclick="switchAuthSubTab('policies')"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            <span>Access</span>
            <span class="badge badge-primary" id="auth-tab-policies-count" style="font-size: 10px; padding: 1px 6px; ${activePoliciesCount > 0 ? 'display: inline-block;' : 'display: none;'}">${activePoliciesCount}</span>
          </button>
          ${showLocalRoles ? `
            <button
              type="button"
              role="tab"
              id="auth-tab-roles"
              aria-selected="${isRoles ? 'true' : 'false'}"
              class="audit-subtab-btn ${isRoles ? 'active' : ''}"
              onclick="switchAuthSubTab('roles')"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
              <span>Roles</span>
              <span class="badge badge-primary" id="auth-tab-roles-count" style="font-size: 10px; padding: 1px 6px; ${activeRolesCount > 0 ? 'display: inline-block;' : 'display: none;'}">${activeRolesCount}</span>
            </button>
          ` : ''}
          <button
            type="button"
            role="tab"
            id="auth-tab-api-keys"
            aria-selected="${isApiKeys ? 'true' : 'false'}"
            class="audit-subtab-btn ${isApiKeys ? 'active' : ''}"
            onclick="switchAuthSubTab('api-keys')"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
            <span>API Keys</span>
            <span class="badge badge-primary" id="auth-tab-api-keys-count" style="font-size: 10px; padding: 1px 6px; ${activeKeysCount > 0 ? 'display: inline-block;' : 'display: none;'}">${activeKeysCount}</span>
          </button>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 12px; color: var(--text-muted);">App:</span>
          <strong style="font-size: 12.5px; color: var(--text-heading); font-family: var(--font-mono);">${escapeHtml(appName)}</strong>
          ${modePillHtml}
        </div>
      </div>

      ${isUsers ? `
        <div id="auth-users-mount"></div>
      ` : isApiKeys ? `
        <div id="auth-api-keys-mount"></div>
      ` : isPolicies ? `
        <div id="auth-policies-mount"></div>
      ` : isRoles ? `
        <div id="auth-roles-mount"></div>
      ` : `
        <div class="auth-page-container">
          <div class="webhooks-header" style="margin-bottom: 1.25rem;">
            <div class="webhooks-title-area">
              <h2>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                Identity &amp; OIDC Provider
              </h2>
              <p>
                Configure how <strong style="color: var(--accent-primary); font-family: var(--font-mono);">${escapeHtml(activeApp.displayName || appName)}</strong> authenticates incoming user and machine tokens.
              </p>
            </div>
          </div>

          <div class="auth-page-grid">
            <section class="auth-card" aria-label="Identity Provider Configuration">
              <form id="auth-settings-form" onsubmit="handleAuthPageSave(event)" novalidate>
                <div class="auth-card-body">
                  ${renderAppAuthFieldsHtml('auth-page', activeApp)}
                </div>
                <div class="auth-card-footer">
                  <span style="font-size: 12px; color: var(--text-muted);">
                    Changes hot-reload immediately without restarting NodeStack.
                  </span>
                  <button type="submit" class="btn btn-primary" id="btn-save-auth-settings" ${authState.saving ? 'disabled' : ''}>
                    ${authState.saving ? 'Saving...' : 'Save Changes'}
                  </button>
                </div>
              </form>
            </section>

            <aside class="auth-card auth-ref-card" aria-label="OIDC Quick Reference">
              <div class="auth-card-header">
                <h3>Runtime Behavior &amp; Rules</h3>
              </div>
              <div class="auth-card-body" style="display: flex; flex-direction: column; gap: 0.9rem;">
                <div>
                  <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); margin-bottom: 4px;">Current Mode</div>
                  <p style="font-size: 12.5px; color: var(--text-main); line-height: 1.45; margin: 0;">${modeSummaryText}</p>
                </div>

                <div>
                  <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); margin-bottom: 4px;">Discovery Endpoint</div>
                  <code class="auth-ref-code">GET /api/auth/config<br>x-nodestack-app: ${escapeHtml(appName)}</code>
                </div>

                <div>
                  <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); margin-bottom: 4px;">Access Control</div>
                  <p style="font-size: 12px; color: var(--text-main); line-height: 1.45; margin: 0 0 8px 0;">
                    All Collections, Functions, Flows, Queues, Crons, and App Admin start as <strong>Deny (Admin-only)</strong> and are switched on with canonical scopes in the <strong>Access</strong> tab.
                  </p>
                  <button type="button" class="btn btn-secondary btn-sm" onclick="switchAuthSubTab('policies')">Manage Access &rarr;</button>
                  <p style="font-size: 11.5px; color: var(--text-muted); line-height: 1.45; margin: 8px 0 0 0;">
                    All authenticated users resolve to a unified <code>_users</code> principal (<code>@request.auth.id</code>, <code>usr_...</code>) that any collection can reference via a <code>relation</code> field and <code>?expand=</code>.
                  </p>
                </div>
              </div>
            </aside>
          </div>
        </div>
      `}
    </div>
  `;

  if (isUsers && typeof renderIamUsersView === 'function') {
    renderIamUsersView();
  } else if (isApiKeys && typeof renderApiKeysView === 'function') {
    renderApiKeysView();
  } else if (isPolicies && typeof renderPoliciesView === 'function') {
    renderPoliciesView();
  } else if (isRoles && typeof renderRolesView === 'function') {
    renderRolesView();
  }
}

async function handleAuthPageSave(event) {
  if (event && typeof event.preventDefault === 'function') {
    event.preventDefault();
  }

  const activeApp = (typeof state !== 'undefined' && state.activeApp) || {
    id: 'app_default',
    name: 'default',
    displayName: 'Default App',
    environment: 'development',
    isDefault: true,
  };
  const targetSlug = activeApp.name || activeApp.id || 'default';

  const authPayload = collectAppAuthPayload('auth-page', activeApp);
  if (!authPayload.ok) {
    return;
  }

  const saveBtn = document.getElementById('btn-save-auth-settings');
  authState.saving = true;
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';
  }

  try {
    let updated;
    try {
      updated = await api('/api/apps/' + encodeURIComponent(targetSlug), {
        method: 'PATCH',
        body: JSON.stringify({
          authMode: authPayload.authMode,
          authConfig: authPayload.authConfig,
        }),
      });
    } catch (patchErr) {
      if (patchErr && (patchErr.status === 403 || patchErr.statusCode === 403) && authPayload.authConfig) {
        const updatedPolicy = await api('/api/auth/config', {
          method: 'PUT',
          body: JSON.stringify(authPayload.authConfig),
        });
        updated = {
          ...activeApp,
          authConfig: {
            ...(activeApp.authConfig || {}),
            ...(updatedPolicy || {}),
          },
        };
      } else {
        throw patchErr;
      }
    }

    if (typeof state !== 'undefined' && updated) {
      state.activeApp = updated;
      try {
        localStorage.setItem('nodestack_active_app', JSON.stringify(updated));
      } catch {}
    }

    if (typeof fetchApps === 'function') {
      await fetchApps();
    }
    if (typeof updateAppSwitcherUI === 'function') {
      updateAppSwitcherUI();
    }
    updateSidebarAuthBadge();
    if (typeof loadCollections === 'function') {
      await loadCollections();
    }

    if (typeof toast === 'function') {
      toast(`Authentication settings saved for '${updated?.name || activeApp.name || targetSlug}'`, 'success');
    }

    renderAuthView();
    refreshAuthTabCounts({ skipSubTab: authState.subTab });
  } catch (err) {
    if (typeof toast === 'function') {
      toast('Failed to save authentication settings: ' + (err.message || String(err)), 'error');
    }
  } finally {
    authState.saving = false;
    const btnAfter = document.getElementById('btn-save-auth-settings');
    if (btnAfter) {
      btnAfter.disabled = false;
      btnAfter.textContent = 'Save Changes';
    }
  }
}

let authTabCountsReqId = 0;

function syncDefaultSignupRolesRow(roles) {
  if (typeof document === 'undefined' || !Array.isArray(roles) || roles.length === 0) return;
  const row = document.getElementById('auth-page-default-roles-row');
  if (!row || row.querySelectorAll('.auth-page-default-role-cb').length > 0) return;
  const activeApp = typeof state !== 'undefined' ? state.activeApp : null;
  if ((activeApp?.authMode || 'local') === 'external_oidc') return;
  const defaultRoleIds = new Set(Array.isArray(activeApp?.authConfig?.defaultRoleIds) ? activeApp.authConfig.defaultRoleIds : []);
  row.style.display = 'block';
  row.innerHTML = `
    <div class="form-label" style="margin-bottom: 6px;">Default Signup Roles</div>
    <div style="display: flex; flex-wrap: wrap; gap: 8px 16px;">
      ${roles.map((role) => `
        <label style="display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; cursor: pointer;">
          <input
            type="checkbox"
            class="auth-page-default-role-cb"
            value="${escapeHtml(role.id)}"
            ${defaultRoleIds.has(role.id) ? 'checked' : ''}
            style="width: 14px; height: 14px; accent-color: var(--accent-primary);"
          />
          <span>${escapeHtml(role.name)}</span>
        </label>
      `).join('')}
    </div>
  `;
}

async function refreshAuthTabCounts(options = {}) {
  const skipSubTab = options?.skipSubTab || '';
  const reqId = ++authTabCountsReqId;
  const getCurrentApp = () =>
    (typeof getActiveAppName === 'function' ? getActiveAppName() : (typeof state !== 'undefined' && state.activeApp?.name)) || 'default';
  const appAtStart = getCurrentApp();
  const activeMode = (typeof state !== 'undefined' && state.activeApp?.authMode) || 'local';
  const isCurrent = () => reqId === authTabCountsReqId && getCurrentApp() === appAtStart;

  const jobs = [];

  if (skipSubTab !== 'users' && typeof api === 'function') {
    jobs.push(
      api('/api/auth/users?page=1&perPage=1')
        .then((res) => {
          if (!isCurrent() || typeof iamUsersState === 'undefined') return;
          const total = Number(res?.totalItems ?? (Array.isArray(res?.items) ? res.items.length : 0));
          iamUsersState.totalUsersCount = Number.isFinite(total) ? total : 0;
          if (!iamUsersState.loaded) {
            iamUsersState.totalItems = iamUsersState.totalUsersCount;
          }
          if (typeof updateIamUsersTabBadge === 'function') updateIamUsersTabBadge();
        })
        .catch(() => {})
    );
  }

  if (skipSubTab !== 'policies' && typeof api === 'function') {
    jobs.push(
      api('/api/auth/access')
        .then((res) => {
          if (!isCurrent() || typeof policiesState === 'undefined') return;
          policiesState.resources = Array.isArray(res?.items) ? res.items : [];
          if (typeof updatePoliciesTabBadge === 'function') updatePoliciesTabBadge();
        })
        .catch(() => {})
    );
  }

  if (skipSubTab !== 'roles' && activeMode !== 'external_oidc' && typeof api === 'function') {
    jobs.push(
      api('/api/auth/roles')
        .then((res) => {
          if (!isCurrent()) return;
          const items = Array.isArray(res?.items) ? res.items : [];
          if (typeof rolesState !== 'undefined') {
            rolesState.roles = items;
            if (typeof updateRolesTabBadge === 'function') updateRolesTabBadge();
          }
          if (typeof iamUsersState !== 'undefined') {
            iamUsersState.availableRoles = items;
          }
          syncDefaultSignupRolesRow(items);
        })
        .catch(() => {})
    );
  }

  if (skipSubTab !== 'api-keys' && typeof api === 'function') {
    const keysEndpoint = typeof getApiKeysApiPrefix === 'function' ? getApiKeysApiPrefix() : '/api/api-keys';
    jobs.push(
      api(keysEndpoint)
        .then((res) => {
          if (!isCurrent() || typeof apiKeysState === 'undefined') return;
          apiKeysState.keys = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []);
          if (typeof updateSidebarApiKeysBadge === 'function') updateSidebarApiKeysBadge(apiKeysState.keys);
        })
        .catch(() => {})
    );
  }

  await Promise.all(jobs);
}

if (typeof window !== 'undefined') {
  window.authState = authState;
  window.switchAuthSubTab = switchAuthSubTab;
  window.renderAuthView = renderAuthView;
  window.refreshAuthTabCounts = refreshAuthTabCounts;
  window.handleAuthPageSave = handleAuthPageSave;
  window.updateSidebarAuthBadge = updateSidebarAuthBadge;
  window.renderAppAuthFieldsHtml = renderAppAuthFieldsHtml;
  window.collectAppAuthPayload = collectAppAuthPayload;
  window.onAppAuthModeChange = onAppAuthModeChange;
  window.onAppIntrospectionToggle = onAppIntrospectionToggle;
}
