import { BaseService } from './BaseService';
import type {
  BackupConfigView,
  BackupCreateOptions,
  BackupErasureRequest,
  BackupHostSchedule,
  BackupJobResponse,
  BackupListResponse,
  BackupRestoreResult,
  BackupRetentionPolicy,
  BackupTopologyView,
  SendOptions,
} from '../types';

/**
 * First-party client service for NodeStack v3.1 Incremental-Forever Backups,
 * S3 Offload, Host Schedules, and Compliance Erasures (Data Plane + Control Plane).
 */
export class BackupService extends BaseService {
  private get tenantBackupsPrefix(): string {
    return this.tenantPath('datastore', '/backups');
  }

  private get controlBackupsPrefix(): string {
    return this.controlPath('/backups');
  }

  // --- Tenant Data Plane Backups ---

  public async list(
    query?: { source?: 'local' | 's3' | 'all' },
    options: SendOptions = {}
  ): Promise<BackupListResponse> {
    return this.send<BackupListResponse>(this.tenantBackupsPrefix, {
      method: 'GET',
      query,
      ...options,
    });
  }

  public async create(
    dto: BackupCreateOptions & { wait?: boolean; idempotencyKey?: string } = {}
  ): Promise<BackupJobResponse> {
    const { wait, idempotencyKey, ...body } = dto;
    return this.send<BackupJobResponse>(this.tenantBackupsPrefix, {
      method: 'POST',
      body,
      query: wait ? { wait: 'true' } : undefined,
      idempotencyKey,
    });
  }

  public async getJob(jobId: string, options: SendOptions = {}): Promise<BackupJobResponse> {
    return this.send<BackupJobResponse>(
      `${this.tenantBackupsPrefix}/jobs/${encodeURIComponent(jobId)}`,
      { method: 'GET', ...options }
    );
  }

  public async inspect(
    backupId: string,
    query?: { source?: 'local' | 's3'; limit?: number },
    options: SendOptions = {}
  ): Promise<any> {
    return this.send<any>(`${this.tenantBackupsPrefix}/${encodeURIComponent(backupId)}`, {
      method: 'GET',
      query,
      ...options,
    });
  }

  public async compact(
    dto: { backupId?: string; targets?: string[]; wait?: boolean } = {}
  ): Promise<BackupJobResponse> {
    const { wait, ...body } = dto;
    return this.send<BackupJobResponse>(`${this.tenantBackupsPrefix}/compact`, {
      method: 'POST',
      body,
      query: wait ? { wait: 'true' } : undefined,
    });
  }

  public async gc(
    dto: { policy?: BackupRetentionPolicy; targets?: string[]; wait?: boolean } = {}
  ): Promise<BackupJobResponse> {
    const { wait, ...body } = dto;
    return this.send<BackupJobResponse>(`${this.tenantBackupsPrefix}/gc`, {
      method: 'POST',
      body,
      query: wait ? { wait: 'true' } : undefined,
    });
  }

  public async restore(
    backupId: string,
    body: { source?: 'local' | 's3'; includeFiles?: boolean; confirm?: boolean } = { confirm: true }
  ): Promise<BackupRestoreResult> {
    return this.send<BackupRestoreResult>(
      `${this.tenantBackupsPrefix}/${encodeURIComponent(backupId)}/restore`,
      { method: 'POST', body }
    );
  }

  public async delete(
    backupId: string,
    query?: { targets?: string; includePinned?: boolean }
  ): Promise<void> {
    await this.send<void>(`${this.tenantBackupsPrefix}/${encodeURIComponent(backupId)}`, {
      method: 'DELETE',
      query,
    });
  }

  public async listErasures(options: SendOptions = {}): Promise<{ items: any[]; totalItems: number }> {
    return this.send<{ items: any[]; totalItems: number }>(`${this.tenantBackupsPrefix}/erasures`, {
      method: 'GET',
      ...options,
    });
  }

  public async createErasure(dto: BackupErasureRequest): Promise<any> {
    return this.send<any>(`${this.tenantBackupsPrefix}/erasures`, {
      method: 'POST',
      body: dto,
    });
  }

  // --- Control Plane Host Backups, 3-Tier Config & Host Schedules (Super-Admin) ---

