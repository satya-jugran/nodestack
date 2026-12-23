import { describe, it, expect, vi } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import { JSDOM } from 'jsdom';
import { AdminUIBundler } from '../src/gateway/admin/AdminUIBundler';
import { AdminUIService } from '../src/gateway/admin/AdminUIService';

describe('AdminUIBundler', () => {
  const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');

  it('should bundle modular CSS and JS into index.html shell', () => {
    const bundled = AdminUIBundler.bundle(uiDir);

    expect(bundled).toBeDefined();
    expect(bundled.length).toBeGreaterThan(10000);

    // Should include DOCTYPE and HTML head
    expect(bundled).toContain('<!DOCTYPE html>');
    expect(bundled).toContain('<title>NodeStack — Admin Dashboard</title>');

    // External link and script tags should be replaced with inlined tags
    expect(bundled).not.toContain('<link rel="stylesheet" href="./css/main.css">');
    expect(bundled).not.toContain('<script src="./js/app.js"></script>');

    // Should contain inlined styles
    expect(bundled).toContain('<style>');
    expect(bundled).toContain(':root {');
    expect(bundled).toContain('.rules-container');

    // Should contain inlined JavaScript modules
    expect(bundled).toContain('<script>');
    expect(bundled).toContain('const state =');
    expect(bundled).toContain('function renderAccessRulesSection');
    expect(bundled).toContain('function renderSchemaView');
    expect(bundled).toContain('function openNewRecordModal');
    expect(bundled).toContain('function renderHomeView');

    // Records Data Grid Usability enhancements
    expect(bundled).toContain('id="drawer-root"');
    expect(bundled).toContain('function updatePaginationControls');
    expect(bundled).toContain('function changeRecordsPage');
    expect(bundled).toContain('function changeRecordsPerPage');
    expect(bundled).toContain('function goToRecordsPage');
    expect(bundled).toContain('function buildSearchFilter');
    expect(bundled).toContain('function handleSearchFieldChange');
    expect(bundled).toContain('function toggleSort');
    expect(bundled).toContain('function openRecordDrawer');
    expect(bundled).toContain('function closeRecordDrawer');
    expect(bundled).toContain('function renderDrawerContent');
    expect(bundled).toContain('function handleHeaderSort');
    expect(bundled).toContain('function handleRecordRowClick');
    expect(bundled).toContain('function handleDrawerCopyId');
    expect(bundled).toContain('function handleDrawerCopyJsonField');
    expect(bundled).toContain('FilterCodec');
    expect(bundled).toContain('function encodeFilterString');
    expect(bundled).toContain('function decodeFilterString');
    expect(bundled).toContain('search-bar-composite');
    expect(bundled).toContain('pagination-footer');
    expect(bundled).toContain('th-sortable');
    expect(bundled).toContain('th-sort-btn');
    expect(bundled).toContain('aria-sort');
    expect(bundled).toContain('record-drawer');
    expect(bundled).toContain('role="dialog"');
    expect(bundled).toContain('aria-modal="true"');
    expect(bundled).toContain('aria-labelledby="record-drawer-title"');
    expect(bundled).toContain('id="drawer-close-btn"');
    expect(bundled).toContain('function handleRecordRowKeyDown');
    expect(bundled).toContain('function handleDrawerKeyDown');
    expect(bundled).toContain('function focusDrawerOnOpen');

    // Audit Trail & Change History enhancements
    expect(bundled).toContain('audit-subtabs-bar');
    expect(bundled).toContain('Data Audit Trail');
    expect(bundled).toContain('audit-timeline');
    expect(bundled).toContain('function handleToggleDrawerHistory');
    expect(bundled).toContain('function renderAuditLogsContentShell');
    expect(bundled).toContain('function loadAuditLogs');
    expect(bundled).toContain('function loadLogsSubTab');
    expect(bundled).toContain('btn-drawer-history');

    // Navigation, Spatial Awareness & Wayfinding enhancements
    expect(bundled).toContain('id="sidebar-collection-filter"');
    expect(bundled).toContain('id="collection-filter-input"');
    expect(bundled).toContain('group-user-collections');
    expect(bundled).toContain('group-system-tables');
    expect(bundled).toContain('function handleCollectionFilterInput');
    expect(bundled).toContain('function toggleCollectionSection');
    expect(bundled).toContain('id="breadcrumb-nav"');
    expect(bundled).toContain('id="breadcrumb-trail"');
    expect(bundled).toContain('function updateBreadcrumbs');
    expect(bundled).toContain('id="command-palette-root"');
    expect(bundled).toContain('function openCommandPalette');
    expect(bundled).toContain('function toggleCommandPalette');
    expect(bundled).toContain('function filterCommandPaletteItems');

    // Form & Modal Micro-Interactions enhancements
    expect(bundled).toContain('function handleToggleChange');
    expect(bundled).toContain('function validateJsonField');
    expect(bundled).toContain('function formatJsonField');
    expect(bundled).toContain('function formatForDatetimeLocal');
    expect(bundled).toContain('function focusFirstModalField');
    expect(bundled).toContain('function submitActiveModal');
    expect(bundled).toContain('function handleModalKeyDown');
    expect(bundled).toContain('toggle-switch');
    expect(bundled).toContain('toggle-checkbox');
    expect(bundled).toContain('toggle-slider');
    expect(bundled).toContain('btn-format-json');
    expect(bundled).toContain('json-syntax-error');
    expect(bundled).toContain('input-invalid');

    // Multi-Application Management & 1-Click Delete App
    expect(bundled).toContain('function promptDeleteApp');
    expect(bundled).toContain('function closeDeleteAppModal');
    expect(bundled).toContain('function submitDeleteApp');
    expect(bundled).toContain('btn-delete-app');

    // Control-Plane Super-Admins & My Account UI (admins.js)
    expect(bundled).not.toContain('<script src="./js/admins.js"></script>');
    expect(bundled).toContain('function loadSuperAdmins');
    expect(bundled).toContain('function renderSuperAdminsView');
    expect(bundled).toContain('function openCreateSuperAdminModal');
    expect(bundled).toContain('function openEditSuperAdminModal');
    expect(bundled).toContain('function openMyAccountModal');
    expect(bundled).toContain('btn-header-manage-admins');
    expect(bundled).toContain('btn-header-my-account');
    expect(bundled).not.toContain('class="modal-overlay"');
  });

  it('should return empty string if directory or index.html is missing', () => {
    const nonExistentDir = path.resolve(__dirname, 'non_existent_dir_12345');
    const bundled = AdminUIBundler.bundle(nonExistentDir);
    expect(bundled).toBe('');
  });
});

describe('AdminUIService', () => {
  it('should serve bundled HTML with getHtml()', () => {
    const service = new AdminUIService();
    const html = service.getHtml();

    expect(html).toBeDefined();
    expect(html).toContain('NodeStack — Admin Dashboard');
    expect(html).toContain('const state =');
    expect(html).toContain('Row-Level Security');
    expect(html).toContain('Access Policies');
  });

  it('should include in-context Plugin Tester Drawer in bundled HTML', () => {
    const service = new AdminUIService();
    const html = service.getHtml();

    expect(html).toBeDefined();
    expect(html).toContain('openPluginTesterDrawer');
    expect(html).toContain('plugin-drawer');
    expect(html).toContain('Test Plugin');
  });
});

describe('Records Data Grid DOM Interactions & Accessibility (Browser/DOM Environment)', () => {
  function createAdminUIDOM(options: {
    collection?: any;
    records?: any[];
    total?: number;
    page?: number;
    perPage?: number;
  } = {}) {
    const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
    const bundledHtml = AdminUIBundler.bundle(uiDir);

    const dom = new JSDOM(bundledHtml, {
      url: 'http://localhost:8090/_/',
      runScripts: 'dangerously',
      beforeParse(window: any) {
        window.fetch = vi.fn().mockImplementation(async (url: string) => {
          if (url.includes('/api/admins/has-admins')) {
            return { ok: true, json: async () => ({ hasAdmins: true }) };
          }
          return { ok: true, json: async () => ({ items: [], totalItems: 0 }) };
        });
      },
    });

    const win = dom.window as any;
    const doc = win.document;

    // Mock API caller to prevent real HTTP calls during DOM tests
    win.api = vi.fn().mockImplementation(async () => ({
      items: [],
      totalItems: 0,
      totalPages: 1,
    }));

    const col = options.collection || {
      name: 'articles',
      type: 'base',
      schema: [
        { id: 'f_title', name: 'title', type: 'text' },
        { id: 'f_author', name: 'author', type: 'email' },
        { id: 'f_url', name: 'website', type: 'url' },
        { id: 'f_views', name: 'views', type: 'number' },
      ],
    };

    const records = options.records || [
      { id: 'rec_01', title: 'First Article', author: 'alice@example.com', website: 'https://alice.io', views: 42, created: '2026-01-01T10:00:00.000Z' },
      { id: 'rec_02', title: 'Second Article', author: 'bob@example.com', website: 'https://bob.dev', views: 120, created: '2026-01-02T10:00:00.000Z' },
    ];

    win.state.activeCollection = col;
    win.state.records = records;
    win.state.recordsTotal = options.total ?? records.length;
    win.state.recordsPage = options.page ?? 1;
    win.state.recordsPerPage = options.perPage ?? 25;
    win.state.recordsTotalPages = Math.max(1, Math.ceil(win.state.recordsTotal / win.state.recordsPerPage));

    win.renderRecordsView();
    win.renderRecordsTable();
    win.updatePaginationControls();

    return { dom, win, doc, col, records };
  }

  describe('Multi-Column Search Bar & Active Indicator Interactions', () => {
    it('should change search field on dropdown selection and update state', () => {
      const { win, doc } = createAdminUIDOM();
      const select = doc.getElementById('records-search-field') as HTMLSelectElement;
      expect(select).not.toBeNull();
      expect(select.value).toBe('_all');

      // Select 'author' column
      select.value = 'author';
      select.dispatchEvent(new win.Event('change'));
      expect(win.state.recordsSearchField).toBe('author');
      expect(win.state.recordsPage).toBe(1);
    });

    it('should update search term, display active badge, and clear search upon clicking clear button', () => {
      const { win, doc } = createAdminUIDOM();
      const searchInput = doc.getElementById('records-search') as HTMLInputElement;
      const indicator = doc.getElementById('search-active-indicator') as HTMLElement;
      const clearBtn = doc.getElementById('search-clear-btn') as HTMLElement;

      expect(searchInput).not.toBeNull();
      expect(indicator.style.display).toBe('none');
      expect(clearBtn.style.display).toBe('none');

      // Enter search query
      searchInput.value = 'First';
      searchInput.dispatchEvent(new win.Event('input'));
      expect(win.state.recordsSearchTerm).toBe('First');
      expect(indicator.style.display).toBe('inline-flex');
      expect(indicator.textContent).toContain('Filtering by');
      expect(indicator.textContent).toContain('First');
      expect(clearBtn.style.display).toBe('block');

      // Click clear button
      clearBtn.click();
      expect(win.state.recordsSearchTerm).toBe('');
      expect(searchInput.value).toBe('');
      expect(indicator.style.display).toBe('none');
      expect(clearBtn.style.display).toBe('none');
    });

    it('should build proper multi-column and single-column search filters with escaping', () => {
      const { win } = createAdminUIDOM();
      const col = win.state.activeCollection;

      // Default '_all': joins all searchable fields (title, author, website) with ||
      const allFilter = win.buildSearchFilter("O'Reilly", '_all', col);
      expect(allFilter).toBe("title ~ 'O\\'Reilly' || author ~ 'O\\'Reilly' || website ~ 'O\\'Reilly'");

      // Specific field: searches only that field
      const fieldFilter = win.buildSearchFilter('alice', 'author', col);
      expect(fieldFilter).toBe("author ~ 'alice'");

      // Empty string returns empty filter
      expect(win.buildSearchFilter('', '_all', col)).toBe('');
      expect(win.buildSearchFilter('   ', '_all', col)).toBe('');
    });
  });

  describe('Clickable Column Sorting & Accessibility Attributes', () => {
    it('should render accessible button inside th with initial aria-sort="none"', () => {
      const { doc } = createAdminUIDOM();
      const titleTh = doc.querySelector('th.th-sortable[data-column="title"]') as HTMLElement;
      expect(titleTh).not.toBeNull();
      expect(titleTh.getAttribute('aria-sort')).toBe('none');

      const sortBtn = titleTh.querySelector('button.th-sort-btn') as HTMLElement;
      expect(sortBtn).not.toBeNull();
      expect(sortBtn.getAttribute('type')).toBe('button');
      expect(sortBtn.getAttribute('data-column')).toBe('title');
      expect(sortBtn.getAttribute('aria-label')).toContain('Sort by title');
    });

    it('should toggle sort between ascending and descending on button click and update aria-sort', () => {
      const { win, doc } = createAdminUIDOM();
      const titleBtn = doc.querySelector('button.th-sort-btn[data-column="title"]') as HTMLElement;

      // Click 1: sort ascending
      titleBtn.click();
      expect(win.state.recordsSort).toBe('title');
      expect(win.state.recordsPage).toBe(1);

      win.renderRecordsTable();
      const thAsc = doc.querySelector('th.th-sortable[data-column="title"]') as HTMLElement;
      expect(thAsc.getAttribute('aria-sort')).toBe('ascending');
      expect(thAsc.className).toContain('sort-active');
      expect(thAsc.className).toContain('sort-asc');
      expect(thAsc.querySelector('.sort-icon')?.textContent).toContain('↑');

      // Click 2: sort descending
      const titleBtnAsc = thAsc.querySelector('button.th-sort-btn') as HTMLElement;
      titleBtnAsc.click();
      expect(win.state.recordsSort).toBe('-title');

      win.renderRecordsTable();
      const thDesc = doc.querySelector('th.th-sortable[data-column="title"]') as HTMLElement;
      expect(thDesc.getAttribute('aria-sort')).toBe('descending');
      expect(thDesc.className).toContain('sort-active');
      expect(thDesc.className).toContain('sort-desc');
      expect(thDesc.querySelector('.sort-icon')?.textContent).toContain('↓');
    });
  });

  describe('Pagination Controls, Counter & Clamping', () => {
    it('should render pagination controls with record range and button states', () => {
      const { doc } = createAdminUIDOM({ total: 60, page: 1, perPage: 25 });
      const footer = doc.getElementById('records-pagination') as HTMLElement;
      expect(footer).not.toBeNull();
      expect(footer.textContent).toContain('Showing 1–25 of 60 records');

      const prevBtn = doc.getElementById('btn-page-prev') as HTMLButtonElement;
      const nextBtn = doc.getElementById('btn-page-next') as HTMLButtonElement;
      expect(prevBtn.disabled).toBe(true);
      expect(nextBtn.disabled).toBe(false);
    });

    it('should advance page on Next button click and update bounds', () => {
      const { win, doc } = createAdminUIDOM({ total: 60, page: 1, perPage: 25 });
      const nextBtn = doc.getElementById('btn-page-next') as HTMLButtonElement;
      nextBtn.click();
      expect(win.state.recordsPage).toBe(2);

      // On last page (page 3)
      win.state.recordsPage = 3;
      win.updatePaginationControls();
      const nextBtnLast = doc.getElementById('btn-page-next') as HTMLButtonElement;
      expect(nextBtnLast.disabled).toBe(true);
    });

    it('should change rows per page and reset page to 1', () => {
      const { win, doc } = createAdminUIDOM({ total: 60, page: 2, perPage: 25 });
      const perPageSelect = doc.getElementById('records-per-page') as HTMLSelectElement;
      expect(perPageSelect.value).toBe('25');

      perPageSelect.value = '50';
      perPageSelect.dispatchEvent(new win.Event('change'));
      expect(win.state.recordsPerPage).toBe(50);
      expect(win.state.recordsPage).toBe(1);
    });

    it('should jump to page via input and clamp out-of-range values', () => {
      const { win, doc } = createAdminUIDOM({ total: 60, page: 1, perPage: 25 });
      const jumpInput = doc.getElementById('page-jump-input') as HTMLInputElement;

      // Jump to page 2
      jumpInput.value = '2';
      jumpInput.dispatchEvent(new win.Event('change'));
      expect(win.state.recordsPage).toBe(2);

      // Clamp out-of-range number (total 60 / 25 = 3 pages max)
      jumpInput.value = '999';
      jumpInput.dispatchEvent(new win.Event('change'));
      expect(win.state.recordsPage).toBe(3);

      // Clamp lower bound (< 1)
      jumpInput.value = '0';
      jumpInput.dispatchEvent(new win.Event('change'));
      expect(win.state.recordsPage).toBe(1);
    });
  });

  describe('Slide-Over Record Detail Drawer & A11y Focus Management', () => {
    it('should render table rows with keyboard accessibility attributes', () => {
      const { doc } = createAdminUIDOM();
      const row = doc.querySelector('tr.record-row[data-id="rec_01"]') as HTMLElement;
      expect(row).not.toBeNull();
      expect(row.getAttribute('role')).toBe('button');
      expect(row.getAttribute('tabindex')).toBe('0');
      expect(row.getAttribute('aria-label')).toBe('Record rec_01, press Enter to view details');
      expect(row.getAttribute('onclick')).toBe('handleRecordRowClick(this)');
      expect(row.getAttribute('onkeydown')).toBe('handleRecordRowKeyDown(event, this)');
    });

    it('should open drawer on row click with dialog semantics and close on close button click', () => {
      const { win, doc } = createAdminUIDOM();
      const row = doc.querySelector('tr.record-row[data-id="rec_01"]') as HTMLElement;

      // Click row
      row.click();
      expect(win.state.selectedRecordId).toBe('rec_01');

      // Verify drawer DOM and WAI-ARIA dialog semantics
      const panel = doc.getElementById('record-drawer-panel') as HTMLElement;
      expect(panel).not.toBeNull();
      expect(panel.getAttribute('role')).toBe('dialog');
      expect(panel.getAttribute('aria-modal')).toBe('true');
      expect(panel.getAttribute('aria-labelledby')).toBe('record-drawer-title');
      expect(panel.getAttribute('tabindex')).toBe('-1');

      const backdrop = doc.getElementById('record-drawer-backdrop') as HTMLElement;
      expect(backdrop).not.toBeNull();
      expect(backdrop.getAttribute('aria-hidden')).toBe('true');

      // Verify drawer title and close button
      const title = doc.getElementById('record-drawer-title') as HTMLElement;
      expect(title).not.toBeNull();
      expect(title.textContent).toBe('Record Details');

      const closeBtn = doc.getElementById('drawer-close-btn') as HTMLElement;
      expect(closeBtn).not.toBeNull();
      expect(closeBtn.getAttribute('aria-label')).toBe('Close drawer');

      // Click close button
      closeBtn.click();
      expect(win.state.selectedRecordId).toBeNull();
    });

    it('should open drawer via Enter or Space keydown on row but ignore inner action buttons', () => {
      const { win, doc } = createAdminUIDOM();
      const row = doc.querySelector('tr.record-row[data-id="rec_01"]') as HTMLElement;

      // 1. Enter key opens drawer
      row.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(win.state.selectedRecordId).toBe('rec_01');

      win.closeRecordDrawer();
      expect(win.state.selectedRecordId).toBeNull();

      // 2. Space key opens drawer
      row.dispatchEvent(new win.KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      expect(win.state.selectedRecordId).toBe('rec_01');

      win.closeRecordDrawer();
      expect(win.state.selectedRecordId).toBeNull();

      // 3. Enter key on inner action button (Edit) does NOT open drawer
      const editBtn = row.querySelector('button[title="Edit record"]') as HTMLElement;
      expect(editBtn).not.toBeNull();
      editBtn.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(win.state.selectedRecordId).toBeNull();
    });

    it('should close drawer and open edit modal when Edit Record action button is clicked inside drawer', () => {
      const { win, doc } = createAdminUIDOM();
      const row = doc.querySelector('tr.record-row[data-id="rec_01"]') as HTMLElement;

      // Open drawer
      row.click();
      expect(win.state.selectedRecordId).toBe('rec_01');

      const drawerPanel = doc.getElementById('record-drawer-panel');
      expect(drawerPanel?.classList.contains('open')).toBe(true);

      // Find and click "Edit Record" button inside drawer
      const editBtn = drawerPanel?.querySelector('button[title="Edit this record"]') as HTMLElement;
      expect(editBtn).not.toBeNull();
      editBtn.click();

      // Drawer must be closed
      expect(win.state.selectedRecordId).toBeNull();
      expect(drawerPanel?.classList.contains('open')).toBe(false);

      // Edit modal must be open in modal-root
      const modalRoot = doc.getElementById('modal-root');
      expect(modalRoot?.innerHTML).toContain('Edit Record — rec_01');
    });

    it('should restore focus to triggering row when drawer is closed', () => {
      const { win, doc } = createAdminUIDOM();
      const row = doc.querySelector('tr.record-row[data-id="rec_01"]') as HTMLElement;
      row.focus();
      expect(doc.activeElement).toBe(row);

      // Open drawer
      row.click();
      expect(win.state.selectedRecordId).toBe('rec_01');

      // Close drawer
      win.closeRecordDrawer();
      expect(win.state.selectedRecordId).toBeNull();
      expect(doc.activeElement).toBe(row);
    });

    it('should trap focus within drawer on Tab and Shift+Tab and close on Escape key', () => {
      const { win, doc } = createAdminUIDOM();
      const row = doc.querySelector('tr.record-row[data-id="rec_01"]') as HTMLElement;
      row.click();

      const panel = doc.getElementById('record-drawer-panel') as HTMLElement;
      const closeBtn = doc.getElementById('drawer-close-btn') as HTMLElement;
      expect(panel).not.toBeNull();
      expect(closeBtn).not.toBeNull();

      const focusable = panel.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      expect(focusable.length).toBeGreaterThan(1);
      const firstFocusable = focusable[0] as HTMLElement;
      const lastFocusable = focusable[focusable.length - 1] as HTMLElement;

      // Shift+Tab on first element wraps to last element
      firstFocusable.focus();
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
      expect(doc.activeElement).toBe(lastFocusable);

      // Tab on last element wraps to first element
      lastFocusable.focus();
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: false, bubbles: true }));
      expect(doc.activeElement).toBe(firstFocusable);

      // Escape key closes drawer
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(win.state.selectedRecordId).toBeNull();
    });
  });

});

