import { Command } from 'commander';
import chalk from 'chalk';
import { NodeStack } from '../../bootstrap/NodeStack';
import { DriverRegistry, DatabaseConfig } from '../../modules/datastore/database/drivers/DriverRegistry';
import { DatabaseMigrationService } from '../../modules/datastore/database/migration/DatabaseMigrationService';
import { promptLine, resolveCliContext } from '../context';

async function buildTargetDbConfig(
  app: NodeStack,
  provider: string,
  connectionString: string | undefined,
  options: any
): Promise<DatabaseConfig> {
  let savedConfigForProvider: DatabaseConfig | null = null;
  if (!connectionString && !options.host && provider !== 'sqlite') {
    savedConfigForProvider = await app.databaseConfig.getLatestConfigForProvider(provider);
  }
  return {
    provider: provider as any,
    connectionString: connectionString || savedConfigForProvider?.connectionString,
    host: options.host || savedConfigForProvider?.host,
    port: options.port ? parseInt(options.port, 10) : savedConfigForProvider?.port,
    user: options.user || savedConfigForProvider?.user,
    password: options.password || savedConfigForProvider?.password,
    database: options.database || savedConfigForProvider?.database,
    ssl: options.ssl !== undefined ? Boolean(options.ssl) : savedConfigForProvider?.ssl,
    ca: options.ca || (savedConfigForProvider as any)?.ca,
    options: savedConfigForProvider?.options,
    readReplicas: savedConfigForProvider?.readReplicas,
    dataDir: provider === 'sqlite' ? app.config.dataDir : undefined,
    appsDir: provider === 'sqlite' ? app.config.appsDir : undefined,
    dbPath: provider === 'sqlite' ? (connectionString || options.dbPath || app.config.getAppDbPath('default')) : undefined,
  };
}

function renderCliProgressBar(percent: number, message: string): void {
  const barWidth = 26;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((barWidth * clamped) / 100);
  const empty = barWidth - filled;
  const bar = chalk.green('█'.repeat(filled)) + chalk.gray('░'.repeat(empty));
  const pctStr = `${clamped.toString().padStart(3)}%`;
  const maxCols = (process.stdout.columns || 80) - 2;
  const line = `  [${bar}] ${chalk.bold(pctStr)} | ${message}`;
  const cleanLine = line.length > maxCols ? line.slice(0, maxCols - 3) + '...' : line;
  process.stdout.write(`\r\x1b[K${cleanLine}`);
}

