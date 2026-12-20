import type { DatabaseService } from '../modules/datastore/database/DatabaseService';
import type { ConfigService } from '../kernel/config/ConfigService';
import type { EventBus } from '../kernel/events/EventBus';

/**
 * Narrow host facade consumed by PluginManager to eliminate the NodeStack <-> PluginManager cycle.
 */
export interface IPluginHost {
  readonly config: ConfigService;
  readonly db: DatabaseService;
  readonly eventBus: EventBus;
  readonly schema: any;
  readonly records: any;
  readonly auth: any;
  readonly files: any;
  readonly realtime: any;
  readonly logs: any;
  readonly server: any;
  readonly adminUi: any;
  readonly apps: any;
  readonly defaultApp?: any;
  readonly authMiddleware?: any;
}
