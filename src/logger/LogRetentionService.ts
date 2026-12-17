import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import * as crypto from 'crypto';
import { DatabaseService } from '../database/DatabaseService';
import { ConfigService } from '../core/config/ConfigService';
import {
  LOG_LEVEL_WEIGHT,
  LogLevel,
  LogRetentionPolicy,
  LogRetentionRunResult,
  UpdateLogRetentionPolicyDto,
} from './types';

const VALID_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error', 'fatal']);

export interface LogRetentionServiceOptions {
  config?: ConfigService;
  appName?: string;
  logsArchiveDir?: string;
  sweepIntervalMs?: number;
  batchSize?: number;
  maxBatchesPerSweep?: number;
  onBeforeSweep?: () => Promise<void>;
  autoStart?: boolean;
}

export class LogRetentionService {
  private policyCache = new Map<string, LogRetentionPolicy>();
  private seeded = false;
  private seedPromise?: Promise<void>;
  private sweepTimer?: NodeJS.Timeout;
  private activeSweep?: Promise<LogRetentionRunResult>;
  private lastSweepAt: string | null = null;
  private lastSweepResult: LogRetentionRunResult | null = null;

  private readonly batchSize: number;
  private readonly maxBatchesPerSweep: number;
  private readonly sweepIntervalMs: number;
  private readonly logsArchiveDir?: string;

  constructor(
    private db: DatabaseService,
    private options: LogRetentionServiceOptions = {}
  ) {
    this.batchSize = Math.max(50, Math.min(2000, options.batchSize ?? 500));
    this.maxBatchesPerSweep = Math.max(1, options.maxBatchesPerSweep ?? 20);
    this.sweepIntervalMs = options.sweepIntervalMs ?? 15 * 60 * 1000;

    if (options.logsArchiveDir) {
      this.logsArchiveDir = options.logsArchiveDir;
    } else if (options.config) {
      const appName = options.appName || 'default';
      this.logsArchiveDir =
        appName === 'default'
          ? path.join(options.config.dataDir, 'logs_archive')
          : options.config.getAppLogsArchiveDir(appName);
    }

    if (options.autoStart !== false) {
      this.start();
    }

    this.loadPoliciesSync();
  }

  public loadPoliciesSync(): void {
    try {
      if (!this.db.isOpen() || this.db.isDatabaseLocked()) return;
      if (this.db.dialect?.name !== 'sqlite') return;
      const driver = this.db.getDriver?.() as any;
      if (!driver || typeof driver.prepareSync !== 'function') return;

      const existing = driver.prepareSync('SELECT * FROM _log_policies').all();
      if (Array.isArray(existing) && existing.length > 0) {
        this.policyCache.clear();
        for (const row of existing) {
          const mapped = this.mapRow(row);
          this.policyCache.set(mapped.category, mapped);
        }
        this.seeded = true;
      }
    } catch {
      // Table might not exist yet during early construction before migrations run
    }
  }

  public start(): void {
    if (this.sweepTimer || this.sweepIntervalMs <= 0) return;
    this.sweepTimer = setInterval(() => {
      void this.runMaintenanceSweep().catch(() => {});
    }, this.sweepIntervalMs);
    if (this.sweepTimer.unref) {
      this.sweepTimer.unref();
    }
  }

  public async dispose(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    if (this.activeSweep) {
      try {
        await this.activeSweep;
      } catch {
        // ignore
      }
    }
  }

  public getLastSweepInfo(): { lastSweepAt: string | null; lastSweepResult: LogRetentionRunResult | null } {
    return {
      lastSweepAt: this.lastSweepAt,
      lastSweepResult: this.lastSweepResult,
    };
  }