describe('Schema Designer & Visual Rules Builder (schema.js & rules.js)', () => {
  function createSchemaAndRulesDOM(options: {
    collection?: any;
    collections?: any[];
  } = {}) {
    const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
    const bundledHtml = AdminUIBundler.bundle(uiDir);

    const dom = new JSDOM(bundledHtml, {
      url: 'http://localhost:8090/_/',
      runScripts: 'dangerously',
      beforeParse(window: any) {
        window.fetch = vi.fn().mockImplementation(async () => ({
          ok: true,
          json: async () => ({ items: [], totalItems: 0 }),
        }));
      },
    });

    const win = dom.window as any;
    const doc = win.document;

    const collections = options.collections || [
      { name: 'posts', id: 'col_posts', schema: [] },
      { name: 'users', id: 'col_users', schema: [] },
      { name: 'comments', id: 'col_comments', schema: [] },
    ];

    const col = options.collection || {
      name: 'articles',
      type: 'base',
      schema: [
        { id: 'f_title', name: 'title', type: 'text', required: true, unique: false },
        { id: 'f_views', name: 'views', type: 'number', required: false, unique: false },
        { id: 'f_author', name: 'author', type: 'relation', required: false, unique: false, options: { collectionId: 'col_users' } },
        { id: 'f_status', name: 'status', type: 'select', required: false, unique: false, options: { values: ['draft', 'published'] } },
      ],
      listRule: '',
      viewRule: '',
      createRule: '@request.auth.id != ""',
      updateRule: '@request.auth.id != ""',
      deleteRule: null,
    };

    win.state.collections = collections;
    win.state.activeCollection = col;

    win.renderSchemaView();

    return { dom, win, doc, col, collections };
  }

  describe('Field Type Badges & Targeted Configuration', () => {
    it('should prefix field types with clear iconography in dropdown', () => {
      const { doc } = createSchemaAndRulesDOM();
      const typeSelects = doc.querySelectorAll('.field-type-select');
      expect(typeSelects.length).toBe(4);

      const firstSelect = typeSelects[0] as HTMLSelectElement;
      const optionTexts = Array.from(firstSelect.options).map((opt) => opt.textContent);

      expect(optionTexts).toContain('🔤 text');
      expect(optionTexts).toContain('🔢 number');
      expect(optionTexts).toContain('📧 email');
      expect(optionTexts).toContain('📅 date');
      expect(optionTexts).toContain('📎 file');
      expect(optionTexts).toContain('🔗 relation');
    });

    it('should render field type badges with iconography on each field row', () => {
      const { doc } = createSchemaAndRulesDOM();
      const badges = doc.querySelectorAll('.field-type-badge');
      expect(badges.length).toBe(4);

      expect(badges[0].textContent).toContain('🔤');
      expect(badges[1].textContent).toContain('🔢');
      expect(badges[2].textContent).toContain('🔗');
      expect(badges[3].textContent).toContain('📋');
    });

    it('should show target collection dropdown for relation type with collection ID values and collection name labels', () => {
      const { doc } = createSchemaAndRulesDOM();
      const rows = doc.querySelectorAll('.schema-field-row');

      // Row 2 is relation field ('author') with target collectionId: 'col_users'
      const relationRow = rows[2] as HTMLElement;
      const relationConfig = relationRow.querySelector('.field-relation-config');
      expect(relationConfig).not.toBeNull();
      expect(relationConfig?.textContent).toContain('Relates to:');

      const targetSelect = relationConfig?.querySelector('.field-relation-select') as HTMLSelectElement;
      expect(targetSelect).not.toBeNull();
      expect(targetSelect.value).toBe('col_users');

      // Uses built-in Users (_users) first, then collection ID values and collection name labels
      const optionValues = Array.from(targetSelect.options).map((opt) => opt.value);
      const optionLabels = Array.from(targetSelect.options).map((opt) => opt.textContent);
      expect(optionValues).toEqual(['_users', 'col_posts', 'col_users', 'col_comments']);
      expect(optionLabels).toEqual(['Users (_users)', 'posts', 'users', 'comments']);
      expect(targetSelect.options.length).toBe(4);
    });

    it('should maintain relation resolution when a target collection is renamed', () => {
      const { win, doc } = createSchemaAndRulesDOM();

      // Existing relation field has stable ID 'col_users'
      win.state.activeCollection.schema[2].options.collectionId = 'col_users';

      // Rename target collection 'users' -> 'members' (same stable ID 'col_users')
      win.state.collections = [
        { name: 'posts', id: 'col_posts', schema: [] },
        { name: 'members', id: 'col_users', schema: [] },
        { name: 'comments', id: 'col_comments', schema: [] },
      ];

      win.renderFieldRows(win.state.activeCollection.schema);

      const relationSelect = doc.querySelectorAll('.schema-field-row')[2].querySelector('.field-relation-select') as HTMLSelectElement;
      expect(relationSelect.value).toBe('col_users');

      const selectedOption = relationSelect.options[relationSelect.selectedIndex];
      // Label reflects new name 'members' without breaking ID reference or showing raw ID
      expect(selectedOption.textContent).toBe('members');
      expect(selectedOption.value).toBe('col_users');
    });

    it('should show allowed options configuration for select type', () => {
      const { doc } = createSchemaAndRulesDOM();
      const rows = doc.querySelectorAll('.schema-field-row');

      // Row 3 is select field ('status')
      const selectRow = rows[3] as HTMLElement;
      const selectConfig = selectRow.querySelector('.field-select-config');
      expect(selectConfig).not.toBeNull();
      expect(selectConfig?.textContent).toContain('Options:');

      const optionsInput = selectConfig?.querySelector('.field-select-values-input') as HTMLInputElement;
      expect(optionsInput).not.toBeNull();
      expect(optionsInput.value).toBe('draft, published');
    });

    it('should dynamically reveal target collection dropdown when switching type to relation', () => {
      const { win, doc } = createSchemaAndRulesDOM();
      const rows = doc.querySelectorAll('.schema-field-row');

      // Row 0 is text field ('title') - initially no relation config
      expect(rows[0].querySelector('.field-relation-config')).toBeNull();

      // Switch row 0 to relation
      const typeSelect = rows[0].querySelector('.field-type-select') as HTMLSelectElement;
      typeSelect.value = 'relation';
      typeSelect.dispatchEvent(new win.Event('change'));

      const updatedRows = doc.querySelectorAll('.schema-field-row');
      const relationConfig = updatedRows[0].querySelector('.field-relation-config');
      expect(relationConfig).not.toBeNull();
      expect(relationConfig?.textContent).toContain('Relates to:');

      const relationSelect = relationConfig?.querySelector('.field-relation-select') as HTMLSelectElement;
      expect(relationSelect).not.toBeNull();
      // Should default to a stable collection ID
      expect(relationSelect.value).toBe('col_posts');
    });

    it('should provide reordering handles (⋮⋮ and up/down arrows) to rearrange columns', () => {
      const { win, doc } = createSchemaAndRulesDOM();
      const rows = doc.querySelectorAll('.schema-field-row');

      // Verify drag handle ⋮⋮ and up/down buttons exist on rows
      for (const row of rows) {
        expect(row.querySelector('.field-drag-handle')?.textContent).toContain('⋮⋮');
        expect(row.querySelector('.btn-field-up')).not.toBeNull();
        expect(row.querySelector('.btn-field-down')).not.toBeNull();
      }

      // Initial column order: title (0), views (1), author (2), status (3)
      expect(win.state.activeCollection.schema[0].name).toBe('title');
      expect(win.state.activeCollection.schema[1].name).toBe('views');

      // Click down button on first row (title)
      const firstDownBtn = rows[0].querySelector('.btn-field-down') as HTMLButtonElement;
      firstDownBtn.click();

      // Order should now be: views (0), title (1)
      expect(win.state.activeCollection.schema[0].name).toBe('views');
      expect(win.state.activeCollection.schema[1].name).toBe('title');

      // Click up button on second row (title)
      const secondUpBtn = doc.querySelectorAll('.schema-field-row')[1].querySelector('.btn-field-up') as HTMLButtonElement;
      secondUpBtn.click();

      // Order restored: title (0), views (1)
      expect(win.state.activeCollection.schema[0].name).toBe('title');
      expect(win.state.activeCollection.schema[1].name).toBe('views');
    });

    it('should support drag-and-drop reordering with dataTransfer stub and ignore invalid/no-source drops', () => {
      const { win, doc } = createSchemaAndRulesDOM();

      // DataTransfer stub with event recording
      function createDataTransferStub() {
        const store: Record<string, string> = {};
        return {
          effectAllowed: 'none',
          dropEffect: 'none',
          setData: vi.fn((format: string, val: string) => {
            store[format] = String(val);
          }),
          getData: vi.fn((format: string) => store[format] || ''),
          clearData: vi.fn(() => {
            for (const k of Object.keys(store)) delete store[k];
          }),
        };
      }

      function dispatchDragEvent(target: Element, type: string, dt?: any) {
        const evt = new win.Event(type, { bubbles: true, cancelable: true });
        if (dt !== undefined) {
          Object.defineProperty(evt, 'dataTransfer', {
            value: dt,
            writable: true,
            configurable: true,
          });
        }
        target.dispatchEvent(evt);
        return evt;
      }

      // Initial column order: ['title', 'views', 'author', 'status']
      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual([
        'title',
        'views',
        'author',
        'status',
      ]);

      // 1. Drag start on row 0 (title)
      const rows = doc.querySelectorAll('.schema-field-row');
      const dt1 = createDataTransferStub();
      dispatchDragEvent(rows[0], 'dragstart', dt1);
      expect(dt1.effectAllowed).toBe('move');
      expect(dt1.setData).toHaveBeenCalledWith('text/plain', '0');

      // 2. Drag over row 2 (author)
      const dragOverEvt = dispatchDragEvent(rows[2], 'dragover', dt1);
      expect(dragOverEvt.defaultPrevented).toBe(true);
      expect(dt1.dropEffect).toBe('move');

      // 3. Drop on row 2 (author) -> moves index 0 to index 2
      const dropEvt = dispatchDragEvent(rows[2], 'drop', dt1);
      expect(dropEvt.defaultPrevented).toBe(true);

      // Order should now be: ['views', 'author', 'title', 'status']
      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual([
        'views',
        'author',
        'title',
        'status',
      ]);

      // Verify DOM rows reflect new order
      let updatedRows = doc.querySelectorAll('.schema-field-row');
      expect(
        Array.from(updatedRows).map(
          (r) => (r.querySelector('.field-name-input') as HTMLInputElement).value
        )
      ).toEqual(['views', 'author', 'title', 'status']);

      // 4. Drag & drop carrying payload via dataTransfer directly (without prior in-memory dragstart)
      const dt2 = createDataTransferStub();
      dt2.setData('text/plain', '3'); // 'status' at index 3
      dispatchDragEvent(doc.querySelectorAll('.schema-field-row')[0], 'drop', dt2); // drop on index 0

      // Order should now be: ['status', 'views', 'author', 'title']
      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual([
        'status',
        'views',
        'author',
        'title',
      ]);

      // 5. Drag start followed by dragend cleans up draggedFieldIdx
      const dt3 = createDataTransferStub();
      dispatchDragEvent(doc.querySelectorAll('.schema-field-row')[1], 'dragstart', dt3);
      dispatchDragEvent(doc.querySelectorAll('.schema-field-row')[1], 'dragend');

      // 6. Invalid / No-source drop assertions: schema order must NOT mutate
      const validOrder = ['status', 'views', 'author', 'title'];

      // (a) Empty dataTransfer / no source
      const emptyDt = createDataTransferStub();
      dispatchDragEvent(doc.querySelectorAll('.schema-field-row')[1], 'drop', emptyDt);
      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual(validOrder);

      // (b) Non-numeric / invalid string payload
      const invalidDt = createDataTransferStub();
      invalidDt.setData('text/plain', 'not-a-number');
      dispatchDragEvent(doc.querySelectorAll('.schema-field-row')[2], 'drop', invalidDt);
      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual(validOrder);

      // (c) Dropping onto itself (sourceIdx === targetIdx)
      const sameTargetDt = createDataTransferStub();
      sameTargetDt.setData('text/plain', '1');
      dispatchDragEvent(doc.querySelectorAll('.schema-field-row')[1], 'drop', sameTargetDt);
      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual(validOrder);

      // (d) Out-of-bounds source index
      const outOfBoundsDt = createDataTransferStub();
      outOfBoundsDt.setData('text/plain', '99');
      dispatchDragEvent(doc.querySelectorAll('.schema-field-row')[0], 'drop', outOfBoundsDt);
      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual(validOrder);

      // (e) Event with missing / null dataTransfer
      dispatchDragEvent(doc.querySelectorAll('.schema-field-row')[1], 'drop', undefined);
      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual(validOrder);
    });

    it('should render system table schemas in read-only mode and block mutations', async () => {
      const { win, doc } = createSchemaAndRulesDOM({
        collection: {
          name: '_algolia_sync_queue',
          displayName: '_algolia_sync_queue',
          type: 'base',
          system: true,
          rlsEnabled: false,
          schema: [
            { id: 'f_idx', name: 'indexName', type: 'text', required: true, unique: false },
            { id: 'f_col', name: 'collection', type: 'text', required: true, unique: false },
          ],
        },
      });

      expect(doc.getElementById('system-schema-readonly-banner')).not.toBeNull();
      expect(doc.getElementById('schema-readonly-badge')).not.toBeNull();

      // Display name, collection name, and RLS toggle are disabled
      expect((doc.getElementById('schema-col-display-name') as HTMLInputElement).disabled).toBe(true);
      expect((doc.getElementById('schema-col-name') as HTMLInputElement).disabled).toBe(true);
      expect((doc.getElementById('schema-rls-enabled') as HTMLInputElement).disabled).toBe(true);

      // Save Schema, + Add Field, Delete Collection, reorder handles, and remove buttons are hidden
      const paneText = doc.getElementById('collections-detail-pane')?.textContent || '';
      expect(paneText).not.toContain('Save Schema');
      expect(paneText).not.toContain('+ Add Field');
      expect(paneText).not.toContain('Delete Collection');
      expect(paneText).not.toContain('Manage Policies');
      expect(doc.querySelectorAll('.field-drag-handle').length).toBe(0);
      expect(doc.querySelectorAll('.schema-field-row button[title="Remove field"]').length).toBe(0);

      // All field inputs, selects, and checkboxes are disabled
      const fieldInputs = doc.querySelectorAll('#schema-fields-container input, #schema-fields-container select');
      expect(fieldInputs.length).toBeGreaterThan(0);
      for (const el of fieldInputs) {
        expect((el as HTMLInputElement | HTMLSelectElement).disabled).toBe(true);
      }

      // Programmatic mutation helpers and saveSchemaChanges are no-ops on system collections
      const apiSpy = vi.fn();
      win.api = apiSpy;
      win.addFieldToSchema();
      win.removeField(0);
      win.updateField(0, 'name', 'hacked');
      win.moveField(0, 1);
      await win.saveSchemaChanges();

      expect(win.state.activeCollection.schema.map((f: any) => f.name)).toEqual(['indexName', 'collection']);
      expect(apiSpy).not.toHaveBeenCalled();
    });
  });

  describe('Collection PoLP Row-Level Security Section', () => {
    it('should render RLS toggle and Manage Policies link for collections', () => {
      const { doc, win } = createSchemaAndRulesDOM();
      win.state.activeCollection.rlsEnabled = false;
      win.renderAccessRulesSection(win.state.activeCollection);

      const wrapper = doc.getElementById('access-rules-container-wrapper');
      expect(wrapper?.textContent).toContain('Row-Level Security');
      expect(wrapper?.textContent).toContain('Admin Only');
      expect(wrapper?.textContent).toContain('Manage Policies');

      const rlsToggle = doc.getElementById('schema-rls-enabled') as HTMLInputElement;
      expect(rlsToggle).not.toBeNull();
      expect(rlsToggle.checked).toBe(false);

      // Enable RLS dynamically updates badge
      rlsToggle.checked = true;
      rlsToggle.dispatchEvent(new win.Event('change'));
      expect(win.state.activeCollection.rlsEnabled).toBe(true);
      expect(doc.getElementById('access-rules-container-wrapper')?.textContent).toContain('RLS Enabled');
    });
  });
});

