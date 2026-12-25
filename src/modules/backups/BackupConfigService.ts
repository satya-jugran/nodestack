import * as crypto from 'node:crypto';
import { ErrorCode } from '@nodestackapp/contracts';
import type { ConfigService } from '../../kernel/config/ConfigService';
import type { ISecretVault } from '../../kernel/crypto/AesGcmCryptoService';
import { AppError, NotFoundError, ValidationError } from '../../kernel/errors/AppError';
import { generateId } from '../../kernel/id';
import { CronParser } from '../../kernel/time/CronParser';
import type { IDatabaseDriver } from '../datastore/database/drivers/IDatabaseDriver';
import { BackupJournalManager } from './BackupJournalManager';
import type { BackupService } from './BackupService';
import { RetentionEngine } from './RetentionEngine';
import type { BackupRetentionPolicy, BackupS3Config, BackupTargetName } from './types';

export interface HostBackupSchedule {
  readonly id: string;
  readonly name: string;
  readonly cronExpression: string;
  readonly timezone: string;
  readonly enabled: boolean;
  readonly targets?: BackupTargetName[];
  readonly includeFiles?: boolean;
  readonly includeEphemeralTables?: boolean;
  readonly pin?: boolean;
  readonly label?: string;
  readonly retention?: BackupRetentionPolicy;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastStatus: 'succeeded' | 'failed' | null;
  readonly lastJobId: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateHostBackupScheduleDto {
  readonly name: string;
  readonly cronExpression: string;
  readonly timezone?: string;
  readonly enabled?: boolean;
  readonly targets?: BackupTargetName[];
  readonly includeFiles?: boolean;
  readonly includeEphemeralTables?: boolean;
  readonly pin?: boolean;
  readonly label?: string;
  readonly retention?: BackupRetentionPolicy;
}

export type UpdateHostBackupScheduleDto = Partial<CreateHostBackupScheduleDto>;

interface StoredBackupConfigRecord {
  targets?: BackupTargetName[];
  s3?: {
    bucket: string;
    region: string;
    endpoint?: string;
    accessKeyId: string;
    secretAccessKeyEncrypted?: string;
    sessionTokenEncrypted?: string;
    forcePathStyle?: boolean;
    prefix?: string;
  };
  retention?: BackupRetentionPolicy;
  includeFiles?: boolean;
  includeEphemeralTables?: boolean;
}

export interface PublicBackupConfigView {
  readonly tier1: {
    readonly source: 'env';
    readonly readOnly: true;
    readonly backupDir: string;
    readonly preferReplica: boolean;
    readonly allowedInternalHosts: readonly string[];
  };
  readonly tier2: {
    readonly source: 'env' | 'database';
    readonly targetsLockedByEnv: boolean;
    readonly s3LockedByEnv: boolean;
    readonly targets: readonly BackupTargetName[];
    readonly s3: {
      readonly configured: boolean;
      readonly bucket?: string;
      readonly region?: string;
      readonly endpoint?: string;
      readonly accessKeyId?: string;
      readonly secretAccessKey?: '[REDACTED]';
      readonly sessionToken?: '[REDACTED]';
      readonly forcePathStyle?: boolean;
      readonly prefix?: string;
    };
  };
  readonly tier3: {
    readonly source: 'database';
    readonly includeFiles: boolean;
    readonly includeEphemeralTables: boolean;
    readonly retention: Required<
      Pick<BackupRetentionPolicy, 'keepLast' | 'maxAgeDays' | 'compactEveryDeltas'>
    > &
      Pick<BackupRetentionPolicy, 'keepDaily' | 'keepWeekly' | 'keepMonthly'>;
  };
}

export interface UpdateBackupConfigDto {
  readonly targets?: readonly BackupTargetName[];
  readonly s3?: {
    readonly bucket?: string;
    readonly region?: string;
    readonly endpoint?: string;
    readonly accessKeyId?: string;
    readonly secretAccessKey?: string;
    readonly sessionToken?: string;
    readonly forcePathStyle?: boolean;
    readonly prefix?: string;
  } | null;
  readonly includeFiles?: boolean;
  readonly includeEphemeralTables?: boolean;
  readonly retention?: BackupRetentionPolicy;
  // Rejected with 409/400 if caller tries to mutate Tier 1 env-only boundaries via API
  readonly backupDir?: string;
  readonly allowedInternalHosts?: readonly string[];
  readonly preferReplica?: boolean;
}

/**
 * 3-Tier Backup Configuration & Host Schedule Store (CRD §8.2).
 *
 * - **Tier 1 (`.env` ONLY):** `backupDir`, `allowedInternalHosts`, `preferReplica` (always read-only via API/UI).
 * - **Tier 2 (Layered `.env` > DB):** `targets` and S3 credentials. When set via `.env`, locks Admin UI
 *   (`source: 'env'`, `PUT /config` rejected with `409 Conflict`). When unset in `.env`, persisted in
 *   `system._params` with secrets encrypted via `ISecretVault` and always returned as `'[REDACTED]'`.
 * - **Tier 3 (DB ONLY):** Retention policies, `compactEveryDeltas`, `includeFiles`, `includeEphemeralTables`,
 *   and host backup cron schedules.
 */
export class BackupConfigService {
  public static readonly CONFIG_PARAM_KEY = '_backup_config_v1';
  public static readonly HOST_SCHEDULES_PARAM_KEY = '_backup_host_schedules_v1';
  private static readonly VAULT_CONTEXT = 'nodestack-backup-s3-secret-v1';

