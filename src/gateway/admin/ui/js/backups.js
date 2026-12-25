// =========================================================================
// NodeStack v3.1 Backups, S3 Offload, Host Schedules & GDPR Erasures Panel
// =========================================================================

const backupUiState = {
  subTab: 'tenant', // App-scoped Backups view: 'tenant' | 'erasures'
  configSection: 'host-backups', // Global Config top-level section
  hostSubTab: 'host', // Global Config -> Host Backups & Storage: 'host' | 'schedules' | 'config'
  loading: false,
  hostLoading: false,
  tenantBackups: [],
  hostBackups: [],
  config: null,
  schedules: [],
  erasures: [],
  activeJob: null,
  testResult: null,
};

function getBackupActiveTenant() {
  return typeof getActiveTenantSlug === 'function' ? getActiveTenantSlug() : 'default';
}

function formatBackupBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function fetchBackupOverview() {
  try {
    const tenant = getBackupActiveTenant();
    const listRes = await api(`/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups`);
    backupUiState.tenantBackups = Array.isArray(listRes?.items) ? listRes.items : [];
    const dot = document.getElementById('sidebar-backup-dot');
    if (dot) dot.style.display = backupUiState.tenantBackups.length > 0 ? 'inline-block' : 'none';
    renderDemoResetBar();
  } catch {
    // Non-fatal on unauthenticated boot
  }
}

function renderDemoResetBar() {
  const bar = document.getElementById('demo-state-home-card');
  if (!bar) return;
  const tenant = getBackupActiveTenant();
  if (tenant !== 'ecommerce-demo') {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }
  bar.style.display = 'flex';
  bar.style.alignItems = 'center';
  bar.style.justifyContent = 'space-between';
  bar.style.gap = '0.75rem';
  bar.innerHTML = `
    <div style="font-size: 12px; color: var(--text-muted);">
      <strong style="color: var(--text-heading);">E-Commerce Demo Storefront</strong> — Reset collections, seed products, reviews, and demo accounts cleanly at any time.
    </div>
    <button type="button" class="btn btn-secondary btn-sm" onclick="handleResetDemoApp()">Reset Demo State</button>
  `;
}

async function handleResetDemoApp() {
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: 'Reset E-Commerce Demo',
        message: 'Are you sure you want to reset the <strong>ecommerce-demo</strong> storefront back to its clean seeded baseline?',
        messageText: 'Reset ecommerce-demo back to clean seeded state?',
        warning: 'All custom edits to demo collections, products, variants, reviews, roles, and demo user accounts will be overwritten.',
        warningType: 'warning',
        confirmText: 'Reset Demo',
        cancelText: 'Cancel',
        variant: 'warning',
        icon: '⚠️',
      })
    : confirm('Reset ecommerce-demo back to clean seeded state?');
  if (!confirmed) return;
  try {
    await api('/api/v1/control/tenants/ecommerce-demo/reset', { method: 'POST' });
    toast('E-Commerce demo reset to clean baseline!', 'success');
    if (typeof loadCollections === 'function') await loadCollections();
    if (typeof renderHomeView === 'function' && state.activeNav === 'home') renderHomeView();
  } catch (err) {
    toast(`Demo reset failed: ${err.message || err}`, 'error');
  }
}

function renderAllBackupViews() {
  renderBackupsView();
  renderHostConfigView();
}

async function loadBackupsTabData() {
  backupUiState.loading = true;
  renderBackupsView();
  const tenant = getBackupActiveTenant();
  try {
    const [tenantRes, erasureRes] = await Promise.allSettled([
      api(`/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups`),
      api(`/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups/erasures`),
    ]);
    backupUiState.tenantBackups = tenantRes.status === 'fulfilled' && Array.isArray(tenantRes.value?.items) ? tenantRes.value.items : [];
    backupUiState.erasures = erasureRes.status === 'fulfilled' && Array.isArray(erasureRes.value?.items) ? erasureRes.value.items : [];
  } finally {
    backupUiState.loading = false;
    renderBackupsView();
  }
}

async function loadHostConfigTabData() {
  backupUiState.hostLoading = true;
  renderHostConfigView();
  try {
    const [hostRes, configRes, schedRes] = await Promise.allSettled([
      api('/api/v1/control/backups'),
      api('/api/v1/control/backups/config'),
      api('/api/v1/control/backups/schedules'),
    ]);
    backupUiState.hostBackups = hostRes.status === 'fulfilled' && Array.isArray(hostRes.value?.items) ? hostRes.value.items : [];
    backupUiState.config = configRes.status === 'fulfilled' ? configRes.value : null;
    backupUiState.schedules = schedRes.status === 'fulfilled' && Array.isArray(schedRes.value?.items) ? schedRes.value.items : [];
  } finally {
    backupUiState.hostLoading = false;
    renderHostConfigView();
  }
}

function switchBackupsSubTab(tab) {
  if (tab === 'host' || tab === 'config' || tab === 'schedules') {
    openGlobalHostBackupsConfig(tab);
    return;
  }
  backupUiState.subTab = tab === 'erasures' ? 'erasures' : 'tenant';
  renderBackupsView();
}