describe('Form & Modal Micro-Interactions (modals.js)', () => {
  const testCollection = {
    name: 'articles',
    type: 'base',
    schema: [
      { id: 'f_title', name: 'title', type: 'text' },
      { id: 'f_published', name: 'published', type: 'bool' },
      { id: 'f_metadata', name: 'metadata', type: 'json' },
      { id: 'f_published_at', name: 'published_at', type: 'date' },
    ],
  };

  const testRecords = [
    {
      id: 'rec_01',
      title: 'First Article',
      published: true,
      metadata: { priority: 1, tags: ['news'] },
      published_at: '2026-10-14T12:00:00.000Z',
      created: '2026-01-01T10:00:00.000Z',
      updated: '2026-01-01T10:00:00.000Z',
    },
    {
      id: 'rec_02',
      title: 'Second Article',
      published: false,
      metadata: null,
      published_at: null,
      created: '2026-01-02T10:00:00.000Z',
      updated: '2026-01-02T10:00:00.000Z',
    },
  ];

  function createModalTestDOM() {
    const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
    const bundledHtml = AdminUIBundler.bundle(uiDir);

    const dom = new JSDOM(bundledHtml, {
      url: 'http://localhost:8090/_/',
      runScripts: 'dangerously',
      beforeParse(window: any) {
        window.fetch = vi.fn().mockImplementation(async () => ({
          ok: true,
          json: async () => ({ items: [], totalItems: 0 }),
        }));
      },
    });

    const win = dom.window as any;
    const doc = win.document;

    win.api = vi.fn().mockImplementation(async () => ({
      items: [],
      totalItems: 0,
      totalPages: 1,
    }));
    win.toast = vi.fn();

    win.state.activeCollection = testCollection;
    win.state.records = [...testRecords];

    return { dom, win, doc };
  }

  describe('Modern Form Controls — Booleans', () => {
    it('should replace dropdown <select> with interactive iOS/macOS toggle switch in create modal', () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      // <select> should NOT exist for boolean field
      const selectEl = doc.getElementById('field-published');
      expect(selectEl).not.toBeNull();
      expect(selectEl?.tagName).toBe('INPUT');
      expect(selectEl?.getAttribute('type')).toBe('checkbox');
      expect(selectEl?.getAttribute('role')).toBe('switch');
      expect(selectEl?.getAttribute('aria-checked')).toBe('false');

      // Toggle switch slider & label
      const switchWrapper = selectEl?.closest('.toggle-switch');
      expect(switchWrapper).not.toBeNull();
      const slider = switchWrapper?.querySelector('.toggle-slider');
      expect(slider).not.toBeNull();
      const label = doc.getElementById('field-published-label');
      expect(label?.textContent).toBe('False');

      // Interactive toggle: change updates state and label
      (selectEl as HTMLInputElement).checked = true;
      selectEl?.dispatchEvent(new win.Event('change'));
      expect(selectEl?.getAttribute('aria-checked')).toBe('true');
      expect(label?.textContent).toBe('True');
    });

    it('should render toggle switch with correct initial state in edit modal', () => {
      const { win, doc } = createModalTestDOM();
      // rec_01 has published: true
      win.editRecord('rec_01');

      const editInput = doc.getElementById('field-edit-published') as HTMLInputElement;
      expect(editInput).not.toBeNull();
      expect(editInput.type).toBe('checkbox');
      expect(editInput.checked).toBe(true);
      expect(editInput.getAttribute('aria-checked')).toBe('true');
      const label = doc.getElementById('field-edit-published-label');
      expect(label?.textContent).toBe('True');

      // Toggle to false
      editInput.checked = false;
      editInput.dispatchEvent(new win.Event('change'));
      expect(editInput.getAttribute('aria-checked')).toBe('false');
      expect(label?.textContent).toBe('False');
    });

    it('should submit boolean values correctly from toggle switch', async () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      const titleInput = doc.getElementById('field-title') as HTMLInputElement;
      titleInput.value = 'New Article';

      const toggle = doc.getElementById('field-published') as HTMLInputElement;
      toggle.checked = true;
      toggle.dispatchEvent(new win.Event('change'));

      await win.submitNewRecord();

      expect(win.api).toHaveBeenCalledWith(
        '/api/collections/articles/records',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"published":true'),
        })
      );
    });
  });

  describe('Modern Form Controls — JSON Editing', () => {
    it('should provide Format / Prettify button and format valid JSON', () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      const textarea = doc.getElementById('field-metadata') as HTMLTextAreaElement;
      expect(textarea).not.toBeNull();

      // Find Format / Prettify button
      const formatBtn = textarea.closest('.json-field-container')?.querySelector('.btn-format-json') as HTMLButtonElement;
      expect(formatBtn).not.toBeNull();
      expect(formatBtn.textContent).toContain('Format / Prettify');

      // Set minified JSON
      textarea.value = '{"title":"Test","count":10,"items":[1,2,3]}';
      formatBtn.click();

      // Should be formatted with 2 spaces
      const expected = JSON.stringify({ title: 'Test', count: 10, items: [1, 2, 3] }, null, 2);
      expect(textarea.value).toBe(expected);
      expect(textarea.classList.contains('input-invalid')).toBe(false);
    });

    it('should perform real-time syntax validation on invalid JSON and highlight with red border', () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      const textarea = doc.getElementById('field-metadata') as HTMLTextAreaElement;
      const errorEl = doc.getElementById('field-metadata-error') as HTMLElement;

      // Type invalid JSON
      textarea.value = '{"broken": json,}';
      textarea.dispatchEvent(new win.Event('input'));

      expect(textarea.classList.contains('input-invalid')).toBe(true);
      expect(errorEl.style.display).not.toBe('none');
      expect(errorEl.textContent).toContain('Invalid JSON');

      // Fix syntax to valid JSON
      textarea.value = '{"fixed": true}';
      textarea.dispatchEvent(new win.Event('input'));

      expect(textarea.classList.contains('input-invalid')).toBe(false);
      expect(errorEl.style.display).toBe('none');
    });

    it('should block modal submission if JSON syntax is invalid', async () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      const textarea = doc.getElementById('field-metadata') as HTMLTextAreaElement;
      textarea.value = '{ invalid json syntax }';

      win.api.mockClear();
      await win.submitNewRecord();

      // API should not be called due to pre-submission validation halt
      expect(win.api).not.toHaveBeenCalled();
      expect(textarea.classList.contains('input-invalid')).toBe(true);
    });
  });

  describe('Modern Form Controls — Dates', () => {
    it('should render <input type="datetime-local"> instead of generic text for date fields', () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      const dateInput = doc.getElementById('field-published_at') as HTMLInputElement;
      expect(dateInput).not.toBeNull();
      expect(dateInput.type).toBe('datetime-local');
      expect(dateInput.type).not.toBe('text');
    });

    it('should populate formatted datetime-local value in edit modal and submit as ISO date', async () => {
      const { win, doc } = createModalTestDOM();
      win.editRecord('rec_01');

      const dateInput = doc.getElementById('field-edit-published_at') as HTMLInputElement;
      expect(dateInput).not.toBeNull();
      expect(dateInput.type).toBe('datetime-local');
      expect(dateInput.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

      // Change datetime
      dateInput.value = '2026-11-20T09:45';
      await win.submitEditRecord('rec_01');

      const expectedIso = new Date('2026-11-20T09:45').toISOString();
      expect(win.api).toHaveBeenCalledWith(
        '/api/collections/articles/records/rec_01',
        expect.objectContaining({
          method: 'PATCH',
        })
      );

      const patchCall = win.api.mock.calls[0];
      const payload = JSON.parse(patchCall[1].body);
      expect(payload.published_at).toBe(expectedIso);
      expect(payload.published_at).not.toBe('2026-11-20T09:45');
      expect(payload.published_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it('should convert datetime-local value to ISO date on create record submission', async () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      const titleInput = doc.getElementById('field-title') as HTMLInputElement;
      titleInput.value = 'New Article';

      const dateInput = doc.getElementById('field-published_at') as HTMLInputElement;
      dateInput.value = '2026-11-20T09:45';

      win.api.mockClear();
      await win.submitNewRecord();

      const expectedIso = new Date('2026-11-20T09:45').toISOString();
      const createCall = win.api.mock.calls[0];
      const payload = JSON.parse(createCall[1].body);
      expect(payload.published_at).toBe(expectedIso);
      expect(payload.published_at).not.toBe('2026-11-20T09:45');
      expect(payload.published_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it('should append empty string for cleared date, json, and number fields when editing record with a file', async () => {
      const fileTestCollection = {
        name: 'documents',
        type: 'base',
        schema: [
          { id: 'f_title', name: 'title', type: 'text' },
          { id: 'f_attachment', name: 'attachment', type: 'file' },
          { id: 'f_published', name: 'published', type: 'bool' },
          { id: 'f_metadata', name: 'metadata', type: 'json' },
          { id: 'f_published_at', name: 'published_at', type: 'date' },
          { id: 'f_view_count', name: 'view_count', type: 'number' },
        ],
      };
      const fileTestRecords = [
        {
          id: 'doc_01',
          title: 'Original Doc',
          attachment: 'doc_01.pdf',
          published: true,
          metadata: { key: 'val' },
          published_at: '2026-10-14T12:00:00.000Z',
          view_count: 42,
          created: '2026-01-01T10:00:00.000Z',
          updated: '2026-01-01T10:00:00.000Z',
        },
      ];

      const { win, doc } = createModalTestDOM();
      win.state.activeCollection = fileTestCollection;
      win.state.records = [...fileTestRecords];

      win.editRecord('doc_01');

      // Provide a new file to trigger multipart/form-data
      const fileInput = doc.getElementById('field-edit-attachment') as HTMLInputElement;
      const fakeFile = new win.File(['sample'], 'sample.pdf', { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { value: [fakeFile], writable: true });

      // Clear date, json, and number
      const dateInput = doc.getElementById('field-edit-published_at') as HTMLInputElement;
      dateInput.value = '';

      const jsonInput = doc.getElementById('field-edit-metadata') as HTMLTextAreaElement;
      jsonInput.value = '   ';

      const numInput = doc.getElementById('field-edit-view_count') as HTMLInputElement;
      numInput.value = '';

      win.api.mockClear();
      await win.submitEditRecord('doc_01');

      expect(win.api).toHaveBeenCalledWith(
        '/api/collections/documents/records/doc_01',
        expect.objectContaining({
          method: 'PATCH',
        })
      );

      const callArgs = win.api.mock.calls[0];
      const formData = callArgs[1].body;
      expect(formData).toBeDefined();
      expect(formData.get('published_at')).toBe('');
      expect(formData.get('metadata')).toBe('');
      expect(formData.get('view_count')).toBe('');
      expect(formData.get('attachment')).toBeTruthy();
      expect((formData.get('attachment') as any).name).toBe('sample.pdf');
    });

    it('should convert non-empty date to ISO string and trim non-empty JSON in multipart edit', async () => {
      const fileTestCollection = {
        name: 'documents',
        type: 'base',
        schema: [
          { id: 'f_title', name: 'title', type: 'text' },
          { id: 'f_attachment', name: 'attachment', type: 'file' },
          { id: 'f_published_at', name: 'published_at', type: 'date' },
          { id: 'f_metadata', name: 'metadata', type: 'json' },
        ],
      };
      const fileTestRecords = [
        {
          id: 'doc_01',
          title: 'Original Doc',
          attachment: 'doc_01.pdf',
          published_at: '2026-10-14T12:00:00.000Z',
          metadata: { key: 'val' },
          created: '2026-01-01T10:00:00.000Z',
          updated: '2026-01-01T10:00:00.000Z',
        },
      ];

      const { win, doc } = createModalTestDOM();
      win.state.activeCollection = fileTestCollection;
      win.state.records = [...fileTestRecords];

      win.editRecord('doc_01');

      const fileInput = doc.getElementById('field-edit-attachment') as HTMLInputElement;
      const fakeFile = new win.Blob(['sample'], { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { value: [fakeFile], writable: true });

      const dateInput = doc.getElementById('field-edit-published_at') as HTMLInputElement;
      dateInput.value = '2026-11-20T09:45';

      const jsonInput = doc.getElementById('field-edit-metadata') as HTMLTextAreaElement;
      jsonInput.value = '  {"valid": true}  ';

      win.api.mockClear();
      await win.submitEditRecord('doc_01');

      const expectedIso = new Date('2026-11-20T09:45').toISOString();
      const callArgs = win.api.mock.calls[0];
      const formData = callArgs[1].body;
      expect(formData.get('published_at')).toBe(expectedIso);
      expect(formData.get('published_at')).not.toBe('2026-11-20T09:45');
      expect(formData.get('published_at')).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(formData.get('metadata')).toBe('{"valid": true}');
    });

    it('should append empty string for empty date, json, and number in multipart create', async () => {
      const fileTestCollection = {
        name: 'documents',
        type: 'base',
        schema: [
          { id: 'f_title', name: 'title', type: 'text' },
          { id: 'f_attachment', name: 'attachment', type: 'file' },
          { id: 'f_metadata', name: 'metadata', type: 'json' },
          { id: 'f_published_at', name: 'published_at', type: 'date' },
          { id: 'f_view_count', name: 'view_count', type: 'number' },
        ],
      };

      const { win, doc } = createModalTestDOM();
      win.state.activeCollection = fileTestCollection;

      win.openNewRecordModal();

      const fileInput = doc.getElementById('field-attachment') as HTMLInputElement;
      const fakeFile = new win.Blob(['sample'], { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { value: [fakeFile], writable: true });

      const titleInput = doc.getElementById('field-title') as HTMLInputElement;
      titleInput.value = 'New Document';

      win.api.mockClear();
      await win.submitNewRecord();

      const callArgs = win.api.mock.calls[0];
      const formData = callArgs[1].body;
      expect(formData.get('published_at')).toBe('');
      expect(formData.get('metadata')).toBe('');
      expect(formData.get('view_count')).toBe('');
    });

    it('should convert non-empty date to ISO string in multipart create', async () => {
      const fileTestCollection = {
        name: 'documents',
        type: 'base',
        schema: [
          { id: 'f_title', name: 'title', type: 'text' },
          { id: 'f_attachment', name: 'attachment', type: 'file' },
          { id: 'f_published_at', name: 'published_at', type: 'date' },
        ],
      };

      const { win, doc } = createModalTestDOM();
      win.state.activeCollection = fileTestCollection;

      win.openNewRecordModal();

      const fileInput = doc.getElementById('field-attachment') as HTMLInputElement;
      const fakeFile = new win.Blob(['sample'], { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { value: [fakeFile], writable: true });

      const titleInput = doc.getElementById('field-title') as HTMLInputElement;
      titleInput.value = 'New Document';

      const dateInput = doc.getElementById('field-published_at') as HTMLInputElement;
      dateInput.value = '2026-11-20T09:45';

      win.api.mockClear();
      await win.submitNewRecord();

      const expectedIso = new Date('2026-11-20T09:45').toISOString();
      const callArgs = win.api.mock.calls[0];
      const formData = callArgs[1].body;
      expect(formData.get('published_at')).toBe(expectedIso);
      expect(formData.get('published_at')).not.toBe('2026-11-20T09:45');
      expect(formData.get('published_at')).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });
  });

  describe('Keyboard Ergonomics', () => {
    it('should close any modal when Escape is pressed', () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      const modalRoot = doc.getElementById('modal-root');
      expect(modalRoot?.innerHTML.trim()).not.toBe('');

      // Dispatch Escape keydown on window
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

      expect(modalRoot?.innerHTML.trim()).toBe('');
    });

    it('should submit form when Ctrl + Enter or Cmd + Enter is pressed', () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      const titleInput = doc.getElementById('field-title') as HTMLInputElement;
      titleInput.value = 'Keyboard Article';

      win.api.mockClear();

      // Dispatch Ctrl + Enter
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      expect(win.api).toHaveBeenCalledWith('/api/collections/articles/records', expect.anything());

      // Open another modal & test Cmd + Enter (metaKey)
      win.openNewRecordModal();
      win.api.mockClear();
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
      expect(win.api).toHaveBeenCalledWith('/api/collections/articles/records', expect.anything());
    });

    it('should autofocus the first editable field whenever a modal opens', () => {
      const { win, doc } = createModalTestDOM();
      win.openNewRecordModal();

      // First editable field is #field-title
      const titleInput = doc.getElementById('field-title');
      expect(doc.activeElement).toBe(titleInput);

      // Open new collection modal -> first field #new-col-name
      win.openNewCollectionModal();
      const colNameInput = doc.getElementById('new-col-name');
      expect(doc.activeElement).toBe(colNameInput);
    });

    it('should NOT trigger arbitrary body action buttons in ambiguous modals like templates gallery when Ctrl/Cmd+Enter is pressed', () => {
      const { win, doc } = createModalTestDOM();
      win.openTemplatesModal();

      const modalRoot = doc.getElementById('modal-root');
      expect(modalRoot?.textContent).toContain('Starter Templates & Recipes');

      const applySpy = vi.fn();
      win.openApplyTemplateConfirmModal = applySpy;

      // Dispatch Ctrl + Enter
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      expect(applySpy).not.toHaveBeenCalled();

      // Dispatch Cmd + Enter
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
      expect(applySpy).not.toHaveBeenCalled();
    });
  });
});

describe('Multi-Application Switcher UI (apps.js)', () => {
  const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');

  it('should switch active application via selectApp without throwing slug ReferenceError', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window;

    win.state.apps = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true },
      { id: 'app_crm', name: 'crm-launchpad', displayName: 'CRM Launchpad', environment: 'development', isDefault: false },
    ];
    win.state.activeApp = win.state.apps[0];

    await win.selectApp('crm-launchpad');
    expect(win.state.activeApp.name).toBe('crm-launchpad');

    const navDocs = win.document.getElementById('nav-docs');
    if (navDocs) {
      expect(navDocs.href).toContain('app=crm-launchpad');
    }
  });

  it('should update sidebar webhook count badge when switching applications via selectApp', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;

    win.state.token = 'test-token';
    win.state.apps = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true },
      { id: 'app_ecommerce', name: 'ecommerce', displayName: 'E-Commerce', environment: 'development', isDefault: false },
    ];
    win.state.activeApp = win.state.apps[0];

    // Mock API calls
    win.api = vi.fn().mockImplementation(async (path: string) => {
      if (path === '/api/webhooks/stats') {
        const appName = win.state.activeApp?.name;
        if (appName === 'default') {
          return { totalWebhooks: 2, activeWebhooks: 2, totalDeliveries: 10, successDeliveries: 10, failedDeliveries: 0, successRate: '100%' };
        } else {
          return { totalWebhooks: 0, activeWebhooks: 0, totalDeliveries: 0, successDeliveries: 0, failedDeliveries: 0, successRate: '100%' };
        }
      }
      if (path === '/api/collections') return [];
      if (path === '/api/plugins') return { navItems: [], catalog: [] };
      return null;
    });

    const badge = win.document.getElementById('sidebar-webhooks-count');
    expect(badge).not.toBeNull();

    // 1. Initial load for default app
    await win.loadWebhookStats();
    expect(badge.textContent).toBe('2');
    expect(badge.style.display).toBe('inline-block');

    // 2. Switch to ecommerce app (0 webhooks)
    await win.selectApp('ecommerce');
    expect(win.state.activeApp.name).toBe('ecommerce');
    expect(badge.textContent).toBe('0');
    expect(badge.style.display).toBe('none');

    // 3. Switch back to default app (2 webhooks)
    await win.selectApp('default');
    expect(win.state.activeApp.name).toBe('default');
    expect(badge.textContent).toBe('2');
    expect(badge.style.display).toBe('inline-block');
  });

  it('should exclude x-nodestack-app header on global bootstrap endpoints like /api/apps', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;

    win.state.token = 'test-token';
    win.state.activeApp = { id: 'app_stale', name: 'stale-deleted-app', displayName: 'Deleted App', environment: 'development' };

    const callHeaders: Record<string, Record<string, string>> = {};
    win.fetch = vi.fn().mockImplementation((url: string, opts: any) => {
      callHeaders[url] = opts && opts.headers ? opts.headers : {};
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ items: [{ id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true }] }),
      });
    });

    // 1. Call global /api/apps endpoint -> resolved to /api/v1/control/tenants without x-nodestack-app
    await win.api('/api/apps');
    expect(callHeaders['/api/v1/control/tenants']?.['Authorization']).toBe('Bearer test-token');
    expect(callHeaders['/api/v1/control/tenants']?.['x-nodestack-app']).toBeUndefined();

    // 2. Call scoped endpoint like /api/collections -> resolved to /api/v1/tenants/stale-deleted-app/datastore/collections
    await win.api('/api/collections');
    expect(callHeaders['/api/v1/tenants/stale-deleted-app/datastore/collections']?.['x-nodestack-app']).toBe('stale-deleted-app');
  });

  it('should recover and reset activeApp to default if active app was deleted or not found', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;

    win.state.token = 'test-token';
    win.state.activeApp = { id: 'app_stale', name: 'stale-deleted-app', displayName: 'Deleted App', environment: 'development' };
    win.localStorage.setItem('nodestack_active_app', JSON.stringify(win.state.activeApp));

    win.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/admins/has-admins')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ hasAdmins: true }),
        });
      }
      if (url.includes('/admins/me')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ admin: { email: 'admin@test.com' } }),
        });
      }
      if (url === '/api/v1/control/tenants') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({
            items: [{ id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true }],
          }),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ error: { code: 'TENANT_NOT_FOUND', message: "Tenant 'stale-deleted-app' not found", statusCode: 404 } }),
      });
    });

    // fetchApps should detect that stale-deleted-app is not in the apps list and reset to default
    await win.fetchApps();
    expect(win.state.activeApp.name).toBe('default');
    expect(JSON.parse(win.localStorage.getItem('nodestack_active_app')).name).toBe('default');
  });

  it('should render delete button for non-default apps in app switcher and open confirmation modal', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;
    const doc = dom.window.document;

    win.state.token = 'test-token';
    win.state.apps = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true },
      { id: 'app_crm', name: 'crm-launchpad', displayName: 'CRM Launchpad', environment: 'development', isDefault: false },
    ];
    win.state.activeApp = win.state.apps[1];

    win.updateAppSwitcherUI();

    const deleteButtons = doc.querySelectorAll('.btn-delete-app');
    expect(deleteButtons.length).toBe(1);
    expect(deleteButtons[0].getAttribute('title')).toContain('CRM Launchpad');
    expect(doc.querySelector('.app-switcher-item-count')).toBeNull();
    expect(doc.getElementById('app-switcher-items')?.textContent).not.toContain('cols');

    // Call promptDeleteApp
    win.promptDeleteApp('crm-launchpad', 'CRM Launchpad');

    const modalRoot = doc.getElementById('modal-root');
    expect(modalRoot?.innerHTML).toContain('Delete Application');
    expect(modalRoot?.innerHTML).toContain('CRM Launchpad');
    expect(modalRoot?.innerHTML).toContain('crm-launchpad');

    const confirmBtn = doc.getElementById('btn-confirm-delete-app');
    expect(confirmBtn).not.toBeNull();
  });

  it('should submit DELETE /api/apps/:slug and reset activeApp to default on successful deletion', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;
    const doc = dom.window.document;

    let deletedUrl = '';
    let deletedMethod = '';

    win.state.token = 'test-token';
    win.state.apps = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true },
      { id: 'app_crm', name: 'crm-launchpad', displayName: 'CRM Launchpad', environment: 'development', isDefault: false },
    ];
    win.state.activeApp = win.state.apps[1];

    win.fetch = vi.fn().mockImplementation((url: string, opts: any) => {
      if (url === '/api/v1/control/tenants/crm-launchpad' && opts?.method === 'DELETE') {
        deletedUrl = url;
        deletedMethod = opts.method;
        return Promise.resolve({
          ok: true,
          status: 204,
          json: () => Promise.resolve({}),
        });
      }
      if (url.includes('/admins/has-admins')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ hasAdmins: true }),
        });
      }
      if (url.includes('/admins/me')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ admin: { email: 'admin@test.com' } }),
        });
      }
      if (url === '/api/v1/control/tenants') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({
            items: [{ id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true }],
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      });
    });

    win.promptDeleteApp('crm-launchpad', 'CRM Launchpad');
    await win.submitDeleteApp('crm-launchpad', 'CRM Launchpad');

    expect(deletedUrl).toBe('/api/v1/control/tenants/crm-launchpad');
    expect(deletedMethod).toBe('DELETE');
    expect(win.state.activeApp.name).toBe('default');

    const modalRoot = doc.getElementById('modal-root');
    expect(modalRoot?.innerHTML).toBe('');
  });

  it('should clear cached logs and reload Observability logs when switching applications via selectApp', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const appHeaderCalls: Array<{ url: string; appHeader: string | null }> = [];
    let appsList: any[] = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true },
      { id: 'app_shop', name: 'shop-mvp', displayName: 'Shop MVP', environment: 'development', isDefault: false },
    ];

    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/logs',
      beforeParse(win: any) {
        win.fetch = vi.fn().mockImplementation((url: string, opts: any) => {
          const headers = opts?.headers || {};
          const appHeader = headers['x-nodestack-app'] || null;
          if (url === '/api/v1/control/tenants') {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ items: appsList }),
            });
          }
          if (url.endsWith('/datastore/collections')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve([]),
            });
          }
          if (url.includes('/observability/logs')) {
            appHeaderCalls.push({ url, appHeader });
          }
          if (url.includes('/observability/logs?')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({
                items: [{
                  id: appHeader === 'shop-mvp' ? 'shop_log_1' : 'default_log_1',
                  message: appHeader === 'shop-mvp' ? 'Shop MVP log' : 'Default log',
                  level: 'info',
                  category: 'http',
                  stream: 'api',
                  created: new Date().toISOString(),
                }],
                totalItems: 1,
                totalPages: 1,
                page: 1,
                perPage: 50,
              }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ items: [], groups: [], buckets: [], hasAdmins: true }),
          });
        });
      },
    });
    const win = dom.window as any;

    win.state.token = 'test-token';
    win.state.apps = appsList;
    win.state.activeApp = appsList[0];
    await win.selectNav('logs');
    await win.switchLogsSubTab('traffic');
    appHeaderCalls.length = 0;

    win.cwLogState.items = [{ id: 'old_log_1', message: 'Old app log', level: 'info', category: 'http', stream: 'api', created: new Date().toISOString() }];
    win.cwLogState.traceId = 'tr_stale';

    await win.selectApp('shop-mvp');

    expect(win.state.activeApp.name).toBe('shop-mvp');
    expect(win.cwLogState.traceId).toBe('');
    expect(appHeaderCalls.length).toBeGreaterThanOrEqual(1);
    expect(appHeaderCalls.every((c) => c.appHeader === 'shop-mvp')).toBe(true);
    expect(win.cwLogState.items.map((i: any) => i.id)).toEqual(['shop_log_1']);
  });

  it('should render OIDC/Hybrid badges and Edit App buttons in app switcher', () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;
    const doc = win.document;

    win.state.token = 'test-token';
    win.state.apps = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true, authMode: 'local' },
      {
        id: 'app_oidc',
        name: 'witsauth-portal',
        displayName: 'WitsAuth Portal',
        environment: 'production',
        isDefault: false,
        authMode: 'external_oidc',
        authConfig: { oidc: { issuer: 'https://auth.example.com/p1', audience: 'urn:app:p1' } },
      },
      {
        id: 'app_hybrid',
        name: 'hybrid-app',
        displayName: 'Hybrid App',
        environment: 'development',
        isDefault: false,
        authMode: 'hybrid',
        authConfig: { oidc: { issuer: 'https://auth.example.com/p2', audience: 'urn:app:p2' } },
      },
    ];
    win.state.activeApp = win.state.apps[1];

    win.updateAppSwitcherUI();

    expect(doc.getElementById('app-switcher-auth-badge')).toBeNull();

    const sidebarBadge = doc.getElementById('sidebar-auth-badge');
    expect(sidebarBadge?.textContent).toBe('OIDC');
    expect(sidebarBadge?.classList.contains('is-oidc')).toBe(true);

    const itemsEl = doc.getElementById('app-switcher-items');
    expect(itemsEl?.querySelectorAll('.btn-edit-app').length).toBe(3);
    expect(itemsEl?.querySelectorAll('.app-switcher-oidc-badge').length).toBe(0);
    expect(doc.getElementById('btn-active-app-settings')).toBeNull();
  });

  it('should keep Create New App modal clean and edit name/description in App Settings modal', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;
    const doc = win.document;

    win.state.token = 'test-token';
    const existingApp = {
      id: 'app_crm',
      name: 'crm-launchpad',
      displayName: 'CRM Launchpad',
      environment: 'development',
      description: 'CRM workspace',
      isDefault: false,
      authMode: 'external_oidc',
    };
    win.state.apps = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true, authMode: 'local' },
      existingApp,
    ];
    win.state.activeApp = existingApp;

    win.openCreateAppModal();
    expect(doc.getElementById('new-app-display-name')).not.toBeNull();
    expect(doc.getElementById('new-app-name')).not.toBeNull();
    expect(doc.getElementById('new-app-oidc-panel')).toBeNull();
    win.closeCreateAppModal();

    let patchedBody: any = null;
    win.fetch = vi.fn().mockImplementation((url: string, opts: any) => {
      if (url === '/api/v1/control/tenants/crm-launchpad' && opts?.method === 'PATCH') {
        patchedBody = JSON.parse(opts.body);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ...existingApp, ...patchedBody }),
        });
      }
      if (url === '/api/v1/control/tenants') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ items: win.state.apps }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ hasAdmins: true }),
      });
    });

    win.openEditAppModal('crm-launchpad');
    expect((doc.getElementById('edit-app-display-name') as HTMLInputElement).value).toBe('CRM Launchpad');
    expect(doc.getElementById('edit-app-oidc-panel')).toBeNull();

    (doc.getElementById('edit-app-display-name') as HTMLInputElement).value = 'CRM Launchpad Pro';
    await win.handleEditAppSubmit({ preventDefault: () => {} }, 'crm-launchpad');
    expect(patchedBody).toEqual({
      displayName: 'CRM Launchpad Pro',
      description: 'CRM workspace',
      environment: 'development',
    });
  });

  it('should configure External OIDC on Authentication page, preserve redacted secret, and switch to API Keys tab', async () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;
    const doc = win.document;

    win.state.token = 'test-token';
    const existingApp = {
      id: 'app_oidc',
      name: 'my-oidc-app',
      displayName: 'My OIDC App',
      environment: 'development',
      description: 'Tenant backend',
      isDefault: false,
      authMode: 'external_oidc',
      authConfig: {
        allowSuperAdminBypass: false,
        oidc: {
          issuer: 'https://auth.example.com/p1',
          audience: ['urn:app:one', 'urn:app:two'],
          algorithms: ['ML-DSA-65'],
          acceptedTokenTypes: ['at+jwt'],
          claims: { roles: 'custom_roles', actor: 'delegated_act' },
          clockToleranceSec: 45,
          jwksCacheTtlSec: 1200,
          adminRoles: ['owner'],
          requireDpop: true,
          introspection: {
            enabled: true,
            endpoint: 'https://auth.example.com/oauth2/introspect',
            clientId: 'intro_client',
            clientSecret: '[REDACTED]',
            cacheTtlSec: 20,
          },
        },
      },
    };
    win.state.apps = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true, authMode: 'local' },
      existingApp,
    ];
    win.state.activeApp = existingApp;

    let patchedBody: any = null;
    let patchedUrl = '';

    win.fetch = vi.fn().mockImplementation((url: string, opts: any) => {
      if (url === '/api/v1/control/tenants/my-oidc-app' && opts?.method === 'PATCH') {
        patchedUrl = url;
        patchedBody = JSON.parse(opts.body);
        const updated = { ...existingApp, ...patchedBody };
        win.state.apps[1] = updated;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(updated),
        });
      }
      if (url === '/api/v1/control/tenants') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ items: win.state.apps }),
        });
      }
      if (url.includes('/iam/auth/access')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ items: [{ resourceType: 'app', resourceName: '*', displayName: 'App Admin', enabled: false, rules: [], canonicalScopes: [] }], totalItems: 1 }),
        });
      }
      if (url.includes('/iam/auth/permissions')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ scopes: [], resources: [], summary: { totalResources: 1, allowedResources: 0, deniedResources: 1, activeScopes: 0 } }),
        });
      }
      if (url.includes('/api-keys')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve([]),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ hasAdmins: true }),
      });
    });

    await win.selectNav('auth', false);
    expect(doc.getElementById('page-view-auth')?.style.display).toBe('block');
    expect(doc.getElementById('auth-tab-identity')?.classList.contains('active')).toBe(true);
    expect(doc.getElementById('auth-tab-users')).not.toBeNull();
    expect(doc.getElementById('auth-tab-policies')).not.toBeNull();
    expect(doc.getElementById('page-view-auth')?.textContent).toContain('_users');
    expect(doc.getElementById('page-view-auth')?.textContent).toContain('Access Control');

    expect((doc.getElementById('auth-page-auth-mode-external') as HTMLInputElement).checked).toBe(true);
    expect((doc.getElementById('auth-page-oidc-issuer') as HTMLInputElement).value).toBe('https://auth.example.com/p1');
    expect((doc.getElementById('auth-page-oidc-audience') as HTMLInputElement).value).toBe('urn:app:one, urn:app:two');
    expect((doc.getElementById('auth-page-allow-superadmin') as HTMLInputElement).checked).toBe(false);
    expect((doc.getElementById('auth-page-oidc-require-dpop') as HTMLInputElement).checked).toBe(true);
    expect(doc.getElementById('auth-page-oidc-introspection-client-secret')?.getAttribute('placeholder')).toContain('Secret stored');
    expect(doc.getElementById('auth-page-oidc-introspection-clear-secret')).not.toBeNull();

    // Clearing issuer and submitting shows inline validation alert and blocks PATCH
    (doc.getElementById('auth-page-oidc-issuer') as HTMLInputElement).value = '';
    await win.handleAuthPageSave({ preventDefault: () => {} });
    const errEl = doc.getElementById('auth-page-auth-error');
    expect(errEl?.style.display).toBe('block');
    expect(errEl?.textContent).toContain('Issuer URL');
    expect(patchedBody).toBeNull();

    // Restore valid issuer -> PATCH preserves [REDACTED] introspection secret and unexposed OIDC fields
    (doc.getElementById('auth-page-oidc-issuer') as HTMLInputElement).value = 'https://auth.example.com/p1';
    expect(doc.getElementById('auth-page-oidc-admin-scopes')).toBeNull();
    expect(doc.getElementById('auth-page-oidc-admin-roles')).toBeNull();
    await win.handleAuthPageSave({ preventDefault: () => {} });

    expect(patchedUrl).toBe('/api/v1/control/tenants/my-oidc-app');
    expect(patchedBody.authMode).toBe('external_oidc');
    expect(patchedBody.authConfig.oidc.introspection.clientSecret).toBe('[REDACTED]');
    expect(patchedBody.authConfig.oidc.algorithms).toEqual(['ML-DSA-65']);
    expect(patchedBody.authConfig.oidc.acceptedTokenTypes).toEqual(['at+jwt']);
    expect(patchedBody.authConfig.oidc.claims).toEqual({ roles: 'custom_roles', actor: 'delegated_act' });
    expect(patchedBody.authConfig.oidc.clockToleranceSec).toBe(45);
    expect(patchedBody.authConfig.oidc.jwksCacheTtlSec).toBe(1200);

    // Switch to Access sub-tab inside Authentication
    win.switchAuthSubTab('policies', false);
    expect(doc.getElementById('auth-tab-policies')?.classList.contains('active')).toBe(true);
    expect(doc.getElementById('auth-policies-mount')).not.toBeNull();
    expect(doc.getElementById('btn-toggle-simulator')).not.toBeNull();

    // Switch back to Identity and switch to Local -> sends authMode: 'local' with local policy config (no oidc)
    win.switchAuthSubTab('identity', false);
    patchedBody = null;
    (doc.getElementById('auth-page-auth-mode-local') as HTMLInputElement).checked = true;
    win.onAppAuthModeChange('auth-page', 'local');
    await win.handleAuthPageSave({ preventDefault: () => {} });
    expect(patchedBody).toEqual({
      authMode: 'local',
      authConfig: {
        allowSelfRegistration: true,
        autoLinkVerifiedEmail: true,
        minPasswordLength: 8,
        requireVerifiedEmail: false,
      },
    });
    expect(doc.getElementById('sidebar-auth-badge')?.textContent).toBe('Local');

    // Switch to API Keys sub-tab inside Authentication
    win.switchAuthSubTab('api-keys', false);
    expect(doc.getElementById('auth-tab-api-keys')?.classList.contains('active')).toBe(true);
    expect(doc.getElementById('auth-api-keys-mount')).not.toBeNull();
    expect(doc.getElementById('btn-create-api-key')).not.toBeNull();
  });

  it('should parse and render ?= and ?! membership operators in Visual Rule Builder (rules.js)', () => {
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;

    expect(win.parseClientRuleExpression('@request.auth.scopes ?= "orders:write"')).toEqual({
      canBeVisual: true,
      join: '&&',
      clauses: [
        { field: '@request.auth.scopes', operator: '?=', value: '"orders:write"' },
      ],
    });

    expect(win.parseClientRuleExpression('owner_id = @request.auth.id || @request.auth.roles ?! "banned"')).toEqual({
      canBeVisual: true,
      join: '||',
      clauses: [
        { field: 'owner_id', operator: '=', value: '@request.auth.id' },
        { field: '@request.auth.roles', operator: '?!', value: '"banned"' },
      ],
    });

    win.initStandaloneRule('test_fn', '@request.auth.roles ?= "manager"');
    const html = win.renderStandaloneRuleEditor('test_fn');
    expect(html).toContain('value="?=" selected');
    expect(html).toContain('@request.auth.scopes');
    expect(html).toContain('@request.auth.roles');
    expect(html).toContain('@request.auth.actor.sub');
    expect(html).toContain('@request.auth.id');
    expect(html).toContain('@request.auth.authProvider');
  });
});