  private readonly config: ConfigService;
  private readonly secretVault: ISecretVault;
  private readonly getSystemDriver: () => IDatabaseDriver;
  private readonly env: NodeJS.ProcessEnv;

  constructor(params: {
    readonly config: ConfigService;
    readonly secretVault?: ISecretVault;
    readonly getSystemDriver: () => IDatabaseDriver;
    readonly env?: NodeJS.ProcessEnv;
  }) {
    this.config = params.config;
    this.secretVault = params.secretVault || params.config.getSecretVault();
    this.getSystemDriver = params.getSystemDriver;
    this.env = params.env || process.env;
  }

  public isTargetsLockedByEnv(): boolean {
    return Boolean((this.env.NODESTACK_BACKUP_TARGETS || '').trim());
  }

  public isS3LockedByEnv(): boolean {
    const keys = [
      'NODESTACK_BACKUP_S3_BUCKET',
      'NODESTACK_BACKUP_S3_ACCESS_KEY_ID',
      'NODESTACK_BACKUP_S3_SECRET_ACCESS_KEY',
      'NODESTACK_BACKUP_S3_ENDPOINT',
      'NODESTACK_BACKUP_S3_REGION',
      'NODESTACK_S3_BUCKET',
      'NODESTACK_S3_ACCESS_KEY_ID',
      'NODESTACK_S3_SECRET_ACCESS_KEY',
    ];
    return keys.some((k) => Boolean((this.env[k] || '').trim()));
  }

  /**
   * Synchronizes stored DB-tier S3/target/retention settings onto a live `BackupService` instance
   * (honoring `.env` precedence whenever Tier 2 env vars are set).
   */
  public async applyToBackupService(backupService: BackupService): Promise<void> {
    const stored = await this.readStoredConfig();
    if (!this.isS3LockedByEnv() && stored.s3?.bucket && stored.s3.accessKeyId && stored.s3.secretAccessKeyEncrypted) {
      const secretAccessKey = this.decryptSecret(stored.s3.secretAccessKeyEncrypted);
      const sessionToken = stored.s3.sessionTokenEncrypted
        ? this.decryptSecret(stored.s3.sessionTokenEncrypted)
        : undefined;
      if (secretAccessKey) {
        const s3Cfg: BackupS3Config = {
          bucket: stored.s3.bucket,
          region: stored.s3.region || 'us-east-1',
          endpoint: stored.s3.endpoint,
          accessKeyId: stored.s3.accessKeyId,
          secretAccessKey,
          sessionToken: sessionToken ?? undefined,
          forcePathStyle: stored.s3.forcePathStyle,
          prefix: stored.s3.prefix || 'backups',
          allowedInternalHosts: this.config.s3AllowedInternalHosts,
        };
        backupService.configureS3(s3Cfg);
      }
    }

    if (!this.isTargetsLockedByEnv() && stored.targets && stored.targets.length > 0) {
      backupService.setDefaultTargets(stored.targets);
    }

    if (stored.retention?.compactEveryDeltas !== undefined) {
      backupService.setCompactEveryDeltas(stored.retention.compactEveryDeltas);
    }
  }

