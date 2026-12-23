import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { ConfigService } from '../src/kernel/config/ConfigService';
import { DatabaseService } from '../src/modules/datastore/database/DatabaseService';
import { LogService } from '../src/modules/observability/logger/LogService';
import { LogRetentionService } from '../src/modules/observability/logger/LogRetentionService';
import { AdminUIBundler } from '../src/gateway/admin/AdminUIBundler';

describe('Observability Logs Subsystem', () => {
  const testDir = path.resolve(__dirname, '../.test_logs_cw_data');
  let config: ConfigService;
  let db: DatabaseService;

  beforeEach(async () => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testDir, { recursive: true });
    config = new ConfigService({ dataDir: testDir, logMinLevel: 'debug' });
    db = new DatabaseService(config);
    await db.init();
  });

  afterEach(async () => {
    if (db && db.isOpen()) {
      await db.close();
    }
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
  });

  describe('Categorization, Querying, Groups & Histogram', () => {
    it('should emit, filter, group, and compute histogram across categories, streams, levels, and traceIds', async () => {
      const logs = new LogService(db, { config, enableAutoRetention: false });

      logs.emit({
        category: 'functions',
        stream: 'fn:checkout',
        level: 'info',
        message: 'Checkout started',
        traceId: 'tr_order_1',
        data: { orderId: 'ord_1', password: 'secret-value' },
      });
      logs.emit({
        category: 'functions',
        stream: 'fn:checkout',
        level: 'error',
        message: 'Payment gateway timeout',
        traceId: 'tr_order_1',
        data: { code: 'ETIMEDOUT' },
      });
      logs.emit({
        category: 'queue',
        stream: 'queue:emails',
        level: 'warn',
        message: 'Retrying welcome email',
        traceId: 'tr_order_2',
      });
      logs.logRequest({
        method: 'POST',
        url: '/api/orders',
        status: 201,
        duration: 14.2,
        traceId: 'tr_order_1',
      });

      const byTrace = await logs.queryLogs({ traceId: 'tr_order_1' });
      expect(byTrace.totalItems).toBe(3);
      const fnStart = byTrace.items.find((i) => i.message === 'Checkout started');
      expect(fnStart?.data?.password).toBe('[REDACTED]');
      expect(fnStart?.data?.orderId).toBe('ord_1');

      const onlyErrors = await logs.queryLogs({ level: 'error,fatal' });
      expect(onlyErrors.totalItems).toBe(1);
      expect(onlyErrors.items[0].category).toBe('functions');

      const searchMatch = await logs.queryLogs({ search: 'gateway timeout' });
      expect(searchMatch.totalItems).toBe(1);

      const groups = await logs.getLogGroups();
      const fnGroup = groups.find((g) => g.category === 'functions');
      expect(fnGroup).toBeDefined();
      expect(fnGroup?.count).toBe(2);
      expect(fnGroup?.errorCount).toBe(1);
      expect(fnGroup?.streams[0].stream).toBe('fn:checkout');

      const histogram = await logs.getHistogram({ buckets: 12 });
      expect(histogram).toHaveLength(12);
      const sumTotal = histogram.reduce((acc, b) => acc + b.total, 0);
      expect(sumTotal).toBe(4);

      // Verify All Time spans actual min..max log timestamps (even when > 24h old)
      const oldTs = new Date(Date.now() - 5 * 86400000).toISOString();
      await db.prepare(`
        INSERT INTO _logs (id, category, stream, level, message, method, url, status, duration, created)
        VALUES (?, 'system', 'boot', 'info', '5d old boot', '', '', 0, 0, ?)
      `).run('hist_old_5d', oldTs);
      const allTimeHist = await logs.getHistogram({ buckets: 10 });
      expect(allTimeHist.reduce((acc, b) => acc + b.total, 0)).toBe(5);
      expect(Date.parse(allTimeHist[0].timestamp)).toBeLessThanOrEqual(Date.parse(oldTs));

      await logs.dispose();
    });
  });

  describe('Flood Protection & Backpressure', () => {
    it('should shed debug/info logs before warn/error when hardBufferLimit is reached and truncate oversized payloads', async () => {
      const logs = new LogService(db, {
        config,
        enableAutoRetention: false,
        hardBufferLimit: 100,
      });

      // Fill buffer synchronously beyond flushed batch (50) + hardBufferLimit (100)
      const emitResults: boolean[] = [];
      for (let i = 0; i < 200; i++) {
        emitResults.push(
          logs.emit({
            category: 'sdk',
            stream: 'client',
            level: i % 2 === 0 ? 'debug' : 'info',
            message: `Verbose event ${i}`,
          })
        );
      }
      expect(emitResults.slice(0, 100).every(Boolean)).toBe(true);
      const shedCount = emitResults.filter((r) => !r).length;
      expect(shedCount).toBeGreaterThan(0);

      const errorAccepted = logs.emit({
        category: 'sdk',
        stream: 'client',
        level: 'error',
        message: 'X'.repeat(5000),
        data: { huge: 'Y'.repeat(20000) },
      });
      expect(errorAccepted).toBe(true);

      const stats = await logs.getHealthStats();
      expect(stats.droppedCount).toBe(shedCount + 1);
      expect(stats.truncatedCount).toBeGreaterThanOrEqual(2);

      const errors = await logs.queryLogs({ level: 'error' });
      expect(errors.totalItems).toBe(1);
      expect(errors.items[0].message?.endsWith('...[truncated]')).toBe(true);
      expect(errors.items[0].data?._truncated).toBe(true);

      await logs.dispose();
    });

    it('should suppress self-logging recursion for /api/logs/ingest and /api/logs/tail when status < 400', async () => {
      const logs = new LogService(db, { config, enableAutoRetention: false });

      logs.logRequest({ method: 'POST', url: '/api/logs/ingest', status: 202, duration: 1.1 });
      logs.logRequest({ method: 'GET', url: '/api/logs/tail?token=abc', status: 200, duration: 0.5 });
      logs.logRequest({ method: 'POST', url: '/api/logs/ingest', status: 429, duration: 1.0 });

      const all = await logs.queryLogs({});
      expect(all.totalItems).toBe(1);
      expect(all.items[0].status).toBe(429);

      await logs.dispose();
    });
  });

  describe('Main + Archive Retention Policy & Cold Export', () => {
    it('should move aged hot logs to _logs_archive, purge debug directly, enforce maxHotRows, and support cold .ndjson.gz opt-in', async () => {
      const retention = new LogRetentionService(db, {
        config,
        autoStart: false,
        batchSize: 50,
      });
      const logs = new LogService(db, {
        config,
        retentionService: retention,
        enableAutoRetention: false,
      });

      await retention.ensurePoliciesLoaded();
      await retention.upsertPolicy({
        category: 'http',
        hotRetentionDays: 7,
        archiveEnabled: true,
        archiveRetentionDays: 30,
        coldExportEnabled: false,
      });
      await retention.upsertPolicy({
        category: 'sdk',
        hotRetentionDays: 7,
        archiveEnabled: true,
        archiveRetentionDays: 30,
        coldExportEnabled: true,
      });

      const daysAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString();

      // Seed rows directly with timestamps
      await db.prepare(`
        INSERT INTO _logs (id, category, stream, level, message, method, url, status, duration, created)
        VALUES (?, ?, ?, ?, ?, '', '', 0, 0, ?)
      `).run('hot_debug_old', 'http', 'api', 'debug', 'Old debug line', daysAgo(2));

      await db.prepare(`
        INSERT INTO _logs (id, category, stream, level, message, method, url, status, duration, created)
        VALUES (?, ?, ?, ?, ?, 'GET', '/old', 200, 5, ?)
      `).run('hot_http_10d', 'http', 'api', 'info', '10 day old HTTP log', daysAgo(10));

      await db.prepare(`
        INSERT INTO _logs (id, category, stream, level, message, method, url, status, duration, created)
        VALUES (?, ?, ?, ?, ?, 'GET', '/fresh', 200, 5, ?)
      `).run('hot_http_1d', 'http', 'api', 'info', 'Fresh HTTP log', daysAgo(1));

      await db.prepare(`
        INSERT INTO _logs_archive (id, category, stream, level, message, method, url, status, duration, created, archivedAt)
        VALUES (?, ?, ?, ?, ?, '', '', 0, 0, ?, ?)
      `).run('arch_sdk_40d', 'sdk', 'web', 'error', 'Expired SDK log', daysAgo(40), daysAgo(33));

      const sweep = await retention.runMaintenanceSweep();
      expect(sweep.purgedHotCount).toBe(1); // debug log purged directly
      expect(sweep.archivedCount).toBe(1); // 10d http log moved to archive
      expect(sweep.purgedArchiveCount).toBe(1); // 40d sdk archive log purged
      expect(sweep.exportedCount).toBe(1); // coldExportEnabled on sdk wrote 1 record
      expect(sweep.coldExportFiles).toHaveLength(1);
      expect(fs.existsSync(sweep.coldExportFiles[0])).toBe(true);

      // Verify gzipped cold export is valid NDJSON
      const gzData = fs.readFileSync(sweep.coldExportFiles[0]);
      const unpacked = zlib.gunzipSync(gzData).toString('utf-8').trim();
      const exportedRow = JSON.parse(unpacked);
      expect(exportedRow.id).toBe('arch_sdk_40d');

      // Query hot vs archive vs both
      const hotOnly = await logs.queryLogs({ source: 'hot' });
      expect(hotOnly.items.map((i) => i.id)).toEqual(['hot_http_1d']);

      const archiveOnly = await logs.queryLogs({ source: 'archive' });
      expect(archiveOnly.items.map((i) => i.id)).toEqual(['hot_http_10d']);
      expect(archiveOnly.items[0].source).toBe('archive');

      const both = await logs.queryLogs({ source: 'both' });
      expect(both.totalItems).toBe(2);

      // Enforce maxHotRows emergency ceiling
      await retention.upsertPolicy({ category: '*', maxHotRows: 100 });
      for (let i = 0; i < 120; i++) {
        logs.emit({ category: 'system', stream: 'core', level: 'info', message: `Burst ${i}` });
      }
      await logs.flush();
      const capSweep = await retention.runMaintenanceSweep();
      expect(capSweep.cappedHotCount).toBeGreaterThanOrEqual(20);
      const hotAfterCap = await logs.getHealthStats();
      expect(hotAfterCap.hotCount).toBeLessThanOrEqual(100);

      await logs.dispose();
    });
  });

  describe('Live Tail SSE Pub/Sub', () => {
    it('should push matching log events immediately to tail subscribers before flush', async () => {
      const logs = new LogService(db, { config, enableAutoRetention: false });
      const received: any[] = [];

      const unsub = logs.subscribeTail({ category: 'payments', level: 'error,warn' }, (entry) => {
        received.push(entry);
      });

      logs.emit({ category: 'payments', stream: 'stripe', level: 'info', message: 'Ignored info' });
      logs.emit({ category: 'auth', stream: 'login', level: 'error', message: 'Ignored other category' });
      logs.emit({ category: 'payments', stream: 'stripe', level: 'error', message: 'Charge declined', traceId: 'tr_pay_9' });

      expect(received).toHaveLength(1);
      expect(received[0].message).toBe('Charge declined');
      expect(received[0].traceId).toBe('tr_pay_9');

      unsub();
      await logs.dispose();
    });
  });

  describe('Full NodeStack HTTP API, Scoped Ingest, Analytics Isolation & Function Logs', () => {
    const appDir = path.resolve(__dirname, '../.test_logs_cw_app');
    let app: NodeStack;
    let adminToken = '';

    beforeEach(async () => {
      if (fs.existsSync(appDir)) {
        fs.rmSync(appDir, { recursive: true, force: true });
      }
      app = await NodeStack.create({ enableTransitionalLegacyRoutes: true,
        dataDir: appDir,
        port: 8099,
        logMinLevel: 'debug',
      });
      await app.auth.createAdmin('admin@nodestack.io', 'supersecret123');
      const login = await app.auth.authenticateAdmin('admin@nodestack.io', 'supersecret123');
      adminToken = login.token;
    });

    afterEach(async () => {
      await app.stop();
      if (fs.existsSync(appDir)) {
        try {
          fs.rmSync(appDir, { recursive: true, force: true });
        } catch {}
      }
    });

    it('should enforce scoped API keys on POST /api/logs/ingest and keep GET /api/logs Admin-only', async () => {
      // Unauthenticated ingest rejected
      const unauthRes = await app.server.app.inject({
        method: 'POST',
        url: '/api/logs/ingest',
        payload: { message: 'hello' },
      });
      expect(unauthRes.statusCode).toBe(401);

      // Scoped API key without logs:write rejected
      const readKey = await app.apiKeys.createKey({
        name: 'readonly-key',
        role: 'service',
        scopes: ['posts:read'],
      });
      const forbiddenRes = await app.server.app.inject({
        method: 'POST',
        url: '/api/logs/ingest',
        headers: { 'x-api-key': readKey.secretKey },
        payload: { message: 'hello' },
      });
      expect(forbiddenRes.statusCode).toBe(403);

      // Scoped API key with logs:write accepted (202) and cannot query Admin GET /api/logs (403)
      const logKey = await app.apiKeys.createKey({
        name: 'sdk-logger',
        role: 'service',
        scopes: ['logs:write'],
      });
      const ingestRes = await app.server.app.inject({
        method: 'POST',
        url: '/api/logs/ingest',
        headers: { 'x-api-key': logKey.secretKey },
        payload: {
          entries: [
            { category: 'sdk', stream: 'mobile-ios', level: 'info', message: 'App booted', traceId: 'tr_mob_1' },
            { category: 'sdk', stream: 'mobile-ios', level: 'error', message: 'Unhandled crash', traceId: 'tr_mob_1', metadata: { screen: 'Checkout' } },
          ],
        },
      });
      expect(ingestRes.statusCode).toBe(202);
      expect(JSON.parse(ingestRes.body)).toEqual({ accepted: 2, rejected: 0 });

      const readAttempt = await app.server.app.inject({
        method: 'GET',
        url: '/api/logs',
        headers: { 'x-api-key': logKey.secretKey },
      });
      expect(readAttempt.statusCode).toBe(403);

      // Admin can query ingested SDK logs, groups, histogram, stats, and policies
      const adminQuery = await app.server.app.inject({
        method: 'GET',
        url: '/api/logs?category=sdk&level=error',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(adminQuery.statusCode).toBe(200);
      const parsed = JSON.parse(adminQuery.body);
      expect(parsed.totalItems).toBe(1);
      expect(parsed.items[0].stream).toBe('mobile-ios');
      expect(parsed.items[0].data).toEqual({ screen: 'Checkout' });

      const statsRes = await app.server.app.inject({
        method: 'GET',
        url: '/api/logs/stats',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(statsRes.statusCode).toBe(200);
      expect(JSON.parse(statsRes.body).hotCount).toBeGreaterThanOrEqual(2);

      // Verify AnalyticsService HTTP traffic metrics ignore non-HTTP logs
      const beforeTraffic = await app.analytics.getTraffic24hMetrics();
      app.logs.emit({ category: 'sdk', stream: 'web', level: 'error', message: 'Non-HTTP SDK error' });
      const afterTraffic = await app.analytics.getTraffic24hMetrics();
      expect(afterTraffic.totalRequests).toBe(beforeTraffic.totalRequests);
      expect(afterTraffic.totalErrors).toBe(beforeTraffic.totalErrors);
    });

    it('should forward serverless function console.warn/error into categorized observability logs', async () => {
      const fn = await app.functions.createFunction({
        name: 'cw_test_fn',
        code: `
          export default async function(ctx) {
            console.info('Processing item');
            console.warn('Slow downstream');
            return { ok: true };
          }
        `,
        enabled: true,
        authPolicy: 'public',
        methods: ['POST'],
        timeoutMs: 1000,
        memoryLimitMb: 32,
        allowedDomains: [],
        elevated: false,
        env: {},
      });

      const execRes = await app.functions.executeFunction(fn.name, {
        method: 'POST',
        path: `/api/functions/${fn.name}/invoke`,
        query: {},
        headers: {},
        body: {},
      });
      expect(execRes.status).toBe('success');

      const fnLogs = await app.logs.queryLogs({ category: 'functions', stream: `fn:${fn.name}` });
      expect(fnLogs.totalItems).toBeGreaterThanOrEqual(2);
      expect(fnLogs.items.some((l) => l.level === 'warn' && l.message?.includes('Slow downstream'))).toBe(true);
    });

    it('should skip logging 204 CORS preflight OPTIONS requests while still logging actual requests and rejected OPTIONS', async () => {
      await app.logs.clearLogs();

      const preflightRes = await app.server.app.inject({
        method: 'OPTIONS',
        url: '/api/health',
        headers: {
          origin: 'http://localhost:5173',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'x-nodestack-app',
        },
      });
      expect(preflightRes.statusCode).toBe(204);
      expect(preflightRes.headers['access-control-allow-origin']).toBe('http://localhost:5173');

      const getRes = await app.server.app.inject({
        method: 'GET',
        url: '/api/health',
        headers: {
          origin: 'http://localhost:5173',
        },
      });
      expect(getRes.statusCode).toBe(200);

      const rejectedRes = await app.server.app.inject({
        method: 'OPTIONS',
        url: '/api/health',
        headers: {
          origin: 'https://untrusted.example.com',
          'access-control-request-method': 'GET',
        },
      });
      expect(rejectedRes.statusCode).toBe(404);

      const httpLogs = await app.logs.queryLogs({ category: 'http', perPage: 50 });
      const healthLogs = httpLogs.items.filter((l) => l.url === '/api/health');
      expect(healthLogs.some((l) => l.method === 'OPTIONS' && l.status === 204)).toBe(false);
      expect(healthLogs.some((l) => l.method === 'GET' && l.status === 200)).toBe(true);
      expect(healthLogs.some((l) => l.method === 'OPTIONS' && l.status === 404)).toBe(true);
    });

    it('should bundle Observability UI with Metrics, Logs, and Audit Trail tabs and page-scoped actions', () => {
      const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
      const bundled = AdminUIBundler.bundle(uiDir);
      expect(bundled).toContain('.cw-toolbar');
      expect(bundled).toContain('renderMetricsContentShell');
      expect(bundled).toContain('renderLogsExplorerShell');
      expect(bundled).toContain('openLogRetentionModal');
      expect(bundled).toContain('Observability');
      expect(bundled).toContain('<span>Metrics</span>');
      expect(bundled).toContain('<span>Logs</span>');
      expect(bundled).toContain('<span>Audit Trail</span>');
      expect(bundled).toContain('observability-page-actions');
      expect(bundled).toContain("state.activeNav === 'logs'");
      expect(bundled).not.toContain('id="nav-analytics"');
      expect(bundled).not.toContain("filterByTrace('${");
      expect(bundled).not.toContain("toggleCwRowDetail('${");
      expect(bundled).not.toContain("saveCwRetentionPolicy('${");
      expect(bundled).not.toContain('copyToClipboard(${');
    });

    it('should default Observability to Metrics tab and switch actions and breadcrumbs across Metrics, Logs, and Audit Trail', { timeout: 15000 }, async () => {
      const { JSDOM } = await import('jsdom');
      const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
      const bundled = AdminUIBundler.bundle(uiDir);
      const dom = new JSDOM(bundled, {
        runScripts: 'dangerously',
        url: 'http://127.0.0.1:8090/_/',
        beforeParse(win: any) {
          win.fetch = async (url: string) => {
            if (url.includes('/metrics')) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  database: { totalRecords: 42, sizeFormatted: '512 KB', collectionsBreakdown: [{ collection: 'orders', count: 42, percentage: 100 }] },
                  realtime: { connectedClients: 2 },
                  traffic24h: { totalRequests: 128, series: [] },
                  system: { uptime: 95 },
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({ items: [], totalItems: 0, totalPages: 1, page: 1, perPage: 50, groups: [], buckets: [], hasAdmins: true }),
            };
          };
        },
      });

      const win = dom.window as any;
      const doc = dom.window.document;
      await new Promise((r) => setTimeout(r, 20));
      win.state.token = 'test-token';
      await win.selectNav('logs');

      expect(win.auditState.subTab).toBe('metrics');
      expect(win.location.pathname).toBe('/_/logs/metrics');

      const tabLabels = Array.from(doc.querySelectorAll('.audit-subtabs-bar .audit-subtab-btn')).map((b: any) => b.textContent.trim());
      expect(tabLabels).toEqual(['Metrics', 'Logs', 'Audit Trail']);

      const metricsCrumbs = Array.from(doc.querySelectorAll('#breadcrumb-trail .breadcrumb-item')).map((el: any) => el.textContent.replace('/', '').trim());
      expect(metricsCrumbs).toEqual(['NodeStack', 'Observability', 'Metrics']);
      expect(doc.getElementById('analytics-autorefresh-btn')).not.toBeNull();
      expect(doc.querySelector('#logs-content-area .analytics-container')).not.toBeNull();
      await win.loadAnalytics();
      expect(doc.getElementById('kpi-records-count')?.textContent?.trim()).toBe('42');
      expect(doc.getElementById('analytics-uptime-val')?.textContent?.trim()).toBe('1m 35s');

      await win.switchLogsSubTab('traffic');
      const logsCrumbs = Array.from(doc.querySelectorAll('#breadcrumb-trail .breadcrumb-item')).map((el: any) => el.textContent.replace('/', '').trim());
      expect(logsCrumbs).toEqual(['NodeStack', 'Observability', 'Logs']);
      expect(doc.getElementById('observability-page-actions')?.textContent).toContain('Retention & Health');

      await win.switchLogsSubTab('audit');
      const auditCrumbs = Array.from(doc.querySelectorAll('#breadcrumb-trail .breadcrumb-item')).map((el: any) => el.textContent.replace('/', '').trim());
      expect(auditCrumbs).toEqual(['NodeStack', 'Observability', 'Audit Trail']);
      expect(doc.getElementById('observability-page-actions')?.textContent).toContain('Refresh Audit');

      win.stopAnalyticsAutoRefresh();
    });

    it('should safely handle malicious traceId and category values via data attributes without XSS execution', { timeout: 15000 }, async () => {
      const { JSDOM } = await import('jsdom');
      const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
      const bundled = AdminUIBundler.bundle(uiDir);
      const payloadTrace = `tr_evil'); window.__xssTriggered = true; //`;

      const dom = new JSDOM(bundled, {
        runScripts: 'dangerously',
        url: 'http://127.0.0.1:8090/_/logs',
        beforeParse(win: any) {
          win.fetch = async (url: string) => {
            if (url.includes('/logs?')) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  items: [{
                    id: `log_1'); window.__xssTriggered = true; //`,
                    category: 'sdk',
                    stream: 'web',
                    level: 'error',
                    message: 'XSS probe',
                    traceId: payloadTrace,
                    data: { quote: `"); window.__xssTriggered = true; //` },
                    created: new Date().toISOString(),
                  }],
                  totalItems: 1,
                  totalPages: 1,
                  page: 1,
                  perPage: 50,
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({ items: [], groups: [], buckets: [], hasAdmins: true }),
            };
          };
        },
      });

      const win = dom.window as any;
      const doc = dom.window.document;
      win.state.token = 'test-token';
      await win.selectNav('logs');
      await win.switchLogsSubTab('traffic');
      await win.loadLogs();

      const row = doc.querySelector('#logs-body tr.cw-log-row') as HTMLElement;
      expect(row).not.toBeNull();
      row.click();
      expect(win.__xssTriggered).toBeUndefined();
      const copyBtn = doc.querySelector('#logs-body button[data-json]') as HTMLButtonElement;
      expect(copyBtn).not.toBeNull();
      expect(copyBtn.getAttribute('data-json')).toContain('XSS probe');

      const traceBtn = doc.querySelector('#logs-body button[data-trace-id]') as HTMLButtonElement;
      expect(traceBtn).not.toBeNull();
      expect(traceBtn.getAttribute('data-trace-id')).toBe(payloadTrace);

      traceBtn.click();
      expect(win.__xssTriggered).toBeUndefined();
      expect(win.cwLogState.traceId).toBe(payloadTrace);
      await win.loadLogs();
      expect(win.__xssTriggered).toBeUndefined();
    });

    it('should filter logs, histogram, and Live Tail by duration with comparison operators and wire UI toolbar controls', { timeout: 15000 }, async () => {
      await app.logs.clearLogs();

      app.logs.logRequest({ method: 'GET', url: '/fast', status: 200, duration: 5 });
      app.logs.logRequest({ method: 'GET', url: '/medium', status: 200, duration: 5000 });
      app.logs.logRequest({ method: 'GET', url: '/slow', status: 200, duration: 10000 });

      const lt5000 = await app.logs.queryLogs({ durationOp: '<', durationMs: 5000 });
      expect(lt5000.items.map((i) => i.url)).toEqual(['/fast']);

      const lte5000 = await app.logs.queryLogs({ durationOp: 'lte', durationMs: 5000 });
      expect(lte5000.items.map((i) => i.url).sort()).toEqual(['/fast', '/medium']);

      const eq5000 = await app.logs.queryLogs({ durationOp: 'eq', durationMs: 5000 });
      expect(eq5000.items.map((i) => i.url)).toEqual(['/medium']);

      const neq5000 = await app.logs.queryLogs({ durationOp: 'neq', durationMs: 5000 });
      expect(neq5000.items.map((i) => i.url).sort()).toEqual(['/fast', '/slow']);

      const gt5000 = await app.server.app.inject({
        method: 'GET',
        url: '/api/logs?durationOp=gt&durationMs=5000',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(gt5000.statusCode).toBe(200);
      expect(JSON.parse(gt5000.body).items.map((i: any) => i.url)).toEqual(['/slow']);

      const gte5000 = await app.server.app.inject({
        method: 'GET',
        url: '/api/logs?durationOp=gte&durationMs=5000',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(gte5000.statusCode).toBe(200);
      expect(JSON.parse(gte5000.body).items.map((i: any) => i.url).sort()).toEqual(['/medium', '/slow']);

      const histRes = await app.server.app.inject({
        method: 'GET',
        url: '/api/logs/histogram?durationOp=gt&durationMs=8000',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(histRes.statusCode).toBe(200);
      const histTotal = JSON.parse(histRes.body).buckets.reduce((s: number, b: any) => s + Number(b.total || 0), 0);
      expect(histTotal).toBe(1);

      // Live Tail duration filtering
      const tailHits: string[] = [];
      const unsub = app.logs.subscribeTail({ durationOp: 'gt', durationMs: 120 }, (entry) => {
        tailHits.push(entry.url);
      });
      app.logs.logRequest({ method: 'GET', url: '/tail-fast', status: 200, duration: 20 });
      app.logs.logRequest({ method: 'GET', url: '/tail-slow', status: 200, duration: 350 });
      unsub();
      expect(tailHits).toEqual(['/tail-slow']);

      // UI toolbar controls send durationOp and durationMs
      const { JSDOM } = await import('jsdom');
      const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
      const bundled = AdminUIBundler.bundle(uiDir);
      const requestedUrls: string[] = [];

      const dom = new JSDOM(bundled, {
        runScripts: 'dangerously',
        url: 'http://127.0.0.1:8090/_/logs',
        beforeParse(win: any) {
          win.fetch = async (url: string) => {
            requestedUrls.push(url);
            return {
              ok: true,
              status: 200,
              json: async () => ({ items: [], totalItems: 0, totalPages: 1, page: 1, perPage: 50, groups: [], buckets: [], hasAdmins: true }),
            };
          };
        },
      });

      const win = dom.window as any;
      const doc = dom.window.document;
      win.state.token = 'test-token';
      await win.selectNav('logs');
      await win.switchLogsSubTab('traffic');

      const opSel = doc.getElementById('cw-filter-duration-op') as HTMLSelectElement;
      const msInput = doc.getElementById('cw-filter-duration-ms') as HTMLInputElement;
      expect(opSel).not.toBeNull();
      expect(msInput).not.toBeNull();

      requestedUrls.length = 0;
      opSel.value = 'gt';
      msInput.value = '150';
      await win.handleCwFilterChange();

      const logsCall = requestedUrls.find((u) => u.includes('/logs?'));
      const histCall = requestedUrls.find((u) => u.includes('/logs/histogram?'));
      expect(logsCall).toContain('durationOp=gt');
      expect(logsCall).toContain('durationMs=150');
      expect(histCall).toContain('durationOp=gt');
      expect(histCall).toContain('durationMs=150');
    });

    it('should allow selecting multiple log groups via checkboxes in the Group dropdown and query comma-separated categories', { timeout: 15000 }, async () => {
      const { JSDOM } = await import('jsdom');
      const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
      const bundled = AdminUIBundler.bundle(uiDir);
      const requestedUrls: string[] = [];

      const dom = new JSDOM(bundled, {
        runScripts: 'dangerously',
        url: 'http://127.0.0.1:8090/_/logs',
        beforeParse(win: any) {
          win.fetch = async (url: string) => {
            requestedUrls.push(url);
            if (url.includes('/logs/groups')) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  groups: [
                    { category: 'http', count: 12, errorCount: 1, lastSeen: new Date().toISOString(), streams: [{ stream: 'api', count: 12, errorCount: 1, lastSeen: '' }] },
                    { category: 'auth', count: 4, errorCount: 0, lastSeen: new Date().toISOString(), streams: [{ stream: 'admins', count: 4, errorCount: 0, lastSeen: '' }] },
                    { category: 'sdk', count: 3, errorCount: 0, lastSeen: new Date().toISOString(), streams: [{ stream: 'web', count: 3, errorCount: 0, lastSeen: '' }] },
                  ],
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({ items: [], totalItems: 0, totalPages: 1, page: 1, perPage: 50, buckets: [], hasAdmins: true }),
            };
          };
        },
      });

      const win = dom.window as any;
      const doc = dom.window.document;
      await new Promise((r) => setTimeout(r, 20));
      win.state.token = 'test-token';
      await win.selectNav('logs');
      await win.switchLogsSubTab('traffic');

      const triggerBtn = doc.getElementById('cw-filter-category-btn') as HTMLButtonElement;
      const triggerLabel = doc.getElementById('cw-filter-category-label') as HTMLElement;
      const menu = doc.getElementById('cw-filter-category-menu') as HTMLElement;
      expect(triggerBtn).not.toBeNull();
      expect(menu.hidden).toBe(true);
      expect(triggerLabel.textContent).toBe('All Log Groups');

      // Open dropdown menu
      triggerBtn.click();
      expect(menu.hidden).toBe(false);
      expect(triggerBtn.getAttribute('aria-expanded')).toBe('true');

      // Toggle 'http' checkbox — menu stays open for multi-selection
      requestedUrls.length = 0;
      const httpCb = menu.querySelector('input.cw-group-checkbox[value="http"]') as HTMLInputElement;
      httpCb.checked = true;
      httpCb.dispatchEvent(new win.Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));

      expect(menu.hidden).toBe(false);
      expect(triggerLabel.textContent).toBe('http');
      expect((doc.getElementById('cw-group-all-checkbox') as HTMLInputElement).checked).toBe(false);

      // Add 'auth' checkbox
      requestedUrls.length = 0;
      const authCb = menu.querySelector('input.cw-group-checkbox[value="auth"]') as HTMLInputElement;
      authCb.checked = true;
      authCb.dispatchEvent(new win.Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));

      expect(menu.hidden).toBe(false);
      expect(triggerLabel.textContent).toBe('auth, http');
      const multiLogsUrl = requestedUrls.find((u) => u.includes('/logs?'));
      const multiHistUrl = requestedUrls.find((u) => u.includes('/logs/histogram?'));
      expect(decodeURIComponent(multiLogsUrl || '')).toContain('category=auth,http');
      expect(decodeURIComponent(multiHistUrl || '')).toContain('category=auth,http');

      // Streams dropdown aggregates streams from both selected groups
      const streamOptionVals = Array.from(doc.querySelectorAll('#cw-filter-stream option')).map((o: any) => o.value);
      expect(streamOptionVals).toContain('api');
      expect(streamOptionVals).toContain('admins');
      expect(streamOptionVals).not.toContain('web');

      // Add a 3rd group ('sdk') -> compact count label
      const sdkCb = menu.querySelector('input.cw-group-checkbox[value="sdk"]') as HTMLInputElement;
      sdkCb.checked = true;
      sdkCb.dispatchEvent(new win.Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(triggerLabel.textContent).toBe('3 Log Groups');

      // Click 'All Log Groups' reset checkbox -> clears selections and omits category filter
      requestedUrls.length = 0;
      const allCb = doc.getElementById('cw-group-all-checkbox') as HTMLInputElement;
      allCb.checked = true;
      allCb.dispatchEvent(new win.Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));

      expect(triggerLabel.textContent).toBe('All Log Groups');
      expect(win.cwLogState.categories.size).toBe(0);
      expect(win.cwLogState.category).toBe('all');
      const resetLogsUrl = requestedUrls.find((u) => u.includes('/logs?'));
      expect(resetLogsUrl).not.toContain('category=');

      // Escape closes dropdown and restores focus to trigger button
      menu.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(menu.hidden).toBe(true);
      expect(triggerBtn.getAttribute('aria-expanded')).toBe('false');
      expect(doc.activeElement).toBe(triggerBtn);
    });

    it('should authenticate Live Tail via Authorization header without placing JWT in URL and redact auth query params in _logs', { timeout: 15000 }, async () => {
      await app.logs.clearLogs();

      // 1. Server-side redaction: even if an external client hits ?token= / ?apiKey= and errors (401), secrets are redacted in _logs
      const secretJwt = 'eyJhbGciOiJIUzI1NiJ9.secretpayload.sig';
      const unauthTailRes = await app.server.app.inject({
        method: 'GET',
        url: `/api/logs/tail?token=${secretJwt}&apiKey=nsk_secret_123&category=http`,
      });
      expect(unauthTailRes.statusCode).toBe(401);

      const stored = await app.logs.queryLogs({ category: 'http', perPage: 20 });
      const errEntry = stored.items.find((i) => i.url.includes('/api/logs/tail'));
      expect(errEntry).toBeDefined();
      expect(errEntry!.url).not.toContain(secretJwt);
      expect(errEntry!.url).not.toContain('nsk_secret_123');
      expect(errEntry!.url).toContain('token=[REDACTED]');
      expect(errEntry!.url).toContain('apiKey=[REDACTED]');
      expect(errEntry!.url).toContain('category=http');
      expect(errEntry!.message).not.toContain(secretJwt);

      // 2. Client-side Live Tail: fetch with Authorization + x-nodestack-app headers, no token in URL
      const { JSDOM } = await import('jsdom');
      const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
      const bundled = AdminUIBundler.bundle(uiDir);
      const tailRequests: Array<{ url: string; headers: Record<string, string> }> = [];
      const ssePayload = `event: connected\ndata: {"ok":true}\n\nevent: log\ndata: ${JSON.stringify({
        id: 'log_sse_1',
        category: 'http',
        stream: 'api',
        level: 'info',
        message: 'GET /api/products -> 200 (3.2ms)',
        duration: 3.2,
        status: 200,
        created: new Date().toISOString(),
      })}\n\n`;

      const dom = new JSDOM(bundled, {
        runScripts: 'dangerously',
        url: 'http://127.0.0.1:8090/_/logs',
        beforeParse(win: any) {
          win.fetch = async (url: string, opts: any = {}) => {
            if (url.includes('/logs/tail')) {
              tailRequests.push({ url, headers: opts.headers || {} });
              const encoder = new TextEncoder();
              const chunks = [encoder.encode(ssePayload)];
              let idx = 0;
              return {
                ok: true,
                status: 200,
                body: {
                  getReader() {
                    return {
                      async read() {
                        if (idx < chunks.length) {
                          return { value: chunks[idx++], done: false };
                        }
                        return { value: undefined, done: true };
                      },
                    };
                  },
                },
              };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({ items: [], totalItems: 0, totalPages: 1, page: 1, perPage: 50, groups: [], buckets: [], hasAdmins: true }),
            };
          };
        },
      });

      const win = dom.window as any;
      const doc = dom.window.document;
      // Let initial DOMContentLoaded init() finish cleanly before configuring state for the test
      await new Promise((r) => setTimeout(r, 20));
      win.state.token = 'admin-jwt-secret-xyz';
      win.state.activeApp = { id: 'app_ecommerce_demo', name: 'ecommerce-demo', displayName: 'E-Commerce Demo', environment: 'development' };
      await win.selectNav('logs');
      await win.switchLogsSubTab('traffic');
      await win.loadLogs();

      win.startLiveTail();
      await new Promise((r) => setTimeout(r, 30));

      expect(tailRequests).toHaveLength(1);
      expect(tailRequests[0].url).not.toContain('token=');
      expect(tailRequests[0].url).not.toContain('admin-jwt-secret-xyz');
      expect(tailRequests[0].url).toContain('/api/v1/tenants/ecommerce-demo/observability/logs/tail');
      expect(tailRequests[0].headers['Authorization']).toBe('Bearer admin-jwt-secret-xyz');
      expect(tailRequests[0].headers['x-nodestack-app']).toBe('ecommerce-demo');
      expect(doc.getElementById('logs-body')?.textContent).toContain('GET /api/products -> 200');
      win.stopLiveTail();
    });

    it('should propagate AsyncLocalStorage traceId across full HTTP requests into AuthService and FunctionService logs', async () => {
      await app.logs.clearLogs();

      // 1. Function invocation via HTTP (auto-generated traceId)
      await app.functions.createFunction({
        name: 'trace_ctx_fn',
        code: `
          export default async function(ctx) {
            console.info('Trace fn step 1');
            console.warn('Trace fn step 2');
            return { ok: true };
          }
        `,
        enabled: true,
        authPolicy: 'public',
        methods: ['POST'],
        timeoutMs: 1000,
        memoryLimitMb: 32,
        allowedDomains: [],
        elevated: false,
        env: {},
      });
      await app.defaultApp.authz.setResourceAccess('function', 'trace_ctx_fn', {
        enabled: true,
        rules: [{ subject: 'public', actions: ['invoke'] }],
      });

      const fnInvokeRes = await app.server.app.inject({
        method: 'POST',
        url: '/api/functions/trace_ctx_fn/invoke',
        payload: { hello: 'world' },
      });
      expect(fnInvokeRes.statusCode).toBe(200);

      // 2. AuthService event via HTTP with explicit x-trace-id header
      const authRes = await app.server.app.inject({
        method: 'POST',
        url: '/api/admins/auth-with-password',
        headers: { 'x-trace-id': 'tr_explicit_auth_99' },
        payload: { identity: 'admin@nodestack.io', password: 'wrong-password' },
      });
      expect(authRes.statusCode).toBe(401);

      const allLogs = await app.logs.queryLogs({ perPage: 100 });
      const fnHttpLog = allLogs.items.find((l) => l.category === 'http' && l.url === '/api/functions/trace_ctx_fn/invoke');
      const fnChildLogs = allLogs.items.filter((l) => l.category === 'functions' && l.stream === 'fn:trace_ctx_fn');

      expect(fnHttpLog).toBeDefined();
      expect(fnHttpLog!.traceId).toBeTruthy();
      expect(fnChildLogs.length).toBeGreaterThanOrEqual(2);
      for (const child of fnChildLogs) {
        expect(child.traceId).toBe(fnHttpLog!.traceId);
      }

      const authHttpLog = allLogs.items.find((l) => l.category === 'http' && l.url === '/api/admins/auth-with-password');
      const authChildLogs = allLogs.items.filter((l) => l.category === 'auth' && l.traceId === 'tr_explicit_auth_99');
      expect(authHttpLog?.traceId).toBe('tr_explicit_auth_99');
      expect(authChildLogs.length).toBeGreaterThanOrEqual(1);
    });

    it('should count policy-filtered and backpressure-dropped entries as rejected instead of accepted on POST /api/logs/ingest', async () => {
      await app.logs.upsertPolicy({ category: 'sdk', minLevel: 'warn' });

      const res = await app.server.app.inject({
        method: 'POST',
        url: '/api/logs/ingest',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          entries: [
            { category: 'sdk', level: 'info', message: 'Should be filtered by minLevel=warn' },
            { category: 'sdk', level: 'error', message: 'Should be accepted' },
          ],
        },
      });
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body)).toEqual({ accepted: 1, rejected: 1 });
    });

    it('should load persisted _log_policies immediately after restart before any policy API call or sweep', async () => {
      await app.logs.upsertPolicy({ category: 'sdk', enabled: false, minLevel: 'error', sampleRate: 0 });
      await app.stop();

      // Re-open a brand-new NodeStack instance on the same dataDir without calling getPolicies() or runRetentionSweep()
      app = await NodeStack.create({ enableTransitionalLegacyRoutes: true,
        dataDir: appDir,
        port: 8099,
        logMinLevel: 'debug',
      });
      // Sync policy cache is already populated immediately after construction on SQLite
      expect(
        app.logs.emit({
          category: 'sdk',
          stream: 'client',
          level: 'fatal',
          message: 'Should be rejected synchronously immediately after restart',
        })
      ).toBe(false);
      await app.defaultApp.ensureInitialized();

      // Persisted disabled policy must apply synchronously on the very first emit/ingest
      const acceptedAfterRestart = app.logs.emit({
        category: 'sdk',
        stream: 'client',
        level: 'error',
        message: 'Should be rejected immediately after restart because sdk is disabled',
      });
      expect(acceptedAfterRestart).toBe(false);

      const ingestRes = await app.server.app.inject({
        method: 'POST',
        url: '/api/logs/ingest',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          entries: [{ category: 'sdk', level: 'fatal', message: 'Disabled category after restart' }],
        },
      });
      expect(ingestRes.statusCode).toBe(202);
      expect(JSON.parse(ingestRes.body)).toEqual({ accepted: 0, rejected: 1 });
    });
  });
});
