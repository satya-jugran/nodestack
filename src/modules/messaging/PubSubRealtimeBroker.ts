import type { IPubSubBus } from '../../contracts/distributed';
import type { IRealtimeBroker } from '../../contracts/messaging';

/**
 * `IRealtimeBroker` adapter backed by `IPubSubBus` (`TOKENS.PubSubBus`),
 * enabling seamless multi-node SSE event fan-out when `IPubSubBus` is backed
 * by a distributed message broker.
 */
export class PubSubRealtimeBroker implements IRealtimeBroker {
  private readonly subscriptions = new Set<() => void>();

  constructor(private readonly pubSub: IPubSubBus) {}

  public async publish(topic: string, message: unknown): Promise<void> {
    await this.pubSub.publish(topic, message);
  }

  public subscribe(topic: string, handler: (message: unknown) => Promise<void> | void): () => void {
    const rawUnsub = this.pubSub.subscribe(topic, (payload) => handler(payload));
    const wrappedUnsub = () => {
      this.subscriptions.delete(wrappedUnsub);
      try {
        rawUnsub();
      } catch {
        // ignore unsubscribe errors
      }
    };
    this.subscriptions.add(wrappedUnsub);
    return wrappedUnsub;
  }

  public async dispose(): Promise<void> {
    for (const unsub of Array.from(this.subscriptions)) {
      unsub();
    }
    this.subscriptions.clear();
  }
}