  public async getPublicConfig(): Promise<PublicBackupConfigView> {
    const stored = await this.readStoredConfig();
    const targetsLockedByEnv = this.isTargetsLockedByEnv();
    const s3LockedByEnv = this.isS3LockedByEnv();

    const envTargets = this.parseEnvTargets();
    const targets: BackupTargetName[] = targetsLockedByEnv
      ? envTargets
      : stored.targets && stored.targets.length > 0
        ? stored.targets
        : ['local'];

    let s3View: PublicBackupConfigView['tier2']['s3'];
    if (s3LockedByEnv) {
      const bucket = (this.env.NODESTACK_BACKUP_S3_BUCKET || this.env.NODESTACK_S3_BUCKET || '').trim();
      const accessKeyId = (
        this.env.NODESTACK_BACKUP_S3_ACCESS_KEY_ID ||
        this.env.NODESTACK_S3_ACCESS_KEY_ID ||
        ''
      ).trim();
      const secretSet = Boolean(
        (this.env.NODESTACK_BACKUP_S3_SECRET_ACCESS_KEY || this.env.NODESTACK_S3_SECRET_ACCESS_KEY || '').trim()
      );
      const endpoint = (this.env.NODESTACK_BACKUP_S3_ENDPOINT || this.env.NODESTACK_S3_ENDPOINT || '').trim() || undefined;
      const region = (this.env.NODESTACK_BACKUP_S3_REGION || this.env.NODESTACK_S3_REGION || 'us-east-1').trim();
      const prefix = (this.env.NODESTACK_BACKUP_S3_PREFIX || 'backups').trim() || 'backups';
      const rawForce = this.env.NODESTACK_BACKUP_S3_FORCE_PATH_STYLE ?? this.env.NODESTACK_S3_FORCE_PATH_STYLE;
      const forcePathStyle =
        rawForce !== undefined && rawForce.trim() !== ''
          ? ['true', '1', 'yes'].includes(rawForce.trim().toLowerCase())
          : Boolean(endpoint);
      s3View = {
        configured: Boolean(bucket && accessKeyId && secretSet),
        ...(bucket ? { bucket } : {}),
        region,
        ...(endpoint ? { endpoint } : {}),
        ...(accessKeyId ? { accessKeyId: this.maskKeyId(accessKeyId) } : {}),
        ...(secretSet ? { secretAccessKey: '[REDACTED]' } : {}),
        forcePathStyle,
        prefix,
      };
    } else if (stored.s3?.bucket) {
      s3View = {
        configured: Boolean(stored.s3.bucket && stored.s3.accessKeyId && stored.s3.secretAccessKeyEncrypted),
        bucket: stored.s3.bucket,
        region: stored.s3.region || 'us-east-1',
        ...(stored.s3.endpoint ? { endpoint: stored.s3.endpoint } : {}),
        accessKeyId: this.maskKeyId(stored.s3.accessKeyId),
        ...(stored.s3.secretAccessKeyEncrypted ? { secretAccessKey: '[REDACTED]' } : {}),
        ...(stored.s3.sessionTokenEncrypted ? { sessionToken: '[REDACTED]' } : {}),
        forcePathStyle: stored.s3.forcePathStyle,
        prefix: stored.s3.prefix || 'backups',
      };
    } else {
      s3View = { configured: false };
    }

    const rawPreferReplica = (this.env.NODESTACK_BACKUP_PREFER_REPLICA || '').trim().toLowerCase();
    const preferReplica =
      rawPreferReplica !== ''
        ? ['true', '1', 'yes'].includes(rawPreferReplica)
        : Boolean(this.config.backupPreferReplica);

    return {
      tier1: {
        source: 'env',
        readOnly: true,
        backupDir: this.config.backupsDir,
        preferReplica,
        allowedInternalHosts: [...this.config.s3AllowedInternalHosts],
      },
      tier2: {
        source: targetsLockedByEnv || s3LockedByEnv ? 'env' : 'database',
        targetsLockedByEnv,
        s3LockedByEnv,
        targets,
        s3: s3View,
      },
      tier3: {
        source: 'database',
        includeFiles: stored.includeFiles !== false,
        includeEphemeralTables: Boolean(stored.includeEphemeralTables),
        retention: {
          keepLast: stored.retention?.keepLast ?? RetentionEngine.DEFAULT_KEEP_LAST,
          maxAgeDays: stored.retention?.maxAgeDays ?? RetentionEngine.DEFAULT_MAX_AGE_DAYS,
          compactEveryDeltas:
            stored.retention?.compactEveryDeltas ?? RetentionEngine.DEFAULT_COMPACT_EVERY_DELTAS,
          ...(stored.retention?.keepDaily !== undefined ? { keepDaily: stored.retention.keepDaily } : {}),
          ...(stored.retention?.keepWeekly !== undefined ? { keepWeekly: stored.retention.keepWeekly } : {}),
          ...(stored.retention?.keepMonthly !== undefined ? { keepMonthly: stored.retention.keepMonthly } : {}),
        },
      },
    };
  }

