import { AsyncLocalStorage } from 'node:async_hooks';
import { IDatabaseDriver, IPreparedStatement, RunResult, TransactionOptions } from './IDatabaseDriver';
import { ISqlDialect } from '../dialects/ISqlDialect';
import { MssqlDialect } from '../dialects/MssqlDialect';
import { loadDriverPackage } from './DriverPackageLoader';
import { MssqlQueryQualifier } from '../../MssqlQueryQualifier';

export interface MssqlDriverOptions {
  connectionString?: string;
  server?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  options?: {
    encrypt?: boolean;
    trustServerCertificate?: boolean;
    enableArithAbort?: boolean;
  };
  pool?: {
    max?: number;
    min?: number;
    idleTimeoutMillis?: number;
  };
  schemaName?: string;
  transaction?: any;
  connectionPool?: any;
  readReplicas?: string[];
  replicaPools?: any[];
  isSharedPool?: boolean;
}

export class MssqlDriver implements IDatabaseDriver {
  public readonly dialect: ISqlDialect = new MssqlDialect();
  private pool: any;
  private replicaPools: any[] = [];
  private replicaConnectPromises: Promise<any>[] = [];
  private replicaHealth = new Map<any, number>(); // pool -> last failure timestamp
  private replicaIndex = 0;
  private tx: any;
  private schemaName: string;
  private open = true;
  private isTransaction = false;
  private isSharedPool = false;
  private savepointDepth = 0;
  private primaryStorage = new AsyncLocalStorage<boolean>();
  private connectPromise?: Promise<any>;
  private options: string | MssqlDriverOptions;

  constructor(options: string | MssqlDriverOptions) {
    this.options = options;
    let mssqlModule: any;
    try {
      mssqlModule = loadDriverPackage('mssql');
    } catch {
      if (!options || typeof options !== 'object' || (!options.connectionPool && !options.transaction)) {
        throw new Error(
          "SQL Server driver requires the 'mssql' package. Install it via 'npm install mssql' in your project root or globally via 'npm install -g mssql'."
        );
      }
    }

    const ConnectionPool = mssqlModule ? (mssqlModule.ConnectionPool || mssqlModule.default?.ConnectionPool) : null;

    if (typeof options === 'string') {
      this.pool = new ConnectionPool(options);
      this.schemaName = 'dbo';
      this.connectPromise = this.pool.connect();
      this.connectPromise?.catch(() => {});
    } else {
      if (options.isSharedPool || options.connectionPool) {
        this.isSharedPool = true;
      }
      this.schemaName = options.schemaName || 'dbo';
      if (options.replicaPools) {
        this.replicaPools = options.replicaPools;
      } else if (Array.isArray(options.readReplicas)) {
        for (const uri of options.readReplicas) {
          if (uri && uri.trim()) {
            try {
              const rPool = new ConnectionPool(uri.trim());
              if (rPool.connect) {
                this.replicaConnectPromises.push(rPool.connect().catch((e: any) => {
                  console.warn('MSSQL replica connect error:', uri, e.message);
                }));
              }
              this.replicaPools.push(rPool);
            } catch (e) {
              console.warn('Failed to initialize MSSQL replica pool:', uri, e);
            }
          }
        }
      }

      if (options.transaction) {
        this.tx = options.transaction;
        this.pool = options.connectionPool;
        this.isTransaction = true;
      } else if (options.connectionPool) {
        this.pool = options.connectionPool;
      } else if (options.connectionString) {
        this.pool = new ConnectionPool(options.connectionString);
        this.connectPromise = this.pool.connect();
        this.connectPromise?.catch(() => {});
      } else {
        const config = {
          server: options.server || 'localhost',
          port: options.port || 1433,
          user: options.user,
          password: options.password,
          database: options.database,
          options: {
            encrypt: options.options?.encrypt ?? true,
            trustServerCertificate: options.options?.trustServerCertificate ?? true,
            enableArithAbort: options.options?.enableArithAbort ?? true,
          },
          pool: {
            max: options.pool?.max ?? 20,
            min: options.pool?.min ?? 2,
            idleTimeoutMillis: options.pool?.idleTimeoutMillis ?? 30000,
          },
        };
        this.pool = new ConnectionPool(config);
        this.connectPromise = this.pool.connect();
        this.connectPromise?.catch(() => {});
      }
    }
  }

