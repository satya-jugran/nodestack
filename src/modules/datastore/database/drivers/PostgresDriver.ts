import * as fs from 'fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { IDatabaseDriver, IPreparedStatement, RunResult, TransactionOptions } from './IDatabaseDriver';
import { ISqlDialect } from '../dialects/ISqlDialect';
import { PostgresDialect, rewritePlaceholdersToNumbered } from '../dialects/PostgresDialect';
import { loadDriverPackage } from './DriverPackageLoader';

export interface PostgresSslOptions {
  rejectUnauthorized?: boolean;
  ca?: string | Buffer | (string | Buffer)[];
  key?: string | Buffer | (string | Buffer)[];
  cert?: string | Buffer | (string | Buffer)[];
  [key: string]: any;
}

export interface PostgresDriverOptions {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean | PostgresSslOptions | any;
  ca?: string | Buffer | (string | Buffer)[];
  key?: string | Buffer | (string | Buffer)[];
  cert?: string | Buffer | (string | Buffer)[];
  options?: any;
  max?: number;
  min?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  schemaName?: string;
  client?: any;
  pool?: any;
  readReplicas?: string[];
  replicaPools?: any[];
  isSharedPool?: boolean;
}

export class PostgresDriver implements IDatabaseDriver {
  public readonly dialect: ISqlDialect = new PostgresDialect();
  private pool: any;
  private replicaPools: any[] = [];
  private replicaHealth = new Map<any, number>(); // pool -> last failure timestamp
  private replicaIndex = 0;
  private client: any;
  private schemaName: string;
  private open = true;
  private isTransactionClient = false;
  private isSharedPool = false;
  private savepointDepth = 0;
  private primaryStorage = new AsyncLocalStorage<boolean>();
  private options: string | PostgresDriverOptions;
  private sslConfig?: PostgresSslOptions;

