import { AsyncLocalStorage } from 'node:async_hooks';
import { IDatabaseDriver, IPreparedStatement, RunResult, TransactionOptions } from './drivers/IDatabaseDriver';
import { NodeSqliteDriver } from './drivers/NodeSqliteDriver';
import { SystemMigrations } from './migrations/SystemMigrations';
import type { MigrationRunner } from './migrations/MigrationRunner';
import { ConfigService } from '../../../kernel/config/ConfigService';
import { ServiceUnavailableError } from '../../../kernel/errors/AppError';
import { ISqlDialect } from './dialects/ISqlDialect';

export class DatabaseService {
  private driver: IDatabaseDriver;
  private isLocked = false;
  private lockReason?: string;
  private txStorage = new AsyncLocalStorage<IDatabaseDriver>();
  private migrationRunner?: MigrationRunner;
  private migrationScopeKey = 'default';

  constructor(
    private config: ConfigService,
    customDriver?: IDatabaseDriver,
    private customDbPath?: string
  ) {
    if (customDriver) {
      this.driver = customDriver;
    } else {
      this.driver = new NodeSqliteDriver(this.customDbPath || config.dbPath);
    }
  }

  public setMigrationRunner(runner: MigrationRunner, scopeKey = 'default'): void {
    this.migrationRunner = runner;
    this.migrationScopeKey = scopeKey;
  }

  public async init(): Promise<void> {
    if (this.migrationRunner) {
      await this.migrationRunner.run(this.driver, this.migrationScopeKey);
      return;
    }
    return await SystemMigrations.run(this.driver);
  }

  public async initialize(driver?: IDatabaseDriver): Promise<void> {
    if (driver && this.driver && this.driver !== driver) {
      try {
        await this.driver.close();
      } catch {
        // ignore
      }
    }
    if (driver) {
      this.driver = driver;
    }

    try {
      if (this.driver.connect) {
        await this.driver.connect();
      }
      await this.init();
    } catch (err) {
      try {
        await this.driver.close();
      } catch {
        // ignore
      }
      throw err;
    }
  }

  public async switchDriver(newDriver: IDatabaseDriver): Promise<void> {
    await this.initialize(newDriver);
    this.unlock();
  }

  public get dialect(): ISqlDialect {
    return this.driver.dialect;
  }

  public getDriver(): IDatabaseDriver {
    return this.txStorage.getStore() || this.driver;
  }

  public getRootDriver(): IDatabaseDriver {
    return this.driver;
  }

  public getSchemaName(): string | undefined {
    const driver = this.getDriver();
    if (driver && typeof driver.getSchemaName === 'function') {
      return driver.getSchemaName();
    }
    return undefined;
  }

  public isOpen(): boolean {
    return this.driver.isOpen();
  }

  public lock(reason?: string): void {
    this.isLocked = true;
    this.lockReason = reason;
  }

  public unlock(): void {
    this.isLocked = false;
    this.lockReason = undefined;
  }

  public getLockReason(): string | undefined {
    return this.lockReason;
  }

  public isDatabaseLocked(): boolean {
    return this.isLocked;
  }

  private checkLocked(): void {
    if (this.isLocked) {
      throw new ServiceUnavailableError(
        this.lockReason || 'Database is temporarily locked for maintenance / demo reset.'
      );
    }
  }

  public async exec(sql: string): Promise<void> {
    this.checkLocked();
    return await this.getDriver().exec(sql);
  }

  public prepare(sql: string): IPreparedStatement {
    this.checkLocked();
    return this.getDriver().prepare(sql);
  }

  public async all<T = any>(sql: string, ...params: any[]): Promise<T[]> {
    this.checkLocked();
    return await this.prepare(sql).all<T>(...params);
  }

  public async get<T = any>(sql: string, ...params: any[]): Promise<T | undefined> {
    this.checkLocked();
    return await this.prepare(sql).get<T>(...params);
  }

  public async run(sql: string, ...params: any[]): Promise<RunResult> {
    this.checkLocked();
    return await this.prepare(sql).run(...params);
  }

  public async transaction<T>(
    fn: (txDriver: IDatabaseDriver) => Promise<T> | T,
    options?: TransactionOptions
  ): Promise<T> {
    this.checkLocked();
    const runWithTx = (txDriver: IDatabaseDriver) => {
      return this.txStorage.run(txDriver, () => fn(txDriver));
    };

    return await this.getDriver().transaction(runWithTx as any, options);
  }

  public async withPrimary<T>(fn: () => Promise<T> | T): Promise<T> {
    this.checkLocked();
    const driver = this.getDriver();
    if (driver && typeof driver.withPrimary === 'function') {
      return await driver.withPrimary(fn);
    }
    return await fn();
  }

  public async checkpoint(): Promise<void> {
    try {
      if (this.driver.dialect.name === 'sqlite') {
        await this.driver.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch {
      // ignore
    }
  }

  public async reconnect(customDriver?: IDatabaseDriver): Promise<void> {
    if (customDriver) {
      try {
        await this.driver.close();
      } catch {}
      this.driver = customDriver;
      return;
    }

    if (this.driver.dialect?.name && this.driver.dialect.name !== 'sqlite') {
      if (this.driver.isOpen()) {
        try {
          if (typeof (this.driver as any).ping === 'function') {
            const isHealthy = await this.driver.ping();
            if (isHealthy) {
              return;
            }
          } else {
            return;
          }
        } catch {
          // ping failed, attempt recreation below
        }
      }

      if (typeof (this.driver as any).clone === 'function') {
        const oldDriver = this.driver;
        try {
          await oldDriver.close();
        } catch {}
        this.driver = (oldDriver as any).clone();
        return;
      }

      // Preserve existing non-sqlite driver if it cannot be cloned
      return;
    }

    const oldDriver = this.driver;
    try {
      await oldDriver.close();
    } catch {}

    if (typeof (oldDriver as any).clone === 'function') {
      this.driver = (oldDriver as any).clone();
    } else {
      this.driver = new NodeSqliteDriver(this.customDbPath || this.config.dbPath);
    }
  }

  public async close(): Promise<void> {
    await this.driver.close();
  }

  public async dispose(): Promise<void> {
    if (this.driver.isOpen()) {
      await this.checkpoint();
      await this.close();
    }
  }
}
