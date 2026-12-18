import type { EventEnvelope, EventEnvelopeHandler } from '@nodestackapp/contracts';
import type { IEventBridge } from '../../contracts/distributed';

interface Subscription {
  readonly pattern: string;
  readonly handler: EventEnvelopeHandler<any>;
}

/**
 * Linear/polynomial iterative `*`-only wildcard matcher.
 * Treats `?` and all regex metacharacters as literal characters (immune to ReDoS).
 */
function wildcardMatch(pattern: string, text: string): boolean {
  if (pattern === '*') return true;
  let pIdx = 0;
  let sIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (sIdx < text.length) {
    if (pIdx < pattern.length && pattern[pIdx] === '*') {
      starIdx = pIdx;
      matchIdx = sIdx;
      pIdx++;
    } else if (pIdx < pattern.length && pattern[pIdx] === text[sIdx]) {
      pIdx++;
      sIdx++;
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1;
      matchIdx++;
      sIdx = matchIdx;
    } else {
      return false;
    }
  }

  while (pIdx < pattern.length && pattern[pIdx] === '*') {
    pIdx++;
  }

  return pIdx === pattern.length;
}

/**
 * Default single-node CloudEvents 1.0 EventBridge implementation.
 * Supports exact event types and `*` wildcard patterns (e.g. `nodestack.datastore.*` or `*`).
 */
export class InMemoryEventBridge implements IEventBridge {
  private readonly subscriptions: Subscription[] = [];

  public async publish<T = unknown>(event: EventEnvelope<T>): Promise<void> {
    const snapshot = [...this.subscriptions];
    for (const sub of snapshot) {
      if (wildcardMatch(sub.pattern, event.type)) {
        try {
          await sub.handler(event);
        } catch (err) {
          console.error(`[EventBridge] Error in handler for '${event.type}':`, err);
        }
      }
    }
  }

  public subscribe<T = unknown>(
    eventTypePattern: string,
    handler: EventEnvelopeHandler<T>
  ): () => void {
    const sub: Subscription = {
      pattern: eventTypePattern,
      handler: handler as EventEnvelopeHandler<any>,
    };
    this.subscriptions.push(sub);
    return () => {
      const idx = this.subscriptions.indexOf(sub);
      if (idx !== -1) {
        this.subscriptions.splice(idx, 1);
      }
    };
  }

  public clear(): void {
    this.subscriptions.length = 0;
  }
}
