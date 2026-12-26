// =========================================================================
// NodeStack v3.1 Backups, S3 Offload, Host Schedules & GDPR Erasures Panel
// =========================================================================

const backupUiState = {
  subTab: 'tenant', // App-scoped Backups view: 'tenant' | 'erasures'
  configSection: 'host-backups', // Global Config top-level section
  hostSubTab: 'host', // Global Config -> Host Backups & Storage: 'host' | 'topology' | 'schedules' | 'config'
  loading: false,
  hostLoading: false,
  tenantBackups: [],
  hostBackups: [],
  config: null,
  schedules: [],
  erasures: [],
  topology: null,
  topologyDays: 30, // 7 | 30 | 90 | 0 (All)
  topologyLaneFilter: 'all',
  topologyShowSlices: true,
  topologySelectedId: null,
  activeJob: null,
  restoreStatus: null, // { state: 'running'|'completed'|'failed', tenant, backupId, source, result?, error? }
  busyAction: null, // { type: 'restore'|'delete', id }
  testResult: null,
};

function ensureBackupProgressStyles() {
  if (typeof document === 'undefined' || document.getElementById('ns-backup-progress-css')) return;
  const style = document.createElement('style');
  style.id = 'ns-backup-progress-css';
  style.textContent = `
    @keyframes nsBackupProgressSweep {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(300%); }
    }
    .ns-backup-progress-track {
      position: relative;
      height: 5px;
      border-radius: 999px;
      overflow: hidden;
      background: rgba(59, 130, 246, 0.18);
      margin-top: 8px;
    }
    .ns-backup-progress-bar {
      position: absolute;
      inset: 0;
      width: 35%;
      border-radius: 999px;
      background: #3b82f6;
      animation: nsBackupProgressSweep 1.25s ease-in-out infinite;
    }
  `;
  document.head.appendChild(style);
}

function dismissRestoreStatusBanner() {
  backupUiState.restoreStatus = null;
  renderBackupsView();
}

function handleCopyHostRestoreCli(backupId, source = 'local') {
  const normalizedSource = source === 's3' ? 's3' : 'local';
  const cmd = `nodestack backups restore ${backupId} --scope host --source ${normalizedSource} --yes`;
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(cmd).then(
      () => toast(`Copied CLI command: ${cmd} (stop the server before running it)`, 'success'),
      () => toast(`Run in terminal (stop server first): ${cmd}`, 'info')
    );
  } else {
    toast(`Run in terminal (stop server first): ${cmd}`, 'info');
  }
}

function renderActiveJobBanner(job, labelPrefix = 'Background backup job') {
  if (!job) return '';
  ensureBackupProgressStyles();
  const isRunning = job.status !== 'completed' && job.status !== 'failed' && job.status !== 'dead_letter';
  return `
    <div style="padding:0.75rem 0.95rem; border-radius:8px; background:rgba(59,130,246,0.10); border:1px solid rgba(59,130,246,0.35); font-size:12px;">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
        <span>${escapeHtml(labelPrefix)} <code>${escapeHtml(job.jobId)}</code>: <strong>${escapeHtml(job.status)}</strong></span>
        ${isRunning ? '<span style="color:var(--text-muted); font-size:11px;">Processing on worker queue…</span>' : ''}
      </div>
      ${isRunning ? '<div class="ns-backup-progress-track" role="progressbar" aria-busy="true"><div class="ns-backup-progress-bar"></div></div>' : ''}
    </div>
  `;
}

