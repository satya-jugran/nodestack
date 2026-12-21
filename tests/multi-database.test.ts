import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../src/kernel/config/ConfigService';
import { DatabaseService } from '../src/modules/datastore/database/DatabaseService';
import { DatabaseConfigService } from '../src/modules/datastore/database/config/DatabaseConfigService';
import { DriverRegistry, DatabaseConfig } from '../src/modules/datastore/database/drivers/DriverRegistry';
import { DatabaseMigrationService } from '../src/modules/datastore/database/migration/DatabaseMigrationService';
import { SystemMigrations } from '../src/modules/datastore/database/migrations/SystemMigrations';
import { NodeSqliteDriver } from '../src/modules/datastore/database/drivers/NodeSqliteDriver';
import { PostgresDriver } from '../src/modules/datastore/database/drivers/PostgresDriver';
import { MssqlDriver } from '../src/modules/datastore/database/drivers/MssqlDriver';
import { PostgresDialect } from '../src/modules/datastore/database/dialects/PostgresDialect';
import { FtsService } from '../src/modules/datastore/records/FtsService';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { AppManager } from '../src/control-plane/tenants/AppManager';
import { AppRegistry } from '../src/control-plane/tenants/AppRegistry';
import { DatabaseController } from '../src/gateway/http/controllers/DatabaseController';
import { AdminUIBundler } from '../src/gateway/admin/AdminUIBundler';
import { AuthService } from '../src/modules/iam/auth/AuthService';
import { UserService } from '../src/modules/iam/auth/UserService';
import { IdentityService } from '../src/modules/iam/auth/IdentityService';
import { AuthMiddleware } from '../src/gateway/http/middleware/AuthMiddleware';
import { AppError, UnauthorizedError, NotFoundError, ConflictError } from '../src/kernel/errors/AppError';
import { MssqlDialect } from '../src/modules/datastore/database/dialects/MssqlDialect';
import { MssqlFtsDriver } from '../src/modules/datastore/records/fts/MssqlFtsDriver';
import { PostgresFtsDriver } from '../src/modules/datastore/records/fts/PostgresFtsDriver';
import { RecordService } from '../src/modules/datastore/records/RecordService';
import { RecordValidator } from '../src/modules/datastore/records/RecordValidator';
import { QueryFilterParser } from '../src/modules/datastore/records/QueryFilterParser';
import { SchemaField } from '../src/modules/datastore/schema/models/Field';
import { SchemaService } from '../src/modules/datastore/schema/SchemaService';
import { LogicalSnapshotDriver } from '../src/modules/datastore/snapshots/drivers/LogicalSnapshotDriver';
import { SqliteToRemoteSnapshotDriver } from '../src/modules/datastore/snapshots/drivers/SqliteToRemoteSnapshotDriver';
import { AnalyticsService } from '../src/modules/observability/analytics/AnalyticsService';
import { LogService } from '../src/modules/observability/logger/LogService';
import { SqliteQueueDriver } from '../src/modules/messaging/queue/drivers/SqliteQueueDriver';
import { SqliteDialect } from '../src/modules/datastore/database/dialects/SqliteDialect';