  public async updateConfig(
    dto: UpdateBackupConfigDto,
    backupService?: BackupService
  ): Promise<PublicBackupConfigView> {
    // Tier 1 boundaries are strictly .env-only (reject API mutation attempts with 409)
    if (
      dto.backupDir !== undefined ||
      dto.allowedInternalHosts !== undefined ||
      dto.preferReplica !== undefined
    ) {
      throw new AppError(
        'Tier 1 infrastructure boundaries (backupDir, allowedInternalHosts, preferReplica) are .env-only and cannot be modified via API',
        409,
        undefined,
        ErrorCode.CONFLICT
      );
    }

    if (dto.targets !== undefined && this.isTargetsLockedByEnv()) {
      throw new AppError(
        'Backup targets are locked by NODESTACK_BACKUP_TARGETS in .env and cannot be modified via API',
        409,
        undefined,
        ErrorCode.CONFLICT
      );
    }

    if (dto.s3 !== undefined && this.isS3LockedByEnv()) {
      throw new AppError(
        'Backup S3 configuration is locked by .env variables (NODESTACK_BACKUP_S3_* / NODESTACK_S3_*) and cannot be modified via API',
        409,
        undefined,
        ErrorCode.CONFLICT
      );
    }

    const current = await this.readStoredConfig();
    const next: StoredBackupConfigRecord = { ...current };

    if (dto.targets !== undefined) {
      const cleaned = dto.targets.filter((t): t is BackupTargetName => t === 'local' || t === 's3');
      if (cleaned.length === 0) {
        throw new ValidationError('targets must include at least one of: local, s3');
      }
      next.targets = Array.from(new Set(cleaned));
    }

    if (dto.s3 === null) {
      delete next.s3;
    } else if (dto.s3 !== undefined) {
      const bucket = (dto.s3.bucket ?? current.s3?.bucket ?? '').trim();
      const region = (dto.s3.region ?? current.s3?.region ?? 'us-east-1').trim() || 'us-east-1';
      const accessKeyId = (dto.s3.accessKeyId ?? current.s3?.accessKeyId ?? '').trim();
      const endpoint =
        dto.s3.endpoint !== undefined
          ? dto.s3.endpoint.trim() || undefined
          : current.s3?.endpoint;
      const prefix =
        (dto.s3.prefix ?? current.s3?.prefix ?? 'backups').trim() || 'backups';
      const forcePathStyle =
        dto.s3.forcePathStyle !== undefined
          ? dto.s3.forcePathStyle
          : current.s3?.forcePathStyle ?? Boolean(endpoint);

      let secretEnc = current.s3?.secretAccessKeyEncrypted;
      if (dto.s3.secretAccessKey && dto.s3.secretAccessKey !== '[REDACTED]') {
        secretEnc = this.encryptSecret(dto.s3.secretAccessKey);
      }

      let tokenEnc = current.s3?.sessionTokenEncrypted;
      if (dto.s3.sessionToken !== undefined) {
        if (!dto.s3.sessionToken) {
          tokenEnc = undefined;
        } else if (dto.s3.sessionToken !== '[REDACTED]') {
          tokenEnc = this.encryptSecret(dto.s3.sessionToken);
        }
      }

      if (!bucket || !accessKeyId || !secretEnc) {
        throw new ValidationError('S3 backup config requires bucket, accessKeyId, and secretAccessKey');
      }

      next.s3 = {
        bucket,
        region,
        ...(endpoint ? { endpoint } : {}),
        accessKeyId,
        secretAccessKeyEncrypted: secretEnc,
        ...(tokenEnc ? { sessionTokenEncrypted: tokenEnc } : {}),
        forcePathStyle,
        prefix,
      };
    }

    if (dto.includeFiles !== undefined) {
      next.includeFiles = Boolean(dto.includeFiles);
    }
    if (dto.includeEphemeralTables !== undefined) {
      next.includeEphemeralTables = Boolean(dto.includeEphemeralTables);
    }
    if (dto.retention !== undefined) {
      next.retention = {
        ...(current.retention || {}),
        ...dto.retention,
      };
    }

    await this.writeSystemParam(BackupConfigService.CONFIG_PARAM_KEY, JSON.stringify(next));
    if (backupService) {
      if (dto.s3 === null && !this.isS3LockedByEnv()) {
        backupService.clearS3();
      }
      await this.applyToBackupService(backupService);
    }
    return await this.getPublicConfig();
  }