function renderRestoreStatusBanner(tenant) {
  const st = backupUiState.restoreStatus;
  if (!st || st.tenant !== tenant) return '';
  ensureBackupProgressStyles();

  if (st.state === 'running') {
    return `
      <div style="padding:0.85rem 1rem; border-radius:8px; background:rgba(59,130,246,0.10); border:1px solid rgba(59,130,246,0.40); font-size:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
          <strong style="color:var(--text-heading);">Restoring tenant '${escapeHtml(st.tenant)}' from <code>${escapeHtml(st.backupId)}</code> (${escapeHtml(st.source.toUpperCase())})…</strong>
          <span class="badge badge-primary">IN PROGRESS</span>
        </div>
        <div style="margin-top:4px; color:var(--text-muted);">
          Pausing live writes under MaintenanceGate, verifying archive checksums, replaying Base + Deltas, restoring files, and rebuilding FTS indexes. Please wait…
        </div>
        <div class="ns-backup-progress-track" role="progressbar" aria-busy="true" aria-label="Restoring tenant backup">
          <div class="ns-backup-progress-bar"></div>
        </div>
      </div>
    `;
  }

  if (st.state === 'completed') {
    const r = st.result || {};
    const statsParts = [];
    if (r.totalCollections !== undefined) statsParts.push(`${r.totalCollections} collections`);
    if (r.totalRecords !== undefined) statsParts.push(`${r.totalRecords} records`);
    if (r.restoredFiles !== undefined) statsParts.push(`${r.restoredFiles} files`);
    if (r.durationMs !== undefined) statsParts.push(`${r.durationMs}ms`);
    const tlNote = r.nextTimeline !== undefined ? ` · Live timeline advanced to <code>tl${r.nextTimeline}</code>` : '';
    const warningsHtml = Array.isArray(r.warnings) && r.warnings.length > 0
      ? `<div style="margin-top:6px; color:#f59e0b; font-size:11.5px;">Warnings: ${r.warnings.map((w) => escapeHtml(w)).join(' · ')}</div>`
      : '';
    return `
      <div style="padding:0.85rem 1rem; border-radius:8px; background:rgba(16,185,129,0.10); border:1px solid rgba(16,185,129,0.40); font-size:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
          <strong style="color:#10b981;">✓ Restore completed from <code>${escapeHtml(st.backupId)}</code></strong>
          <button type="button" class="btn btn-secondary btn-sm" style="padding:1px 7px; font-size:11px;" onclick="dismissRestoreStatusBanner()">Dismiss</button>
        </div>
        <div style="margin-top:4px; color:var(--text-muted);">
          Restored tenant <strong>${escapeHtml(st.tenant)}</strong>${statsParts.length > 0 ? ` (${escapeHtml(statsParts.join(' · '))})` : ''}${tlNote}.
        </div>
        ${warningsHtml}
      </div>
    `;
  }

  return `
    <div style="padding:0.85rem 1rem; border-radius:8px; background:rgba(239,68,68,0.10); border:1px solid rgba(239,68,68,0.40); font-size:12px;">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
        <strong style="color:#ef4444;">✗ Restore failed for <code>${escapeHtml(st.backupId)}</code></strong>
        <button type="button" class="btn btn-secondary btn-sm" style="padding:1px 7px; font-size:11px;" onclick="dismissRestoreStatusBanner()">Dismiss</button>
      </div>
      <div style="margin-top:4px; color:var(--text-muted);">${escapeHtml(st.error || 'Unknown restore error')}</div>
    </div>
  `;
}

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
  const topoQuery = backupUiState.topologyDays > 0 ? `?days=${backupUiState.topologyDays}` : '';
  try {
    const [hostRes, configRes, schedRes, topoRes] = await Promise.allSettled([
      api('/api/v1/control/backups'),
      api('/api/v1/control/backups/config'),
      api('/api/v1/control/backups/schedules'),
      api(`/api/v1/control/backups/topology${topoQuery}`),
    ]);
    backupUiState.hostBackups = hostRes.status === 'fulfilled' && Array.isArray(hostRes.value?.items) ? hostRes.value.items : [];
    backupUiState.config = configRes.status === 'fulfilled' ? configRes.value : null;
    backupUiState.schedules = schedRes.status === 'fulfilled' && Array.isArray(schedRes.value?.items) ? schedRes.value.items : [];
    if (topoRes.status === 'fulfilled' && topoRes.value && Array.isArray(topoRes.value.nodes)) {
      backupUiState.topology = topoRes.value;
      syncTopologySelection();
    }
  } finally {
    backupUiState.hostLoading = false;
    renderHostConfigView();
    if (backupUiState.hostSubTab === 'topology') {
      scrollBackupTopologyToLatest();
    }
  }
}

async function loadBackupTopology() {
  const topoQuery = backupUiState.topologyDays > 0 ? `?days=${backupUiState.topologyDays}` : '';
  try {
    const topo = await api(`/api/v1/control/backups/topology${topoQuery}`);
    if (topo && Array.isArray(topo.nodes)) {
      backupUiState.topology = topo;
      syncTopologySelection();
    }
  } catch (err) {
    toast(`Failed to load backup topology: ${err.message || err}`, 'error');
  }
  renderHostConfigView();
  scrollBackupTopologyToLatest();
}

function syncTopologySelection() {
  const nodes = backupUiState.topology?.nodes || [];
  if (nodes.length === 0) {
    backupUiState.topologySelectedId = null;
    return;
  }
  if (backupUiState.topologySelectedId && nodes.some((n) => n.id === backupUiState.topologySelectedId)) {
    return;
  }
  // Prefer the newest Host Backup or standalone Tenant Backup as default selection
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i].scope === 'host' || (nodes[i].scope === 'tenant' && !nodes[i].hostBackupId)) {
      backupUiState.topologySelectedId = nodes[i].id;
      return;
    }
  }
  backupUiState.topologySelectedId = nodes[nodes.length - 1].id;
}

function scrollBackupTopologyToLatest() {
  setTimeout(() => {
    const el = document.getElementById('backup-topology-scroll');
    if (el) el.scrollLeft = el.scrollWidth;
  }, 0);
}

function setBackupTopologyDays(days) {
  backupUiState.topologyDays = Number(days) || 0;
  void loadBackupTopology();
}

function setBackupTopologyLaneFilter(lane) {
  backupUiState.topologyLaneFilter = lane || 'all';
  renderHostConfigView();
}

function toggleBackupTopologySlices(checked) {
  backupUiState.topologyShowSlices = Boolean(checked);
  const nodes = backupUiState.topology?.nodes || [];
  const current = nodes.find((n) => n.id === backupUiState.topologySelectedId);
  if (!backupUiState.topologyShowSlices && current && current.hostBackupId) {
    backupUiState.topologySelectedId = current.hostBackupId;
  }
  renderHostConfigView();
}

function selectBackupTopologyNode(nodeId) {
  backupUiState.topologySelectedId = nodeId;
  renderHostConfigView();
}