export function registerDbCommand(program: Command): void {
  program
    .command('db [action] [targetProvider] [targetUri]')
    .description('Manage database provider configuration, connection tests, and live migration')
    .option('-a, --app <slug>', 'Target application slug (default: "default")')
    .option('-p, --provider <provider>', 'Target database provider (sqlite, postgres, mssql)')
    .option('-c, --connection-string <uri>', 'Connection URI string')
    .option('--host <host>', 'Database server host')
    .option('--port <port>', 'Database server port')
    .option('-u, --user <user>', 'Database username')
    .option('--password <password>', 'Database password')
    .option('--database <database>', 'Database name')
    .option('--ssl', 'Enable SSL for database connection')
    .option('--ca <path>', 'Path to CA certificate file for database SSL')
    .option('-m, --migrate', 'Migrate existing schema and data to target database', false)
    .option('--confirm <text>', 'Confirmation string ("migrate") to bypass interactive prompt')
    .action(async (actionArg, targetProviderArg, targetUriArg, options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const action = actionArg || 'status';
      const targetAppSlug = (options.app || ctx.app || 'default').trim() || 'default';
      const provider = options.provider || targetProviderArg;
      const connectionString = options.connectionString || (targetUriArg && !targetUriArg.startsWith('-') ? targetUriArg : undefined);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      try {
        const targetScope = await app.apps.get(targetAppSlug);

        if (action === 'status') {
          const status = await app.databaseConfig.getStatus(targetScope.db.getRootDriver(), targetAppSlug);
          console.log(chalk.bold.cyan(`\n  NodeStack Database Status for Application '${targetAppSlug}':\n`));
          console.log(`  • Application:          ${chalk.bold.white(targetAppSlug)}`);
          console.log(`  • Active Provider:      ${chalk.bold.white(status.provider.toUpperCase())}`);
          console.log(`  • Connected:            ${status.connected ? chalk.green('✓ Yes') : chalk.red('✗ No')}`);
          console.log(`  • Latency:              ${chalk.yellow(`${status.latencyMs}ms`)}`);
          console.log(`  • Snapshots Supported:  ${status.snapshotsSupported ? chalk.green('✓ Yes (SQLite)') : chalk.dim('No (remote database)')}`);
          console.log(`  • Available Providers:  ${chalk.dim(status.availableProviders.join(', '))}`);
          console.log(`  • Configuration:        ${chalk.gray(JSON.stringify(status.config, null, 2))}\n`);
        } else if (action === 'test') {
          if (!provider) {
            console.error(chalk.red('\n✗ Target provider is required: db test <sqlite|postgres|mssql> [uri] or --provider <provider>\n'));
            process.exit(1);
          }
          const targetConfig = await buildTargetDbConfig(app, provider, connectionString, options);
          if (!targetConfig.connectionString && !targetConfig.host && provider !== 'sqlite') {
            console.error(chalk.red(`\n✗ Target database credentials missing for ${provider.toUpperCase()}.`));
            console.error(chalk.yellow(`  Please specify credentials or connection URI:\n    nodestack db test ${provider} <connection-uri>\n`));
            process.exit(1);
          }
          console.log(chalk.cyan(`\nTesting connection to ${targetConfig.provider.toUpperCase()}...`));
          const res = await app.databaseConfig.testConnection(targetConfig);
          if (res.ok) {
            console.log(chalk.green(`\n✓ Connection successful! (${res.latencyMs}ms)`));
            if (res.version) console.log(chalk.dim(`  Server info: ${res.version}\n`));
          } else {
            console.error(chalk.red(`\n✗ Connection failed: ${res.error}\n`));
            process.exit(1);
          }
        } else if (action === 'configure') {
          if (!provider) {
            console.error(chalk.red('\n✗ Target provider is required: db configure <sqlite|postgres|mssql> [uri]\n'));
            process.exit(1);
          }
          const targetConfig = await buildTargetDbConfig(app, provider, connectionString, options);
          const savedId = await app.databaseConfig.saveConfig(targetConfig, false);
          console.log(chalk.green(`\n✓ Database configuration saved (ID: ${savedId})\n`));
        } else if (action === 'switch') {
          if (!provider) {
            console.error(chalk.red('\n✗ Target provider is required: db switch <sqlite|postgres|mssql> [--migrate] or --provider <provider>\n'));
            process.exit(1);
          }
          const targetConfig = await buildTargetDbConfig(app, provider, connectionString, options);
          if (!targetConfig.connectionString && !targetConfig.host && provider !== 'sqlite') {
            console.error(chalk.red(`\n✗ Target database credentials missing for ${provider.toUpperCase()}.`));
            console.error(chalk.yellow(`  Please specify credentials or connection URI:\n    nodestack db switch ${provider} <connection-uri> [--migrate]\n`));
            process.exit(1);
          }

          console.log(chalk.cyan(`\nValidating target database ${targetConfig.provider.toUpperCase()}...`));
          const testRes = await app.databaseConfig.testConnection(targetConfig);
          if (!testRes.ok) {
            console.error(chalk.red(`\n✗ Target database connection test failed: ${testRes.error}\n`));
            process.exit(1);
          }

          if (options.migrate) {
            console.log(chalk.bold.yellow(`\n⚠️  MIGRATION CONSEQUENCE NOTICE (Application: '${targetAppSlug}')`));
            console.log(chalk.yellow(`  • All existing snapshots for '${targetAppSlug}' will be deleted post-migration.`));
            if (targetConfig.provider === 'sqlite') {
              console.log(chalk.yellow(`  • A fresh 'Post-Migration Baseline' snapshot will be taken immediately after cutover.\n`));
            } else {
              console.log(chalk.yellow(`  • In-app snapshots are disabled on ${targetConfig.provider.toUpperCase()} (cloud backups recommended for production).\n`));
            }

            let confirmed = false;
            if (options.confirm && options.confirm.trim().toLowerCase() === 'migrate') {
              confirmed = true;
            } else if (process.stdin.isTTY) {
              const answer = await promptLine(chalk.bold.red('  Type "migrate" to confirm cutover: '));
              confirmed = answer.trim().toLowerCase() === 'migrate';
            }

            if (!confirmed) {
              console.error(chalk.red(`\n✗ Migration aborted: Confirmation "migrate" was not entered.\n`));
              process.exit(1);
            }

            console.log(chalk.yellow(`\nMigrating schema and data for application '${targetAppSlug}'...\n`));
            const targetDriver = await app.driverRegistry.createDriver(targetConfig);
            const targetAppDriver = await targetDriver.withSchema(targetAppSlug);

            let lastNonTtyPercent = -1;
            const onCliProgress = (progress: any) => {
              const pct = progress.percent ?? 0;
              if (process.stdout.isTTY) {
                renderCliProgressBar(pct, progress.message || '');
              } else if (pct !== lastNonTtyPercent && (pct % 10 === 0 || pct === 100)) {
                lastNonTtyPercent = pct;
                console.log(`  [${pct.toString().padStart(3)}%] ${progress.message}`);
              }
            };

            const startMs = Date.now();
            const summary = await DatabaseMigrationService.migrateAppScope(
              targetScope.db.getRootDriver(),
              targetAppDriver,
              onCliProgress,
              { appIndex: 0, totalApps: 1, appName: targetAppSlug }
            );
            const elapsedMs = Date.now() - startMs;
            if (process.stdout.isTTY) {
              process.stdout.write('\r\x1b[K');
            }
            console.log(chalk.green(`✓ Migration completed in ${elapsedMs}ms:`));
            console.log(`  • Application: ${targetAppSlug}`);
            console.log(`  • Collections: ${summary.collectionsCount}`);
            console.log(`  • Records: ${summary.recordsCount}`);
            if (targetAppDriver !== targetDriver) {
              try { await targetAppDriver.close(); } catch {}
            }
            await targetDriver.close();
          }

          await app.databaseConfig.saveConfig(targetConfig, true, targetAppSlug);
          const newDriver = await app.driverRegistry.createDriver(targetConfig);
          await app.apps.switchAppDriver(targetAppSlug, newDriver);

          try {
            await targetScope.snapshots.clearAllSnapshots();
            if (targetConfig.provider === 'sqlite') {
              await targetScope.snapshots.createSnapshot({
                name: 'Post-Migration Baseline',
                description: `Automatic baseline snapshot taken after migrating '${targetAppSlug}' to SQLite`,
              });
              console.log(chalk.cyan(`  • Created fresh 'Post-Migration Baseline' snapshot for '${targetAppSlug}'`));
            }
          } catch (snapErr: any) {
            console.warn(chalk.dim(`  • Post-migration snapshot note: ${snapErr.message}`));
          }

          console.log(chalk.green(`\n✓ Application '${targetAppSlug}' database switched successfully to ${targetConfig.provider.toUpperCase()}!\n`));
        } else {
          console.error(chalk.red(`\n✗ Unknown db action: '${action}'. Expected: status, test, switch, configure\n`));
          process.exit(1);
        }
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Database error: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });
}