  // --- Tier 3 Host Backup Schedules (`system._params`) ---

  public async listHostSchedules(): Promise<HostBackupSchedule[]> {
    const raw = await this.readSystemParam(BackupConfigService.HOST_SCHEDULES_PARAM_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as HostBackupSchedule[]) : [];
    } catch {
      return [];
    }
  }

  public async createHostSchedule(dto: CreateHostBackupScheduleDto): Promise<HostBackupSchedule> {
    const name = (dto.name || '').trim();
    if (!name) throw new ValidationError('Schedule name is required');
    const cronExpression = (dto.cronExpression || '').trim();
    const timezone = (dto.timezone || 'UTC').trim() || 'UTC';
    const nextRun = CronParser.getNextRun(cronExpression, timezone, new Date());
    if (!nextRun) {
      throw new ValidationError(`Invalid cronExpression '${cronExpression}'`);
    }

    const now = new Date().toISOString();
    const enabled = dto.enabled !== false;
    const schedule: HostBackupSchedule = {
      id: generateId('crn'),
      name,
      cronExpression,
      timezone,
      enabled,
      ...(dto.targets ? { targets: [...dto.targets] } : {}),
      includeFiles: dto.includeFiles !== false,
      includeEphemeralTables: Boolean(dto.includeEphemeralTables),
      pin: Boolean(dto.pin),
      ...(dto.label ? { label: dto.label } : {}),
      ...(dto.retention ? { retention: { ...dto.retention } } : {}),
      nextRunAt: enabled ? nextRun.date.toISOString() : null,
      lastRunAt: null,
      lastStatus: null,
      lastJobId: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };

    const existing = await this.listHostSchedules();
    existing.push(schedule);
    await this.writeSystemParam(
      BackupConfigService.HOST_SCHEDULES_PARAM_KEY,
      JSON.stringify(existing)
    );
    return schedule;
  }