function switchBackupsSubTab(tab) {
  if (tab === 'host' || tab === 'topology' || tab === 'config' || tab === 'schedules') {
    openGlobalHostBackupsConfig(tab);
    return;
  }
  backupUiState.subTab = tab === 'erasures' ? 'erasures' : 'tenant';
  renderBackupsView();
}

function switchHostConfigSubTab(tab) {
  backupUiState.hostSubTab =
    tab === 'topology'
      ? 'topology'
      : tab === 'schedules'
        ? 'schedules'
        : tab === 'config'
          ? 'config'
          : 'host';
  renderHostConfigView();
  if (backupUiState.hostSubTab === 'topology') {
    if (!backupUiState.topology) {
      void loadBackupTopology();
    } else {
      scrollBackupTopologyToLatest();
    }
  }
}

function openGlobalHostBackupsConfig(subTab = 'host') {
  backupUiState.configSection = 'host-backups';
  backupUiState.hostSubTab =
    subTab === 'topology'
      ? 'topology'
      : subTab === 'schedules'
        ? 'schedules'
        : subTab === 'config'
          ? 'config'
          : 'host';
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
  backupUiState.busyAction = { type: 'restore', id: backupId };
  backupUiState.restoreStatus = {
    state: 'running',
    tenant,
    backupId,
    source: normalizedSource,
    startedAt: Date.now(),
  };
  renderBackupsView();
  try {
    const result = await api(`/api/v1/tenants/${encodeURIComponent(tenant)}/datastore/backups/${encodeURIComponent(backupId)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ source: normalizedSource, confirm: true }),
    });
    backupUiState.restoreStatus = {
      state: 'completed',
      tenant,
      backupId,
      source: normalizedSource,
      result,
    };
    const tlSuffix = result?.nextTimeline ? ` (timeline tl${result.nextTimeline})` : '';
    toast(`Restored tenant '${tenant}' from ${backupId}${tlSuffix}`, 'success');
    await loadBackupsTabData();
    if (typeof loadCollections === 'function') await loadCollections();
  } catch (err) {
    backupUiState.restoreStatus = {
      state: 'failed',
      tenant,
      backupId,
      source: normalizedSource,
      error: err?.message || String(err),
    };
    toast(`Restore failed: ${err.message || err}`, 'error');
  } finally {
    backupUiState.busyAction = null;
    renderBackupsView();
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
  backupUiState.busyAction = { type: 'delete', id: backupId };
  renderAllBackupViews();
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
  } finally {
    backupUiState.busyAction = null;
    renderAllBackupViews();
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
    const isBusy = Boolean(backupUiState.busyAction);
    const isRestoringThis = backupUiState.busyAction?.type === 'restore' && backupUiState.busyAction?.id === (item.backupId || item.id);
    const isDeletingThis = backupUiState.busyAction?.type === 'delete' && backupUiState.busyAction?.id === (item.backupId || item.id);
    return `
      <tr>
        <td style="font-family: var(--font-mono); font-size: 12px;">${id}${pinnedFlag ? ' <span class="badge badge-primary">PINNED</span>' : ''}</td>
        <td><span class="badge badge-secondary">${escapeHtml(kindLabel)}</span> <span style="font-size: 11px; color: var(--text-muted);">${escapeHtml(metaTag)}</span></td>
        <td>${target}</td>
        <td>${size}</td>
        <td style="font-size: 12px; color: var(--text-muted);">${created}</td>
        <td style="text-align: right; white-space: nowrap;">
          ${scope === 'tenant'
            ? `<button class="btn btn-secondary btn-sm" ${isBusy ? 'disabled' : ''} onclick="handleRestoreTenantBackup('${id}', '${rawSource}')">${isRestoringThis ? 'Restoring…' : 'Restore'}</button>`
            : `<button class="btn btn-secondary btn-sm" title="Copy CLI restore command (stop the server first before running)" onclick="handleCopyHostRestoreCli('${id}', '${rawSource}')">Copy CLI Restore Command</button>`}
          <button class="btn btn-danger btn-sm" ${isBusy ? 'disabled' : ''} onclick="handleDeleteBackupAction('${scope}', '${id}', '${rawSource}', ${pinnedFlag})">${isDeletingThis ? 'Deleting…' : 'Delete'}</button>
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
      ${renderRestoreStatusBanner(tenant)}
      ${renderActiveJobBanner(tenantActiveJob, 'Background backup job')}
      ${bodyHtml}
    </div>
  `;
}

function formatTopologyShortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: '—', time: '' };
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const date = `${months[d.getMonth()]} ${d.getDate()}`;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return { date, time: `${hh}:${mm}` };
}

function formatTopologyGapLabel(prevIso, currIso) {
  const prev = new Date(prevIso);
  const curr = new Date(currIso);
  if (Number.isNaN(prev.getTime()) || Number.isNaN(curr.getTime())) return null;
  const prevDay = `${prev.getFullYear()}-${prev.getMonth()}-${prev.getDate()}`;
  const currDay = `${curr.getFullYear()}-${curr.getMonth()}-${curr.getDate()}`;
  if (prevDay === currDay) return null;
  const diffDays = Math.round((curr.getTime() - prev.getTime()) / 86_400_000);
  if (diffDays >= 60) return `${Math.round(diffDays / 30)}mo gap`;
  if (diffDays >= 2) return `${diffDays}d gap`;
  return 'next day';
}

function renderBackupTopologySection() {
  const topo = backupUiState.topology;
  const nodes = Array.isArray(topo?.nodes) ? topo.nodes : [];
  const tenants = Array.isArray(topo?.tenants) ? topo.tenants : [];
  const showSlices = backupUiState.topologyShowSlices;
  const laneFilter = backupUiState.topologyLaneFilter || 'all';
  const days = backupUiState.topologyDays;

  const controlsHtml = `
    <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:1rem; flex-wrap:wrap;">
      <div style="flex:1 1 320px; min-width:0;">
        <h3 style="margin:0; font-size:15px;">Backup Topology &amp; Incremental Chains</h3>
        <p style="margin:4px 0 0 0; font-size:12px; line-height:1.45; color:var(--text-muted);">
          Chronological view of all Host and Tenant backups (oldest → newest). Columns are event-spaced with time-gap markers across days or months. Click any node to trace its exact Base + Delta restore chain.
        </p>
      </div>
      <div style="display:flex; gap:0.4rem; flex-wrap:wrap; align-items:center; flex-shrink:0;">
        <div style="display:inline-flex; gap:2px; padding:2px; border:1px solid var(--border-subtle); border-radius:6px; background:var(--bg-card);">
          ${[
            { v: 7, l: '7d' },
            { v: 30, l: '30d' },
            { v: 90, l: '90d' },
            { v: 0, l: 'All' },
          ].map((opt) => `<button type="button" class="btn ${days === opt.v ? 'btn-primary' : 'btn-secondary'} btn-sm" style="padding:3px 8px; font-size:11px;" onclick="setBackupTopologyDays(${opt.v})">${opt.l}</button>`).join('')}
        </div>
        <select class="form-select" style="width:auto; min-width:130px; padding:4px 8px; font-size:12px;" onchange="setBackupTopologyLaneFilter(this.value)">
          <option value="all" ${laneFilter === 'all' ? 'selected' : ''}>All Lanes</option>
          <option value="host" ${laneFilter === 'host' ? 'selected' : ''}>Host &amp; System</option>
          ${tenants.map((t) => `<option value="${escapeHtml(t)}" ${laneFilter === t ? 'selected' : ''}>Tenant: ${escapeHtml(t)}</option>`).join('')}
        </select>
        <label style="display:inline-flex; align-items:center; gap:5px; font-size:12px; color:var(--text-muted); cursor:pointer; user-select:none;">
          <input type="checkbox" ${showSlices ? 'checked' : ''} onchange="toggleBackupTopologySlices(this.checked)">
          <span>Host slices</span>
        </label>
        <button type="button" class="btn btn-secondary btn-sm" onclick="scrollBackupTopologyToLatest()" title="Scroll timeline to the newest backup">Latest →</button>
        <button type="button" class="btn btn-secondary btn-sm" onclick="loadBackupTopology()">Refresh</button>
      </div>
    </div>
  `;

  if (!topo && backupUiState.hostLoading) {
    return `${controlsHtml}<div style="padding:2rem; text-align:center; color:var(--text-muted); border:1px solid var(--border-subtle); border-radius:8px; background:var(--bg-card);">Loading backup topology...</div>`;
  }

  if (nodes.length === 0) {
    return `
      ${controlsHtml}
      <div style="padding:2rem; text-align:center; color:var(--text-muted); border:1px solid var(--border-subtle); border-radius:8px; background:var(--bg-card);">
        No backups found${days > 0 ? ` in the last ${days} days` : ''}.${topo?.hasOlderHistory ? ' Switch range to <strong>All</strong> to view older backups.' : ' Create a Host or Tenant backup to see the incremental chain graph.'}
      </div>
    `;
  }

  // Build lanes: HOST -> system (when slices shown) -> tenants
  const lanes = [{ id: 'host', label: 'HOST (Global)', kind: 'host' }];
  const hasSystemNodes = nodes.some((n) => n.scope === 'system');
  if (showSlices && hasSystemNodes) {
    lanes.push({ id: 'system', label: 'system DB', kind: 'system' });
  }
  for (const slug of tenants) {
    lanes.push({ id: `tenant:${slug}`, label: slug, kind: 'tenant', slug });
  }

  const nodeById = {};
  for (const n of nodes) nodeById[n.id] = n;

  // Assign chronological columns: each Host Backup + its child slices share 1 column;
  // each standalone Tenant Backup gets its own column.
  const columns = [];
  const colByHostId = {};
  const nodeColIndex = {};
  const shortLabelById = {};

  let hostSeq = 0;
  const tenantSeqBySlug = {};

  for (const n of nodes) {
    if (n.scope === 'host') {
      hostSeq++;
      shortLabelById[n.id] = `H${hostSeq}`;
      const colIdx = columns.length;
      columns.push({ createdAt: n.createdAt, hostId: n.id, primaryId: n.id });
      colByHostId[n.id] = colIdx;
      nodeColIndex[n.id] = colIdx;
    } else if (n.scope === 'tenant' && !n.hostBackupId) {
      const slug = n.tenant || 'default';
      tenantSeqBySlug[slug] = (tenantSeqBySlug[slug] || 0) + 1;
      const prefix = slug === 'default' ? 'D' : slug.slice(0, 1).toUpperCase();
      shortLabelById[n.id] = `${prefix}${tenantSeqBySlug[slug]}`;
      const colIdx = columns.length;
      columns.push({ createdAt: n.createdAt, hostId: null, primaryId: n.id });
      nodeColIndex[n.id] = colIdx;
    }
  }
  // Place host child slices onto their parent host column (or fallback column if orphaned)
  for (const n of nodes) {
    if (nodeColIndex[n.id] !== undefined) continue;
    if (n.hostBackupId && colByHostId[n.hostBackupId] !== undefined) {
      nodeColIndex[n.id] = colByHostId[n.hostBackupId];
      const hShort = shortLabelById[n.hostBackupId] || 'H';
      shortLabelById[n.id] = n.scope === 'system' ? `${hShort}_sys` : `${hShort}_${n.tenant || 't'}`;
    } else {
      const colIdx = columns.length;
      columns.push({ createdAt: n.createdAt, hostId: null, primaryId: n.id });
      nodeColIndex[n.id] = colIdx;
      shortLabelById[n.id] = n.kind === 'base' ? 'BASE' : `Δ${n.deltaCount || ''}`;
    }
  }

  // Re-sort columns strictly chronologically and remap indices
  const oldToNew = {};
  const indexedCols = columns.map((c, idx) => ({ ...c, oldIdx: idx }));
  indexedCols.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  indexedCols.forEach((c, newIdx) => {
    oldToNew[c.oldIdx] = newIdx;
  });
  for (const id of Object.keys(nodeColIndex)) {
    nodeColIndex[id] = oldToNew[nodeColIndex[id]];
  }
  const orderedCols = indexedCols;

  // Layout geometry
  const rowHeight = 60;
  const topHeaderHeight = 46;
  const colSpacing = 104;
  const padX = 56;
  const svgWidth = Math.max(580, padX * 2 + Math.max(0, orderedCols.length - 1) * colSpacing + 40);
  const svgHeight = topHeaderHeight + lanes.length * rowHeight + 16;

  const laneY = {};
  lanes.forEach((l, idx) => {
    laneY[l.id] = topHeaderHeight + idx * rowHeight + Math.floor(rowHeight / 2);
  });
  const colX = (colIdx) => padX + colIdx * colSpacing;

  const getLaneId = (n) => (n.scope === 'host' ? 'host' : n.scope === 'system' ? 'system' : `tenant:${n.tenant || 'default'}`);
  const isLaneActive = (laneId) => {
    if (laneFilter === 'all') return true;
    if (laneFilter === 'host') return laneId === 'host' || laneId === 'system';
    return laneId === `tenant:${laneFilter}`;
  };

  const selected = nodeById[backupUiState.topologySelectedId] || nodes[nodes.length - 1];
  const replaySet = new Set(selected?.replayIds || (selected ? [selected.id] : []));

  // Track timeline changes per lane to render tl2/tl3 fork badges
  const prevTimelineByLane = {};
  const forkedNodeIds = new Set();
  for (const n of nodes) {
    if (n.scope === 'host' || n.timeline === undefined) continue;
    const lid = getLaneId(n);
    if (prevTimelineByLane[lid] !== undefined && prevTimelineByLane[lid] !== n.timeline) {
      forkedNodeIds.add(n.id);
    }
    prevTimelineByLane[lid] = n.timeline;
  }

  let svgParts = [];

  // 1. Column grid lines, timestamps & date-gap pills
  orderedCols.forEach((col, idx) => {
    const x = colX(idx);
    const fmt = formatTopologyShortDate(col.createdAt);
    svgParts.push(
      `<line x1="${x}" y1="${topHeaderHeight - 6}" x2="${x}" y2="${svgHeight - 8}" stroke="var(--border-subtle)" stroke-width="1" stroke-dasharray="2 4" opacity="0.55" />`
    );
    svgParts.push(
      `<g><title>${escapeHtml(new Date(col.createdAt).toLocaleString())}</title>` +
        `<text x="${x}" y="15" text-anchor="middle" fill="var(--text-muted)" font-size="11" font-weight="600">${escapeHtml(fmt.date)}</text>` +
        `<text x="${x}" y="29" text-anchor="middle" fill="var(--text-muted)" font-size="10" opacity="0.8">${escapeHtml(fmt.time)}</text>` +
      `</g>`
    );

    if (idx > 0) {
      const gapLabel = formatTopologyGapLabel(orderedCols[idx - 1].createdAt, col.createdAt);
      if (gapLabel) {
        const midX = x - colSpacing / 2;
        svgParts.push(
          `<line x1="${midX}" y1="${topHeaderHeight - 4}" x2="${midX}" y2="${svgHeight - 8}" stroke="var(--border-subtle)" stroke-width="1" stroke-dasharray="4 3" opacity="0.7" />`
        );
        if (gapLabel !== 'next day') {
          const pillW = Math.max(46, gapLabel.length * 6.5 + 10);
          svgParts.push(
            `<rect x="${midX - pillW / 2}" y="8" width="${pillW}" height="16" rx="8" fill="var(--bg-subtle, rgba(148,163,184,0.16))" stroke="var(--border-subtle)" stroke-width="1" />` +
            `<text x="${midX}" y="19" text-anchor="middle" fill="var(--text-muted)" font-size="9.5" font-weight="600">${escapeHtml(gapLabel)}</text>`
          );
        }
      }
    }
  });

  // 2. Horizontal swimlane baseline tracks
  lanes.forEach((lane) => {
    const y = laneY[lane.id];
    const op = isLaneActive(lane.id) ? 1 : 0.22;
    svgParts.push(
      `<line x1="0" y1="${y}" x2="${svgWidth}" y2="${y}" stroke="var(--border-subtle)" stroke-width="1.5" opacity="${op}" />`
    );
  });

  // 3. Vertical Host -> Slice ownership connectors
  if (showSlices) {
    const lowestY = lanes.length > 1 ? laneY[lanes[lanes.length - 1].id] : laneY.host;
    for (const n of nodes) {
      if (n.scope !== 'host') continue;
      const x = colX(nodeColIndex[n.id]);
      const isLit = selected && (selected.id === n.id || selected.hostBackupId === n.id);
      const vis = laneFilter === 'all' || laneFilter === 'host';
      svgParts.push(
        `<line x1="${x}" y1="${laneY.host + 15}" x2="${x}" y2="${lowestY - 15}" stroke="${isLit ? '#3b82f6' : 'var(--text-muted)'}" stroke-width="${isLit ? 2 : 1.25}" stroke-dasharray="4 3" opacity="${vis ? (isLit ? 0.9 : 0.35) : 0.12}" />`
      );
    }
  }

  // 4. Horizontal incremental chain edges (parentId -> node)
  for (const n of nodes) {
    if (n.scope === 'host' || !n.parentId) continue;
    if (!showSlices && n.hostBackupId) continue;
    let p = nodeById[n.parentId];
    while (p && !showSlices && p.hostBackupId) {
      p = p.parentId ? nodeById[p.parentId] : null;
    }
    if (!p) continue;
    const lid = getLaneId(n);
    if (laneY[lid] === undefined || nodeColIndex[p.id] === undefined || nodeColIndex[n.id] === undefined) continue;
    const x1 = colX(nodeColIndex[p.id]) + 18;
    const x2 = colX(nodeColIndex[n.id]) - 18;
    const y = laneY[lid];
    const isLit = replaySet.has(n.id) && replaySet.has(p.id);
    const laneOk = isLaneActive(lid);
    svgParts.push(
      `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${isLit ? '#3b82f6' : 'var(--text-muted)'}" stroke-width="${isLit ? 2.5 : 1.5}" opacity="${laneOk ? (isLit ? 1 : 0.45) : 0.12}" />`
    );
  }

  // 5. Nodes
  for (const n of nodes) {
    if (!showSlices && (n.scope === 'system' || Boolean(n.hostBackupId))) continue;
    const lid = getLaneId(n);
    if (laneY[lid] === undefined || nodeColIndex[n.id] === undefined) continue;
    const x = colX(nodeColIndex[n.id]);
    const y = laneY[lid];
    const isSelected = selected && selected.id === n.id;
    const isInReplay = replaySet.has(n.id);
    const laneOk = isLaneActive(lid);
    const op = laneOk ? (isInReplay ? 1 : 0.48) : 0.14;
    const safeId = escapeHtml(n.id);
    const sLabel = shortLabelById[n.id] || n.kind.toUpperCase();
    const totalBytes = formatBackupBytes((n.dbCompressedBytes || 0) + (n.filesTotalBytes || 0));
    const tooltip = `${n.id} (${n.kind.toUpperCase()}${n.timeline ? ` · tl${n.timeline}` : ''}) — ${totalBytes}`;

    let shape = '';
    if (n.scope === 'host') {
      shape =
        `<rect x="${x - 24}" y="${y - 14}" width="48" height="28" rx="6" fill="#2563eb" stroke="${isSelected ? 'var(--text-heading, #fff)' : 'transparent'}" stroke-width="${isSelected ? 2.2 : 0}" />` +
        `<text x="${x}" y="${y + 4}" text-anchor="middle" fill="#ffffff" font-size="11.5" font-weight="700">${escapeHtml(sLabel)}</text>`;
    } else if (n.hostBackupId) {
      const sliceText = n.kind === 'base' ? 'BASE' : `Δ${n.deltaCount || ''}`;
      shape =
        `<circle cx="${x}" cy="${y}" r="15" fill="var(--bg-card)" stroke="${isInReplay ? '#3b82f6' : 'var(--text-muted)'}" stroke-width="${isSelected ? 2.5 : 1.5}" stroke-dasharray="3 2" />` +
        `<text x="${x}" y="${y + 3.5}" text-anchor="middle" fill="var(--text-heading, var(--text-main))" font-size="10" font-weight="600">${escapeHtml(sliceText)}</text>`;
    } else {
      const fill = n.kind === 'base' ? '#10b981' : '#8b5cf6';
      const subText = n.kind === 'base' ? 'BASE' : `Δ${n.deltaCount || ''}`;
      shape =
        `<circle cx="${x}" cy="${y}" r="17" fill="${fill}" stroke="${isSelected ? 'var(--text-heading, #fff)' : 'var(--bg-card)'}" stroke-width="${isSelected ? 2.5 : 2}" />` +
        `<text x="${x}" y="${y + 4}" text-anchor="middle" fill="#ffffff" font-size="11" font-weight="700">${escapeHtml(sLabel)}</text>` +
        `<text x="${x}" y="${y + 28}" text-anchor="middle" fill="var(--text-muted)" font-size="10">${escapeHtml(subText)}</text>`;
    }

    const pinDot = n.pinned
      ? `<circle cx="${x + 15}" cy="${y - 13}" r="4.5" fill="#f59e0b" stroke="var(--bg-card)" stroke-width="1.5"><title>Pinned</title></circle>`
      : '';
    const forkPill = forkedNodeIds.has(n.id)
      ? `<rect x="${x - 14}" y="${y - 29}" width="28" height="13" rx="6" fill="rgba(245,158,11,0.18)" stroke="#f59e0b" stroke-width="1" />` +
        `<text x="${x}" y="${y - 19.5}" text-anchor="middle" fill="#f59e0b" font-size="9" font-weight="700">tl${n.timeline}</text>`
      : '';

    svgParts.push(
      `<g style="cursor:pointer;" opacity="${op}" onclick="selectBackupTopologyNode('${safeId}')">` +
        `<title>${escapeHtml(tooltip)}</title>` +
        shape +
        pinDot +
        forkPill +
      `</g>`
    );
  }

  // 6. Sticky left lane labels aligned with SVG rows
  const leftRailHtml = `
    <div style="width:154px; flex-shrink:0; border-right:1px solid var(--border-subtle); background:var(--bg-card);">
      <div style="height:${topHeaderHeight}px; display:flex; align-items:center; padding:0 12px; font-size:11px; font-weight:600; color:var(--text-muted); border-bottom:1px solid var(--border-subtle);">
        LANES (${lanes.length})
      </div>
      ${lanes.map((lane) => {
        const active = isLaneActive(lane.id);
        const badge =
          lane.kind === 'host'
            ? '<span class="badge badge-primary" style="font-size:9px; padding:1px 5px;">GLOBAL</span>'
            : lane.kind === 'system'
              ? '<span class="badge badge-secondary" style="font-size:9px; padding:1px 5px;">SYS</span>'
              : '';
        return `
          <div style="height:${rowHeight}px; display:flex; align-items:center; justify-content:space-between; gap:6px; padding:0 10px; opacity:${active ? 1 : 0.35}; border-bottom:1px solid transparent;">
            <span style="font-size:12px; font-weight:${lane.kind === 'host' ? '700' : '600'}; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(lane.label)}">${escapeHtml(lane.label)}</span>
            ${badge}
          </div>
        `;
      }).join('')}
    </div>
  `;

  // 7. Interactive Inspector card for the selected node
  let inspectorHtml = '';
  if (selected) {
    const selBytes = formatBackupBytes((selected.dbCompressedBytes || 0) + (selected.filesTotalBytes || 0));
    const selScopeLabel =
      selected.scope === 'host'
        ? `Host Backup (${selected.tenantCount ?? 0} tenants)`
        : selected.hostBackupId
          ? `Internal Host Slice (owned by ${selected.hostBackupId})`
          : `Tenant Backup (${selected.tenant || 'default'})`;
    const replayNames = (selected.replayIds || [selected.id]).map((rid) => {
      const rn = nodeById[rid];
      const lbl = shortLabelById[rid] || rid;
      const tag = rn ? (rn.scope === 'host' ? 'HOST' : rn.kind === 'base' ? 'BASE' : `Δ${rn.deltaCount || ''}`) : '';
      return tag ? `${lbl} (${tag})` : lbl;
    });
    const deleteNote = selected.hostBackupId
      ? `Managed automatically by Host Backup <code>${escapeHtml(selected.hostBackupId)}</code> (direct deletion blocked with 409).`
      : selected.dependentCount > 0
        ? `Deleting will auto-compact <strong>${selected.dependentCount}</strong> dependent snapshot${selected.dependentCount === 1 ? '' : 's'} first — 0 broken backups.`
        : 'Leaf snapshot — deleting requires no compaction.';

    const primarySource = (selected.sources && selected.sources[0]) || 'local';
    let actionsHtml = '';
    if (selected.scope === 'host') {
      actionsHtml = `
        <button type="button" class="btn btn-secondary btn-sm" title="Copy CLI restore command (stop the server first before running)" onclick="handleCopyHostRestoreCli('${escapeHtml(selected.id)}', '${escapeHtml(primarySource)}')">Copy CLI Restore Command</button>
        <button type="button" class="btn btn-danger btn-sm" onclick="handleDeleteBackupAction('host', '${escapeHtml(selected.id)}', '${escapeHtml(primarySource)}', ${Boolean(selected.pinned)})">Delete Host Backup</button>
      `;
    } else if (!selected.hostBackupId && selected.scope === 'tenant') {
      actionsHtml = `
        <button type="button" class="btn btn-secondary btn-sm" onclick="if(typeof selectApp==='function'){ selectApp('${escapeHtml(selected.tenant || 'default')}').then(()=>selectNav('backups')); }">Open App Backups →</button>
      `;
    } else if (selected.hostBackupId) {
      actionsHtml = `<button type="button" class="btn btn-secondary btn-sm" onclick="selectBackupTopologyNode('${escapeHtml(selected.hostBackupId)}')">Select Parent Host Backup</button>`;
    }

    inspectorHtml = `
      <div style="border:1px solid var(--border-subtle); border-radius:8px; padding:0.85rem 1rem; background:var(--bg-card); display:flex; justify-content:space-between; align-items:flex-start; gap:1rem; flex-wrap:wrap; font-size:12px;">
        <div style="display:flex; flex-direction:column; gap:5px; flex:1 1 360px; min-width:0;">
          <div style="display:flex; align-items:center; gap:0.5rem; flex-wrap:wrap;">
            <code style="font-size:12px; font-weight:700;">${escapeHtml(selected.id)}</code>
            <span class="badge badge-secondary">${escapeHtml(selScopeLabel)}</span>
            ${selected.timeline ? `<span class="badge badge-secondary">tl${selected.timeline}</span>` : ''}
            ${selected.pinned ? '<span class="badge badge-primary">PINNED</span>' : ''}
            <span style="color:var(--text-muted);">${escapeHtml(selBytes)} · ${Number(selected.totalRecords || 0)} records · ${escapeHtml((selected.sources || ['local']).join(', '))} · ${escapeHtml(new Date(selected.createdAt).toLocaleString())}</span>
          </div>
          <div style="color:var(--text-muted);">
            <strong style="color:var(--text-heading);">Restore replays:</strong> ${escapeHtml(replayNames.join(' → '))}
          </div>
          <div style="color:var(--text-muted);">
            <strong style="color:var(--text-heading);">If deleted:</strong> ${deleteNote}
          </div>
        </div>
        <div style="display:flex; gap:0.5rem; flex-shrink:0; align-items:center;">${actionsHtml}</div>
      </div>
    `;
  }

  return `
    <div style="display:flex; flex-direction:column; gap:0.85rem;">
      ${controlsHtml}
      <div style="display:flex; flex-wrap:wrap; align-items:center; gap:0.9rem; font-size:11.5px; color:var(--text-muted);">
        <span style="display:inline-flex; align-items:center; gap:5px;"><span style="width:12px; height:12px; border-radius:3px; background:#2563eb; display:inline-block;"></span> Host Backup</span>
        <span style="display:inline-flex; align-items:center; gap:5px;"><span style="width:12px; height:12px; border-radius:50%; background:#10b981; display:inline-block;"></span> Base (L0)</span>
        <span style="display:inline-flex; align-items:center; gap:5px;"><span style="width:12px; height:12px; border-radius:50%; background:#8b5cf6; display:inline-block;"></span> Delta (Δ)</span>
        <span style="display:inline-flex; align-items:center; gap:5px;"><span style="width:12px; height:12px; border-radius:50%; border:1.5px dashed var(--text-muted); display:inline-block;"></span> Internal Host Slice</span>
        <span style="display:inline-flex; align-items:center; gap:5px;"><span style="width:9px; height:9px; border-radius:50%; background:#f59e0b; display:inline-block;"></span> Pinned</span>
        ${topo?.hasOlderHistory ? `<span style="margin-left:auto; color:var(--text-muted);">Showing last ${days}d (${nodes.length} of ${topo.totalNodesUnfiltered} nodes) — click <strong>All</strong> for full history</span>` : `<span style="margin-left:auto;">${orderedCols.length} backup event${orderedCols.length === 1 ? '' : 's'} shown</span>`}
      </div>
      <div style="display:flex; border:1px solid var(--border-subtle); border-radius:8px; overflow:hidden; background:var(--bg-card);">
        ${leftRailHtml}
        <div id="backup-topology-scroll" style="flex:1; overflow-x:auto; overflow-y:hidden;">
          <svg width="${svgWidth}" height="${svgHeight}" viewBox="0 0 ${svgWidth} ${svgHeight}" style="display:block;" role="img" aria-label="Chronological backup topology graph">
            ${svgParts.join('')}
          </svg>
        </div>
      </div>
      ${inspectorHtml}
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
  if (subTab === 'topology') {
    sectionBodyHtml = renderBackupTopologySection();
  } else if (subTab === 'host') {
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
        <button class="btn ${subTab === 'topology' ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="switchHostConfigSubTab('topology')">Topology</button>
        <button class="btn ${subTab === 'schedules' ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="switchHostConfigSubTab('schedules')">Host Schedules</button>
        <button class="btn ${subTab === 'config' ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="switchHostConfigSubTab('config')">Storage &amp; S3 Config</button>
      </div>

      ${renderActiveJobBanner(hostActiveJob, 'Background host backup job')}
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
  window.loadBackupTopology = loadBackupTopology;
  window.setBackupTopologyDays = setBackupTopologyDays;
  window.setBackupTopologyLaneFilter = setBackupTopologyLaneFilter;
  window.toggleBackupTopologySlices = toggleBackupTopologySlices;
  window.selectBackupTopologyNode = selectBackupTopologyNode;
  window.scrollBackupTopologyToLatest = scrollBackupTopologyToLatest;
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
  window.dismissRestoreStatusBanner = dismissRestoreStatusBanner;
  window.handleCopyHostRestoreCli = handleCopyHostRestoreCli;
}
