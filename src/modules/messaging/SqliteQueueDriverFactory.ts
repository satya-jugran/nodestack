import type {
  IQueueDriverFactory,
  QueueDriverFactoryContext,
} from '../../contracts/messaging';
import type { IQueueDriver } from '../../queue/drivers/IQueueDriver';
import { SqliteQueueDriver } from '../../queue/drivers/SqliteQueueDriver';

/**
 * Default database-backed `IQueueDriverFactory` creating `SqliteQueueDriver` instances
 * per tenant. Swappable via DI (`TOKENS.QueueDriverFactory`) for external queue backends.
 */
export class SqliteQueueDriverFactory implements IQueueDriverFactory {
  public createDriver(ctx: QueueDriverFactoryContext): IQueueDriver {
    return new SqliteQueueDriver(ctx.db);
  }
}