function switchHostConfigSubTab(tab) {
  backupUiState.hostSubTab =
    tab === 'schedules' ? 'schedules' : (tab === 'config' ? 'config' : 'host');
  renderHostConfigView();
}

function openGlobalHostBackupsConfig(subTab = 'host') {
  backupUiState.configSection = 'host-backups';
  backupUiState.hostSubTab =
    subTab === 'schedules' ? 'schedules' : (subTab === 'config' ? 'config' : 'host');
  if (typeof selectNav === 'function') {
    selectNav('config');
  } else {
    void loadHostConfigTabData();
  }
}

async function pollBackupJob(scope, jobId) {
  const tenant = getBackupActiveTenant();
  const url = scope === 'host'
    ? `/api/v1/control/backups/jobs/${encodeURIComponent(jobId)}`
    : `/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups/jobs/${encodeURIComponent(jobId)}`;
  backupUiState.activeJob = { jobId, scope, status: 'queued' };
  renderAllBackupViews();

  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const status = await api(url);
      backupUiState.activeJob = { jobId, scope, status: status.status, error: status.error };
      renderAllBackupViews();
      if (status.status === 'completed') {
        toast(`Backup job ${jobId} completed!`, 'success');
        backupUiState.activeJob = null;
        if (scope === 'host') {
          await loadHostConfigTabData();
        } else {
          await loadBackupsTabData();
        }
        return;
      }
      if (status.status === 'failed' || status.status === 'dead_letter') {
        toast(`Backup job failed: ${status.error || 'Unknown error'}`, 'error');
        return;
      }
    } catch {
      break;
    }
  }
}

async function handleCreateBackupAction(scope) {
  const tenant = getBackupActiveTenant();
  try {
    const endpoint = scope === 'host'
      ? '/api/v1/control/backups'
      : `/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups`;
    const res = await api(endpoint, { method: 'POST', body: JSON.stringify({}) });
    if (res?.jobId) {
      toast(`Queued ${scope} backup job (${res.jobId})`, 'info');
      void pollBackupJob(scope, res.jobId);
    } else {
      toast(`${scope} backup completed!`, 'success');
      if (scope === 'host') await loadHostConfigTabData();
      else await loadBackupsTabData();
    }
  } catch (err) {
    toast(`Failed to create backup: ${err.message || err}`, 'error');
  }
}

async function handleCompactBackupsAction(scope) {
  const tenant = getBackupActiveTenant();
  try {
    const endpoint = scope === 'host'
      ? '/api/v1/control/backups/compact'
      : `/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups/compact`;
    const res = await api(endpoint, { method: 'POST', body: JSON.stringify({}) });
    if (res?.jobId) {
      toast(`Queued compaction job (${res.jobId})`, 'info');
      void pollBackupJob(scope, res.jobId);
    }
  } catch (err) {
    toast(`Compaction failed: ${err.message || err}`, 'error');
  }
}

async function handleGcBackupsAction(scope) {
  const tenant = getBackupActiveTenant();
  try {
    const endpoint = scope === 'host'
      ? '/api/v1/control/backups/gc'
      : `/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups/gc`;
    const res = await api(endpoint, { method: 'POST', body: JSON.stringify({}) });
    if (res?.jobId) {
      toast(`Queued retention GC job (${res.jobId})`, 'info');
      void pollBackupJob(scope, res.jobId);
    }
  } catch (err) {
    toast(`Retention GC failed: ${err.message || err}`, 'error');
  }
}

