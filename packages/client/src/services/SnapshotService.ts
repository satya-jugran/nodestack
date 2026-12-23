import { BaseService } from './BaseService';
import type {
  SnapshotStatus,
  SnapshotMetadata,
  SnapshotRestoreResult,
  SnapshotCreateOptions,
} from '../types';

/**
 * Service for managing application state snapshots, multi-checkpoint history, and 1-click restore.
 */
export class SnapshotService extends BaseService {
  private get snapshotsPrefix(): string {
    return this.tenantPath('datastore', '/snapshots');
  }

  /**
   * Retrieves all snapshots, active baseline, and live drift information.
   */
  public async list(): Promise<SnapshotStatus> {
    return this.send<SnapshotStatus>(this.snapshotsPrefix, {
      method: 'GET',
    });
  }

  /**
   * Alias for list() to retrieve status.
   */
  public async getStatus(): Promise<SnapshotStatus> {
    return this.list();
  }

  /**
   * Creates a new application state snapshot.
   * If snapshot limit (10) is reached, evictOldest: true can be passed to confirm eviction of the oldest.
   */
  public async create(
    options?: SnapshotCreateOptions & { idempotencyKey?: string }
  ): Promise<SnapshotMetadata> {
    const { idempotencyKey, ...body } = options || {};
    return this.send<SnapshotMetadata>(this.snapshotsPrefix, {
      method: 'POST',
      body,
      idempotencyKey,
    });
  }

  /**
   * Retrieves a specific snapshot by ID.
   */
  public async get(id: string): Promise<SnapshotMetadata> {
    return this.send<SnapshotMetadata>(`${this.snapshotsPrefix}/${encodeURIComponent(id)}`, {
      method: 'GET',
    });
  }

  /**
   * Restores application state to a specific snapshot.
   * Note: Future snapshots are NOT deleted; history remains intact.
   */
  public async restore(id: string): Promise<SnapshotRestoreResult> {
    return this.send<SnapshotRestoreResult>(`${this.snapshotsPrefix}/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
    });
  }

  /**
   * Deletes a specific snapshot by ID.
   */
  public async delete(id: string): Promise<void> {
    return this.send<void>(`${this.snapshotsPrefix}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  /**
   * Clears all saved snapshots.
   */
  public async clear(): Promise<void> {
    return this.send<void>(this.snapshotsPrefix, {
      method: 'DELETE',
    });
  }
}
