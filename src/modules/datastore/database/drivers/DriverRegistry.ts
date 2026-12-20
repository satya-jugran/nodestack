import * as path from 'path';
import { getGlobalDefaultDataDir } from '../../../../kernel/config/ProjectConfig';
import { IDatabaseDriver } from './IDatabaseDriver';
import { NodeSqliteDriver } from './NodeSqliteDriver';
import { PostgresDriver } from './PostgresDriver';
import { MssqlDriver } from './MssqlDriver';

export interface DatabaseConfig {
  id?: string;
  provider: 'sqlite' | 'postgres' | 'mssql' | (string & {});
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean | Record<string, any>;
  ca?: string | Buffer | (string | Buffer)[];
  dataDir?: string;
  appsDir?: string;
  dbPath?: string;
  readReplicas?: string[];
  options?: Record<string, any>;
  pool?: {
    max?: number;
    min?: number;
    idleTimeoutMillis?: number;
    connectionTimeoutMillis?: number;
  };
}

export interface DriverRegistryOptions {
  dataDir?: string;
  appsDir?: string;
  dbPath?: string;
}

export type DriverFactory = (config: DatabaseConfig) => IDatabaseDriver | Promise<IDatabaseDriver>;

/**
 * Instance-scoped database driver registry (zero global mutable static state).
 * Each NodeStack host owns its own DriverRegistry instance configured with its isolated data paths.
 */
export class DriverRegistry {
  private readonly factories = new Map<string, DriverFactory>();
  private readonly defaultDataDir?: string;
  private readonly defaultAppsDir?: string;
  private readonly defaultDbPath?: string;

  constructor(options: DriverRegistryOptions = {}) {
    this.defaultDataDir = options.dataDir ? path.resolve(options.dataDir) : undefined;
    this.defaultAppsDir = options.appsDir
      ? path.resolve(options.appsDir)
      : this.defaultDataDir
        ? path.join(this.defaultDataDir, 'apps')
        : undefined;
    this.defaultDbPath = options.dbPath;
    this.registerBuiltInProviders();
  }

  public getDefaultSqlitePaths(): DriverRegistryOptions {
    return {
      dataDir: this.defaultDataDir,
      appsDir: this.defaultAppsDir,
      dbPath: this.defaultDbPath,
    };
  }

