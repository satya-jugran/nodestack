// Observability Logs Explorer & Live Tail

const cwLogState = {
  page: 1,
  perPage: 50,
  totalItems: 0,
  totalPages: 1,
  category: 'all',
  categories: new Set(),
  stream: 'all',
  levels: new Set(['debug', 'info', 'warn', 'error', 'fatal']),
  range: '24h',
  source: 'hot',
  traceId: '',
  search: '',
  durationOp: 'gte',
  durationMs: '',
  items: [],
  groups: [],
  histogram: [],
  expandedIds: new Set(),
  liveTail: false,
  liveTailPaused: false,
  tailAbortController: null,
};

if (typeof window !== 'undefined') {
  window.cwLogState = cwLogState;
}

function getSelectedLogCategories() {
  if (cwLogState.categories instanceof Set && cwLogState.categories.size > 0) {
    return Array.from(cwLogState.categories).sort();
  }
  if (cwLogState.category && cwLogState.category !== 'all') {
    const parsed = String(cwLogState.category)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (parsed.length > 0) {
      cwLogState.categories = new Set(parsed);
      return Array.from(cwLogState.categories).sort();
    }
  }
  return [];
}

function getAllKnownLogGroups() {
  const knownCategories = [
    'http',
    'auth',
    'functions',
    'flows',
    'queue',
    'cron',
    'webhooks',
    'plugins',
    'system',
    'sdk',
  ];
  const groupNames = new Set(knownCategories);
  for (const g of cwLogState.groups || []) {
    if (g.category) groupNames.add(String(g.category).toLowerCase());
  }
  for (const cat of getSelectedLogCategories()) {
    groupNames.add(cat);
  }
  return Array.from(groupNames).sort();
}

function getLogGroupTriggerMeta(selected) {
  if (!selected || selected.length === 0) {
    return { text: 'All Log Groups', title: 'All Log Groups' };
  }
  const joined = selected.join(', ');
  if (selected.length === 1) {
    return { text: selected[0], title: `Selected: ${joined}` };
  }
  if (selected.length === 2 && joined.length <= 20) {
    return { text: joined, title: `Selected: ${joined}` };
  }
  return { text: `${selected.length} Log Groups`, title: `Selected: ${joined}` };
}

function getMatchingStreamsForSelectedCategories() {
  const selected = getSelectedLogCategories();
  if (selected.length === 0) return [];
  const selectedSet = new Set(selected);
  const streamCounts = new Map();
  for (const g of cwLogState.groups || []) {
    if (!g?.category || !selectedSet.has(String(g.category).toLowerCase())) continue;
    for (const s of g.streams || []) {
      if (!s?.stream) continue;
      streamCounts.set(s.stream, (streamCounts.get(s.stream) || 0) + Number(s.count || 0));
    }
  }
  return Array.from(streamCounts.entries())
    .map(([stream, count]) => ({ stream, count }))
    .sort((a, b) => b.count - a.count);
}

function renderLogGroupOptionsHtml() {
  const selectedSet = new Set(getSelectedLogCategories());
  const isAll = selectedSet.size === 0;
  const countsByCat = new Map();
  let totalCount = 0;
  for (const g of cwLogState.groups || []) {
    if (g?.category) {
      const c = Number(g.count || 0);
      countsByCat.set(String(g.category).toLowerCase(), c);
      totalCount += c;
    }
  }
  const groupNames = getAllKnownLogGroups();

  return `
    <label class="cw-multiselect-option cw-multiselect-all">
      <input type="checkbox" id="cw-group-all-checkbox" ${isAll ? 'checked' : ''} onchange="handleCwGroupResetAll(this)">
      <span class="cw-multiselect-name">All Log Groups</span>
      ${totalCount > 0 ? `<span class="cw-multiselect-count" data-group-count="__all__">${totalCount.toLocaleString()}</span>` : ''}
    </label>
    <hr class="cw-multiselect-sep" aria-hidden="true">
    ${groupNames.map((cat) => {
      const cnt = countsByCat.get(cat) || 0;
      return `
        <label class="cw-multiselect-option">
          <input type="checkbox" class="cw-group-checkbox" value="${escapeHtml(cat)}" ${selectedSet.has(cat) ? 'checked' : ''} onchange="handleCwGroupToggle(this.value, this.checked)">
          <span class="cw-multiselect-name">${escapeHtml(cat)}</span>
          <span class="cw-multiselect-count" data-group-count="${escapeHtml(cat)}">${cnt > 0 ? cnt.toLocaleString() : '0'}</span>
        </label>
      `;
    }).join('')}
  `;
}

function syncStreamOptionsDom() {
  const streamSel = document.getElementById('cw-filter-stream');
  if (!streamSel) return;
  const availableStreams = getMatchingStreamsForSelectedCategories();
  if (cwLogState.stream !== 'all' && !availableStreams.some((s) => s.stream === cwLogState.stream)) {
    cwLogState.stream = 'all';
  }
  const opts = [`<option value="all" ${cwLogState.stream === 'all' ? 'selected' : ''}>All Streams</option>`];
  for (const s of availableStreams) {
    opts.push(`<option value="${escapeHtml(s.stream)}" ${cwLogState.stream === s.stream ? 'selected' : ''}>${escapeHtml(s.stream)} (${s.count})</option>`);
  }
  streamSel.innerHTML = opts.join('');
}

function syncLogGroupMenuDom() {
  const selected = getSelectedLogCategories();
  const selectedSet = new Set(selected);
  const triggerBtn = document.getElementById('cw-filter-category-btn');
  const labelEl = document.getElementById('cw-filter-category-label');
  const meta = getLogGroupTriggerMeta(selected);
  if (labelEl) labelEl.textContent = meta.text;
  if (triggerBtn) triggerBtn.title = meta.title;

  const allCb = document.getElementById('cw-group-all-checkbox');
  if (allCb) allCb.checked = selected.length === 0;

  const cbs = document.querySelectorAll('#cw-filter-category-menu .cw-group-checkbox');
  for (const cb of cbs) {
    cb.checked = selectedSet.has(String(cb.value || '').toLowerCase());
  }
}

