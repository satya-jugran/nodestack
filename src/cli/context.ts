import { Command } from 'commander';
import chalk from 'chalk';
import * as path from 'path';
import * as readline from 'readline';
import { loadEnvFile } from '../core/config/EnvLoader';
import { LoadedProjectConfig, loadProjectConfig } from '../core/config/ProjectConfig';

export interface ResolvedCliContext {
  dataDir: string;
  http?: string;
  app?: string;
  dev?: boolean;
  projectConfig: LoadedProjectConfig | null;
}

export function resolveCliContext(cmd: Command): ResolvedCliContext {
  const globals = cmd.optsWithGlobals() as {
    dir?: string;
    config?: string;
    http?: string;
    app?: string;
    dev?: boolean;
  };

  loadEnvFile();

  const explicitDir = globals.dir;
  const envDir = process.env.NODESTACK_DATA_DIR || process.env.NODEBASE_DATA_DIR;
  const explicitConfig = globals.config;

  let projectConfig: LoadedProjectConfig | null = null;
  try {
    projectConfig = loadProjectConfig(process.cwd(), explicitConfig);
  } catch (err: any) {
    console.error(chalk.red(`\n✗ ${err.message}\n`));
    process.exit(1);
  }

  if (!explicitDir && !envDir && !projectConfig) {
    console.error(
      chalk.red('\n✗ No NodeStack configuration found (.nodestack/config.json).')
    );
    console.error(
      chalk.yellow(
        "  Run 'nodestack init' (or 'nodestack config init') to configure your project first,\n" +
        "  or pass '-d, --dir <path>' / set NODESTACK_DATA_DIR.\n"
      )
    );
    process.exit(1);
  }

  const dataDir = explicitDir
    ? path.resolve(explicitDir)
    : envDir
      ? path.resolve(envDir)
      : projectConfig!.resolvedDataDir;

  return {
    dataDir,
    http: globals.http ?? projectConfig?.raw.http,
    app: globals.app ?? projectConfig?.raw.app,
    dev: globals.dev !== undefined ? Boolean(globals.dev) : projectConfig?.raw.dev,
    projectConfig,
  };
}

export function requireExistingProjectConfig(cmd: Command): LoadedProjectConfig {
  const globals = cmd.optsWithGlobals() as { config?: string };
  let loaded: LoadedProjectConfig | null = null;
  try {
    loaded = loadProjectConfig(process.cwd(), globals.config);
  } catch (err: any) {
    console.error(chalk.red(`\n✗ ${err.message}\n`));
    process.exit(1);
  }
  if (!loaded) {
    console.error(
      chalk.red('\n✗ No NodeStack configuration found (.nodestack/config.json).')
    );
    console.error(
      chalk.yellow("  Run 'nodestack init' (or 'nodestack config init') to configure your project first.\n")
    );
    process.exit(1);
  }
  return loaded;
}

export async function promptLine(query: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await new Promise<string>((resolve) => rl.question(query, resolve));
  } finally {
    rl.close();
  }
}

export async function promptYesNo(query: string): Promise<boolean> {
  const answer = await promptLine(query);
  const clean = answer.trim().toLowerCase();
  return clean === 'y' || clean === 'yes';
}