describe('Admin Portal Appearance & Theming (System, Light, Dark)', () => {
  const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');

  it('should bundle theme switcher, anti-flicker script, and dual palettes into HTML', () => {
    const bundled = AdminUIBundler.bundle(uiDir);

    // Anti-flicker script in head
    expect(bundled).toContain("localStorage.getItem('nodestack_theme')");
    expect(bundled).toContain('prefers-color-scheme: dark');

    // Theme selector markup in sidebar
    expect(bundled).toContain('id="sidebar-theme-selector"');
    expect(bundled).toContain('id="theme-btn-light"');
    expect(bundled).toContain('id="theme-btn-dark"');
    expect(bundled).toContain('id="theme-btn-system"');

    // Dual palette CSS tokens
    expect(bundled).toContain('html.light {');
    expect(bundled).toContain('--bg-main: #f8fafc;');
    expect(bundled).toContain('--text-heading: #0f172a;');
    expect(bundled).toContain('--chart-grid: rgba(0, 0, 0, 0.06);');

    // ThemeManager in bundled script
    expect(bundled).toContain('const ThemeManager = {');
    expect(bundled).toContain('function setTheme(theme)');
    expect(bundled).toContain('window.ThemeManager = ThemeManager');

    // Command palette theme items
    expect(bundled).toContain('Theme: Light Mode');
    expect(bundled).toContain('Theme: Dark Mode');
    expect(bundled).toContain('Theme: System (Auto)');
  });

  it('should switch themes dynamically and update DOM and localStorage', () => {
    const bundledHtml = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundledHtml, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;
    const doc = win.document;

    expect(typeof win.setTheme).toBe('function');
    expect(win.ThemeManager).toBeDefined();

    // 1. Switch to Light
    win.setTheme('light');
    expect(doc.documentElement.classList.contains('light')).toBe(true);
    expect(doc.documentElement.classList.contains('dark')).toBe(false);
    expect(doc.documentElement.getAttribute('data-theme')).toBe('light');
    expect(win.localStorage.getItem('nodestack_theme')).toBe('light');

    const lightBtn = doc.getElementById('theme-btn-light');
    const darkBtn = doc.getElementById('theme-btn-dark');
    expect(lightBtn?.classList.contains('active')).toBe(true);
    expect(darkBtn?.classList.contains('active')).toBe(false);

    // 2. Switch to Dark
    win.setTheme('dark');
    expect(doc.documentElement.classList.contains('dark')).toBe(true);
    expect(doc.documentElement.classList.contains('light')).toBe(false);
    expect(doc.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(win.localStorage.getItem('nodestack_theme')).toBe('dark');
    expect(darkBtn?.classList.contains('active')).toBe(true);
    expect(lightBtn?.classList.contains('active')).toBe(false);

    // 3. Switch to System
    win.setTheme('system');
    expect(doc.documentElement.getAttribute('data-theme')).toBe('system');
    expect(win.localStorage.getItem('nodestack_theme')).toBe('system');
    const sysBtn = doc.getElementById('theme-btn-system');
    expect(sysBtn?.classList.contains('active')).toBe(true);
  });
});

describe('Access Control, Local Roles, User Access Drawer & API Key Scopes (DOM)', () => {
  const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');

  function createAuthzUIDOM(authMode: 'local' | 'hybrid' | 'external_oidc' = 'local') {
    const bundledHtml = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundledHtml, {
      url: 'http://localhost:8090/_/',
      runScripts: 'dangerously',
      beforeParse(window: any) {
        window.fetch = vi.fn().mockImplementation(async (url: string) => {
          if (url.includes('/api/admins/has-admins')) {
            return { ok: true, json: async () => ({ hasAdmins: true }) };
          }
          return { ok: true, json: async () => ({ items: [], totalItems: 0 }) };
        });
      },
    });

    const win = dom.window as any;
    const doc = win.document;

    win.toast = vi.fn();
    win.confirm = vi.fn().mockReturnValue(true);
    win.state.activeApp = { id: 'app_1', name: 'default', displayName: 'Default', environment: 'development', authMode, authConfig: {} };
    win.state.collections = [
      {
        name: 'orders',
        type: 'base',
        schema: [{ id: 'f_tot', name: 'total', type: 'number' }],
      },
      {
        name: 'users',
        type: 'auth',
        schema: [{ id: 'f_email', name: 'email', type: 'email' }],
      },
    ];

    return { dom, win, doc };
  }

  it('preserves app:admin and collections:<name>:*:own scopes when editing an existing service API key (B1)', async () => {
    const { win, doc } = createAuthzUIDOM('local');
    const apiCalls: Array<{ url: string; opts?: any }> = [];
    win.api = vi.fn().mockImplementation(async (url: string, opts?: any) => {
      apiCalls.push({ url, opts });
      if (url.includes('/api/functions')) return [];
      if (url.includes('/api/flows')) return [];
      if (url.includes('/api/queues')) return [];
      if (url.includes('/api/auth/api-keys') && (!opts || opts.method === 'GET')) {
        return { items: win.apiKeysState.keys };
      }
      return { id: 'key_svc_1', ok: true };
    });

    win.apiKeysState.keys = [
      {
        id: 'key_svc_1',
        name: 'CI Worker',
        description: 'Automated worker',
        role: 'service',
        scopes: ['app:admin', 'collection:orders:*:own', 'collection:orders:list'],
        allowedIps: [],
      },
    ];

    await win.openApiKeyDrawer('key_svc_1');

    const extraInput = doc.getElementById('apikey-extra-scopes') as HTMLInputElement;
    expect(extraInput).not.toBeNull();
    expect(extraInput.value).toContain('app:admin');
    expect(extraInput.value).toContain('collection:orders:*:own');

    // Verify dropdown-based scope picker renders and preserves selections across Resource Type switches
    const typeSelect = doc.getElementById('apikey-perm-type') as HTMLSelectElement;
    const resSelect = doc.getElementById('apikey-perm-resource') as HTMLSelectElement;
    expect(typeSelect).not.toBeNull();
    expect(resSelect).not.toBeNull();
    expect(resSelect.value).toBe('orders');

    // Switch to Function type and back to Collection — previously selected scope stays preserved
    win.onApiKeyPermTypeChange('function');
    win.onApiKeyPermTypeChange('collection');
    expect(win.apiKeysState.scopePicker.selectedScopes.has('collection:orders:list')).toBe(true);

    // Save without changing anything else and verify scopes are preserved in PATCH body
    await win.handleSaveApiKey({ preventDefault: () => {} });
    const patchCall = apiCalls.find((c) => c.opts?.method === 'PATCH');
    expect(patchCall).toBeDefined();
    const sentBody = JSON.parse(patchCall!.opts.body);
    expect(sentBody.scopes).toEqual(
      expect.arrayContaining(['app:admin', 'collection:orders:*:own', 'collection:orders:list'])
    );
  });

  it('supports dropdown-based API key scope picker across Collections, Functions, Flows, Queues, and Crons with wildcard exclusion', async () => {
    const { win, doc } = createAuthzUIDOM('local');
    const apiCalls: Array<{ url: string; opts?: any }> = [];
    win.api = vi.fn().mockImplementation(async (url: string, opts?: any) => {
      apiCalls.push({ url, opts });
      if (url.includes('/api/functions')) return [{ id: 'fnc_1', name: 'send-email', displayName: 'Send Email' }];
      if (url.includes('/api/flows')) return [{ id: 'flw_1', name: 'checkout-flow', displayName: 'Checkout Flow', triggerType: 'http' }];
      if (url.includes('/api/queues')) return [{ id: 'que_1', name: 'email-jobs', displayName: 'Email Jobs', isSystem: false }];
      if (url.includes('/api/cron/schedules')) return [{ id: 'crn_1', name: 'daily-sync', displayName: 'Daily Sync' }];
      if (url.includes('/api/api-keys') && opts?.method === 'POST') {
        return { apiKey: { id: 'key_new', name: 'Worker' }, secretKey: 'nsk_live_test' };
      }
      return [];
    });

    await win.openApiKeyDrawer();

    // 1. Select collection:orders:list then switch to wildcard collection:orders:* -> specific scope cleared & disabled
    win.toggleApiKeyPickerScope('collection:orders:list', true, false);
    expect(win.apiKeysState.scopePicker.selectedScopes.has('collection:orders:list')).toBe(true);
    win.toggleApiKeyPickerScope('collection:orders:*', true, true);
    expect(win.apiKeysState.scopePicker.selectedScopes.has('collection:orders:list')).toBe(false);
    expect(win.apiKeysState.scopePicker.selectedScopes.has('collection:orders:*')).toBe(true);
    const listCb = doc.querySelector('input.apikey-scope-cb[value="collection:orders:list"]') as HTMLInputElement;
    expect(listCb?.disabled).toBe(true);

    // 2. Switch to Function, Flow, Queue, Cron dropdowns and pick scopes across each
    win.onApiKeyPermTypeChange('function');
    win.toggleApiKeyPickerScope('function:send-email:invoke', true, false);
    win.onApiKeyPermTypeChange('flow');
    win.toggleApiKeyPickerScope('flow:checkout-flow:execute', true, false);
    win.onApiKeyPermTypeChange('queue');
    win.toggleApiKeyPickerScope('queue:email-jobs:send', true, false);
    win.onApiKeyPermTypeChange('cron');
    win.toggleApiKeyPickerScope('cron:daily-sync:trigger', true, false);

    // 3. Submit create form and verify all 5 scopes across all 5 subsystems are sent
    (doc.getElementById('apikey-name-input') as HTMLInputElement).value = 'Multi-Subsystem Worker';
    await win.handleSaveApiKey({ preventDefault: () => {} });
    const postCall = apiCalls.find((c) => c.opts?.method === 'POST' && c.url.includes('/api-keys'));
    expect(postCall).toBeDefined();
    const sentBody = JSON.parse(postCall!.opts.body);
    expect(sentBody.scopes.sort()).toEqual([
      'collection:orders:*',
      'cron:daily-sync:trigger',
      'flow:checkout-flow:execute',
      'function:send-email:invoke',
      'queue:email-jobs:send',
    ]);

    // 4. Deleting an API key from the table opens a confirmation modal instead of deleting immediately
    win.apiKeysState.keys = [
      { id: 'key_del_1', name: 'Staging Worker', redactedKey: 'nsk_live_abcd...', role: 'service', scopes: ['collection:orders:list'], status: 'active' },
    ];
    let keysMount = doc.getElementById('page-view-api-keys');
    if (!keysMount) {
      keysMount = doc.createElement('div');
      keysMount.id = 'page-view-api-keys';
      doc.body.appendChild(keysMount);
    }
    win.renderApiKeysView();
    const deleteBtn = keysMount.querySelector('button[data-action="delete"][data-key-id="key_del_1"]') as HTMLButtonElement;
    expect(deleteBtn).not.toBeNull();
    deleteBtn.click();

    expect(apiCalls.some((c) => c.opts?.method === 'DELETE')).toBe(false);
    const confirmDeleteBtn = doc.getElementById('btn-confirm-delete-apikey') as HTMLButtonElement;
    expect(confirmDeleteBtn).not.toBeNull();
    expect(doc.getElementById('modal-root')?.textContent).toContain('Staging Worker');

    await win.handleDeleteApiKey('key_del_1', 'Staging Worker');
    expect(apiCalls.some((c) => c.opts?.method === 'DELETE' && c.url.includes('/api-keys/key_del_1'))).toBe(true);
    expect(doc.getElementById('modal-root')?.innerHTML).toBe('');

    // 5. Rotating and Revoking an API key require confirmation (cancelling aborts the request; Restore does not prompt)
    win.confirm = vi.fn().mockReturnValue(false);
    await win.handleRotateApiKey('key_del_1', 'Staging Worker');
    expect(win.confirm).toHaveBeenCalledTimes(1);
    expect(apiCalls.some((c) => c.opts?.method === 'POST' && c.url.includes('/api-keys/key_del_1/rotate'))).toBe(false);

    await win.handleToggleApiKeyStatus('key_del_1', 'revoked');
    expect(win.confirm).toHaveBeenCalledTimes(2);
    expect(apiCalls.some((c) => c.opts?.method === 'PATCH' && c.url.includes('/api-keys/key_del_1'))).toBe(false);

    // Restoring an already-revoked key does not prompt
    await win.handleToggleApiKeyStatus('key_del_1', 'active');
    expect(win.confirm).toHaveBeenCalledTimes(2);
    expect(apiCalls.some((c) => c.opts?.method === 'PATCH' && c.url.includes('/api-keys/key_del_1') && c.opts?.body === JSON.stringify({ status: 'active' }))).toBe(true);

    // Accepting confirmation executes Rotate and Revoke
    win.confirm = vi.fn().mockReturnValue(true);
    await win.handleRotateApiKey('key_del_1', 'Staging Worker');
    expect(apiCalls.some((c) => c.opts?.method === 'POST' && c.url.includes('/api-keys/key_del_1/rotate'))).toBe(true);

    await win.handleToggleApiKeyStatus('key_del_1', 'revoked');
    expect(apiCalls.some((c) => c.opts?.method === 'PATCH' && c.url.includes('/api-keys/key_del_1') && c.opts?.body === JSON.stringify({ status: 'revoked' }))).toBe(true);
  });

  it('prevents Stored XSS and SyntaxError on flow names with quotes in Access Control table and keeps search focus (B2, B3)', () => {
    const { win, doc } = createAuthzUIDOM('local');
    const authMount = doc.getElementById('auth-policies-mount') || (() => {
      const el = doc.createElement('div');
      el.id = 'auth-policies-mount';
      doc.body.appendChild(el);
      return el;
    })();
    expect(authMount).not.toBeNull();

    win.policiesState.loading = false;
    win.policiesState.search = '';
    win.policiesState.filterResourceType = '';
    win.policiesState.filterStatus = 'all';
    win.policiesState.resources = [
      {
        resourceType: 'collection',
        resourceName: 'orders',
        displayName: 'orders',
        enabled: true,
        rules: [{ id: 'r1', subject: 'permissioned', actions: ['list'], rowScope: 'all' }],
        canonicalScopes: ['collection:orders:list'],
      },
      {
        resourceType: 'flow',
        resourceName: "Customer's Checkout",
        displayName: "Customer's Checkout",
        enabled: false,
        rules: [],
        canonicalScopes: ['flow:Customer\'s_Checkout:execute'],
      },
      {
        resourceType: 'flow',
        resourceName: "x');window.__xss=1;//",
        displayName: "x');window.__xss=1;//",
        enabled: false,
        rules: [],
        canonicalScopes: [],
      },
    ];

    win.renderPoliciesView();

    // Verify XSS payload did not execute and clicking Configure opens drawer cleanly
    const buttons = Array.from(doc.querySelectorAll('#access-control-table-mount button')) as HTMLButtonElement[];
    const configureBtns = buttons.filter((b) => b.textContent?.trim() === 'Configure');
    expect(configureBtns).toHaveLength(3);

    // Click Configure for flow with single quote and flow with XSS payload
    configureBtns[1].click();
    expect(doc.getElementById('policy-drawer-panel')).not.toBeNull();
    expect(win.policiesState.editingResource?.resourceName).toBe("Customer's Checkout");
    win.closePolicyModal();

    configureBtns[2].click();
    expect(win.__xss).toBeUndefined();
    expect(win.policiesState.editingResource?.resourceName).toBe("x');window.__xss=1;//");
    win.closePolicyModal();

    // Verify search input keeps the exact same DOM node & focus across multiple keystrokes
    const searchInput = doc.getElementById('access-control-search') as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    searchInput.focus();
    expect(doc.activeElement).toBe(searchInput);

    searchInput.value = 'o';
    win.onPoliciesSearchInput('o');
    expect(doc.getElementById('access-control-search')).toBe(searchInput);
    expect(doc.activeElement).toBe(searchInput);

    searchInput.value = 'orders';
    win.onPoliciesSearchInput('orders');
    expect(doc.getElementById('access-control-search')).toBe(searchInput);
    expect(doc.activeElement).toBe(searchInput);
    const filteredRows = doc.querySelectorAll('#access-control-table-mount tbody tr');
    expect(filteredRows).toHaveLength(1);
    expect(filteredRows[0].textContent).toContain('orders');
  });

  it('preserves existing valid RLS rules when toggling a resource OFF (Deny) in Resource Access drawer (NB2)', async () => {
    const { win, doc } = createAuthzUIDOM('local');
    const putCalls: Array<{ url: string; body: any }> = [];
    win.api = vi.fn().mockImplementation(async (url: string, opts?: any) => {
      if (opts?.method === 'PUT') {
        putCalls.push({ url, body: JSON.parse(opts.body) });
        return { ok: true };
      }
      return { items: [], scopes: [], resources: [] };
    });

    win.policiesState.resources = [
      {
        resourceType: 'collection',
        resourceName: 'orders',
        displayName: 'orders',
        enabled: true,
        rules: [
          {
            id: 'r_own',
            subject: 'permissioned',
            actions: ['list', 'view'],
            rowScope: 'filtered',
            condition: 'owner = @request.auth.identityId',
          },
        ],
        canonicalScopes: ['collection:orders:list:own'],
      },
    ];

    win.openResourceAccessDrawer('collection', 'orders');
    expect(doc.getElementById('policy-drawer-panel')).not.toBeNull();

    // Toggle resource OFF via the checkbox and save
    const enabledToggle = doc.getElementById('access-drawer-enabled') as HTMLInputElement;
    expect(enabledToggle).not.toBeNull();
    enabledToggle.checked = false;
    win.onAccessDrawerFieldChange();
    await win.savePolicyModal({ preventDefault: () => {} });

    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].body.enabled).toBe(false);
    expect(putCalls[0].body.rules).toHaveLength(1);
    expect(putCalls[0].body.rules[0].condition).toBe('owner = @request.auth.identityId');
  });

  it('opens Access Simulator drawer, runs simulation, and renders ALLOW verdict (B7)', async () => {
    const { win, doc } = createAuthzUIDOM('local');
    win.policiesState.resources = [
      {
        resourceType: 'collection',
        resourceName: 'orders',
        displayName: 'orders',
        enabled: true,
        rules: [{ id: 'r1', subject: 'permissioned', actions: ['list'], rowScope: 'all' }],
        canonicalScopes: ['collection:orders:list'],
      },
    ];
    win.api = vi.fn().mockImplementation(async (url: string, opts?: any) => {
      if (url.endsWith('/simulate') && opts?.method === 'POST') {
        return {
          allowed: true,
          statusCode: 200,
          reason: 'Allowed (All Rows)',
          matchedRules: [{ subject: 'permissioned', actions: ['list'] }],
          effectiveRowFilter: null,
        };
      }
      return { items: [] };
    });

    win.openAccessSimulatorDrawer();
    expect(doc.getElementById('sim-drawer-panel')).not.toBeNull();

    win.onSimFieldChange('scopes', 'collection:orders:list');
    await win.runPolicySimulation();

    const panel = doc.getElementById('sim-drawer-panel') as HTMLElement;
    expect(panel.textContent).toContain('ALLOW (200)');
    expect(panel.textContent).toContain('Allowed (All Rows)');
  });

  it('supports Local Roles tab + Role Editor drawer and guards User Access drawer against stale async responses (B7, NB3)', async () => {
    const { win, doc } = createAuthzUIDOM('local');
    const rolesMount = doc.getElementById('auth-roles-mount') || (() => {
      const el = doc.createElement('div');
      el.id = 'auth-roles-mount';
      doc.body.appendChild(el);
      return el;
    })();
    expect(rolesMount).not.toBeNull();

    // 1. Roles tab + Role Editor create & delete
    const apiLog: Array<{ url: string; method: string; body?: any }> = [];
    win.api = vi.fn().mockImplementation(async (url: string, opts?: any) => {
      const method = opts?.method || 'GET';
      apiLog.push({ url, method, body: opts?.body ? JSON.parse(opts.body) : undefined });
      if (url.endsWith('/roles') && method === 'GET') {
        return {
          items: [
            {
              id: 'role_ed',
              name: 'Editor',
              description: 'Can manage orders',
              permissions: ['collection:orders:list'],
              userCount: 1,
            },
          ],
        };
      }
      if (url.endsWith('/permissions') && method === 'GET') {
        return {
          scopes: ['collection:orders:list', 'collection:orders:create'],
          resources: [
            {
              resourceType: 'collection',
              resourceName: 'orders',
              displayName: 'orders',
              scopes: ['collection:orders:list', 'collection:orders:create'],
            },
          ],
        };
      }
      if (url.endsWith('/roles') && method === 'POST') {
        return { id: 'role_new', name: 'Auditor', permissions: ['collection:orders:list'] };
      }
      if (url.includes('/roles/role_ed') && method === 'DELETE') {
        return {};
      }
      return {};
    });

    await win.loadRoles();
    expect(rolesMount.textContent).toContain('Editor');

    await win.openRoleDrawer(null);
    expect(doc.getElementById('role-drawer-panel')).not.toBeNull();
    (doc.getElementById('role-drawer-name') as HTMLInputElement).value = 'Auditor';
    win.toggleRolePermScope('collection:orders:list', true);
    await win.saveRoleDrawer({ preventDefault: () => {} });
    expect(apiLog.some((c) => c.method === 'POST' && c.url.endsWith('/roles') && c.body.name === 'Auditor')).toBe(true);

    await win.deleteRoleItem('role_ed', 'Editor');
    expect(apiLog.some((c) => c.method === 'DELETE' && c.url.includes('/roles/role_ed'))).toBe(true);

    // 2. User Access drawer stale async race guard (NB3)
    let resolveUserA!: (val: any) => void;
    let resolveUserB!: (val: any) => void;
    win.api = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/users/u_a/permissions')) {
        return new Promise((res) => {
          resolveUserA = res;
        });
      }
      if (url.includes('/users/u_b/permissions')) {
        return new Promise((res) => {
          resolveUserB = res;
        });
      }
      if (url.endsWith('/roles')) return Promise.resolve({ items: [] });
      if (url.endsWith('/permissions')) return Promise.resolve({ scopes: [], resources: [] });
      return Promise.resolve({});
    });

    // Open for User A, then immediately switch to User B before User A resolves
    win.openUserAccessDrawer({ id: 'u_a', email: 'alice@example.com' });
    win.openUserAccessDrawer({ id: 'u_b', email: 'bob@example.com' });

    // Resolve User B first, then stale User A later
    resolveUserB({ permissions: ['collection:orders:create'], roleIds: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(doc.getElementById('user-access-drawer-title')?.textContent?.trim()).toBe('bob@example.com');

    resolveUserA({ permissions: ['collection:orders:delete'], roleIds: [] });
    await new Promise((r) => setTimeout(r, 10));

    // Drawer must still show Bob (not overwritten by stale Alice response)
    const userDrawer = doc.getElementById('user-access-drawer-panel') as HTMLElement;
    expect(doc.getElementById('user-access-drawer-title')?.textContent?.trim()).toBe('bob@example.com');
    expect(userDrawer.textContent).toContain('create');
    expect(userDrawer.textContent).not.toContain('delete');
  });

  it('hides Roles tab and user row Access button in external_oidc mode (B7)', () => {
    const { win, doc } = createAuthzUIDOM('external_oidc');
    win.api = vi.fn().mockResolvedValue({ items: [], scopes: [], resources: [] });

    win.renderAuthView();
    // In external_oidc mode, Roles tab button is omitted completely
    expect(doc.getElementById('auth-tab-roles')).toBeNull();

    // Switching to local mode renders the Roles tab button
    win.state.activeApp.authMode = 'local';
    win.renderAuthView();
    expect(doc.getElementById('auth-tab-roles')).not.toBeNull();

    // Back to external_oidc: render auth collection records table and verify 'Access' row button is omitted
    win.state.activeApp.authMode = 'external_oidc';
    win.state.activeCollection = {
      name: 'users',
      type: 'auth',
      schema: [{ id: 'f_email', name: 'email', type: 'email' }],
    };
    win.state.records = [{ id: 'u_1', email: 'oidc@example.com', created: '2026-01-01T00:00:00Z' }];
    win.renderRecordsView();
    win.renderRecordsTable();

    const rowButtons = Array.from(doc.querySelectorAll('#records-tbody button')).map((b) =>
      (b as HTMLElement).textContent?.trim()
    );
    expect(rowButtons).not.toContain('Access');
  });
});

