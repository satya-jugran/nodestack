import type { IPubSubBus, PubSubHandler } from '../../contracts/distributed';

/**
 * Default single-node in-memory implementation of IPubSubBus.
 * Swappable via DI (`TOKENS.PubSubBus`) for distributed message brokers.
 */
export class InMemoryPubSubBus implements IPubSubBus {
  private readonly channels = new Map<string, Set<PubSubHandler<any>>>();

  public async publish<T = unknown>(channel: string, payload: T): Promise<void> {
    const handlers = this.channels.get(channel);
    if (!handlers || handlers.size === 0) return;
    for (const handler of Array.from(handlers)) {
      await handler(payload, channel);
    }
  }

  public subscribe<T = unknown>(channel: string, handler: PubSubHandler<T>): () => void {
    let set = this.channels.get(channel);
    if (!set) {
      set = new Set();
      this.channels.set(channel, set);
    }
    set.add(handler as PubSubHandler<any>);
    return () => {
      const current = this.channels.get(channel);
      if (current) {
        current.delete(handler as PubSubHandler<any>);
        if (current.size === 0) {
          this.channels.delete(channel);
        }
      }
    };
  }

  public dispose(): void {
    this.channels.clear();
  }
}