  public static isPathContained(targetPath: string, allowedDir: string): boolean {
    const resolvedTarget = path.resolve(targetPath);
    const resolvedAllowed = path.resolve(allowedDir);

    const isWindows = process.platform === 'win32';
    const targetNorm = isWindows ? resolvedTarget.toLowerCase() : resolvedTarget;
    const allowedNorm = isWindows ? resolvedAllowed.toLowerCase() : resolvedAllowed;

    if (targetNorm === allowedNorm) {
      return true;
    }

    const prefix = allowedNorm.endsWith(path.sep) ? allowedNorm : allowedNorm + path.sep;
    if (!targetNorm.startsWith(prefix)) {
      return false;
    }

    const rel = path.relative(resolvedAllowed, resolvedTarget);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  public static validateSqlitePath(filePath: string, dataDir?: string, appsDir?: string): string {
    if (!filePath || filePath === ':memory:') {
      return filePath || ':memory:';
    }

    const canonicalDataDir = path.resolve(
      dataDir || process.env.NODESTACK_DATA_DIR || getGlobalDefaultDataDir()
    );
    const canonicalAppsDir = path.resolve(appsDir || path.join(canonicalDataDir, 'apps'));

    const resolvedFilePath = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(canonicalDataDir, filePath);

    const targetDir = path.dirname(resolvedFilePath);

    const isWindows = process.platform === 'win32';
    const targetDirNorm = isWindows ? targetDir.toLowerCase() : targetDir;
    const dataDirNorm = isWindows ? canonicalDataDir.toLowerCase() : canonicalDataDir;
    const appsDirNorm = isWindows ? canonicalAppsDir.toLowerCase() : canonicalAppsDir;

    const dataPrefix = dataDirNorm.endsWith(path.sep) ? dataDirNorm : dataDirNorm + path.sep;
    const appsPrefix = appsDirNorm.endsWith(path.sep) ? appsDirNorm : appsDirNorm + path.sep;

    const startsWithData = targetDirNorm === dataDirNorm || targetDirNorm.startsWith(dataPrefix);
    const startsWithApps = targetDirNorm === appsDirNorm || targetDirNorm.startsWith(appsPrefix);

    const relData = path.relative(canonicalDataDir, targetDir);
    const relApps = path.relative(canonicalAppsDir, targetDir);
    const noTraversalData = !relData.startsWith('..') && !path.isAbsolute(relData);
    const noTraversalApps = !relApps.startsWith('..') && !path.isAbsolute(relApps);

    const isContained = (startsWithData && noTraversalData) || (startsWithApps && noTraversalApps);

    if (!isContained) {
      throw new Error(
        `SQLite database file path must be confined to the data directory or apps directory. Path '${filePath}' is outside allowed directories.`
      );
    }

    return resolvedFilePath;
  }

  public static validateConfig(config: DatabaseConfig): void {
    if (!config || typeof config !== 'object') {
      throw new Error('Database configuration must be a valid object');
    }
    const provider = (config.provider || 'sqlite').toLowerCase();
    if (provider === 'postgres') {
      const hasConnStr = Boolean(config.connectionString && config.connectionString.trim());
      const hasHostAndDb = Boolean(
        config.host && config.host.trim() && config.database && config.database.trim()
      );
      if (!hasConnStr && !hasHostAndDb) {
        throw new Error(
          "Invalid PostgreSQL configuration: either 'connectionString' or both 'host' and 'database' must be provided."
        );
      }
    } else if (provider === 'mssql') {
      const hasConnStr = Boolean(config.connectionString && config.connectionString.trim());
      const hasHostAndDb = Boolean(
        config.host && config.host.trim() && config.database && config.database.trim()
      );
      if (!hasConnStr && !hasHostAndDb) {
        throw new Error(
          "Invalid MSSQL configuration: either 'connectionString' or both 'host' and 'database' must be provided."
        );
      }
    } else if (provider === 'sqlite') {
      if (config.connectionString !== undefined && config.connectionString.trim() === '') {
        throw new Error("Invalid SQLite configuration: 'connectionString' cannot be an empty string.");
      }
      if (config.dbPath !== undefined && config.dbPath.trim() === '') {
        throw new Error("Invalid SQLite configuration: 'dbPath' cannot be an empty string.");
      }
    }
  }

  private registerBuiltInProviders(): void {
    this.register('sqlite', (config) => {
      const isExplicitMemory = config.dbPath === ':memory:' || config.connectionString === ':memory:';
      let filePath = config.connectionString;
      let appsDir = config.appsDir;
      let dataDir = config.dataDir;

      if (!isExplicitMemory) {
        if (config.dataDir) {
          if (
            this.defaultDataDir &&
            !DriverRegistry.isPathContained(config.dataDir, this.defaultDataDir)
          ) {
            throw new Error(
              `SQLite database dataDir must be confined to the configured data directory. Path '${config.dataDir}' is outside allowed directory.`
            );
          }
          dataDir = config.dataDir;
          appsDir = config.appsDir || path.join(dataDir, 'apps');
        } else if (this.defaultDataDir) {
          dataDir = this.defaultDataDir;
          appsDir = appsDir || this.defaultAppsDir || path.join(dataDir, 'apps');
        } else {
          dataDir = process.env.NODESTACK_DATA_DIR || getGlobalDefaultDataDir();
          appsDir = appsDir || path.join(dataDir, 'apps');
        }

        const canonicalDataDir = path.resolve(dataDir);
        const canonicalAppsDir = path.resolve(appsDir);

        if (!filePath) {
          if (config.dbPath) {
            filePath = config.dbPath;
          } else if (config.appsDir) {
            filePath = path.join(canonicalAppsDir, 'default', 'data.db');
          } else if (!config.dataDir && this.defaultDbPath) {
            filePath = this.defaultDbPath;
          } else {
            filePath = path.join(canonicalAppsDir, 'default', 'data.db');
          }
        }

        filePath = DriverRegistry.validateSqlitePath(filePath, canonicalDataDir, canonicalAppsDir);
        appsDir = canonicalAppsDir;
      } else {
        filePath = filePath || config.dbPath || ':memory:';
      }

      return new NodeSqliteDriver(filePath || ':memory:', { baseDir: appsDir });
    });

    this.register('postgres', (config) => {
      const ssl = config.ssl !== undefined ? config.ssl : config.options?.ssl;
      const ca = config.ca ?? config.options?.ca;
      if (config.connectionString) {
        return new PostgresDriver({
          connectionString: config.connectionString,
          ssl,
          ca,
          options: config.options,
          readReplicas: config.readReplicas,
          ...config.pool,
        });
      }
      return new PostgresDriver({
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        database: config.database,
        ssl,
        ca,
        options: config.options,
        readReplicas: config.readReplicas,
        ...config.pool,
      });
    });

    this.register('mssql', (config) => {
      const trustServerCert =
        config.options?.trustServerCertificate !== undefined
          ? Boolean(config.options.trustServerCertificate)
          : true;
      const encrypt =
        config.options?.encrypt !== undefined
          ? Boolean(config.options.encrypt)
          : typeof config.ssl === 'boolean'
            ? config.ssl
            : true;

      if (config.connectionString) {
        return new MssqlDriver({
          connectionString: config.connectionString,
          readReplicas: config.readReplicas,
          pool: config.pool,
          options: {
            encrypt,
            trustServerCertificate: trustServerCert,
            ...config.options,
          },
        });
      }
      return new MssqlDriver({
        server: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        database: config.database,
        options: {
          encrypt,
          trustServerCertificate: trustServerCert,
          ...config.options,
        },
        readReplicas: config.readReplicas,
        pool: config.pool,
      });
    });
  }

  public register(provider: string, factory: DriverFactory): void {
    this.factories.set(provider.toLowerCase(), factory);
  }

  public has(provider: string): boolean {
    return this.factories.has(provider.toLowerCase());
  }

  public listAvailableProviders(): string[] {
    return Array.from(this.factories.keys());
  }

  public validateSqlitePath(filePath: string, dataDir?: string, appsDir?: string): string {
    return DriverRegistry.validateSqlitePath(
      filePath,
      dataDir || this.defaultDataDir,
      appsDir || this.defaultAppsDir
    );
  }

  public async createDriver(config: DatabaseConfig): Promise<IDatabaseDriver> {
    DriverRegistry.validateConfig(config);
    const provider = (config.provider || 'sqlite').toLowerCase();
    if (provider === 'sqlite') {
      const isExplicitMemory = config.dbPath === ':memory:' || config.connectionString === ':memory:';
      if (!isExplicitMemory) {
        if (config.dataDir) {
          if (
            this.defaultDataDir &&
            !DriverRegistry.isPathContained(config.dataDir, this.defaultDataDir)
          ) {
            throw new Error(
              `SQLite database dataDir must be confined to the configured data directory. Path '${config.dataDir}' is outside allowed directory.`
            );
          }
          config.appsDir = config.appsDir || path.join(config.dataDir, 'apps');
          config.dbPath = config.dbPath || path.join(config.appsDir, 'default', 'data.db');
        } else {
          const defaultDataDir =
            this.defaultDataDir || process.env.NODESTACK_DATA_DIR || getGlobalDefaultDataDir();
          config.dataDir = defaultDataDir;
          config.appsDir =
            config.appsDir ||
            this.defaultAppsDir ||
            (config.dataDir ? path.join(config.dataDir, 'apps') : undefined);
          config.dbPath =
            config.dbPath ||
            (config.appsDir ? path.join(config.appsDir, 'default', 'data.db') : undefined) ||
            this.defaultDbPath;
        }

        const canonicalDataDir = path.resolve(config.dataDir);
        const canonicalAppsDir = path.resolve(config.appsDir || path.join(canonicalDataDir, 'apps'));

        config.dataDir = canonicalDataDir;
        config.appsDir = canonicalAppsDir;

        const rawPath =
          config.connectionString || config.dbPath || path.join(canonicalAppsDir, 'default', 'data.db');
        const validatedPath = DriverRegistry.validateSqlitePath(
          rawPath,
          canonicalDataDir,
          canonicalAppsDir
        );
        if (config.connectionString) {
          config.connectionString = validatedPath;
        }
        config.dbPath = validatedPath;
      }
    }

    const factory = this.factories.get(provider);
    if (!factory) {
      throw new Error(
        `Unsupported database provider '${config.provider}'. Available: ${this.listAvailableProviders().join(', ')}`
      );
    }
    return await factory(config);
  }
}
