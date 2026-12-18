import type { CollectionModel } from '../schema/models/Collection';
import type { IDatabaseDriver } from '../database/drivers/IDatabaseDriver';

/**
 * Narrow schema catalog port used by IAM, Realtime, Compute, and Records
 * without importing concrete SchemaService.
 */
export interface ISchemaCatalog {
  getCollection(nameOrId: string): CollectionModel | undefined | Promise<CollectionModel | undefined>;
  getCollectionOrThrow(nameOrId: string): CollectionModel | Promise<CollectionModel>;
  getAllCollections(): CollectionModel[] | Promise<CollectionModel[]>;
  createCollection(dto: any): any;
  updateCollection(nameOrId: string, dto: any): any;
  deleteCollection(nameOrId: string): any;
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
