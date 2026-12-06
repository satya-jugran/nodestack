import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { runCli } from '../src/cli/cli';

const tsxLoaderUrl = pathToFileURL(require.resolve('tsx')).href;

describe('CLI Project Configuration (.nodestack/config.json)', () => {
  let tmpRoot: string;
  let origCwd: string;
  let origEnvDataDir: string | undefined;
  let origNodeBaseDataDir: string | undefined;

  beforeEach(() => {
    origCwd = process.cwd();
    origEnvDataDir = process.env.NODESTACK_DATA_DIR;
    origNodeBaseDataDir = process.env.NODEBASE_DATA_DIR;
    delete process.env.NODESTACK_DATA_DIR;
    delete process.env.NODEBASE_DATA_DIR;

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-cli-config-'));
    process.chdir(tmpRoot);
  });

  afterEach(() => {
    process.chdir(origCwd);
    if (origEnvDataDir !== undefined) process.env.NODESTACK_DATA_DIR = origEnvDataDir;
    else delete process.env.NODESTACK_DATA_DIR;

    if (origNodeBaseDataDir !== undefined) process.env.NODEBASE_DATA_DIR = origNodeBaseDataDir;
    else delete process.env.NODEBASE_DATA_DIR;

    if (fs.existsSync(tmpRoot)) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {}
    }
  });

  const captureOutput = async (fn: () => Promise<void>) => {
    const logs: string[] = [];
    const errs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: any[]) => logs.push(args.join(' '));
    console.error = (...args: any[]) => errs.push(args.join(' '));
    try {
      await fn();
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    return { out: logs.join('\n'), err: errs.join('\n') };
  };

  it('should fail with a friendly error when running commands in an unconfigured directory', async () => {
    const cliEntry = path.resolve(origCwd, 'src/cli/cli.ts');
    let failed = false;
    let stderr = '';
    try {
      execFileSync(process.execPath, ['--import', tsxLoaderUrl, cliEntry, 'collection'], {
        cwd: tmpRoot,
        env: { ...process.env, NODESTACK_DATA_DIR: '', NODEBASE_DATA_DIR: '' },
        stdio: 'pipe',
      });
    } catch (e: any) {
      failed = true;
      stderr = (e.stderr?.toString() || '') + (e.stdout?.toString() || '');
    }
    expect(failed).toBe(true);
    expect(stderr).toContain('No NodeStack configuration found (.nodestack/config.json)');
    expect(stderr).toContain('nodestack init');
  });

  it('should allow template --list without configuration or creating disk files', async () => {
    const { out } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'template', '--list']);
    });
    expect(out).toContain('Available NodeStack Starter Templates');
    expect(fs.existsSync(path.join(tmpRoot, 'nodestack_data'))).toBe(false);
    expect(fs.existsSync(path.join(tmpRoot, '.nodestack'))).toBe(false);
  });

  it('should initialize .nodestack/config.json with defaults and refuse overwrite without --force', async () => {
    const { out } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'init', '-y']);
    });

    const configPath = path.join(tmpRoot, '.nodestack', 'config.json');
    expect(fs.existsSync(configPath)).toBe(true);
    expect(out).toContain('NodeStack project configured');

    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(parsed).toEqual({
      dataDir: './nodestack_data',
      http: '0.0.0.0:8090',
      app: 'default',
    });

    // Second init without --force should exit with error
    let exitCode: number | undefined;
    const origExit = process.exit;
    (process as any).exit = (code?: number) => {
      exitCode = code;
      throw new Error(`EXIT_${code}`);
    };
    try {
      await expect(
        captureOutput(() => runCli(['node', 'nodestack', 'init', '-y']))
      ).rejects.toThrow('EXIT_1');
      expect(exitCode).toBe(1);
    } finally {
      process.exit = origExit;
    }

    // With --force it should overwrite
    await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'init', '-y', '--force', '--data-dir', './custom_data', '--app', 'shop']);
    });
    const updated = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(updated.dataDir).toBe('./custom_data');
    expect(updated.app).toBe('shop');
  });

  it('should run CLI commands seamlessly without -d after init and discover config from subdirectories', async () => {
    await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'init', '-y', '--data-dir', './store_data']);
    });

    // Apply blog template with zero -d flags
    const { out: tplOut } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'template', 'blog']);
    });
    expect(tplOut).toContain('applied successfully');
    expect(fs.existsSync(path.join(tmpRoot, 'store_data'))).toBe(true);

    // Run collection & snapshots from a nested subdirectory
    const subDir = path.join(tmpRoot, 'apps', 'frontend');
    fs.mkdirSync(subDir, { recursive: true });
    process.chdir(subDir);

    const { out: colOut } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'collection']);
    });
    expect(colOut).toContain('posts');

    const { out: snapOut } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'snapshots', 'create', '-n', 'Initial']);
    });
    expect(snapOut).toContain("Snapshot 'Initial'");
  });

  it('should support config show, get, set, unset, and path', async () => {
    await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'init', '-y']);
    });

    await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'set', 'dataDir', './alt_data']);
    });
    await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'set', 'http', '127.0.0.1:4000']);
    });
    await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'set', 'dev', 'true']);
    });

    const { out: getOut } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'get', 'dataDir']);
    });
    expect(getOut.trim()).toBe('./alt_data');

    const { out: showOut } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'show', '--json']);
    });
    const shown = JSON.parse(showOut);
    expect(shown.config).toEqual({
      dataDir: './alt_data',
      http: '127.0.0.1:4000',
      app: 'default',
      dev: true,
    });

    await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'unset', 'dev']);
    });
    const { out: showAfterUnset } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'show', '--json']);
    });
    expect(JSON.parse(showAfterUnset).config.dev).toBeUndefined();

    const { out: pathOut } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'config', 'path']);
    });
    expect(pathOut.trim()).toBe(path.join(tmpRoot, '.nodestack', 'config.json'));
  });

  it('should omit -d, --dir from subcommand --help output while keeping root -d override', async () => {
    const cliEntry = path.resolve(origCwd, 'src/cli/cli.ts');
    const subHelp = execFileSync(
      process.execPath,
      ['--import', tsxLoaderUrl, cliEntry, 'typegen', '--help'],
      { cwd: tmpRoot, encoding: 'utf-8' }
    );
    expect(subHelp).not.toContain('--dir');

    const rootHelp = execFileSync(
      process.execPath,
      ['--import', tsxLoaderUrl, cliEntry, '--help'],
      { cwd: tmpRoot, encoding: 'utf-8' }
    );
    expect(rootHelp).toContain('-d, --dir <path>');
    expect(rootHelp).toContain('init');
    expect(rootHelp).toContain('config');
  });
});