  public static stripSslParams(uri: string): string {
    try {
      const u = new URL(uri);
      u.searchParams.delete('ssl');
      u.searchParams.delete('sslmode');
      return u.toString();
    } catch {
      return uri.replace(/([?&])(ssl|sslmode)=[^&#]*/gi, '').replace(/[?&]&+/g, '?').replace(/\?$/, '');
    }
  }

  private static loadCertString(val: string): string {
    const trimmed = val.trim();
    if (trimmed.includes('-----BEGIN') || trimmed.includes('\n')) {
      return val;
    }
    try {
      if (fs.existsSync(val)) {
        const stat = fs.statSync(val);
        if (stat.isFile()) {
          return fs.readFileSync(val, 'utf8');
        }
      }
    } catch {
      // Fallback to val
    }
    return val;
  }

  private static resolveCertData(
    certOrPath: string | Buffer | (string | Buffer)[] | undefined
  ): string | Buffer | (string | Buffer)[] | undefined {
    if (!certOrPath) return undefined;
    if (Buffer.isBuffer(certOrPath)) return certOrPath;
    if (Array.isArray(certOrPath)) {
      return certOrPath.map((item) => {
        if (typeof item === 'string') {
          return PostgresDriver.loadCertString(item);
        }
        return item;
      });
    }
    if (typeof certOrPath === 'string') {
      return PostgresDriver.loadCertString(certOrPath);
    }
    return certOrPath;
  }

  public static resolveSslConfig(
    options?: string | PostgresDriverOptions | boolean
  ): PostgresSslOptions | undefined {
    if (!options) return undefined;

    if (typeof options === 'boolean') {
      return options ? { rejectUnauthorized: true } : undefined;
    }

    if (typeof options === 'string') {
      try {
        const { parse } = loadDriverPackage('pg-connection-string');
        const parsed = parse(options);
        if (parsed.ssl === false || parsed.sslmode === 'disable') {
          return undefined;
        }
        if (parsed.ssl) {
          if (typeof parsed.ssl === 'object' && parsed.ssl !== null) {
            return {
              ...parsed.ssl,
              rejectUnauthorized: parsed.ssl.rejectUnauthorized !== undefined
                ? Boolean(parsed.ssl.rejectUnauthorized)
                : true,
            };
          }
          return { rejectUnauthorized: true };
        }
        if (parsed.sslmode && parsed.sslmode !== 'disable') {
          const rejectUnauthorized = parsed.sslmode === 'no-verify' ? false : true;
          return { rejectUnauthorized };
        }
      } catch {
        if (/([?&])ssl=(true|1)\b/i.test(options) || /([?&])sslmode=(require|verify-ca|verify-full)\b/i.test(options)) {
          return { rejectUnauthorized: true };
        }
        if (/([?&])sslmode=no-verify\b/i.test(options)) {
          return { rejectUnauthorized: false };
        }
      }
      return undefined;
    }

    const rawSsl = options.ssl !== undefined ? options.ssl : options.options?.ssl;
    const rawCa = options.ca ?? options.ssl?.ca ?? options.options?.ca ?? (options as any).caCert ?? (options as any).sslCa;
    const rawKey = options.key ?? options.ssl?.key ?? options.options?.key;
    const rawCert = options.cert ?? options.ssl?.cert ?? options.options?.cert;

    if (rawSsl === false || rawSsl === 'false' || rawSsl === '0') {
      return undefined;
    }

    let connSsl: PostgresSslOptions | undefined;
    if (options.connectionString) {
      connSsl = PostgresDriver.resolveSslConfig(options.connectionString);
    }

    const isSslEnabled = Boolean(
      rawSsl ||
      rawCa ||
      rawCert ||
      rawKey ||
      connSsl
    );

    if (!isSslEnabled) {
      return undefined;
    }

    const sslConfig: PostgresSslOptions = {};

    if (connSsl && typeof connSsl === 'object') {
      Object.assign(sslConfig, connSsl);
    }

    if (rawSsl && typeof rawSsl === 'object') {
      Object.assign(sslConfig, rawSsl);
    }

    // Default rejectUnauthorized to true unless explicitly overridden
    if (sslConfig.rejectUnauthorized !== undefined) {
      sslConfig.rejectUnauthorized = Boolean(sslConfig.rejectUnauthorized);
    } else if (options.options?.rejectUnauthorized !== undefined) {
      sslConfig.rejectUnauthorized = Boolean(options.options.rejectUnauthorized);
    } else {
      sslConfig.rejectUnauthorized = true;
    }

    const resolvedCa = PostgresDriver.resolveCertData(rawCa);
    if (resolvedCa !== undefined) {
      sslConfig.ca = resolvedCa;
    }

    const resolvedKey = PostgresDriver.resolveCertData(rawKey);
    if (resolvedKey !== undefined) {
      sslConfig.key = resolvedKey;
    }

    const resolvedCert = PostgresDriver.resolveCertData(rawCert);
    if (resolvedCert !== undefined) {
      sslConfig.cert = resolvedCert;
    }

    return sslConfig;
  }

  constructor(options: string | PostgresDriverOptions) {
    this.options = options;
    let pgModule: any;
    try {
      pgModule = loadDriverPackage('pg');
    } catch {
      if (!options || typeof options !== 'object' || (!options.pool && !options.client)) {
        throw new Error(
          "PostgreSQL driver requires the 'pg' package. Install it via 'npm install pg' in your project root or globally via 'npm install -g pg'."
        );
      }
    }

    const Pool = pgModule ? (pgModule.Pool || pgModule.default?.Pool) : null;

    if (typeof options === 'string') {
      const resolvedSsl = PostgresDriver.resolveSslConfig(options);
      this.sslConfig = resolvedSsl;
      const connStr = resolvedSsl ? PostgresDriver.stripSslParams(options) : options;
      this.pool = new Pool({
        connectionString: connStr,
        ...(resolvedSsl ? { ssl: resolvedSsl } : {}),
      });
      this.schemaName = 'public';
    } else {
      const resolvedSsl = PostgresDriver.resolveSslConfig(options);
      this.sslConfig = resolvedSsl;

      if (options.isSharedPool || options.pool) {
        this.isSharedPool = true;
      }
      this.schemaName = options.schemaName || 'public';
      if (options.replicaPools) {
        this.replicaPools = options.replicaPools;
      } else if (Array.isArray(options.readReplicas)) {
        for (const uri of options.readReplicas) {
          if (uri && uri.trim()) {
            try {
              const replicaSsl = resolvedSsl ?? PostgresDriver.resolveSslConfig(uri.trim());
              const replicaUri = replicaSsl ? PostgresDriver.stripSslParams(uri.trim()) : uri.trim();
              const rPool = new Pool({
                connectionString: replicaUri,
                ...(replicaSsl ? { ssl: replicaSsl } : {}),
                max: options.max ?? 10,
                min: options.min ?? 1,
                idleTimeoutMillis: options.idleTimeoutMillis ?? 30000,
                connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
              });
              this.replicaPools.push(rPool);
            } catch (e) {
              console.warn('Failed to initialize PostgreSQL replica pool:', uri, e);
            }
          }
        }
      }

      if (options.client) {
        this.client = options.client;
        this.pool = options.pool;
        this.isTransactionClient = true;
      } else if (options.pool) {
        this.pool = options.pool;
      } else if (options.connectionString) {
        const connStr = resolvedSsl
          ? PostgresDriver.stripSslParams(options.connectionString)
          : options.connectionString;
        this.pool = new Pool({
          connectionString: connStr,
          ...(resolvedSsl ? { ssl: resolvedSsl } : {}),
          max: options.max ?? 20,
          min: options.min ?? 2,
          idleTimeoutMillis: options.idleTimeoutMillis ?? 30000,
          connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
        });
      } else {
        this.pool = new Pool({
          host: options.host || 'localhost',
          port: options.port || 5432,
          user: options.user,
          password: options.password,
          database: options.database,
          ...(resolvedSsl ? { ssl: resolvedSsl } : {}),
          max: options.max ?? 20,
          min: options.min ?? 2,
          idleTimeoutMillis: options.idleTimeoutMillis ?? 30000,
          connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
        });
      }
    }
  }

  public getSslConfig(): PostgresSslOptions | undefined {
    return this.sslConfig;
  }

  public getPool(): any {
    return this.pool;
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
    // Reject queries that contain mutating keywords anywhere
    if (/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE)\b/i.test(trimmed)) {
      return false;
    }
    // Reject row locking clauses (SELECT ... FOR UPDATE)
    if (/\bFOR\s+(UPDATE|SHARE|KEY\s+SHARE|NO\s+KEY\s+UPDATE)\b/i.test(trimmed)) {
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
      /\b(information_schema|pg_catalog|pg_class|pg_namespace|pg_views|pg_tables|_collections|_migrations)\b/i.test(sql) ||
      /\bcurrent_schema\s*\(/i.test(sql) ||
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
      code === '57P01' || // admin_shutdown
      code === '57P02' || // crash_shutdown
      code === '57P03' || // cannot_connect_now
      code === '08000' || // connection_exception
      code === '08003' || // connection_does_not_exist
      code === '08006' || // connection_failure
      msg.includes('connection terminated') ||
      msg.includes('connection closed') ||
      msg.includes('connection refused') ||
      msg.includes('connection dropped') ||
      msg.includes('connection reset') ||
      msg.includes('timeout') ||
      msg.includes('socket closed') ||
      msg.includes('network')
    );
  }

  private getReadPool(): any {
    if (this.client || this.primaryStorage.getStore()) {
      return this.client || this.pool;
    }
    if (this.replicaPools.length > 0) {
      const now = Date.now();
      // Filter out pools that failed within the last 30s (circuit breaker)
      const healthyPools = this.replicaPools.filter(
        (p) => now - (this.replicaHealth.get(p) || 0) > 30000
      );
      const poolsToUse = healthyPools.length > 0 ? healthyPools : this.replicaPools;
      const idx = Math.abs(this.replicaIndex++) % poolsToUse.length;
      return poolsToUse[idx];
    }
    return this.pool;
  }

  private async withClient<T>(
    poolOrClient: any,
    fn: (conn: any) => Promise<T>
  ): Promise<T> {
    if (this.client) {
      return await fn(this.client);
    }
    // If poolOrClient is mock or client without connect()
    if (!poolOrClient || typeof poolOrClient.connect !== 'function') {
      return await fn(poolOrClient);
    }

    const conn = await poolOrClient.connect();
    const targetSchema = this.schemaName ? `"${this.schemaName}", public` : 'public';
    try {
      await conn.query(`SET search_path TO ${targetSchema}`);
      return await fn(conn);
    } finally {
      try {
        await conn.query('DISCARD TEMP; SET search_path TO public;');
      } catch {}
      conn.release();
    }
  }

  public getSchemaName(): string {
    return this.schemaName;
  }

  public async exec(sql: string): Promise<void> {
    this.checkOpen();
    const finalSql = rewritePlaceholdersToNumbered(sql, (idx) => `$${idx}`, { rewritePlaceholders: false });
    await this.withClient(this.client || this.pool, async (conn) => {
      await conn.query(finalSql);
    });
  }

  private sanitizeParams(rawParams: any[]): any[] {
    let flatParams = rawParams;
    if (rawParams.length === 1 && Array.isArray(rawParams[0])) {
      flatParams = rawParams[0];
    }

    return flatParams.map((p) => {
      if (p === undefined) return null;
      if (p !== null && typeof p === 'object' && !(p instanceof Buffer) && !(p instanceof Uint8Array) && !(p instanceof Date)) {
        return JSON.stringify(p);
      }
      return p;
    });
  }

  public prepare(sql: string): IPreparedStatement {
    this.checkOpen();
    const rewrittenSql = this.dialect.rewritePlaceholders(sql);
    const canRouteReplica = this.shouldRouteToReplica(rewrittenSql);

    return {
      all: async <T = any>(...params: any[]): Promise<T[]> => {
        this.checkOpen();
        const cleanedParams = this.sanitizeParams(params);
        const forcePrimary = Boolean(this.client || this.primaryStorage.getStore());
        const targetPool = (canRouteReplica && !forcePrimary && this.replicaPools.length > 0)
          ? this.getReadPool()
          : (this.client || this.pool);

        try {
          return await this.withClient(targetPool, async (conn) => {
            const res = await conn.query(rewrittenSql, cleanedParams);
            return (res.rows || []).map((r: any) => ({ ...r }));
          });
        } catch (err) {
          // If query failed on replica pool due to connection/network drop, fallback to primary pool
          if (targetPool !== this.pool && !this.client && this.isConnectionError(err)) {
            this.replicaHealth.set(targetPool, Date.now());
            return await this.withClient(this.pool, async (conn) => {
              const res = await conn.query(rewrittenSql, cleanedParams);
              return (res.rows || []).map((r: any) => ({ ...r }));
            });
          }
          throw err;
        }
      },
      get: async <T = any>(...params: any[]): Promise<T | undefined> => {
        this.checkOpen();
        const cleanedParams = this.sanitizeParams(params);
        const forcePrimary = Boolean(this.client || this.primaryStorage.getStore());
        const targetPool = (canRouteReplica && !forcePrimary && this.replicaPools.length > 0)
          ? this.getReadPool()
          : (this.client || this.pool);

        try {
          return await this.withClient(targetPool, async (conn) => {
            const res = await conn.query(rewrittenSql, cleanedParams);
            return res.rows && res.rows.length > 0 ? { ...res.rows[0] } : undefined;
          });
        } catch (err) {
          // If query failed on replica pool due to connection/network drop, fallback to primary pool
          if (targetPool !== this.pool && !this.client && this.isConnectionError(err)) {
            this.replicaHealth.set(targetPool, Date.now());
            return await this.withClient(this.pool, async (conn) => {
              const res = await conn.query(rewrittenSql, cleanedParams);
              return res.rows && res.rows.length > 0 ? { ...res.rows[0] } : undefined;
            });
          }
          throw err;
        }
      },
      run: async (...params: any[]): Promise<RunResult> => {
        this.checkOpen();
        const cleanedParams = this.sanitizeParams(params);
        const client = this.client || this.pool;

        return await this.withClient(client, async (conn) => {
          const res = await conn.query(rewrittenSql, cleanedParams);
          return {
            changes: res.rowCount ?? 0,
            lastInsertRowid: res.rows?.[0]?.id ?? 0,
          };
        });
      },
    };
  }

  private buildBeginSql(options?: TransactionOptions): string {
    if (!options?.isolationLevel && !options?.readOnly) {
      return 'BEGIN;';
    }
    const parts: string[] = ['BEGIN TRANSACTION'];
    if (options.isolationLevel) {
      const levelMap: Record<NonNullable<TransactionOptions['isolationLevel']>, string> = {
        read_committed: 'READ COMMITTED',
        repeatable_read: 'REPEATABLE READ',
        serializable: 'SERIALIZABLE',
        snapshot: 'REPEATABLE READ',
      };
      parts.push(`ISOLATION LEVEL ${levelMap[options.isolationLevel]}`);
    }
    if (options.readOnly) {
      parts.push('READ ONLY');
    }
    return `${parts.join(' ')};`;
  }

  private isReplicaRecoveryConflict(err: any): boolean {
    if (!err) return false;
    const code = String(err.code || '');
    const msg = String(err.message || '').toLowerCase();
    return (
      code === '40001' ||
      msg.includes('conflict with recovery') ||
      msg.includes('canceling statement due to conflict')
    );
  }

  private async runTransactionOnPool<T>(
    targetPool: any,
    fn: (txDriver: IDatabaseDriver) => Promise<T> | T,
    options?: TransactionOptions
  ): Promise<T> {
    const client = await targetPool.connect();
    const txDriver = new PostgresDriver({
      client,
      pool: targetPool,
      schemaName: this.schemaName,
      ssl: this.sslConfig,
    });

    try {
      await client.query(this.buildBeginSql(options));
      const targetSchema = this.schemaName ? `"${this.schemaName}", public` : 'public';
      await client.query(`SET LOCAL search_path TO ${targetSchema};`);
      const result = await fn(txDriver);
      await client.query('COMMIT;');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK;');
      } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  public async transaction<T>(
    fn: (txDriver: IDatabaseDriver) => Promise<T> | T,
    options?: TransactionOptions
  ): Promise<T> {
    this.checkOpen();

    if (this.client) {
      // Nested transaction on existing client via SAVEPOINT
      const sp = `sp_${this.savepointDepth++}`;
      await this.client.query(`SAVEPOINT ${sp};`);
      try {
        const result = await fn(this);
        await this.client.query(`RELEASE SAVEPOINT ${sp};`);
        return result;
      } catch (err) {
        try {
          await this.client.query(`ROLLBACK TO SAVEPOINT ${sp};`);
          await this.client.query(`RELEASE SAVEPOINT ${sp};`);
        } catch {}
        throw err;
      } finally {
        this.savepointDepth--;
      }
    }

    const useReplica =
      Boolean(options?.preferReplica) &&
      this.replicaPools.length > 0 &&
      !this.primaryStorage.getStore();

    if (useReplica) {
      const replicaPool = this.getReadPool();
      if (replicaPool && replicaPool !== this.pool) {
        try {
          return await this.runTransactionOnPool(replicaPool, fn, {
            ...options,
            readOnly: true,
          });
        } catch (err) {
          if (this.isConnectionError(err) || this.isReplicaRecoveryConflict(err)) {
            if (this.isConnectionError(err)) {
              this.replicaHealth.set(replicaPool, Date.now());
            }
            return await this.runTransactionOnPool(this.pool, fn, options);
          }
          throw err;
        }
      }
    }

    return await this.runTransactionOnPool(this.pool, fn, options);
  }

  public async withSchema(schemaOrSlug: string): Promise<IDatabaseDriver> {
    this.checkOpen();
    let schemaName: string;
    if (schemaOrSlug === 'default' || schemaOrSlug === 'public') {
      schemaName = 'public';
    } else if (schemaOrSlug.startsWith('app_')) {
      schemaName = schemaOrSlug.replace(/[^a-zA-Z0-9_]/g, '_');
    } else {
      schemaName = `app_${schemaOrSlug.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    }

    if (schemaName !== 'public') {
      await this.pool.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
    }

    return new PostgresDriver({
      pool: this.pool,
      replicaPools: this.replicaPools,
      schemaName,
      isSharedPool: true,
      ssl: this.sslConfig,
    });
  }

  public async ping(): Promise<boolean> {
    try {
      this.checkOpen();
      const res = await this.pool.query('SELECT 1 AS ok');
      return Boolean(res?.rows?.length);
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    if (this.open) {
      this.open = false;
      if (!this.isTransactionClient && !this.isSharedPool) {
        if (this.pool) {
          try {
            await this.pool.end();
          } catch {}
        }
        for (const rPool of this.replicaPools) {
          try {
            await rPool.end();
          } catch {}
        }
      }
    }
  }

  public isOpen(): boolean {
    return this.open;
  }

  public clone(): PostgresDriver {
    return new PostgresDriver(this.options);
  }

  private checkOpen(): void {
    if (!this.open) {
      throw new Error('Database is closed');
    }
  }
}
