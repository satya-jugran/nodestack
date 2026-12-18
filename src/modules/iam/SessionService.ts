import * as crypto from 'crypto';
import type { IPubSubBus } from '../../contracts/distributed';
import type { IRealtimePublisher, RealtimeIdentityFilter } from '../../contracts/messaging';

export interface SessionServiceOptions {
  readonly appName?: string;
  readonly pubSub?: IPubSubBus;
  readonly realtimeService?: IRealtimePublisher;
}

interface SessionRevokedBroadcast {
  readonly originId: string;
  readonly appName: string;
  readonly filter: RealtimeIdentityFilter;
  readonly timestamp: number;
}

/**
 * Coordinates immediate session revocation across local realtime connections,
 * in-process listeners, and optional cross-node `IPubSubBus` channels.
 */
export class SessionService {
  private readonly appName: string;
  private readonly pubSub?: IPubSubBus;
  private readonly originId = crypto.randomUUID();
  private realtimeService?: IRealtimePublisher;
  private readonly listeners: Array<(filter: RealtimeIdentityFilter, isRemote: boolean) => void> = [];
  private unsubscribe?: () => void;

  constructor(options: SessionServiceOptions = {}) {
    this.appName = options.appName || 'default';
    this.pubSub = options.pubSub;
    this.realtimeService = options.realtimeService;
  }

  public getRevocationChannel(): string {
    return `iam:session:revoked:${this.appName}`;
  }

  public setRealtimeService(realtimeService: IRealtimePublisher): void {
    this.realtimeService = realtimeService;
  }

  public onSessionRevoked(listener: (filter: RealtimeIdentityFilter, isRemote: boolean) => void): void {
    this.listeners.push(listener);
  }

  public async subscribe(): Promise<void> {
    if (!this.pubSub || this.unsubscribe) return;
    this.unsubscribe = await this.pubSub.subscribe<SessionRevokedBroadcast>(
      this.getRevocationChannel(),
      (payload) => {
        if (!payload || payload.originId === this.originId) return;
        this.applyLocalRevocation(payload.filter, true);
      }
    );
  }

  private applyLocalRevocation(filter: RealtimeIdentityFilter, isRemote: boolean): void {
    try {
      this.realtimeService?.revokeClientsByIdentity(filter);
    } catch {
      // non-fatal
    }
    for (const listener of this.listeners) {
      try {
        listener(filter, isRemote);
      } catch {
        // non-fatal
      }
    }
  }

  public notifySessionRevoked(filter: RealtimeIdentityFilter): void {
    this.applyLocalRevocation(filter, false);
    if (this.pubSub) {
      const payload: SessionRevokedBroadcast = {
        originId: this.originId,
        appName: this.appName,
        filter,
        timestamp: Date.now(),
      };
      void Promise.resolve(this.pubSub.publish(this.getRevocationChannel(), payload)).catch(() => {});
    }
  }

  public async dispose(): Promise<void> {
    if (this.unsubscribe) {
      const unsub = this.unsubscribe;
      this.unsubscribe = undefined;
      await Promise.resolve(unsub()).catch(() => {});
    }
    this.listeners.length = 0;
  }
}
