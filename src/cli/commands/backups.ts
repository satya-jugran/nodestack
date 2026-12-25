import { Command } from 'commander';
import chalk from 'chalk';
import { NodeStack } from '../../bootstrap/NodeStack';
import { TOKENS } from '../../kernel/di/Tokens';
import { resolveCliContext } from '../context';
import {
  BackupService,
  type BackupTargetName,
  type BackupTenantRuntimeAdapter,
  type ErasureRule,
} from '../../modules/backups';
import { ConfigService } from '../../kernel/config/ConfigService';
import { AppRegistry } from '../../control-plane/tenants/AppRegistry';
import { DatabaseConfigService } from '../../modules/datastore/database/config/DatabaseConfigService';
import { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import { DriverRegistry } from '../../modules/datastore/database/drivers/DriverRegistry';
import type { IDatabaseDriver } from '../../modules/datastore/database/drivers/IDatabaseDriver';
import { NodeSqliteDriver } from '../../modules/datastore/database/drivers/NodeSqliteDriver';
import { FtsService } from '../../modules/datastore/records/FtsService';
import { LocalFsStorageDriver } from '../../modules/storage/drivers/LocalFsStorageDriver';

/**
 * CLI command suite for `nodestack backups <create|list|inspect|restore|test-s3>`.
 */
export class BackupsCliCommand {
  /**
   * Resolves the active database driver (PostgreSQL, MSSQL, or SQLite) and FTS service
   * for a tenant during standalone CLI restore using `system._db_configs`.
   */
  public static createRestoreTenantAdapterResolver(params: {
    readonly config: ConfigService;
    readonly systemDriver: IDatabaseDriver;
    readonly openedDrivers: IDatabaseDriver[];
    readonly driverRegistry?: DriverRegistry;
  }): (slug: string) => Promise<BackupTenantRuntimeAdapter> {
    const dbConfigService = new DatabaseConfigService(params.config, params.systemDriver);
    const driverRegistry =
      params.driverRegistry ||
      new DriverRegistry({
        dataDir: params.config.dataDir,
        appsDir: params.config.appsDir,
        dbPath: params.config.dbPath,
      });
    let dbConfigInitDone = false;

    return async (slug: string): Promise<BackupTenantRuntimeAdapter> => {
      if (!dbConfigInitDone) {
        await dbConfigService.init();
        dbConfigInitDone = true;
      }

      const cleanSlug = (slug || 'default').trim();
      let driver: IDatabaseDriver;
      const activeCfg = await dbConfigService.getActiveConfig(cleanSlug);
      if (activeCfg && activeCfg.provider !== 'sqlite') {
        const rootDriver = await driverRegistry.createDriver(activeCfg);
        params.openedDrivers.push(rootDriver);
        driver =
          typeof rootDriver.withSchema === 'function'
            ? await rootDriver.withSchema(cleanSlug)
            : rootDriver;
        if (driver !== rootDriver) {
          params.openedDrivers.push(driver);
        }
      } else {
        driver = new NodeSqliteDriver(params.config.getAppDbPath(cleanSlug));
        params.openedDrivers.push(driver);
      }

      const dbService = new DatabaseService(params.config, driver);
      const ftsService = new FtsService(dbService);

      return {
        slug: cleanSlug,
        driver,
        objectStorage: new LocalFsStorageDriver(params.config.getAppStorageDir(cleanSlug)),
        ftsService,
      };
    };
  }

  private static parseTargets(raw?: string): BackupTargetName[] | undefined {
    if (!raw) return undefined;
    const targets = raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s): s is BackupTargetName => s === 'local' || s === 's3');
    return targets.length > 0 ? Array.from(new Set(targets)) : undefined;
  }

  public static register(program: Command): void {
    const backups = program
      .command('backups')
      .description('Unified incremental-forever backup, restore, inspection, and S3 diagnostics');

    backups
      .command('create')
      .description('Create a tenant or full-host backup (Local and/or S3)')
      .option('--scope <scope>', 'Backup scope: tenant | host', 'tenant')
      .option('--tenant <slug>', 'Target tenant slug (for tenant scope)')
      .option('-a, --app <slug>', 'Alias for --tenant')
      .option('--targets <targets>', 'Comma-separated targets: local,s3')
      .option('--pin', 'Pin snapshot to exempt from automated retention pruning')
      .option('--label <label>', 'Optional human-readable label')
      .option('--no-files', 'Exclude uploaded tenant files from this backup')
      .option('--include-ephemeral', 'Include ephemeral telemetry/queue/flow tables')
      .option('--full', 'Force a full base snapshot instead of an incremental delta')
      .action(async (options, cmd: Command) => {
        const ctx = resolveCliContext(cmd);
        const app = await NodeStack.create({ dataDir: ctx.dataDir });
        try {
          const service = app.container.get<BackupService>(TOKENS.BackupService);
          const scope = options.scope === 'host' ? 'host' : 'tenant';
          const tenant = (options.tenant || options.app || ctx.app || 'default').trim() || 'default';
          const res = await service.createBackup({
            scope,
            tenant: scope === 'tenant' ? tenant : undefined,
            targets: BackupsCliCommand.parseTargets(options.targets),
            pin: Boolean(options.pin),
            label: options.label,
            includeFiles: options.files !== false,
            includeEphemeralTables: Boolean(options.includeEphemeral),
            forceFull: Boolean(options.full),
          });
          console.log(
            chalk.green(
              `\n✓ Backup '${res.id}' (${res.scope}) completed with status '${res.status}' in ${res.durationMs}ms\n`
            )
          );
          for (const t of res.targets) {
            console.log(
              t.ok
                ? chalk.cyan(`  • Target ${t.target}: OK`)
                : chalk.red(`  • Target ${t.target}: FAILED (${t.error})`)
            );
          }
          console.log('');
          if (res.status === 'failed') {
            process.exit(1);
          }
        } catch (err: any) {
          console.error(chalk.red(`\n✗ Backup create failed: ${err?.message || err}\n`));
          process.exit(1);
        } finally {
          await app.close();
        }
      });

    backups
      .command('list')
      .description('List available backups from local and/or S3 targets')
      .option('--source <source>', 'Source target: local | s3 | all', 'all')
      .option('--scope <scope>', 'Filter scope: tenant | host | system')
      .option('--tenant <slug>', 'Filter by tenant slug')
      .option('-a, --app <slug>', 'Alias for --tenant')
      .action(async (options, cmd: Command) => {
        const ctx = resolveCliContext(cmd);
        const config = new ConfigService({ dataDir: ctx.dataDir });
        const service = new BackupService({ config });
        try {
          const items = await service.listBackups({
            source: options.source,
            scope: options.scope,
            tenant: options.tenant || options.app,
          });
          if (items.length === 0) {
            console.log(chalk.yellow('\nℹ No backups found.\n'));
            return;
          }
          console.log(chalk.bold.cyan(`\n  Backups (${items.length}):\n`));
          for (const item of items) {
            const scopeLabel = item.tenant ? `tenant:${item.tenant}` : item.scope;
            const pinBadge = item.pinned ? chalk.magenta(' [pinned]') : '';
            console.log(
              `  • ${chalk.bold.white(item.id)} (${chalk.cyan(scopeLabel)} | ${item.source})${pinBadge}`
            );
            console.log(
              `    Created: ${chalk.gray(item.createdAt)}${item.timeline ? ` | Timeline: tl${item.timeline}` : ''}${item.totalRecords !== undefined ? ` | Records: ${item.totalRecords}` : ''}${item.totalFiles !== undefined ? ` | Files: ${item.totalFiles}` : ''}`
            );
          }
          console.log('');
        } catch (err: any) {
          console.error(chalk.red(`\n✗ Backup list failed: ${err?.message || err}\n`));
          process.exit(1);
        }
      });

    backups
      .command('inspect <backupId>')
      .description('Inspect manifest metadata and decoded .nsb.zst frames')
      .option('--source <source>', 'Source target: local | s3', 'local')
      .option('--scope <scope>', 'Backup scope: tenant | host | system')
      .option('--tenant <slug>', 'Tenant slug')
      .option('-a, --app <slug>', 'Alias for --tenant')
      .option('--limit <count>', 'Max decoded wire frames to display', '50')
      .action(async (backupId: string, options, cmd: Command) => {
        const ctx = resolveCliContext(cmd);
        const config = new ConfigService({ dataDir: ctx.dataDir });
        const service = new BackupService({ config });
        try {
          const result = await service.inspectBackup(backupId, {
            source: options.source === 's3' ? 's3' : 'local',
            scope: options.scope,
            tenant: options.tenant || options.app,
            limit: Number.parseInt(options.limit, 10) || 50,
          });
          console.log(JSON.stringify(result, null, 2));
        } catch (err: any) {
          console.error(chalk.red(`\n✗ Backup inspect failed: ${err?.message || err}\n`));
          process.exit(1);
        }
      });

    backups
      .command('restore [backupId]')
      .description('Restore a tenant or full host backup (Cold Host DR safe)')
      .option('--scope <scope>', 'Restore scope: tenant | host', 'tenant')
      .option('--tenant <slug>', 'Target tenant slug (for tenant scope)')
      .option('-a, --app <slug>', 'Alias for --tenant')
      .option('--source <source>', 'Source target: local | s3', 'local')
      .option('--latest', 'Restore the most recent backup for the selected scope')
      .option('--allow-secret-mismatch', 'Proceed even if JWT/API-key secret fingerprints differ')
      .option('--preserve-db-configs', 'Keep source _db_configs pointers verbatim on host restore')
      .option('--no-files', 'Skip restoring uploaded tenant files')
      .option('-y, --yes', 'Confirm destructive restore without prompt')
      .action(async (backupId: string | undefined, options, cmd: Command) => {
        if (!options.yes) {
          console.error(
            chalk.red('\n✗ Restore overwrites live data. Re-run with --yes to confirm.\n')
          );
          process.exit(1);
        }

        const ctx = resolveCliContext(cmd);
        const config = new ConfigService({ dataDir: ctx.dataDir });
        const scope = options.scope === 'host' ? 'host' : 'tenant';
        const source: BackupTargetName = options.source === 's3' ? 's3' : 'local';

        // Direct-driver restore (no premature NodeStack app.init() before Cold DR,
        // while honoring active PostgreSQL/MSSQL bindings in system._db_configs)
        const systemDriver = new NodeSqliteDriver(config.systemDbPath);
        const registry = new AppRegistry(config, systemDriver);
        const openedDrivers: IDatabaseDriver[] = [];

        const service = new BackupService({
          config,
          registry,
          systemDriver,
          resolveTenantAdapter: BackupsCliCommand.createRestoreTenantAdapterResolver({
            config,
            systemDriver,
            openedDrivers,
          }),
        });

        try {
          await registry.init();
          const res = await service.restoreBackup({
            scope,
            backupId,
            latest: Boolean(options.latest),
            tenant:
              scope === 'tenant'
                ? (options.tenant || options.app || ctx.app || 'default').trim()
                : undefined,
            source,
            allowSecretMismatch: Boolean(options.allowSecretMismatch),
            preserveDbConfigs: Boolean(options.preserveDbConfigs),
            includeFiles: options.files !== false,
          });
          console.log(
            chalk.green(
              `\n✓ Restored backup '${res.backupId}' (${res.scope}) in ${res.durationMs}ms (next timeline: tl${res.nextTimeline})\n`
            )
          );
          console.log(
            chalk.cyan(
              `  • Tenants: ${res.restoredTenants.join(', ')} | Collections: ${res.totalCollections} | Records: ${res.totalRecords} | Files: ${res.restoredFiles}`
            )
          );
          for (const w of res.warnings) {
            console.log(chalk.yellow(`  ⚠ ${w}`));
          }
          console.log('');
        } catch (err: any) {
          console.error(chalk.red(`\n✗ Backup restore failed: ${err?.message || err}\n`));
          process.exit(1);
        } finally {
          for (const d of openedDrivers) {
            await d.close().catch(() => {});
          }
          await systemDriver.close().catch(() => {});
        }
      });

    backups
      .command('compact [backupId]')
      .description('Compact an incremental snapshot chain into a standalone base archive off-DB')
      .option('--scope <scope>', 'Compaction scope: tenant | host | system', 'tenant')
      .option('--tenant <slug>', 'Target tenant slug (for tenant scope)')
      .option('-a, --app <slug>', 'Alias for --tenant')
      .option('--targets <targets>', 'Comma-separated targets: local,s3')
      .action(async (backupId: string | undefined, options, cmd: Command) => {
        const ctx = resolveCliContext(cmd);
        const config = new ConfigService({ dataDir: ctx.dataDir });
        const service = new BackupService({ config });
        try {
          const scope =
            options.scope === 'host'
              ? 'host'
              : options.scope === 'system'
                ? 'system'
                : 'tenant';
          const tenant =
            scope === 'tenant'
              ? (options.tenant || options.app || ctx.app || 'default').trim()
              : undefined;
          const results = await service.compactBackup({
            scope,
            tenant,
            backupId,
            targets: BackupsCliCommand.parseTargets(options.targets),
          });
          console.log(chalk.green(`\n✓ Compaction finished (${results.length} target result(s))\n`));
          for (const r of results) {
            console.log(
              chalk.cyan(
                `  • ${r.backupId} (${r.target}): compacted=${r.compacted}, mergedDeltas=${r.previousDeltaCount}, newBase=${r.newBaseRef}`
              )
            );
          }
          console.log('');
        } catch (err: any) {
          console.error(chalk.red(`\n✗ Backup compact failed: ${err?.message || err}\n`));
          process.exit(1);
        }
      });

    backups
      .command('gc')
      .description('Apply retention policy (compact-before-prune) and sweep unreferenced archives/blobs')
      .option('--scope <scope>', 'GC scope: tenant | host | system', 'host')
      .option('--tenant <slug>', 'Target tenant slug (for tenant scope)')
      .option('-a, --app <slug>', 'Alias for --tenant')
      .option('--targets <targets>', 'Comma-separated targets: local,s3')
      .option('--keep-last <count>', 'Minimum most-recent snapshots to keep')
      .option('--max-age-days <days>', 'Maximum snapshot age in days')
      .option('--keep-daily <count>', 'GFS daily buckets to keep')
      .option('--keep-weekly <count>', 'GFS weekly buckets to keep')
      .option('--keep-monthly <count>', 'GFS monthly buckets to keep')
      .option('--include-pinned', 'Allow pruning pinned snapshots')
      .action(async (options, cmd: Command) => {
        const ctx = resolveCliContext(cmd);
        const config = new ConfigService({ dataDir: ctx.dataDir });
        const service = new BackupService({ config });
        try {
          const scope =
            options.scope === 'tenant'
              ? 'tenant'
              : options.scope === 'system'
                ? 'system'
                : 'host';
          const tenant =
            scope === 'tenant'
              ? (options.tenant || options.app || ctx.app || 'default').trim()
              : undefined;
          const results = await service.runRetentionGc({
            scope,
            tenant,
            targets: BackupsCliCommand.parseTargets(options.targets),
            policy: {
              ...(options.keepLast !== undefined ? { keepLast: Number.parseInt(options.keepLast, 10) } : {}),
              ...(options.maxAgeDays !== undefined ? { maxAgeDays: Number.parseInt(options.maxAgeDays, 10) } : {}),
              ...(options.keepDaily !== undefined ? { keepDaily: Number.parseInt(options.keepDaily, 10) } : {}),
              ...(options.keepWeekly !== undefined ? { keepWeekly: Number.parseInt(options.keepWeekly, 10) } : {}),
              ...(options.keepMonthly !== undefined ? { keepMonthly: Number.parseInt(options.keepMonthly, 10) } : {}),
              includePinned: Boolean(options.includePinned),
            },
          });
          console.log(chalk.green(`\n✓ Retention & GC completed (${results.length} target(s))\n`));
          for (const r of results) {
            console.log(
              chalk.cyan(
                `  • ${r.target}: kept=${r.keptSnapshots.length}, expired=${r.expiredSnapshots.length}, compacted=${r.compactedSnapshots.length}, deletedArchives=${r.deletedArchives}, deletedBlobs=${r.deletedBlobs}`
              )
            );
          }
          console.log('');
        } catch (err: any) {
          console.error(chalk.red(`\n✗ Backup GC failed: ${err?.message || err}\n`));
          process.exit(1);
        }
      });

    backups
      .command('purge-tenant <tenantSlug>')
      .description('Permanently purge all backups, blobs, and erasure records for a tenant (GDPR/offboarding)')
      .option('--reason <reason>', 'Audit reason for tenant purge', 'Compliance tenant purge')
      .option('--requested-by <actor>', 'Operator identifier', 'cli')
      .option('--targets <targets>', 'Comma-separated targets: local,s3')
      .option('-y, --yes', 'Confirm permanent tenant backup purge')
      .action(async (tenantSlug: string, options, cmd: Command) => {
        if (!options.yes) {
          console.error(chalk.red('\n✗ Purge permanently deletes all tenant backups. Re-run with --yes.\n'));
          process.exit(1);
        }
        const ctx = resolveCliContext(cmd);
        const config = new ConfigService({ dataDir: ctx.dataDir });
        const service = new BackupService({ config });
        try {
          const res = await service.purgeTenant({
            tenantSlug,
            requestedBy: options.requestedBy || 'cli',
            reason: options.reason || 'Compliance tenant purge',
            targets: BackupsCliCommand.parseTargets(options.targets),
          });
          console.log(chalk.green(`\n✓ Purged tenant '${res.tenantSlug}' (certificate: ${res.erasureId})\n`));
          for (const t of res.targets) {
            console.log(
              chalk.cyan(
                `  • ${t.target}: deletedObjects=${t.deletedObjects}, updatedHostManifests=${t.updatedHostManifests.length}`
              )
            );
          }
          console.log('');
        } catch (err: any) {
          console.error(chalk.red(`\n✗ Tenant purge failed: ${err?.message || err}\n`));
          process.exit(1);
        }
      });

    backups
      .command('scrub')
      .description(
        'Erase a subject from live DB and deeply scrub historical backup archives (or scrub pending Tier 1 certificates when --collection/--record-id are omitted)'
      )
      .requiredOption('--tenant <slug>', 'Target tenant slug')
      .option('--collection <name>', 'Subject collection (e.g. _users)')
      .option('--record-id <id>', 'Subject record ID')
      .option('--mode <mode>', 'Primary erasure mode: delete | anonymize', 'delete')
      .option(
        '--anonymize-related <pairs...>',
        'Related collections to anonymize as <collection>:<matchField> (e.g. orders:userId)'
      )
      .option(
        '--delete-related <pairs...>',
        'Related collections to delete as <collection>:<matchField> (e.g. profiles:userId)'
      )
      .option('--reason <reason>', 'Audit reason for erasure', 'GDPR Art. 17 erasure')
      .option('--requested-by <actor>', 'Operator identifier', 'cli')
      .option('--targets <targets>', 'Comma-separated targets: local,s3')
      .option('--no-scrub-archives', 'Only apply Tier 1 live erasure + certificate without rewriting archives')
      .option('-y, --yes', 'Confirm destructive compliance scrub')
      .action(async (options, cmd: Command) => {
        if (!options.yes) {
          console.error(chalk.red('\n✗ Scrub permanently modifies live data and backup archives. Re-run with --yes.\n'));
          process.exit(1);
        }
        const ctx = resolveCliContext(cmd);
        const hasCollection = Boolean(options.collection);
        const hasRecordId = Boolean(options.recordId);

        if (hasCollection !== hasRecordId) {
          console.error(
            chalk.red('\n✗ Both --collection and --record-id must be provided together (or omit both to scrub pending certificates).\n')
          );
          process.exit(1);
        }

        // Standalone Tier 2 scrub for previously recorded Tier 1 certificates
        if (!hasCollection && !hasRecordId) {
          const config = new ConfigService({ dataDir: ctx.dataDir });
          const service = new BackupService({ config });
          try {
            const results = await service.scrubBackups({
              tenantSlug: options.tenant,
              targets: BackupsCliCommand.parseTargets(options.targets),
            });
            console.log(chalk.green(`\n✓ Deep archive scrub completed for tenant '${options.tenant}'\n`));
            for (const sr of results) {
              console.log(
                chalk.cyan(
                  `  • Target ${sr.target}: snapshots=${sr.scrubbedSnapshots.length}, removedArchives=${sr.deletedUnscrubbedArchives}, deletedBlobs=${sr.deletedOrphanBlobs}, preservedSharedBlobs=${sr.preservedSharedBlobs}`
                )
              );
            }
            console.log('');
          } catch (err: any) {
            console.error(chalk.red(`\n✗ Compliance scrub failed: ${err?.message || err}\n`));
            process.exit(1);
          }
          return;
        }

        const app = await NodeStack.create({ dataDir: ctx.dataDir });
        try {
          const service = app.container.get<BackupService>(TOKENS.BackupService);
          const rules: ErasureRule[] = [
            {
              collection: options.collection,
              matchField: 'id',
              mode: options.mode === 'anonymize' ? 'anonymize' : 'delete',
            },
          ];
          for (const pair of (options.anonymizeRelated || []) as string[]) {
            const [col, field] = pair.split(':');
            if (col && field) {
              rules.push({ collection: col.trim(), matchField: field.trim(), mode: 'anonymize' });
            }
          }
          for (const pair of (options.deleteRelated || []) as string[]) {
            const [col, field] = pair.split(':');
            if (col && field) {
              rules.push({ collection: col.trim(), matchField: field.trim(), mode: 'delete' });
            }
          }

          const res = await service.eraseSubject({
            tenantSlug: options.tenant,
            subjectCollection: options.collection,
            subjectId: options.recordId,
            rules,
            requestedBy: options.requestedBy || 'cli',
            reason: options.reason || 'GDPR Art. 17 erasure',
            targets: BackupsCliCommand.parseTargets(options.targets),
            scrubArchives: options.scrubArchives !== false,
          });
          console.log(
            chalk.green(
              `\n✓ Compliance erasure '${res.certificate.erasureId}' completed for ${options.collection}/${options.recordId}\n`
            )
          );
          console.log(
            chalk.cyan(
              `  • Deleted: ${res.deletedRecords} | Anonymized: ${res.anonymizedRecords} | IAM Cascade: ${res.cascadedIamRows} | Audit Logs Redacted: ${res.redactedAuditRows} | Live Files Removed: ${res.deletedLiveFiles}`
            )
          );
          for (const sr of res.scrubResults || (res.scrubResult ? [res.scrubResult] : [])) {
            console.log(
              chalk.cyan(
                `  • Deep Archive Scrub (${sr.target}): snapshots=${sr.scrubbedSnapshots.length}, removedArchives=${sr.deletedUnscrubbedArchives}, deletedBlobs=${sr.deletedOrphanBlobs}, preservedSharedBlobs=${sr.preservedSharedBlobs}`
              )
            );
          }
          console.log('');
        } catch (err: any) {
          console.error(chalk.red(`\n✗ Compliance scrub failed: ${err?.message || err}\n`));
          process.exit(1);
        } finally {
          await app.close();
        }
      });

    backups
      .command('test-s3')
      .description('Test S3 backup storage connectivity and credentials')
      .action(async (_options, cmd: Command) => {
        const ctx = resolveCliContext(cmd);
        const config = new ConfigService({ dataDir: ctx.dataDir });
        const service = new BackupService({ config });
        const res = await service.testStorage('s3');
        if (res.ok) {
          console.log(chalk.green(`\n✓ S3 backup storage connection OK (${res.latencyMs}ms)\n`));
        } else {
          console.error(chalk.red(`\n✗ S3 backup storage test failed: ${res.error}\n`));
          process.exit(1);
        }
      });
  }
}