  private getGlobalDefaults(): LogRetentionPolicy {
    const cfg = this.options.config;
    return {
      category: '*',
      enabled: true,
      minLevel: cfg?.logMinLevel ?? 'info',
      hotRetentionDays: cfg?.logHotRetentionDays ?? 7,
      archiveEnabled: true,
      archiveRetentionDays: cfg?.logArchiveRetentionDays ?? 30,
      sampleRate: 1,
      maxHotRows: cfg?.logMaxHotRows ?? 100000,
      maxArchiveRows: cfg?.logMaxArchiveRows ?? 500000,
      coldExportEnabled: cfg?.logColdExportEnabled ?? false,
      updated: new Date().toISOString(),
    };
  }

  private buildDefaultPolicies(): LogRetentionPolicy[] {
    const base = this.getGlobalDefaults();
    const now = new Date().toISOString();
    const categories: Array<Partial<LogRetentionPolicy> & { category: string }> = [
      { category: '*' },
      { category: 'http', hotRetentionDays: base.hotRetentionDays, archiveRetentionDays: base.archiveRetentionDays },
      { category: 'auth', hotRetentionDays: base.hotRetentionDays, archiveRetentionDays: Math.max(90, base.archiveRetentionDays) },
      { category: 'functions' },
      { category: 'flows' },
      { category: 'queue' },
      { category: 'cron' },
      { category: 'webhooks' },
      { category: 'plugins' },
      { category: 'system' },
      { category: 'sdk' },
    ];

    return categories.map((item) => ({
      ...base,
      ...item,
      updated: now,
    }));
  }

  public async ensurePoliciesLoaded(force = false): Promise<void> {
    if (!force && this.seeded && this.policyCache.size > 0) return;
    if (this.seedPromise) {
      await this.seedPromise;
      if (!force && this.seeded && this.policyCache.size > 0) return;
    }

    this.seedPromise = (async () => {
      try {
        if (!this.db.isOpen() || this.db.isDatabaseLocked()) return;
        const existing = await this.db.all<any>('SELECT * FROM _log_policies');
        if (!existing || existing.length === 0) {
          const defaults = this.buildDefaultPolicies();
          const cols = [
            'category',
            'enabled',
            'minLevel',
            'hotRetentionDays',
            'archiveEnabled',
            'archiveRetentionDays',
            'sampleRate',
            'maxHotRows',
            'maxArchiveRows',
            'coldExportEnabled',
            'updated',
          ];
          const sql = this.db.dialect.upsertSql('_log_policies', cols, 'category', []);
          for (const p of defaults) {
            await this.db.prepare(sql).run(
              p.category,
              p.enabled ? 1 : 0,
              p.minLevel,
              p.hotRetentionDays,
              p.archiveEnabled ? 1 : 0,
              p.archiveRetentionDays,
              p.sampleRate,
              p.maxHotRows,
              p.maxArchiveRows,
              p.coldExportEnabled ? 1 : 0,
              p.updated
            );
            this.policyCache.set(p.category, p);
          }
        } else {
          this.policyCache.clear();
          for (const row of existing) {
            const mapped = this.mapRow(row);
            this.policyCache.set(mapped.category, mapped);
          }
        }
        this.seeded = true;
      } catch {
        // Table might not exist yet during early init; keep fallback cache empty
      } finally {
        this.seedPromise = undefined;
      }
    })();

    await this.seedPromise;
  }

  public async getPolicies(): Promise<LogRetentionPolicy[]> {
    await this.ensurePoliciesLoaded();
    if (this.policyCache.size === 0) {
      return this.buildDefaultPolicies();
    }
    return Array.from(this.policyCache.values()).sort((a, b) => {
      if (a.category === '*') return -1;
      if (b.category === '*') return 1;
      return a.category.localeCompare(b.category);
    });
  }

  public getEffectivePolicySync(category: string): LogRetentionPolicy {
    const normalized = (category || 'system').trim().toLowerCase();
    const specific = this.policyCache.get(normalized);
    if (specific) return specific;
    const wildcard = this.policyCache.get('*');
    if (wildcard) return wildcard;
    return this.getGlobalDefaults();
  }

