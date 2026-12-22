// ==========================================
// Control Plane Super-Admins & My Account UI
// ==========================================

const adminsState = {
  items: [],
  loaded: false,
  loading: false,
  saving: false,
};

if (typeof window !== 'undefined') {
  window.adminsState = adminsState;
}

function formatAdminDate(iso) {
  if (!iso) return 'Never';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(iso);
  }
}

function togglePasswordVisibility(inputId, btnEl) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const isHidden = input.type === 'password';
  input.type = isHidden ? 'text' : 'password';
  if (btnEl) {
    btnEl.setAttribute('aria-pressed', isHidden ? 'true' : 'false');
    btnEl.setAttribute('aria-label', isHidden ? 'Hide password' : 'Show password');
    btnEl.textContent = isHidden ? 'Hide' : 'Show';
  }
}

async function loadSuperAdmins(silent = false) {
  adminsState.loading = true;
  if (!silent) {
    renderSuperAdminsView();
  }
  try {
    const res = await api('/api/v1/control/admins');
    adminsState.items = Array.isArray(res?.items) ? res.items : [];
    adminsState.loaded = true;
  } catch (err) {
    if (!silent && typeof toast === 'function') {
      toast('Failed to load super-admins: ' + (err.message || String(err)), 'error');
    }
  } finally {
    adminsState.loading = false;
    if (!silent) {
      renderSuperAdminsView();
    }
  }
}

