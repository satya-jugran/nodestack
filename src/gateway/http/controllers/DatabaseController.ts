import * as path from 'path';
import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { DatabaseConfigService } from '../../../modules/datastore/database/config/DatabaseConfigService';
import { AppManager } from '../../../control-plane/tenants/AppManager';
import { DatabaseMigrationService, MigrationProgress } from '../../../modules/datastore/database/migration/DatabaseMigrationService';
import { DriverRegistry, DatabaseConfig } from '../../../modules/datastore/database/drivers/DriverRegistry';
import { DatabaseService } from '../../../modules/datastore/database/DatabaseService';
import { BackupJournalManager } from '../../../modules/backups/BackupJournalManager';
import { MaintenanceGate } from '../../../kernel/maintenance/MaintenanceGate';

export class DatabaseController extends BaseController {
  private activeMigrationProgress: MigrationProgress | null = null;
  private driverRegistry: DriverRegistry;

  constructor(
    private dbConfigService: DatabaseConfigService,
    private appManager: AppManager,
    private rootDb: DatabaseService,
    private maintenanceGate?: MaintenanceGate,
    driverRegistry?: DriverRegistry
  ) {
    super();
    this.driverRegistry =
      driverRegistry ||
      (typeof dbConfigService?.getDriverRegistry === 'function'
        ? dbConfigService.getDriverRegistry()
        : new DriverRegistry({
            dataDir: appManager?.config?.dataDir,
            appsDir: appManager?.config?.appsDir,
            dbPath: appManager?.config?.getAppDbPath?.('default'),
          }));
  }

  private resolveAppName(req: any): string {
    const fromBody = req.body?.appName || req.body?.app;
    const fromHeader = req.headers?.['x-nodestack-app'];
    const fromQuery = req.query?.app || req.query?.appName;
    const fromScope = this.getTenantApp(req)?.name;
    const resolved = (fromBody || fromHeader || fromQuery || fromScope || 'default').trim();
    return resolved || 'default';
  }

