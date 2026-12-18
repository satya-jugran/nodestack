import { getBoolEnv, getIntEnv, getStringEnv, loadEnvFile } from '../../core/config/EnvLoader';
import {
  LoadedProjectConfig,
  loadProjectConfig,
  tryLoadProjectConfig,
} from '../../core/config/ProjectConfig';

export interface IConfigSource {
  readonly name: string;
  load(): Record<string, unknown>;
}

/**
 * Loads configuration values from `.env` + `process.env`.
 */
export class EnvConfigSource implements IConfigSource {
  public readonly name = 'env';

  constructor(private readonly envFilePath?: string) {}

  public load(): Record<string, unknown> {
    loadEnvFile(this.envFilePath);
    return {
      dataDir: getStringEnv('NODESTACK_DATA_DIR'),
      port: getIntEnv('NODESTACK_PORT', 0) || undefined,
      host: getStringEnv('NODESTACK_HOST'),
      corsOrigin: getStringEnv('NODESTACK_CORS_ORIGIN'),
      corsCredentials:
        process.env.NODESTACK_CORS_CREDENTIALS !== undefined
          ? getBoolEnv('NODESTACK_CORS_CREDENTIALS', false)
          : undefined,
      jwtSecret: getStringEnv('NODESTACK_JWT_SECRET'),
      role: getStringEnv('NODESTACK_ROLE'),
      region: getStringEnv('NODESTACK_REGION'),
    };
  }
}

/**
 * Loads configuration values from `.nodestack/config.json`.
 */
export class ProjectFileConfigSource implements IConfigSource {
  public readonly name = 'project-file';

  constructor(
    private readonly cwd: string = process.cwd(),
    private readonly explicitPath?: string
  ) {}

  public loadLoaded(): LoadedProjectConfig | null {
    if (this.explicitPath !== undefined) {
      return loadProjectConfig(this.cwd, this.explicitPath);
    }
    return tryLoadProjectConfig(this.cwd);
  }

  public load(): Record<string, unknown> {
    const loaded = this.loadLoaded();
    if (!loaded) return {};
    return {
      dataDir: loaded.resolvedDataDir,
      http: loaded.raw.http,
      app: loaded.raw.app,
      dev: loaded.raw.dev,
    };
  }
}