  public async getConfig(options: SendOptions = {}): Promise<BackupConfigView> {
    return this.send<BackupConfigView>(`${this.controlBackupsPrefix}/config`, {
      method: 'GET',
      ...options,
    });
  }

  public async updateConfig(dto: Record<string, any>): Promise<BackupConfigView> {
    return this.send<BackupConfigView>(`${this.controlBackupsPrefix}/config`, {
      method: 'PUT',
      body: dto,
    });
  }

  public async testConfig(dto: Record<string, any> = {}): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    return this.send<{ ok: boolean; latencyMs: number; error?: string }>(
      `${this.controlBackupsPrefix}/config/test`,
      { method: 'POST', body: dto }
    );
  }

  public async listHost(query?: { source?: 'local' | 's3' | 'all' }): Promise<BackupListResponse> {
    return this.send<BackupListResponse>(this.controlBackupsPrefix, { method: 'GET', query });
  }

  public async getHostTopology(
    query?: { source?: 'local' | 's3' | 'all'; days?: number },
    options: SendOptions = {}
  ): Promise<BackupTopologyView> {
    return this.send<BackupTopologyView>(`${this.controlBackupsPrefix}/topology`, {
      method: 'GET',
      query,
      ...options,
    });
  }

  public async purgeTenant(
    tenantId: string,
    dto: { reason?: string; targets?: Array<'local' | 's3'>; wait?: boolean } = {}
  ): Promise<BackupJobResponse> {
    const { wait, ...body } = dto;
    return this.send<BackupJobResponse>(
      `${this.controlBackupsPrefix}/tenants/${encodeURIComponent(tenantId)}/purge`,
      {
        method: 'POST',
        body,
        query: wait ? { wait: 'true' } : undefined,
      }
    );
  }

  public async createHost(
    dto: BackupCreateOptions & { wait?: boolean; idempotencyKey?: string } = {}
  ): Promise<BackupJobResponse> {
    const { wait, idempotencyKey, ...body } = dto;
    return this.send<BackupJobResponse>(this.controlBackupsPrefix, {
      method: 'POST',
      body,
      query: wait ? { wait: 'true' } : undefined,
      idempotencyKey,
    });
  }

  public async getHostJob(jobId: string): Promise<BackupJobResponse> {
    return this.send<BackupJobResponse>(
      `${this.controlBackupsPrefix}/jobs/${encodeURIComponent(jobId)}`,
      { method: 'GET' }
    );
  }

  public async compactHost(
    dto: { backupId?: string; targets?: string[]; wait?: boolean } = {}
  ): Promise<BackupJobResponse> {
    const { wait, ...body } = dto;
    return this.send<BackupJobResponse>(`${this.controlBackupsPrefix}/compact`, {
      method: 'POST',
      body,
      query: wait ? { wait: 'true' } : undefined,
    });
  }

  public async gcHost(
    dto: { policy?: BackupRetentionPolicy; targets?: string[]; wait?: boolean } = {}
  ): Promise<BackupJobResponse> {
    const { wait, ...body } = dto;
    return this.send<BackupJobResponse>(`${this.controlBackupsPrefix}/gc`, {
      method: 'POST',
      body,
      query: wait ? { wait: 'true' } : undefined,
    });
  }

  public async deleteHost(backupId: string): Promise<void> {
    await this.send<void>(`${this.controlBackupsPrefix}/${encodeURIComponent(backupId)}`, {
      method: 'DELETE',
    });
  }

  public async listSchedules(): Promise<{ items: BackupHostSchedule[]; totalItems: number }> {
    return this.send<{ items: BackupHostSchedule[]; totalItems: number }>(
      `${this.controlBackupsPrefix}/schedules`,
      { method: 'GET' }
    );
  }

  public async createSchedule(dto: Partial<BackupHostSchedule>): Promise<BackupHostSchedule> {
    return this.send<BackupHostSchedule>(`${this.controlBackupsPrefix}/schedules`, {
      method: 'POST',
      body: dto,
    });
  }

  public async updateSchedule(
    id: string,
    dto: Partial<BackupHostSchedule>
  ): Promise<BackupHostSchedule> {
    return this.send<BackupHostSchedule>(
      `${this.controlBackupsPrefix}/schedules/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: dto }
    );
  }

  public async deleteSchedule(id: string): Promise<void> {
    await this.send<void>(`${this.controlBackupsPrefix}/schedules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }
}