function updateLogGroupCountsDom() {
  const menu = document.getElementById('cw-filter-category-menu');
  if (!menu) return;

  const countsByCat = new Map();
  let totalCount = 0;
  for (const g of cwLogState.groups || []) {
    if (g?.category) {
      const c = Number(g.count || 0);
      countsByCat.set(String(g.category).toLowerCase(), c);
      totalCount += c;
    }
  }

  // If menu is closed or not actively focused, safe to re-render with any new dynamic groups
  const menuHasFocus = typeof document !== 'undefined' && menu.contains(document.activeElement);
  if (menu.hidden || !menuHasFocus) {
    menu.innerHTML = renderLogGroupOptionsHtml();
    return;
  }

  const badges = menu.querySelectorAll('[data-group-count]');
  for (const badge of badges) {
    const key = badge.getAttribute('data-group-count');
    if (key === '__all__') {
      if (totalCount > 0) badge.textContent = totalCount.toLocaleString();
      continue;
    }
    const cnt = countsByCat.get(key) || 0;
    badge.textContent = cnt > 0 ? cnt.toLocaleString() : '0';
  }
}

function openCwGroupMenu() {
  const btn = document.getElementById('cw-filter-category-btn');
  const menu = document.getElementById('cw-filter-category-menu');
  if (!btn || !menu) return;
  menu.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
}

function closeCwGroupMenu(restoreFocus = false) {
  const btn = document.getElementById('cw-filter-category-btn');
  const menu = document.getElementById('cw-filter-category-menu');
  if (menu) menu.hidden = true;
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && typeof btn.focus === 'function') {
      btn.focus();
    }
  }
}

function toggleCwGroupMenu(event) {
  if (event && typeof event.stopPropagation === 'function') {
    event.stopPropagation();
  }
  const menu = document.getElementById('cw-filter-category-menu');
  if (!menu) return;
  if (menu.hidden) {
    openCwGroupMenu();
  } else {
    closeCwGroupMenu(false);
  }
}

function handleCwGroupKeydown(event) {
  const menu = document.getElementById('cw-filter-category-menu');
  const btn = document.getElementById('cw-filter-category-btn');
  if (!menu || !btn) return;

  const isTrigger = event.target === btn || (typeof btn.contains === 'function' && btn.contains(event.target));
  if (isTrigger) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openCwGroupMenu();
      const firstCb = menu.querySelector('input[type="checkbox"]');
      if (firstCb && typeof firstCb.focus === 'function') firstCb.focus();
    } else if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault();
      closeCwGroupMenu(true);
    }
    return;
  }

  if (event.key === 'Escape') {
    event.preventDefault();
    closeCwGroupMenu(true);
    return;
  }

  const checkboxes = Array.from(menu.querySelectorAll('input[type="checkbox"]'));
  if (checkboxes.length === 0) return;
  const idx = checkboxes.indexOf(event.target);

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    let nextIdx = 0;
    if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = checkboxes.length - 1;
    else if (event.key === 'ArrowDown') nextIdx = idx < 0 ? 0 : (idx + 1) % checkboxes.length;
    else if (event.key === 'ArrowUp') nextIdx = idx < 0 ? checkboxes.length - 1 : (idx - 1 + checkboxes.length) % checkboxes.length;
    checkboxes[nextIdx].focus();
  } else if (event.key === 'Enter' && idx >= 0) {
    event.preventDefault();
    const cb = checkboxes[idx];
    cb.checked = !cb.checked;
    if (cb.id === 'cw-group-all-checkbox') {
      handleCwGroupResetAll(cb);
    } else {
      handleCwGroupToggle(cb.value, cb.checked);
    }
  }
}

function handleCwGroupResetAll(checkbox) {
  if (!(cwLogState.categories instanceof Set)) {
    cwLogState.categories = new Set();
  }
  cwLogState.categories.clear();
  cwLogState.category = 'all';
  if (checkbox) checkbox.checked = true;
  cwLogState.stream = 'all';
  cwLogState.page = 1;

  syncLogGroupMenuDom();
  syncStreamOptionsDom();

  if (cwLogState.liveTail) {
    restartLiveTail();
  } else {
    loadLogs();
  }
}

