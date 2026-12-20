import { Command } from 'commander';
import chalk from 'chalk';
import {
  PROJECT_DATA_DIR,
  SUPPORTED_CONFIG_KEYS,
  initProjectConfig,
  isSupportedConfigKey,
  setProjectConfigValue,
  unsetProjectConfigValue,
} from '../../kernel/config/ProjectConfig';
import { promptLine, requireExistingProjectConfig } from '../context';

export function registerConfigCommands(program: Command): void {
  const runInitCommand = async (options: any, cmd: Command) => {
    const globals = cmd.optsWithGlobals() as { dir?: string; config?: string };
    const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !options.yes;

    let dataDir = options.dataDir || globals.dir;
    let http = options.http;
    let appSlug = options.app;

    if (isInteractive && (!dataDir || !http || !appSlug)) {
      if (!dataDir) {
        dataDir = (await promptLine(`Data directory (${PROJECT_DATA_DIR}): `)).trim() || PROJECT_DATA_DIR;
      }
      if (!http) {
        http = (await promptLine('HTTP bind address (0.0.0.0:8090): ')).trim() || '0.0.0.0:8090';
      }
      if (!appSlug) {
        appSlug = (await promptLine('Default application slug (default): ')).trim() || 'default';
      }
    }

    try {
      const loaded = initProjectConfig(
        process.cwd(),
        {
          dataDir: dataDir || PROJECT_DATA_DIR,
          http: http || '0.0.0.0:8090',
          app: appSlug || 'default',
          ...(options.dev !== undefined ? { dev: Boolean(options.dev) } : {}),
        },
        {
          force: Boolean(options.force),
          explicitConfigPath: globals.config,
        }
      );
      console.log(chalk.green(`\n✓ NodeStack project configured at ${loaded.configPath}\n`));
      console.log(chalk.cyan(`  • dataDir: ${loaded.raw.dataDir}`));
      console.log(chalk.cyan(`  • http:    ${loaded.raw.http}`));
      console.log(chalk.cyan(`  • app:     ${loaded.raw.app}`));
      if (loaded.raw.dev !== undefined) {
        console.log(chalk.cyan(`  • dev:     ${loaded.raw.dev}`));
      }
      console.log(chalk.dim('\n  Next steps:\n    nodestack start\n    nodestack superuser create\n'));
    } catch (err: any) {
      console.error(chalk.red(`\n✗ Failed to initialize config: ${err.message}\n`));
      process.exit(1);
    }
  };

  const addInitOptions = (cmd: Command) =>
    cmd
      .description('Initialize .nodestack/config.json for the current project')
      .option('--data-dir <path>', `Data directory path (default: "${PROJECT_DATA_DIR}")`)
      .option('--http <address>', 'Default server bind address (default: "0.0.0.0:8090")')
      .option('-a, --app <slug>', 'Default application slug (default: "default")')
      .option('--dev', 'Enable development mode by default')
      .option('-y, --yes', 'Accept defaults without interactive prompts', false)
      .option('-f, --force', 'Overwrite existing .nodestack/config.json if present', false)
      .action(runInitCommand);

  // Command: init
  addInitOptions(program.command('init'));

  // Command: config (show, init, get, set, unset, path)
  const configCmd = program
    .command('config')
    .description('Manage .nodestack/config.json project configuration');

  addInitOptions(configCmd.command('init'));

  configCmd
    .command('show', { isDefault: true })
    .alias('list')
    .alias('ls')
    .description('Show current project configuration')
    .option('--json', 'Output JSON', false)
    .action(async (options, cmd: Command) => {
      const loaded = requireExistingProjectConfig(cmd);
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              configPath: loaded.configPath,
              projectRoot: loaded.projectRoot,
              resolvedDataDir: loaded.resolvedDataDir,
              config: loaded.raw,
            },
            null,
            2
          )
        );
        return;
      }
      console.log(chalk.bold.cyan('\n  NodeStack Project Configuration:\n'));
      console.log(`  • Config File:      ${chalk.gray(loaded.configPath)}`);
      console.log(`  • Project Root:     ${chalk.gray(loaded.projectRoot)}`);
      console.log(`  • dataDir:          ${chalk.white(loaded.raw.dataDir)} ${chalk.dim(`(${loaded.resolvedDataDir})`)}`);
      console.log(`  • http:             ${chalk.white(loaded.raw.http ?? '0.0.0.0:8090 (default)')}`);
      console.log(`  • app:              ${chalk.white(loaded.raw.app ?? 'default (default)')}`);
      if (loaded.raw.dev !== undefined) {
        console.log(`  • dev:              ${chalk.white(String(loaded.raw.dev))}`);
      }
      console.log('');
    });

  configCmd
    .command('path')
    .description('Print the resolved path to .nodestack/config.json')
    .action(async (_options, cmd: Command) => {
      const loaded = requireExistingProjectConfig(cmd);
      console.log(loaded.configPath);
    });

  configCmd
    .command('get <key>')
    .description(`Get a config value (${SUPPORTED_CONFIG_KEYS.join(', ')})`)
    .action(async (key: string, _options, cmd: Command) => {
      if (!isSupportedConfigKey(key)) {
        console.error(
          chalk.red(`\n✗ Unknown config key '${key}'. Supported keys: ${SUPPORTED_CONFIG_KEYS.join(', ')}.\n`)
        );
        process.exit(1);
      }
      const loaded = requireExistingProjectConfig(cmd);
      const val = loaded.raw[key];
      console.log(val === undefined ? '' : String(val));
    });

  configCmd
    .command('set <key> <value>')
    .description(`Update a config value (${SUPPORTED_CONFIG_KEYS.join(', ')})`)
    .action(async (key: string, value: string, _options, cmd: Command) => {
      const loaded = requireExistingProjectConfig(cmd);
      try {
        const updated = setProjectConfigValue(loaded.configPath, key, value);
        console.log(chalk.green(`\n✓ Updated '${key}' in ${updated.configPath}`));
        console.log(chalk.cyan(`  • ${key}: ${String(updated.raw[key as keyof typeof updated.raw])}\n`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to update config: ${err.message}\n`));
        process.exit(1);
      }
    });

  configCmd
    .command('unset <key>')
    .description('Remove an optional config key (http, app, dev)')
    .action(async (key: string, _options, cmd: Command) => {
      const loaded = requireExistingProjectConfig(cmd);
      try {
        const updated = unsetProjectConfigValue(loaded.configPath, key);
        console.log(chalk.green(`\n✓ Removed '${key}' from ${updated.configPath}\n`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to unset config key: ${err.message}\n`));
        process.exit(1);
      }
    });
}