function renderSuperAdminsView() {
  const mount = document.getElementById('page-view-admins');
  if (!mount) return;

  const items = Array.isArray(adminsState.items) ? adminsState.items : [];
  const activeCount = items.filter((a) => !a.disabled).length;
  const currentAdminId = (typeof state !== 'undefined' && state.admin?.id) || '';

  const rowsHtml = adminsState.loading && !adminsState.loaded
    ? `<div style="padding: 2.5rem; text-align: center; color: var(--text-muted); font-size: 13px;">Loading super-admins…</div>`
    : items.length === 0
      ? `<div style="padding: 2.5rem; text-align: center; color: var(--text-muted); font-size: 13px;">No super-admin accounts found.</div>`
      : `
        <div tabindex="0" role="region" aria-labelledby="super-admins-table-heading" style="overflow-x: auto;">
          <table class="data-table" style="width: 100%; border-collapse: collapse;">
            <thead>
              <tr>
                <th scope="col" style="text-align: left; padding: 10px 14px;">Operator</th>
                <th scope="col" style="text-align: left; padding: 10px 14px;">Status</th>
                <th scope="col" style="text-align: left; padding: 10px 14px;">Last Login</th>
                <th scope="col" style="text-align: left; padding: 10px 14px;">Created</th>
                <th scope="col" style="text-align: right; padding: 10px 14px;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${items.map((admin) => {
                const safeId = escapeHtml(admin.id);
                const isSelf = Boolean(currentAdminId && admin.id === currentAdminId);
                const isLastActive = !admin.disabled && activeCount <= 1;
                const disableBlocked = isSelf || isLastActive;
                const disableTitle = isSelf
                  ? 'You cannot disable your own account'
                  : isLastActive
                    ? 'Cannot disable the last active super-admin'
                    : (admin.disabled ? 'Re-enable super-admin' : 'Disable super-admin');
                const deleteTitle = isSelf
                  ? 'You cannot delete your own account'
                  : isLastActive
                    ? 'Cannot delete the last active super-admin'
                    : 'Delete super-admin';
                const label = admin.displayName || admin.email || admin.id;
                const quotedId = escapeHtml(JSON.stringify(admin.id));

                return `
                  <tr style="border-top: 1px solid var(--border-subtle);" data-admin-id="${safeId}">
                    <th scope="row" style="text-align: left; padding: 11px 14px; font-weight: normal;">
                      <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                        <span style="font-weight: 600; color: var(--text-heading); font-size: 13.5px;">${escapeHtml(label)}</span>
                        ${isSelf ? '<span class="badge badge-primary" style="font-size: 10px;">You</span>' : ''}
                      </div>
                      ${admin.displayName && admin.email ? `
                        <div style="font-size: 12px; color: var(--text-main); margin-top: 1px;">${escapeHtml(admin.email)}</div>
                      ` : ''}
                      <div style="font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); margin-top: 2px;">
                        <button type="button" style="background: none; border: none; padding: 0; color: inherit; font: inherit; cursor: pointer;" title="Copy Admin ID" onclick="copyTextToClipboard(${quotedId})">${safeId}</button>
                      </div>
                    </th>
                    <td style="padding: 11px 14px; white-space: nowrap;">
                      ${admin.disabled
                        ? '<span class="badge badge-delete" style="font-size: 10.5px;">Disabled</span>'
                        : '<span class="badge badge-get" style="font-size: 10.5px;">Active</span>'}
                    </td>
                    <td style="padding: 11px 14px; font-size: 12px; color: var(--text-muted); white-space: nowrap;">
                      ${formatAdminDate(admin.lastLoginAt)}
                    </td>
                    <td style="padding: 11px 14px; font-size: 12px; color: var(--text-muted); white-space: nowrap;">
                      ${formatAdminDate(admin.created)}
                    </td>
                    <td style="padding: 11px 14px; text-align: right; white-space: nowrap;">
                      <div style="display: inline-flex; gap: 5px; flex-wrap: wrap; justify-content: flex-end;">
                        <button type="button" class="btn btn-secondary btn-sm" onclick="openEditSuperAdminModal(${quotedId})">Edit</button>
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          ${!admin.disabled && disableBlocked ? 'disabled' : ''}
                          title="${escapeHtml(disableTitle)}"
                          onclick="toggleSuperAdminDisabled(${quotedId}, ${!admin.disabled})"
                        >${admin.disabled ? 'Enable' : 'Disable'}</button>
                        <button type="button" class="btn btn-secondary btn-sm" onclick="revokeSuperAdminSessions(${quotedId})">Revoke</button>
                        <button
                          type="button"
                          class="btn btn-danger btn-sm"
                          ${disableBlocked ? 'disabled' : ''}
                          title="${escapeHtml(deleteTitle)}"
                          onclick="deleteSuperAdmin(${quotedId})"
                        >Delete</button>
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      `;

  mount.innerHTML = `
    <div class="auth-page-container" style="max-width: 1100px; margin: 0 auto; padding: 1.5rem;">
      <div class="webhooks-header" style="margin-bottom: 1rem;">
        <div class="webhooks-title-area">
          <h2 id="super-admins-table-heading" style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg>
            <span>Super-Admins</span>
            <span class="badge badge-primary" style="font-size: 11px;">Control Plane</span>
          </h2>
          <p class="webhooks-subtitle" style="margin-top: 4px;">
            Host-wide platform operators stored in <code>system.db</code>. Super-admins manage tenants, database engines, and can administer apps independently of tenant IAM <code>_users</code>.
          </p>
        </div>
        <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="openMyAccountModal()">My Account</button>
          <button type="button" class="btn btn-primary btn-sm" onclick="openCreateSuperAdminModal()">+ Add Super-Admin</button>
        </div>
      </div>

      <div class="card" style="padding: 0; overflow: hidden; border: 1px solid var(--border-subtle); border-radius: 10px; background: var(--bg-card);">
        ${rowsHtml}
      </div>
    </div>
  `;
}

function openCreateSuperAdminModal() {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;

  modalRoot.innerHTML = `
    <div class="modal-backdrop" role="presentation" onclick="if (event.target === this) closeModal()">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="create-superadmin-title" style="max-width: 440px;">
        <div class="modal-header">
          <h2 class="modal-title" id="create-superadmin-title">Add Super-Admin</h2>
          <button type="button" class="btn btn-secondary btn-sm" aria-label="Close modal" onclick="closeModal()">✕</button>
        </div>
        <form id="create-superadmin-form" method="POST" action="/api/v1/control/admins" onsubmit="submitCreateSuperAdmin(event)">
          <div class="modal-body">
            <div id="create-superadmin-error" class="app-auth-error" role="alert" aria-live="polite" style="display: none; margin-bottom: 12px;"></div>
            <div class="form-group">
              <label class="form-label" for="new-admin-email">Email <span aria-hidden="true">*</span></label>
              <input
                type="email"
                id="new-admin-email"
                name="email"
                class="form-input"
                autocomplete="username"
                spellcheck="false"
                enterkeyhint="next"
                placeholder="operator@example.com"
                required
              />
            </div>
            <div class="form-group">
              <label class="form-label" for="new-admin-name">Display Name</label>
              <input
                type="text"
                id="new-admin-name"
                name="displayName"
                class="form-input"
                autocomplete="name"
                enterkeyhint="next"
                placeholder="Optional operator name"
              />
            </div>
            <div class="form-group">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                <label class="form-label" for="new-admin-password" style="margin-bottom: 0;">Password <span aria-hidden="true">*</span></label>
                <button type="button" class="btn btn-secondary btn-sm" style="padding: 2px 8px; font-size: 11px;" aria-pressed="false" aria-label="Show password" onclick="togglePasswordVisibility('new-admin-password', this)">Show</button>
              </div>
              <input
                type="password"
                id="new-admin-password"
                name="password"
                class="form-input"
                autocomplete="new-password"
                minlength="8"
                enterkeyhint="done"
                aria-describedby="new-admin-password-hint"
                required
              />
              <div id="new-admin-password-hint" class="form-hint" style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">
                At least 8 characters. Avoid common weak passwords.
              </div>
            </div>
          </div>
          <div class="modal-footer" style="display: flex; justify-content: flex-end; gap: 8px;">
            <button type="button" class="btn btn-secondary" onclick="closeModal()">Cancel</button>
            <button type="submit" id="btn-submit-create-admin" class="btn btn-primary">Create Super-Admin</button>
          </div>
        </form>
      </div>
    </div>
  `;
  document.getElementById('new-admin-email')?.focus();
}

async function submitCreateSuperAdmin(e) {
  if (e) e.preventDefault();
  const emailEl = document.getElementById('new-admin-email');
  const nameEl = document.getElementById('new-admin-name');
  const passEl = document.getElementById('new-admin-password');
  const errEl = document.getElementById('create-superadmin-error');
  const submitBtn = document.getElementById('btn-submit-create-admin');

  const email = (emailEl?.value || '').trim();
  const displayName = (nameEl?.value || '').trim();
  const password = passEl?.value || '';

  if (errEl) {
    errEl.style.display = 'none';
    errEl.textContent = '';
  }

  if (submitBtn) submitBtn.disabled = true;
  try {
    await api('/api/v1/control/admins', {
      method: 'POST',
      body: JSON.stringify({
        email,
        password,
        ...(displayName ? { displayName } : {}),
      }),
    });
    if (typeof closeModal === 'function') closeModal();
    if (typeof toast === 'function') toast(`Super-admin '${email}' created`, 'success');
    await loadSuperAdmins();
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || 'Failed to create super-admin';
      errEl.style.display = 'block';
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

function openEditSuperAdminModal(adminId) {
  const admin = (adminsState.items || []).find((a) => a.id === adminId);
  const modalRoot = document.getElementById('modal-root');
  if (!admin || !modalRoot) return;

  modalRoot.innerHTML = `
    <div class="modal-backdrop" role="presentation" onclick="if (event.target === this) closeModal()">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="edit-superadmin-title" style="max-width: 440px;">
        <div class="modal-header">
          <h2 class="modal-title" id="edit-superadmin-title">Edit Super-Admin</h2>
          <button type="button" class="btn btn-secondary btn-sm" aria-label="Close modal" onclick="closeModal()">✕</button>
        </div>
        <form id="edit-superadmin-form" method="POST" onsubmit="submitEditSuperAdmin(event, ${escapeHtml(JSON.stringify(admin.id))})">
          <div class="modal-body">
            <div id="edit-superadmin-error" class="app-auth-error" role="alert" aria-live="polite" style="display: none; margin-bottom: 12px;"></div>
            <div class="form-group">
              <label class="form-label" for="edit-admin-email">Email</label>
              <input type="email" id="edit-admin-email" name="email" class="form-input" value="${escapeHtml(admin.email || '')}" disabled />
            </div>
            <div class="form-group">
              <label class="form-label" for="edit-admin-name">Display Name</label>
              <input
                type="text"
                id="edit-admin-name"
                name="displayName"
                class="form-input"
                autocomplete="name"
                value="${escapeHtml(admin.displayName || '')}"
                placeholder="Optional operator name"
              />
            </div>
            <div class="form-group">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                <label class="form-label" for="edit-admin-password" style="margin-bottom: 0;">Reset Password (optional)</label>
                <button type="button" class="btn btn-secondary btn-sm" style="padding: 2px 8px; font-size: 11px;" aria-pressed="false" aria-label="Show password" onclick="togglePasswordVisibility('edit-admin-password', this)">Show</button>
              </div>
              <input
                type="password"
                id="edit-admin-password"
                name="password"
                class="form-input"
                autocomplete="new-password"
                minlength="8"
                aria-describedby="edit-admin-password-hint"
                placeholder="Leave blank to keep current password"
              />
              <div id="edit-admin-password-hint" class="form-hint" style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">
                Setting a new password immediately revokes existing sessions for this account.
              </div>
            </div>
          </div>
          <div class="modal-footer" style="display: flex; justify-content: flex-end; gap: 8px;">
            <button type="button" class="btn btn-secondary" onclick="closeModal()">Cancel</button>
            <button type="submit" id="btn-submit-edit-admin" class="btn btn-primary">Save Changes</button>
          </div>
        </form>
      </div>
    </div>
  `;
  document.getElementById('edit-admin-name')?.focus();
}

async function submitEditSuperAdmin(e, adminId) {
  if (e) e.preventDefault();
  const nameEl = document.getElementById('edit-admin-name');
  const passEl = document.getElementById('edit-admin-password');
  const errEl = document.getElementById('edit-superadmin-error');
  const submitBtn = document.getElementById('btn-submit-edit-admin');

  const displayName = (nameEl?.value || '').trim();
  const password = passEl?.value || '';

  if (errEl) {
    errEl.style.display = 'none';
    errEl.textContent = '';
  }

  const payload = { displayName: displayName || null };
  if (password) payload.password = password;

  if (submitBtn) submitBtn.disabled = true;
  try {
    const updated = await api(`/api/v1/control/admins/${encodeURIComponent(adminId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    if (typeof state !== 'undefined' && state.admin && state.admin.id === adminId) {
      state.admin = { ...state.admin, ...updated };
      localStorage.setItem('nodestack_admin', JSON.stringify(state.admin));
      if (typeof updateAdminUserUI === 'function') updateAdminUserUI();
    }
    if (typeof closeModal === 'function') closeModal();
    const isSelfPasswordReset = Boolean(
      typeof state !== 'undefined' && state.admin && state.admin.id === adminId && payload.password
    );
    if (isSelfPasswordReset) {
      if (typeof toast === 'function') toast('Password updated. Please sign in again.', 'success');
      if (typeof logout === 'function') logout();
      return;
    }
    if (typeof toast === 'function') toast('Super-admin updated', 'success');
    await loadSuperAdmins();
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || 'Failed to update super-admin';
      errEl.style.display = 'block';
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function toggleSuperAdminDisabled(adminId, nextDisabled) {
  try {
    await api(`/api/v1/control/admins/${encodeURIComponent(adminId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ disabled: Boolean(nextDisabled) }),
    });
    if (typeof toast === 'function') {
      toast(nextDisabled ? 'Super-admin disabled and sessions revoked' : 'Super-admin enabled', 'success');
    }
    await loadSuperAdmins();
  } catch (err) {
    if (typeof toast === 'function') {
      toast(err.message || 'Failed to update super-admin status', 'error');
    }
  }
}

async function revokeSuperAdminSessions(adminId) {
  try {
    await api(`/api/v1/control/admins/${encodeURIComponent(adminId)}/revoke-sessions`, {
      method: 'POST',
    });
    if (typeof toast === 'function') {
      toast('Active sessions revoked', 'success');
    }
    if (typeof state !== 'undefined' && state.admin && state.admin.id === adminId && typeof logout === 'function') {
      logout();
    }
  } catch (err) {
    if (typeof toast === 'function') {
      toast(err.message || 'Failed to revoke sessions', 'error');
    }
  }
}

async function deleteSuperAdmin(adminId) {
  const admin = (adminsState.items || []).find((a) => a.id === adminId);
  const label = admin?.email || adminId;
  if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
    if (!window.confirm(`Delete super-admin '${label}'? This action cannot be undone.`)) {
      return;
    }
  }
  try {
    await api(`/api/v1/control/admins/${encodeURIComponent(adminId)}`, {
      method: 'DELETE',
    });
    if (typeof toast === 'function') {
      toast(`Super-admin '${label}' deleted`, 'success');
    }
    await loadSuperAdmins();
  } catch (err) {
    if (typeof toast === 'function') {
      toast(err.message || 'Failed to delete super-admin', 'error');
    }
  }
}

function openMyAccountModal() {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;
  const admin = (typeof state !== 'undefined' && state.admin) || {};

  modalRoot.innerHTML = `
    <div class="modal-backdrop" role="presentation" onclick="if (event.target === this) closeModal()">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="my-account-title" style="max-width: 440px;">
        <div class="modal-header">
          <h2 class="modal-title" id="my-account-title">My Account</h2>
          <button type="button" class="btn btn-secondary btn-sm" aria-label="Close modal" onclick="closeModal()">✕</button>
        </div>
        <form id="my-account-form" method="POST" onsubmit="submitMyAccount(event)">
          <div class="modal-body">
            <div id="my-account-error" class="app-auth-error" role="alert" aria-live="polite" style="display: none; margin-bottom: 12px;"></div>
            <div class="form-group">
              <label class="form-label" for="my-account-email">Email</label>
              <input type="email" id="my-account-email" name="email" class="form-input" value="${escapeHtml(admin.email || '')}" disabled />
            </div>
            <div class="form-group">
              <label class="form-label" for="my-account-name">Display Name</label>
              <input
                type="text"
                id="my-account-name"
                name="displayName"
                class="form-input"
                autocomplete="name"
                value="${escapeHtml(admin.displayName || '')}"
                placeholder="Your display name"
              />
            </div>
            <fieldset style="border: 1px solid var(--border-subtle); border-radius: 8px; padding: 12px; margin: 12px 0 0 0;">
              <legend style="font-size: 12px; font-weight: 600; padding: 0 6px; color: var(--text-muted);">Change Password (Optional)</legend>
              <div class="form-group">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                  <label class="form-label" for="my-account-old-password" style="margin-bottom: 0;">Current Password</label>
                  <button type="button" class="btn btn-secondary btn-sm" style="padding: 2px 8px; font-size: 11px;" aria-pressed="false" aria-label="Show password" onclick="togglePasswordVisibility('my-account-old-password', this)">Show</button>
                </div>
                <input
                  type="password"
                  id="my-account-old-password"
                  name="oldPassword"
                  class="form-input"
                  autocomplete="current-password"
                  enterkeyhint="next"
                />
              </div>
              <div class="form-group" style="margin-bottom: 0;">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                  <label class="form-label" for="my-account-new-password" style="margin-bottom: 0;">New Password</label>
                  <button type="button" class="btn btn-secondary btn-sm" style="padding: 2px 8px; font-size: 11px;" aria-pressed="false" aria-label="Show password" onclick="togglePasswordVisibility('my-account-new-password', this)">Show</button>
                </div>
                <input
                  type="password"
                  id="my-account-new-password"
                  name="password"
                  class="form-input"
                  autocomplete="new-password"
                  minlength="8"
                  enterkeyhint="done"
                />
              </div>
            </fieldset>
          </div>
          <div class="modal-footer" style="display: flex; justify-content: flex-end; gap: 8px;">
            <button type="button" class="btn btn-secondary" onclick="closeModal()">Cancel</button>
            <button type="submit" id="btn-submit-my-account" class="btn btn-primary">Save Changes</button>
          </div>
        </form>
      </div>
    </div>
  `;
  document.getElementById('my-account-name')?.focus();
}

async function submitMyAccount(e) {
  if (e) e.preventDefault();
  const nameEl = document.getElementById('my-account-name');
  const oldPassEl = document.getElementById('my-account-old-password');
  const newPassEl = document.getElementById('my-account-new-password');
  const errEl = document.getElementById('my-account-error');
  const submitBtn = document.getElementById('btn-submit-my-account');

  const displayName = (nameEl?.value || '').trim();
  const oldPassword = oldPassEl?.value || '';
  const password = newPassEl?.value || '';

  if (errEl) {
    errEl.style.display = 'none';
    errEl.textContent = '';
  }

  const payload = { displayName: displayName || null };
  if (password) {
    if (!oldPassword) {
      if (errEl) {
        errEl.textContent = 'Current password is required to set a new password.';
        errEl.style.display = 'block';
      }
      oldPassEl?.focus();
      return;
    }
    payload.oldPassword = oldPassword;
    payload.password = password;
  }

  if (submitBtn) submitBtn.disabled = true;
  try {
    const res = await api('/api/v1/control/admins/me', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    if (res?.token && typeof state !== 'undefined') {
      state.token = res.token;
      localStorage.setItem('nodestack_token', res.token);
    }
    if (res && typeof state !== 'undefined') {
      const { token: _t, ...adminObj } = res;
      state.admin = { ...(state.admin || {}), ...adminObj };
      localStorage.setItem('nodestack_admin', JSON.stringify(state.admin));
      if (typeof updateAdminUserUI === 'function') updateAdminUserUI();
    }
    if (typeof closeModal === 'function') closeModal();
    if (typeof toast === 'function') toast('Account updated', 'success');
    if (typeof state !== 'undefined' && state.activeNav === 'admins') {
      await loadSuperAdmins();
    }
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || 'Failed to update account';
      errEl.style.display = 'block';
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

if (typeof window !== 'undefined') {
  window.loadSuperAdmins = loadSuperAdmins;
  window.renderSuperAdminsView = renderSuperAdminsView;
  window.openCreateSuperAdminModal = openCreateSuperAdminModal;
  window.submitCreateSuperAdmin = submitCreateSuperAdmin;
  window.openEditSuperAdminModal = openEditSuperAdminModal;
  window.submitEditSuperAdmin = submitEditSuperAdmin;
  window.toggleSuperAdminDisabled = toggleSuperAdminDisabled;
  window.revokeSuperAdminSessions = revokeSuperAdminSessions;
  window.deleteSuperAdmin = deleteSuperAdmin;
  window.openMyAccountModal = openMyAccountModal;
  window.submitMyAccount = submitMyAccount;
  window.togglePasswordVisibility = togglePasswordVisibility;
}