  public shouldAccept(category: string, level: LogLevel): { accepted: boolean; reason?: 'disabled' | 'level' | 'sampled' } {
    const policy = this.getEffectivePolicySync(category);
    if (!policy.enabled) {
      return { accepted: false, reason: 'disabled' };
    }
    const minWeight = LOG_LEVEL_WEIGHT[policy.minLevel] ?? LOG_LEVEL_WEIGHT.info;
    const entryWeight = LOG_LEVEL_WEIGHT[level] ?? LOG_LEVEL_WEIGHT.info;
    if (entryWeight < minWeight) {
      return { accepted: false, reason: 'level' };
    }
    if (policy.sampleRate < 1 && entryWeight < LOG_LEVEL_WEIGHT.warn) {
      if (policy.sampleRate <= 0 || Math.random() > policy.sampleRate) {
        return { accepted: false, reason: 'sampled' };
      }
    }
    return { accepted: true };
  }

  public async upsertPolicy(dto: UpdateLogRetentionPolicyDto): Promise<LogRetentionPolicy> {
    await this.ensurePoliciesLoaded();
    const category = String(dto.category || '').trim().toLowerCase();
    if (!category) {
      throw new Error('Policy category is required');
    }

    const current = this.policyCache.get(category) || this.policyCache.get('*') || this.getGlobalDefaults();
    const minLevel = dto.minLevel !== undefined ? dto.minLevel : current.minLevel;
    if (!VALID_LEVELS.has(minLevel)) {
      throw new Error(`Invalid minLevel '${minLevel}'`);
    }

    const hotRetentionDays = dto.hotRetentionDays !== undefined
      ? Math.max(0, Number(dto.hotRetentionDays))
      : current.hotRetentionDays;
    if (!Number.isFinite(hotRetentionDays)) {
      throw new Error('hotRetentionDays must be a finite non-negative number');
    }

    const archiveRetentionDays = dto.archiveRetentionDays !== undefined
      ? Math.max(0, Number(dto.archiveRetentionDays))
      : current.archiveRetentionDays;
    if (!Number.isFinite(archiveRetentionDays)) {
      throw new Error('archiveRetentionDays must be a finite non-negative number');
    }

    const sampleRate = dto.sampleRate !== undefined
      ? Math.max(0, Math.min(1, Number(dto.sampleRate)))
      : current.sampleRate;
    if (!Number.isFinite(sampleRate)) {
      throw new Error('sampleRate must be between 0 and 1');
    }

    const maxHotRows = dto.maxHotRows !== undefined
      ? (dto.maxHotRows === null ? null : Math.max(100, Math.floor(Number(dto.maxHotRows))))
      : current.maxHotRows;

    const maxArchiveRows = dto.maxArchiveRows !== undefined
      ? (dto.maxArchiveRows === null ? null : Math.max(100, Math.floor(Number(dto.maxArchiveRows))))
      : current.maxArchiveRows;

    const updatedPolicy: LogRetentionPolicy = {
      category,
      enabled: dto.enabled !== undefined ? Boolean(dto.enabled) : current.enabled,
      minLevel,
      hotRetentionDays,
      archiveEnabled: dto.archiveEnabled !== undefined ? Boolean(dto.archiveEnabled) : current.archiveEnabled,
      archiveRetentionDays,
      sampleRate,
      maxHotRows,
      maxArchiveRows,
      coldExportEnabled: dto.coldExportEnabled !== undefined ? Boolean(dto.coldExportEnabled) : current.coldExportEnabled,
      updated: new Date().toISOString(),
    };

    const cols = [
      'category',
      'enabled',
      'minLevel',
      'hotRetentionDays',
      'archiveEnabled',
      'archiveRetentionDays',
      'sampleRate',
      'maxHotRows',
      'maxArchiveRows',
      'coldExportEnabled',
      'updated',
    ];
    const updateCols = cols.filter((c) => c !== 'category');
    const sql = this.db.dialect.upsertSql('_log_policies', cols, 'category', updateCols);

    await this.db.prepare(sql).run(
      updatedPolicy.category,
      updatedPolicy.enabled ? 1 : 0,
      updatedPolicy.minLevel,
      updatedPolicy.hotRetentionDays,
      updatedPolicy.archiveEnabled ? 1 : 0,
      updatedPolicy.archiveRetentionDays,
      updatedPolicy.sampleRate,
      updatedPolicy.maxHotRows,
      updatedPolicy.maxArchiveRows,
      updatedPolicy.coldExportEnabled ? 1 : 0,
      updatedPolicy.updated
    );

    this.policyCache.set(updatedPolicy.category, updatedPolicy);
    return updatedPolicy;
  }