function handleCwGroupToggle(category, isChecked) {
  const normalized = String(category || '').trim().toLowerCase();
  if (!normalized) return;
  if (!(cwLogState.categories instanceof Set)) {
    cwLogState.categories = new Set(getSelectedLogCategories());
  }

  if (isChecked) {
    cwLogState.categories.add(normalized);
  } else {
    cwLogState.categories.delete(normalized);
  }

  const selected = Array.from(cwLogState.categories).sort();
  cwLogState.category = selected.length > 0 ? selected.join(',') : 'all';
  cwLogState.page = 1;

  syncLogGroupMenuDom();
  syncStreamOptionsDom();

  if (cwLogState.liveTail) {
    restartLiveTail();
  } else {
    loadLogs();
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && !window.__cwGroupOutsideClickBound) {
  window.__cwGroupOutsideClickBound = true;
  document.addEventListener('click', (event) => {
    const wrapper = document.getElementById('cw-filter-category');
    const menu = document.getElementById('cw-filter-category-menu');
    if (!wrapper || !menu || menu.hidden) return;
    if (!wrapper.contains(event.target)) {
      closeCwGroupMenu(false);
    }
  });
}

function getRangeBounds(range) {
  const now = Date.now();
  const map = {
    '15m': 15 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  };
  if (!map[range]) return {};
  return {
    from: new Date(now - map[range]).toISOString(),
    to: new Date(now).toISOString(),
  };
}

function buildLogsQueryParams(includePaging = true) {
  const params = new URLSearchParams();
  if (includePaging) {
    params.set('page', String(cwLogState.page));
    params.set('perPage', String(cwLogState.perPage));
  }
  const selectedCats = getSelectedLogCategories();
  if (selectedCats.length > 0) {
    params.set('category', selectedCats.join(','));
  }
  if (cwLogState.stream && cwLogState.stream !== 'all') {
    params.set('stream', cwLogState.stream);
  }
  if (cwLogState.levels.size > 0 && cwLogState.levels.size < 5) {
    params.set('level', Array.from(cwLogState.levels).join(','));
  }
  if (cwLogState.traceId) {
    params.set('traceId', cwLogState.traceId);
  }
  if (cwLogState.search && cwLogState.search.trim()) {
    params.set('search', cwLogState.search.trim());
  }
  if (cwLogState.source && cwLogState.source !== 'hot') {
    params.set('source', cwLogState.source);
  }
  if (cwLogState.durationMs !== '' && cwLogState.durationMs !== null && cwLogState.durationMs !== undefined) {
    const dur = Number(cwLogState.durationMs);
    if (Number.isFinite(dur) && dur >= 0) {
      params.set('durationOp', cwLogState.durationOp || 'gte');
      params.set('durationMs', String(dur));
    }
  }
  const bounds = getRangeBounds(cwLogState.range);
  if (bounds.from) params.set('from', bounds.from);
  if (bounds.to) params.set('to', bounds.to);
  return params;
}

function renderLogsExplorerShell() {
  const selectedCats = getSelectedLogCategories();
  const groupMeta = getLogGroupTriggerMeta(selectedCats);
  const availableStreams = getMatchingStreamsForSelectedCategories();

  return `
    <div class="cw-container">
      <div class="cw-toolbar">
        <div class="cw-filter-group">
          <span class="cw-filter-label">Group</span>
          <div class="cw-multiselect" id="cw-filter-category" onkeydown="handleCwGroupKeydown(event)">
            <button type="button" class="form-input cw-multiselect-trigger" id="cw-filter-category-btn" aria-haspopup="true" aria-expanded="false" aria-controls="cw-filter-category-menu" title="${escapeHtml(groupMeta.title)}" onclick="toggleCwGroupMenu(event)">
              <span class="cw-multiselect-trigger-text" id="cw-filter-category-label">${escapeHtml(groupMeta.text)}</span>
              <svg class="cw-multiselect-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <div class="cw-multiselect-menu" id="cw-filter-category-menu" role="group" aria-label="Log Groups" hidden>
              ${renderLogGroupOptionsHtml()}
            </div>
          </div>
        </div>

        <div class="cw-filter-group">
          <span class="cw-filter-label">Stream</span>
          <select class="form-input" id="cw-filter-stream" style="padding:4px 8px; font-size:12px; width:auto; max-width:170px;" onchange="handleCwFilterChange()">
            <option value="all" ${cwLogState.stream === 'all' ? 'selected' : ''}>All Streams</option>
            ${availableStreams.map((s) => `<option value="${escapeHtml(s.stream)}" ${cwLogState.stream === s.stream ? 'selected' : ''}>${escapeHtml(s.stream)} (${s.count})</option>`).join('')}
          </select>
        </div>

        <div class="cw-filter-group">
          <span class="cw-filter-label">Range</span>
          <select class="form-input" id="cw-filter-range" style="padding:4px 8px; font-size:12px; width:auto;" onchange="handleCwFilterChange()">
            <option value="15m" ${cwLogState.range === '15m' ? 'selected' : ''}>Last 15m</option>
            <option value="1h" ${cwLogState.range === '1h' ? 'selected' : ''}>Last 1h</option>
            <option value="24h" ${cwLogState.range === '24h' ? 'selected' : ''}>Last 24h</option>
            <option value="7d" ${cwLogState.range === '7d' ? 'selected' : ''}>Last 7d</option>
            <option value="30d" ${cwLogState.range === '30d' ? 'selected' : ''}>Last 30d</option>
            <option value="all" ${cwLogState.range === 'all' ? 'selected' : ''}>All Time</option>
          </select>
        </div>

        <div class="cw-filter-group">
          <span class="cw-filter-label">Tier</span>
          <select class="form-input" id="cw-filter-source" style="padding:4px 8px; font-size:12px; width:auto;" onchange="handleCwFilterChange()">
            <option value="hot" ${cwLogState.source === 'hot' ? 'selected' : ''}>Hot Logs</option>
            <option value="archive" ${cwLogState.source === 'archive' ? 'selected' : ''}>Archive Only</option>
            <option value="both" ${cwLogState.source === 'both' ? 'selected' : ''}>Hot + Archive</option>
          </select>
        </div>

        <div class="cw-filter-group">
          <span class="cw-filter-label">Duration</span>
          <div class="cw-duration-filter">
            <select class="form-input cw-duration-op" id="cw-filter-duration-op" aria-label="Duration operator" onchange="handleCwFilterChange()">
              <option value="gt" ${cwLogState.durationOp === 'gt' ? 'selected' : ''}>&gt;</option>
              <option value="gte" ${cwLogState.durationOp === 'gte' ? 'selected' : ''}>&gt;=</option>
              <option value="lt" ${cwLogState.durationOp === 'lt' ? 'selected' : ''}>&lt;</option>
              <option value="lte" ${cwLogState.durationOp === 'lte' ? 'selected' : ''}>&lt;=</option>
              <option value="eq" ${cwLogState.durationOp === 'eq' ? 'selected' : ''}>=</option>
              <option value="neq" ${cwLogState.durationOp === 'neq' ? 'selected' : ''}>!=</option>
            </select>
            <input type="number" min="0" step="any" class="form-input cw-duration-input" id="cw-filter-duration-ms" aria-label="Duration in milliseconds" placeholder="ms" value="${escapeHtml(cwLogState.durationMs)}" onchange="handleCwFilterChange()" onkeydown="if(event.key==='Enter')handleCwFilterChange()">
          </div>
        </div>

        <div class="cw-level-pills">
          ${['debug', 'info', 'warn', 'error', 'fatal'].map((lvl) => `
            <button type="button" class="cw-level-pill ${cwLogState.levels.has(lvl) ? 'active' : ''}" data-level="${lvl}" onclick="toggleCwLevel(this.getAttribute('data-level'))">${lvl.toUpperCase()}</button>
          `).join('')}
        </div>

        <div style="display:flex; align-items:center; gap:6px; margin-left:auto; flex-wrap:wrap;">
          <input type="text" class="form-input" id="cw-filter-search" style="padding:4px 10px; font-size:12px; min-width:200px;" placeholder="Search message, traceId, URL, JSON..." value="${escapeHtml(cwLogState.search)}" onkeydown="if(event.key==='Enter')handleCwFilterChange()">
          <button type="button" class="btn btn-secondary btn-sm" onclick="handleCwFilterChange()">Query</button>
          <button type="button" class="btn ${cwLogState.liveTail ? 'btn-primary' : 'btn-secondary'} btn-sm cw-live-pill" id="cw-live-tail-btn" onclick="toggleLiveTail()">
            <span class="cw-live-dot ${cwLogState.liveTail && !cwLogState.liveTailPaused ? 'active' : ''}" id="cw-live-dot"></span>
            <span>${cwLogState.liveTail ? 'Stop Live Tail' : 'Live Tail'}</span>
          </button>
        </div>
      </div>

      ${cwLogState.traceId ? `
        <div class="cw-trace-banner">
          <span>Correlating trace: <code style="font-weight:700;">${escapeHtml(cwLogState.traceId)}</code></span>
          <button type="button" class="btn btn-secondary btn-sm" onclick="clearCwTraceFilter()">Clear Trace Filter</button>
        </div>
      ` : ''}

      <div class="cw-histogram-card">
        <div class="cw-histogram-header">
          <div>
            <span>Log Volume Timeline</span>
            <span class="cw-histogram-meta" id="cw-histogram-interval"></span>
          </div>
          <span id="cw-histogram-summary">-- events</span>
        </div>
        <div class="cw-histogram-bars" id="cw-histogram-bars">
          <div style="width:100%; text-align:center; font-size:11px; color:var(--text-muted); align-self:center;">Loading timeline...</div>
        </div>
        <div class="cw-histogram-axis" id="cw-histogram-axis">
          <span>--</span>
          <span>--</span>
          <span>--</span>
        </div>
      </div>

      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th style="width:155px;">Timestamp</th>
              <th style="width:80px;">Level</th>
              <th style="width:110px;">Group</th>
              <th style="width:140px;">Stream</th>
              <th>Message / Event</th>
              <th style="width:90px;">Duration</th>
              <th style="width:115px;">Trace</th>
            </tr>
          </thead>
          <tbody id="logs-body">
            <tr><td colspan="7" style="text-align:center;padding:2rem;">Loading logs...</td></tr>
          </tbody>
        </table>
      </div>

      <div class="pagination-footer" id="cw-logs-pagination" style="display:flex; align-items:center; justify-content:space-between;">
        <div style="font-size:12px; color:var(--text-muted);" id="cw-logs-page-info">--</div>
        <div style="display:flex; align-items:center; gap:8px;">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-cw-prev" onclick="changeCwLogsPage(-1)">Previous</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-cw-next" onclick="changeCwLogsPage(1)">Next</button>
        </div>
      </div>
    </div>
  `;
}

function handleCwFilterChange() {
  const streamEl = document.getElementById('cw-filter-stream');
  const rangeEl = document.getElementById('cw-filter-range');
  const srcEl = document.getElementById('cw-filter-source');
  const durOpEl = document.getElementById('cw-filter-duration-op');
  const durMsEl = document.getElementById('cw-filter-duration-ms');
  const searchEl = document.getElementById('cw-filter-search');

  if (streamEl) {
    cwLogState.stream = streamEl.value;
  }
  if (rangeEl) cwLogState.range = rangeEl.value;
  if (srcEl) cwLogState.source = srcEl.value;
  if (durOpEl) cwLogState.durationOp = durOpEl.value;
  if (durMsEl) cwLogState.durationMs = durMsEl.value.trim();
  if (searchEl) cwLogState.search = searchEl.value;

  cwLogState.page = 1;
  if (cwLogState.liveTail) {
    restartLiveTail();
  } else {
    loadLogs();
  }
}

function toggleCwLevel(level) {
  if (cwLogState.levels.has(level)) {
    if (cwLogState.levels.size === 1) return; // keep at least one selected
    cwLogState.levels.delete(level);
  } else {
    cwLogState.levels.add(level);
  }
  cwLogState.page = 1;
  const pill = document.querySelector(`.cw-level-pill[data-level="${level}"]`);
  if (pill) {
    pill.classList.toggle('active', cwLogState.levels.has(level));
  }
  if (cwLogState.liveTail) {
    restartLiveTail();
  } else {
    loadLogs();
  }
}

function filterByTrace(traceId) {
  if (!traceId) return;
  cwLogState.traceId = traceId;
  cwLogState.page = 1;
  if (typeof renderLogsView === 'function') {
    renderLogsView();
  }
  loadLogs();
}

function clearCwTraceFilter() {
  cwLogState.traceId = '';
  cwLogState.page = 1;
  if (typeof renderLogsView === 'function') {
    renderLogsView();
  }
  loadLogs();
}

function changeCwLogsPage(delta) {
  const next = cwLogState.page + delta;
  if (next >= 1 && next <= cwLogState.totalPages) {
    cwLogState.page = next;
    loadLogs();
  }
}

function toggleCwRowDetail(id) {
  if (cwLogState.expandedIds.has(id)) {
    cwLogState.expandedIds.delete(id);
  } else {
    cwLogState.expandedIds.add(id);
  }
  renderLogsTableRows();
}

function formatDurationCompact(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const sec = ms / 1000;
  if (sec < 60) return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
  const min = sec / 60;
  if (min < 60) return Number.isInteger(min) ? `${min}m` : `${min.toFixed(1)}m`;
  const hr = min / 60;
  if (hr < 24) return Number.isInteger(hr) ? `${hr}h` : `${hr.toFixed(1)}h`;
  const days = hr / 24;
  return Number.isInteger(days) ? `${days}d` : `${days.toFixed(1)}d`;
}

function formatAxisTick(iso, spanMs) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  if (spanMs > 48 * 3600 * 1000) {
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: spanMs <= 20 * 60 * 1000 ? '2-digit' : undefined });
}

