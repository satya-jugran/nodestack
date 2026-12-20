import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const PROJECT_CONFIG_DIR = '.nodestack';
export const PROJECT_CONFIG_FILE = 'config.json';
export const PROJECT_DATA_DIR = './.nodestack/data';
export const SUPPORTED_CONFIG_KEYS = ['dataDir', 'http', 'app', 'dev'] as const;
export type ProjectConfigKey = (typeof SUPPORTED_CONFIG_KEYS)[number];

/**
 * Returns the global default data directory (`~/.nodestack/data`) used when
 * no `--dir` flag, `NODESTACK_DATA_DIR` env var, or local `.nodestack/config.json` is active.
 */
export function getGlobalDefaultDataDir(): string {
  return path.join(os.homedir(), PROJECT_CONFIG_DIR, 'data');
}

export interface NodeStackProjectConfig {
  dataDir: string;
  http?: string;
  app?: string;
  dev?: boolean;
}

export interface LoadedProjectConfig {
  configPath: string;
  projectRoot: string;
  raw: NodeStackProjectConfig;
  resolvedDataDir: string;
}

function getProjectRootForConfigPath(configPath: string): string {
  const parent = path.dirname(configPath);
  if (path.basename(parent) === PROJECT_CONFIG_DIR) {
    return path.dirname(parent);
  }
  return parent;
}

function resolveDataDir(projectRoot: string, dataDir: string): string {
  return path.isAbsolute(dataDir) ? path.normalize(dataDir) : path.resolve(projectRoot, dataDir);
}

function validateHttpValue(val: string): string {
  const trimmed = val.trim();
  if (!trimmed) {
    throw new Error("'http' must be a non-empty address (e.g. '0.0.0.0:8090' or '8090').");
  }
  if (trimmed.includes(':')) {
    const parts = trimmed.split(':');
    const portStr = parts[parts.length - 1];
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port in 'http' address '${trimmed}'. Expected 1-65535.`);
    }
  } else {
    const port = Number(trimmed);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid 'http' value '${trimmed}'. Expected 'host:port' or a port number.`);
    }
  }
  return trimmed;
}

function parseBooleanInput(rawValue: string | boolean): boolean {
  if (typeof rawValue === 'boolean') return rawValue;
  const normalized = String(rawValue).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  throw new Error(`Invalid boolean value '${rawValue}' for 'dev'. Expected true or false.`);
}

export function isSupportedConfigKey(key: string): key is ProjectConfigKey {
  return (SUPPORTED_CONFIG_KEYS as readonly string[]).includes(key);
}

/**
 * Finds `.nodestack/config.json` by walking upward from `startDir`,
 * or resolves an explicit config file path if provided.
 */
export function findProjectConfigPath(
  startDir: string = process.cwd(),
  explicitConfigPath?: string
): string | null {
  if (explicitConfigPath) {
    const resolved = path.resolve(startDir, explicitConfigPath);
    if (!fs.existsSync(resolved)) {
      return null;
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      const nested = path.join(resolved, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE);
      return fs.existsSync(nested) ? nested : null;
    }
    return resolved;
  }

  let currentDir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(currentDir, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }
    currentDir = parentDir;
  }
}

/**
 * Loads and validates `.nodestack/config.json`.
 * Throws if an explicit config path is missing or if the config JSON is invalid.
 * Returns `null` when no config file is discovered via upward search.
 */
export function loadProjectConfig(
  startDir: string = process.cwd(),
  explicitConfigPath?: string
): LoadedProjectConfig | null {
  if (explicitConfigPath) {
    const resolvedExplicit = path.resolve(startDir, explicitConfigPath);
    const foundExplicit = findProjectConfigPath(startDir, explicitConfigPath);
    if (!foundExplicit) {
      throw new Error(`NodeStack configuration file not found at '${resolvedExplicit}'.`);
    }
    return readAndValidateProjectConfig(foundExplicit);
  }

  const found = findProjectConfigPath(startDir);
  if (!found) {
    return null;
  }
  return readAndValidateProjectConfig(found);
}

/**
 * Best-effort project config loader for programmatic `new NodeStack()` defaults.
 */
export function tryLoadProjectConfig(startDir: string = process.cwd()): LoadedProjectConfig | null {
  try {
    return loadProjectConfig(startDir);
  } catch {
    return null;
  }
}

