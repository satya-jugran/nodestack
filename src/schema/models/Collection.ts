import { SchemaField } from './Field';

export type CollectionType = 'base' | 'auth' | 'view';

export type ViewDialect = 'sqlite' | 'postgres' | 'mssql';

export interface CollectionOptions {
  viewQueries?: Partial<Record<ViewDialect, string>>;
  [key: string]: any;
}

export interface CollectionModel {
  id: string;
  name: string;
  displayName: string;
  resourceId?: string;
  type: CollectionType;
  system: boolean;
  schema: SchemaField[];
  indexes: string[];
  /**
   * Principle of Least Privilege (PoLP) gate:
   * - `false` (default): strictly Admin-only (all non-admin access denied with 403).
   * - `true`: non-admin access is evaluated via `_resource_access` (still deny-by-default until rules exist).
   */
  rlsEnabled: boolean;
  options: CollectionOptions;
  created: string;
  updated: string;
}

export interface CreateCollectionDto {
  id?: string;
  name: string;
  displayName?: string;
  type?: CollectionType;
  system?: boolean;
  schema?: SchemaField[];
  indexes?: string[];
  rlsEnabled?: boolean;
  options?: CollectionOptions;
}

export interface UpdateCollectionDto {
  name?: string;
  displayName?: string;
  schema?: SchemaField[];
  indexes?: string[];
  rlsEnabled?: boolean;
  options?: CollectionOptions;
  force?: boolean;
  cascade?: boolean;
}