function renderHistogram() {
  const container = document.getElementById('cw-histogram-bars');
  const summaryEl = document.getElementById('cw-histogram-summary');
  const intervalEl = document.getElementById('cw-histogram-interval');
  const axisEl = document.getElementById('cw-histogram-axis');
  if (!container) return;

  const buckets = cwLogState.histogram || [];
  if (buckets.length === 0) {
    container.innerHTML = '<div style="width:100%; text-align:center; font-size:11px; color:var(--text-muted); align-self:center;">No histogram data in selected range</div>';
    if (summaryEl) summaryEl.textContent = '0 events';
    if (intervalEl) intervalEl.textContent = '';
    if (axisEl) axisEl.innerHTML = '<span>--</span><span>--</span><span>--</span>';
    return;
  }

  let intervalMs = 0;
  if (buckets.length >= 2) {
    intervalMs = Math.max(0, Date.parse(buckets[1].timestamp) - Date.parse(buckets[0].timestamp));
  }
  const spanMs = intervalMs * buckets.length;

  if (intervalEl) {
    const spanTxt = formatDurationCompact(spanMs);
    const barTxt = formatDurationCompact(intervalMs);
    intervalEl.textContent = spanTxt && barTxt ? `· ${spanTxt} span · ${barTxt} / bar` : '';
  }

  if (axisEl) {
    const startIso = buckets[0].timestamp;
    const midIso = buckets[Math.floor(buckets.length / 2)].timestamp;
    const endIso = intervalMs > 0
      ? new Date(Date.parse(buckets[buckets.length - 1].timestamp) + intervalMs).toISOString()
      : buckets[buckets.length - 1].timestamp;
    axisEl.innerHTML = `
      <span>${escapeHtml(formatAxisTick(startIso, spanMs))}</span>
      <span>${escapeHtml(formatAxisTick(midIso, spanMs))}</span>
      <span>${escapeHtml(formatAxisTick(endIso, spanMs))}</span>
    `;
  }

  let maxTotal = 1;
  let totalAll = 0;
  for (const b of buckets) {
    const t = Number(b.total || 0);
    totalAll += t;
    if (t > maxTotal) maxTotal = t;
  }
  if (summaryEl) summaryEl.textContent = `${totalAll.toLocaleString()} events`;

  container.innerHTML = buckets.map((b) => {
    const errCount = Number(b.error || 0) + Number(b.fatal || 0);
    const warnCount = Number(b.warn || 0);
    const infoCount = Number(b.info || 0);
    const debugCount = Number(b.debug || 0);
    const total = Number(b.total || 0);
    const pct = (v) => (v > 0 ? Math.max(4, Math.round((v / maxTotal) * 48)) : 0);
    const startLocal = formatAxisTick(b.timestamp, spanMs);
    const endLocal = intervalMs > 0 ? formatAxisTick(new Date(Date.parse(b.timestamp) + intervalMs).toISOString(), spanMs) : startLocal;
    const title = `${startLocal} – ${endLocal} — Total: ${total} (Err: ${errCount}, Warn: ${warnCount}, Info: ${infoCount}, Debug: ${debugCount})`;

    return `
      <div class="cw-hist-col" title="${escapeHtml(title)}">
        ${errCount > 0 ? `<div class="cw-hist-seg err" style="height:${pct(errCount)}px;"></div>` : ''}
        ${warnCount > 0 ? `<div class="cw-hist-seg warn" style="height:${pct(warnCount)}px;"></div>` : ''}
        ${infoCount > 0 ? `<div class="cw-hist-seg info" style="height:${pct(infoCount)}px;"></div>` : ''}
        ${debugCount > 0 ? `<div class="cw-hist-seg debug" style="height:${pct(debugCount)}px;"></div>` : ''}
      </div>
    `;
  }).join('');
}