function readAndValidateProjectConfig(configPath: string): LoadedProjectConfig {
  let parsed: unknown;
  try {
    const content = fs.readFileSync(configPath, 'utf-8');
    parsed = JSON.parse(content);
  } catch (err: any) {
    throw new Error(`Failed to parse NodeStack config at '${configPath}': ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid NodeStack config at '${configPath}': expected a JSON object.`);
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.dataDir !== 'string' || !record.dataDir.trim()) {
    throw new Error(`Invalid NodeStack config at '${configPath}': 'dataDir' must be a non-empty string.`);
  }

  const raw: NodeStackProjectConfig = {
    dataDir: record.dataDir.trim(),
  };

  if (record.http !== undefined) {
    if (typeof record.http !== 'string' || !record.http.trim()) {
      throw new Error(`Invalid NodeStack config at '${configPath}': 'http' must be a non-empty string.`);
    }
    raw.http = record.http.trim();
  }

  if (record.app !== undefined) {
    if (typeof record.app !== 'string' || !record.app.trim()) {
      throw new Error(`Invalid NodeStack config at '${configPath}': 'app' must be a non-empty string.`);
    }
    raw.app = record.app.trim();
  }

  if (record.dev !== undefined) {
    if (typeof record.dev !== 'boolean') {
      throw new Error(`Invalid NodeStack config at '${configPath}': 'dev' must be a boolean.`);
    }
    raw.dev = record.dev;
  }

  const projectRoot = getProjectRootForConfigPath(configPath);
  return {
    configPath,
    projectRoot,
    raw,
    resolvedDataDir: resolveDataDir(projectRoot, raw.dataDir),
  };
}

function writeProjectConfig(configPath: string, raw: NodeStackProjectConfig): LoadedProjectConfig {
  const configDir = path.dirname(configPath);
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n', 'utf-8');

  if (path.basename(configDir) === PROJECT_CONFIG_DIR) {
    const gitignorePath = path.join(configDir, '.gitignore');
    if (!fs.existsSync(gitignorePath)) {
      fs.writeFileSync(gitignorePath, 'data/\n', 'utf-8');
    }
  }

  const projectRoot = getProjectRootForConfigPath(configPath);
  return {
    configPath,
    projectRoot,
    raw,
    resolvedDataDir: resolveDataDir(projectRoot, raw.dataDir),
  };
}

export interface InitProjectConfigOptions {
  force?: boolean;
  explicitConfigPath?: string;
}

/**
 * Initializes `.nodestack/config.json` in `targetDir` (or at `explicitConfigPath`).
 */
export function initProjectConfig(
  targetDir: string = process.cwd(),
  values: Partial<NodeStackProjectConfig> = {},
  options: InitProjectConfigOptions = {}
): LoadedProjectConfig {
  const resolvedTarget = path.resolve(targetDir);
  const configPath = options.explicitConfigPath
    ? path.resolve(resolvedTarget, options.explicitConfigPath)
    : path.join(resolvedTarget, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE);

  if (fs.existsSync(configPath) && !options.force) {
    throw new Error(
      `NodeStack configuration already exists at '${configPath}'. Use --force to overwrite.`
    );
  }

  const dataDir = (values.dataDir ?? PROJECT_DATA_DIR).trim();
  if (!dataDir) {
    throw new Error("'dataDir' must be a non-empty path.");
  }

  const raw: NodeStackProjectConfig = {
    dataDir,
    http: values.http !== undefined ? validateHttpValue(values.http) : '0.0.0.0:8090',
    app: values.app !== undefined ? values.app.trim() || 'default' : 'default',
  };

  if (values.dev !== undefined) {
    raw.dev = Boolean(values.dev);
  }

  return writeProjectConfig(configPath, raw);
}

/**
 * Updates a single supported key in an existing `.nodestack/config.json`.
 */
export function setProjectConfigValue(
  configPath: string,
  key: string,
  rawValue: string | boolean
): LoadedProjectConfig {
  if (!isSupportedConfigKey(key)) {
    throw new Error(
      `Unknown config key '${key}'. Supported keys: ${SUPPORTED_CONFIG_KEYS.join(', ')}.`
    );
  }

  const loaded = readAndValidateProjectConfig(configPath);
  const updated: NodeStackProjectConfig = { ...loaded.raw };

  if (key === 'dataDir') {
    const val = String(rawValue).trim();
    if (!val) {
      throw new Error("'dataDir' must be a non-empty path.");
    }
    updated.dataDir = val;
  } else if (key === 'http') {
    updated.http = validateHttpValue(String(rawValue));
  } else if (key === 'app') {
    const val = String(rawValue).trim();
    if (!val) {
      throw new Error("'app' must be a non-empty application slug.");
    }
    updated.app = val;
  } else if (key === 'dev') {
    updated.dev = parseBooleanInput(rawValue);
  }

  return writeProjectConfig(configPath, updated);
}

/**
 * Removes an optional key from an existing `.nodestack/config.json`.
 */
export function unsetProjectConfigValue(configPath: string, key: string): LoadedProjectConfig {
  if (!isSupportedConfigKey(key)) {
    throw new Error(
      `Unknown config key '${key}'. Supported keys: ${SUPPORTED_CONFIG_KEYS.join(', ')}.`
    );
  }

  if (key === 'dataDir') {
    throw new Error("'dataDir' is required and cannot be unset. Use 'nodestack config set dataDir <path>' to update it.");
  }

  const loaded = readAndValidateProjectConfig(configPath);
  const updated: NodeStackProjectConfig = { ...loaded.raw };
  delete updated[key];

  return writeProjectConfig(configPath, updated);
}