describe('Multi-Database Architecture & Configuration Tests', () => {
  const testDir = path.resolve(__dirname, '../.test_multi_db_data');

  beforeEach(() => {
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
  });

  // ============================================================
  // 1. DatabaseConfigService & AES-256-GCM Encryption Tests
  // ============================================================
  describe('DatabaseConfigService & Encryption', () => {
    it('should encrypt and decrypt database credentials symmetrically using AES-256-GCM', async () => {
      const config = new ConfigService({ dataDir: testDir, jwtSecret: 'super-secret-key-12345' });
      const systemDriver = new NodeSqliteDriver(':memory:');
      const service = new DatabaseConfigService(config, systemDriver);

      const plainConfig: DatabaseConfig = {
        provider: 'postgres',
        host: 'localhost',
        port: 5432,
        user: 'postgres_admin',
        password: 'TopSecretPassword!',
        database: 'production_db',
        connectionString: 'postgresql://postgres_admin:TopSecretPassword!@localhost:5432/production_db',
      };

      const encrypted = service.encryptConfig(plainConfig);
      expect(encrypted.encryptedConfig).toBeDefined();
      expect(encrypted.iv).toBeDefined();
      expect(encrypted.authTag).toBeDefined();
      expect(encrypted.encryptedConfig).not.toContain('TopSecretPassword!');

      const decrypted = service.decryptConfig(encrypted.encryptedConfig, encrypted.iv, encrypted.authTag);
      expect(decrypted.provider).toBe('postgres');
      expect(decrypted.password).toBe('TopSecretPassword!');
      expect(decrypted.database).toBe('production_db');

      await systemDriver.close();
    });

    it('should redact sensitive passwords and connection strings for safe public API exposure', async () => {
      const config = new ConfigService({ dataDir: testDir });
      const systemDriver = new NodeSqliteDriver(':memory:');
      const service = new DatabaseConfigService(config, systemDriver);

      const rawConfig: DatabaseConfig = {
        provider: 'postgres',
        host: 'db.example.com',
        user: 'app_user',
        password: 'sensitive_db_password',
        connectionString: 'postgres://app_user:sensitive_db_password@db.example.com:5432/nodestack',
        readReplicas: [
          'postgres://app_user:replica_secret1@replica1.example.com:5432/nodestack',
          'postgres://app_user:replica_secret2@replica2.example.com:5432/nodestack',
        ],
      };

      const redacted = service.redactConfig(rawConfig);
      expect(redacted.password).toBe('••••••••');
      expect(redacted.connectionString).toBe('postgres://app_user:••••••••@db.example.com:5432/nodestack');
      expect(redacted.host).toBe('db.example.com');
      expect(redacted.readReplicas).toBeDefined();
      expect(redacted.readReplicas![0]).toBe('postgres://app_user:••••••••@replica1.example.com:5432/nodestack');
      expect(redacted.readReplicas![1]).toBe('postgres://app_user:••••••••@replica2.example.com:5432/nodestack');

      await systemDriver.close();
    });

    it('should initialize _db_configs table and return default SQLite config if none is active', async () => {
      const config = new ConfigService({ dataDir: testDir });
      const systemDriver = new NodeSqliteDriver(':memory:');
      const service = new DatabaseConfigService(config, systemDriver);

      const activeConfig = await service.getActiveConfig();
      expect(activeConfig.provider).toBe('sqlite');
      expect(activeConfig.dbPath).toBe(config.getAppDbPath('default'));

      // Verify that saving another configuration sets it as active
      const pgConfig: DatabaseConfig = {
        provider: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        user: 'admin',
        password: 'pwd',
        database: 'mydb',
      };

      await service.saveConfig(pgConfig, true);
      const updatedActive = await service.getActiveConfig();
      expect(updatedActive.provider).toBe('postgres');
      expect(updatedActive.host).toBe('127.0.0.1');
      expect(updatedActive.password).toBe('pwd');

      await systemDriver.close();
    });
  });

  // ============================================================
  // 2. DriverRegistry Tests
  // ============================================================
  describe('DriverRegistry', () => {
    it('should list all supported database providers symmetrically', () => {
      const registry = new DriverRegistry();
      const providers = registry.listAvailableProviders();
      expect(providers).toContain('sqlite');
      expect(providers).toContain('postgres');
      expect(providers).toContain('mssql');
    });

    it('should create and ping SQLite driver seamlessly', async () => {
      const registry = new DriverRegistry();
      const driver = await registry.createDriver({
        provider: 'sqlite',
        dbPath: ':memory:',
      });

      expect(driver).toBeDefined();
      expect(driver.isOpen()).toBe(true);
      expect(await driver.ping()).toBe(true);
      expect(driver.dialect.quoteIdentifier('users')).toBe('"users"');

      await driver.close();
    });

    it('should route SELECT queries to read replicas and mutations to primary pool in PostgresDriver', async () => {
      const primaryQueries: string[] = [];
      const replicaQueries: string[] = [];

      const mockPrimaryPool: any = {
        query: async (sql: string, params?: any[]) => {
          primaryQueries.push(sql);
          return { rows: [{ id: 1, name: 'primary' }], rowCount: 1 };
        },
        connect: async () => ({
          query: async (sql: string, params?: any[]) => {
            if (sql.startsWith('SET search_path') || sql.startsWith('DISCARD')) {
              return { rows: [] };
            }
            return mockPrimaryPool.query(sql, params);
          },
          release: () => {},
        }),
        end: async () => {},
      };

      const mockReplicaPool: any = {
        query: async (sql: string, params?: any[]) => {
          replicaQueries.push(sql);
          return { rows: [{ id: 1, name: 'replica' }], rowCount: 1 };
        },
        connect: async () => ({
          query: async (sql: string, params?: any[]) => {
            if (sql.startsWith('SET search_path') || sql.startsWith('DISCARD')) {
              return { rows: [] };
            }
            return mockReplicaPool.query(sql, params);
          },
          release: () => {},
        }),
        end: async () => {},
      };

      const driver = new PostgresDriver({
        pool: mockPrimaryPool,
        replicaPools: [mockReplicaPool],
      });

      // 1. SELECT query should route to replica
      const selectRes = await driver.prepare('SELECT * FROM users WHERE id = ?').all(1);
      expect(selectRes[0].name).toBe('replica');
      expect(replicaQueries.length).toBe(1);
      expect(primaryQueries.length).toBe(0);

      // 2. INSERT query should route to primary
      await driver.prepare('INSERT INTO users (name) VALUES (?)').run('Alice');
      expect(primaryQueries.length).toBe(1);
      expect(replicaQueries.length).toBe(1);

      // 3. Fallback: if replica query drops, falls back to primary automatically
      mockReplicaPool.query = async () => {
        throw new Error('replica connection dropped');
      };
      const fallbackRes = await driver.prepare('SELECT * FROM users WHERE id = ?').all(1);
      expect(fallbackRes[0].name).toBe('primary');
      expect(primaryQueries.length).toBe(2);

      await driver.close();
    });
  });

  // ============================================================
  // 3. Symmetric DatabaseMigrationService Tests
  // ============================================================
  describe('DatabaseMigrationService', () => {
    it('should perform symmetric schema and data migration between two databases', async () => {
      const sourceDriver = new NodeSqliteDriver(':memory:');
      const targetDriver = new NodeSqliteDriver(':memory:');

      // 1. Setup source database with collections and records
      await sourceDriver.exec(`
        CREATE TABLE _collections (
          id TEXT PRIMARY KEY,
          name TEXT UNIQUE NOT NULL,
          type TEXT NOT NULL,
          schema TEXT NOT NULL,
          system INTEGER NOT NULL DEFAULT 0,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);

      const now = new Date().toISOString();
      await sourceDriver.prepare(`
        INSERT INTO _collections (id, name, type, schema, system, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('col_articles', 'articles', 'base', JSON.stringify([
        { id: 'f_title', name: 'title', type: 'text', required: true },
        { id: 'f_views', name: 'views', type: 'number', required: false },
      ]), 0, now, now);

      await sourceDriver.exec(`
        CREATE TABLE articles (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          views INTEGER,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);

      await sourceDriver.prepare(`
        INSERT INTO articles (id, title, views, created, updated)
        VALUES (?, ?, ?, ?, ?)
      `).run('art_1', 'Hello NodeStack', 42, now, now);

      await sourceDriver.prepare(`
        INSERT INTO articles (id, title, views, created, updated)
        VALUES (?, ?, ?, ?, ?)
      `).run('art_2', 'Multi-Database Architecture', 100, now, now);

      // 2. Perform migration
      const res = await DatabaseMigrationService.migrateAppScope(sourceDriver, targetDriver);
      expect(res.collectionsCount).toBe(1);
      expect(res.recordsCount).toBe(2);

      // 3. Verify target database has matching collections and records
      const targetCols = await targetDriver.prepare('SELECT * FROM _collections').all<any>();
      const userCol = targetCols.find((c: any) => c.name === 'articles');
      expect(userCol).toBeDefined();
      expect(userCol.name).toBe('articles');

      const targetRecords = await targetDriver.prepare('SELECT * FROM articles ORDER BY id ASC').all<any>();
      expect(targetRecords).toHaveLength(2);
      expect(targetRecords[0].title).toBe('Hello NodeStack');
      expect(Number(targetRecords[0].views)).toBe(42);
      expect(targetRecords[1].title).toBe('Multi-Database Architecture');
      expect(Number(targetRecords[1].views)).toBe(100);

      await sourceDriver.close();
      await targetDriver.close();
    });
  });

  // ============================================================
  // 4. HTTP Admin Endpoints & DatabaseController Integration
  // ============================================================
  describe('DatabaseController HTTP Integration', () => {
    it('should expose /api/system/database/status and return active SQLite provider status', async () => {
      const app = await NodeStack.create({ dataDir: testDir });

      await app.auth.createAdmin('admin@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('admin@nodestack.dev', 'password123');

      const res = await app.server.inject({
        method: 'GET',
        url: '/api/system/database/status',
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json.provider).toBe('sqlite');
      expect(json.connected).toBe(true);
      expect(json.availableProviders).toContain('sqlite');
      expect(json.availableProviders).toContain('postgres');
      expect(json.availableProviders).toContain('mssql');

      await app.close();
    });

    it('should test connections via /api/system/database/test including read replicas', async () => {
      const app = await NodeStack.create({ dataDir: testDir });

      await app.auth.createAdmin('admin@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('admin@nodestack.dev', 'password123');

      // 1. Valid test with primary and valid replicas
      const res = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/test',
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
        payload: {
          provider: 'sqlite',
          dbPath: ':memory:',
          readReplicas: [':memory:'],
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json.ok).toBe(true);
      expect(json.replicas).toBeDefined();
      expect(json.replicas.length).toBe(1);
      expect(json.replicas[0].ok).toBe(true);

      // 2. Test with an unreachable / invalid replica URL
      const failRes = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/test',
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
        payload: {
          provider: 'sqlite',
          dbPath: ':memory:',
          readReplicas: ['Z:\\nonexistent_invalid_drive\\db.sqlite'],
        },
      });

      expect(failRes.statusCode).toBe(200);
      const failJson = JSON.parse(failRes.payload);
      expect(failJson.ok).toBe(false);
      expect(failJson.replicas).toBeDefined();
      expect(failJson.replicas[0].ok).toBe(false);
      expect(failJson.error).toContain('One or more read replicas failed connection test');

      await app.close();
    });
  });
  // ============================================================
  // 5. Admin UI Integration & Bundler Tests
  // ============================================================
  describe("Admin UI Database Integration", () => {
    it("should bundle database.js and include database controls in Admin UI", () => {
      const uiDir = path.resolve(__dirname, "../src/gateway/admin/ui");
      const html = AdminUIBundler.bundle(uiDir);

      expect(html).toContain("sidebar-database-link");
      expect(html).toContain("sidebar-database-badge");
      expect(html).toContain("Database Engine Configuration");
      expect(html).toContain("openDatabaseModal");
      expect(html).toContain("executeDatabaseSwitch");
      expect(html).toContain("nav-database");
      expect(html).toContain("db-field-replicas");
      expect(html).toContain("Read Replicas (Optional — HA Multi-Cluster)");
    });
  });

  // ============================================================
  // 6. Review Assessment Remediation Unit Tests (Items 1-12)
  // ============================================================
  describe('Review Assessment Remediation Unit Tests (Items 1-12)', () => {
    // Finding 1: PostgreSQL Connection Pool search_path Pollution
    it('Finding 1: should set search_path on checkout and reset to public before connection release in PostgresDriver', async () => {
      const executedCommands: string[] = [];
      let released = false;

      const mockConn = {
        query: async (sql: string) => {
          executedCommands.push(sql);
          return { rows: [{ id: 1 }] };
        },
        release: () => {
          released = true;
        },
      };

      const mockPool = {
        connect: async () => mockConn,
        query: async (sql: string) => mockConn.query(sql),
        end: async () => {},
      };

      const driver = new PostgresDriver({
        pool: mockPool,
        schemaName: 'app_tenant_alpha',
      });

      await driver.prepare('SELECT * FROM users').all();

      // Check search_path isolation lifecycle
      expect(executedCommands).toContain('SET search_path TO "app_tenant_alpha", public');
      expect(executedCommands).toContain('DISCARD TEMP; SET search_path TO public;');
      expect(released).toBe(true);

      await driver.close();
    });

    // Finding 2: Multi-Tenant Schema Naming & MSSQL Schema Isolation
    it('Finding 2: should normalize schema naming and qualify MSSQL tables with [schemaName]', async () => {
      const mockPool = {
        query: async () => ({ rows: [] }),
        end: async () => {},
      };

      const pgDriver = new PostgresDriver({ pool: mockPool });
      const defaultPg = await pgDriver.withSchema('default');
      expect(defaultPg.getSchemaName()).toBe('public');

      const tenantPg = await pgDriver.withSchema('ecommerce-store');
      expect(tenantPg.getSchemaName()).toBe('app_ecommerce_store');

      const mssqlExecuted: string[] = [];
      const mockMssqlPool = {
        request: () => ({
          input: () => {},
          query: async (sql: string) => {
            mssqlExecuted.push(sql);
            return { recordset: [] };
          },
        }),
        close: async () => {},
      };

      const mssqlDriver = new MssqlDriver({
        connectionPool: mockMssqlPool,
        schemaName: 'app_beta',
      });

      expect(mssqlDriver.getSchemaName()).toBe('app_beta');

      await mssqlDriver.prepare('SELECT id, name FROM users WHERE id = @p1').all(1);
      expect(mssqlExecuted[0]).toContain('[app_beta].[users]');

      await mssqlDriver.prepare('SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = SCHEMA_NAME()').all();
      expect(mssqlExecuted[1]).toContain("TABLE_SCHEMA = 'app_beta'");
    });

    // Finding 3: FtsService Hot-Swap Driver Refresh
    it('Finding 3: should refresh IFtsDriver dynamically when database dialect changes', () => {
      const config = new ConfigService();
      const dbService = new DatabaseService(config);

      const fts = new FtsService(dbService);
      expect(fts.getFtsDriver().constructor.name).toBe('SqliteFts5Driver');

      // Emulate hot-swap to postgres dialect
      Object.defineProperty(dbService, 'dialect', {
        get: () => ({ name: 'postgres' }),
        configurable: true,
      });

      expect(fts.getFtsDriver().constructor.name).toBe('PostgresFtsDriver');
    });

    // Finding 4: Async Function Support in DatabaseService.transaction()
    it('Finding 4: should permit async transaction callbacks across all drivers and not expose sync transaction APIs', async () => {
      const config = new ConfigService();
      const sqliteDb = new DatabaseService(config);

      // 1. SQLite permits async callbacks
      const sqliteRes = await sqliteDb.transaction(async () => {
        return 1;
      });
      expect(sqliteRes).toBe(1);

      // 2. v3 pure-async contract: synchronous transactionSync is removed
      expect((sqliteDb as any).transactionSync).toBeUndefined();
      expect((sqliteDb.getRootDriver() as any).transactionSync).toBeUndefined();

      // 3. Async driver (PostgreSQL) allows async callbacks
      const mockPgDriver: any = {
        dialect: { name: 'postgres' },
        isOpen: () => true,
        transaction: async (cb: any) => {
          return await cb(mockPgDriver);
        },
      };

      const pgDb = new DatabaseService(config, mockPgDriver);
      const res = await pgDb.transaction(async () => {
        return 42;
      });
      expect(res).toBe(42);
      await sqliteDb.close();
    });

    // Finding 6: MSSQL ADO.NET Password Redaction
    it('Finding 6: should redact passwords in both URI and ADO.NET connection strings', () => {
      const config = new ConfigService();
      const service = new DatabaseConfigService(config);

      // ADO.NET formats
      const ado1 = 'Server=localhost;Database=mydb;User Id=sa;Password=Secret123!;Encrypt=true';
      expect(service.redactConnectionString(ado1)).toBe(
        'Server=localhost;Database=mydb;User Id=sa;Password=••••••••;Encrypt=true'
      );

      const ado2 = 'Server=127.0.0.1,1433;Database=test;User Id=app;Pwd=SuperSecretPassword;';
      expect(service.redactConnectionString(ado2)).toBe(
        'Server=127.0.0.1,1433;Database=test;User Id=app;Pwd=••••••••;'
      );

      // URI format
      const uri = 'postgresql://admin:super_secret_pg_pass@pg.cluster.internal:5432/production';
      expect(service.redactConnectionString(uri)).toBe(
        'postgresql://admin:••••••••@pg.cluster.internal:5432/production'
      );
    });

    // Finding 7: Mutating CTE & Row Locking Routing in Read-Write Classifier
    it('Finding 7: should route mutating CTEs and row locking clauses to primary, not read replica', async () => {
      const primaryQueries: string[] = [];
      const replicaQueries: string[] = [];

      const mockConn = (poolName: string, queries: string[]) => ({
        query: async (sql: string) => {
          if (sql.startsWith('SET search_path') || sql.startsWith('DISCARD')) return { rows: [] };
          queries.push(sql);
          return { rows: [{ id: 1, name: poolName }] };
        },
        release: () => {},
      });

      const mockPrimaryPool = {
        connect: async () => mockConn('primary', primaryQueries),
        query: async (sql: string) => {
          primaryQueries.push(sql);
          return { rows: [{ id: 1, name: 'primary' }] };
        },
        end: async () => {},
      };

      const mockReplicaPool = {
        connect: async () => mockConn('replica', replicaQueries),
        query: async (sql: string) => {
          replicaQueries.push(sql);
          return { rows: [{ id: 1, name: 'replica' }] };
        },
        end: async () => {},
      };

      const driver = new PostgresDriver({
        pool: mockPrimaryPool,
        replicaPools: [mockReplicaPool],
      });

      // 1. Mutating CTE should route to primary
      const cteSql = 'WITH updated AS (UPDATE users SET name = $1 RETURNING *) SELECT * FROM updated';
      await driver.prepare(cteSql).all('Alice');
      expect(primaryQueries).toContain(cteSql);
      expect(replicaQueries.length).toBe(0);

      // 2. SELECT ... FOR UPDATE should route to primary
      const lockSql = 'SELECT * FROM accounts WHERE id = $1 FOR UPDATE';
      await driver.prepare(lockSql).all(1);
      expect(primaryQueries).toContain(lockSql);
      expect(replicaQueries.length).toBe(0);

      // 3. Regular read should route to replica
      const readSql = 'SELECT * FROM accounts WHERE id = $1';
      await driver.prepare(readSql).all(1);
      expect(replicaQueries).toContain(readSql);

      await driver.close();
    });

    // Finding 9: DriverRegistry Respects options.trustServerCertificate
    it('Finding 9: should forward trustServerCertificate and encrypt options in DriverRegistry', async () => {
      let createdOptions: any = null;
      const registry = new DriverRegistry();
      registry.register('mock-mssql', (config) => {
        createdOptions = {
          trustServerCertificate: config.options?.trustServerCertificate !== undefined
            ? Boolean(config.options.trustServerCertificate)
            : true,
          encrypt: config.options?.encrypt !== undefined
            ? Boolean(config.options.encrypt)
            : (typeof config.ssl === 'boolean' ? config.ssl : true),
        };
        return { dialect: { name: 'mssql' } } as any;
      });

      await registry.createDriver({
        provider: 'mock-mssql',
        options: { trustServerCertificate: false, encrypt: false },
      });

      expect(createdOptions).toEqual({
        trustServerCertificate: false,
        encrypt: false,
      });

      const mssqlDriver = new MssqlDriver({
        connectionPool: { close: async () => {} },
        options: { trustServerCertificate: false },
      });
      expect(mssqlDriver.dialect.name).toBe('mssql');
    });

    // Finding 11: CLI Active Database Driver Loading
    it('Finding 11: should expose loadActiveDatabaseDriver on NodeStack instance', async () => {
      const app = await NodeStack.create({ dataDir: testDir });
      expect(typeof app.loadActiveDatabaseDriver).toBe('function');
      await expect(app.loadActiveDatabaseDriver()).resolves.toBeUndefined();
      await app.close();
    });

    it('should fail closed with 503 and lock app scope when configured remote database is unreachable on startup', async () => {
      const failClosedDir = path.join(testDir, 'fail_closed_test_' + Date.now());
      fs.mkdirSync(failClosedDir, { recursive: true });

      const app = await NodeStack.create({ dataDir: failClosedDir });
      await app.auth.createAdmin('failclosed_admin@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('failclosed_admin@nodestack.dev', 'password123');

      // Save an unreachable postgres configuration for app 'unreachable-app'
      const scope = await app.apps.create({
        name: 'unreachable-app',
        displayName: 'Unreachable App',
      });
      await app.databaseConfig.saveConfig({
        provider: 'postgres',
        connectionString: 'postgresql://postgres:wrongpass@127.0.0.1:59999/nonexistent?connectionTimeoutMillis=500',
      }, true, 'unreachable-app');

      // Now run loadActiveDatabaseDriver()
      await app.loadActiveDatabaseDriver();

      // App scope must be locked to prevent split-brain data corruption
      expect(scope.db.isDatabaseLocked()).toBe(true);
      expect(() => scope.db.prepare('SELECT 1').get()).toThrow(/unreachable|blocked/i);

      // Status endpoint must report disconnected with error
      const statusRes = await app.server.inject({
        method: 'GET',
        url: '/api/system/database/status?app=unreachable-app',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(statusRes.statusCode).toBe(200);
      const json = statusRes.json();
      expect(json.connected).toBe(false);
      expect(json.error).toContain('unreachable');

      await app.close();
    });

    // Finding 5: MaintenanceGate Lock during Switch
    it('Finding 5: should execute switchDatabase within MaintenanceGate.executeExclusive', async () => {
      let exclusiveCalled = false;
      const mockMaintenanceGate: any = {
        executeExclusive: async (fn: any) => {
          exclusiveCalled = true;
          return await fn();
        },
      };

      const mockDbConfigService: any = {
        testConnection: async () => ({ ok: true }),
        saveConfig: async () => 'cfg_123',
      };

      const mockRootDriver: any = {
        close: async () => {},
        dialect: { name: 'sqlite' },
      };

      const mockRootDb: any = {
        getRootDriver: () => mockRootDriver,
      };

      const mockAppManager: any = {
        registry: { getAllApps: async () => [] },
        switchDriver: async () => {},
      };

      const controller = new DatabaseController(
        mockDbConfigService,
        mockAppManager,
        mockRootDb,
        mockMaintenanceGate
      );

      let replyData: any = null;
      const mockReply: any = {
        status: () => mockReply,
        code: () => mockReply,
        send: (d: any) => { replyData = d; },
      };

      await controller.switchDatabase(
        { body: { config: { provider: 'sqlite', dbPath: ':memory:' }, migrateData: false } } as any,
        mockReply
      );

      expect(exclusiveCalled).toBe(true);
      expect(replyData?.success).toBe(true);
    });

    // Finding 8: Post-migration count verification failure
    it('Finding 8: should throw on record count mismatch during migration verification', async () => {
      const source = new NodeSqliteDriver(':memory:');
      const target = new NodeSqliteDriver(':memory:');

      await SystemMigrations.run(source);
      await SystemMigrations.run(target);

      await source.exec(`CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT, created TEXT, updated TEXT)`);
      const now = new Date().toISOString();
      const postSchema = JSON.stringify([
        { id: 'f_title', name: 'title', type: 'text', required: false, unique: false },
      ]);
      await source.prepare(`
        INSERT INTO _collections (id, name, type, system, schema, indexes, options, created, updated)
        VALUES ('col_posts', 'posts', 'base', 0, ?, '[]', '{}', ?, ?)
      `).run(postSchema, now, now);

      await source.prepare(`INSERT INTO posts (id, title, created, updated) VALUES ('p1', 'Post 1', ?, ?)`).run(now, now);
      await source.prepare(`INSERT INTO posts (id, title, created, updated) VALUES ('p2', 'Post 2', ?, ?)`).run(now, now);

      // Monkey-patch target to simulate record count mismatch
      const originalPrepare = target.prepare.bind(target);
      target.prepare = (sql: string) => {
        if (sql.includes('SELECT COUNT(*) AS total FROM "posts"')) {
          return {
            get: async () => ({ total: 1 }), // Return 1 instead of 2
          } as any;
        }
        return originalPrepare(sql);
      };

      await expect(
        DatabaseMigrationService.migrateAppScope(source, target)
      ).rejects.toThrow("Migration verification failed for collection 'posts': count mismatch (source: 2, target: 1)");

      await source.close();
      await target.close();
    });

    // Finding 12: Concurrent replica testing & strip replicas from primary test driver
    it('Finding 12: should strip readReplicas when testing primary driver and test replicas concurrently', async () => {
      const config = new ConfigService();
      const service = new DatabaseConfigService(config);

      let primaryHadReplicas = true;
      service.getDriverRegistry().register('test-finding-12', (cfg) => {
        if (!cfg.connectionString?.includes('replica')) {
          primaryHadReplicas = Array.isArray(cfg.readReplicas) && cfg.readReplicas.length > 0;
        }
        return {
          ping: async () => true,
          exec: async () => {},
          close: async () => {},
          dialect: { name: 'sqlite' },
        } as any;
      });

      const res = await service.testConnection({
        provider: 'test-finding-12',
        readReplicas: ['test://replica1', 'test://replica2'],
      });

      expect(res.ok).toBe(true);
      expect(primaryHadReplicas).toBe(false);
      expect(res.replicas?.length).toBe(2);
      expect(res.replicas?.[0].ok).toBe(true);
      expect(res.replicas?.[1].ok).toBe(true);
    });
  });

  // ============================================================
  // 7. Round 2 Review Edge Case Tests
  // ============================================================
  describe('Round 2 Review Edge Case Tests', () => {
    // 1. _params table migration without id column
    it('Round 2 Item 1: should migrate _params key-value table using key as primary key without error', async () => {
      const source = new NodeSqliteDriver(':memory:');
      const target = new NodeSqliteDriver(':memory:');

      await SystemMigrations.run(source);
      await SystemMigrations.run(target);

      // Insert custom system params into source
      await source.prepare('INSERT INTO _params (key, value) VALUES (?, ?)').run('app_title', 'My Custom Title');
      await source.prepare('INSERT INTO _params (key, value) VALUES (?, ?)').run('app_color', '#ff5500');

      // Migrate
      await DatabaseMigrationService.migrateAppScope(source, target);

      // Verify records on target
      const titleRow = await target.prepare('SELECT value FROM _params WHERE key = ?').get<any>('app_title');
      const colorRow = await target.prepare('SELECT value FROM _params WHERE key = ?').get<any>('app_color');
      expect(titleRow?.value).toBe('My Custom Title');
      expect(colorRow?.value).toBe('#ff5500');

      await source.close();
      await target.close();
    });

    // 2. 5-second self-drain delay exemption on /database/switch
    it('Round 2 Item 2: should exempt POST /api/system/database/switch from MaintenanceGate blocking', async () => {
      const app = await NodeStack.create({ dataDir: testDir });
      await app.auth.createAdmin('admin@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('admin@nodestack.dev', 'password123');

      // Emulate switch request and verify it responds well under the 5000ms drainTimeoutMs
      const start = Date.now();
      const res = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/switch',
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
        payload: {
          config: {
            provider: 'sqlite',
            dbPath: ':memory:',
          },
          migrateData: false,
        },
      });

      const elapsed = Date.now() - start;
      expect(res.statusCode).toBe(200);
      expect(elapsed).toBeLessThan(3000);

      await app.close();
    });

    // 3. Shared pool closure on driver switch or shutdown
    it('Round 2 Item 3: should close previous root customDriver on switchDriver and during closeAllAsync', async () => {
      let root1Closed = false;
      let root2Closed = false;

      const mockRoot1: any = {
        withSchema: async () => ({
          close: async () => {},
          dialect: { name: 'postgres' },
        }),
        close: async () => {
          root1Closed = true;
        },
      };

      const mockRoot2: any = {
        withSchema: async () => ({
          close: async () => {},
          dialect: { name: 'postgres' },
        }),
        close: async () => {
          root2Closed = true;
        },
      };

      const config = new ConfigService();
      const registry = new AppRegistry(config);
      const appManager = new AppManager(registry, config, mockRoot1);

      // Switch to mockRoot2 -> mockRoot1 should be closed
      await appManager.switchDriver(mockRoot2);
      expect(root1Closed).toBe(true);
      expect(root2Closed).toBe(false);

      // Close all -> mockRoot2 should be closed
      await appManager.closeAllAsync();
      expect(root2Closed).toBe(true);
    });

    // 4. MssqlDriver qualifySql rewrites OBJECT_ID('table') to [app_<slug>].[table]
    it('Round 2 Item 4: should qualify OBJECT_ID table arguments with tenant schema', () => {
      const mockPool = { close: async () => {} };
      const driver = new MssqlDriver({
        connectionPool: mockPool,
        schemaName: 'app_ecommerce',
      });

      const ddl1 = "IF OBJECT_ID('orders', 'U') IS NOT NULL DROP TABLE orders";
      const qualified1 = driver.qualifySql(ddl1);
      expect(qualified1).toContain("OBJECT_ID('[app_ecommerce].[orders]', 'U')");
      expect(qualified1).toContain("DROP TABLE [app_ecommerce].[orders]");

      const ddl2 = "IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'idx_orders_status' AND object_id = OBJECT_ID('orders'))";
      const qualified2 = driver.qualifySql(ddl2);
      expect(qualified2).toContain("OBJECT_ID('[app_ecommerce].[orders]')");

      // Should not alter if already qualified
      const ddl3 = "IF OBJECT_ID('[app_ecommerce].[orders]') IS NOT NULL";
      expect(driver.qualifySql(ddl3)).toBe(ddl3);
    });

    // 5. SQLite target withSchema('default') and switchDriver resolve to dataDir/apps/default/data.db
    it('Review finding: should resolve SQLite target withSchema and switchDriver to dataDir/apps/<slug>/data.db', async () => {
      const sqliteTestDir = path.join(testDir, 'sqlite_switch_test');
      const config = new ConfigService({ dataDir: sqliteTestDir });
      const registry = new AppRegistry(config);
      await registry.init();

      // Register a tenant app
      await registry.createApp({
        name: 'store',
        displayName: 'Store App',
      });

      const appManager = new AppManager(registry, config);
      const defaultScope = await appManager.get('default');
      const storeScope = await appManager.get('store');

      expect((defaultScope.db.getRootDriver() as any).getPath()).toBe(config.getAppDbPath('default'));
      expect((storeScope.db.getRootDriver() as any).getPath()).toBe(config.getAppDbPath('store'));

      // Create a SQLite target driver via DriverRegistry passing dataDir
      const driverRegistry = new DriverRegistry({ dataDir: sqliteTestDir });
      const targetDriver = await driverRegistry.createDriver({
        provider: 'sqlite',
        dataDir: sqliteTestDir,
      }) as NodeSqliteDriver;

      expect(targetDriver.getPath()).toBe(config.getAppDbPath('default'));

      // Verify withSchema creates drivers under dataDir/apps/
      const defaultFromSchema = await targetDriver.withSchema('default') as NodeSqliteDriver;
      expect(defaultFromSchema.getPath()).toBe(config.getAppDbPath('default'));
      expect(defaultFromSchema.getPath()).not.toBe(path.join(sqliteTestDir, 'default', 'data.db'));

      const storeFromSchema = await targetDriver.withSchema('store') as NodeSqliteDriver;
      expect(storeFromSchema.getPath()).toBe(config.getAppDbPath('store'));
      expect(storeFromSchema.getPath()).not.toBe(path.join(sqliteTestDir, 'store', 'data.db'));

      await defaultFromSchema.close();
      await storeFromSchema.close();

      // Perform switchDriver with the targetDriver
      await appManager.switchDriver(targetDriver);

      expect((defaultScope.db.getRootDriver() as any).getPath()).toBe(config.getAppDbPath('default'));
      expect((storeScope.db.getRootDriver() as any).getPath()).toBe(config.getAppDbPath('store'));

      // Ensure no stray dataDir/default/data.db was created
      expect(fs.existsSync(path.join(sqliteTestDir, 'default', 'data.db'))).toBe(false);

      await appManager.closeAllAsync();
    });

    // 6. Non-SQLite custom driver resolution for default and tenant apps via get / getAsync
    it('Review finding: should resolve default app and tenant apps when custom async driver is supplied without SQLite sync error', async () => {
      const mockRows: any[] = [
        {
          id: 'app_tenant_x',
          name: 'tenant-x',
          displayName: 'Tenant X',
          environment: 'development',
          description: '',
          icon: 'box',
          isDefault: 0,
          created: new Date().toISOString(),
          updated: new Date().toISOString(),
        },
      ];

      const mockAsyncDriver: any = {
        dialect: new PostgresDialect(),
        prepare: (sql: string) => ({
          get: async (idOrName: string) => {
            if (sql.includes('_collections')) {
              return {
                id: 'c_users_system',
                name: '_users',
                displayName: 'Users',
                type: 'base',
                system: 1,
                schema: '[]',
                indexes: '[]',
                rlsEnabled: 0,
                options: '{}',
                created: new Date().toISOString(),
                updated: new Date().toISOString(),
              };
            }
            if (idOrName === 'default' || idOrName === 'app_default') {
              return {
                id: 'app_default',
                name: 'default',
                displayName: 'Default App',
                environment: 'development',
                description: '',
                icon: 'zap',
                isDefault: 1,
                created: new Date().toISOString(),
                updated: new Date().toISOString(),
              };
            }
            return mockRows.find((r) => r.id === idOrName || r.name === idOrName);
          },
          all: async () => (sql.includes('_apps') ? mockRows : []),
          run: async () => ({ changes: 0, lastInsertRowid: 0 }),
        }),
        exec: async () => {},
        transaction: async (fn: any) => fn(mockAsyncDriver),
        withSchema: async (s: string) => mockAsyncDriver,
        ping: async () => true,
        close: async () => {},
        isOpen: () => true,
      };

      const config = new ConfigService();
      const registry = new AppRegistry(config, mockAsyncDriver);
      const appManager = new AppManager(registry, config, mockAsyncDriver);

      // 1. Default app resolution must not throw "Application 'default' not found"
      const defaultScope = await appManager.get('default');
      expect(defaultScope.app.name).toBe('default');

      // 2. Asynchronous get for tenant app must resolve via registry.getApp()
      const tenantScope = await appManager.get('tenant-x');
      expect(tenantScope).toBeDefined();
      expect(tenantScope.app.name).toBe('tenant-x');

      // 3. Subsequent get returns the cached scope
      expect(await appManager.get('tenant-x')).toBe(tenantScope);

      // 4. NodeStack construction with customDriver keeps control plane on SQLite while data plane uses customDriver
      const stack = new NodeStack({ customDriver: mockAsyncDriver });
      expect(stack.defaultApp).toBeDefined();
      expect(stack.registry.getDriver() instanceof NodeSqliteDriver).toBe(true);
      expect(stack.defaultApp.db.getRootDriver()).toBe(mockAsyncDriver);
      await stack.close();
      await appManager.closeAllAsync();
    });

    // 7. AppScope async initialization tracking & error surfacing
    it('Review finding: should track and await AppScope async initialization and surface errors without swallowing', async () => {
      const config = new ConfigService();
      const registry = new AppRegistry(config);
      await registry.init();

      // Successful scope initialization
      const appManager = new AppManager(registry, config);
      const defaultScope = await appManager.get('default');
      expect(defaultScope.ensureInitialized).toBeDefined();
      await expect(defaultScope.ensureInitialized()).resolves.toBeUndefined();

      // Scope with failing database initialization
      const failingDbService: any = {
        init: async () => {
          throw new Error('Remote connection timeout during migration');
        },
        getRootDriver: () => null,
        dialect: { quoteIdentifier: (i: string) => `"${i}"` },
      };

      const failingApp = {
        id: 'app_failing',
        name: 'failing',
        displayName: 'Failing App',
        environment: 'development',
        description: '',
        icon: 'box',
        isDefault: false,
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
      };

      const failingScope = new (defaultScope.constructor as any)(
        failingApp,
        config,
        failingDbService,
        registry
      );

      // ensureInitialized must NOT swallow the error
      await expect(failingScope.ensureInitialized()).rejects.toThrow('Remote connection timeout during migration');
    });

    // 8. DatabaseService.reconnect() preserves active remote driver instead of reverting to SQLite
    it('Review finding: reconnect() preserves and recreates active remote driver type instead of reverting to SQLite', async () => {
      const config = new ConfigService({ dataDir: testDir });
      const mockCollectionsByKey = new Map<string, any>();
      const handleMockQuery = async (sql: string, params: any[] = []) => {
        if (sql.includes('SELECT 1')) {
          return { rows: [{ ok: 1 }] };
        }
        if (sql.includes('INSERT INTO _collections') && params.length >= 11) {
          const row = {
            id: params[0],
            name: params[1],
            displayName: params[2],
            type: params[3],
            system: params[4],
            schema: params[5],
            indexes: params[6],
            rlsEnabled: params[7],
            options: params[8],
            created: params[9],
            updated: params[10],
          };
          mockCollectionsByKey.set(row.id, row);
          mockCollectionsByKey.set(row.name, row);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM _collections WHERE id =')) {
          const found = mockCollectionsByKey.get(params[0]) || mockCollectionsByKey.get(params[1]);
          return { rows: found ? [found] : [] };
        }
        if (sql.includes('SELECT * FROM _collections')) {
          const unique = Array.from(new Map(Array.from(mockCollectionsByKey.values()).map((r) => [r.id, r])).values());
          return { rows: unique };
        }
        return { rows: [] };
      };
      const mockConn = {
        query: handleMockQuery,
        release: () => {},
      };
      const mockPool = {
        connect: async () => mockConn,
        query: handleMockQuery,
        end: async () => {},
      };

      const pgDriver = new PostgresDriver({ pool: mockPool, schemaName: 'public' });
      const db = new DatabaseService(config, pgDriver);

      expect(db.getRootDriver()).toBe(pgDriver);
      expect(db.dialect.name).toBe('postgres');

      // 1. Calling reconnect() on a healthy, open Postgres driver preserves the active driver instance
      await db.reconnect();
      expect(db.getRootDriver()).toBe(pgDriver);
      expect(db.dialect.name).toBe('postgres');
      expect(db.isOpen()).toBe(true);

      // 2. Calling reconnect() after driver is closed recreates it via clone() rather than reverting to SQLite
      await pgDriver.close();
      expect(db.isOpen()).toBe(false);

      await db.reconnect();
      expect(db.getRootDriver() instanceof PostgresDriver).toBe(true);
      expect(db.getRootDriver().dialect.name).toBe('postgres');
      expect(db.isOpen()).toBe(true);

      // 3. Passing an explicit customDriver replaces it
      const newCustomPool = {
        connect: async () => mockConn,
        query: async () => ({ rows: [{ ok: 1 }] }),
        end: async () => {},
      };
      const newPgDriver = new PostgresDriver({ pool: newCustomPool, schemaName: 'app_custom' });
      await db.reconnect(newPgDriver);
      expect(db.getRootDriver()).toBe(newPgDriver);
      expect(db.dialect.name).toBe('postgres');

      // 4. Test SnapshotService restoreSnapshot keeps remote driver intact
      const freshPgDriver = new PostgresDriver({ pool: mockPool, schemaName: 'public' });
      const registry = new AppRegistry(config);
      await registry.init();
      const appManager = new AppManager(registry, config, freshPgDriver);
      const defaultScope = await appManager.get('default');
      expect(defaultScope.db.getRootDriver() instanceof PostgresDriver).toBe(true);

      // Setup a minimal snapshot directory with snapshot.json and metadata.json
      const snapshotsDir = defaultScope.snapshots.snapshotsDir;
      const snapDir = path.join(snapshotsDir, 'snap-test');
      fs.mkdirSync(snapDir, { recursive: true });
      fs.writeFileSync(
        path.join(snapDir, 'snapshot.json'),
        JSON.stringify({ _collections: [] }),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(snapDir, 'metadata.json'),
        JSON.stringify({
          id: 'snap-test',
          name: 'Test Snapshot',
          description: '',
          tags: [],
          isProtected: false,
          createdAt: new Date().toISOString(),
          dbSizeBytes: 100,
          storageSizeBytes: 0,
        }),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(snapshotsDir, 'manifest.json'),
        JSON.stringify({
          activeSnapshotId: null,
          snapshots: [
            {
              id: 'snap-test',
              name: 'Test Snapshot',
              description: '',
              tags: [],
              isProtected: false,
              createdAt: new Date().toISOString(),
              dbSizeBytes: 100,
              storageSizeBytes: 0,
            },
          ],
        }),
        'utf-8'
      );

      // Snapshots should NOT be supported on PostgresDriver
      expect(defaultScope.snapshots.isSupported()).toBe(false);
      const snapStatus = await defaultScope.snapshots.getStatus();
      expect(snapStatus.supported).toBe(false);

      // Attempting to create or restore a snapshot on PostgresDriver must throw AppError
      await expect(defaultScope.snapshots.createSnapshot({ name: 'Blocked Snapshot' }))
        .rejects.toThrow('Snapshots are only supported for applications running on SQLite');

      await expect(defaultScope.snapshots.restoreSnapshot('snap-test'))
        .rejects.toThrow('Snapshots are only supported for applications running on SQLite');

      // Verify db driver on defaultScope is STILL PostgresDriver, NOT NodeSqliteDriver!
      expect(defaultScope.db.getRootDriver() instanceof PostgresDriver).toBe(true);
      expect(defaultScope.db.dialect.name).toBe('postgres');

      await appManager.closeAllAsync();
      await db.close();
    });

    // 9. PostgresDialect quotes and preserves camelCase column definitions
    it('Review finding: should quote camelCase column definitions in PostgresDialect to prevent lowercase folding', () => {
      const dialect = new PostgresDialect();

      // 1. Verify createTableIfNotExists quotes camelCase columns from unquoted migration input
      const collectionsDdl = dialect.createTableIfNotExists('_collections', `
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        type TEXT NOT NULL DEFAULT 'base',
        system BOOLEAN NOT NULL DEFAULT FALSE,
        schema TEXT NOT NULL DEFAULT '[]',
        indexes TEXT NOT NULL DEFAULT '[]',
        listRule TEXT,
        viewRule TEXT,
        createRule TEXT,
        updateRule TEXT,
        deleteRule TEXT,
        options TEXT NOT NULL DEFAULT '{}',
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      `);

      expect(collectionsDdl).toContain('"listRule" TEXT');
      expect(collectionsDdl).toContain('"viewRule" TEXT');
      expect(collectionsDdl).toContain('"createRule" TEXT');
      expect(collectionsDdl).toContain('"updateRule" TEXT');
      expect(collectionsDdl).toContain('"deleteRule" TEXT');
      expect(collectionsDdl).toContain('"options" TEXT NOT NULL DEFAULT \'{}\'');
      expect(collectionsDdl).toContain('CREATE TABLE IF NOT EXISTS "_collections"');

      // 2. Verify _admins & users camelCase auth columns (passwordHash, tokenKey, emailVisibility)
      const adminsDdl = dialect.createTableIfNotExists('_admins', `
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        passwordHash TEXT NOT NULL,
        tokenKey TEXT NOT NULL,
        avatar TEXT,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      `);
      expect(adminsDdl).toContain('"passwordHash" TEXT NOT NULL');
      expect(adminsDdl).toContain('"tokenKey" TEXT NOT NULL');

      const usersDdl = dialect.createTableIfNotExists('users', `
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        emailVisibility BOOLEAN NOT NULL DEFAULT FALSE,
        verified BOOLEAN NOT NULL DEFAULT FALSE,
        passwordHash TEXT NOT NULL,
        tokenKey TEXT NOT NULL,
        name TEXT,
        avatar TEXT,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      `);
      expect(usersDdl).toContain('"emailVisibility" BOOLEAN NOT NULL DEFAULT FALSE');
      expect(usersDdl).toContain('"passwordHash" TEXT NOT NULL');
      expect(usersDdl).toContain('"tokenKey" TEXT NOT NULL');

      // 3. Verify table-level constraints with camelCase columns
      const extAuthDdl = dialect.createTableIfNotExists('_external_auths', `
        id TEXT PRIMARY KEY,
        collection TEXT NOT NULL,
        recordId TEXT NOT NULL,
        provider TEXT NOT NULL,
        providerUserId TEXT NOT NULL,
        UNIQUE(collection, provider, providerUserId)
      `);
      expect(extAuthDdl).toContain('"recordId" TEXT NOT NULL');
      expect(extAuthDdl).toContain('"providerUserId" TEXT NOT NULL');
      expect(extAuthDdl).toContain('UNIQUE ("collection", "provider", "providerUserId")');

      // 4. Verify createIndexIfNotExists quotes camelCase index columns
      const indexSql = dialect.createIndexIfNotExists(
        'idx_webhook_del_wh',
        '_webhook_deliveries',
        'webhookId, created DESC'
      );
      expect(indexSql).toContain('ON "_webhook_deliveries"("webhookId", "created" DESC)');

      // 5. Verify rewritePlaceholders automatically quotes unquoted camelCase identifiers in queries
      const insertSql = dialect.rewritePlaceholders(
        'INSERT INTO _admins (id, email, passwordHash, tokenKey) VALUES (?, ?, ?, ?)'
      );
      expect(insertSql).toBe('INSERT INTO _admins (id, email, "passwordHash", "tokenKey") VALUES ($1, $2, $3, $4)');

      const updateSql = dialect.rewritePlaceholders(
        'UPDATE _collections SET listRule = ?, viewRule = ? WHERE id = ?'
      );
      expect(updateSql).toBe('UPDATE _collections SET "listRule" = $1, "viewRule" = $2 WHERE id = $3');

      // 6. Verify rewritePlaceholders preserves $$...$$ / $tag$...$tag$ dollar-quoted strings,
      //    E'...' escape literals, and camelCase SQL function calls
      const dollarAndFuncSql = dialect.rewritePlaceholders(
        "SELECT $$camelCase ? literal$$, $tag$anotherOne ?$tag$, E'it\\'s ? camelCase', myCustomFunc(passwordHash) FROM orders WHERE id = ?"
      );
      expect(dollarAndFuncSql).toBe(
        "SELECT $$camelCase ? literal$$, $tag$anotherOne ?$tag$, E'it\\'s ? camelCase', myCustomFunc(\"passwordHash\") FROM orders WHERE id = $1"
      );
    });

    it('PostgresDriver.exec preserves CREATE VIEW SQL verbatim (functions, $$...$$, jsonb ?) and never rewrites ? in exec()', async () => {
      const executed: string[] = [];
      const mockConn = {
        query: async (sql: string) => {
          executed.push(sql);
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      };
      const mockPool = {
        connect: async () => mockConn,
        query: async (sql: string) => mockConn.query(sql),
        end: async () => {},
      };

      const pgDriver = new PostgresDriver({ pool: mockPool as any, schemaName: 'public' });

      const createViewSql =
        "CREATE OR REPLACE VIEW \"v_json\" AS SELECT data ? 'key' AS has_key, data ?| array['a'] AS has_any, $$camelCase ? text$$ AS note, stAsGeoJson(geom) AS gj, myCustomExtFunc(id) AS fn FROM items";
      await pgDriver.exec(createViewSql);
      expect(executed[1]).toBe(createViewSql);

      const createMatViewSql =
        "/* header */ CREATE MATERIALIZED VIEW \"mv_test\" AS SELECT payload ? 'tag' AS ok, $$dollarTag ?$$ AS d FROM orders";
      await pgDriver.exec(createMatViewSql);
      expect(executed[4]).toBe(createMatViewSql);

      const nonViewExecWithJsonbOp = "DELETE FROM items WHERE data ? 'obsolete' AND listRule IS NULL";
      await pgDriver.exec(nonViewExecWithJsonbOp);
      expect(executed[7]).toBe("DELETE FROM items WHERE data ? 'obsolete' AND \"listRule\" IS NULL");

      const createCamelCaseViewSql =
        'CREATE OR REPLACE VIEW "test_view" AS SELECT comments.post, comments.authorName, posts.title FROM comments INNER JOIN posts ON comments.post = posts.id';
      await pgDriver.exec(createCamelCaseViewSql);
      expect(executed[10]).toBe(
        'CREATE OR REPLACE VIEW "test_view" AS SELECT comments.post, comments."authorName", posts.title FROM comments INNER JOIN posts ON comments.post = posts.id'
      );

      await pgDriver.close();
    });

    // 10. DriverRegistry preserves existing SQLite dbPath/dataDir for provider-only config
    it('Review finding: DriverRegistry preserves existing SQLite dbPath and dataDir when target config omits them instead of falling back to :memory:', async () => {
      const sqliteDir = path.join(testDir, 'preserve_sqlite_test');
      const expectedDbPath = path.join(sqliteDir, 'apps', 'default', 'data.db');

      const driverRegistry = new DriverRegistry({
        dataDir: sqliteDir,
        appsDir: path.join(sqliteDir, 'apps'),
        dbPath: expectedDbPath,
      });

      // 1. Calling createDriver with provider-only config ({ provider: 'sqlite' }) preserves configured paths
      const targetConfig: DatabaseConfig = { provider: 'sqlite' };
      const driver = await driverRegistry.createDriver(targetConfig) as NodeSqliteDriver;

      expect(driver).toBeDefined();
      expect(driver.getPath()).toBe(expectedDbPath);
      expect(driver.getPath()).not.toBe(':memory:');
      expect(targetConfig.dataDir).toBe(sqliteDir);
      expect(targetConfig.dbPath).toBe(expectedDbPath);
      await driver.close();

      // 2. Explicit :memory: request is still respected
      const memoryConfig: DatabaseConfig = { provider: 'sqlite', dbPath: ':memory:' };
      const memoryDriver = await driverRegistry.createDriver(memoryConfig) as NodeSqliteDriver;
      expect(memoryDriver.getPath()).toBe(':memory:');
      await memoryDriver.close();

      // 3. DatabaseController switchDatabase with provider-only SQLite config preserves default paths
      const configService = new ConfigService({ dataDir: sqliteDir });
      const registry = new AppRegistry(configService);
      await registry.init();
      const appManager = new AppManager(registry, configService);
      const defaultScope = await appManager.get('default');
      const dbConfigService = new DatabaseConfigService(configService);
      await dbConfigService.init();
      const controller = new DatabaseController(dbConfigService, appManager, defaultScope.db);

      let savedConfig: any = null;
      dbConfigService.saveConfig = async (cfg: any) => {
        savedConfig = cfg;
        return 'cfg_123';
      };

      let sentBody: any = null;
      const reply: any = {
        statusCode: 200,
        status: (code: number) => {
          reply.statusCode = code;
          return reply;
        },
        code: (code: number) => {
          reply.statusCode = code;
          return reply;
        },
        send: (b: any) => {
          sentBody = b;
          return reply;
        },
        header: () => reply,
      };

      await controller.switchDatabase(
        { body: { config: { provider: 'sqlite' }, migrateData: false } } as any,
        reply
      );

      expect(savedConfig).toBeDefined();
      expect(savedConfig.provider).toBe('sqlite');
      expect(savedConfig.dbPath).toBe(configService.getAppDbPath('default'));
      expect(savedConfig.dataDir).toBe(sqliteDir);
      expect(savedConfig.dbPath).not.toBe(':memory:');

      await appManager.closeAllAsync();
    });

    // 11. DatabaseMigrationService clears target table on zero-row source to prevent retaining stale data
    it('Review finding: DatabaseMigrationService clears target table on zero-row source to prevent retaining stale data', async () => {
      const sourceDriver = new NodeSqliteDriver(':memory:');
      const targetDriver = new NodeSqliteDriver(':memory:');

      await SystemMigrations.run(sourceDriver);
      await SystemMigrations.run(targetDriver);

      const now = new Date().toISOString();

      // Insert stale rows into previously-used target database system tables
      await targetDriver.prepare(`
        INSERT INTO _webhooks (id, name, url, event, collection, action, method, headers, secret, enabled, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('whk_stale', 'Stale Webhook', 'https://example.com/stale', 'create', '*', '*', 'POST', '{}', 'sec123', 1, now, now);

      await targetDriver.prepare('INSERT INTO _params (key, value) VALUES (?, ?)').run('stale_key', 'stale_val');

      // Verify source is empty for these tables
      const sourceWebhooksCount = await sourceDriver.prepare('SELECT COUNT(*) AS total FROM _webhooks').get<{ total: number }>();
      expect(Number(sourceWebhooksCount?.total)).toBe(0);

      // Verify target has stale data before migration
      const targetWebhooksBefore = await targetDriver.prepare('SELECT COUNT(*) AS total FROM _webhooks').get<{ total: number }>();
      expect(Number(targetWebhooksBefore?.total)).toBe(1);
      const targetParamsBefore = await targetDriver.prepare('SELECT COUNT(*) AS total FROM _params').get<{ total: number }>();
      expect(Number(targetParamsBefore?.total)).toBe(1);

      // Run migration
      await DatabaseMigrationService.migrateAppScope(sourceDriver, targetDriver);

      // Target tables must be cleared
      const targetWebhooksAfter = await targetDriver.prepare('SELECT COUNT(*) AS total FROM _webhooks').get<{ total: number }>();
      expect(Number(targetWebhooksAfter?.total)).toBe(0);
      const targetParamsAfter = await targetDriver.prepare('SELECT COUNT(*) AS total FROM _params').get<{ total: number }>();
      expect(Number(targetParamsAfter?.total)).toBe(0);

      await sourceDriver.close();
      await targetDriver.close();
    });

    // 12. DatabaseController.switchDatabase does not mark configuration active if switchDriver fails
    it('Review finding: DatabaseController.switchDatabase does not mark configuration active if switchDriver fails', async () => {
      const sqliteDir = path.join(testDir, 'switch_fail_test');
      const configService = new ConfigService({ dataDir: sqliteDir });
      const dbConfigService = new DatabaseConfigService(configService);
      await dbConfigService.init();

      // Ensure initial active config is sqlite
      const initialActive = await dbConfigService.getActiveConfig();
      expect(initialActive.provider).toBe('sqlite');

      const mockRootDriver: any = {
        close: async () => {},
        dialect: { name: 'sqlite' },
      };
      const mockRootDb: any = {
        getRootDriver: () => mockRootDriver,
      };

      // Mock appManager whose switchDriver intentionally throws an error
      const mockAppManager: any = {
        config: configService,
        registry: { getAllApps: async () => [] },
        switchDriver: async () => {
          throw new Error('Simulated runtime hot-swap switchDriver failure');
        },
      };

      const controller = new DatabaseController(
        dbConfigService,
        mockAppManager,
        mockRootDb
      );

      let sentStatus = 0;
      let sentBody: any = null;
      const mockReply: any = {
        status: (code: number) => {
          sentStatus = code;
          return mockReply;
        },
        code: (code: number) => {
          sentStatus = code;
          return mockReply;
        },
        send: (b: any) => {
          sentBody = b;
          return mockReply;
        },
      };

      // Attempt to switch to an in-memory database where switchDriver fails
      await controller.switchDatabase(
        { body: { config: { provider: 'sqlite', dbPath: ':memory:' }, migrateData: false } } as any,
        mockReply
      );

      // Verify that the HTTP handler returned an error
      expect(sentStatus).toBe(500);
      expect(sentBody?.message).toContain('Simulated runtime hot-swap switchDriver failure');

      // Verify that _db_configs was NOT updated to mark the failed provider active
      const activeAfterFail = await dbConfigService.getActiveConfig();
      expect(activeAfterFail.provider).toBe('sqlite');
      expect(activeAfterFail.dbPath).not.toBe(':memory:');
    });

    // 13. AuthService.verifyToken awaits Promise-valued schema and database reads on non-SQLite drivers
    it('Review finding: AuthService.verifyToken awaits Promise-valued schema and database reads on non-SQLite drivers', async () => {
      const config = new ConfigService({ dataDir: testDir, jwtSecret: 'test-secret-key-12345' });

      // Mock database service with async Promise returns for PostgreSQL/MSSQL
      const nowIso = new Date().toISOString();
      const mockDb: any = {
        dialect: { quoteIdentifier: (col: string) => `"${col}"` },
        get: async (sql: string, ...params: any[]) => {
          if (sql.includes('FROM _users')) {
            const id = params[0];
            if (id === 'usr_valid') {
              return {
                id: 'usr_valid',
                email: 'user@example.com',
                displayName: 'Valid User',
                avatar: null,
                passwordHash: null,
                tokenKey: 'valid_user_tk',
                verified: 1,
                disabled: 0,
                authSource: 'local',
                metadata: '{}',
                lastLoginAt: null,
                created: nowIso,
                updated: nowIso,
              };
            }
          }
          if (sql.includes('FROM _admins')) {
            const id = params[0];
            if (id === 'adm_valid') {
              return { id: 'adm_valid', email: 'admin@nodestack.dev', tokenKey: 'valid_admin_tk' };
            }
          }
          return undefined;
        },
      };

      // Mock schema service with async Promise returns
      const mockSchemaService: any = {
        getCollection: async (nameOrId: string) => {
          if (nameOrId === '_users' || nameOrId === 'c_users_system') {
            return { id: 'c_users_system', name: '_users', type: 'base', system: true };
          }
          return undefined;
        },
      };

      const userService = new UserService(mockDb, mockSchemaService);
      const identityService = new IdentityService(mockDb, userService);
      const authService = new AuthService(mockDb, config, userService, identityService);

      // 1. Verify valid user token on async driver
      const userToken = authService.generateToken({
        id: 'usr_valid',
        email: 'user@example.com',
        principalType: 'user',
        tokenKey: 'valid_user_tk',
        isAdmin: false,
      });

      const userClaims = await authService.verifyToken(userToken);
      expect(userClaims).toBeDefined();
      expect(userClaims.id).toBe('usr_valid');
      expect(userClaims.principalType).toBe('user');

      // 2. Verify AuthMiddleware sets req.auth asynchronously
      const middleware = new AuthMiddleware(authService);
      const req: any = {
        headers: { authorization: `Bearer ${userToken}` },
      };
      await middleware.handle(req);
      expect(req.auth).toBeDefined();
      expect(req.auth.id).toBe('usr_valid');
      expect(req.auth.email).toBe('user@example.com');

      // 3. Verify valid admin token on async driver
      const adminToken = authService.generateToken({
        id: 'adm_valid',
        email: 'admin@nodestack.dev',
        principalType: 'admin',
        tokenKey: 'valid_admin_tk',
        isAdmin: true,
      });

      const adminClaims = await authService.verifyToken(adminToken);
      expect(adminClaims).toBeDefined();
      expect(adminClaims.id).toBe('adm_valid');
      expect(adminClaims.isAdmin).toBe(true);

      const adminReq: any = {
        headers: { authorization: `Bearer ${adminToken}` },
      };
      await middleware.handle(adminReq);
      expect(adminReq.auth).toBeDefined();
      expect(adminReq.auth.isAdmin).toBe(true);

      // 4. Verify revoked / mismatched tokenKey is rejected on async driver
      const revokedToken = authService.generateToken({
        id: 'usr_valid',
        email: 'user@example.com',
        principalType: 'user',
        tokenKey: 'rotated_old_tk',
        isAdmin: false,
      });

      await expect(authService.verifyToken(revokedToken)).rejects.toThrow(UnauthorizedError);

      const revokedReq: any = {
        headers: { authorization: `Bearer ${revokedToken}` },
      };
      await middleware.handle(revokedReq);
      expect(revokedReq.auth).toBeNull();
    });

    // 14. MssqlFtsDriver builds concrete search predicate filtering across mirror table columns
    it('Review finding: MssqlFtsDriver builds concrete search predicate filtering across mirror table columns', async () => {
      const mockMssqlDb: any = {
        dialect: new MssqlDialect(),
        get: async () => undefined,
        all: async () => [],
        exec: async () => {},
        transaction: async (cb: any) => cb(mockMssqlDb),
      };

      const mssqlFts = new MssqlFtsDriver(mockMssqlDb);
      const fields: SchemaField[] = [
        { id: 'f1', name: 'title', type: 'text', required: false, unique: false },
        { id: 'f2', name: 'content', type: 'text', required: false, unique: false },
      ];

      // 1. Single-token search predicate
      const singleRes = mssqlFts.buildSearchPredicate('_fts_articles', fields, 'hello');
      expect(singleRes.clause).toBe(
        "((COALESCE(CAST([fts].[title] AS NVARCHAR(MAX)), '') + ' ' + COALESCE(CAST([fts].[content] AS NVARCHAR(MAX)), '')) LIKE ?)"
      );
      expect(singleRes.params).toEqual(['%hello%']);

      // 2. Multi-token search predicate generates AND-joined LIKE clauses
      const multiRes = mssqlFts.buildSearchPredicate('_fts_articles', fields, 'hello world');
      expect(multiRes.clause).toBe(
        "((COALESCE(CAST([fts].[title] AS NVARCHAR(MAX)), '') + ' ' + COALESCE(CAST([fts].[content] AS NVARCHAR(MAX)), '')) LIKE ? AND (COALESCE(CAST([fts].[title] AS NVARCHAR(MAX)), '') + ' ' + COALESCE(CAST([fts].[content] AS NVARCHAR(MAX)), '')) LIKE ?)"
      );
      expect(multiRes.params).toEqual(['%hello%', '%world%']);

      // 3. Search predicate for table without fts alias qualifies with bracketed table name
      const customTableRes = mssqlFts.buildSearchPredicate('articles', fields, 'test');
      expect(customTableRes.clause).toContain('[articles].[title]');

      // 4. Empty or punctuation-only query returns 1=0 predicate
      const emptyRes = mssqlFts.buildSearchPredicate('_fts_articles', fields, '   " * ^ "  ');
      expect(emptyRes.clause).toBe('1=0');
      expect(emptyRes.params).toEqual([]);

      // 5. Empty fields array returns 1=0 predicate
      const noFieldsRes = mssqlFts.buildSearchPredicate('_fts_articles', [], 'hello');
      expect(noFieldsRes.clause).toBe('1=0');
      expect(noFieldsRes.params).toEqual([]);

      // 6. Snippet select qualifies with [fts] and respects options.snippetLength
      const snippetSelect = mssqlFts.buildSnippetSelect('_fts_articles', fields, { snippetLength: 50 });
      expect(snippetSelect).toContain('SUBSTRING(CAST([fts].[title] AS NVARCHAR(MAX)), 1, 50)');
      expect(snippetSelect).toContain('SUBSTRING(CAST([fts].[content] AS NVARCHAR(MAX)), 1, 50)');

      // 7. RecordService.getList delegates to MssqlFtsDriver search predicate instead of 1=1
      let executedQuerySql = '';
      let executedQueryParams: any[] = [];
      const mockRecordDb: any = {
        dialect: new MssqlDialect(),
        get: async (sql: string, ...params: any[]) => {
          if (sql.includes('SELECT COUNT(*)')) {
            return { count: 1 };
          }
          return undefined;
        },
        all: async (sql: string, ...params: any[]) => {
          executedQuerySql = sql;
          executedQueryParams = params;
          return [
            {
              id: 'art_1',
              title: 'Hello SQL Server',
              content: 'Full text search content',
              created: new Date().toISOString(),
              updated: new Date().toISOString(),
            },
          ];
        },
      };

      const mockSchemaService: any = {
        getCollectionOrThrow: async () => ({
          id: 'col_articles',
          name: 'articles',
          type: 'base',
          listRule: '',
          schema: fields,
          indexes: [],
        }),
      };

      const ftsService = new FtsService(mockRecordDb);
      // Spy/mock hasFtsIndex to return true
      (ftsService.getFtsDriver() as any).hasFtsIndex = async () => true;

      const recordService = new RecordService(
        mockRecordDb,
        mockSchemaService,
        undefined,
        undefined,
        undefined,
        undefined,
        ftsService
      );

      const listResult = await recordService.getList('articles', { search: 'hello' }, { isAdmin: true });
      expect(listResult.items.length).toBe(1);
      expect(listResult.items[0].id).toBe('art_1');

      // Crucial verification: WHERE clause MUST NOT contain '1=1', must contain the MSSQL LIKE predicate
      expect(executedQuerySql).not.toContain('1=1');
      expect(executedQuerySql).toContain('COALESCE(CAST([fts].[title] AS NVARCHAR(MAX))');
      expect(executedQuerySql).toContain('LIKE ?');
      expect(executedQueryParams).toContain('%hello%');
    });

    // 15. SchemaService schema read and write operations await driver operations on non-SQLite drivers
    it('Review finding: SchemaService read and write methods properly await Promise-valued operations on non-SQLite drivers', async () => {
      const collectionsStore: any[] = [
        {
          id: 'col_posts',
          name: 'posts',
          type: 'base',
          system: 0,
          schema: JSON.stringify([{ id: 'f_title', name: 'title', type: 'text', required: true }]),
          indexes: '[]',
          listRule: '',
          viewRule: '',
          createRule: '',
          updateRule: '',
          deleteRule: '',
          options: '{}',
          created: new Date().toISOString(),
          updated: new Date().toISOString(),
        },
      ];

      const executedQueries: string[] = [];

      const mockAsyncDb: any = {
        dialect: new PostgresDialect(),
        all: async (sql: string) => {
          executedQueries.push(sql);
          if (sql.includes('FROM _collections')) {
            return collectionsStore;
          }
          return [];
        },
        get: async (sql: string, ...params: any[]) => {
          executedQueries.push(sql);
          if (sql.includes('FROM _collections WHERE id = ? OR name = ?')) {
            const [idOrName] = params;
            return collectionsStore.find((c) => c.id === idOrName || c.name === idOrName);
          }
          return undefined;
        },
        exec: async (sql: string) => {
          executedQueries.push(sql);
        },
        prepare: (sql: string) => ({
          run: async (...params: any[]) => {
            executedQueries.push(sql);
            if (sql.includes('INSERT INTO _collections')) {
              const [id, name, displayName, type, system, schema, indexes, rlsEnabled, options, created, updated] = params;
              collectionsStore.push({
                id,
                name,
                displayName,
                type,
                system,
                schema,
                indexes,
                rlsEnabled,
                options,
                created,
                updated,
              });
            } else if (sql.includes('UPDATE _collections SET')) {
              const [name, displayName, schema, indexes, rlsEnabled, options, updated, id] = params;
              const idx = collectionsStore.findIndex((c) => c.id === id);
              if (idx !== -1) {
                collectionsStore[idx] = {
                  ...collectionsStore[idx],
                  name,
                  displayName,
                  schema,
                  indexes,
                  rlsEnabled,
                  options,
                  updated,
                };
              }
            } else if (sql.includes('DELETE FROM _collections WHERE id = ?')) {
              const [id] = params;
              const idx = collectionsStore.findIndex((c) => c.id === id);
              if (idx !== -1) {
                collectionsStore.splice(idx, 1);
              }
            }
            return { changes: 1, lastInsertRowid: 1 };
          },
        }),
        transaction: async (cb: any) => {
          return await cb(mockAsyncDb);
        },
      };

      const schemaService = new SchemaService(mockAsyncDb);

      // 1. getAllCollections awaits Promise from db.all() and does not throw .map is not a function
      const allCols = await schemaService.getAllCollections();
      expect(Array.isArray(allCols)).toBe(true);
      expect(allCols.length).toBe(1);
      expect(allCols[0].name).toBe('posts');
      expect(allCols[0].schema[0].name).toBe('title');

      // 2. getCollection awaits Promise from db.get() and passes resolved row to mapRowToCollection
      const postCol = await schemaService.getCollection('posts');
      expect(postCol).toBeDefined();
      expect(postCol?.id).toBe('col_posts');
      expect(postCol?.name).toBe('posts');

      const nonExistentCol = await schemaService.getCollection('non_existent');
      expect(nonExistentCol).toBeUndefined();

      // 3. getCollectionOrThrow throws NotFoundError when not found instead of returning Promise<undefined>
      await expect(schemaService.getCollectionOrThrow('non_existent')).rejects.toThrow(NotFoundError);
      const postColOrThrow = await schemaService.getCollectionOrThrow('posts');
      expect(postColOrThrow.id).toBe('col_posts');

      // 4. createCollection does not throw premature ConflictError from truthy Promise, awaits async tx
      const createdCol = await schemaService.createCollection({
        name: 'comments',
        type: 'base',
        schema: [
          { id: 'f_body', name: 'body', type: 'text', required: true },
        ],
      });
      expect(createdCol).toBeDefined();
      expect(createdCol.name).toBe('comments');
      expect(createdCol.schema.length).toBe(1);
      expect(createdCol.schema[0].name).toBe('body');

      // 5. updateCollection awaits async tx and updates collection
      const updatedCol = await schemaService.updateCollection('comments', {
        schema: [
          { id: 'f_body', name: 'body', type: 'text', required: true },
          { id: 'f_author', name: 'author', type: 'text', required: false },
        ],
      });
      expect(updatedCol.schema.length).toBe(2);

      // 6. deleteCollection awaits async tx and drops collection
      await schemaService.deleteCollection('comments');
      const deletedCheck = await schemaService.getCollection('comments');
      expect(deletedCheck).toBeUndefined();
    });

    // 16. LogicalSnapshotDriver includes _flow_executions in system-table list
    it('Review finding: LogicalSnapshotDriver includes _flow_executions in system-table list for capture and restore', async () => {
      const snapTargetDir = path.join(testDir, 'logical_snap_test');
      fs.mkdirSync(snapTargetDir, { recursive: true });

      const mockFlowExecutions = [
        {
          id: 'exec_123',
          flowId: 'flow_signup',
          status: 'completed',
          currentStepIndex: 2,
          stepResults: '{}',
          context: '{}',
          error: null,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        },
      ];

      const queriesExecuted: string[] = [];
      const mockDriver: any = {
        dialect: new PostgresDialect(),
        transaction: async (cb: any) => cb(mockDriver),
        exec: async (sql: string) => { queriesExecuted.push(sql); },
        prepare: (sql: string) => ({
          run: async (...params: any[]) => {
            queriesExecuted.push(sql);
            return { changes: 1 };
          },
        }),
      };

      const mockDb: any = {
        dialect: new PostgresDialect(),
        getRootDriver: () => mockDriver,
        all: async (sql: string) => {
          if (sql.includes('FROM _collections')) {
            return [];
          }
          if (sql.includes('FROM "_flow_executions"')) {
            return mockFlowExecutions;
          }
          return [];
        },
      };

      const driver = new LogicalSnapshotDriver(mockDb);

      // 1. Capture snapshot writes _flow_executions to snapshot.json
      await driver.captureSnapshot(snapTargetDir);
      const snapJsonPath = path.join(snapTargetDir, 'snapshot.json');
      expect(fs.existsSync(snapJsonPath)).toBe(true);

      const parsed = JSON.parse(fs.readFileSync(snapJsonPath, 'utf-8'));
      expect(parsed._flow_executions).toBeDefined();
      expect(Array.isArray(parsed._flow_executions)).toBe(true);
      expect(parsed._flow_executions.length).toBe(1);
      expect(parsed._flow_executions[0].id).toBe('exec_123');

      // 2. Restore snapshot reads _flow_executions and restores them
      await driver.restoreSnapshot(snapTargetDir);
      expect(queriesExecuted.some((q) => q.includes('DELETE FROM "_flow_executions"'))).toBe(true);
      expect(queriesExecuted.some((q) => q.includes('INSERT INTO "_flow_executions"'))).toBe(true);

      // 3. Restoring an empty snapshot table executes DELETE to clear rows added after capture
      const emptySnapDir = path.join(testDir, 'empty_snap_test');
      fs.mkdirSync(emptySnapDir, { recursive: true });
      fs.writeFileSync(
        path.join(emptySnapDir, 'snapshot.json'),
        JSON.stringify({ _webhooks: [] }),
        'utf-8'
      );
      queriesExecuted.length = 0;
      await driver.restoreSnapshot(emptySnapDir);
      expect(queriesExecuted.some((q) => q.includes('DELETE FROM "_webhooks"'))).toBe(true);
      expect(queriesExecuted.some((q) => q.includes('INSERT INTO "_webhooks"'))).toBe(false);
    });

    it('Round 2 Item 6: should return async branch for getDatabaseMetrics and avoid duplicated breakdown on async databases', async () => {
      const fakeDb: any = {
        dialect: new PostgresDialect(),
        isOpen: () => true,
        get: async (sql: string) => {
          if (sql.includes('"posts"')) return { count: 42 };
          if (sql.includes('"users"')) return { count: 10 };
          return { count: 0 };
        },
      };
      const fakeSchema: any = {
        getAllCollections: async () => [
          { name: 'posts', type: 'base' },
          { name: 'users', type: 'auth' },
        ],
      };
      const fakeConfig: any = { dbPath: path.join(testDir, 'fake.db') };
      const fakeRealtime: any = { getConnectedClientsCount: () => 0 };

      const analytics = new AnalyticsService(
        fakeDb as any,
        fakeConfig as any,
        fakeSchema as any,
        fakeRealtime as any
      );

      const metricsPromise = analytics.getDatabaseMetrics();
      expect(metricsPromise && typeof metricsPromise.then === 'function').toBe(true);

      const metrics = await metricsPromise;
      expect(metrics.totalRecords).toBe(52);
      expect(metrics.collectionsBreakdown).toEqual([
        { collection: 'posts', type: 'base', count: 42 },
        { collection: 'users', type: 'auth', count: 10 },
      ]);
      expect(metrics.collectionsBreakdown.length).toBe(2);
    });

    it('Round 2 Item 7: should chain pruneLogs after async flushRes in LogService.clearLogs', async () => {
      const order: string[] = [];
      let resolveFlush: () => void;
      const flushPromise = new Promise<void>((resolve) => {
        resolveFlush = resolve;
      });

      const fakeDb: any = {
        dialect: new PostgresDialect(),
        isOpen: () => true,
        transaction: async (fn: any) => {
          order.push('flush_started');
          await flushPromise;
          order.push('flush_committed');
          return;
        },
        prepare: () => ({
          run: async () => {
            order.push('delete_executed');
            return { changes: 5 };
          },
        }),
      };

      const logService = new LogService(fakeDb as any, { bufferSize: 100, flushIntervalMs: 60000 });
      logService.logRequest({
        method: 'GET',
        url: '/test',
        status: 200,
        duration: 10,
        ip: '127.0.0.1',
      }, { skipConsole: true });

      const clearPromise = logService.clearLogs(7);
      expect(clearPromise && typeof clearPromise.then === 'function').toBe(true);

      // Verify that delete has not executed yet because flush is still pending
      expect(order).toEqual(['flush_started']);

      // Now resolve the flush
      resolveFlush!();
      const changes = await clearPromise;

      expect(changes).toBe(5);
      expect(order).toEqual(['flush_started', 'flush_committed', 'delete_executed']);

      logService.dispose();
    });

    it('Round 2 Item 8: should build Postgres FTS snippet select without literal :fts_query placeholder', () => {
      const fakeDb: any = {
        dialect: new PostgresDialect(),
      };
      const pgFts = new PostgresFtsDriver(fakeDb as any);
      const fields: SchemaField[] = [
        { id: 'f1', name: 'title', type: 'text', required: true },
        { id: 'f2', name: 'content', type: 'text', required: false },
      ];

      const snippetSelect = pgFts.buildSnippetSelect('_fts_articles', fields, { snippetLength: 50 });
      expect(snippetSelect).not.toContain(':fts_query');
      expect(snippetSelect).toContain('1.0 AS "__fts_score"');
      expect(snippetSelect).toContain('SUBSTRING(coalesce(fts."title", \'\'), 1, 50) AS "__fts_snippet"');
      expect(snippetSelect).toContain('SUBSTRING(coalesce(fts."title", \'\'), 1, 50) AS "__fts_snippet_title"');
      expect(snippetSelect).toContain('SUBSTRING(coalesce(fts."content", \'\'), 1, 50) AS "__fts_snippet_content"');
    });

    it('should detect language changes in Postgres FTS and recreate index and triggers', async () => {
      const executedSql: string[] = [];
      let currentComment: string | null = 'ftsLanguage:english';
      let currentProsrc: string | null = "to_tsvector('english', coalesce(NEW.\"title\", ''))";

      const fakeDb: any = {
        dialect: new PostgresDialect(),
        get: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.tables')) {
            return { table_name: '_fts_articles' };
          }
          if (sql.includes('obj_description')) {
            return currentComment ? { comment: currentComment } : null;
          }
          if (sql.includes('pg_proc')) {
            return currentProsrc ? { prosrc: currentProsrc } : null;
          }
          return null;
        }),
        all: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.columns')) {
            return [{ column_name: 'title' }, { column_name: 'content' }];
          }
          return [];
        }),
        exec: vi.fn(async (sql: string) => {
          executedSql.push(sql);
        }),
        transaction: vi.fn(async (callback: any) => {
          return await callback();
        }),
      };

      const pgFts = new PostgresFtsDriver(fakeDb as any);

      // Verify language detection from comment
      expect(await pgFts.getFtsIndexLanguage('articles')).toBe('english');

      // Verify language detection fallback to pg_proc if comment absent
      currentComment = null;
      currentProsrc = "VALUES (NEW.id, to_tsvector('german', coalesce(NEW.\"title\", '')))";
      expect(await pgFts.getFtsIndexLanguage('articles')).toBe('german');

      // Sync collection with same columns but new language ('spanish')
      const col: any = {
        name: 'articles',
        options: { ftsLanguage: 'spanish' },
        schema: [
          { id: 'f1', name: 'title', type: 'text' },
          { id: 'f2', name: 'content', type: 'text' },
        ],
      };

      await pgFts.syncCollection(col);

      // Should have dropped old FTS table/triggers and recreated with spanish
      expect(executedSql.some((s) => s.includes('DROP TABLE IF EXISTS "_fts_articles" CASCADE'))).toBe(true);
      expect(executedSql.some((s) => s.includes("COMMENT ON TABLE \"_fts_articles\" IS 'ftsLanguage:spanish'"))).toBe(true);
      expect(executedSql.some((s) => s.includes("to_tsvector('spanish'"))).toBe(true);
    });

    it('should reconcile when Postgres FTS columns and language match, without dropping tables', async () => {
      const executedSql: string[] = [];
      const fakeDb: any = {
        dialect: new PostgresDialect(),
        get: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.tables')) {
            return { table_name: '_fts_articles' };
          }
          if (sql.includes('obj_description')) {
            return { comment: 'ftsLanguage:spanish' };
          }
          if (sql.includes('SELECT COUNT(*) as count FROM "articles"')) {
            return { count: 10 };
          }
          if (sql.includes('SELECT COUNT(*) as count FROM "_fts_articles"')) {
            return { count: 10 };
          }
          if (sql.includes('SELECT 1 as mismatch')) {
            return null; // no mismatch
          }
          return null;
        }),
        all: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.columns')) {
            return [{ column_name: 'title' }];
          }
          return [];
        }),
        exec: vi.fn(async (sql: string) => {
          executedSql.push(sql);
        }),
        transaction: vi.fn(async (cb: any) => cb()),
      };

      const pgFts = new PostgresFtsDriver(fakeDb as any);
      const col: any = {
        name: 'articles',
        options: { ftsLanguage: 'spanish' },
        schema: [{ id: 'f1', name: 'title', type: 'text' }],
      };

      await pgFts.syncCollection(col);

      // Drop/recreate should NOT have run
      expect(executedSql.some((s) => s.includes('DROP TABLE IF EXISTS'))).toBe(false);
      expect(executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS'))).toBe(false);
    });

    it('should carry configured language through reconcile drift repair without defaulting to english', async () => {
      const executedSql: string[] = [];
      const fakeDb: any = {
        dialect: new PostgresDialect(),
        get: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.tables')) {
            return { table_name: '_fts_articles' };
          }
          if (sql.includes('obj_description')) {
            return { comment: 'ftsLanguage:spanish' };
          }
          if (sql.includes('SELECT COUNT(*) as count FROM "articles"')) {
            return { count: 12 }; // drift!
          }
          if (sql.includes('SELECT COUNT(*) as count FROM "_fts_articles"')) {
            return { count: 10 };
          }
          return null;
        }),
        all: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.columns')) {
            return [{ column_name: 'title' }];
          }
          return [];
        }),
        exec: vi.fn(async (sql: string) => {
          executedSql.push(sql);
        }),
        transaction: vi.fn(async (cb: any) => cb()),
      };

      const pgFts = new PostgresFtsDriver(fakeDb as any);

      // Call reconcile directly without passing lang
      const res = await pgFts.reconcile('articles');
      expect(res.drifted).toBe(true);
      expect(res.repaired).toBe(true);

      // Rebuild should have used spanish, NOT defaulted to english
      expect(executedSql.some((s) => s.includes("to_tsvector('spanish'"))).toBe(true);
      expect(executedSql.some((s) => s.includes("to_tsvector('english'"))).toBe(false);
      expect(executedSql.some((s) => s.includes("COMMENT ON TABLE \"_fts_articles\" IS 'ftsLanguage:spanish'"))).toBe(true);
    });

    it('should carry legacy simple language through reconcile drift repair on legacy Postgres indexes', async () => {
      const executedSql: string[] = [];
      const fakeDb: any = {
        dialect: new PostgresDialect(),
        get: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.tables')) {
            return { table_name: '_fts_posts' };
          }
          if (sql.includes('obj_description')) {
            return null; // legacy index has no table comment
          }
          if (sql.includes('pg_proc')) {
            // legacy function definition used 'simple'
            return { prosrc: "VALUES (NEW.id, to_tsvector('simple', coalesce(NEW.\"title\", '')))" };
          }
          if (sql.includes('SELECT COUNT(*) as count FROM "posts"')) {
            return { count: 5 }; // drift!
          }
          if (sql.includes('SELECT COUNT(*) as count FROM "_fts_posts"')) {
            return { count: 3 };
          }
          return null;
        }),
        all: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.columns')) {
            return [{ column_name: 'title' }];
          }
          return [];
        }),
        exec: vi.fn(async (sql: string) => {
          executedSql.push(sql);
        }),
        transaction: vi.fn(async (cb: any) => cb()),
      };

      const pgFts = new PostgresFtsDriver(fakeDb as any);

      // Call reconcile directly without passing lang
      const res = await pgFts.reconcile('posts');
      expect(res.drifted).toBe(true);
      expect(res.repaired).toBe(true);

      // Rebuild should have used legacy 'simple', NOT defaulted to english
      expect(executedSql.some((s) => s.includes("to_tsvector('simple'"))).toBe(true);
      expect(executedSql.some((s) => s.includes("to_tsvector('english'"))).toBe(false);
    });

    it('should schema-qualify tenant FTS DDL and isolate drop errors via SAVEPOINT so Postgres transactions never abort', async () => {
      const executedSql: string[] = [];
      let txDepth = 0;
      let aborted = false;

      // Simulate PostgreSQL strict transaction abort semantics + SAVEPOINT recovery
      const fakeDb: any = {
        dialect: new PostgresDialect(),
        getSchemaName: () => 'app_shop',
        get: vi.fn(async () => null),
        all: vi.fn(async () => []),
        exec: vi.fn(async (sql: string) => {
          if (aborted) {
            throw new Error('current transaction is aborted, commands ignored until end of transaction block');
          }
          executedSql.push(sql);
          // Simulate a failing DROP statement inside the transaction (e.g. dependency or missing relation)
          if (sql.includes('DROP FUNCTION IF EXISTS')) {
            aborted = true;
            throw new Error('cannot drop function because other objects depend on it');
          }
        }),
        transaction: vi.fn(async (cb: any) => {
          if (txDepth > 0) {
            if (aborted) {
              throw new Error('current transaction is aborted, commands ignored until end of transaction block');
            }
            const wasAborted = aborted;
            txDepth++;
            try {
              return await cb();
            } catch (err) {
              // SAVEPOINT rollback restores outer transaction health
              aborted = wasAborted;
              throw err;
            } finally {
              txDepth--;
            }
          }
          txDepth++;
          aborted = false;
          try {
            return await cb();
          } finally {
            txDepth--;
            aborted = false;
          }
        }),
      };

      const pgFts = new PostgresFtsDriver(fakeDb as any);
      const col: any = {
        name: '_users',
        schema: [
          { id: 'f1', name: 'displayName', type: 'text' },
          { id: 'f2', name: 'avatar', type: 'text' },
        ],
      };

      // Must NOT throw "current transaction is aborted..."
      await expect(pgFts.syncCollection(col)).resolves.toBeUndefined();

      // Every DDL statement must be strictly schema-qualified to "app_shop" so it never touches public
      expect(executedSql.some((s) => s.includes('DROP TRIGGER IF EXISTS "_fts__users_trg" ON "app_shop"."_users"'))).toBe(true);
      expect(executedSql.some((s) => s.includes('DROP FUNCTION IF EXISTS "app_shop"."_fts__users_sync"() CASCADE'))).toBe(true);
      expect(executedSql.some((s) => s.includes('DROP TABLE IF EXISTS "app_shop"."_fts__users" CASCADE'))).toBe(true);
      expect(executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS "app_shop"."_fts__users"'))).toBe(true);
      expect(executedSql.some((s) => s.includes('FROM "app_shop"."_users"'))).toBe(true);
      expect(executedSql.some((s) => s.includes('CREATE OR REPLACE FUNCTION "app_shop"."_fts__users_sync"()'))).toBe(true);
      expect(executedSql.some((s) => s.includes('ON "app_shop"."_users"') && s.includes('EXECUTE FUNCTION "app_shop"."_fts__users_sync"()'))).toBe(true);
    });

    it('Round 2 Item 9: should reject reserved system fields case-insensitively and reject removed auth collection type', async () => {
      const fakeDb: any = {
        dialect: new NodeSqliteDriver(':memory:').dialect,
      };
      const schemaService = new SchemaService(fakeDb as any);

      const reservedFields = ['id', 'ID', 'created', 'Created', 'updated', 'UPDATED'];
      for (const fieldName of reservedFields) {
        expect(() => {
          (schemaService as any).validateSchemaFields([
            { id: 'f1', name: fieldName, type: 'text', required: false },
          ]);
        }).toThrow(ConflictError);
      }

      // Base collection allows custom fields like passwordHash without collision
      expect(() => {
        (schemaService as any).validateSchemaFields([
          { id: 'f1', name: 'passwordHash', type: 'text', required: false },
        ]);
      }).not.toThrow();

      // Legacy 'auth' collection type is rejected in Unified IAM architecture
      await expect(
        Promise.resolve().then(() =>
          schemaService.createCollection({
            name: 'legacy_auth_users',
            type: 'auth' as any,
            schema: [],
          })
        )
      ).rejects.toThrow(AppError);
    });
  });

  // ============================================================
  // 8. Database Migration Progress Reporting Tests
  // ============================================================
  describe('Database Migration Progress Reporting Tests', () => {
    it('should fire onProgress callback during DatabaseMigrationService with accurate percentages and table info', async () => {
      const sourceDb = new NodeSqliteDriver(':memory:');
      await SystemMigrations.run(sourceDb);

      await sourceDb.prepare(`
        INSERT INTO _collections (id, name, type, system, schema, indexes, created, updated)
        VALUES ('col1', 'articles', 'base', 0, '[]', '[]', datetime('now'), datetime('now'))
      `).run();
      await sourceDb.exec(`
        CREATE TABLE articles (id TEXT PRIMARY KEY, title TEXT, created TEXT, updated TEXT);
        INSERT INTO articles (id, title, created, updated) VALUES ('a1', 'First', datetime('now'), datetime('now'));
        INSERT INTO articles (id, title, created, updated) VALUES ('a2', 'Second', datetime('now'), datetime('now'));
      `);

      const targetDb = new NodeSqliteDriver(':memory:');
      const progressUpdates: any[] = [];

      await DatabaseMigrationService.migrateAppScope(
        sourceDb,
        targetDb,
        (prog) => {
          progressUpdates.push(prog);
        }
      );

      expect(progressUpdates.length).toBeGreaterThan(0);
      expect(progressUpdates[0].phase).toBe('system_migrations');

      const tableUpdate = progressUpdates.find((p) => p.currentTable === 'articles');
      expect(tableUpdate).toBeDefined();
      expect(tableUpdate?.totalTables).toBeGreaterThan(0);
      expect(tableUpdate?.rowsCopiedInTable).toBeDefined();

      await sourceDb.close();
      await targetDb.close();
    });

    it('should expose GET /api/system/database/migration-progress via HTTP injection', async () => {
      const app = await NodeStack.create({ dataDir: testDir });

      await app.auth.createAdmin('admin_prog@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('admin_prog@nodestack.dev', 'password123');

      const res = await app.server.inject({
        method: 'GET',
        url: '/api/system/database/migration-progress',
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json.active).toBe(false);
      expect(json.percent).toBe(0);
      expect(json.message).toBe('Idle');

      await app.close();
    });

    it('should bundle Admin UI with migration progress bar elements', () => {
      const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
      const html = AdminUIBundler.bundle(uiDir);

      expect(html).toContain('renderMigrationProgressBar');
      expect(html).toContain('updateMigrationProgressDOM');
      expect(html).toContain('db-migration-progress-card');
      expect(html).toContain('db-migration-fill');
      expect(html).toContain('db-migration-pct');
    });

    it('should default selected database engine tab to the active provider dynamically', () => {
      const uiDir = path.resolve(__dirname, '../src/gateway/admin/ui');
      const html = AdminUIBundler.bundle(uiDir);

      expect(html).toContain('selectedProvider: null');
      expect(html).toContain('const selected = (databaseState.selectedProvider || activeProvider).toLowerCase()');
    });

    it('should capture pure native data.db on SQLite snapshots without JSON overhead', async () => {
      const snapTestDir = path.join(testDir, 'universal_snap_test');
      fs.mkdirSync(snapTestDir, { recursive: true });

      const app = await NodeStack.create({ dataDir: snapTestDir });
      await app.auth.createAdmin('snap_admin@nodestack.dev', 'password123');

      await app.schema.createCollection({
        name: 'posts',
        type: 'base',
        createRule: '',
        listRule: '',
        schema: [{ name: 'title', type: 'text' }],
      });
      await app.records.create('posts', { title: 'Cross DB Test' }, { isAdmin: true });

      const snapshot = await app.snapshots.createSnapshot({ name: 'Dual Engine Snapshot' });
      const snapDir = path.join(app.snapshots.snapshotsDir, snapshot.id);

      expect(fs.existsSync(path.join(snapDir, 'data.db'))).toBe(true);
      expect(fs.existsSync(path.join(snapDir, 'metadata.json'))).toBe(true);
      expect(fs.existsSync(path.join(snapDir, 'snapshot.json'))).toBe(false);

      const metadata = JSON.parse(fs.readFileSync(path.join(snapDir, 'metadata.json'), 'utf-8'));
      expect(metadata.name).toBe('Dual Engine Snapshot');
      expect(metadata.collections.some((c: any) => c.name === 'posts')).toBe(true);

      await app.close();
    });

    it('should restore logical snapshot.json into SQLite when restoring a PostgreSQL-originated snapshot', async () => {
      const snapTestDir = path.join(testDir, 'logical_into_sqlite');
      fs.mkdirSync(snapTestDir, { recursive: true });

      const app = await NodeStack.create({ dataDir: snapTestDir });
      await app.auth.createAdmin('snap_admin2@nodestack.dev', 'password123');

      const snapId = 'snap_pg_originated';
      const snapDir = path.join(app.snapshots.snapshotsDir, snapId);
      fs.mkdirSync(snapDir, { recursive: true });

      const mockCol = {
        id: 'col_mock_articles',
        name: 'articles',
        type: 'base',
        system: false,
        schema: JSON.stringify([{ name: 'headline', type: 'text' }]),
        indexes: JSON.stringify([]),
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
      };

      const mockJson = {
        _collections: [mockCol],
        articles: [
          { id: 'art_1', headline: 'Article from Postgres Snapshot', created: new Date().toISOString(), updated: new Date().toISOString() }
        ]
      };

      fs.writeFileSync(path.join(snapDir, 'snapshot.json'), JSON.stringify(mockJson, null, 2), 'utf-8');
      fs.writeFileSync(path.join(snapDir, 'metadata.json'), JSON.stringify({
        id: snapId,
        name: 'PostgreSQL Snapshot',
        description: 'Captured on PostgreSQL',
        createdAt: new Date().toISOString(),
        collections: ['articles'],
        totalCollections: 1,
        totalRecords: 1,
        totalFiles: 0,
        storageSizeBytes: 0,
        dbSizeBytes: 500,
        isActive: false
      }, null, 2), 'utf-8');

      const res = await app.snapshots.restoreSnapshot(snapId);
      expect(res.success).toBe(true);

      const articles = await app.db.all('SELECT * FROM articles');
      expect(articles.length).toBe(1);
      expect(articles[0].headline).toBe('Article from Postgres Snapshot');

      await app.close();
    });

    it('should restore SQLite data.db snapshot into a remote database target via SqliteToRemoteSnapshotDriver', async () => {
      const sqliteSnapDir = path.join(testDir, 'sqlite_snap_source');
      fs.mkdirSync(sqliteSnapDir, { recursive: true });

      const sourceDbFile = path.join(sqliteSnapDir, 'data.db');
      const sourceDriver = new NodeSqliteDriver(sourceDbFile);
      await SystemMigrations.run(sourceDriver);

      await sourceDriver.prepare(`
        INSERT INTO _collections (id, name, type, system, schema, indexes, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run('col_notes', 'notes', 'base', 0, JSON.stringify([{ name: 'body', type: 'text' }]), '[]', new Date().toISOString(), new Date().toISOString());

      await sourceDriver.exec(`
        CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT, created TEXT, updated TEXT);
        INSERT INTO notes (id, body, created, updated) VALUES ('n1', 'Note from SQLite Snapshot', '2026-01-01', '2026-01-01');
      `);
      await sourceDriver.close();

      const targetDriver = new NodeSqliteDriver(':memory:');
      await SystemMigrations.run(targetDriver);

      const mockDbService = {
        dialect: { name: 'postgres' },
        getRootDriver: () => targetDriver,
        all: (sql) => targetDriver.prepare(sql).all(),
      };

      const driver = new SqliteToRemoteSnapshotDriver(mockDbService);
      await driver.restoreSnapshot(sqliteSnapDir);

      const targetNotes = await targetDriver.prepare('SELECT * FROM notes').all();
      expect(targetNotes.length).toBe(1);
      expect(targetNotes[0].body).toBe('Note from SQLite Snapshot');

      expect(fs.existsSync(path.join(sqliteSnapDir, 'snapshot.json'))).toBe(true);

      await targetDriver.close();
    });
  });

  // ============================================================
  // Per-Application Database Isolation, Migration Consent & Snapshot Reset Tests
  // ============================================================
  describe('Per-Application Database Isolation & Consent Lifecycle', () => {
    it('should require confirmText="migrate" when migrateData=true, otherwise return 400 Bad Request', async () => {
      const testAppDir = path.join(testDir, 'consent_gate_test');
      fs.mkdirSync(testAppDir, { recursive: true });

      const app = await NodeStack.create({ dataDir: testAppDir });
      await app.auth.createAdmin('consent_admin@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('consent_admin@nodestack.dev', 'password123');

      // Attempt 1: migrateData=true with no confirmText -> 400
      const res1 = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/switch',
        headers: { Authorization: `Bearer ${adminToken}` },
        payload: {
          config: { provider: 'sqlite', dbPath: ':memory:' },
          migrateData: true,
        },
      });
      expect(res1.statusCode).toBe(400);
      expect(res1.json().message).toContain("Please type 'migrate'");

      // Attempt 2: migrateData=true with invalid confirmText -> 400
      const res2 = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/switch',
        headers: { Authorization: `Bearer ${adminToken}` },
        payload: {
          config: { provider: 'sqlite', dbPath: ':memory:' },
          migrateData: true,
          confirmText: 'yes',
        },
      });
      expect(res2.statusCode).toBe(400);
      expect(res2.json().message).toContain("Please type 'migrate'");

      // Attempt 3: migrateData=false does NOT require confirmText -> 200
      const res3 = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/switch',
        headers: { Authorization: `Bearer ${adminToken}` },
        payload: {
          config: { provider: 'sqlite', dbPath: ':memory:' },
          migrateData: false,
        },
      });
      expect(res3.statusCode).toBe(200);
      expect(res3.json().success).toBe(true);

      await app.close();
    });

    it('should switch only the requested application while other applications remain on SQLite', async () => {
      const testIsoDir = path.join(testDir, 'app_isolation_test');
      fs.mkdirSync(testIsoDir, { recursive: true });

      const app = await NodeStack.create({ dataDir: testIsoDir });
      await app.auth.createAdmin('iso_admin@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('iso_admin@nodestack.dev', 'password123');

      // Create a second app
      const storeAppScope = await app.apps.create({
        name: 'store-app',
        displayName: 'Store App',
      });
      expect(storeAppScope.db.dialect.name).toBe('sqlite');

      // Default app scope is also on SQLite initially
      const defaultScope = await app.apps.get('default');
      expect(defaultScope.db.dialect.name).toBe('sqlite');

      // Switch 'store-app' to a separate in-memory database
      const switchRes = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/switch',
        headers: { Authorization: `Bearer ${adminToken}` },
        payload: {
          appName: 'store-app',
          config: { provider: 'sqlite', dbPath: ':memory:' },
          migrateData: true,
          confirmText: 'migrate',
        },
      });
      expect(switchRes.statusCode).toBe(200);
      expect(switchRes.json().success).toBe(true);
      expect(switchRes.json().appName).toBe('store-app');

      // Verify store-app config is active for store-app in _db_configs
      const storeConfig = await app.databaseConfig.getActiveConfig('store-app');
      expect(storeConfig.dbPath).toBe(':memory:');

      // Verify default app is STILL on its original SQLite file
      const defaultConfig = await app.databaseConfig.getActiveConfig('default');
      expect(defaultConfig.dbPath).toBe(app.config.getAppDbPath('default'));

      await app.close();
    });

    it('should reject switch with migrateData=true when target SQLite database is identical to active database', async () => {
      const testSameDir = path.join(testDir, 'app_same_db_test');
      fs.mkdirSync(testSameDir, { recursive: true });

      const app = await NodeStack.create({ dataDir: testSameDir });
      await app.auth.createAdmin('same_db_admin@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('same_db_admin@nodestack.dev', 'password123');

      const blogScope = await app.apps.create({
        name: 'blog-app',
        displayName: 'Blog App',
      });
      expect(blogScope.db.dialect.name).toBe('sqlite');

      // Attempting to migrate data to the exact same SQLite database must return 400
      const switchRes = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/switch',
        headers: { Authorization: `Bearer ${adminToken}` },
        payload: {
          appName: 'blog-app',
          config: { provider: 'sqlite' },
          migrateData: true,
          confirmText: 'migrate',
        },
      });

      expect(switchRes.statusCode).toBe(400);
      expect(switchRes.json().message).toContain('already running on this SQLite database');

      await app.close();
    });

    it('should reset snapshots post-migration and automatically capture a baseline when target is SQLite', async () => {
      const snapResetDir = path.join(testDir, 'snap_reset_test');
      fs.mkdirSync(snapResetDir, { recursive: true });

      const app = await NodeStack.create({ dataDir: snapResetDir });
      await app.auth.createAdmin('snap_reset_admin@nodestack.dev', 'password123');
      const { token: adminToken } = await app.auth.authenticateAdmin('snap_reset_admin@nodestack.dev', 'password123');

      // Take a pre-migration snapshot
      const preSnap = await app.snapshots.createSnapshot({ name: 'Pre-Migration Snapshot' });
      const preStatus = await app.snapshots.getStatus();
      expect(preStatus.snapshots.some(s => s.id === preSnap.id)).toBe(true);

      // Perform migration to SQLite in-memory with consent
      const res = await app.server.inject({
        method: 'POST',
        url: '/api/system/database/switch',
        headers: { Authorization: `Bearer ${adminToken}` },
        payload: {
          config: { provider: 'sqlite', dbPath: ':memory:' },
          migrateData: true,
          confirmText: 'migrate',
        },
      });
      expect(res.statusCode).toBe(200);

      // Post-migration: verify pre-migration snapshot is wiped and fresh 'Post-Migration Baseline' is created
      const postStatus = await app.snapshots.getStatus();
      expect(postStatus.snapshots.some(s => s.id === preSnap.id)).toBe(false);
      expect(postStatus.snapshots.some(s => s.name === 'Post-Migration Baseline')).toBe(true);

      await app.close();
    });
  });

  // ============================================================
  // SchemaService Required Non-Text Field DDL Defaults
  // ============================================================
  describe('SchemaService Required Field DDL Defaults', () => {
    function createMockAsyncDbForDdl(dialect: PostgresDialect | MssqlDialect) {
      const collectionsStore: any[] = [];
      const ddlStatements: string[] = [];

      const db: any = {
        dialect,
        all: async () => collectionsStore,
        get: async (_sql: string, ...params: any[]) => {
          const [idOrName] = params;
          return collectionsStore.find((c) => c.id === idOrName || c.name === idOrName);
        },
        exec: async (sql: string) => {
          ddlStatements.push(sql);
        },
        prepare: (sql: string) => ({
          run: async (...params: any[]) => {
            if (sql.includes('INSERT INTO _collections')) {
              const [id, name, displayName, type, system, schema, indexes, rlsEnabled, options, created, updated] = params;
              collectionsStore.push({
                id,
                name,
                displayName,
                type,
                system,
                schema,
                indexes,
                rlsEnabled,
                options,
                created,
                updated,
              });
            } else if (sql.includes('UPDATE _collections SET')) {
              const [name, displayName, schema, indexes, rlsEnabled, options, updated, id] = params;
              const idx = collectionsStore.findIndex((c) => c.id === id);
              if (idx !== -1) {
                collectionsStore[idx] = {
                  ...collectionsStore[idx],
                  name,
                  displayName,
                  schema,
                  indexes,
                  rlsEnabled,
                  options,
                  updated,
                };
              }
            }
            return { changes: 1, lastInsertRowid: 1 };
          },
        }),
        transaction: async (cb: any) => cb(db),
      };

      return { db, ddlStatements };
    }

    it('should emit valid PostgreSQL type-specific defaults for required non-text fields on CREATE TABLE and ALTER TABLE', async () => {
      const { db, ddlStatements } = createMockAsyncDbForDdl(new PostgresDialect());
      const schemaService = new SchemaService(db);

      const initialSchema: SchemaField[] = [
        { id: 'f_title', name: 'title', type: 'text', required: true },
        { id: 'f_price', name: 'price', type: 'number', required: true },
        { id: 'f_active', name: 'active', type: 'bool', required: true },
        { id: 'f_meta', name: 'meta', type: 'json', required: true },
        { id: 'f_email', name: 'contactEmail', type: 'email', required: true },
        { id: 'f_url', name: 'website', type: 'url', required: true },
        { id: 'f_date', name: 'publishedAt', type: 'date', required: true },
        { id: 'f_sel', name: 'status', type: 'select', required: true, options: { values: ['a', 'b'] } },
        { id: 'f_file', name: 'attachment', type: 'file', required: true },
        { id: 'f_rel', name: 'owner', type: 'relation', required: true, options: { collectionId: 'users' } },
        { id: 'f_opt_num', name: 'optNum', type: 'number', required: false },
        { id: 'f_opt_bool', name: 'optBool', type: 'bool', required: false },
        { id: 'f_opt_json', name: 'optJson', type: 'json', required: false },
      ];

      await schemaService.createCollection({
        name: 'products',
        type: 'base',
        schema: initialSchema,
      });

      expect(ddlStatements).toHaveLength(1);
      const createSql = ddlStatements[0];
      expect(createSql).toContain('"title" TEXT NOT NULL DEFAULT \'\'');
      expect(createSql).toContain('"price" DOUBLE PRECISION NOT NULL DEFAULT 0');
      expect(createSql).toContain('"active" BOOLEAN NOT NULL DEFAULT FALSE');
      expect(createSql).toContain('"meta" JSONB NOT NULL DEFAULT \'{}\'');
      expect(createSql).toContain('"contactEmail" TEXT NOT NULL DEFAULT \'\'');
      expect(createSql).toContain('"website" TEXT NOT NULL DEFAULT \'\'');
      expect(createSql).toContain('"publishedAt" TEXT NOT NULL DEFAULT \'\'');
      expect(createSql).toContain('"status" TEXT NOT NULL DEFAULT \'\'');
      expect(createSql).toContain('"attachment" TEXT NOT NULL DEFAULT \'\'');
      expect(createSql).toContain('"owner" TEXT NOT NULL DEFAULT \'\'');
      expect(createSql).toContain('"optNum" DOUBLE PRECISION,');
      expect(createSql).toContain('"optBool" BOOLEAN,');
      expect(createSql).toContain('"optJson" JSONB,');
      expect(createSql).not.toContain("DOUBLE PRECISION NOT NULL DEFAULT ''");
      expect(createSql).not.toContain("BOOLEAN NOT NULL DEFAULT ''");
      expect(createSql).not.toContain("JSONB NOT NULL DEFAULT ''");

      ddlStatements.length = 0;

      await schemaService.updateCollection('products', {
        schema: [
          ...initialSchema,
          { id: 'f_stock', name: 'stock', type: 'number', required: true },
          { id: 'f_featured', name: 'featured', type: 'bool', required: true },
          { id: 'f_attrs', name: 'attrs', type: 'json', required: true },
          { id: 'f_sku', name: 'sku', type: 'text', required: true },
        ],
      });

      expect(ddlStatements).toHaveLength(4);
      expect(ddlStatements).toContain('ALTER TABLE "products" ADD COLUMN "stock" DOUBLE PRECISION NOT NULL DEFAULT 0');
      expect(ddlStatements).toContain('ALTER TABLE "products" ADD COLUMN "featured" BOOLEAN NOT NULL DEFAULT FALSE');
      expect(ddlStatements).toContain('ALTER TABLE "products" ADD COLUMN "attrs" JSONB NOT NULL DEFAULT \'{}\'');
      expect(ddlStatements).toContain('ALTER TABLE "products" ADD COLUMN "sku" TEXT NOT NULL DEFAULT \'\'');
    });

    it('should emit valid MSSQL type-specific defaults for required non-text fields on CREATE TABLE and ALTER TABLE', async () => {
      const { db, ddlStatements } = createMockAsyncDbForDdl(new MssqlDialect());
      const schemaService = new SchemaService(db);

      const initialSchema: SchemaField[] = [
        { id: 'f_title', name: 'title', type: 'text', required: true },
        { id: 'f_slug', name: 'slug', type: 'text', required: true, unique: true },
        { id: 'f_price', name: 'price', type: 'number', required: true },
        { id: 'f_active', name: 'active', type: 'bool', required: true },
        { id: 'f_meta', name: 'meta', type: 'json', required: true },
      ];

      await schemaService.createCollection({
        name: 'items',
        type: 'base',
        schema: initialSchema,
      });

      expect(ddlStatements).toHaveLength(1);
      const createSql = ddlStatements[0];
      expect(createSql).toContain('[title] NVARCHAR(MAX) NOT NULL DEFAULT \'\'');
      expect(createSql).toContain('[slug] NVARCHAR(255) NOT NULL DEFAULT \'\' UNIQUE');
      expect(createSql).toContain('[price] FLOAT NOT NULL DEFAULT 0');
      expect(createSql).toContain('[active] BIT NOT NULL DEFAULT 0');
      expect(createSql).toContain('[meta] NVARCHAR(MAX) NOT NULL DEFAULT \'{}\'');
      expect(createSql).not.toContain('DEFAULT FALSE');
      expect(createSql).not.toContain("FLOAT NOT NULL DEFAULT ''");
      expect(createSql).not.toContain("BIT NOT NULL DEFAULT ''");

      ddlStatements.length = 0;

      await schemaService.updateCollection('items', {
        schema: [
          ...initialSchema,
          { id: 'f_qty', name: 'qty', type: 'number', required: true },
          { id: 'f_enabled', name: 'enabled', type: 'bool', required: true },
          { id: 'f_cfg', name: 'cfg', type: 'json', required: true },
        ],
      });

      expect(ddlStatements).toHaveLength(3);
      expect(ddlStatements).toContain('ALTER TABLE [items] ADD [qty] FLOAT NOT NULL DEFAULT 0');
      expect(ddlStatements).toContain('ALTER TABLE [items] ADD [enabled] BIT NOT NULL DEFAULT 0');
      expect(ddlStatements).toContain('ALTER TABLE [items] ADD [cfg] NVARCHAR(MAX) NOT NULL DEFAULT \'{}\'');
    });

    it('should execute SQLite CREATE TABLE and ALTER TABLE with valid type-specific defaults for required fields', async () => {
      const config = new ConfigService({ dataDir: testDir });
      const db = new DatabaseService(config, new NodeSqliteDriver(':memory:'));
      await db.init();

      try {
        const schemaService = new SchemaService(db);
        await schemaService.createCollection({
          name: 'widgets',
          type: 'base',
          schema: [
            { id: 'f_name', name: 'name', type: 'text', required: true },
            { id: 'f_count', name: 'count', type: 'number', required: true },
            { id: 'f_flag', name: 'flag', type: 'bool', required: true },
            { id: 'f_data', name: 'data', type: 'json', required: true },
          ],
        });

        await schemaService.updateCollection('widgets', {
          schema: [
            { id: 'f_name', name: 'name', type: 'text', required: true },
            { id: 'f_count', name: 'count', type: 'number', required: true },
            { id: 'f_flag', name: 'flag', type: 'bool', required: true },
            { id: 'f_data', name: 'data', type: 'json', required: true },
            { id: 'f_extra_num', name: 'extraNum', type: 'number', required: true },
            { id: 'f_extra_bool', name: 'extraBool', type: 'bool', required: true },
            { id: 'f_extra_json', name: 'extraJson', type: 'json', required: true },
          ],
        });

        const now = new Date().toISOString();
        await db.prepare('INSERT INTO "widgets" ("id", "created", "updated") VALUES (?, ?, ?)').run('w_1', now, now);

        const row = await db.get<any>('SELECT * FROM "widgets" WHERE "id" = ?', 'w_1');
        expect(row).toBeDefined();
        expect(row.name).toBe('');
        expect(row.count).toBe(0);
        expect(row.flag).toBe(0);
        expect(row.data).toBe('{}');
        expect(row.extraNum).toBe(0);
        expect(row.extraBool).toBe(0);
        expect(row.extraJson).toBe('{}');
      } finally {
        await db.close();
      }
    });
  });

  describe('PostgreSQL & Cross-Driver Boolean Normalization', () => {
    it('RecordValidator.normalizeFieldValue should return native booleans for bool fields and defaults', () => {
      const boolField: SchemaField = { id: 'f_active', name: 'active', type: 'bool' };
      expect(RecordValidator.normalizeFieldValue(boolField, true)).toBe(true);
      expect(RecordValidator.normalizeFieldValue(boolField, 'true')).toBe(true);
      expect(RecordValidator.normalizeFieldValue(boolField, 1)).toBe(true);
      expect(RecordValidator.normalizeFieldValue(boolField, '1')).toBe(true);

      expect(RecordValidator.normalizeFieldValue(boolField, false)).toBe(false);
      expect(RecordValidator.normalizeFieldValue(boolField, 'false')).toBe(false);
      expect(RecordValidator.normalizeFieldValue(boolField, 0)).toBe(false);
      expect(RecordValidator.normalizeFieldValue(boolField, '0')).toBe(false);
      expect(RecordValidator.normalizeFieldValue(boolField, undefined)).toBe(false);
      expect(RecordValidator.normalizeFieldValue(boolField, null)).toBe(false);
      expect(RecordValidator.normalizeFieldValue(boolField, '')).toBe(false);

      const defaultTrueField: SchemaField = { id: 'f_def_true', name: 'enabled', type: 'bool', defaultValue: true };
      expect(RecordValidator.normalizeFieldValue(defaultTrueField, undefined)).toBe(true);
      expect(RecordValidator.normalizeFieldValue(defaultTrueField, null)).toBe(true);
      expect(RecordValidator.normalizeFieldValue(defaultTrueField, '')).toBe(true);

      const defaultFalseStrField: SchemaField = { id: 'f_def_false', name: 'archived', type: 'bool', defaultValue: 'false' };
      expect(RecordValidator.normalizeFieldValue(defaultFalseStrField, undefined)).toBe(false);
    });

    it('should pass native booleans (not integers 0/1) to PostgresDriver on create, update, and importRecords', async () => {
      const queries: Array<{ sql: string; params: any[] }> = [];
      let storedRow: Record<string, any> | undefined;

      const mockConn = {
        query: async (sql: string, params: any[] = []) => {
          queries.push({ sql, params });
          if (sql.startsWith('SET ') || sql.startsWith('DISCARD ') || sql === 'BEGIN;' || sql === 'COMMIT;' || sql === 'ROLLBACK;') {
            return { rows: [], rowCount: 0 };
          }
          if (sql.startsWith('INSERT INTO "profiles"')) {
            // Simulate PostgreSQL strict BOOLEAN type check: reject integers 0/1 for boolean columns
            for (const p of params) {
              if (p === 0 || p === 1) {
                throw new Error('column "active" is of type boolean but expression is of type integer');
              }
            }
            storedRow = {
              id: params[0],
              created: params[1],
              updated: params[2],
              email: params[3],
              emailVisibility: params[4],
              verified: params[5],
              active: params[6],
              newsletter: params[7],
            };
            return { rows: [], rowCount: 1 };
          }
          if (sql.startsWith('SELECT "id" FROM "profiles"') || sql.startsWith('SELECT id FROM "profiles"')) {
            return { rows: [], rowCount: 0 };
          }
          if (sql.startsWith('SELECT * FROM "profiles"')) {
            return { rows: storedRow ? [storedRow] : [], rowCount: storedRow ? 1 : 0 };
          }
          if (sql.startsWith('UPDATE "profiles"')) {
            for (const p of params) {
              if (p === 0 || p === 1) {
                throw new Error('column "active" is of type boolean but expression is of type integer');
              }
            }
            if (storedRow) {
              storedRow = {
                ...storedRow,
                email: params[1],
                emailVisibility: params[2],
                verified: params[3],
                active: params[4],
                newsletter: params[5],
              };
            }
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      };

      const mockPool = {
        connect: async () => mockConn,
        query: async (sql: string, params: any[] = []) => mockConn.query(sql, params),
      };

      const pgDriver = new PostgresDriver({ pool: mockPool, schemaName: 'public' });
      const config = new ConfigService({ dataDir: testDir });
      const db = new DatabaseService(config, pgDriver);

      const schema: SchemaField[] = [
        { id: 'f_email', name: 'email', type: 'email', required: false },
        { id: 'f_email_vis', name: 'emailVisibility', type: 'bool', defaultValue: false },
        { id: 'f_verified', name: 'verified', type: 'bool', defaultValue: false },
        { id: 'f_active', name: 'active', type: 'bool', required: true },
        { id: 'f_news', name: 'newsletter', type: 'bool', defaultValue: false },
      ];
      const mockSchemaService: any = {
        getCollectionOrThrow: async () => ({
          id: 'col_profiles',
          name: 'profiles',
          type: 'base',
          createRule: '',
          updateRule: '',
          listRule: '',
          viewRule: '',
          schema,
          indexes: [],
        }),
      };

      const recordService = new RecordService(db, mockSchemaService);

      // 1. create() with string/numeric boolean inputs
      const created = await recordService.create(
        'profiles',
        {
          email: 'pg@example.com',
          emailVisibility: 'true',
          verified: 1,
          active: '1',
          newsletter: undefined,
        },
        { isAdmin: true }
      );

      expect(created.active).toBe(true);
      expect(created.newsletter).toBe(false);
      expect(created.emailVisibility).toBe(true);
      expect(created.verified).toBe(true);

      const insertCall = queries.find((q) => q.sql.startsWith('INSERT INTO "profiles"'));
      expect(insertCall).toBeDefined();
      expect(insertCall!.params[4]).toBe(true);
      expect(insertCall!.params[5]).toBe(true);
      expect(insertCall!.params[6]).toBe(true);
      expect(insertCall!.params[7]).toBe(false);

      // 2. update() toggling boolean values
      const updated = await recordService.update(
        'profiles',
        created.id,
        {
          emailVisibility: false,
          verified: 'false',
          active: 0,
          newsletter: 'true',
        },
        { isAdmin: true }
      );

      expect(updated.emailVisibility).toBe(false);
      expect(updated.verified).toBe(false);
      expect(updated.active).toBe(false);
      expect(updated.newsletter).toBe(true);

      const updateCall = queries.find((q) => q.sql.startsWith('UPDATE "profiles"'));
      expect(updateCall).toBeDefined();
      expect(updateCall!.params[2]).toBe(false);
      expect(updateCall!.params[3]).toBe(false);
      expect(updateCall!.params[4]).toBe(false);
      expect(updateCall!.params[5]).toBe(true);

      // 3. importRecords() on PostgresDriver
      queries.length = 0;
      const importResult = await recordService.importRecords('profiles', [
        {
          email: 'imp1@example.com',
          emailVisibility: 'false',
          verified: 1,
          active: 'true',
          newsletter: 0,
        },
      ], { isAdmin: true });

      expect(importResult.success).toBe(true);
      expect(importResult.imported).toBe(1);
      const importInsertCall = queries.find((q) => q.sql.startsWith('INSERT INTO "profiles"'));
      expect(importInsertCall).toBeDefined();
      expect(importInsertCall!.params[4]).toBe(false);
      expect(importInsertCall!.params[5]).toBe(true);
      expect(importInsertCall!.params[6]).toBe(true);
      expect(importInsertCall!.params[7]).toBe(false);
    });

    it('should continue working with SQLite via NodeSqliteDriver when native booleans are normalized and filtered', async () => {
      const config = new ConfigService({ dataDir: testDir });
      const db = new DatabaseService(config, new NodeSqliteDriver(':memory:'));
      await db.init();

      try {
        const schemaService = new SchemaService(db);
        await schemaService.createCollection({
          name: 'tasks',
          type: 'base',
          listRule: '',
          viewRule: '',
          createRule: '',
          updateRule: '',
          schema: [
            { id: 'f_title', name: 'title', type: 'text', required: true },
            { id: 'f_active', name: 'active', type: 'bool' },
          ],
        });

        const recordService = new RecordService(db, schemaService);
        const r1 = await recordService.create('tasks', { title: 'One', active: 'true' }, { isAdmin: true });
        const r2 = await recordService.create('tasks', { title: 'Two', active: 0 }, { isAdmin: true });

        expect(r1.active).toBe(true);
        expect(r2.active).toBe(false);

        const raw1 = await db.get<any>('SELECT * FROM "tasks" WHERE "id" = ?', r1.id);
        const raw2 = await db.get<any>('SELECT * FROM "tasks" WHERE "id" = ?', r2.id);
        expect(raw1.active).toBe(1);
        expect(raw2.active).toBe(0);

        const activeOnly = await recordService.getList('tasks', { filter: 'active = true' }, { isAdmin: true });
        expect(activeOnly.items).toHaveLength(1);
        expect(activeOnly.items[0].id).toBe(r1.id);

        const parsedPgFilter = QueryFilterParser.parseFilter('active = true', new Set(['active']), undefined, new PostgresDialect());
        expect(parsedPgFilter.params).toEqual([true]);
      } finally {
        await db.close();
      }
    });
  });

  // ============================================================
  // Queue Driver Dialect Compatibility (MSSQL & PostgreSQL)
  // ============================================================
  describe('SqliteQueueDriver Multi-Database Dialect Compatibility', () => {
    function createMockQueueDb(dialect: PostgresDialect | MssqlDialect) {
      const queries: Array<{ method: string; sql: string; params: any[] }> = [];
      const queues = new Map<string, any>();
      const messages = new Map<string, any>();

      const makeTx = () => ({
        dialect,
        prepare: (sql: string) => {
          const rewritten = dialect.rewritePlaceholders(sql);
          return {
            run: async (...params: any[]) => {
              queries.push({ method: 'run', sql: rewritten, params });
              if (sql.includes('_queues')) {
                if (sql.includes('MERGE INTO') || sql.includes('ON CONFLICT')) {
                  const [
                    id,
                    name,
                    displayName,
                    concurrency,
                    visibilityTimeoutSeconds,
                    maxAttempts,
                    backoffDelayMs,
                    deadLetterQueue,
                    targetFunction,
                    isSystem,
                    strictOrder,
                    created,
                    updated,
                  ] = params;
                  const existing = queues.get(name);
                  if (existing && (sql.includes('WHEN MATCHED THEN UPDATE') || sql.includes('DO UPDATE SET'))) {
                    queues.set(name, {
                      ...existing,
                      displayName,
                      concurrency,
                      visibilityTimeoutSeconds,
                      maxAttempts,
                      backoffDelayMs,
                      deadLetterQueue,
                      targetFunction,
                      isSystem,
                      strictOrder,
                      updated,
                    });
                  } else if (!existing) {
                    queues.set(name, {
                      id,
                      name,
                      displayName,
                      concurrency,
                      visibilityTimeoutSeconds,
                      maxAttempts,
                      backoffDelayMs,
                      deadLetterQueue,
                      targetFunction,
                      isSystem,
                      strictOrder,
                      created,
                      updated,
                    });
                  }
                }
              } else if (sql.includes('INSERT INTO _queue_messages')) {
                const [id, queue, groupKey, payload, maxAttempts, priority, availableAt, deduplicationId, originalMessageId, created, updated] = params;
                messages.set(id, {
                  id,
                  queue,
                  groupKey,
                  status: 'queued',
                  payload,
                  result: null,
                  error: null,
                  attempts: 0,
                  maxAttempts,
                  priority,
                  availableAt,
                  claimedBy: null,
                  leaseExpiresAt: null,
                  claimToken: null,
                  deduplicationId,
                  originalMessageId,
                  forwardedToMessageId: null,
                  created,
                  updated,
                  finishedAt: null,
                });
              }
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: async (...params: any[]) => {
              queries.push({ method: 'get', sql: rewritten, params });
              if (sql.includes('FROM _queues WHERE name =')) {
                return queues.get(params[0]);
              }
              if (sql.includes('FROM _queue_messages WHERE id =')) {
                return messages.get(params[0]);
              }
              if (sql.includes('deduplicationId =')) {
                return undefined;
              }
              if (sql.includes('COUNT(*) as total FROM _queue_messages')) {
                return { total: messages.size };
              }
              return undefined;
            },
            all: async (...params: any[]) => {
              queries.push({ method: 'all', sql: rewritten, params });
              return [];
            },
          };
        },
      });

      const db: any = {
        dialect,
        exec: async (_sql: string) => {},
        prepare: (sql: string) => makeTx().prepare(sql),
        transaction: async (fn: any) => fn(makeTx()),
      };

      return { db, queries, queues };
    }

    it('should emit valid MSSQL MERGE INTO and OFFSET/FETCH syntax in SqliteQueueDriver and AsyncQueueEngine', async () => {
      const { db, queries } = createMockQueueDb(new MssqlDialect());
      const driver = new SqliteQueueDriver(db);

      const q = await driver.upsertQueue({
        name: 'mssql-jobs',
        concurrency: 4,
        visibilityTimeoutSeconds: 45,
        maxAttempts: 5,
        backoffDelayMs: 500,
        strictOrder: true,
      });

      expect(q.name).toBe('mssql-jobs');
      expect(q.concurrency).toBe(4);
      expect(q.strictOrder).toBe(true);

      const upsertCall = queries.find((c) => c.method === 'run' && c.sql.includes('_queues'));
      expect(upsertCall).toBeDefined();
      expect(upsertCall!.sql).toContain('MERGE INTO [_queues] AS target');
      expect(upsertCall!.sql).toContain('USING (VALUES (@p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8, @p9, @p10, @p11, @p12, @p13))');
      expect(upsertCall!.sql).toContain('WHEN MATCHED THEN UPDATE SET');
      expect(upsertCall!.sql).toContain('WHEN NOT MATCHED THEN INSERT');
      expect(upsertCall!.sql).not.toContain('ON CONFLICT');
      expect(upsertCall!.sql).not.toContain('?');
      expect(upsertCall!.params).toHaveLength(13);

      queries.length = 0;

      // Auto-create queue via AsyncQueueEngine.send + deduplicationId check
      const msg = await driver.send({
        queue: 'auto-mssql-queue',
        payload: { hello: 'world' },
        deduplicationId: 'dedup-1',
      });
      expect(msg.queue).toBe('auto-mssql-queue');

      const autoQueueCall = queries.find((c) => c.method === 'run' && c.sql.includes('MERGE INTO [_queues]'));
      expect(autoQueueCall).toBeDefined();
      expect(autoQueueCall!.sql).not.toContain('ON CONFLICT');
      expect(autoQueueCall!.sql).not.toContain('WHEN MATCHED THEN UPDATE');

      const dedupCall = queries.find((c) => c.method === 'get' && c.sql.includes('deduplicationId'));
      expect(dedupCall).toBeDefined();
      expect(dedupCall!.sql).toContain('OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY');
      expect(dedupCall!.sql).not.toContain('LIMIT');

      queries.length = 0;

      // claim, defer, getMessages, retryDeadLetterMessages
      await driver.claim('mssql-jobs', 'worker-1', 30, 5);
      const claimAll = queries.find((c) => c.method === 'all' && c.sql.includes('_queue_messages'));
      expect(claimAll).toBeDefined();
      expect(claimAll!.sql).toContain('OFFSET @p3 ROWS FETCH NEXT @p4 ROWS ONLY');
      expect(claimAll!.sql).not.toContain('LIMIT');
      expect(claimAll!.params.slice(-2)).toEqual([0, 4]);

      queries.length = 0;
      await driver.defer('msg_1', 1000, 'busy');
      const deferRun = queries.find((c) => c.method === 'run' && c.sql.includes('UPDATE _queue_messages'));
      expect(deferRun).toBeDefined();
      expect(deferRun!.sql).toContain('CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END');
      expect(deferRun!.sql).not.toContain('MAX(0,');

      queries.length = 0;
      await driver.getMessages({ queue: 'mssql-jobs', page: 2, perPage: 10 });
      const listAll = queries.find((c) => c.method === 'all' && c.sql.includes('FROM _queue_messages'));
      expect(listAll).toBeDefined();
      expect(listAll!.sql).toContain('OFFSET @p2 ROWS FETCH NEXT @p3 ROWS ONLY');
      expect(listAll!.sql).not.toContain('LIMIT');
      expect(listAll!.params).toEqual(['mssql-jobs', 10, 10]);

      queries.length = 0;
      await driver.retryDeadLetterMessages('mssql-jobs', 25);
      const dlqAll = queries.find((c) => c.method === 'all' && c.sql.includes("status IN ('dead_letter', 'failed')"));
      expect(dlqAll).toBeDefined();
      expect(dlqAll!.sql).toContain('OFFSET @p2 ROWS FETCH NEXT @p3 ROWS ONLY');
      expect(dlqAll!.sql).not.toContain('LIMIT');
      expect(dlqAll!.params).toEqual(['mssql-jobs', 0, 25]);
    });

    it('should emit valid PostgreSQL upsertSql and pagination syntax in SqliteQueueDriver and AsyncQueueEngine', async () => {
      const { db, queries } = createMockQueueDb(new PostgresDialect());
      const driver = new SqliteQueueDriver(db);

      await driver.upsertQueue({
        name: 'pg-jobs',
        concurrency: 2,
      });

      const upsertCall = queries.find((c) => c.method === 'run' && c.sql.includes('_queues'));
      expect(upsertCall).toBeDefined();
      expect(upsertCall!.sql).toContain('INSERT INTO "_queues"');
      expect(upsertCall!.sql).toContain('VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)');
      expect(upsertCall!.sql).toContain('ON CONFLICT ("name") DO UPDATE SET');
      expect(upsertCall!.sql).toContain('"concurrency" = EXCLUDED."concurrency"');

      queries.length = 0;
      await driver.send({ queue: 'auto-pg-queue', payload: { ok: true }, deduplicationId: 'pg-dedup' });
      const autoQueueCall = queries.find((c) => c.method === 'run' && c.sql.includes('INSERT INTO "_queues"'));
      expect(autoQueueCall).toBeDefined();
      expect(autoQueueCall!.sql).toContain('ON CONFLICT ("name") DO NOTHING');

      const sqliteInsertIgnore = new SqliteDialect().upsertSql('_queues', ['name', 'created'], 'name', []);
      expect(sqliteInsertIgnore).toBe('INSERT INTO "_queues" ("name", "created") VALUES (?, ?) ON CONFLICT ("name") DO NOTHING');
    });
  });

  // ============================================================
  // AuthService Admin Registry Sync Dialect Compatibility
  // ============================================================
  describe('AuthService Dialect-Aware Admin Registry Synchronization', () => {
    it('should use PostgreSQL ON CONFLICT upsert instead of INSERT OR REPLACE when syncing admins to registry', async () => {
      const config = new ConfigService({ dataDir: testDir, jwtSecret: 'pg-admin-sync-secret-12345' });
      const executedQueries: Array<{ sql: string; params: any[] }> = [];

      const mockPgPool: any = {
        query: async (sql: string, params?: any[]) => {
          executedQueries.push({ sql, params: params || [] });
          return { rows: [], rowCount: 1 };
        },
        connect: async () => ({
          query: async (sql: string, params?: any[]) => {
            if (sql.startsWith('SET search_path') || sql.startsWith('DISCARD')) {
              return { rows: [] };
            }
            return mockPgPool.query(sql, params);
          },
          release: () => {},
        }),
        end: async () => {},
      };

      const pgRegistryDriver = new PostgresDriver({ pool: mockPgPool });
      const mockRegistry: any = {
        getDriver: () => pgRegistryDriver,
        getAdminById: async () => undefined,
        getAdminByEmail: async () => undefined,
      };

      const appDb = new NodeSqliteDriver(':memory:');
      await appDb.exec(`
        CREATE TABLE _admins (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE NOT NULL,
          passwordHash TEXT NOT NULL,
          tokenKey TEXT NOT NULL,
          avatar TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);
      const dbService = new DatabaseService(config, appDb);
      const schemaService = new SchemaService(dbService);
      const userService = new UserService(dbService, schemaService);
      const identityService = new IdentityService(dbService, userService);
      const authService = new AuthService(
        dbService,
        config,
        userService,
        identityService,
        mockRegistry,
        undefined,
        undefined,
        undefined,
        { isControlPlane: true }
      );

      const passwordHash = await authService.hashPassword('PgAdminPass123!');
      const now = new Date().toISOString();
      await appDb.prepare(`
        INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('adm_pg1', 'pgadmin@nodestack.dev', passwordHash, 'tk_pg_1', null, now, now);

      // 1. authenticateAdmin triggers registry sync when admin exists in appDb but not yet in registry
      const authRes = await authService.authenticateAdmin('pgadmin@nodestack.dev', 'PgAdminPass123!');
      expect(authRes.token).toBeDefined();

      const authSyncCall = executedQueries.find((q) => q.sql.includes('"_admins"'));
      expect(authSyncCall).toBeDefined();
      expect(authSyncCall!.sql).not.toContain('INSERT OR REPLACE');
      expect(authSyncCall!.sql).toContain('INSERT INTO "_admins"');
      expect(authSyncCall!.sql).toContain('VALUES ($1, $2, $3, $4, $5, $6, $7, $8)');
      expect(authSyncCall!.sql).toContain('ON CONFLICT ("id") DO UPDATE SET');
      expect(authSyncCall!.params).toEqual(['adm_pg1', 'pgadmin@nodestack.dev', passwordHash, 'tk_pg_1', null, 0, now, now]);

      // 2. verifyToken triggers registry sync on cache miss
      executedQueries.length = 0;
      const claims = await authService.verifyToken(authRes.token);
      expect(claims.id).toBe('adm_pg1');

      const verifySyncCall = executedQueries.find((q) => q.sql.includes('"_admins"'));
      expect(verifySyncCall).toBeDefined();
      expect(verifySyncCall!.sql).not.toContain('INSERT OR REPLACE');
      expect(verifySyncCall!.sql).toContain('ON CONFLICT ("id") DO UPDATE SET');
      expect(verifySyncCall!.params).toEqual(['adm_pg1', 'pgadmin@nodestack.dev', passwordHash, 'tk_pg_1', null, 0, now, now]);

      await pgRegistryDriver.close();
      await appDb.close();
    });

    it('should use MSSQL MERGE INTO upsert without corrupting bracketed identifiers or UPDATE SET', async () => {
      const config = new ConfigService({ dataDir: testDir, jwtSecret: 'mssql-admin-sync-secret-12345' });
      const executedQueries: Array<{ sql: string; inputs: Record<string, any> }> = [];

      const mockMssqlPool: any = {
        request: () => {
          const inputs: Record<string, any> = {};
          return {
            input: (name: string, val: any) => {
              inputs[name] = val;
            },
            query: async (sql: string) => {
              executedQueries.push({ sql, inputs });
              return { recordset: [], rowsAffected: [1] };
            },
          };
        },
        close: async () => {},
      };

      const mssqlRegistryDriver = new MssqlDriver({
        connectionPool: mockMssqlPool,
        schemaName: 'control_plane',
      });
      const mockRegistry: any = {
        getDriver: () => mssqlRegistryDriver,
        getAdminById: async () => undefined,
        getAdminByEmail: async () => undefined,
      };

      const appDb = new NodeSqliteDriver(':memory:');
      await appDb.exec(`
        CREATE TABLE _admins (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE NOT NULL,
          passwordHash TEXT NOT NULL,
          tokenKey TEXT NOT NULL,
          avatar TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);
      const dbService = new DatabaseService(config, appDb);
      const schemaService = new SchemaService(dbService);
      const userService = new UserService(dbService, schemaService);
      const identityService = new IdentityService(dbService, userService);
      const authService = new AuthService(
        dbService,
        config,
        userService,
        identityService,
        mockRegistry,
        undefined,
        undefined,
        undefined,
        { isControlPlane: true }
      );

      const passwordHash = await authService.hashPassword('MssqlAdminPass123!');
      const now = new Date().toISOString();
      await appDb.prepare(`
        INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('adm_ms1', 'mssqladmin@nodestack.dev', passwordHash, 'tk_ms_1', 'avatar.png', now, now);

      // 1. authenticateAdmin triggers registry sync
      const authRes = await authService.authenticateAdmin('mssqladmin@nodestack.dev', 'MssqlAdminPass123!');
      expect(authRes.token).toBeDefined();

      const authSyncCall = executedQueries.find((q) => q.sql.includes('[_admins]'));
      expect(authSyncCall).toBeDefined();
      expect(authSyncCall!.sql).not.toContain('INSERT OR REPLACE');
      expect(authSyncCall!.sql).toContain('MERGE INTO [control_plane].[_admins] AS target');
      expect(authSyncCall!.sql).toContain('USING (VALUES (@p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8))');
      expect(authSyncCall!.sql).toContain('WHEN MATCHED THEN UPDATE SET');
      expect(authSyncCall!.sql).not.toContain('[control_plane].[SET]');
      expect(authSyncCall!.sql).toContain('[passwordHash]');
      expect(authSyncCall!.sql).toContain('[tokenKey]');
      expect(authSyncCall!.sql).not.toContain('["passwordHash"]');
      expect(authSyncCall!.sql).not.toContain('["tokenKey"]');
      expect(authSyncCall!.inputs).toEqual({
        p1: 'adm_ms1',
        p2: 'mssqladmin@nodestack.dev',
        p3: passwordHash,
        p4: 'tk_ms_1',
        p5: 'avatar.png',
        p6: 0,
        p7: now,
        p8: now,
      });

      // 2. verifyToken triggers registry sync on cache miss
      executedQueries.length = 0;
      const claims = await authService.verifyToken(authRes.token);
      expect(claims.id).toBe('adm_ms1');

      const verifySyncCall = executedQueries.find((q) => q.sql.includes('[_admins]'));
      expect(verifySyncCall).toBeDefined();
      expect(verifySyncCall!.sql).toContain('MERGE INTO [control_plane].[_admins] AS target');
      expect(verifySyncCall!.sql).toContain('WHEN MATCHED THEN UPDATE SET');

      await mssqlRegistryDriver.close();
      await appDb.close();
    });

    it('should synchronize and update admin records in SQLite AppRegistry using ON CONFLICT upsert', async () => {
      const config = new ConfigService({ dataDir: testDir, jwtSecret: 'sqlite-admin-sync-secret-12345' });
      const registry = new AppRegistry(config, new NodeSqliteDriver(':memory:'));
      await registry.init();

      const appDb = new NodeSqliteDriver(':memory:');
      await appDb.exec(`
        CREATE TABLE _admins (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE NOT NULL,
          passwordHash TEXT NOT NULL,
          tokenKey TEXT NOT NULL,
          avatar TEXT,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        );
      `);
      const dbService = new DatabaseService(config, appDb);
      const schemaService = new SchemaService(dbService);
      const userService = new UserService(dbService, schemaService);
      const identityService = new IdentityService(dbService, userService);
      const authService = new AuthService(
        dbService,
        config,
        userService,
        identityService,
        registry,
        undefined,
        undefined,
        undefined,
        { isControlPlane: true }
      );

      const passwordHash = await authService.hashPassword('SqliteAdminPass123!');
      const now = new Date().toISOString();
      await appDb.prepare(`
        INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('adm_sq1', 'sqliteadmin@nodestack.dev', passwordHash, 'tk_sq_1', null, now, now);

      const authRes = await authService.authenticateAdmin('sqliteadmin@nodestack.dev', 'SqliteAdminPass123!');
      const synced1 = await registry.getAdminById('adm_sq1');
      expect(synced1).toBeDefined();
      expect(synced1.email).toBe('sqliteadmin@nodestack.dev');
      expect(synced1.tokenKey).toBe('tk_sq_1');

      // verifyToken when admin is already in registry (upserts updated record)
      const claims = await authService.verifyToken(authRes.token);
      expect(claims.id).toBe('adm_sq1');
      expect(claims.isSuperAdmin).toBe(true);

      await registry.getDriver().close();
      await appDb.close();
    });
  });

});