describe('Admin UI Flow & Cron Slug Form Handling (Round 1 B4)', () => {
  function loadScriptIntoDom(dom: JSDOM, relPath: string) {
    const code = fs.readFileSync(path.join(__dirname, '../src/gateway/admin/ui/js', relPath), 'utf8');
    dom.window.eval(code);
  }

  it('omits unedited Flow canonical name on submit (even for digit-leading displayNames) and sends name only when edited', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="modal-root"></div></body></html>', {
      runScripts: 'dangerously',
      url: 'http://localhost:8090/_/',
    });
    const win = dom.window as any;
    const doc = win.document;

    win.escapeHtml = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    win.toast = vi.fn();
    win.getActiveAppName = () => 'default';
    win.loadFlows = vi.fn().mockResolvedValue(undefined);
    win.openFlowBuilder = vi.fn();
    win.openFlowDesigner = vi.fn();
    win.closeFlowModal = vi.fn();
    const apiCalls: Array<{ url: string; opts: any }> = [];
    win.api = vi.fn().mockImplementation(async (url: string, opts: any) => {
      apiCalls.push({ url, opts });
      return { id: 'flw_01test', name: 'flow-2026-daily-report', displayName: opts?.body?.displayName || 'Test' };
    });

    loadScriptIntoDom(dom, 'flows.js');
    win.openCreateFlowModal();

    const displayInput = doc.getElementById('new-flow-display-name') as HTMLInputElement;
    const nameInput = doc.getElementById('new-flow-name') as HTMLInputElement;

    // 1. Type digit-leading displayName without editing canonical name
    displayInput.value = '2026 Daily Report';
    displayInput.dispatchEvent(new win.Event('input', { bubbles: true }));

    expect(nameInput.value).toBe('');
    expect(nameInput.placeholder).toBe('Auto: flow-2026-daily-report');

    await win.handleCreateFlowSubmit({ preventDefault: () => {} });
    const flowPosts1 = apiCalls.filter((c) => c.opts?.method === 'POST' && c.url.includes('/flows'));
    expect(flowPosts1.length).toBe(1);
    const body1 = typeof flowPosts1[0].opts.body === 'string' ? JSON.parse(flowPosts1[0].opts.body) : flowPosts1[0].opts.body;
    expect(body1.displayName).toBe('2026 Daily Report');
    expect('name' in body1).toBe(false);
    expect('slug' in body1).toBe(false);

    // 2. Re-open modal and manually edit canonical name -> included in payload
    win.openCreateFlowModal();
    const displayInput2 = doc.getElementById('new-flow-display-name') as HTMLInputElement;
    const nameInput2 = doc.getElementById('new-flow-name') as HTMLInputElement;
    displayInput2.value = '2026 Daily Report';
    nameInput2.value = 'custom-report';
    nameInput2.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(nameInput2.dataset.edited).toBe('1');

    await win.handleCreateFlowSubmit({ preventDefault: () => {} });
    const flowPosts2 = apiCalls.filter((c) => c.opts?.method === 'POST' && c.url.includes('/flows'));
    expect(flowPosts2.length).toBe(2);
    const body2 = typeof flowPosts2[1].opts.body === 'string' ? JSON.parse(flowPosts2[1].opts.body) : flowPosts2[1].opts.body;
    expect(body2.name).toBe('custom-report');
    expect(body2.displayName).toBe('2026 Daily Report');
  });

  it('omits unedited Cron canonical name on create/edit, sends name only when modified, and locks name in Production', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="drawer-root"></div></body></html>', {
      runScripts: 'dangerously',
      url: 'http://localhost:8090/_/',
    });
    const win = dom.window as any;
    const doc = win.document;

    win.escapeHtml = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    win.toast = vi.fn();
    win.getActiveAppName = () => 'default';
    win.isActiveAppProduction = () => false;
    win.state = { demo: { supported: true } };
    win.loadSchedulesData = vi.fn().mockResolvedValue(undefined);
    const apiCalls: Array<{ url: string; opts: any }> = [];
    win.api = vi.fn().mockImplementation(async (url: string, opts: any) => {
      apiCalls.push({ url, opts });
      return { id: 'crn_01test', name: 'cron-2026-daily-report', displayName: '2026 Daily Report' };
    });

    loadScriptIntoDom(dom, 'cron.js');
    win.cronState.functionsList = [{ id: 'fn_1', name: 'sync-fn' }];
    win.cronState.flowsList = [];

    // 1. Create schedule with digit-leading displayName & untouched canonical name
    win.cronState.activeScheduleForEdit = null;
    win.renderScheduleDrawer();
    const displayInput = doc.getElementById('sched-input-display-name') as HTMLInputElement;
    const nameInput = doc.getElementById('sched-input-name') as HTMLInputElement;
    const targetInput = doc.getElementById('sched-input-target-id') as HTMLSelectElement;
    const exprInput = doc.getElementById('sched-input-expr') as HTMLInputElement;

    displayInput.value = '2026 Daily Report';
    displayInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(nameInput.value).toBe('');
    expect(nameInput.placeholder).toBe('Auto: cron-2026-daily-report');

    targetInput.value = 'fn_1';
    exprInput.value = '0 * * * *';

    await win.handleSaveSchedule({ preventDefault: () => {} });
    const saveCalls1 = apiCalls.filter((c) => c.url.includes('/schedules') && (c.opts?.method === 'POST' || c.opts?.method === 'PATCH'));
    expect(saveCalls1.length).toBe(1);
    expect(saveCalls1[0].opts.method).toBe('POST');
    expect(saveCalls1[0].opts.body.displayName).toBe('2026 Daily Report');
    expect('name' in saveCalls1[0].opts.body).toBe(false);
    expect('slug' in saveCalls1[0].opts.body).toBe(false);

    // 2. Edit existing schedule without changing canonical name -> name omitted from PATCH
    win.cronState.activeScheduleForEdit = {
      id: 'crn_01existing',
      name: 'daily-sync',
      displayName: 'Daily Sync',
      targetType: 'function',
      targetId: 'fn_1',
      cronExpression: '0 * * * *',
      timezone: 'UTC',
      missedRunPolicy: 'skip',
      enabled: true,
    };
    win.renderScheduleDrawer();
    const editNameInput = doc.getElementById('sched-input-name') as HTMLInputElement;
    expect(editNameInput.value).toBe('daily-sync');
    expect(editNameInput.disabled).toBe(false);

    await win.handleSaveSchedule({ preventDefault: () => {} });
    const saveCalls2 = apiCalls.filter((c) => c.url.includes('/schedules') && (c.opts?.method === 'POST' || c.opts?.method === 'PATCH'));
    expect(saveCalls2.length).toBe(2);
    expect(saveCalls2[1].opts.method).toBe('PATCH');
    expect('name' in saveCalls2[1].opts.body).toBe(false);

    // 3. Edit existing schedule in Development and modify canonical name -> new name included in PATCH
    editNameInput.value = 'daily-sync-v2';
    editNameInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    await win.handleSaveSchedule({ preventDefault: () => {} });
    const saveCalls3 = apiCalls.filter((c) => c.url.includes('/schedules') && (c.opts?.method === 'POST' || c.opts?.method === 'PATCH'));
    expect(saveCalls3.length).toBe(3);
    expect(saveCalls3[2].opts.body.name).toBe('daily-sync-v2');

    // 4. In Production mode, canonical name input is disabled while displayName stays editable
    win.isActiveAppProduction = () => true;
    win.cronState.activeScheduleForEdit = {
      id: 'crn_01existing',
      name: 'daily-sync-v2',
      displayName: 'Daily Sync',
      targetType: 'function',
      targetId: 'fn_1',
      cronExpression: '0 * * * *',
      timezone: 'UTC',
      missedRunPolicy: 'skip',
      enabled: true,
    };
    win.renderScheduleDrawer();
    const prodNameInput = doc.getElementById('sched-input-name') as HTMLInputElement;
    const prodDisplayInput = doc.getElementById('sched-input-display-name') as HTMLInputElement;
    expect(prodNameInput.disabled).toBe(true);
    expect(prodDisplayInput.disabled).toBe(false);
  });

  it('enforces Production mode UI guards (PROD/DEV badge, downgrade confirmation, locked collection name, hidden Generate Mock Data)', async () => {
    const uiDirPath = path.join(__dirname, '..', 'src', 'gateway', 'admin', 'ui');
    const bundled = AdminUIBundler.bundle(uiDirPath);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;
    const doc = win.document;

    win.state.token = 'test-token';
    win.toast = vi.fn();
    const prodApp = {
      id: 'app_prod',
      name: 'prod-shop',
      displayName: 'Prod Shop',
      environment: 'production',
      description: 'Live store',
      isDefault: false,
      authMode: 'local',
    };
    win.state.apps = [
      { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true, authMode: 'local' },
      prodApp,
    ];
    win.state.activeApp = prodApp;
    win.updateAppSwitcherUI();

    // 1. PROD badge visible in switcher header
    const envBadge = doc.getElementById('app-switcher-env-badge');
    expect(envBadge?.textContent).toBe('PROD');
    expect(envBadge?.classList.contains('is-prod')).toBe(true);

    // 2. Downgrading Production -> Development requires explicit confirmation checkbox
    let patchCalls = 0;
    win.fetch = vi.fn().mockImplementation((url: string, opts: any) => {
      if (url === '/api/v1/control/tenants/prod-shop' && opts?.method === 'PATCH') {
        patchCalls++;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...prodApp, environment: 'development' }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ items: win.state.apps }) });
    });

    win.openEditAppModal('prod-shop');
    const envSelect = doc.getElementById('edit-app-environment') as HTMLSelectElement;
    envSelect.value = 'development';
    envSelect.dispatchEvent(new win.Event('change', { bubbles: true }));
    const downgradeBox = doc.getElementById('edit-app-downgrade-confirm') as HTMLInputElement;
    expect(downgradeBox).not.toBeNull();
    expect(downgradeBox.checked).toBe(false);

    // Submit without checking confirmation -> blocked
    await win.handleEditAppSubmit({ preventDefault: () => {} }, 'prod-shop');
    expect(patchCalls).toBe(0);

    // Check confirmation and submit -> succeeds
    downgradeBox.checked = true;
    await win.handleEditAppSubmit({ preventDefault: () => {} }, 'prod-shop');
    expect(patchCalls).toBe(1);

    // 3. Generate Mock Data modal is blocked in Production
    win.state.activeApp = prodApp;
    win.state.activeCollection = { id: 'col_1', name: 'orders', displayName: 'Orders', type: 'base', system: false, schema: [] };
    win.openMockDataModal();
    expect(doc.getElementById('modal-root')?.innerHTML).not.toContain('Generate Mock Data');
    expect(win.toast).toHaveBeenCalledWith(expect.stringMatching(/production/i), 'warning');

    // 4. Schema editor locks Collection canonical name in Production while displayName stays editable
    win.renderSchemaView();
    const colNameInput = doc.getElementById('schema-col-name') as HTMLInputElement;
    const colDisplayInput = doc.getElementById('schema-col-display-name') as HTMLInputElement;
    expect(colNameInput?.disabled).toBe(true);
    expect(colDisplayInput?.disabled).toBe(false);
  });

  it('populates all IAM sub-tab count badges consistently on refresh regardless of active sub-tab', async () => {
    const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
    const bundledHtml = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundledHtml, {
      url: 'http://localhost:8090/_/auth',
      runScripts: 'dangerously',
      beforeParse(window: any) {
        window.fetch = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ items: [], totalItems: 0 }),
        });
      },
    });
    const win = dom.window as any;
    const doc = win.document;

    win.state.activeApp = {
      id: 'app_blog',
      name: 'test-blog',
      displayName: 'Test Blog',
      environment: 'development',
      isDefault: false,
      authMode: 'local',
      authConfig: {},
    };
    win.api = vi.fn().mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith('/api/auth/users')) {
        if (endpoint.includes('search=nomatch')) {
          return { items: [], totalItems: 0, totalPages: 1 };
        }
        return { items: [{ id: 'usr_1', email: 'a@test.dev' }], totalItems: 3, totalPages: 1 };
      }
      if (endpoint === '/api/auth/access') {
        return {
          items: [
            { resourceType: 'collection', resourceName: 'authors', enabled: true, rules: [] },
            { resourceType: 'collection', resourceName: 'posts', enabled: false, rules: [] },
            { resourceType: 'collection', resourceName: 'tags', enabled: true, rules: [] },
          ],
        };
      }
      if (endpoint === '/api/auth/roles') {
        return { items: [{ id: 'rol_1', name: 'Editor', permissions: [] }] };
      }
      if (endpoint.includes('/api-keys')) {
        return [
          { id: 'key_1', status: 'active', scopes: [] },
          { id: 'key_2', status: 'revoked', scopes: [] },
          { id: 'key_3', status: 'active', scopes: [] },
        ];
      }
      return { items: [] };
    });

    win.authState.subTab = 'identity';
    win.renderAuthView();
    await win.refreshAuthTabCounts({ skipSubTab: 'identity' });

    expect(doc.getElementById('auth-tab-users-count')?.textContent).toBe('3');
    expect(doc.getElementById('auth-tab-users-count')?.style.display).toBe('inline-block');
    expect(doc.getElementById('auth-tab-policies-count')?.textContent).toBe('2');
    expect(doc.getElementById('auth-tab-policies-count')?.style.display).toBe('inline-block');
    expect(doc.getElementById('auth-tab-roles-count')?.textContent).toBe('1');
    expect(doc.getElementById('auth-tab-roles-count')?.style.display).toBe('inline-block');
    expect(doc.getElementById('auth-tab-api-keys-count')?.textContent).toBe('2');
    expect(doc.getElementById('auth-tab-api-keys-count')?.style.display).toBe('inline-block');

    // Searching with zero results on Users tab must NOT wipe the Users tab badge count
    win.authState.subTab = 'users';
    win.renderAuthView();
    win.iamUsersState.search = 'nomatch';
    await win.loadIamUsers(1);
    expect(doc.getElementById('auth-tab-users-count')?.textContent).toBe('3');
    expect(doc.getElementById('auth-tab-users-count')?.style.display).toBe('inline-block');
  });

  it('routes Admin UI calls to /api/v1/* and reacts to CloudErrorResponse error.code (IAM_TOKEN_EXPIRED, TENANT_NOT_FOUND)', async () => {
    const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
    const bundled = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundled, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:8090/_/',
    });
    const win = dom.window as any;

    win.state.activeApp = { id: 'app_acme', name: 'acme', displayName: 'Acme', environment: 'development', isDefault: false };

    // 1. Control plane & tenant plane path resolution
    expect(win.resolveV1ApiPath('/api/health')).toBe('/api/v1/control/health');
    expect(win.resolveV1ApiPath('/api/apps')).toBe('/api/v1/control/tenants');
    expect(win.resolveV1ApiPath('/api/apps/acme')).toBe('/api/v1/control/tenants/acme');
    expect(win.resolveV1ApiPath('/api/system/database/status')).toBe('/api/v1/control/database/status');
    expect(win.resolveV1ApiPath('/api/collections')).toBe('/api/v1/tenants/acme/datastore/collections');
    expect(win.resolveV1ApiPath('/api/collections/posts/records/rec_1/history?page=1')).toBe('/api/v1/tenants/acme/observability/collections/posts/records/rec_1/history?page=1');
    expect(win.resolveV1ApiPath('/api/logs?page=1')).toBe('/api/v1/tenants/acme/observability/logs?page=1');
    expect(win.resolveV1ApiPath('/api/functions/stats')).toBe('/api/v1/tenants/acme/compute/functions/stats');
    expect(win.resolveV1ApiPath('/api/flows')).toBe('/api/v1/tenants/acme/workflows/flows');
    expect(win.resolveV1ApiPath('/api/queues/stats')).toBe('/api/v1/tenants/acme/messaging/queues/stats');
    expect(win.resolveV1ApiPath('/api/cron/schedules')).toBe('/api/v1/tenants/acme/scheduler/cron/schedules');
    expect(win.resolveV1ApiPath('/api/plugins')).toBe('/api/v1/control/tenants/acme/extensions/plugins');
    expect(win.resolveV1ApiPath('/api/plugins/s3/config')).toBe('/api/v1/control/tenants/acme/extensions/plugins/s3/config');
    expect(win.resolveV1ApiPath('/api/admin/nav-items')).toBe('/api/v1/control/tenants/acme/extensions/nav-items');
    expect(win.resolveV1ApiPath('/api/apps/shop/admin/nav-items')).toBe('/api/v1/control/tenants/shop/extensions/nav-items');
    // Dynamic plugin routes preserved
    expect(win.resolveV1ApiPath('/api/s3/status')).toBe('/api/s3/status');
    expect(win.resolveV1ApiPath('/api/webhooks/status')).toBe('/api/webhooks/status');

    // 2. CloudErrorResponse TENANT_NOT_FOUND resets activeApp to default
    win.state.token = 'admin-jwt';
    win.fetchApps = vi.fn().mockResolvedValue(undefined);
    win.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: () => Promise.resolve({
        error: { code: 'TENANT_NOT_FOUND', message: 'Tenant gone', statusCode: 404, requestId: 'req_t404' },
      }),
    });

    await expect(win.api('/api/collections')).rejects.toMatchObject({
      status: 404,
      code: 'TENANT_NOT_FOUND',
      requestId: 'req_t404',
    });
    expect(win.state.activeApp.name).toBe('default');

    // 3. CloudErrorResponse canonical @nodestackapp/contracts auth codes trigger logout (IAM_TOKEN_EXPIRED, IAM_TOKEN_INVALID, IAM_ADMIN_REQUIRED, IAM_SUPER_ADMIN_REQUIRED)
    const logoutSpy = vi.spyOn(win, 'logout').mockImplementation(() => {
      win.state.token = '';
    });

    for (const [code, status] of [
      ['IAM_TOKEN_EXPIRED', 401],
      ['IAM_TOKEN_INVALID', 401],
      ['IAM_ADMIN_REQUIRED', 403],
      ['IAM_SUPER_ADMIN_REQUIRED', 403],
    ] as const) {
      logoutSpy.mockClear();
      win.state.token = 'admin-jwt';
      win.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status,
        json: () => Promise.resolve({
          error: { code, message: `Rejected with ${code}`, statusCode: status, requestId: `req_${code}` },
        }),
      });

      await expect(win.api('/api/collections')).rejects.toMatchObject({
        status,
        code,
        requestId: `req_${code}`,
      });
      expect(logoutSpy).toHaveBeenCalledTimes(1);
      expect(win.state.token).toBe('');
    }

    // 4. Resource-level IAM_ACCESS_DENIED (403) must NOT force-logout the admin session
    logoutSpy.mockClear();
    win.state.token = 'valid-admin-jwt';
    win.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: () => Promise.resolve({
        error: { code: 'IAM_ACCESS_DENIED', message: 'Forbidden resource', statusCode: 403, requestId: 'req_denied' },
      }),
    });
    await expect(win.api('/api/collections')).rejects.toMatchObject({
      status: 403,
      code: 'IAM_ACCESS_DENIED',
    });
    expect(logoutSpy).not.toHaveBeenCalled();
    expect(win.state.token).toBe('valid-admin-jwt');
  });

  it('bundles admins.js, renders Super-Admins modals with .modal-backdrop, and logs out cleanly on self password reset', async () => {
    const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
    const bundledHtml = AdminUIBundler.bundle(uiDir);
    const dom = new JSDOM(bundledHtml, {
      url: 'http://localhost:8090/_/',
      runScripts: 'dangerously',
      beforeParse(window: any) {
        window.fetch = vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ hasAdmins: true }),
        });
      },
    });
    const win = dom.window as any;
    const doc = win.document;

    expect(typeof win.renderSuperAdminsView).toBe('function');
    expect(typeof win.loadSuperAdmins).toBe('function');
    expect(typeof win.openCreateSuperAdminModal).toBe('function');
    expect(typeof win.openEditSuperAdminModal).toBe('function');
    expect(typeof win.openMyAccountModal).toBe('function');

    win.state.admin = {
      id: 'adm_self_1',
      email: 'self@nodestack.io',
      displayName: 'Self Admin',
      isSuperAdmin: true,
    };
    win.state.token = 'tok_self_1';

    const mockAdmins = [
      {
        id: 'adm_self_1',
        email: 'self@nodestack.io',
        displayName: 'Self Admin',
        disabled: false,
        lastLoginAt: null,
        created: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'adm_other_2',
        email: 'other@nodestack.io',
        displayName: 'Other Admin',
        disabled: false,
        lastLoginAt: null,
        created: '2026-01-02T00:00:00.000Z',
      },
    ];

    const apiCalls: Array<{ path: string; opts?: any }> = [];
    win.api = vi.fn().mockImplementation(async (p: string, opts?: any) => {
      apiCalls.push({ path: p, opts });
      if (p === '/api/v1/control/admins' && (!opts || opts.method === 'GET')) {
        return { items: mockAdmins, totalItems: mockAdmins.length };
      }
      if (p === '/api/v1/control/admins/adm_self_1' && opts?.method === 'PATCH') {
        return { ...mockAdmins[0], displayName: 'Self Updated' };
      }
      return {};
    });

    // 1. Load & render Super-Admins view
    await win.loadSuperAdmins();
    const mount = doc.getElementById('page-view-admins');
    expect(mount?.textContent).toContain('self@nodestack.io');
    expect(mount?.textContent).toContain('other@nodestack.io');

    // 2. Create modal uses .modal-backdrop (never .modal-overlay)
    win.openCreateSuperAdminModal();
    expect(doc.querySelector('#modal-root .modal-backdrop')).not.toBeNull();
    expect(doc.querySelector('#modal-root .modal-overlay')).toBeNull();
    expect(doc.querySelector('#modal-root [role="dialog"]')).not.toBeNull();

    // 3. My Account modal uses .modal-backdrop
    win.openMyAccountModal();
    expect(doc.querySelector('#modal-root .modal-backdrop')).not.toBeNull();
    expect(doc.querySelector('#modal-root .modal-overlay')).toBeNull();

    // 4. Edit modal self password reset triggers logout() directly instead of re-fetching /admins
    const logoutSpy = vi.spyOn(win, 'logout').mockImplementation(() => {
      win.state.token = '';
    });
    win.openEditSuperAdminModal('adm_self_1');
    expect(doc.querySelector('#modal-root .modal-backdrop')).not.toBeNull();
    (doc.getElementById('edit-admin-name') as HTMLInputElement).value = 'Self Updated';
    (doc.getElementById('edit-admin-password') as HTMLInputElement).value = 'BrandNewPassword123!';

    apiCalls.length = 0;
    await win.submitEditSuperAdmin({ preventDefault: () => {} }, 'adm_self_1');
    expect(logoutSpy).toHaveBeenCalledTimes(1);
    expect(apiCalls.map((c) => `${c.opts?.method || 'GET'} ${c.path}`)).toEqual([
      'PATCH /api/v1/control/admins/adm_self_1',
    ]);
  });
});