  public async runMaintenanceSweep(): Promise<LogRetentionRunResult> {
    if (this.activeSweep) {
      return await this.activeSweep;
    }

    const task = (async (): Promise<LogRetentionRunResult> => {
      const startMs = Date.now();
      const result: LogRetentionRunResult = {
        archivedCount: 0,
        purgedHotCount: 0,
        purgedArchiveCount: 0,
        exportedCount: 0,
        cappedHotCount: 0,
        durationMs: 0,
        coldExportFiles: [],
      };

      if (!this.db.isOpen() || this.db.isDatabaseLocked()) {
        return result;
      }

      if (this.options.onBeforeSweep) {
        try {
          await this.options.onBeforeSweep();
        } catch {
          // ignore
        }
      }

      await this.ensurePoliciesLoaded();
      const policies = await this.getPolicies();
      const globalPolicy = this.policyCache.get('*') || this.getGlobalDefaults();

      // 1. Purge expired debug logs directly from hot table (1 day max, never archived)
      const debugDays = Math.min(globalPolicy.hotRetentionDays, 1);
      const debugCutoff = new Date(Date.now() - debugDays * 86400000).toISOString();
      result.purgedHotCount += await this.deleteBatchLoop(
        '_logs',
        `level = ? AND created < ?`,
        ['debug', debugCutoff]
      );

      // 2. Discover distinct categories in _logs and apply per-category (or global) hot TTL
      const catRows = await this.db.all<{ category: string }>('SELECT DISTINCT category FROM _logs');
      const categories = new Set<string>(policies.map((p) => p.category).filter((c) => c !== '*'));
      for (const r of catRows || []) {
        if (r?.category) categories.add(r.category);
      }

      for (const category of categories) {
        const policy = this.getEffectivePolicySync(category);
        const hotCutoff = new Date(Date.now() - policy.hotRetentionDays * 86400000).toISOString();
        const whereSql = 'category = ? AND created < ?';
        const whereParams = [category, hotCutoff];

        if (policy.archiveEnabled && policy.archiveRetentionDays > 0) {
          result.archivedCount += await this.archiveBatchLoop(whereSql, whereParams);
        } else {
          result.purgedHotCount += await this.deleteBatchLoop('_logs', whereSql, whereParams);
        }
      }

      // 3. Enforce maxHotRows emergency ceiling
      const maxHotRows = globalPolicy.maxHotRows;
      if (maxHotRows !== null && maxHotRows > 0) {
        const countRow = await this.db.get<{ count: number }>('SELECT COUNT(*) as count FROM _logs');
        let currentCount = Number(countRow?.count || 0);
        let batches = 0;

        while (currentCount > maxHotRows && batches < this.maxBatchesPerSweep) {
          const excess = Math.min(this.batchSize, currentCount - maxHotRows);
          if (globalPolicy.archiveEnabled && globalPolicy.archiveRetentionDays > 0) {
            const moved = await this.archiveBatchOnce('1=1', [], excess);
            if (moved <= 0) break;
            result.archivedCount += moved;
            result.cappedHotCount += moved;
            currentCount -= moved;
          } else {
            const deleted = await this.deleteBatchOnce('_logs', '1=1', [], excess);
            if (deleted <= 0) break;
            result.purgedHotCount += deleted;
            result.cappedHotCount += deleted;
            currentCount -= deleted;
          }
          batches++;
        }
      }

      // 4. Purge / Cold-export expired rows from _logs_archive
      const archCatRows = await this.db.all<{ category: string }>('SELECT DISTINCT category FROM _logs_archive');
      const archCategories = new Set<string>(policies.map((p) => p.category).filter((c) => c !== '*'));
      for (const r of archCatRows || []) {
        if (r?.category) archCategories.add(r.category);
      }

      for (const category of archCategories) {
        const policy = this.getEffectivePolicySync(category);
        const archCutoff = new Date(Date.now() - policy.archiveRetentionDays * 86400000).toISOString();
        const coldExport = Boolean(policy.coldExportEnabled || globalPolicy.coldExportEnabled);
        const res = await this.purgeArchiveBatchLoop(
          'category = ? AND created < ?',
          [category, archCutoff],
          coldExport
        );
        result.purgedArchiveCount += res.deleted;
        result.exportedCount += res.exported;
        result.coldExportFiles.push(...res.files);
      }

      // 5. Enforce maxArchiveRows ceiling
      const maxArchiveRows = globalPolicy.maxArchiveRows;
      if (maxArchiveRows !== null && maxArchiveRows > 0) {
        const archCountRow = await this.db.get<{ count: number }>('SELECT COUNT(*) as count FROM _logs_archive');
        let archCount = Number(archCountRow?.count || 0);
        let batches = 0;

        while (archCount > maxArchiveRows && batches < this.maxBatchesPerSweep) {
          const excess = Math.min(this.batchSize, archCount - maxArchiveRows);
          const res = await this.purgeArchiveBatchOnce(
            '1=1',
            [],
            Boolean(globalPolicy.coldExportEnabled),
            excess
          );
          if (res.deleted <= 0) break;
          result.purgedArchiveCount += res.deleted;
          result.exportedCount += res.exported;
          if (res.file) result.coldExportFiles.push(res.file);
          archCount -= res.deleted;
          batches++;
        }
      }

      result.durationMs = Date.now() - startMs;
      this.lastSweepAt = new Date().toISOString();
      this.lastSweepResult = result;
      return result;
    })();

    this.activeSweep = task;
    try {
      return await task;
    } finally {
      if (this.activeSweep === task) {
        this.activeSweep = undefined;
      }
    }
  }

