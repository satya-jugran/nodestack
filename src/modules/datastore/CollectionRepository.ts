import type { DatabaseService } from '../../database/DatabaseService';
import type { CollectionModel, CollectionOptions } from '../../schema/models/Collection';
import type { SchemaField } from '../../schema/models/Field';
import { NotFoundError } from '../../core/errors/AppError';
import { formatResourceId } from '../../core/resourceId';

export class CollectionRepository {
  constructor(
    private readonly db: DatabaseService,
    private readonly appName: string = 'default'
  ) {}

  public async getAll(): Promise<CollectionModel[]> {
    const rows = await this.db.all<any>('SELECT * FROM _collections ORDER BY name ASC');
    return (rows || []).map((x) => this.mapRow(x));
  }

  public async getByNameOrId(nameOrId: string): Promise<CollectionModel | undefined> {
    const row = await this.db.get<any>(
      'SELECT * FROM _collections WHERE id = ? OR name = ?',
      nameOrId,
      nameOrId
    );
    return row ? this.mapRow(row) : undefined;
  }

  public async getOrThrow(nameOrId: string): Promise<CollectionModel> {
    const col = await this.getByNameOrId(nameOrId);
    if (!col) {
      throw new NotFoundError(`Collection '${nameOrId}' not found`);
    }
    return col;
  }

  public async insert(params: {
    id: string;
    name: string;
    displayName: string;
    type: 'base' | 'view';
    system: boolean;
    schema: SchemaField[];
    indexes: string[];
    rlsEnabled: boolean;
    options: CollectionOptions;
    now: string;
  }): Promise<CollectionModel> {
    await this.db
      .prepare(
        `
      INSERT INTO _collections (
        id, name, displayName, type, system, schema, indexes, rlsEnabled, options, created, updated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        params.id,
        params.name,
        params.displayName,
        params.type,
        params.system ? 1 : 0,
        JSON.stringify(params.schema),
        JSON.stringify(params.indexes),
        params.rlsEnabled ? 1 : 0,
        JSON.stringify(params.options),
        params.now,
        params.now
      );
    return this.getOrThrow(params.id);
  }

  public async updateRow(params: {
    id: string;
    name: string;
    displayName: string;
    schema: SchemaField[];
    indexes: string[];
    rlsEnabled: boolean;
    options: CollectionOptions;
    now: string;
  }): Promise<CollectionModel> {
    await this.db
      .prepare(
        `
      UPDATE _collections SET
        name = ?,
        displayName = ?,
        schema = ?,
        indexes = ?,
        rlsEnabled = ?,
        options = ?,
        updated = ?
      WHERE id = ?
    `
      )
      .run(
        params.name,
        params.displayName,
        JSON.stringify(params.schema),
        JSON.stringify(params.indexes),
        params.rlsEnabled ? 1 : 0,
        JSON.stringify(params.options),
        params.now,
        params.id
      );
    return this.getOrThrow(params.id);
  }

  public async updateSchemaAndOptions(
    id: string,
    schema: SchemaField[],
    options: CollectionOptions,
    now: string
  ): Promise<void> {
    await this.db
      .prepare('UPDATE _collections SET schema = ?, options = ?, updated = ? WHERE id = ?')
      .run(JSON.stringify(schema), JSON.stringify(options), now, id);
  }

  public async updateOptions(id: string, options: CollectionOptions, now: string): Promise<void> {
    await this.db
      .prepare('UPDATE _collections SET options = ?, updated = ? WHERE id = ?')
      .run(JSON.stringify(options), now, id);
  }

  public async deleteRow(id: string): Promise<void> {
    await this.db.prepare('DELETE FROM _collections WHERE id = ?').run(id);
  }

  public static parseOptions(rawOptions: any): CollectionOptions {
    if (!rawOptions) return {};
    if (typeof rawOptions === 'string') {
      try {
        const parsed = JSON.parse(rawOptions || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        return {};
      }
    }
    return typeof rawOptions === 'object' ? rawOptions : {};
  }

  public mapRow(row: any): CollectionModel {
    const displayName = String(row.displayName || '').trim() || row.name;
    return {
      id: row.id,
      name: row.name,
      displayName,
      resourceId: formatResourceId(this.appName, 'collection', row.name),
      type: row.type,
      system: Boolean(row.system),
      schema: typeof row.schema === 'string' ? JSON.parse(row.schema || '[]') : row.schema || [],
      indexes: typeof row.indexes === 'string' ? JSON.parse(row.indexes || '[]') : row.indexes || [],
      rlsEnabled: Boolean(row.rlsEnabled),
      options: CollectionRepository.parseOptions(row.options),
      created: row.created,
      updated: row.updated,
    };
  }
}
