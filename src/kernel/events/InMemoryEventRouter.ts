import type { EventEnvelope, EventEnvelopeHandler } from '@nodestackapp/contracts';
import type { IEventRouter } from '../../contracts/distributed';

interface Subscription {
  readonly pattern: string;
  readonly handler: EventEnvelopeHandler<any>;
}

/**
 * Iterative wildcard matcher supporting `*` (0+ chars) with `?` treated literally.
 * Strictly O(N * M) worst-case with zero regex backtracking.
 */
function matchesEventPattern(pattern: string, eventType: string): boolean {
  if (pattern === '*') return true;
  let pIdx = 0;
  let sIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (sIdx < eventType.length) {
    if (pIdx < pattern.length && pattern[pIdx] === eventType[sIdx]) {
      pIdx++;
      sIdx++;
    } else if (pIdx < pattern.length && pattern[pIdx] === '*') {
      starIdx = pIdx;
      matchIdx = sIdx;
      pIdx++;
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
 * Default single-node CloudEvents 1.0 EventRouter implementation.
 * Swappable via DI (`TOKENS.EventRouter`) with external broker adapters.
 */
export class InMemoryEventRouter implements IEventRouter {
  private readonly subscriptions: Subscription[] = [];

  public async publish<T = unknown>(event: EventEnvelope<T>): Promise<void> {
    const snapshot = [...this.subscriptions];
    await Promise.all(
      snapshot
        .filter((sub) => matchesEventPattern(sub.pattern, event.type))
        .map(async (sub) => {
          try {
            await sub.handler(event);
          } catch (err) {
            console.error(`[EventRouter] Error in handler for '${event.type}':`, err);
          }
        })
    );
  }

  public subscribe<T = unknown>(
    eventTypePattern: string,
    handler: EventEnvelopeHandler<T>
  ): () => void {
    const sub: Subscription = {
      pattern: eventTypePattern.trim() || '*',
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