async function handleRestoreTenantBackup(backupId, source = 'local') {
  const tenant = getBackupActiveTenant();
  const normalizedSource = source === 's3' ? 's3' : 'local';
  const safeTenant = escapeHtml(tenant);
  const safeId = escapeHtml(backupId);
  const sourceLabel = normalizedSource.toUpperCase();
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: 'Restore Tenant Backup',
        message: `Are you sure you want to restore tenant <strong>${safeTenant}</strong> from ${sourceLabel} backup <code>${safeId}</code>?`,
        messageText: `Restore tenant '${tenant}' from ${sourceLabel} backup '${backupId}'? Live writes will pause under MaintenanceGate.`,
        warning: 'Live writes will pause under MaintenanceGate while the database and files are replaced. Any changes made after this backup will be overwritten.',
        warningType: 'warning',
        confirmText: 'Restore Backup',
        cancelText: 'Cancel',
        variant: 'warning',
        icon: '⚠️',
      })
    : confirm(`Restore tenant '${tenant}' from ${sourceLabel} backup '${backupId}'? Live writes will pause under MaintenanceGate.`);
  if (!confirmed) return;
  try {
    await api(`/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups/${encodeURIComponent(backupId)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ source: normalizedSource, confirm: true }),
    });
    toast(`Restored tenant '${tenant}' from ${backupId}`, 'success');
    await loadBackupsTabData();
    if (typeof loadCollections === 'function') await loadCollections();
  } catch (err) {
    toast(`Restore failed: ${err.message || err}`, 'error');
  }
}

async function handleDeleteBackupAction(scope, backupId, source = 'local', isPinned = false) {
  const tenant = getBackupActiveTenant();
  const normalizedSource = source === 's3' ? 's3' : 'local';
  const safeId = escapeHtml(backupId);
  const sourceLabel = normalizedSource.toUpperCase();
  const fallbackMsg = isPinned
    ? `Backup '${backupId}' on ${sourceLabel} is PINNED. Force delete it permanently?`
    : `Delete backup '${backupId}' from ${sourceLabel}?`;
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: isPinned ? 'Force Delete Pinned Backup' : 'Delete Backup',
        message: isPinned
          ? `Backup <code>${safeId}</code> on <strong>${sourceLabel}</strong> is <strong>PINNED</strong>. Are you sure you want to force delete it?`
          : `Are you sure you want to delete backup <code>${safeId}</code> from <strong>${sourceLabel}</strong>?`,
        messageText: fallbackMsg,
        warning: isPinned
          ? 'This backup is pinned to protect it from automated retention pruning. Force deleting it is permanent and cannot be undone.'
          : 'This will permanently remove the backup snapshot manifest and any unreferenced archive data. This action cannot be undone.',
        warningType: 'danger',
        confirmText: isPinned ? 'Force Delete' : 'Delete Backup',
        cancelText: 'Cancel',
        variant: 'danger',
        icon: '⚠️',
      })
    : confirm(fallbackMsg);
  if (!confirmed) return;
  try {
    const qs = new URLSearchParams({ targets: normalizedSource });
    if (isPinned) qs.set('force', 'true');
    const endpoint = scope === 'host'
      ? `/api/v1/control/backups/${encodeURIComponent(backupId)}?${qs.toString()}`
      : `/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups/${encodeURIComponent(backupId)}?${qs.toString()}`;
    await api(endpoint, { method: 'DELETE' });
    toast(`Deleted backup '${backupId}' (${normalizedSource})`, 'info');
    if (scope === 'host') await loadHostConfigTabData();
    else await loadBackupsTabData();
  } catch (err) {
    toast(`Delete failed: ${err.message || err}`, 'error');
  }
}

async function handleSaveBackupConfig(event) {
  event.preventDefault();
  const cfg = backupUiState.config || {};
  const payload = {};
  const targetsEl = document.getElementById('backup-cfg-targets');
  if (targetsEl && !targetsEl.disabled) {
    payload.targets = targetsEl.value.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const s3Locked = Boolean(cfg.tier2?.s3LockedByEnv);
  if (!s3Locked) {
    const bucket = document.getElementById('backup-cfg-s3-bucket')?.value?.trim();
    const region = document.getElementById('backup-cfg-s3-region')?.value?.trim() || 'us-east-1';
    const endpoint = document.getElementById('backup-cfg-s3-endpoint')?.value?.trim() || undefined;
    const accessKeyId = document.getElementById('backup-cfg-s3-access')?.value?.trim();
    const secretAccessKey = document.getElementById('backup-cfg-s3-secret')?.value?.trim();
    const prefix = document.getElementById('backup-cfg-s3-prefix')?.value?.trim() || 'backups';
    const forcePathStyle = Boolean(document.getElementById('backup-cfg-s3-pathstyle')?.checked);
    if (bucket) {
      payload.s3 = {
        bucket,
        region,
        endpoint,
        accessKeyId: accessKeyId || undefined,
        secretAccessKey: secretAccessKey && secretAccessKey !== '[REDACTED]' ? secretAccessKey : undefined,
        prefix,
        forcePathStyle,
      };
    }
  }
  payload.retention = {
    keepLast: parseInt(document.getElementById('backup-cfg-keeplast')?.value || '14', 10),
    maxAgeDays: parseInt(document.getElementById('backup-cfg-maxage')?.value || '30', 10),
    compactEveryDeltas: parseInt(document.getElementById('backup-cfg-compact-every')?.value || '7', 10),
  };

  try {
    backupUiState.config = await api('/api/v1/control/backups/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    toast('Backup configuration saved!', 'success');
    renderHostConfigView();
  } catch (err) {
    toast(`Failed to save backup config: ${err.message || err}`, 'error');
  }
}

async function handleTestBackupS3() {
  try {
    const res = await api('/api/v1/control/backups/config/test', { method: 'POST', body: JSON.stringify({}) });
    backupUiState.testResult = res;
    toast(res.ok ? `S3 connection verified (${res.latencyMs}ms)` : `S3 test failed: ${res.error}`, res.ok ? 'success' : 'error');
    renderHostConfigView();
  } catch (err) {
    toast(`S3 connection test failed: ${err.message || err}`, 'error');
  }
}

async function handleCreateHostSchedule(event) {
  event.preventDefault();
  const name = document.getElementById('host-sched-name')?.value?.trim() || 'nightly-host-backup';
  const cronExpression = document.getElementById('host-sched-cron')?.value?.trim() || '0 2 * * *';
  try {
    await api('/api/v1/control/backups/schedules', {
      method: 'POST',
      body: JSON.stringify({ name, cronExpression, enabled: true }),
    });
    toast(`Created host backup schedule '${name}'`, 'success');
    await loadHostConfigTabData();
  } catch (err) {
    toast(`Failed to create schedule: ${err.message || err}`, 'error');
  }
}

async function handleDeleteHostSchedule(id) {
  const sched = (backupUiState.schedules || []).find((s) => s.id === id);
  const label = sched?.name || id;
  const safeLabel = escapeHtml(label);
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: 'Delete Host Backup Schedule',
        message: `Are you sure you want to delete host backup schedule <strong>${safeLabel}</strong>?`,
        messageText: `Delete host backup schedule '${label}'?`,
        warning: 'Scheduled host backups configured by this rule will stop running automatically.',
        warningType: 'danger',
        confirmText: 'Delete Schedule',
        cancelText: 'Cancel',
        variant: 'danger',
        icon: '⚠️',
      })
    : confirm(`Delete host backup schedule '${label}'?`);
  if (!confirmed) return;
  try {
    await api(`/api/v1/control/backups/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('Host backup schedule deleted', 'info');
    await loadHostConfigTabData();
  } catch (err) {
    toast(`Failed to delete schedule: ${err.message || err}`, 'error');
  }
}