  public async getStatus(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const appName = this.resolveAppName(req);
      const scope = await this.appManager.get(appName);
      const driver = scope.db.getRootDriver();
      const status = await this.dbConfigService.getStatus(driver, appName);
      if (scope.db.isDatabaseLocked()) {
        status.connected = false;
        status.error = scope.db.getLockReason();
      }
      this.ok(reply, status);
    } catch (err: any) {
      this.error(reply, err.message || 'Failed to retrieve database status', 500);
    }
  }

  public async getMigrationProgress(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.ok(reply, this.activeMigrationProgress || { active: false, percent: 0, message: 'Idle' });
  }

  public async testConnection(
    req: FastifyRequest<{ Body: DatabaseConfig }>,
    reply: FastifyReply
  ): Promise<void> {
    try {
      if (!req.body || !req.body.provider) {
        this.error(reply, "Missing target database configuration or 'provider'", 400);
        return;
      }
      const result = await this.dbConfigService.testConnection(req.body);
      this.ok(reply, result);
    } catch (err: any) {
      this.error(reply, err.message || 'Connection test failed', 400);
    }
  }

  public async switchDatabase(
    req: FastifyRequest<{ Body: { config: DatabaseConfig; migrateData?: boolean; confirmText?: string; appName?: string; app?: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const { config, migrateData = false, confirmText, appName: bodyAppName, app: bodyApp } = req.body || {};
    if (!config || !config.provider) {
      this.error(reply, "Missing target database configuration or 'provider'", 400);
      return;
    }

    const appName = (bodyAppName || bodyApp || this.resolveAppName(req)).trim();

    // Mandatory user consent check when migrating data
    if (migrateData) {
      if (!confirmText || confirmText.trim().toLowerCase() !== 'migrate') {
        this.error(
          reply,
          "Confirmation required: Please type 'migrate' to confirm database migration and proceed.",
          400
        );
        return;
      }
    }

    if (config.provider === 'sqlite') {
      const defaults = this.driverRegistry.getDefaultSqlitePaths();
      const activeDataDir = this.appManager?.config?.dataDir || defaults.dataDir;
      const activeAppsDir = this.appManager?.config?.appsDir || defaults.appsDir;
      const activeDbPath = this.appManager?.config?.getAppDbPath(appName) || defaults.dbPath;

      config.dataDir = activeDataDir || config.dataDir;
      config.appsDir = activeAppsDir || config.appsDir;
      config.dbPath = config.dbPath || activeDbPath;

      const rawPath = config.connectionString || config.dbPath;
      if (rawPath && rawPath !== ':memory:' && activeDataDir) {
        try {
          DriverRegistry.validateSqlitePath(rawPath, activeDataDir, activeAppsDir);
        } catch (err: any) {
          this.error(reply, err.message, 400);
          return;
        }
      }
    }

    this.activeMigrationProgress = {
      phase: 'starting',
      percent: 1,
      message: `Initializing cutover to ${config.provider.toUpperCase()} for application '${appName}'...`,
    };

    let scope: any;
    try {
      if (typeof this.appManager.get === 'function') {
        scope = await this.appManager.get(appName);
      }
    } catch {
      // App scope may not exist in mock environments
    }

    const currentDriver = scope?.db ? scope.db.getRootDriver() : this.rootDb?.getRootDriver();
    if (currentDriver && currentDriver.dialect.name === 'sqlite' && config.provider === 'sqlite') {
      const currentPath = (currentDriver as any).getPath?.() || (currentDriver as any).filePath;
      const targetPath = config.dbPath;
      if (
        currentPath &&
        targetPath &&
        currentPath !== ':memory:' &&
        targetPath !== ':memory:' &&
        path.resolve(currentPath).toLowerCase() === path.resolve(targetPath).toLowerCase()
      ) {
        if (migrateData) {
          this.error(
            reply,
            `Application '${appName}' is already running on this SQLite database. Migration cannot target the active database.`,
            400
          );
          return;
        }
      }
    }

    const executeSwitch = async () => {
      // 1. Verify connection to target database
      this.activeMigrationProgress = {
        phase: 'starting',
        percent: 2,
        message: `Testing connection to ${config.provider.toUpperCase()}...`,
      };
      const testRes = await this.dbConfigService.testConnection(config);
      if (!testRes.ok) {
        throw new Error(`Target database connection test failed: ${testRes.error}`);
      }

      const oldDriver = scope?.db ? scope.db.getRootDriver() : this.rootDb.getRootDriver();
      const prevTimeline = !migrateData
        ? await BackupJournalManager.readTimelineParam(oldDriver)
        : 1;
      const newDriver = await this.driverRegistry.createDriver(config);

      let migrationSummary = null;
      try {
        // 2. Perform symmetric migration for this single app scope if requested
        if (migrateData) {
          const targetAppDriver = await newDriver.withSchema(appName);
          try {
            migrationSummary = await DatabaseMigrationService.migrateAppScope(
              oldDriver,
              targetAppDriver,
              (progress) => {
                this.activeMigrationProgress = { ...progress };
              },
              { appIndex: 0, totalApps: 1, appName }
            );
          } finally {
            if (targetAppDriver && targetAppDriver !== newDriver) {
              try {
                await targetAppDriver.close();
              } catch {}
            }
          }
        }

        this.activeMigrationProgress = {
          phase: 'verifying',
          percent: 96,
          message: `Hot-swapping active driver for application '${appName}'...`,
        };

        // 3. Hot-swap active driver for this application scope
        if (typeof this.appManager.switchAppDriver === 'function') {
          await this.appManager.switchAppDriver(appName, newDriver);
        } else if (typeof this.appManager.switchDriver === 'function') {
          await this.appManager.switchDriver(newDriver, appName);
        }

        // Unmigrated cutover forks backup timeline (tl + 1) so new DB deltas never collide with discarded DB's chain
        if (!migrateData) {
          const switchedScope =
            typeof this.appManager.get === 'function' ? await this.appManager.get(appName) : null;
          const activeTargetDriver = switchedScope?.db
            ? switchedScope.db.getRootDriver()
            : newDriver;
          if (activeTargetDriver?.dialect && typeof activeTargetDriver.transaction === 'function') {
            const existingTargetTimeline =
              await BackupJournalManager.readTimelineParam(activeTargetDriver);
            const nextTimeline = Math.max(prevTimeline, existingTargetTimeline) + 1;
            await BackupJournalManager.writeTimelineParam(activeTargetDriver, nextTimeline);
          }
        }

        this.activeMigrationProgress = {
          phase: 'verifying',
          percent: 98,
          message: 'Saving updated database engine configuration...',
        };

        // 4. Persist new encrypted config for appName in control plane SQLite (_db_configs) only after hot-swap succeeds
        await this.dbConfigService.saveConfig(config, true, appName);

        this.activeMigrationProgress = {
          phase: 'completed',
          percent: 100,
          message: `Application '${appName}' database switched successfully to ${config.provider.toUpperCase()}`,
        };

        return migrationSummary;
      } catch (err: any) {
        this.activeMigrationProgress = {
          phase: 'failed',
          percent: 0,
          message: err?.message || 'Database migration failed',
        };
        try {
          await newDriver.close();
        } catch {
          // ignore
        }
        throw err;
      }
    };

    try {
      let migrationSummary: any;
      if (this.maintenanceGate) {
        migrationSummary = await this.maintenanceGate.executeExclusive(executeSwitch);
      } else {
        migrationSummary = await executeSwitch();
      }

      // 5. Post-migration snapshot reset & baseline creation for this application (after exclusive gate released)
      if (scope?.snapshots) {
        try {
          await scope.snapshots.clearAllSnapshots();
          if (config.provider === 'sqlite') {
            await scope.snapshots.createSnapshot({
              name: 'Post-Migration Baseline',
              description: `Automatic baseline snapshot created after migrating '${appName}' to SQLite.`,
            });
          }
        } catch (snapErr: any) {
          console.warn(`[DatabaseController] Post-migration snapshot note for '${appName}': ${snapErr.message}`);
        }
      }

      this.ok(reply, {
        success: true,
        message: `Database switched successfully to ${config.provider} for application '${appName}'`,
        provider: config.provider,
        appName,
        migration: migrationSummary,
      });
    } catch (err: any) {
      if (this.activeMigrationProgress?.phase !== 'failed') {
        this.activeMigrationProgress = {
          phase: 'failed',
          percent: 0,
          message: err.message || 'Failed to switch database',
        };
      }
      this.error(reply, err.message || 'Failed to switch database', 500);
    }
  }
}