  public getReplicaPools(): any[] {
    return this.replicaPools;
  }

  public async withPrimary<T>(fn: () => Promise<T> | T): Promise<T> {
    return await this.primaryStorage.run(true, fn);
  }

  private isReadOnlySql(sql: string): boolean {
    const trimmed = sql.trim();
    if (!/^\s*(SELECT|EXPLAIN|SHOW|WITH)\b/i.test(trimmed)) {
      return false;
    }
    if (/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE)\b/i.test(trimmed)) {
      return false;
    }
    if (/\bFOR\s+(UPDATE|SHARE)\b/i.test(trimmed)) {
      return false;
    }
    return true;
  }

  private shouldRouteToReplica(sql: string): boolean {
    if (!this.isReadOnlySql(sql)) {
      return false;
    }
    // Catalog/metadata lookups, internal system tables, and preview views must read from primary
    if (
      /\b(information_schema|_collections|_migrations)\b/i.test(sql) ||
      /\bsys\s*\]?\s*\./i.test(sql) ||
      /\b(object_id|schema_name)\s*\(/i.test(sql) ||
      /\b_nodestack_preview_/i.test(sql)
    ) {
      return false;
    }
    return true;
  }

  private isConnectionError(err: any): boolean {
    if (!err) return false;
    const msg = (err.message || String(err)).toLowerCase();
    const code = err.code || '';
    return (
      code === 'ECONNRESET' ||
      code === 'ECONNREFUSED' ||
      code === 'ETIMEDOUT' ||
      code === 'EHOSTUNREACH' ||
      msg.includes('connection terminated') ||
      msg.includes('connection closed') ||
      msg.includes('connection refused') ||
      msg.includes('connection dropped') ||
      msg.includes('connection reset') ||
      msg.includes('timeout') ||
      msg.includes('failed to connect') ||
      msg.includes('network')
    );
  }

  private getReadPool(): any {
    if (this.tx || this.primaryStorage.getStore()) {
      return null;
    }
    if (this.replicaPools.length > 0) {
      const now = Date.now();
      const healthyPools = this.replicaPools.filter(
        (p) => now - (this.replicaHealth.get(p) || 0) > 30000
      );
      const poolsToUse = healthyPools.length > 0 ? healthyPools : this.replicaPools;
      const idx = Math.abs(this.replicaIndex++) % poolsToUse.length;
      return poolsToUse[idx];
    }
    return this.pool;
  }

  public qualifySql(sql: string): string {
    return MssqlQueryQualifier.qualify(sql, this.schemaName);
  }

  public async ensureConnected(): Promise<void> {
    if (this.connectPromise) {
      await this.connectPromise;
      this.connectPromise = undefined;
    }
    if (this.replicaConnectPromises.length > 0) {
      await Promise.all(this.replicaConnectPromises);
      this.replicaConnectPromises = [];
    }
  }

  public async connect(): Promise<void> {
    await this.ensureConnected();
  }

  public getSchemaName(): string {
    return this.schemaName;
  }

  public async exec(sql: string): Promise<void> {
    this.checkOpen();
    await this.ensureConnected();
    const req = this.tx ? this.tx.request() : this.pool.request();
    await req.batch(this.qualifySql(sql));
  }

  private bindParams(request: any, rawParams: any[]): void {
    let flatParams = rawParams;
    if (rawParams.length === 1 && Array.isArray(rawParams[0])) {
      flatParams = rawParams[0];
    }

    flatParams.forEach((param, index) => {
      const paramName = `p${index + 1}`;
      if (param === undefined || param === null) {
        request.input(paramName, null);
      } else if (typeof param === 'boolean') {
        request.input(paramName, param ? 1 : 0);
      } else if (typeof param === 'object' && !(param instanceof Buffer) && !(param instanceof Uint8Array) && !(param instanceof Date)) {
        request.input(paramName, JSON.stringify(param));
      } else {
        request.input(paramName, param);
      }
    });
  }

  public prepare(sql: string): IPreparedStatement {
    this.checkOpen();
    const rewrittenSql = this.qualifySql(this.dialect.rewritePlaceholders(sql));
    const canRouteReplica = this.shouldRouteToReplica(rewrittenSql);

    return {
      all: async <T = any>(...params: any[]): Promise<T[]> => {
        this.checkOpen();
        await this.ensureConnected();
        const forcePrimary = Boolean(this.tx || this.primaryStorage.getStore());
        const readPool = (canRouteReplica && !forcePrimary && this.replicaPools.length > 0)
          ? this.getReadPool()
          : null;

        if (readPool) {
          try {
            const req = readPool.request();
            this.bindParams(req, params);
            const res = await req.query(rewrittenSql);
            return (res.recordset || []).map((r: any) => ({ ...r }));
          } catch (err: any) {
            if (this.isConnectionError(err)) {
              this.replicaHealth.set(readPool, Date.now());
              // Fallback to primary pool
            } else {
              throw err;
            }
          }
        }

        const req = this.tx ? this.tx.request() : this.pool.request();
        this.bindParams(req, params);
        const res = await req.query(rewrittenSql);
        return (res.recordset || []).map((r: any) => ({ ...r }));
      },
      get: async <T = any>(...params: any[]): Promise<T | undefined> => {
        this.checkOpen();
        await this.ensureConnected();
        const forcePrimary = Boolean(this.tx || this.primaryStorage.getStore());
        const readPool = (canRouteReplica && !forcePrimary && this.replicaPools.length > 0)
          ? this.getReadPool()
          : null;

        if (readPool) {
          try {
            const req = readPool.request();
            this.bindParams(req, params);
            const res = await req.query(rewrittenSql);
            return res.recordset && res.recordset.length > 0 ? { ...res.recordset[0] } : undefined;
          } catch (err: any) {
            if (this.isConnectionError(err)) {
              this.replicaHealth.set(readPool, Date.now());
              // Fallback to primary pool
            } else {
              throw err;
            }
          }
        }

        const req = this.tx ? this.tx.request() : this.pool.request();
        this.bindParams(req, params);
        const res = await req.query(rewrittenSql);
        return res.recordset && res.recordset.length > 0 ? { ...res.recordset[0] } : undefined;
      },
      run: async (...params: any[]): Promise<RunResult> => {
        this.checkOpen();
        await this.ensureConnected();
        const req = this.tx ? this.tx.request() : this.pool.request();
        this.bindParams(req, params);
        const res = await req.query(rewrittenSql);
        const changes = Array.isArray(res.rowsAffected)
          ? res.rowsAffected.reduce((a: number, b: number) => a + b, 0)
          : (res.rowsAffected || 0);
        return {
          changes,
          lastInsertRowid: res.recordset?.[0]?.id ?? 0,
        };
      },
    };
  }

  private resolveMssqlIsolationLevel(
    mssqlModule: any,
    isolationLevel?: TransactionOptions['isolationLevel']
  ): number | undefined {
    if (!isolationLevel) return undefined;
    const levels = mssqlModule?.ISOLATION_LEVEL || mssqlModule?.default?.ISOLATION_LEVEL || {
      READ_COMMITTED: 2,
      REPEATABLE_READ: 3,
      SERIALIZABLE: 4,
      SNAPSHOT: 5,
    };
    switch (isolationLevel) {
      case 'read_committed':
        return levels.READ_COMMITTED ?? 2;
      case 'repeatable_read':
        return levels.REPEATABLE_READ ?? 3;
      case 'serializable':
        return levels.SERIALIZABLE ?? 4;
      case 'snapshot':
        return levels.SNAPSHOT ?? 5;
      default:
        return undefined;
    }
  }

  private isSnapshotDisabledError(err: any): boolean {
    if (!err) return false;
    const number = Number(err.number || err.originalError?.info?.number || 0);
    const msg = String(err.message || '').toLowerCase();
    return (
      number === 3952 ||
      msg.includes('allow_snapshot_isolation') ||
      msg.includes('snapshot isolation transaction failed')
    );
  }

  public async transaction<T>(
    fn: (txDriver: IDatabaseDriver) => Promise<T> | T,
    options?: TransactionOptions
  ): Promise<T> {
    this.checkOpen();
    await this.ensureConnected();

    if (this.tx) {
      // Nested transaction on existing transaction via SAVE TRANSACTION
      if (typeof this.tx.request === 'function') {
        const sp = `sp_${this.savepointDepth++}`;
        await this.tx.request().query(`SAVE TRANSACTION ${sp};`);
        try {
          return await fn(this);
        } catch (err) {
          try {
            await this.tx.request().query(`ROLLBACK TRANSACTION ${sp};`);
          } catch {}
          throw err;
        } finally {
          this.savepointDepth--;
        }
      }
      return await fn(this);
    }

    let mssqlModule: any = null;
    const createTx = () => {
      try {
        mssqlModule = loadDriverPackage('mssql');
        const Transaction = mssqlModule.Transaction || mssqlModule.default?.Transaction;
        return new Transaction(this.pool);
      } catch {
        if (typeof this.pool?.transaction === 'function') {
          return this.pool.transaction();
        }
        throw new Error(
          "SQL Server driver requires the 'mssql' package. Install it via 'npm install mssql' in your project root or globally via 'npm install -g mssql'."
        );
      }
    };

    let tx: any = createTx();
    const targetLevel = this.resolveMssqlIsolationLevel(mssqlModule, options?.isolationLevel);
    if (targetLevel !== undefined) {
      try {
        await tx.begin(targetLevel);
      } catch (err) {
        if (options?.isolationLevel === 'snapshot' && this.isSnapshotDisabledError(err)) {
          tx = createTx();
          const fallbackLevel = this.resolveMssqlIsolationLevel(mssqlModule, 'repeatable_read');
          await tx.begin(fallbackLevel);
        } else {
          throw err;
        }
      }
    } else {
      await tx.begin();
    }

    const txDriver = new MssqlDriver({
      transaction: tx,
      connectionPool: this.pool,
      replicaPools: this.replicaPools,
      schemaName: this.schemaName,
    });

    try {
      const result = await fn(txDriver);
      await tx.commit();
      return result;
    } catch (err) {
      try {
        await tx.rollback();
      } catch {}
      throw err;
    }
  }

  public async withSchema(schemaOrSlug: string): Promise<IDatabaseDriver> {
    this.checkOpen();
    await this.ensureConnected();
    let schemaName: string;
    if (schemaOrSlug === 'default' || schemaOrSlug === 'dbo') {
      schemaName = 'dbo';
    } else if (schemaOrSlug.startsWith('app_')) {
      schemaName = schemaOrSlug.replace(/[^a-zA-Z0-9_]/g, '_');
    } else {
      schemaName = `app_${schemaOrSlug.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    }

    if (schemaName !== 'dbo') {
      const req = this.pool.request();
      await req.query(`
        IF NOT EXISTS (SELECT * FROM sys.schemas WHERE name = '${schemaName}')
        EXEC('CREATE SCHEMA [${schemaName}]');
      `);
    }

    return new MssqlDriver({
      connectionPool: this.pool,
      replicaPools: this.replicaPools,
      schemaName,
      isSharedPool: true,
    });
  }

  public async ping(): Promise<boolean> {
    try {
      this.checkOpen();
      await this.ensureConnected();
      const req = this.pool.request();
      const res = await req.query('SELECT 1 AS ok');
      return Boolean(res?.recordset?.length);
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    if (this.open) {
      this.open = false;
      if (!this.isTransaction && !this.isSharedPool) {
        if (this.pool) {
          try {
            await this.pool.close();
          } catch {}
        }
        for (const rPool of this.replicaPools) {
          try {
            await rPool.close();
          } catch {}
        }
      }
    }
  }

  public isOpen(): boolean {
    return this.open;
  }

  public clone(): MssqlDriver {
    return new MssqlDriver(this.options);
  }

  private checkOpen(): void {
    if (!this.open) {
      throw new Error('Database is closed');
    }
  }
}