  private async archiveBatchLoop(whereSql: string, params: any[]): Promise<number> {
    let total = 0;
    for (let i = 0; i < this.maxBatchesPerSweep; i++) {
      const moved = await this.archiveBatchOnce(whereSql, params, this.batchSize);
      total += moved;
      if (moved < this.batchSize) break;
    }
    return total;
  }

  private async archiveBatchOnce(whereSql: string, params: any[], limit: number): Promise<number> {
    const selectSql = this.db.dialect.paginate(
      `SELECT id FROM _logs WHERE ${whereSql} ORDER BY created ASC`,
      limit,
      0
    );
    const idRows = await this.db.all<{ id: string }>(selectSql, ...params);
    if (!idRows || idRows.length === 0) return 0;

    const ids = idRows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(', ');
    const archivedAt = new Date().toISOString();

    await this.db.transaction(async (tx) => {
      await tx.prepare(`
        INSERT INTO _logs_archive (
          id, category, stream, level, message, traceId, requestId, appName,
          method, url, status, duration, ip, authId, authCollection, userAgent, data, created, archivedAt
        )
        SELECT
          id, category, stream, level, message, traceId, requestId, appName,
          method, url, status, duration, ip, authId, authCollection, userAgent, data, created, ?
        FROM _logs
        WHERE id IN (${placeholders})
      `).run(archivedAt, ...ids);

      await tx.prepare(`DELETE FROM _logs WHERE id IN (${placeholders})`).run(...ids);
    });

    return ids.length;
  }

  private async deleteBatchLoop(table: '_logs' | '_logs_archive', whereSql: string, params: any[]): Promise<number> {
    let total = 0;
    for (let i = 0; i < this.maxBatchesPerSweep; i++) {
      const deleted = await this.deleteBatchOnce(table, whereSql, params, this.batchSize);
      total += deleted;
      if (deleted < this.batchSize) break;
    }
    return total;
  }

