import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../src/kernel/config/ConfigService';
import { DatabaseService } from '../src/modules/datastore/database/DatabaseService';
import { LogService } from '../src/modules/observability/logger/LogService';
import { LogController } from '../src/gateway/http/controllers/LogController';

describe('LogService In-Memory Buffering & Write Batching Tests', () => {
  const testDir = path.resolve(__dirname, '../.test_logger_data');
  let config: ConfigService;
  let db: DatabaseService;

  beforeEach(async () => {
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
    fs.mkdirSync(testDir, { recursive: true });
    config = new ConfigService({ dataDir: testDir });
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

  it('should buffer log writes and flush them in a single batch', async () => {
    const logService = new LogService(db);

    // Log 5 requests
    for (let i = 1; i <= 5; i++) {
      logService.logRequest({
        method: 'GET',
        url: `/api/items/${i}`,
        status: 200,
        duration: 1.5,
        ip: '127.0.0.1',
      });
    }

    // Check raw database table directly before flush or getLogs
    const rawCountBefore = await db.get<{ count: number }>('SELECT COUNT(*) as count FROM _logs');
    expect(rawCountBefore?.count).toBe(0);

    // getLogs() automatically flushes the buffer
    const logs = await logService.getLogs(1, 10);
    expect(logs.totalItems).toBe(5);
    expect(logs.items).toHaveLength(5);

    const rawCountAfter = await db.get<{ count: number }>('SELECT COUNT(*) as count FROM _logs');
    expect(rawCountAfter?.count).toBe(5);

    logService.dispose();
  });

  it('should automatically flush when buffer reaches maxBufferSize', async () => {
    const logService = new LogService(db);

    // Log 50 requests (maxBufferSize)
    for (let i = 1; i <= 50; i++) {
      logService.logRequest({
        method: 'POST',
        url: `/api/batch/${i}`,
        status: 201,
        duration: 2.0,
        ip: '127.0.0.1',
      });
    }

    await new Promise((r) => setTimeout(r, 50));
    // Should have automatically flushed into SQLite table
    const rawCount = await db.get<{ count: number }>('SELECT COUNT(*) as count FROM _logs');
    expect(rawCount?.count).toBe(50);

    logService.dispose();
  });

  it('should clean up timers and pending buffer on dispose()', async () => {
    const logService = new LogService(db);

    logService.logRequest({
      method: 'DELETE',
      url: '/api/cleanup',
      status: 204,
      duration: 0.8,
      ip: '127.0.0.1',
    });

    // Calling dispose() flushes remaining items and clears timer
    await logService.dispose();

    const rawCount = await db.get<{ count: number }>('SELECT COUNT(*) as count FROM _logs');
    expect(rawCount?.count).toBe(1);
  });

  it('should persist all buffered logs before database is closed when calling dispose()', async () => {
    const logService = new LogService(db);

    for (let i = 1; i <= 10; i++) {
      logService.logRequest({
        method: 'POST',
        url: `/api/shutdown/${i}`,
        status: 200,
        duration: 1.0,
      });
    }

    // Await dispose() and then immediately close the database
    await logService.dispose();
    await db.close();

    // Reopen database with fresh connection to verify records were persisted
    const freshDb = new DatabaseService(config);
    await freshDb.init();
    try {
      const countRow = await freshDb.get<{ count: number }>(
        'SELECT COUNT(*) as count FROM _logs WHERE url LIKE ?',
        '/api/shutdown/%'
      );
      expect(countRow?.count).toBe(10);
    } finally {
      await freshDb.close();
    }
  });

  it('should clear buffer and database records on clearLogs()', async () => {
    const logService = new LogService(db);

    logService.logRequest({
      method: 'GET',
      url: '/api/to-clear',
      status: 200,
      duration: 1.0,
      ip: '127.0.0.1',
    });

    await logService.clearLogs();

    const logs = await logService.getLogs(1, 10);
    expect(logs.totalItems).toBe(0);
    expect(logs.items).toHaveLength(0);

    logService.dispose();
  });

  it('should prune logs older than specified days and keep recent logs', async () => {
    const logService = new LogService(db);

    // Insert old log (35 days old)
    const oldDate = new Date(Date.now() - 35 * 86400000).toISOString();
    await db.prepare(`
      INSERT INTO _logs (id, method, url, status, duration, ip, authId, authCollection, userAgent, data, created)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('old_1', 'GET', '/old', 200, 1.0, null, null, null, null, null, oldDate);

    // Insert recent log (1 day old)
    const recentDate = new Date(Date.now() - 1 * 86400000).toISOString();
    await db.prepare(`
      INSERT INTO _logs (id, method, url, status, duration, ip, authId, authCollection, userAgent, data, created)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('recent_1', 'GET', '/recent', 200, 1.0, null, null, null, null, null, recentDate);

    const deletedCount = await logService.pruneLogs(30);
    expect(deletedCount).toBe(1);

    const remaining = await logService.getLogs(1, 10);
    expect(remaining.totalItems).toBe(1);
    expect(remaining.items[0].id).toBe('recent_1');

    logService.dispose();
  });

  it('should defensively handle circular references in entry.data without throwing', async () => {
    const logService = new LogService(db);

    const circularObj: any = { message: 'hello' };
    circularObj.self = circularObj;

    expect(() => {
      logService.logRequest({
        method: 'POST',
        url: '/api/circular',
        status: 500,
        duration: 12.3,
        data: circularObj,
      });
    }).not.toThrow();

    const logs = await logService.getLogs(1, 10);
    expect(logs.totalItems).toBe(1);
    expect(logs.items[0].url).toBe('/api/circular');
    expect(logs.items[0].data).toBeNull();

    logService.dispose();
  });

  it('should safely serialize objects containing BigInt in entry.data without throwing', async () => {
    const logService = new LogService(db);

    expect(() => {
      logService.logRequest({
        method: 'GET',
        url: '/api/bigint',
        status: 200,
        duration: 4.5,
        data: { amount: 1000000000000000000n, label: 'wei' },
      });
    }).not.toThrow();

    const logs = await logService.getLogs(1, 10);
    expect(logs.totalItems).toBe(1);
    expect(logs.items[0].url).toBe('/api/bigint');
    expect(logs.items[0].data).toEqual({ amount: '1000000000000000000', label: 'wei' });

    logService.dispose();
  });

  it('should reject non-finite or negative olderThanDays in pruneLogs', async () => {
    const logService = new LogService(db);
    await expect(logService.pruneLogs(Infinity)).rejects.toThrow(/Invalid olderThanDays parameter/);
    await expect(logService.pruneLogs(Number('1e309'))).rejects.toThrow(/Invalid olderThanDays parameter/);
    await expect(logService.pruneLogs(NaN)).rejects.toThrow(/Invalid olderThanDays parameter/);
    await expect(logService.pruneLogs(-5)).rejects.toThrow(/Invalid olderThanDays parameter/);
    logService.dispose();
  });

  describe('LogController Validation and Handling', () => {
    it('should reject non-finite olderThanDays with 400 Bad Request', async () => {
      const logService = new LogService(db);
      const controller = new LogController(logService);

      const invalidValues = ['Infinity', '1e309', '-Infinity', 'NaN', '-1', 'abc'];
      for (const val of invalidValues) {
        let code = 0;
        let response: any = null;
        const mockReply: any = {
          status: (c: number) => { code = c; return mockReply; },
          send: (b: any) => { response = b; return mockReply; },
        };

        await controller.clearLogs({ query: { olderThanDays: val } } as any, mockReply);
        expect(code).toBe(400);
        expect(response.message).toContain('Invalid olderThanDays parameter');
      }

      logService.dispose();
    });

    it('should clear logs and return 200 with olderThanDays parameter', async () => {
      const logService = new LogService(db);
      const controller = new LogController(logService);

      let code = 0;
      let response: any = null;
      const mockReply: any = {
        status: (c: number) => { code = c; return mockReply; },
        send: (b: any) => { response = b; return mockReply; },
      };

      await controller.clearLogs({ query: { olderThanDays: '7' } } as any, mockReply);
      expect(code).toBe(200);
      expect(response).toEqual({ success: true, deletedCount: 0, olderThanDays: 7 });

      logService.dispose();
    });

    it('should truncate all logs and return 204 when olderThanDays is omitted', async () => {
      const logService = new LogService(db);
      const controller = new LogController(logService);

      let code = 0;
      let response: any = null;
      const mockReply: any = {
        status: (c: number) => { code = c; return mockReply; },
        send: (b: any) => { response = b; return mockReply; },
      };

      await controller.clearLogs({ query: {} } as any, mockReply);
      expect(code).toBe(204);
      expect(response).toBeUndefined();

      logService.dispose();
    });
  });
});