function renderLogsTableRows() {
  const tb = document.getElementById('logs-body');
  if (!tb) return;

  const items = cwLogState.items || [];
  if (items.length === 0) {
    tb.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:2rem;color:var(--text-muted);">No log events matched your filters.</td></tr>';
    return;
  }

  tb.innerHTML = items.map((log) => {
    const lvl = (log.level || 'info').toLowerCase();
    const cat = log.category || 'http';
    const stream = log.stream || cat;
    const msg = log.message || (log.method && log.url ? `${log.method} ${log.url} (${log.status})` : '(empty)');
    const durText = Number(log.duration || 0) > 0 ? `${Number(log.duration).toFixed(1)}ms` : '—';
    const trace = log.traceId || '';
    const isExpanded = cwLogState.expandedIds.has(log.id);
    const sourceBadge = log.source === 'archive' ? '<span class="cw-source-tag archive">ARCHIVE</span>' : '';

    let statusPill = '';
    if (log.status && Number(log.status) > 0) {
      let sc = 'badge-status-200';
      if (log.status >= 500) sc = 'badge-status-500';
      else if (log.status >= 400) sc = 'badge-status-400';
      statusPill = `<span class="badge ${sc}" style="font-size:10px; margin-right:6px;">${escapeHtml(log.status)}</span>`;
    }

    const rowHtml = `
      <tr class="cw-log-row" data-log-id="${escapeHtml(log.id)}" onclick="toggleCwRowDetail(this.getAttribute('data-log-id'))">
        <td style="color:var(--text-muted); font-size:11.5px; white-space:nowrap;" title="${escapeHtml(log.created)}">
          ${new Date(log.created).toLocaleString()}
          ${sourceBadge}
        </td>
        <td><span class="cw-badge-level cw-badge-${escapeHtml(lvl)}">${escapeHtml(lvl)}</span></td>
        <td><span class="badge badge-post" style="font-size:10px;">${escapeHtml(cat)}</span></td>
        <td style="font-family:var(--font-mono, monospace); font-size:11px; max-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(stream)}">${escapeHtml(stream)}</td>
        <td>
          <div style="display:flex; align-items:center; gap:4px; overflow:hidden;">
            ${statusPill}
            <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:460px; font-size:12.5px;" title="${escapeHtml(msg)}">${escapeHtml(msg)}</span>
          </div>
        </td>
        <td style="font-family:var(--font-mono, monospace); font-size:11.5px;">${durText}</td>
        <td>
          ${trace
            ? `<button type="button" class="id-pill" style="cursor:pointer; border:none;" data-trace-id="${escapeHtml(trace)}" onclick="event.stopPropagation(); filterByTrace(this.getAttribute('data-trace-id'))" title="Filter by trace ${escapeHtml(trace)}">${escapeHtml(trace.slice(0, 12))}</button>`
            : '<span style="color:var(--text-muted); font-size:11px;">—</span>'}
        </td>
      </tr>
    `;

    if (!isExpanded) return rowHtml;

    const detailJson = JSON.stringify(
      {
        id: log.id,
        category: log.category,
        stream: log.stream,
        level: log.level,
        message: log.message || undefined,
        traceId: log.traceId,
        requestId: log.requestId,
        appSlug: log.appSlug,
        method: log.method || undefined,
        url: log.url || undefined,
        status: log.status || undefined,
        durationMs: log.duration || undefined,
        ip: log.ip,
        authId: log.authId,
        authCollection: log.authCollection,
        userAgent: log.userAgent,
        data: log.data,
        created: log.created,
        source: log.source || 'hot',
        archivedAt: log.archivedAt || undefined,
      },
      null,
      2
    );

    const detailHtml = `
      <tr class="cw-log-detail-row">
        <td colspan="7">
          <div class="cw-detail-grid">
            <div class="cw-detail-kv"><strong>ID:</strong><code>${escapeHtml(log.id)}</code></div>
            <div class="cw-detail-kv"><strong>IP:</strong>${escapeHtml(log.ip || '—')}</div>
            <div class="cw-detail-kv"><strong>Actor:</strong>${escapeHtml(log.authId ? `${log.authCollection || 'user'}:${log.authId}` : '—')}</div>
            <div class="cw-detail-kv"><strong>Trace ID:</strong>${escapeHtml(log.traceId || '—')}</div>
          </div>
          <pre class="cw-json-pre">${escapeHtml(detailJson)}</pre>
          <div style="display:flex; gap:8px; margin-top:8px;">
            ${trace ? `<button type="button" class="btn btn-secondary btn-sm" data-trace-id="${escapeHtml(trace)}" onclick="filterByTrace(this.getAttribute('data-trace-id'))">Correlate Trace</button>` : ''}
            <button type="button" class="btn btn-secondary btn-sm" data-json="${escapeHtml(detailJson)}" onclick="copyToClipboard(this.getAttribute('data-json'), this)">Copy JSON</button>
          </div>
        </td>
      </tr>
    `;

    return rowHtml + detailHtml;
  }).join('');
}