  private async deleteBatchOnce(
    table: '_logs' | '_logs_archive',
    whereSql: string,
    params: any[],
    limit: number
  ): Promise<number> {
    const selectSql = this.db.dialect.paginate(
      `SELECT id FROM ${table} WHERE ${whereSql} ORDER BY created ASC`,
      limit,
      0
    );
    const idRows = await this.db.all<{ id: string }>(selectSql, ...params);
    if (!idRows || idRows.length === 0) return 0;

    const ids = idRows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(', ');
    const res = await this.db.prepare(`DELETE FROM ${table} WHERE id IN (${placeholders})`).run(...ids);
    return Number(res.changes || ids.length);
  }

  private async purgeArchiveBatchLoop(
    whereSql: string,
    params: any[],
    coldExport: boolean
  ): Promise<{ deleted: number; exported: number; files: string[] }> {
    let deleted = 0;
    let exported = 0;
    const files: string[] = [];

    for (let i = 0; i < this.maxBatchesPerSweep; i++) {
      const res = await this.purgeArchiveBatchOnce(whereSql, params, coldExport, this.batchSize);
      deleted += res.deleted;
      exported += res.exported;
      if (res.file) files.push(res.file);
      if (res.deleted < this.batchSize) break;
    }

    return { deleted, exported, files };
  }

  private async purgeArchiveBatchOnce(
    whereSql: string,
    params: any[],
    coldExport: boolean,
    limit: number
  ): Promise<{ deleted: number; exported: number; file?: string }> {
    const selectSql = this.db.dialect.paginate(
      `SELECT * FROM _logs_archive WHERE ${whereSql} ORDER BY created ASC`,
      limit,
      0
    );
    const rows = await this.db.all<any>(selectSql, ...params);
    if (!rows || rows.length === 0) {
      return { deleted: 0, exported: 0 };
    }

    let exported = 0;
    let exportFile: string | undefined;
    if (coldExport && this.logsArchiveDir) {
      exportFile = this.writeColdExportChunk(rows);
      exported = rows.length;
    }

    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(', ');
    const delRes = await this.db.prepare(`DELETE FROM _logs_archive WHERE id IN (${placeholders})`).run(...ids);

    return {
      deleted: Number(delRes.changes || ids.length),
      exported,
      file: exportFile,
    };
  }

  private writeColdExportChunk(rows: any[]): string {
    const dir = this.logsArchiveDir!;
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const day = new Date().toISOString().slice(0, 10);
    const stamp = Date.now();
    const rand = crypto.randomBytes(3).toString('hex');
    const fileName = `logs_${day}_${stamp}_${rand}.ndjson.gz`;
    const filePath = path.join(dir, fileName);

    const ndjson = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
    const gzBuffer = zlib.gzipSync(Buffer.from(ndjson, 'utf-8'));
    fs.writeFileSync(filePath, gzBuffer);
    return filePath;
  }

  private mapRow(row: any): LogRetentionPolicy {
    return {
      category: String(row.category),
      enabled: Boolean(Number(row.enabled ?? 1)),
      minLevel: (VALID_LEVELS.has(row.minLevel) ? row.minLevel : 'info') as LogLevel,
      hotRetentionDays: Number(row.hotRetentionDays ?? 7),
      archiveEnabled: Boolean(Number(row.archiveEnabled ?? 1)),
      archiveRetentionDays: Number(row.archiveRetentionDays ?? 30),
      sampleRate: Number(row.sampleRate ?? 1),
      maxHotRows: row.maxHotRows !== null && row.maxHotRows !== undefined ? Number(row.maxHotRows) : null,
      maxArchiveRows: row.maxArchiveRows !== null && row.maxArchiveRows !== undefined ? Number(row.maxArchiveRows) : null,
      coldExportEnabled: Boolean(Number(row.coldExportEnabled ?? 0)),
      updated: String(row.updated || ''),
    };
  }
}
