import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import { JSDOM } from 'jsdom';
import { AdminUIBundler } from '../src/gateway/admin/AdminUIBundler';

describe('Navigation, Spatial Awareness & Wayfinding', () => {
  const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');

  function createTestDOM(options: {
    collections?: any[];
    activeNav?: string;
    activeCollection?: any;
    collectionTab?: string;
  } = {}) {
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

    win.api = vi.fn().mockImplementation(async () => ({
      items: [],
      totalItems: 0,
      totalPages: 1,
    }));

    const mockCollections = options.collections || [
      { name: 'products', type: 'base', system: false, schema: [] },
      { name: 'users', type: 'auth', system: false, schema: [] },
      { name: 'orders', type: 'base', system: false, schema: [] },
      { name: '_admins', type: 'auth', system: true, schema: [] },
    ];

    win.state.collections = mockCollections;
    win.state.activeNav = options.activeNav || 'home';
    win.state.activeCollection = options.activeCollection || null;
    win.state.collectionTab = options.collectionTab || 'records';

    win.renderCollectionsList();
    win.updateBreadcrumbs();

    return { dom, win, doc, mockCollections };
  }

  describe('Sidebar Collection Filter & Categorization', () => {
    it('should group collections into User Collections and System Tables (_admins)', () => {
      const { doc } = createTestDOM();

      const userGroup = doc.getElementById('group-user-collections');
      const systemGroup = doc.getElementById('group-system-tables');
      expect(userGroup).not.toBeNull();
      expect(systemGroup).not.toBeNull();

      // Check header titles and counts
      expect(userGroup.textContent).toContain('User Collections');
      expect(userGroup.querySelector('.collection-group-count').textContent).toBe('3');

      expect(systemGroup.textContent).toContain('System Tables');
      expect(systemGroup.querySelector('.collection-group-count').textContent).toBe('1');

      // Check user items container
      const userItems = doc.querySelectorAll('#group-items-user .collection-item');
      expect(userItems.length).toBe(3);
      const userNames = Array.from(userItems).map((el: any) => el.textContent.trim());
      expect(userNames.some(t => t.includes('products'))).toBe(true);
      expect(userNames.some(t => t.includes('users'))).toBe(true);
      expect(userNames.some(t => t.includes('orders'))).toBe(true);

      // Check system items container
      const systemItems = doc.querySelectorAll('#group-items-system .collection-item');
      expect(systemItems.length).toBe(1);
      expect(systemItems[0].textContent).toContain('_admins');
    });

    it('should filter collections dynamically when typing into collection-filter-input', () => {
      const { win, doc } = createTestDOM();
      const input = doc.getElementById('collection-filter-input') as HTMLInputElement;
      const clearBtn = doc.getElementById('collection-filter-clear-btn') as HTMLElement;

      expect(input).not.toBeNull();
      expect(clearBtn.style.display).toBe('none');

      // 1. Type "ord" -> matches "orders" in user collections, 0 in system
      input.value = 'ord';
      win.handleCollectionFilterInput('ord');

      expect(win.state.collectionFilterTerm).toBe('ord');
      expect(clearBtn.style.display).toBe('inline-flex');

      let userItems = doc.querySelectorAll('#group-items-user .collection-item');
      let systemItems = doc.querySelectorAll('#group-items-system .collection-item');
      expect(userItems.length).toBe(1);
      expect(userItems[0].textContent).toContain('orders');
      expect(systemItems.length).toBe(0);
      expect(doc.querySelector('#group-items-system .collection-group-empty')?.textContent).toContain('No matching system tables');

      // 2. Type "admin" -> matches "_admins" in system tables, 0 in user collections
      input.value = 'admin';
      win.handleCollectionFilterInput('admin');

      userItems = doc.querySelectorAll('#group-items-user .collection-item');
      systemItems = doc.querySelectorAll('#group-items-system .collection-item');
      expect(userItems.length).toBe(0);
      expect(doc.querySelector('#group-items-user .collection-group-empty')?.textContent).toContain('No matching collections');
      expect(systemItems.length).toBe(1);
      expect(systemItems[0].textContent).toContain('_admins');

      // 3. Clear filter using clear button
      clearBtn.click();
      expect(win.state.collectionFilterTerm).toBe('');
      expect(input.value).toBe('');
      expect(clearBtn.style.display).toBe('none');

      userItems = doc.querySelectorAll('#group-items-user .collection-item');
      systemItems = doc.querySelectorAll('#group-items-system .collection-item');
      expect(userItems.length).toBe(3);
      expect(systemItems.length).toBe(1);
    });

    it('should collapse and expand collection sections when clicking section headers', () => {
      const { win, doc } = createTestDOM();

      const userHeader = doc.querySelector('#group-user-collections .collection-group-header') as HTMLElement;
      const systemHeader = doc.querySelector('#group-system-tables .collection-group-header') as HTMLElement;
      const userItemsBox = doc.getElementById('group-items-user') as HTMLElement;
      const systemItemsBox = doc.getElementById('group-items-system') as HTMLElement;

      expect(userItemsBox.classList.contains('collapsed')).toBe(false);
      expect(userHeader.getAttribute('aria-expanded')).toBe('true');
      expect(userHeader.getAttribute('aria-controls')).toBe('group-items-user');

      expect(systemItemsBox.classList.contains('collapsed')).toBe(false);
      expect(systemHeader.getAttribute('aria-expanded')).toBe('true');
      expect(systemHeader.getAttribute('aria-controls')).toBe('group-items-system');

      // Click to collapse
      userHeader.click();
      expect(win.state.collapsedSections.user).toBe(true);
      const userItemsBoxAfter = doc.getElementById('group-items-user') as HTMLElement;
      const userHeaderAfter = doc.querySelector('#group-user-collections .collection-group-header') as HTMLElement;
      expect(userItemsBoxAfter.classList.contains('collapsed')).toBe(true);
      expect(userHeaderAfter.getAttribute('aria-expanded')).toBe('false');

      // Click again to expand
      userHeaderAfter.click();
      expect(win.state.collapsedSections.user).toBe(false);
      const userItemsBoxExpanded = doc.getElementById('group-items-user') as HTMLElement;
      const userHeaderExpanded = doc.querySelector('#group-user-collections .collection-group-header') as HTMLElement;
      expect(userItemsBoxExpanded.classList.contains('collapsed')).toBe(false);
      expect(userHeaderExpanded.getAttribute('aria-expanded')).toBe('true');
    });

    it('should fix active state bug: clicking a collection removes .active from Observability and Snapshots tabs', async () => {
      const { win, doc } = createTestDOM();

      // Selecting legacy 'analytics' or 'logs' activates Observability (nav-logs)
      await win.selectNav('analytics');
      expect(doc.getElementById('nav-analytics')).toBeNull();
      expect(doc.getElementById('nav-logs')?.classList.contains('active')).toBe(true);
      expect(doc.getElementById('nav-snapshots')?.classList.contains('active')).toBe(false);

      // Now click/select "products" collection
      await win.selectCollection('products');

      // Observability must NOT have .active anymore!
      expect(doc.getElementById('nav-logs')?.classList.contains('active')).toBe(false);
      expect(doc.getElementById('nav-snapshots')?.classList.contains('active')).toBe(false);
      expect(doc.getElementById('nav-home')?.classList.contains('active')).toBe(false);
      expect(doc.getElementById('nav-settings')).toBeNull();

      // Products collection item must have .active
      const activeColItem = doc.querySelector('.collection-item.active');
      expect(activeColItem).not.toBeNull();
      expect(activeColItem?.textContent).toContain('products');

      // Now switch to Snapshots tab
      await win.selectNav('snapshots');
      expect(doc.getElementById('nav-snapshots')?.classList.contains('active')).toBe(true);
      expect(doc.querySelector('.collection-item.active')).toBeNull();

      // Select "_admins" collection
      await win.selectCollection('_admins');
      expect(doc.getElementById('nav-snapshots')?.classList.contains('active')).toBe(false);
      expect(doc.getElementById('nav-logs')?.classList.contains('active')).toBe(false);
      const adminColItem = doc.querySelector('.collection-item.active');
      expect(adminColItem?.textContent).toContain('_admins');
    });

    it('should have primary sidebar navigation items in order: Overview, Collections, IAM, Webhooks, Functions, Flows, Queues, Schedules, Plugins, Snapshots, Database, Observability', () => {
      const { doc } = createTestDOM();

      const topNav = doc.querySelector('.sidebar > div[style*="flex-direction: column"]') as HTMLElement;
      const navItems = Array.from(topNav.querySelectorAll('.sidebar-nav-item')).map((el: any) => ({
        id: el.id,
        label: el.querySelector('span')?.textContent?.trim(),
      }));

      expect(navItems).toEqual([
        { id: 'nav-home', label: 'Overview' },
        { id: 'nav-collections', label: 'Collections' },
        { id: 'nav-auth', label: 'IAM' },
        { id: 'nav-webhooks', label: 'Webhooks' },
        { id: 'nav-functions', label: 'Functions' },
        { id: 'nav-flows', label: 'Flows' },
        { id: 'nav-queues', label: 'Queues' },
        { id: 'nav-schedules', label: 'Schedules' },
        { id: 'nav-plugins', label: 'Plugins' },
        { id: 'nav-snapshots', label: 'Snapshots' },
        { id: 'sidebar-database-link', label: 'Database' },
        { id: 'nav-logs', label: 'Observability' },
      ]);
    });

    it('should have removed System Info item and page view completely from DOM', () => {
      const { doc } = createTestDOM();

      expect(doc.getElementById('nav-settings')).toBeNull();
      expect(doc.getElementById('page-view-settings')).toBeNull();
      expect(doc.querySelector('.sidebar-bottom')?.textContent).not.toContain('System Info');
    });

    it('should render a single unified header above the separated collapsible sidebar with user/logout in the top right', () => {
      const { win, doc } = createTestDOM();

      // 1. Unified header is a direct top-level child of #app and holds brand, toggle, breadcrumbs, app switcher, and user menu
      const header = doc.querySelector('#app > header#app-header.top-bar') as HTMLElement;
      expect(header).not.toBeNull();
      expect(header.querySelector('.brand-logo')).not.toBeNull();
      expect(header.querySelector('#btn-sidebar-toggle')).not.toBeNull();
      expect(header.querySelector('#breadcrumb-trail')).not.toBeNull();
      expect(header.querySelector('#app-switcher-wrapper')).not.toBeNull();
      expect(header.querySelector('#btn-command-palette-trigger')).not.toBeNull();

      // 2. Left sidebar is separated inside .app-shell-body alongside main.main-content and has no brand header or logout
      const shellBody = doc.querySelector('#app > .app-shell-body') as HTMLElement;
      expect(shellBody).not.toBeNull();
      const sidebar = shellBody.querySelector(':scope > aside#app-sidebar.sidebar') as HTMLElement;
      const mainContent = shellBody.querySelector(':scope > main.main-content') as HTMLElement;
      expect(sidebar).not.toBeNull();
      expect(mainContent).not.toBeNull();
      expect(sidebar.querySelector('.brand')).toBeNull();
      expect(sidebar.querySelector('#admin-user-email')).toBeNull();
      expect(sidebar.textContent).not.toContain('Logout');

      // 3. User/Logout control is in the top-right group of the unified header
      const rightGroup = header.querySelector('.top-bar-right-group') as HTMLElement;
      expect(rightGroup).not.toBeNull();
      const userTrigger = rightGroup.querySelector('#btn-user-menu') as HTMLButtonElement;
      const userPopover = rightGroup.querySelector('#user-menu-popover') as HTMLElement;
      const logoutBtn = rightGroup.querySelector('#btn-header-logout') as HTMLButtonElement;
      expect(userTrigger).not.toBeNull();
      expect(userPopover).not.toBeNull();
      expect(logoutBtn).not.toBeNull();
      expect(userPopover.style.display).toBe('none');

      // Update admin identity & verify top-right display
      win.state.admin = { email: 'admin@example.com' };
      win.updateAdminUserUI();
      expect(doc.getElementById('admin-user-email')?.textContent).toBe('admin@example.com');
      expect(doc.getElementById('user-menu-email')?.textContent).toBe('admin@example.com');
      expect(doc.getElementById('user-avatar-initial')?.textContent).toBe('A');

      // Open user menu, close on Escape, reopen and trigger logout
      userTrigger.click();
      expect(userPopover.style.display).toBe('block');
      expect(userTrigger.getAttribute('aria-expanded')).toBe('true');

      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(userPopover.style.display).toBe('none');
      expect(userTrigger.getAttribute('aria-expanded')).toBe('false');

      const logoutSpy = vi.spyOn(win, 'logout').mockImplementation(() => {});
      userTrigger.click();
      logoutBtn.click();
      expect(userPopover.style.display).toBe('none');
      expect(logoutSpy).toHaveBeenCalledTimes(1);
    });

    it('should collapse and expand the left sidebar into icon-only mode with persistence, tooltips, and Ctrl+B shortcut', () => {
      const { win, doc } = createTestDOM();

      const toggleBtn = doc.getElementById('btn-sidebar-toggle') as HTMLButtonElement;
      const sidebar = doc.getElementById('app-sidebar') as HTMLElement;
      const tooltip = doc.getElementById('sidebar-tooltip') as HTMLElement;

      expect(win.isSidebarCollapsed()).toBe(false);
      expect(sidebar.classList.contains('collapsed')).toBe(false);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

      // Collapse via button click
      toggleBtn.click();
      expect(win.isSidebarCollapsed()).toBe(true);
      expect(doc.documentElement.classList.contains('sidebar-collapsed')).toBe(true);
      expect(sidebar.classList.contains('collapsed')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(toggleBtn.getAttribute('aria-label')).toBe('Expand sidebar');
      expect(win.localStorage.getItem('nodestack_sidebar_collapsed')).toBe('true');

      // Hovering a nav item in collapsed mode displays the floating tooltip with label & badge
      const collectionsNav = doc.getElementById('nav-collections') as HTMLElement;
      collectionsNav.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true }));
      expect(tooltip.classList.contains('is-visible')).toBe(true);
      expect(tooltip.textContent).toContain('Collections');
      expect(tooltip.textContent).toContain('4');

      // Single collapsed theme button cycles round-robin: system -> light -> dark -> system
      const cycleBtn = doc.getElementById('btn-theme-cycle') as HTMLButtonElement;
      expect(cycleBtn).not.toBeNull();
      win.setTheme('system');
      expect(cycleBtn.getAttribute('data-tooltip')).toBe('Theme: Auto');
      cycleBtn.click();
      expect(doc.documentElement.getAttribute('data-theme')).toBe('light');
      expect(cycleBtn.getAttribute('data-tooltip')).toBe('Theme: Light');
      cycleBtn.click();
      expect(doc.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(cycleBtn.getAttribute('data-tooltip')).toBe('Theme: Dark');
      cycleBtn.click();
      expect(doc.documentElement.getAttribute('data-theme')).toBe('system');
      expect(cycleBtn.getAttribute('data-tooltip')).toBe('Theme: Auto');

      // Expand via Ctrl+B shortcut
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
      expect(win.isSidebarCollapsed()).toBe(false);
      expect(sidebar.classList.contains('collapsed')).toBe(false);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
      expect(win.localStorage.getItem('nodestack_sidebar_collapsed')).toBe('false');
      expect(tooltip.classList.contains('is-visible')).toBe(false);
    });

    it('should display system uptime in the Analytics header', async () => {
      const { win, doc } = createTestDOM();

      win.api = vi.fn().mockImplementation(async (path: string) => {
        if (path === '/api/metrics') {
          return {
            database: { totalRecords: 120, sizeFormatted: '1.2 MB', collectionsBreakdown: [] },
            realtime: { connectedClients: 3 },
            traffic24h: { totalRequests: 500, series: [] },
            system: { uptime: 3665 },
          };
        }
        return {};
      });

      await win.selectNav('logs');
      const uptimeTag = doc.getElementById('analytics-uptime-tag');
      const uptimeVal = doc.getElementById('analytics-uptime-val');

      expect(win.state.activeNav).toBe('logs');
      expect(win.auditState.subTab).toBe('metrics');
      expect(uptimeTag).not.toBeNull();
      expect(uptimeVal).not.toBeNull();
      expect(uptimeVal?.textContent).toBe('1h 1m 5s');
      expect(uptimeTag?.getAttribute('title')).toContain('3665 seconds');
    });
  });

  describe('Breadcrumb Top Bar Navigation', () => {
    it('should render "NodeStack / Collections / products / Records" when in collection records view', async () => {
      const { win, doc } = createTestDOM();

      await win.selectCollection('products');
      win.switchCollectionTab('records');

      const trail = doc.getElementById('breadcrumb-trail') as HTMLElement;
      expect(trail).not.toBeNull();

      const items = Array.from(trail.querySelectorAll('.breadcrumb-item')).map((el: any) => el.textContent.replace('/', '').trim());
      expect(items).toEqual(['NodeStack', 'Collections', 'products', 'Records']);

      // The last item (Records) should be active
      const activeItem = trail.querySelector('.breadcrumb-item.active');
      expect(activeItem?.textContent).toBe('Records');
    });

    it('should render "NodeStack / Collections / products / Schema & Rules" when in schema view', async () => {
      const { win, doc } = createTestDOM();

      await win.selectCollection('products');
      win.switchCollectionTab('schema');

      const trail = doc.getElementById('breadcrumb-trail') as HTMLElement;
      expect(trail).not.toBeNull();

      const items = Array.from(trail.querySelectorAll('.breadcrumb-item')).map((el: any) => el.textContent.replace('/', '').trim());
      expect(items).toEqual(['NodeStack', 'Collections', 'products', 'Schema & Rules']);

      const activeItem = trail.querySelector('.breadcrumb-item.active');
      expect(activeItem?.textContent).toBe('Schema & Rules');
    });

    it('should navigate when breadcrumb ancestor links are clicked', async () => {
      const { win, doc } = createTestDOM();

      await win.selectCollection('products');
      win.switchCollectionTab('schema');

      // Click "NodeStack" breadcrumb link
      const nodeStackLink = doc.querySelector('.breadcrumb-trail a.breadcrumb-link') as HTMLElement;
      expect(nodeStackLink).not.toBeNull();
      expect(nodeStackLink.textContent).toBe('NodeStack');

      nodeStackLink.click();
      expect(win.state.activeNav).toBe('home');
      expect(win.state.activeCollection).toBeNull();

      const homeTrail = doc.getElementById('breadcrumb-trail') as HTMLElement;
      expect(homeTrail.textContent).toContain('NodeStack');
      expect(homeTrail.textContent).toContain('Overview');
    });

    it('should render collection action items in the view\'s own header inside the detail pane, not in the tabs bar', async () => {
      const { win, doc } = createTestDOM();

      await win.selectCollection('products');
      win.switchCollectionTab('records');

      // Top collection-actions bar in tabs-bar must be empty
      const topColActions = doc.getElementById('collection-actions');
      expect(topColActions?.innerHTML.trim()).toBe('');

      // Records view header inside detail pane must contain the record actions
      const detailPane = doc.getElementById('collections-detail-pane');
      const recordsHeader = detailPane?.querySelector('.collection-view-header');
      expect(recordsHeader).not.toBeNull();
      expect(recordsHeader?.textContent).toContain('products');
      expect(recordsHeader?.textContent).toContain('+ New Record');
      expect(recordsHeader?.textContent).toContain('Import CSV');
      expect(recordsHeader?.textContent).toContain('Generate Mock Data');
      expect(recordsHeader?.textContent).toContain('Export');

      // Switch to schema tab
      win.switchCollectionTab('schema');

      // Top collection-actions bar in tabs-bar must remain empty
      expect(topColActions?.innerHTML.trim()).toBe('');

      // Schema view header inside detail pane must contain schema actions
      const schemaHeader = detailPane?.querySelector('.collection-view-header');
      expect(schemaHeader).not.toBeNull();
      expect(schemaHeader?.textContent).toContain('products Schema & Rules');
      expect(schemaHeader?.textContent).toContain('Save Schema');
      expect(schemaHeader?.textContent).toContain('Delete Collection');
    });

    it('should switch back to records tab when collection name link is clicked from schema tab', async () => {
      const { win, doc } = createTestDOM();

      await win.selectCollection('products');
      win.switchCollectionTab('schema');
      expect(win.state.collectionTab).toBe('schema');

      // In schema tab, "products" in breadcrumb should be a link back to records
      const links = doc.querySelectorAll('.breadcrumb-trail a.breadcrumb-link');
      const productsLink = Array.from(links).find((el: any) => el.textContent === 'products') as HTMLElement;
      expect(productsLink).toBeDefined();

      productsLink.click();
      expect(win.state.collectionTab).toBe('records');

      const trail = doc.getElementById('breadcrumb-trail') as HTMLElement;
      expect(trail.textContent).toContain('Records');
    });

    it('should keep active tab button in sync with Records Data Grid when navigating away from Schema tab and back to a collection', async () => {
      const { win, doc } = createTestDOM();

      await win.selectCollection('products');
      win.switchCollectionTab('schema');
      expect(win.state.collectionTab).toBe('schema');
      expect(doc.getElementById('tab-schema')?.classList.contains('active')).toBe(true);
      expect(doc.getElementById('tab-records')?.classList.contains('active')).toBe(false);

      // Navigate away to Collections hub and then to Home, then back to a collection
      await win.selectNav('collections');
      await win.selectNav('home');
      await win.selectCollection('orders');

      expect(win.state.collectionTab).toBe('records');
      expect(doc.getElementById('tab-records')?.classList.contains('active')).toBe(true);
      expect(doc.getElementById('tab-schema')?.classList.contains('active')).toBe(false);
    });

    it('should hide #view-title in top header and show Edit SQL View breadcrumb when opening View Designer', () => {
      const { win, doc } = createTestDOM({
        collections: [
          {
            name: 'manager_order_insights',
            type: 'view',
            system: false,
            schema: [],
            options: { viewQueries: { sqlite: 'SELECT 1 AS id' } },
          },
        ],
      });

      win.openViewDesigner({
        mode: 'edit',
        existingCol: {
          name: 'manager_order_insights',
          type: 'view',
          options: { viewQueries: { sqlite: 'SELECT 1 AS id' } },
        },
      });

      expect(doc.getElementById('view-title')?.style.display).toBe('none');
      const items = Array.from(doc.querySelectorAll('#breadcrumb-trail .breadcrumb-item')).map((el: any) =>
        el.textContent.replace('/', '').trim()
      );
      expect(items).toEqual(['NodeStack', 'Collections', 'manager_order_insights', 'Edit SQL View']);
    });

    it('should render "NodeStack / Observability / <SubTab>" breadcrumbs in Observability views', async () => {
      const { win, doc } = createTestDOM();

      await win.selectNav('logs');

      const trail = doc.getElementById('breadcrumb-trail') as HTMLElement;
      expect(trail).not.toBeNull();

      let items = Array.from(trail.querySelectorAll('.breadcrumb-item')).map((el: any) => el.textContent.replace('/', '').trim());
      expect(items).toEqual(['NodeStack', 'Observability', 'Metrics']);
      expect(doc.getElementById('view-title')?.textContent).toBe('Observability');

      win.switchLogsSubTab('traffic');
      items = Array.from(trail.querySelectorAll('.breadcrumb-item')).map((el: any) => el.textContent.replace('/', '').trim());
      expect(items).toEqual(['NodeStack', 'Observability', 'Logs']);

      win.switchLogsSubTab('audit');
      items = Array.from(trail.querySelectorAll('.breadcrumb-item')).map((el: any) => el.textContent.replace('/', '').trim());
      expect(items).toEqual(['NodeStack', 'Observability', 'Audit Trail']);
    });
  });

  describe('Global Command Palette (Ctrl + K / Cmd + K)', () => {
    it('should toggle command palette on Ctrl+K and Cmd+K keydown', () => {
      const { win, doc } = createTestDOM();

      expect(doc.getElementById('command-palette-backdrop')).toBeNull();

      // Press Ctrl+K
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
      expect(doc.getElementById('command-palette-backdrop')).not.toBeNull();
      expect(doc.getElementById('command-palette-input')).not.toBeNull();

      // Press Ctrl+K again to toggle closed
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
      expect(doc.getElementById('command-palette-backdrop')).toBeNull();

      // Press Cmd+K (metaKey)
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
      expect(doc.getElementById('command-palette-backdrop')).not.toBeNull();

      // Press Escape to close
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(doc.getElementById('command-palette-backdrop')).toBeNull();
    });

    it('should jump to users collection when typing "users" and pressing Enter', async () => {
      const { win, doc } = createTestDOM();

      win.openCommandPalette();
      const input = doc.getElementById('command-palette-input') as HTMLInputElement;

      // Type "users"
      input.value = 'users';
      win.handleCommandPaletteInput('users');

      const results = doc.querySelectorAll('.command-palette-item');
      expect(results.length).toBeGreaterThan(0);

      // Top result should be "users" collection
      const topTitle = results[0].querySelector('.command-palette-item-title')?.textContent;
      expect(topTitle).toBe('users');

      // Press Enter
      input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      // Palette should close and active collection should be "users"
      expect(doc.getElementById('command-palette-backdrop')).toBeNull();
      expect(win.state.activeCollection?.name).toBe('users');
      expect(win.state.activeNav).toBe('collection');
    });

    it('should jump to Observability Metrics when typing "metrics" and pressing Enter', async () => {
      const { win, doc } = createTestDOM();

      win.openCommandPalette();
      const input = doc.getElementById('command-palette-input') as HTMLInputElement;

      // Type "metrics"
      input.value = 'metrics';
      win.handleCommandPaletteInput('metrics');

      const results = doc.querySelectorAll('.command-palette-item');
      expect(results.length).toBeGreaterThan(0);

      // Top result should be "Observability"
      const topTitle = results[0].querySelector('.command-palette-item-title')?.textContent;
      expect(topTitle).toBe('Observability');

      // Press Enter
      input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      // Palette should close and active nav should be "logs" (Metrics subtab)
      expect(doc.getElementById('command-palette-backdrop')).toBeNull();
      expect(win.state.activeNav).toBe('logs');
      expect(win.auditState.subTab).toBe('metrics');
    });

    it('should jump to Observability when typing "audit" and pressing Enter', async () => {
      const { win, doc } = createTestDOM();

      win.openCommandPalette();
      const input = doc.getElementById('command-palette-input') as HTMLInputElement;

      // Type "audit"
      input.value = 'audit';
      win.handleCommandPaletteInput('audit');

      const results = doc.querySelectorAll('.command-palette-item');
      expect(results.length).toBeGreaterThan(0);

      // Top result should be "Observability"
      const topTitle = results[0].querySelector('.command-palette-item-title')?.textContent;
      expect(topTitle).toBe('Observability');

      // Press Enter
      input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      // Palette should close and active nav should be "logs"
      expect(doc.getElementById('command-palette-backdrop')).toBeNull();
      expect(win.state.activeNav).toBe('logs');
    });

    it('should trigger current collection export when typing "export" and pressing Enter', async () => {
      const { win, doc } = createTestDOM();

      // Select "products" collection first
      await win.selectCollection('products');

      win.exportData = vi.fn();

      win.openCommandPalette();
      const input = doc.getElementById('command-palette-input') as HTMLInputElement;

      // Type "export"
      input.value = 'export';
      win.handleCommandPaletteInput('export');

      const results = doc.querySelectorAll('.command-palette-item');
      expect(results.length).toBeGreaterThan(0);

      const topTitle = results[0].querySelector('.command-palette-item-title')?.textContent;
      expect(topTitle).toContain('Export products');

      // Press Enter
      input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      expect(doc.getElementById('command-palette-backdrop')).toBeNull();
      expect(win.exportData).toHaveBeenCalledWith('json');
    });

    it('should open New Collection modal when typing "new" and pressing Enter', () => {
      const { win, doc } = createTestDOM();

      win.openNewCollectionModal = vi.fn();

      win.openCommandPalette();
      const input = doc.getElementById('command-palette-input') as HTMLInputElement;

      // Type "new"
      input.value = 'new';
      win.handleCommandPaletteInput('new');

      const results = doc.querySelectorAll('.command-palette-item');
      expect(results.length).toBeGreaterThan(0);

      const topTitle = results[0].querySelector('.command-palette-item-title')?.textContent;
      expect(topTitle).toBe('New Collection');

      // Press Enter
      input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

      expect(doc.getElementById('command-palette-backdrop')).toBeNull();
      expect(win.openNewCollectionModal).toHaveBeenCalled();
    });

    it('should support arrow key and hover navigation inside the command palette with semantic ARIA updates', () => {
      const { win, doc } = createTestDOM();

      win.openCommandPalette();
      const input = doc.getElementById('command-palette-input') as HTMLInputElement;
      const listbox = doc.getElementById('command-palette-results') as HTMLElement;

      expect(input.getAttribute('role')).toBe('combobox');
      expect(input.getAttribute('aria-autocomplete')).toBe('list');
      expect(input.getAttribute('aria-expanded')).toBe('true');
      expect(input.getAttribute('aria-haspopup')).toBe('listbox');
      expect(input.getAttribute('aria-controls')).toBe('command-palette-results');
      expect(input.getAttribute('aria-activedescendant')).toBe('command-palette-item-0');

      expect(listbox.getAttribute('role')).toBe('listbox');
      expect(listbox.getAttribute('aria-label')).toBe('Commands and collections');

      const items = doc.querySelectorAll('.command-palette-item');
      expect(items.length).toBeGreaterThan(2);

      // Verify item roles and initial selection
      expect(items[0].getAttribute('role')).toBe('option');
      expect(items[0].getAttribute('id')).toBe('command-palette-item-0');
      expect(items[0].getAttribute('aria-selected')).toBe('true');
      expect(items[0].classList.contains('selected')).toBe(true);

      expect(items[1].getAttribute('role')).toBe('option');
      expect(items[1].getAttribute('id')).toBe('command-palette-item-1');
      expect(items[1].getAttribute('aria-selected')).toBe('false');
      expect(items[1].classList.contains('selected')).toBe(false);

      // Arrow Down moves to item 1
      input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(items[0].classList.contains('selected')).toBe(false);
      expect(items[0].getAttribute('aria-selected')).toBe('false');
      expect(items[1].classList.contains('selected')).toBe(true);
      expect(items[1].getAttribute('aria-selected')).toBe('true');
      expect(input.getAttribute('aria-activedescendant')).toBe('command-palette-item-1');

      // Arrow Up moves back to item 0
      input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      expect(items[0].classList.contains('selected')).toBe(true);
      expect(items[0].getAttribute('aria-selected')).toBe('true');
      expect(items[1].classList.contains('selected')).toBe(false);
      expect(items[1].getAttribute('aria-selected')).toBe('false');
      expect(input.getAttribute('aria-activedescendant')).toBe('command-palette-item-0');

      // Mouse hover on item 2 via setCommandPaletteActiveIndex
      win.setCommandPaletteActiveIndex(2);
      expect(items[2].classList.contains('selected')).toBe(true);
      expect(items[2].getAttribute('aria-selected')).toBe('true');
      expect(items[0].getAttribute('aria-selected')).toBe('false');
      expect(input.getAttribute('aria-activedescendant')).toBe('command-palette-item-2');
    });

    it('should stop Escape propagation so pressing Escape in command palette closes only palette, not underlying record drawer', async () => {
      const { win, doc } = createTestDOM();

      // Open a collection and its records view
      await win.selectCollection('products');
      win.state.records = [{ id: 'prod_01', title: 'Test Product', created: '2026-01-01' }];
      win.renderRecordsView();
      win.renderRecordsTable();

      // Open the record detail drawer (which attaches window-level Escape handler)
      win.openRecordDrawer('prod_01');
      expect(win.state.selectedRecordId).toBe('prod_01');
      expect(doc.getElementById('record-drawer-panel')).not.toBeNull();

      // Now open command palette over the drawer
      win.openCommandPalette();
      expect(doc.getElementById('command-palette-backdrop')).not.toBeNull();
      const paletteInput = doc.getElementById('command-palette-input') as HTMLInputElement;

      // Press Escape on the palette input
      const escapeEvent = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      paletteInput.dispatchEvent(escapeEvent);

      // Command palette must be closed
      expect(doc.getElementById('command-palette-backdrop')).toBeNull();

      // Record drawer must STILL BE OPEN!
      expect(win.state.selectedRecordId).toBe('prod_01');
      expect(doc.getElementById('record-drawer-panel')).not.toBeNull();

      // A subsequent Escape now closes the record drawer
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(win.state.selectedRecordId).toBeNull();
      const panel = doc.getElementById('record-drawer-panel');
      expect(panel?.classList.contains('open')).toBe(false);
    });
  });

  describe('Overview Page Hub & Vitals', () => {
    it('should render 12 KPI vital cards including IAM Users, Webhooks, Functions, Flows, Queues, Schedules, API Keys, and Plugins and exclude Quick Access Collections table', () => {
      const { win, doc } = createTestDOM({ activeNav: 'home' });
      win.renderHomeView();

      // Verify 12 KPI vitals are present (3x4 balanced responsive grid)
      expect(doc.getElementById('home-stat-collections')).not.toBeNull();
      expect(doc.getElementById('home-stat-records')).not.toBeNull();
      expect(doc.getElementById('home-stat-size')).not.toBeNull();
      expect(doc.getElementById('home-stat-iam-users')).not.toBeNull();
      expect(doc.getElementById('home-stat-realtime')).not.toBeNull();
      expect(doc.getElementById('home-stat-webhooks')).not.toBeNull();
      expect(doc.getElementById('home-stat-functions')).not.toBeNull();
      expect(doc.getElementById('home-stat-flows')).not.toBeNull();
      expect(doc.getElementById('home-stat-queues')).not.toBeNull();
      expect(doc.getElementById('home-stat-schedules')).not.toBeNull();
      expect(doc.getElementById('home-stat-api-keys')).not.toBeNull();
      expect(doc.getElementById('home-stat-plugins')).not.toBeNull();
      expect(doc.querySelectorAll('.home-kpi-grid > .home-kpi-card').length).toBe(12);

      // Verify arbitrary Quick Access Collections table is NOT present
      expect(doc.body.innerHTML).not.toContain('Quick Access Collections');
      expect(doc.getElementById('col-count-products')).toBeNull();

      // Verify redundant NodeStack logo & version tag are omitted from Overview status bar (already in unified header)
      const homeView = doc.getElementById('page-view-home');
      expect(homeView?.querySelector('.version-tag')).toBeNull();
      expect(homeView?.querySelector('img[alt="NodeStack"]')).toBeNull();

      // Verify New Collection button is in Starter Accelerators
      const homeTools = doc.querySelector('.home-tools-grid');
      expect(homeTools).not.toBeNull();
      expect(homeTools?.textContent).toContain('New Collection');
    });

    it('should route to flows, queues, schedules, and api-keys views when clicking their overview KPI cards', () => {
      const { win, doc } = createTestDOM({ activeNav: 'home' });
      win.selectNav = vi.fn();
      win.renderHomeView();

      const flowsCard = doc.getElementById('home-stat-flows')?.closest('[onclick*="selectNav"]');
      const queuesCard = doc.getElementById('home-stat-queues')?.closest('[onclick*="selectNav"]');
      const schedulesCard = doc.getElementById('home-stat-schedules')?.closest('[onclick*="selectNav"]');
      const apiKeysCard = doc.getElementById('home-stat-api-keys')?.closest('[onclick*="selectNav"]');
      const iamUsersCard = doc.getElementById('home-stat-iam-users')?.closest('[onclick*="selectNav"]');

      expect(flowsCard).not.toBeNull();
      expect(queuesCard).not.toBeNull();
      expect(schedulesCard).not.toBeNull();
      expect(apiKeysCard).not.toBeNull();
      expect(iamUsersCard).not.toBeNull();

      (flowsCard as HTMLElement)?.click();
      expect(win.selectNav).toHaveBeenCalledWith('flows');

      (queuesCard as HTMLElement)?.click();
      expect(win.selectNav).toHaveBeenCalledWith('queues');

      (schedulesCard as HTMLElement)?.click();
      expect(win.selectNav).toHaveBeenCalledWith('schedules');

      (apiKeysCard as HTMLElement)?.click();
      expect(win.selectNav).toHaveBeenCalledWith('api-keys');

      (iamUsersCard as HTMLElement)?.click();
      expect(win.selectNav).toHaveBeenCalledWith('auth');
    });

    it('should dynamically enrich Schedules and API Keys cards with stats', async () => {
      const { win, doc } = createTestDOM({ activeNav: 'home' });

      win.api = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/api/cron/stats')) {
          return {
            totalSchedules: 4,
            activeSchedules: 3,
            totalRuns: 28,
          };
        }
        if (url.includes('/api/api-keys')) {
          return [
            { id: 'key-1', status: 'active', totalRequests: 50 },
            { id: 'key-2', status: 'active', totalRequests: 25 },
            { id: 'key-3', status: 'revoked', totalRequests: 10 },
          ];
        }
        return {};
      });

      win.renderHomeView();

      // Wait a tick for promises in renderHomeView to resolve
      await new Promise(r => setTimeout(r, 50));

      const schedCount = doc.getElementById('home-stat-schedules')?.textContent;
      const schedSub = doc.getElementById('home-stat-schedules-sub')?.textContent;
      const apiKeysCount = doc.getElementById('home-stat-api-keys')?.textContent;
      const apiKeysSub = doc.getElementById('home-stat-api-keys-sub')?.textContent;

      expect(schedCount).toBe('4');
      expect(schedSub).toBe('3 active • 28 runs');

      expect(apiKeysCount).toBe('3');
      expect(apiKeysSub).toBe('2 active • 85 reqs');
    });

    it('should hide role pill in all-in-one mode, show it for split roles, and hide empty Snapshots row on non-SQLite DBs', async () => {
      const { win, doc } = createTestDOM({ activeNav: 'home' });

      // 1. Default all-in-one role + PostgreSQL DB with no snapshots
      win.databaseState = { status: { provider: 'postgres' } };
      win.state.demo = { hasSnapshot: false, total: 0, snapshots: [] };
      win.api = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/api/health')) return { status: 'ok', role: 'all-in-one' };
        if (url.includes('/api/metrics')) return { database: { provider: 'postgres' } };
        return {};
      });

      win.renderHomeView();
      await new Promise(r => setTimeout(r, 50));

      const rolePill = doc.getElementById('home-status-role-pill') as HTMLElement;
      const snapshotsRow = doc.getElementById('demo-state-home-card') as HTMLElement;
      expect(rolePill.style.display).toBe('none');
      expect(snapshotsRow.style.display).toBe('none');

      // 2. Split role (api-gateway) + SQLite DB should show both
      win.databaseState = { status: { provider: 'sqlite' } };
      win.api = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/api/health')) return { status: 'ok', role: 'api-gateway' };
        if (url.includes('/api/metrics')) return { database: { provider: 'sqlite' } };
        return {};
      });

      win.renderHomeView();
      await new Promise(r => setTimeout(r, 50));

      const rolePill2 = doc.getElementById('home-status-role-pill') as HTMLElement;
      const roleLabel2 = doc.getElementById('home-status-role-label') as HTMLElement;
      const snapshotsRow2 = doc.getElementById('demo-state-home-card') as HTMLElement;
      expect(rolePill2.style.display).toBe('inline-flex');
      expect(roleLabel2.textContent).toBe('api-gateway');
      expect(snapshotsRow2.style.display).not.toBe('none');
    });

    it('should open Import JSON modal when clicking Import JSON button in collections hub', () => {
      const { win, doc } = createTestDOM({ activeNav: 'collections' });
      win.state.activeCollection = null;
      win.renderCollectionsHubView();

      win.openImportJsonModal = vi.fn();

      const importBtn = Array.from(doc.querySelectorAll('button')).find(
        (b: any) => b.textContent?.includes('Import JSON')
      ) as HTMLButtonElement;
      expect(importBtn).toBeDefined();

      importBtn.click();
      expect(win.openImportJsonModal).toHaveBeenCalled();
    });
  });
  describe('HTML5 History API Routing, Deep Linking & History Navigation', () => {
    it('should update browser URL pathname when navigating via selectNav', async () => {
      const { win } = createTestDOM();

      await win.selectNav('collections');
      expect(win.location.pathname).toBe('/_/collections');

      await win.selectNav('functions');
      expect(win.location.pathname).toBe('/_/functions');

      await win.selectNav('webhooks');
      expect(win.location.pathname).toBe('/_/webhooks');

      await win.selectNav('analytics');
      expect(win.location.pathname).toBe('/_/logs/metrics');

      await win.selectNav('snapshots');
      expect(win.location.pathname).toBe('/_/snapshots');

      await win.selectNav('logs');
      expect(win.location.pathname).toBe('/_/logs/metrics');

      win.switchLogsSubTab('traffic');
      expect(win.location.pathname).toBe('/_/logs');

      win.switchLogsSubTab('audit');
      expect(win.location.pathname).toBe('/_/logs/audit');

      await win.selectNav('home');
      expect(win.location.pathname).toBe('/_/');
    });

    it('should update browser URL when selecting a collection and switching tabs', async () => {
      const { win } = createTestDOM();

      await win.selectCollection('products');
      expect(win.location.pathname).toBe('/_/collections/products');

      win.switchCollectionTab('schema');
      expect(win.location.pathname).toBe('/_/collections/products/schema');

      win.switchCollectionTab('records');
      expect(win.location.pathname).toBe('/_/collections/products');
    });

    it('should update browser URL when switching functions and webhooks subtabs', async () => {
      const { win } = createTestDOM();

      await win.selectNav('functions');
      expect(win.location.pathname).toBe('/_/functions');

      win.switchFunctionsTab('logs');
      expect(win.location.pathname).toBe('/_/functions/logs');

      win.switchFunctionsTab('functions');
      expect(win.location.pathname).toBe('/_/functions');

      await win.selectNav('webhooks');
      expect(win.location.pathname).toBe('/_/webhooks');

      win.switchWebhooksTab('deliveries');
      expect(win.location.pathname).toBe('/_/webhooks/deliveries');

      win.switchWebhooksTab('webhooks');
      expect(win.location.pathname).toBe('/_/webhooks');

      await win.selectNav('logs');
      expect(win.location.pathname).toBe('/_/logs/metrics');

      win.switchLogsSubTab('audit');
      expect(win.location.pathname).toBe('/_/logs/audit');

      win.switchLogsSubTab('traffic');
      expect(win.location.pathname).toBe('/_/logs');
    });

    it('should reset to default route and default tab when clicking primary sidebar navigation', async () => {
      const { win } = createTestDOM();

      // 1. Queues: Go to Queues -> Job Inspector -> click Functions -> click Queues
      await win.selectNav('queues');
      expect(win.location.pathname).toBe('/_/queues');
      expect(win.queuesState.subTab).toBe('queues');

      win.switchQueuesTab('jobs');
      expect(win.location.pathname).toBe('/_/queues/jobs');
      expect(win.queuesState.subTab).toBe('jobs');

      await win.selectNav('functions');
      expect(win.location.pathname).toBe('/_/functions');
      expect(win.functionsState.subTab).toBe('functions');

      await win.selectNav('queues');
      expect(win.location.pathname).toBe('/_/queues');
      expect(win.queuesState.subTab).toBe('queues');

      // 2. Functions: Go to Functions -> logs -> click Webhooks -> click Functions
      win.switchFunctionsTab('logs');
      expect(win.location.pathname).toBe('/_/functions/logs');
      expect(win.functionsState.subTab).toBe('logs');

      await win.selectNav('webhooks');
      expect(win.location.pathname).toBe('/_/webhooks');
      expect(win.webhooksState.subTab).toBe('webhooks');

      await win.selectNav('functions');
      expect(win.location.pathname).toBe('/_/functions');
      expect(win.functionsState.subTab).toBe('functions');

      // 3. Webhooks: Go to Webhooks -> deliveries -> click Logs -> click Webhooks
      win.switchWebhooksTab('deliveries');
      expect(win.location.pathname).toBe('/_/webhooks/deliveries');
      expect(win.webhooksState.subTab).toBe('deliveries');

      await win.selectNav('logs');
      expect(win.location.pathname).toBe('/_/logs/metrics');
      expect(win.auditState.subTab).toBe('metrics');

      await win.selectNav('webhooks');
      expect(win.location.pathname).toBe('/_/webhooks');
      expect(win.webhooksState.subTab).toBe('webhooks');

      // 4. Logs: Go to Logs -> audit -> click Home -> click Logs
      win.switchLogsSubTab('audit');
      expect(win.location.pathname).toBe('/_/logs/audit');
      expect(win.auditState.subTab).toBe('audit');

      await win.selectNav('home');
      expect(win.location.pathname).toBe('/_/');

      await win.selectNav('logs');
      expect(win.location.pathname).toBe('/_/logs/metrics');
      expect(win.auditState.subTab).toBe('metrics');

      // 5. Flows: Go to Flows -> executions -> click Home -> click Flows
      await win.selectNav('flows');
      expect(win.location.pathname).toBe('/_/flows');
      expect(win.flowsState.subTab).toBe('flows');

      win.switchFlowsTab('executions');
      expect(win.location.pathname).toBe('/_/flows/executions');
      expect(win.flowsState.subTab).toBe('executions');

      await win.selectNav('home');
      expect(win.location.pathname).toBe('/_/');

      await win.selectNav('flows');
      expect(win.location.pathname).toBe('/_/flows');
      expect(win.flowsState.subTab).toBe('flows');
    });

    it('should parse deep-link URLs on startup via parseUrlAndNavigate and restore matching view', async () => {
      const { win } = createTestDOM();

      // Deep link to functions execution logs
      win.history.pushState(null, '', '/_/functions/logs');
      await win.parseUrlAndNavigate(true);
      expect(win.state.activeNav).toBe('functions');
      expect(win.functionsState.subTab).toBe('logs');

      // Deep link to collection schema tab
      win.history.pushState(null, '', '/_/collections/orders/schema');
      await win.parseUrlAndNavigate(true);
      expect(win.state.activeNav).toBe('collection');
      expect(win.state.activeCollection?.name).toBe('orders');
      expect(win.state.collectionTab).toBe('schema');

      // Deep link to webhooks deliveries
      win.history.pushState(null, '', '/_/webhooks/deliveries');
      await win.parseUrlAndNavigate(true);
      expect(win.state.activeNav).toBe('webhooks');
      expect(win.webhooksState.subTab).toBe('deliveries');

      // Deep link to logs audit trail
      win.history.pushState(null, '', '/_/logs/audit');
      await win.parseUrlAndNavigate(true);
      expect(win.state.activeNav).toBe('logs');
      expect(win.auditState.subTab).toBe('audit');

      // Deep link to logs traffic tab
      win.history.pushState(null, '', '/_/logs');
      await win.parseUrlAndNavigate(true);
      expect(win.state.activeNav).toBe('logs');
      expect(win.auditState.subTab).toBe('traffic');

      // Legacy /_/analytics redirects to Observability -> Metrics
      win.history.pushState(null, '', '/_/analytics');
      await win.parseUrlAndNavigate(true);
      expect(win.state.activeNav).toBe('logs');
      expect(win.auditState.subTab).toBe('metrics');

      // Deep link to root /_/
      win.history.pushState(null, '', '/_/');
      await win.parseUrlAndNavigate(true);
      expect(win.state.activeNav).toBe('home');
      expect(win.state.activeCollection).toBeNull();
    });

    it('should handle browser popstate back/forward navigation and restore views', async () => {
      const { win } = createTestDOM();

      // Start at home
      await win.selectNav('home');
      expect(win.location.pathname).toBe('/_/');

      // Navigate to analytics (redirects to Observability -> Metrics)
      await win.selectNav('analytics');
      expect(win.location.pathname).toBe('/_/logs/metrics');

      // Navigate to snapshots
      await win.selectNav('snapshots');
      expect(win.location.pathname).toBe('/_/snapshots');

      // Simulate browser Back button (async in JSDOM)
      win.history.back();
      await new Promise(r => setTimeout(r, 50));
      expect(win.location.pathname).toBe('/_/logs/metrics');
      expect(win.state.activeNav).toBe('logs');
      expect(win.auditState.subTab).toBe('metrics');

      // Simulate browser Back button again
      win.history.back();
      await new Promise(r => setTimeout(r, 50));
      expect(win.location.pathname).toBe('/_/');
      expect(win.state.activeNav).toBe('home');

      // Simulate browser Forward button
      win.history.forward();
      await new Promise(r => setTimeout(r, 50));
      expect(win.location.pathname).toBe('/_/logs/metrics');
      expect(win.state.activeNav).toBe('logs');

      // Navigate to logs (defaults to metrics) and switch to traffic & audit subtabs
      await win.selectNav('logs');
      expect(win.location.pathname).toBe('/_/logs/metrics');
      expect(win.auditState.subTab).toBe('metrics');
      win.switchLogsSubTab('traffic');
      expect(win.location.pathname).toBe('/_/logs');
      expect(win.auditState.subTab).toBe('traffic');
      win.switchLogsSubTab('audit');
      expect(win.location.pathname).toBe('/_/logs/audit');
      expect(win.auditState.subTab).toBe('audit');

      // Simulate browser Back button to return to logs traffic subtab
      win.history.back();
      await new Promise(r => setTimeout(r, 50));
      expect(win.location.pathname).toBe('/_/logs');
      expect(win.auditState.subTab).toBe('traffic');
    });

    it('should preserve multi-app query parameter ?app=:name across URL changes', async () => {
      const { win } = createTestDOM();

      // Configure active non-default app
      win.state.activeApp = { id: 'app_store', name: 'store', displayName: 'Store App', environment: 'development' };
      win.history.replaceState(null, '', '/_/?app=store');

      await win.selectNav('functions');
      expect(win.location.pathname).toBe('/_/functions');
      expect(win.location.search).toBe('?app=store');

      await win.selectCollection('products');
      expect(win.location.pathname).toBe('/_/collections/products');
      expect(win.location.search).toBe('?app=store');

      win.switchCollectionTab('schema');
      expect(win.location.pathname).toBe('/_/collections/products/schema');
      expect(win.location.search).toBe('?app=store');
    });

    it('should resolve and synchronize state.activeApp from ?app= query parameter on deep link', async () => {
      const { win } = createTestDOM();

      const defaultApp = { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
      const storeApp = { id: 'app_store', name: 'store', displayName: 'Store App', environment: 'development' };
      win.state.apps = [defaultApp, storeApp];
      win.state.activeApp = defaultApp;

      // Deep link directly to /_/functions?app=store
      win.history.pushState(null, '', '/_/functions?app=store');
      await win.parseUrlAndNavigate(true);

      // Verify active application is synchronized to store app
      expect(win.state.activeApp.name).toBe('store');
      expect(win.state.activeApp.displayName).toBe('Store App');
      expect(win.getActiveAppName()).toBe('store');
      expect(win.state.activeNav).toBe('functions');
    });

    it('should fetch apps on deep link if state.apps is not yet populated and synchronize target app', async () => {
      const { win } = createTestDOM();

      const defaultApp = { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
      const storeApp = { id: 'app_store', name: 'store', displayName: 'Store App', environment: 'development' };

      win.state.token = 'test-admin-token';
      win.state.apps = [];
      win.state.activeApp = defaultApp;

      // Mock api() to return apps list when /api/apps is fetched
      const originalApi = win.api;
      win.api = vi.fn().mockImplementation(async (path: string, options: any) => {
        if (path === '/api/apps') {
          return { items: [defaultApp, storeApp] };
        }
        return originalApi(path, options);
      });

      win.history.pushState(null, '', '/_/functions?app=store');
      await win.parseUrlAndNavigate(true);

      expect(win.state.apps.length).toBe(2);
      expect(win.state.activeApp.name).toBe('store');
      expect(win.getActiveAppName()).toBe('store');
      expect(win.state.activeNav).toBe('functions');
    });

    it('should synchronize state.activeApp on back/forward navigation between different apps', async () => {
      const { win } = createTestDOM();

      const defaultApp = { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
      const storeApp = { id: 'app_store', name: 'store', displayName: 'Store App', environment: 'development' };
      win.state.apps = [defaultApp, storeApp];
      win.state.activeApp = defaultApp;

      // Navigate to store app functions
      win.history.pushState(null, '', '/_/functions?app=store');
      await win.parseUrlAndNavigate(false);
      expect(win.state.activeApp.name).toBe('store');
      expect(win.state.activeNav).toBe('functions');

      // Navigate back to default app collections (no ?app= in URL)
      win.history.pushState(null, '', '/_/collections');
      await win.parseUrlAndNavigate(false);
      expect(win.state.activeApp.name).toBe('default');
      expect(win.state.activeNav).toBe('collections');
    });

    it('should update URL with ?app= when switching apps via selectApp', async () => {
      const { win } = createTestDOM();

      const defaultApp = { id: 'app_default', name: 'default', displayName: 'Default App', environment: 'development', isDefault: true };
      const storeApp = { id: 'app_store', name: 'store', displayName: 'Store App', environment: 'development' };
      win.state.apps = [defaultApp, storeApp];
      win.state.activeApp = defaultApp;

      win.history.replaceState(null, '', '/_/functions');

      await win.selectApp('store');
      expect(win.state.activeApp.name).toBe('store');
      expect(win.location.pathname).toBe('/_/functions');
      expect(win.location.search).toBe('?app=store');

      await win.selectApp('default');
      expect(win.state.activeApp.name).toBe('default');
      expect(win.location.pathname).toBe('/_/functions');
      expect(win.location.search).toBe('');
    });
  });

  describe('View Designer Column Picker & Analytics Breakdown Rendering', () => {
    it('only shows projected columns for views in View Designer left-rail column picker', () => {
      const { win, doc } = createTestDOM({
        collections: [
          {
            name: 'orders',
            type: 'base',
            system: false,
            schema: [{ name: 'amount', type: 'number' }],
          },
          {
            name: 'profiles',
            type: 'base',
            system: false,
            schema: [{ name: 'display_name', type: 'text' }],
          },
          {
            name: 'customer_kpis',
            type: 'view',
            system: false,
            schema: [
              { name: 'tier', type: 'select' },
              { name: 'total_spent', type: 'number' },
            ],
          },
          {
            name: 'order_summary',
            type: 'view',
            system: false,
            schema: [
              { name: 'id', type: 'text' },
              { name: 'amount', type: 'number' },
              { name: 'created', type: 'date' },
            ],
          },
        ],
      });

      win.openViewDesigner();

      // Expand collections (including built-in unified IAM _users table) in the left rail
      win.toggleViewDesignerTable('orders');
      win.toggleViewDesignerTable('_users');
      win.toggleViewDesignerTable('profiles');
      win.toggleViewDesignerTable('customer_kpis');
      win.toggleViewDesignerTable('order_summary');

      const tokens = Array.from(doc.querySelectorAll('#vd-tables-list .vd-col-item')).map((el: any) =>
        el.getAttribute('data-token')
      );

      // Base table still includes system columns
      expect(tokens).toContain('orders.id');
      expect(tokens).toContain('orders.amount');
      expect(tokens).toContain('orders.created');
      expect(tokens).toContain('orders.updated');

      // Unified IAM _users table includes safe non-credential columns (never passwordHash/tokenKey)
      expect(tokens).toContain('_users.id');
      expect(tokens).toContain('_users.email');
      expect(tokens).toContain('_users.displayName');
      expect(tokens).toContain('_users.created');
      expect(tokens).toContain('_users.updated');
      expect(tokens).not.toContain('_users.passwordHash');
      expect(tokens).not.toContain('_users.tokenKey');

      // Base profile table includes its schema and timestamps
      expect(tokens).toContain('profiles.id');
      expect(tokens).toContain('profiles.display_name');

      // Id/created/updated-less view must NOT inject id, created, or updated
      expect(tokens).toContain('customer_kpis.tier');
      expect(tokens).toContain('customer_kpis.total_spent');
      expect(tokens).not.toContain('customer_kpis.id');
      expect(tokens).not.toContain('customer_kpis.created');
      expect(tokens).not.toContain('customer_kpis.updated');

      // View projecting id and created preserves those but does NOT inject updated
      expect(tokens).toContain('order_summary.id');
      expect(tokens).toContain('order_summary.amount');
      expect(tokens).toContain('order_summary.created');
      expect(tokens).not.toContain('order_summary.updated');

      // Filtering by 'updated' should only match tables that actually have 'updated'
      win.filterViewDesignerTables('updated');
      const filteredText = doc.getElementById('vd-tables-list')?.textContent || '';
      expect(filteredText).toContain('orders');
      expect(filteredText).toContain('_users');
      expect(filteredText).toContain('profiles');
      expect(filteredText).not.toContain('customer_kpis');
      expect(filteredText).not.toContain('order_summary');
    });

    it('distinguishes virtual views from empty collections in Analytics dashboard breakdown', async () => {
      const { win, doc } = createTestDOM();

      win.api = vi.fn().mockImplementation(async (path: string) => {
        if (path === '/api/metrics') {
          return {
            database: {
              totalRecords: 5,
              sizeFormatted: '128 KB',
              collectionsBreakdown: [
                { collection: 'articles', type: 'base', count: 5 },
                { collection: 'empty_notes', type: 'base', count: 0 },
                { collection: 'article_summary', type: 'view', count: null },
              ],
            },
            realtime: { connectedClients: 1 },
            traffic24h: { totalRequests: 10, series: [] },
            system: { uptime: 120 },
          };
        }
        return {};
      });

      await win.selectNav('analytics');

      expect(doc.getElementById('kpi-collections-count')?.textContent).toBe('Across 2 collections (1 view)');

      const rows = Array.from(doc.querySelectorAll('#analytics-collections-tbody tr'));
      expect(rows.length).toBe(3);

      const emptyRowText = rows[1].textContent || '';
      expect(emptyRowText).toContain('empty_notes');
      expect(emptyRowText).toContain('0 / 5');

      const viewRowText = rows[2].textContent || '';
      expect(viewRowText).toContain('article_summary');
      expect(viewRowText).toContain('—');
      expect(viewRowText).toContain('Virtual view (no stored rows)');
      expect(viewRowText).not.toContain('0 / 5');
    });
  });

});
