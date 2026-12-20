import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as driverLoader from '../src/modules/datastore/database/drivers/DriverPackageLoader';
import { MssqlDriver } from '../src/modules/datastore/database/drivers/MssqlDriver';

describe('MssqlDriver Unhandled Promise Rejection & Connection Handling', () => {
  let unhandledRejections: any[] = [];
  const onUnhandled = (err: any) => {
    unhandledRejections.push(err);
  };

  beforeEach(() => {
    unhandledRejections = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.removeListener('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
  });

  it('should not trigger UnhandledPromiseRejection when SQL Server host is unreachable at instantiation', async () => {
    class FailingConnectionPool {
      public config: any;
      public connectCalled = false;
      constructor(config: any) {
        this.config = config;
      }
      connect() {
        this.connectCalled = true;
        return Promise.reject(new Error('Failed to connect to localhost:1433 - connect ECONNREFUSED'));
      }
      close = vi.fn().mockResolvedValue(undefined);
      request = vi.fn();
    }

    vi.spyOn(driverLoader, 'loadDriverPackage').mockReturnValue({
      ConnectionPool: FailingConnectionPool,
    });

    // 1. String connection uri
    const driver1 = new MssqlDriver('mssql://sa:password@localhost:1433/testdb');
    // 2. Object with connectionString
    const driver2 = new MssqlDriver({ connectionString: 'mssql://sa:password@localhost:1433/testdb' });
    // 3. Object with server/port config
    const driver3 = new MssqlDriver({ server: 'unreachable-host', port: 1433, user: 'sa', password: 'pwd' });

    // Allow microtasks and event loop ticks to settle
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Must NOT have emitted any unhandledRejection events
    expect(unhandledRejections).toHaveLength(0);

    // ensureConnected and connect must catch and re-raise the connection rejection
    await expect(driver1.ensureConnected()).rejects.toThrow('ECONNREFUSED');
    await expect(driver2.ensureConnected()).rejects.toThrow('ECONNREFUSED');
    await expect(driver3.connect()).rejects.toThrow('ECONNREFUSED');
  });

  it('should resolve ensureConnected and connect when connection succeeds', async () => {
    class SuccessfulConnectionPool {
      public config: any;
      constructor(config: any) {
        this.config = config;
      }
      connect() {
        return Promise.resolve(this);
      }
      close = vi.fn().mockResolvedValue(undefined);
      request = vi.fn().mockReturnValue({
        batch: vi.fn().mockResolvedValue({}),
        query: vi.fn().mockResolvedValue({ recordset: [{ ok: 1 }] }),
        input: vi.fn(),
      });
    }

    vi.spyOn(driverLoader, 'loadDriverPackage').mockReturnValue({
      ConnectionPool: SuccessfulConnectionPool,
    });

    const driver = new MssqlDriver({
      server: 'localhost',
      port: 1433,
      user: 'sa',
      password: 'pwd',
      database: 'master',
    });

    await expect(driver.ensureConnected()).resolves.toBeUndefined();
    await expect(driver.connect()).resolves.toBeUndefined();
    expect(driver.isOpen()).toBe(true);

    const pingRes = await driver.ping();
    expect(pingRes).toBe(true);

    await driver.close();
    expect(driver.isOpen()).toBe(false);
  });
});

describe('MssqlDriver.qualifySql edge cases', () => {
  it('preserves string literals and comments, respects bracketed CTEs, and qualifies comma-joined tables', () => {
    const driver = new MssqlDriver({
      connectionPool: { request: () => ({}) },
      schemaName: 'app_sales',
    });

    // 1. Preserves string literals (including N'...') and comments while qualifying real tables
    const literalSql = `
      -- SELECT * FROM orders
      /* UPDATE items SET status = 'ok' */
      SELECT 'FROM orders' AS lit1, N'JOIN items' AS lit2, 'SCHEMA_NAME()' AS lit3
      FROM orders
      WHERE note = 'INSERT INTO customers' AND TABLE_SCHEMA = SCHEMA_NAME()
    `;
    const qualifiedLiteralSql = driver.qualifySql(literalSql);
    expect(qualifiedLiteralSql).toContain('-- SELECT * FROM orders');
    expect(qualifiedLiteralSql).toContain("/* UPDATE items SET status = 'ok' */");
    expect(qualifiedLiteralSql).toContain("'FROM orders' AS lit1");
    expect(qualifiedLiteralSql).toContain("N'JOIN items' AS lit2");
    expect(qualifiedLiteralSql).toContain("'SCHEMA_NAME()' AS lit3");
    expect(qualifiedLiteralSql).toContain("'INSERT INTO customers'");
    expect(qualifiedLiteralSql).toContain("TABLE_SCHEMA = 'app_sales'");
    expect(qualifiedLiteralSql).toContain('FROM [app_sales].[orders]');

    // 2. Respects bracketed and quoted CTEs while qualifying underlying tables
    const cteSql = `
      ;WITH [order_totals] (id, total) AS (
        SELECT customer_id, SUM(amount) FROM [orders] GROUP BY customer_id
      ), "vip_customers" AS (
        SELECT id FROM customers WHERE vip = 1
      )
      SELECT * FROM [order_totals] ot, "vip_customers" vc, items i
    `;
    const qualifiedCteSql = driver.qualifySql(cteSql);
    expect(qualifiedCteSql).toContain('FROM [app_sales].[orders]');
    expect(qualifiedCteSql).toContain('FROM [app_sales].[customers]');
    expect(qualifiedCteSql).toContain('FROM [order_totals] ot, "vip_customers" vc, [app_sales].[items] i');
    expect(qualifiedCteSql).not.toContain('[app_sales].[order_totals]');
    expect(qualifiedCteSql).not.toContain('[app_sales].[vip_customers]');

    // 3. Qualifies comma-joined tables after derived tables, TVFs, WITH (NOLOCK), and JOINs
    const commaJoinSql = `
      SELECT *
      FROM (SELECT id FROM archived_orders) sub,
           orders WITH (NOLOCK),
           OPENJSON(payload) j,
           customers c
    `;
    const qualifiedCommaSql = driver.qualifySql(commaJoinSql);
    expect(qualifiedCommaSql).toContain('FROM [app_sales].[archived_orders]');
    expect(qualifiedCommaSql).toContain('[app_sales].[orders] WITH (NOLOCK)');
    expect(qualifiedCommaSql).toContain('OPENJSON(payload) j');
    expect(qualifiedCommaSql).not.toContain('[app_sales].[OPENJSON]');
    expect(qualifiedCommaSql).toContain('[app_sales].[customers] c');

    const joinThenCommaSql =
      'SELECT * FROM orders o JOIN items i ON i.order_id = o.id, customers c';
    expect(driver.qualifySql(joinThenCommaSql)).toBe(
      'SELECT * FROM [app_sales].[orders] o JOIN [app_sales].[items] i ON i.order_id = o.id, [app_sales].[customers] c'
    );

    // 4. Preserves already schema-qualified tables and handles OBJECT_ID(N'table')
    const alreadyQualifiedSql =
      "SELECT * FROM dbo.users, items WHERE id = OBJECT_ID(N'orders', 'U')";
    expect(driver.qualifySql(alreadyQualifiedSql)).toBe(
      "SELECT * FROM dbo.users, [app_sales].[items] WHERE id = OBJECT_ID(N'[app_sales].[orders]', 'U')"
    );
  });
});