async function loadLogs() {
  try {
    const queryParams = buildLogsQueryParams(true);
    const groupParams = new URLSearchParams();
    const bounds = getRangeBounds(cwLogState.range);
    if (bounds.from) groupParams.set('from', bounds.from);
    if (bounds.to) groupParams.set('to', bounds.to);
    if (cwLogState.source !== 'hot') groupParams.set('source', cwLogState.source);

    const histParams = buildLogsQueryParams(false);
    histParams.set('buckets', '24');

    const [res, groupsRes, histRes] = await Promise.all([
      api('/api/logs?' + queryParams.toString()),
      api('/api/logs/groups?' + groupParams.toString()).catch(() => ({ groups: [] })),
      api('/api/logs/histogram?' + histParams.toString()).catch(() => ({ buckets: [] })),
    ]);

    if (cwLogState.liveTail) return;

    cwLogState.items = res?.items || [];
    cwLogState.totalItems = Number(res?.totalItems || cwLogState.items.length || 0);
    cwLogState.totalPages = Math.max(1, Number(res?.totalPages || 1));
    cwLogState.groups = groupsRes?.groups || [];
    cwLogState.histogram = histRes?.buckets || [];

    updateLogGroupCountsDom();
    syncStreamOptionsDom();

    const pageInfo = document.getElementById('cw-logs-page-info');
    const btnPrev = document.getElementById('btn-cw-prev');
    const btnNext = document.getElementById('btn-cw-next');
    if (pageInfo) {
      pageInfo.textContent = `Showing page ${res?.page || cwLogState.page} of ${cwLogState.totalPages} (${cwLogState.totalItems.toLocaleString()} total events)`;
    }
    if (btnPrev) btnPrev.disabled = (res?.page || cwLogState.page) <= 1;
    if (btnNext) btnNext.disabled = (res?.page || cwLogState.page) >= cwLogState.totalPages;

    renderHistogram();
    renderLogsTableRows();
  } catch (e) {
    if (typeof toast === 'function') toast(e.message, 'error');
  }
}

function stopLiveTail() {
  if (cwLogState.tailAbortController) {
    try {
      cwLogState.tailAbortController.abort();
    } catch {}
    cwLogState.tailAbortController = null;
  }
  cwLogState.liveTail = false;
  cwLogState.liveTailPaused = false;
  const btn = document.getElementById('cw-live-tail-btn');
  const dot = document.getElementById('cw-live-dot');
  if (btn) {
    btn.classList.remove('btn-primary');
    btn.classList.add('btn-secondary');
    btn.querySelector('span:last-child').textContent = 'Live Tail';
  }
  if (dot) dot.classList.remove('active');
}

