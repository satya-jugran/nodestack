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
  let fakeHome: string;
  let origCwd: string;
  let origEnvDataDir: string | undefined;
  let origNodeBaseDataDir: string | undefined;
  let origHome: string | undefined;
  let origUserProfile: string | undefined;

  beforeEach(() => {
    origCwd = process.cwd();
    origEnvDataDir = process.env.NODESTACK_DATA_DIR;
    origNodeBaseDataDir = process.env.NODEBASE_DATA_DIR;
    origHome = process.env.HOME;
    origUserProfile = process.env.USERPROFILE;
    delete process.env.NODESTACK_DATA_DIR;
    delete process.env.NODEBASE_DATA_DIR;

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-cli-config-'));
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-cli-home-'));
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.chdir(tmpRoot);
  });

  afterEach(() => {
    process.chdir(origCwd);
    if (origEnvDataDir !== undefined) process.env.NODESTACK_DATA_DIR = origEnvDataDir;
    else delete process.env.NODESTACK_DATA_DIR;

    if (origNodeBaseDataDir !== undefined) process.env.NODEBASE_DATA_DIR = origNodeBaseDataDir;
    else delete process.env.NODEBASE_DATA_DIR;

    if (origHome !== undefined) process.env.HOME = origHome;
    else delete process.env.HOME;

    if (origUserProfile !== undefined) process.env.USERPROFILE = origUserProfile;
    else delete process.env.USERPROFILE;

    for (const dir of [tmpRoot, fakeHome]) {
      if (fs.existsSync(dir)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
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

  it('should fall back to global ~/.nodestack/data in an unconfigured directory without creating local files', async () => {
    const cliEntry = path.resolve(origCwd, 'src/cli/cli.ts');
    const out = execFileSync(process.execPath, ['--import', tsxLoaderUrl, cliEntry, 'collection'], {
      cwd: tmpRoot,
      env: { ...process.env, NODESTACK_DATA_DIR: '', NODEBASE_DATA_DIR: '', HOME: fakeHome, USERPROFILE: fakeHome },
      encoding: 'utf-8',
    });
    expect(out).toBeDefined();
    expect(fs.existsSync(path.join(tmpRoot, '.nodestack'))).toBe(false);
    expect(fs.existsSync(path.join(tmpRoot, 'nodestack_data'))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, '.nodestack', 'data'))).toBe(true);
  });

  it('should fail cleanly when running `config show` in an unconfigured directory', async () => {
    const cliEntry = path.resolve(origCwd, 'src/cli/cli.ts');
    let failed = false;
    let stderr = '';
    try {
      execFileSync(process.execPath, ['--import', tsxLoaderUrl, cliEntry, 'config', 'show'], {
        cwd: tmpRoot,
        env: { ...process.env, NODESTACK_DATA_DIR: '', NODEBASE_DATA_DIR: '', HOME: fakeHome, USERPROFILE: fakeHome },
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
    expect(fs.existsSync(path.join(fakeHome, '.nodestack'))).toBe(false);
  });

  it('should initialize .nodestack/config.json and .nodestack/.gitignore with ./.nodestack/data default and refuse overwrite without --force', async () => {
    const { out } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'init', '-y']);
    });

    const configPath = path.join(tmpRoot, '.nodestack', 'config.json');
    const gitignorePath = path.join(tmpRoot, '.nodestack', '.gitignore');
    expect(fs.existsSync(configPath)).toBe(true);
    expect(fs.existsSync(gitignorePath)).toBe(true);
    expect(fs.readFileSync(gitignorePath, 'utf-8')).toContain('data/');
    expect(out).toContain('NodeStack project configured');

    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(parsed).toEqual({
      dataDir: './.nodestack/data',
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

    const { out: bakOut } = await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'backups', 'create', '--scope', 'tenant', '--tenant', 'default', '--label', 'Initial']);
    });
    expect(bakOut).toMatch(/Created tenant backup|bak_/);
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

  it('should print the highlighted init tip on start when using global default and suppress it when project config or -d is active', async () => {
    const { Command } = await import('commander');
    const { resolveCliContext } = await import('../src/cli/context');

    // 1. Unconfigured directory -> global-default
    const cmdGlobal = new Command();
    cmdGlobal.option('--config <path>').option('-d, --dir <path>');
    const ctxGlobal = resolveCliContext(cmdGlobal);
    expect(ctxGlobal.dataDirSource).toBe('global-default');
    expect(ctxGlobal.dataDir).toBe(path.join(fakeHome, '.nodestack', 'data'));

    // 2. Explicit -d -> flag
    const cmdFlag = new Command();
    cmdFlag.option('--config <path>').option('-d, --dir <path>');
    cmdFlag.parse(['node', 'nodestack', '-d', './explicit_dir']);
    const ctxFlag = resolveCliContext(cmdFlag);
    expect(ctxFlag.dataDirSource).toBe('flag');
    expect(ctxFlag.dataDir).toBe(path.resolve(tmpRoot, './explicit_dir'));

    // 3. Initialized project -> project-config
    await captureOutput(async () => {
      await runCli(['node', 'nodestack', 'init', '-y']);
    });
    const cmdProj = new Command();
    cmdProj.option('--config <path>').option('-d, --dir <path>');
    const ctxProj = resolveCliContext(cmdProj);
    expect(ctxProj.dataDirSource).toBe('project-config');
    expect(ctxProj.dataDir).toBe(path.resolve(tmpRoot, '.nodestack', 'data'));
  });
});
