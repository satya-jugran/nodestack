import type { CollectionModel } from '../modules/datastore/schema/models/Collection';
import type { IDatabaseDriver } from '../modules/datastore/database/drivers/IDatabaseDriver';

/**
 * Narrow schema catalog port used by IAM, Realtime, Compute, and Records
 * without importing concrete SchemaService.
 */
export interface ISchemaCatalog {
  getCollection(nameOrId: string): Promise<CollectionModel | undefined>;
  getCollectionOrThrow(nameOrId: string): Promise<CollectionModel>;
  getAllCollections(): Promise<CollectionModel[]>;
  createCollection(dto: any): Promise<CollectionModel>;
  updateCollection(nameOrId: string, dto: any, options?: any): Promise<CollectionModel>;
  deleteCollection(nameOrId: string, options?: any): Promise<void>;
  [key: string]: any;
}

/**
 * Multi-bound migration contributor implemented by each service module.
 */
export interface IMigrationContributor {
  readonly moduleName: string;
  readonly order?: number;
  migrate(driver: IDatabaseDriver): Promise<void>;
}

export interface IRecordStore {
  getList(collection: string, options?: any, auth?: any): Promise<any>;
  getOne(collection: string, id: string, options?: any, auth?: any): Promise<any>;
  create(collection: string, data: Record<string, any>, auth?: any, req?: any): Promise<any>;
  update(collection: string, id: string, data: Record<string, any>, auth?: any, req?: any): Promise<any>;
  delete(collection: string, id: string, auth?: any, req?: any): Promise<void>;
}