  public async updateHostSchedule(
    id: string,
    dto: UpdateHostBackupScheduleDto
  ): Promise<HostBackupSchedule> {
    const schedules = await this.listHostSchedules();
    const idx = schedules.findIndex((s) => s.id === id);
    if (idx < 0) {
      throw new NotFoundError(`Host backup schedule '${id}' not found`);
    }
    const prev = schedules[idx];
    const cronExpression = (dto.cronExpression ?? prev.cronExpression).trim();
    const timezone = (dto.timezone ?? prev.timezone).trim() || 'UTC';
    const enabled = dto.enabled !== undefined ? Boolean(dto.enabled) : prev.enabled;
    const nextRun = enabled ? CronParser.getNextRun(cronExpression, timezone, new Date()) : null;
    if (enabled && !nextRun) {
      throw new ValidationError(`Invalid cronExpression '${cronExpression}'`);
    }

    const updated: HostBackupSchedule = {
      ...prev,
      name: dto.name !== undefined ? dto.name.trim() || prev.name : prev.name,
      cronExpression,
      timezone,
      enabled,
      targets: dto.targets !== undefined ? [...dto.targets] : prev.targets,
      includeFiles: dto.includeFiles !== undefined ? dto.includeFiles : prev.includeFiles,
      includeEphemeralTables:
        dto.includeEphemeralTables !== undefined
          ? dto.includeEphemeralTables
          : prev.includeEphemeralTables,
      pin: dto.pin !== undefined ? dto.pin : prev.pin,
      label: dto.label !== undefined ? dto.label : prev.label,
      retention: dto.retention !== undefined ? { ...dto.retention } : prev.retention,
      nextRunAt: nextRun ? nextRun.date.toISOString() : null,
      updatedAt: new Date().toISOString(),
    };
    schedules[idx] = updated;
    await this.writeSystemParam(
      BackupConfigService.HOST_SCHEDULES_PARAM_KEY,
      JSON.stringify(schedules)
    );
    return updated;
  }

  public async deleteHostSchedule(id: string): Promise<boolean> {
    const schedules = await this.listHostSchedules();
    const filtered = schedules.filter((s) => s.id !== id);
    if (filtered.length === schedules.length) {
      throw new NotFoundError(`Host backup schedule '${id}' not found`);
    }
    await this.writeSystemParam(
      BackupConfigService.HOST_SCHEDULES_PARAM_KEY,
      JSON.stringify(filtered)
    );
    return true;
  }

  public async recordHostScheduleRun(
    id: string,
    update: {
      readonly status: 'succeeded' | 'failed';
      readonly jobId?: string | null;
      readonly error?: string | null;
      readonly nextRunAt: string | null;
    }
  ): Promise<void> {
    const schedules = await this.listHostSchedules();
    const idx = schedules.findIndex((s) => s.id === id);
    if (idx < 0) return;
    const now = new Date().toISOString();
    schedules[idx] = {
      ...schedules[idx],
      lastRunAt: now,
      lastStatus: update.status,
      lastJobId: update.jobId ?? schedules[idx].lastJobId,
      lastError: update.error ?? null,
      nextRunAt: update.nextRunAt,
      updatedAt: now,
    };
    await this.writeSystemParam(
      BackupConfigService.HOST_SCHEDULES_PARAM_KEY,
      JSON.stringify(schedules)
    );
  }

  private async readStoredConfig(): Promise<StoredBackupConfigRecord> {
    const raw = await this.readSystemParam(BackupConfigService.CONFIG_PARAM_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as StoredBackupConfigRecord) : {};
    } catch {
      return {};
    }
  }

  private async readSystemParam(key: string): Promise<string | null> {
    try {
      const drv = this.getSystemDriver();
      const row = await drv
        .prepare('SELECT value FROM _params WHERE key = ?')
        .get<{ value: string }>(key);
      return row?.value ?? null;
    } catch {
      return null;
    }
  }

  private async writeSystemParam(key: string, value: string): Promise<void> {
    const drv = this.getSystemDriver();
    await BackupJournalManager.ensureParamsTable(drv);
    const sql = drv.dialect.upsertSql('_params', ['key', 'value'], 'key', ['value']);
    await drv.prepare(sql).run(key, value);
  }

  private encryptSecret(plaintext: string): string {
    return this.secretVault.encryptSecret(plaintext, BackupConfigService.VAULT_CONTEXT);
  }

  private decryptSecret(ciphertext: string): string | null {
    try {
      return this.secretVault.decryptSecret(ciphertext, BackupConfigService.VAULT_CONTEXT);
    } catch {
      return null;
    }
  }

  private maskKeyId(raw: string): string {
    if (!raw) return '';
    if (raw.length <= 6) return '***';
    return `${raw.slice(0, 4)}***${raw.slice(-2)}`;
  }

  private parseEnvTargets(): BackupTargetName[] {
    const raw = (this.env.NODESTACK_BACKUP_TARGETS || 'local').trim().toLowerCase();
    const parsed = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is BackupTargetName => s === 'local' || s === 's3');
    return parsed.length > 0 ? Array.from(new Set(parsed)) : ['local'];
  }
}