async function handleCreateErasureAction(event) {
  event.preventDefault();
  const tenant = getBackupActiveTenant();
  const subjectCollection = document.getElementById('erasure-collection')?.value?.trim() || '_users';
  const subjectId = document.getElementById('erasure-subject-id')?.value?.trim();
  const mode = document.getElementById('erasure-mode')?.value || 'delete';
  const reason = document.getElementById('erasure-reason')?.value?.trim() || 'GDPR Art. 17 erasure';
  const scrubArchives = Boolean(document.getElementById('erasure-scrub-archives')?.checked);
  if (!subjectId) {
    toast('Subject record ID is required', 'error');
    return;
  }
  try {
    const res = await api(`/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups/erasures`, {
      method: 'POST',
      body: JSON.stringify({
        subjectCollection,
        subjectId,
        mode,
        reason,
        scrubArchives,
      }),
    });
    if (res?.scrubJobId) {
      toast(`Live erasure complete; archive scrub queued (${res.scrubJobId})`, 'info');
      void pollBackupJob('tenant', res.scrubJobId);
    } else {
      toast(`Compliance erasure recorded (${res?.certificate?.erasureId || 'ok'})`, 'success');
    }
    await loadBackupsTabData();
  } catch (err) {
    toast(`Erasure failed: ${err.message || err}`, 'error');
  }
}

