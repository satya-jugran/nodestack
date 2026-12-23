import { BaseService } from './BaseService';

/**
 * Service for managing collection schema definitions (Admin only).
 */
export class CollectionService extends BaseService {
  public list = this.getList.bind(this);
  public get = this.getOne.bind(this);
  private get collectionsPrefix(): string {
    return this.tenantPath('datastore', '/collections');
  }

  /**
   * Retrieves all collection schema models.
   */
  public async getList(): Promise<any[]> {
    const res = await this.send<{ items: any[]; totalItems: number } | any[]>(this.collectionsPrefix, {
      method: 'GET',
    });
    return Array.isArray(res) ? res : res?.items || [];
  }

  /**
   * Retrieves a single collection schema by name or ID.
   */
  public async getOne(nameOrId: string): Promise<any> {
    return this.send<any>(`${this.collectionsPrefix}/${encodeURIComponent(nameOrId)}`, {
      method: 'GET',
    });
  }

  /**
   * Creates a new collection schema.
   */
  public async create(data: any, options?: { idempotencyKey?: string }): Promise<any> {
    return this.send<any>(this.collectionsPrefix, {
      method: 'POST',
      body: data,
      idempotencyKey: options?.idempotencyKey,
    });
  }

  private buildForceQuery(options?: { force?: boolean; cascade?: boolean }): string {
    const params = new URLSearchParams();
    if (options?.force) params.set('force', 'true');
    if (options?.cascade) params.set('cascade', 'true');
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }

  /**
   * Updates an existing collection schema.
   */
  public async update(
    nameOrId: string,
    data: any,
    options?: { force?: boolean; cascade?: boolean }
  ): Promise<any> {
    const qs = this.buildForceQuery(options);
    return this.send<any>(`${this.collectionsPrefix}/${encodeURIComponent(nameOrId)}${qs}`, {
      method: 'PATCH',
      body: data,
    });
  }

  /**
   * Deletes a collection schema and its corresponding SQLite table.
   */
  public async delete(
    nameOrId: string,
    options?: { force?: boolean; cascade?: boolean }
  ): Promise<boolean> {
    const qs = this.buildForceQuery(options);
    await this.send<void>(`${this.collectionsPrefix}/${encodeURIComponent(nameOrId)}${qs}`, {
      method: 'DELETE',
    });
    return true;
  }

  /**
   * Infers schema fields, field types, and sample records from raw JSON (object or array).
   */
  public async inferSchema(data: any): Promise<{
    suggestedName?: string;
    fields: any[];
    recordCount: number;
    sampleRecords: any[];
  }> {
    return this.send(`${this.collectionsPrefix}/infer-schema`, {
      method: 'POST',
      body: { data },
    });
  }

  /**
   * "Paste JSON → Instant API": Infers field types, creates collection and SQLite columns,
   * and populates all records within 1 second.
   */
  public async importJson(
    name: string,
    data: any,
    options: {
      type?: 'base';
      schemaOverrides?: any[];
      rlsEnabled?: boolean;
    } = {}
  ): Promise<{
    success: boolean;
    collection: any;
    recordCount: number;
    records: any[];
    inferredFields: any[];
    durationMs: number;
  }> {
    return this.send(`${this.collectionsPrefix}/import-json`, {
      method: 'POST',
      body: {
        name,
        data,
        ...options,
      },
    });
  }
}