function handleLiveTailSseFrame(rawEvent) {
  let eventType = 'message';
  const dataLines = [];
  for (const line of rawEvent.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventType = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (eventType === 'log' && dataLines.length > 0 && !cwLogState.liveTailPaused) {
    try {
      const entry = JSON.parse(dataLines.join('\n'));
      cwLogState.items = [entry, ...(cwLogState.items || [])].slice(0, 200);
      renderLogsTableRows();
    } catch {}
  }
}

function startLiveTail() {
  stopLiveTail();
  if (typeof fetch !== 'function' || typeof AbortController === 'undefined') {
    if (typeof toast === 'function') toast('Streaming fetch is not supported in this browser', 'error');
    return;
  }

  const params = new URLSearchParams();
  const selectedCats = getSelectedLogCategories();
  if (selectedCats.length > 0) params.set('category', selectedCats.join(','));
  if (cwLogState.stream && cwLogState.stream !== 'all') params.set('stream', cwLogState.stream);
  if (cwLogState.levels.size > 0 && cwLogState.levels.size < 5) {
    params.set('level', Array.from(cwLogState.levels).join(','));
  }
  if (cwLogState.traceId) params.set('traceId', cwLogState.traceId);
  if (cwLogState.search && cwLogState.search.trim()) params.set('search', cwLogState.search.trim());
  if (cwLogState.durationMs !== '' && cwLogState.durationMs !== null && cwLogState.durationMs !== undefined) {
    const dur = Number(cwLogState.durationMs);
    if (Number.isFinite(dur) && dur >= 0) {
      params.set('durationOp', cwLogState.durationOp || 'gte');
      params.set('durationMs', String(dur));
    }
  }

  const activeSlug = typeof state !== 'undefined' ? state.activeApp?.slug : '';
  const appPrefix = activeSlug && activeSlug !== 'default'
    ? `/api/apps/${encodeURIComponent(activeSlug)}`
    : '/api';
  const query = params.toString();
  const tailUrl = query ? `${appPrefix}/logs/tail?${query}` : `${appPrefix}/logs/tail`;

  const headers = { Accept: 'text/event-stream' };
  if (typeof state !== 'undefined' && state.token) {
    headers['Authorization'] = `Bearer ${state.token}`;
  }
  if (activeSlug) {
    headers['x-nodestack-app'] = activeSlug;
  }

  const controller = new AbortController();
  cwLogState.tailAbortController = controller;
  cwLogState.liveTail = true;
  cwLogState.liveTailPaused = false;

  const btn = document.getElementById('cw-live-tail-btn');
  const dot = document.getElementById('cw-live-dot');
  if (btn) {
    btn.classList.remove('btn-secondary');
    btn.classList.add('btn-primary');
    btn.querySelector('span:last-child').textContent = 'Stop Live Tail';
  }
  if (dot) dot.classList.add('active');

  (async () => {
    try {
      const res = await fetch(tailUrl, { headers, signal: controller.signal });
      if (cwLogState.tailAbortController !== controller) return;
      if (!res.ok || !res.body || typeof res.body.getReader !== 'function') {
        throw new Error(`Live tail failed with status ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;
      const decodeChunk = (chunk) => {
        if (typeof chunk === 'string') return chunk;
        if (!chunk) return '';
        if (decoder) return decoder.decode(chunk, { stream: true });
        let out = '';
        for (let i = 0; i < chunk.length; i++) {
          out += String.fromCharCode(chunk[i]);
        }
        return out;
      };
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done || cwLogState.tailAbortController !== controller) break;
        buffer += decodeChunk(value).replace(/\r\n/g, '\n');
        let sepIdx;
        while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
          const rawEvent = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          handleLiveTailSseFrame(rawEvent);
        }
      }
      if (buffer.trim() && cwLogState.tailAbortController === controller) {
        handleLiveTailSseFrame(buffer.replace(/\r\n/g, '\n'));
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (cwLogState.tailAbortController === controller) {
        stopLiveTail();
        if (typeof toast === 'function') toast(err?.message || 'Live tail disconnected', 'error');
      }
    }
  })();
}

function restartLiveTail() {
  if (cwLogState.liveTail) {
    startLiveTail();
  }
}

function toggleLiveTail() {
  if (cwLogState.liveTail) {
    stopLiveTail();
  } else {
    startLiveTail();
  }
}

async function openLogRetentionModal() {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;

  try {
    const [stats, policiesRes] = await Promise.all([
      api('/api/logs/stats'),
      api('/api/logs/policies'),
    ]);
    const policies = policiesRes?.policies || [];

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="cw-retention-backdrop" onclick="if(event.target.id==='cw-retention-backdrop')closeLogRetentionModal()">
        <div class="modal" style="max-width:860px; width:94vw;">
          <div class="modal-header">
            <h3 style="margin:0;">Log Retention, Archiving & Storage Health</h3>
            <button type="button" class="btn btn-secondary btn-sm" onclick="closeLogRetentionModal()">✕</button>
          </div>
          <div class="modal-body" style="max-height:74vh; overflow-y:auto;">
            <div class="cw-stats-grid">
              <div class="cw-stat-card">
                <div class="cw-stat-label">Hot Logs (_logs)</div>
                <div class="cw-stat-value">${Number(stats.hotCount || 0).toLocaleString()}</div>
              </div>
              <div class="cw-stat-card">
                <div class="cw-stat-label">Archive Logs</div>
                <div class="cw-stat-value">${Number(stats.archiveCount || 0).toLocaleString()}</div>
              </div>
              <div class="cw-stat-card">
                <div class="cw-stat-label">Memory Buffer</div>
                <div class="cw-stat-value">${Number(stats.bufferSize || 0)} / ${Number(stats.hardBufferLimit || 5000)}</div>
              </div>
              <div class="cw-stat-card">
                <div class="cw-stat-label">Shed / Truncated</div>
                <div class="cw-stat-value">${Number(stats.droppedCount || 0)} / ${Number(stats.truncatedCount || 0)}</div>
              </div>
            </div>

            <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:0.65rem;">
              <span style="font-size:12px; color:var(--text-muted);">
                Last sweep: ${stats.lastSweepAt ? new Date(stats.lastSweepAt).toLocaleString() : 'Not run yet'}
              </span>
              <button type="button" class="btn btn-primary btn-sm" onclick="triggerLogArchiveSweep()">Run Archive &amp; Prune Now</button>
            </div>

            <div class="table-container">
              <table>
                <thead>
                  <tr>
                    <th>Category</th>
                    <th>Min Level</th>
                    <th>Hot (Days)</th>
                    <th>Archive</th>
                    <th>Archive (Days)</th>
                    <th>Cold .ndjson.gz</th>
                    <th>Sample</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  ${policies.map((p) => `
                    <tr data-policy-cat="${escapeHtml(p.category)}">
                      <td><strong>${escapeHtml(p.category === '*' ? '* (Default)' : p.category)}</strong></td>
                      <td>
                        <select class="form-input cw-pol-minlevel" style="padding:3px 6px; font-size:12px;">
                          ${['debug', 'info', 'warn', 'error', 'fatal'].map((l) => `<option value="${l}" ${p.minLevel === l ? 'selected' : ''}>${l}</option>`).join('')}
                        </select>
                      </td>
                      <td><input type="number" min="0" class="form-input cw-pol-hotdays" style="width:70px; padding:3px 6px; font-size:12px;" value="${p.hotRetentionDays}"></td>
                      <td><input type="checkbox" class="cw-pol-archenabled" ${p.archiveEnabled ? 'checked' : ''}></td>
                      <td><input type="number" min="0" class="form-input cw-pol-archdays" style="width:70px; padding:3px 6px; font-size:12px;" value="${p.archiveRetentionDays}"></td>
                      <td><input type="checkbox" class="cw-pol-coldexport" ${p.coldExportEnabled ? 'checked' : ''}></td>
                      <td><input type="number" min="0" max="1" step="0.1" class="form-input cw-pol-sample" style="width:65px; padding:3px 6px; font-size:12px;" value="${p.sampleRate}"></td>
                      <td><button type="button" class="btn btn-secondary btn-sm" data-policy-cat="${escapeHtml(p.category)}" onclick="saveCwRetentionPolicy(this.getAttribute('data-policy-cat'), this)">Save</button></td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    `;
  } catch (err) {
    if (typeof toast === 'function') toast(err.message, 'error');
  }
}

function closeLogRetentionModal() {
  const bd = document.getElementById('cw-retention-backdrop');
  if (bd) bd.remove();
}

async function saveCwRetentionPolicy(category, btnEl) {
  const row = (btnEl && typeof btnEl.closest === 'function')
    ? btnEl.closest('tr')
    : Array.from(document.querySelectorAll('tr[data-policy-cat]')).find((r) => r.getAttribute('data-policy-cat') === category);
  if (!row) return;

  try {
    await api('/api/logs/policies', {
      method: 'PUT',
      body: {
        category,
        minLevel: row.querySelector('.cw-pol-minlevel')?.value,
        hotRetentionDays: Number(row.querySelector('.cw-pol-hotdays')?.value || 7),
        archiveEnabled: Boolean(row.querySelector('.cw-pol-archenabled')?.checked),
        archiveRetentionDays: Number(row.querySelector('.cw-pol-archdays')?.value || 30),
        coldExportEnabled: Boolean(row.querySelector('.cw-pol-coldexport')?.checked),
        sampleRate: Number(row.querySelector('.cw-pol-sample')?.value ?? 1),
      },
    });
    if (typeof toast === 'function') toast(`Saved retention policy for '${category}'`, 'success');
  } catch (err) {
    if (typeof toast === 'function') toast(err.message, 'error');
  }
}

async function triggerLogArchiveSweep() {
  try {
    const res = await api('/api/logs/archive', { method: 'POST' });
    if (typeof toast === 'function') {
      toast(`Sweep complete: archived ${res.archivedCount || 0}, purged hot ${res.purgedHotCount || 0}, purged archive ${res.purgedArchiveCount || 0}`, 'success');
    }
    await openLogRetentionModal();
    await loadLogs();
  } catch (err) {
    if (typeof toast === 'function') toast(err.message, 'error');
  }
}

async function clearLogs() {
  const confirmed = typeof showConfirmDialog === 'function'
    ? await showConfirmDialog({
        title: 'Clear All Logs',
        message: 'Are you sure you want to clear all hot and archived logs?',
        warning: 'This action cannot be undone. All stored logs in the selected scope will be permanently deleted.',
        warningType: 'danger',
        confirmText: 'Clear All Logs',
        cancelText: 'Cancel',
        variant: 'danger',
        icon: '⚠️',
      })
    : confirm('Clear all logs?');
  if (!confirmed) return;
  try {
    await api('/api/logs?target=both', { method: 'DELETE' });
    if (typeof toast === 'function') toast('Logs cleared', 'success');
    loadLogs();
  } catch (e) {
    if (typeof toast === 'function') toast(e.message, 'error');
  }
}

if (typeof window !== 'undefined') {
  window.renderLogsExplorerShell = renderLogsExplorerShell;
  window.loadLogs = loadLogs;
  window.clearLogs = clearLogs;
  window.handleCwFilterChange = handleCwFilterChange;
  window.toggleCwLevel = toggleCwLevel;
  window.filterByTrace = filterByTrace;
  window.clearCwTraceFilter = clearCwTraceFilter;
  window.changeCwLogsPage = changeCwLogsPage;
  window.toggleCwRowDetail = toggleCwRowDetail;
  window.toggleLiveTail = toggleLiveTail;
  window.startLiveTail = startLiveTail;
  window.stopLiveTail = stopLiveTail;
  window.openLogRetentionModal = openLogRetentionModal;
  window.closeLogRetentionModal = closeLogRetentionModal;
  window.saveCwRetentionPolicy = saveCwRetentionPolicy;
  window.triggerLogArchiveSweep = triggerLogArchiveSweep;
  window.toggleCwGroupMenu = toggleCwGroupMenu;
  window.openCwGroupMenu = openCwGroupMenu;
  window.closeCwGroupMenu = closeCwGroupMenu;
  window.handleCwGroupKeydown = handleCwGroupKeydown;
  window.handleCwGroupToggle = handleCwGroupToggle;
  window.handleCwGroupResetAll = handleCwGroupResetAll;
  window.getSelectedLogCategories = getSelectedLogCategories;
}