function renderBackupTableRows(items, scope) {
  if (!items || items.length === 0) {
    return `<tr><td colspan="6" style="padding: 1.5rem; text-align: center; color: var(--text-muted);">No ${scope} backups recorded yet.</td></tr>`;
  }
  return items.map((item) => {
    const id = escapeHtml(item.backupId || item.id || '');
    const rawKind = item.kind || (scope === 'host' ? 'host' : 'base');
    const kindLabel =
      rawKind === 'delta'
        ? `DELTA${item.deltaCount ? ` #${item.deltaCount}` : ''}`
        : rawKind.toUpperCase();
    const metaTag =
      scope === 'host'
        ? (item.tenantCount !== undefined ? `${item.tenantCount} tenant${item.tenantCount === 1 ? '' : 's'}` : 'all tenants')
        : (item.timeline !== undefined ? `tl${item.timeline}` : 'tl1');
    const rawSource = item.source === 's3' ? 's3' : 'local';
    const target = escapeHtml(rawSource);
    const created = item.createdAt ? new Date(item.createdAt).toLocaleString() : '—';
    const dbBytes = Number(item.dbCompressedBytes ?? item.stats?.totalBytes ?? item.sizeBytes ?? 0);
    const fileBytes = Number(item.filesTotalBytes ?? 0);
    const sizeBytes = dbBytes + fileBytes;
    const size = formatBackupBytes(sizeBytes);
    const pinnedFlag = Boolean(item.pinned);
    return `
      <tr>
        <td style="font-family: var(--font-mono); font-size: 12px;">${id}${pinnedFlag ? ' <span class="badge badge-primary">PINNED</span>' : ''}</td>
        <td><span class="badge badge-secondary">${escapeHtml(kindLabel)}</span> <span style="font-size: 11px; color: var(--text-muted);">${escapeHtml(metaTag)}</span></td>
        <td>${target}</td>
        <td>${size}</td>
        <td style="font-size: 12px; color: var(--text-muted);">${created}</td>
        <td style="text-align: right; white-space: nowrap;">
          ${scope === 'tenant' ? `<button class="btn btn-secondary btn-sm" onclick="handleRestoreTenantBackup('${id}', '${rawSource}')">Restore</button>` : ''}
          <button class="btn btn-danger btn-sm" onclick="handleDeleteBackupAction('${scope}', '${id}', '${rawSource}', ${pinnedFlag})">Delete</button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderBackupsView() {
  const container = document.getElementById('page-view-backups');
  if (!container) return;

  const tenant = getBackupActiveTenant();
  const tab = backupUiState.subTab === 'erasures' ? 'erasures' : 'tenant';

  let bodyHtml = '';
  if (tab === 'tenant') {
    bodyHtml = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:1rem; flex-wrap:wrap; margin-bottom:1rem;">
        <div style="flex:1 1 320px; min-width:0;">
          <h3 style="margin:0; font-size:15px;">Tenant Backups (${escapeHtml(tenant)})</h3>
          <p style="margin:4px 0 0 0; font-size:12px; line-height:1.45; color:var(--text-muted);">
            Captures only this tenant's database (collections, records, users, roles, API keys, functions, flows, cron) and uploaded files using incremental-forever Zstd snapshots. Use for rolling back a single app; restores live from this tab under MaintenanceGate while other tenants stay online.
          </p>
        </div>
        <div style="display:flex; gap:0.5rem; flex-wrap:wrap; flex-shrink:0; align-items:center;">
          <button
            class="btn btn-secondary btn-sm"
            title="Merge the latest Base snapshot and all subsequent incremental Deltas off-DB into a single standalone Base archive for faster restores and shorter chains."
            onclick="handleCompactBackupsAction('tenant')"
          >Compact Chain</button>
          <button
            class="btn btn-secondary btn-sm"
            title="Apply retention policy (keepLast / maxAgeDays) to prune expired unpinned backups and sweep unreferenced archives and file blobs safely."
            onclick="handleGcBackupsAction('tenant')"
          >Run Retention GC</button>
          <button
            class="btn btn-primary btn-sm"
            title="Queue a new backup on the background _system:backup worker (creates a full Base on first run, then fast incremental Deltas thereafter)."
            onclick="handleCreateBackupAction('tenant')"
          >+ Create Backup</button>
        </div>
      </div>
      <div style="border:1px solid var(--border-subtle); border-radius:8px; overflow:auto; background:var(--bg-card);">
        <table class="data-table" style="width:100%; border-collapse:collapse;">
          <thead>
            <tr>
              <th>Backup ID</th>
              <th>Type / Timeline</th>
              <th>Target</th>
              <th>Size</th>
              <th>Created</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>${renderBackupTableRows(backupUiState.tenantBackups, 'tenant')}</tbody>
        </table>
      </div>
    `;
  } else {
    bodyHtml = `
      <div style="display:flex; flex-direction:column; gap:1rem; max-width:760px;">
        <div>
          <h3 style="margin:0; font-size:15px;">GDPR Compliance Erasures (${escapeHtml(tenant)})</h3>
          <p style="margin:4px 0 0 0; font-size:12px; line-height:1.45; color:var(--text-muted);">
            Permanently delete or anonymize a subject's PII in this tenant and record an append-only erasure certificate (replayed automatically on restore to prevent resurrection). Optionally queue Tier 2 deep archive scrubbing.
          </p>
        </div>
        <form onsubmit="handleCreateErasureAction(event)" style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem; border:1px solid var(--border-subtle); border-radius:8px; padding:1rem; background:var(--bg-card);">
          <div class="form-group" style="margin:0;">
            <label class="form-label">Subject Collection</label>
            <input id="erasure-collection" class="form-input" value="_users">
          </div>
          <div class="form-group" style="margin:0;">
            <label class="form-label">Subject Record ID</label>
            <input id="erasure-subject-id" class="form-input" placeholder="usr_01..." required>
          </div>
          <div class="form-group" style="margin:0;">
            <label class="form-label">Mode</label>
            <select id="erasure-mode" class="form-select">
              <option value="delete">Delete (cascade IAM + logs)</option>
              <option value="anonymize">Anonymize (redact isPII fields)</option>
            </select>
          </div>
          <div class="form-group" style="margin:0;">
            <label class="form-label">Compliance Reason</label>
            <input id="erasure-reason" class="form-input" value="GDPR Art. 17 request">
          </div>
          <label style="grid-column:span 2; display:flex; align-items:center; gap:6px; font-size:12px;">
            <input id="erasure-scrub-archives" type="checkbox"> Also queue Tier 2 deep archive scrub on _system:backup
          </label>
          <div style="grid-column:span 2;">
            <button type="submit" class="btn btn-danger btn-sm">Execute Compliance Erasure</button>
          </div>
        </form>

        <div style="border:1px solid var(--border-subtle); border-radius:8px; overflow:auto; background:var(--bg-card);">
          <table class="data-table" style="width:100%; border-collapse:collapse;">
            <thead><tr><th>Certificate ID</th><th>Subject</th><th>Reason</th><th>Erased At</th></tr></thead>
            <tbody>
              ${backupUiState.erasures.length === 0 ? '<tr><td colspan="4" style="padding:1.25rem; text-align:center; color:var(--text-muted);">No erasure certificates recorded for this tenant.</td></tr>' : backupUiState.erasures.map((e) => `
                <tr>
                  <td style="font-family:var(--font-mono); font-size:12px;">${escapeHtml(e.erasureId)}</td>
                  <td>${escapeHtml(e.subjectCollection)} / <code>${escapeHtml(e.subjectId)}</code></td>
                  <td>${escapeHtml(e.reason || '')}</td>
                  <td style="font-size:12px; color:var(--text-muted);">${e.erasedAt ? new Date(e.erasedAt).toLocaleString() : '—'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  const tenantActiveJob = backupUiState.activeJob && backupUiState.activeJob.scope === 'tenant'
    ? backupUiState.activeJob
    : null;

  container.innerHTML = `
    <div style="display:flex; flex-direction:column; gap:1rem; padding:0.25rem 0;">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:0.75rem; border-bottom:1px solid var(--border-subtle); padding-bottom:0.75rem; flex-wrap:wrap;">
        <div style="display:flex; gap:0.5rem; flex-wrap:wrap;">
          <button class="btn ${tab === 'tenant' ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="switchBackupsSubTab('tenant')">Tenant Backups</button>
          <button class="btn ${tab === 'erasures' ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="switchBackupsSubTab('erasures')">GDPR Erasures</button>
        </div>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          style="display:inline-flex; align-items:center; gap:6px;"
          title="Open Global Config -> Host Backups & Storage (applies across all apps)"
          onclick="openGlobalHostBackupsConfig('host')"
        >
          <span>Host Backups &amp; Storage</span>
          <span aria-hidden="true">→</span>
        </button>
      </div>
      ${tenantActiveJob ? `<div style="padding:0.65rem 0.9rem; border-radius:6px; background:rgba(59,130,246,0.12); border:1px solid rgba(59,130,246,0.35); font-size:12px;">Background backup job <code>${escapeHtml(tenantActiveJob.jobId)}</code>: <strong>${escapeHtml(tenantActiveJob.status)}</strong></div>` : ''}
      ${bodyHtml}
    </div>
  `;
}

function renderHostConfigView() {
  const container = document.getElementById('page-view-config');
  if (!container) return;

  const subTab = backupUiState.hostSubTab || 'host';
  const cfg = backupUiState.config || {};
  const s3Locked = Boolean(cfg.tier2?.s3LockedByEnv);
  const targetsLocked = Boolean(cfg.tier2?.targetsLockedByEnv);
  const s3Cfg = cfg.tier2?.s3 || {};
  const retentionCfg = cfg.tier3?.retention || {};

  let sectionBodyHtml = '';
  if (subTab === 'host') {
    sectionBodyHtml = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:1rem; flex-wrap:wrap; margin-bottom:1rem;">
        <div style="flex:1 1 320px; min-width:0;">
          <h3 style="margin:0; font-size:15px;">Control-Plane Host Backups</h3>
          <p style="margin:4px 0 0 0; font-size:12px; line-height:1.45; color:var(--text-muted);">
            Captures the entire NodeStack instance — the control-plane system database (apps, admins, DB configs, backup settings &amp; schedules) plus an atomic snapshot of every tenant and their files (reusing tenant chains without duplicating data). Use for full disaster recovery or server migration; restore via CLI (<code>backups restore --scope host --yes</code>).
          </p>
        </div>
        <div style="display:flex; gap:0.5rem; flex-wrap:wrap; flex-shrink:0; align-items:center;">
          <button
            class="btn btn-secondary btn-sm"
            title="Merge the latest Base snapshot and all subsequent incremental Deltas off-DB into a single standalone Base archive for faster restores and shorter chains."
            onclick="handleCompactBackupsAction('host')"
          >Compact Chain</button>
          <button
            class="btn btn-secondary btn-sm"
            title="Apply global Tier 3 retention policy (keepLast / maxAgeDays) to prune expired unpinned backups and sweep unreferenced archives and file blobs safely."
            onclick="handleGcBackupsAction('host')"
          >Run Retention GC</button>
          <button
            class="btn btn-primary btn-sm"
            title="Queue a new global Host Backup on the background _system:backup:host worker."
            onclick="handleCreateBackupAction('host')"
          >+ Create Host Backup</button>
        </div>
      </div>
      <div style="border:1px solid var(--border-subtle); border-radius:8px; overflow:auto; background:var(--bg-card);">
        <table class="data-table" style="width:100%; border-collapse:collapse;">
          <thead>
            <tr>
              <th>Backup ID</th>
              <th>Type / Timeline</th>
              <th>Target</th>
              <th>Size</th>
              <th>Created</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>${renderBackupTableRows(backupUiState.hostBackups, 'host')}</tbody>
        </table>
      </div>
    `;
  } else if (subTab === 'schedules') {
    sectionBodyHtml = `
      <div style="display:flex; flex-direction:column; gap:1rem; max-width:760px;">
        <div>
          <h3 style="margin:0; font-size:15px;">Host Backup Schedules</h3>
          <p style="margin:4px 0 0 0; font-size:12px; line-height:1.45; color:var(--text-muted);">
            Automatically runs full <strong>Host Backups</strong> on a recurring UTC cron schedule — backing up both the control-plane <code>system</code> database (apps, admins, DB configs, settings) and <strong>every tenant</strong> (databases + deduplicated files), then automatically runs Retention GC using your global <strong>Tier 3 Retention Policy</strong> (configured under <strong>Storage &amp; S3 Config</strong>). Each run appears as a single entry under <strong>Host Backups</strong>. For single-app schedules, create a <code>backup</code> job in that tenant's <strong>Cron</strong> tab.
          </p>
        </div>
        <form onsubmit="handleCreateHostSchedule(event)" style="display:flex; gap:0.5rem; align-items:flex-end; flex-wrap:wrap; border:1px solid var(--border-subtle); border-radius:8px; padding:1rem; background:var(--bg-card);">
          <div class="form-group" style="margin:0; flex:1; min-width:180px;">
            <label class="form-label">Schedule Name</label>
            <input id="host-sched-name" class="form-input" placeholder="nightly-host-backup" required>
          </div>
          <div class="form-group" style="margin:0; width:180px;">
            <label class="form-label">Cron Expression (UTC)</label>
            <input id="host-sched-cron" class="form-input" value="0 2 * * *" required>
          </div>
          <button type="submit" class="btn btn-primary btn-sm">+ Add Host Schedule</button>
        </form>
        <div style="border:1px solid var(--border-subtle); border-radius:8px; overflow:auto; background:var(--bg-card);">
          <table class="data-table" style="width:100%; border-collapse:collapse;">
            <thead><tr><th>Name</th><th>Cron</th><th>Last Run</th><th style="text-align:right;">Actions</th></tr></thead>
            <tbody>
              ${backupUiState.schedules.length === 0 ? '<tr><td colspan="4" style="padding:1.25rem; text-align:center; color:var(--text-muted);">No host backup schedules configured.</td></tr>' : backupUiState.schedules.map((s) => `
                <tr>
                  <td>${escapeHtml(s.name)}</td>
                  <td><code>${escapeHtml(s.cronExpression)}</code></td>
                  <td style="font-size:12px; color:var(--text-muted);">${s.lastRunAt ? new Date(s.lastRunAt).toLocaleString() : 'Never'}</td>
                  <td style="text-align:right;"><button class="btn btn-danger btn-sm" onclick="handleDeleteHostSchedule('${escapeHtml(s.id)}')">Delete</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  } else {
    const envTier1 = cfg.tier1 || {};
    sectionBodyHtml = `
      <form onsubmit="handleSaveBackupConfig(event)" style="display:flex; flex-direction:column; gap:1.25rem; max-width:760px;">
        <div style="border:1px solid var(--border-subtle); border-radius:8px; padding:1rem; background:var(--bg-card);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.5rem;">
            <h4 style="margin:0; font-size:14px;">Tier 1 — Host Infrastructure (.env Read-Only)</h4>
            <span class="badge badge-secondary">ENV LOCKED</span>
          </div>
          <div style="font-size:12px; color:var(--text-muted); display:grid; grid-template-columns:1fr 1fr; gap:0.5rem;">
            <div>Backup Dir: <code>${escapeHtml(envTier1.backupDir || 'data/backups')}</code></div>
            <div>Prefer Replica: <code>${String(Boolean(envTier1.preferReplica))}</code></div>
            <div style="grid-column:span 2;">Allowed Internal S3 Hosts: <code>${escapeHtml((envTier1.allowedInternalHosts || []).join(', ') || '(none)')}</code></div>
          </div>
        </div>

        <div style="border:1px solid var(--border-subtle); border-radius:8px; padding:1rem; background:var(--bg-card);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem;">
            <h4 style="margin:0; font-size:14px;">Tier 2 — Backup Targets &amp; S3 Offload</h4>
            <span class="badge ${s3Locked || targetsLocked ? 'badge-warning' : 'badge-get'}">${s3Locked || targetsLocked ? 'LOCKED BY .ENV' : 'EDITABLE (DB VAULT)'}</span>
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem;">
            <div class="form-group">
              <label class="form-label">Targets (local, s3, local,s3)</label>
              <input id="backup-cfg-targets" class="form-input" value="${escapeHtml((cfg.tier2?.targets || ['local']).join(','))}" ${targetsLocked ? 'disabled' : ''}>
            </div>
            <div class="form-group">
              <label class="form-label">S3 Bucket</label>
              <input id="backup-cfg-s3-bucket" class="form-input" value="${escapeHtml(s3Cfg.bucket || '')}" ${s3Locked ? 'disabled' : ''}>
            </div>
            <div class="form-group">
              <label class="form-label">S3 Region</label>
              <input id="backup-cfg-s3-region" class="form-input" value="${escapeHtml(s3Cfg.region || 'us-east-1')}" ${s3Locked ? 'disabled' : ''}>
            </div>
            <div class="form-group">
              <label class="form-label">S3 Endpoint (Optional for R2/MinIO)</label>
              <input id="backup-cfg-s3-endpoint" class="form-input" value="${escapeHtml(s3Cfg.endpoint || '')}" ${s3Locked ? 'disabled' : ''}>
            </div>
            <div class="form-group">
              <label class="form-label">Access Key ID</label>
              <input id="backup-cfg-s3-access" class="form-input" value="${escapeHtml(s3Cfg.accessKeyId || '')}" ${s3Locked ? 'disabled' : ''}>
            </div>
            <div class="form-group">
              <label class="form-label">Secret Access Key</label>
              <input id="backup-cfg-s3-secret" type="password" class="form-input" value="${s3Cfg.secretAccessKey ? '[REDACTED]' : ''}" ${s3Locked ? 'disabled' : ''}>
            </div>
            <div class="form-group">
              <label class="form-label">S3 Prefix</label>
              <input id="backup-cfg-s3-prefix" class="form-input" value="${escapeHtml(s3Cfg.prefix || 'backups')}" ${s3Locked ? 'disabled' : ''}>
            </div>
            <div class="form-group" style="display:flex; align-items:flex-end;">
              <label style="display:flex; align-items:center; gap:6px; font-size:12px;">
                <input id="backup-cfg-s3-pathstyle" type="checkbox" ${s3Cfg.forcePathStyle ? 'checked' : ''} ${s3Locked ? 'disabled' : ''}> Force Path-Style URLs
              </label>
            </div>
          </div>
          <div style="margin-top:0.75rem; display:flex; align-items:center; gap:0.75rem;">
            <button type="button" class="btn btn-secondary btn-sm" onclick="handleTestBackupS3()">Test S3 Connection</button>
            ${backupUiState.testResult ? `<span style="font-size:12px; color:${backupUiState.testResult.ok ? '#10b981' : '#ef4444'};">${backupUiState.testResult.ok ? `Connected (${backupUiState.testResult.latencyMs}ms)` : escapeHtml(backupUiState.testResult.error || 'Failed')}</span>` : ''}
          </div>
        </div>

        <div style="border:1px solid var(--border-subtle); border-radius:8px; padding:1rem; background:var(--bg-card);">
          <h4 style="margin:0 0 0.75rem 0; font-size:14px;">Tier 3 — Global Retention &amp; Compaction Policy (DB)</h4>
          <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:0.75rem;">
            <div class="form-group">
              <label class="form-label">Keep Last</label>
              <input id="backup-cfg-keeplast" type="number" class="form-input" value="${Number(retentionCfg.keepLast ?? 14)}">
            </div>
            <div class="form-group">
              <label class="form-label">Max Age Days</label>
              <input id="backup-cfg-maxage" type="number" class="form-input" value="${Number(retentionCfg.maxAgeDays ?? 30)}">
            </div>
            <div class="form-group">
              <label class="form-label">Compact Every N Deltas</label>
              <input id="backup-cfg-compact-every" type="number" class="form-input" value="${Number(retentionCfg.compactEveryDeltas ?? 7)}">
            </div>
          </div>
        </div>

        <div>
          <button type="submit" class="btn btn-primary btn-sm">Save Configuration</button>
        </div>
      </form>
    `;
  }

  const hostActiveJob = backupUiState.activeJob && backupUiState.activeJob.scope === 'host'
    ? backupUiState.activeJob
    : null;

  container.innerHTML = `
    <div style="display:flex; flex-direction:column; gap:1rem; padding:0.25rem 0;">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:0.75rem; flex-wrap:wrap;">
        <div>
          <div style="display:flex; align-items:center; gap:0.5rem; flex-wrap:wrap;">
            <h2 style="margin:0; font-size:18px;">Global Config</h2>
            <span class="badge badge-primary" style="font-size:10px; letter-spacing:0.04em;">GLOBAL — ALL APPS</span>
          </div>
          <p style="margin:4px 0 0 0; font-size:12px; color:var(--text-muted);">
            Server-wide control-plane configuration shared across every application on this NodeStack instance.
          </p>
        </div>
      </div>

      <div style="display:flex; gap:0.5rem; border-bottom:1px solid var(--border-subtle); padding-bottom:0.75rem; flex-wrap:wrap;">
        <button class="btn btn-primary btn-sm" type="button">Host Backups &amp; Storage</button>
      </div>

      <div style="display:flex; gap:0.4rem; flex-wrap:wrap;">
        <button class="btn ${subTab === 'host' ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="switchHostConfigSubTab('host')">Host Backups</button>
        <button class="btn ${subTab === 'schedules' ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="switchHostConfigSubTab('schedules')">Host Schedules</button>
        <button class="btn ${subTab === 'config' ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="switchHostConfigSubTab('config')">Storage &amp; S3 Config</button>
      </div>

      ${hostActiveJob ? `<div style="padding:0.65rem 0.9rem; border-radius:6px; background:rgba(59,130,246,0.12); border:1px solid rgba(59,130,246,0.35); font-size:12px;">Background host backup job <code>${escapeHtml(hostActiveJob.jobId)}</code>: <strong>${escapeHtml(hostActiveJob.status)}</strong></div>` : ''}
      ${sectionBodyHtml}
    </div>
  `;
}

if (typeof window !== 'undefined') {
  window.renderBackupsView = renderBackupsView;
  window.renderHostConfigView = renderHostConfigView;
  window.loadBackupsTabData = loadBackupsTabData;
  window.loadHostConfigTabData = loadHostConfigTabData;
  window.fetchBackupOverview = fetchBackupOverview;
  window.switchBackupsSubTab = switchBackupsSubTab;
  window.switchHostConfigSubTab = switchHostConfigSubTab;
  window.openGlobalHostBackupsConfig = openGlobalHostBackupsConfig;
  window.handleCreateBackupAction = handleCreateBackupAction;
  window.handleCompactBackupsAction = handleCompactBackupsAction;
  window.handleGcBackupsAction = handleGcBackupsAction;
  window.handleRestoreTenantBackup = handleRestoreTenantBackup;
  window.handleDeleteBackupAction = handleDeleteBackupAction;
  window.handleSaveBackupConfig = handleSaveBackupConfig;
  window.handleTestBackupS3 = handleTestBackupS3;
  window.handleCreateHostSchedule = handleCreateHostSchedule;
  window.handleDeleteHostSchedule = handleDeleteHostSchedule;
  window.handleCreateErasureAction = handleCreateErasureAction;
  window.handleResetDemoApp = handleResetDemoApp;
}
