import type { CronTargetContext, CronTargetExecutionResult, ICronTargetExecutor } from '../../../contracts/scheduler';
import type { DatabaseService } from '../../datastore/database/DatabaseService';
import type { FunctionCronContext } from '../../compute/functions/types';
import { SsrfGuard } from '../../../kernel/security/SsrfGuard';
import { AppError } from '../../../kernel/errors/AppError';

export interface BuiltInCronExecutorDeps {
  readonly getDb: () => DatabaseService;
  readonly getFunctionService: () => any;
  readonly getFlowService: () => any;
  readonly getSnapshotService: () => any;
}

export interface ExtendedCronTargetContext extends CronTargetContext {
  readonly cronExpression: string;
  readonly timezone: string;
  readonly scheduledAt: string;
  readonly isCatchUp: boolean;
  readonly keepLast?: number | null;
}

export interface ExtendedCronExecutionResult extends CronTargetExecutionResult {
  readonly executionRefId?: string | null;
}

export class FunctionCronTargetExecutor implements ICronTargetExecutor {
  public readonly targetType = 'function';

  constructor(private readonly deps: BuiltInCronExecutorDeps) {}

  public async execute(ctx: ExtendedCronTargetContext): Promise<ExtendedCronExecutionResult> {
    const fnService = this.deps.getFunctionService();
    if (!fnService) {
      throw new Error('FunctionService not available');
    }

    const cronCtx: FunctionCronContext = {
      scheduleId: ctx.scheduleId,
      scheduleName: ctx.scheduleName,
      cronExpression: ctx.cronExpression,
      timezone: ctx.timezone,
      scheduledAt: ctx.scheduledAt,
      triggeredAt: ctx.triggeredAt,
      isCatchUp: ctx.isCatchUp,
    };

    const fnResult = await fnService.executeScheduledFunction(ctx.targetRef, cronCtx, ctx.payload);
    const failed = fnResult.status !== 'success' || fnResult.statusCode >= 400;
    return {
      success: !failed,
      status: failed ? 'failed' : 'succeeded',
      error: failed ? fnResult.error || `Function returned status ${fnResult.statusCode}` : undefined,
      output: fnResult.body !== undefined ? JSON.stringify(fnResult.body) : null,
      executionRefId: null,
    };
  }
}

export class FlowCronTargetExecutor implements ICronTargetExecutor {
  public readonly targetType = 'flow';

  constructor(private readonly deps: BuiltInCronExecutorDeps) {}

  public async execute(ctx: ExtendedCronTargetContext): Promise<ExtendedCronExecutionResult> {
    const flowService = this.deps.getFlowService();
    if (!flowService) {
      throw new Error('FlowService not available');
    }

    const flowResult = await flowService.executeFlow(
      ctx.targetRef,
      ctx.payload || {},
      { id: `cron:${ctx.scheduleId}`, isAdmin: true },
      { wait: true, trusted: true }
    );
    const failed = Boolean(flowResult && flowResult.status !== 'succeeded');
    return {
      success: !failed,
      status: failed ? 'failed' : 'succeeded',
      error: failed
        ? flowResult.error || `Flow execution ended with status '${flowResult.status}'`
        : undefined,
      output: flowResult?.output !== undefined ? JSON.stringify(flowResult.output) : null,
      executionRefId: flowResult?.id || null,
    };
  }
}

export class SnapshotCronTargetExecutor implements ICronTargetExecutor {
  public readonly targetType = 'snapshot';

  constructor(private readonly deps: BuiltInCronExecutorDeps) {}

  public async execute(ctx: ExtendedCronTargetContext): Promise<ExtendedCronExecutionResult> {
    const snapshotService = this.deps.getSnapshotService();
    if (!snapshotService) {
      throw new Error('SnapshotService not available');
    }

    const db = this.deps.getDb();
    if (!snapshotService.isSupported()) {
      const providerName =
        db.dialect.name === 'sqlite'
          ? 'SQLite'
          : db.dialect.name === 'postgres'
            ? 'PostgreSQL'
            : 'SQL Server';
      const errorMsg = `Scheduled snapshots are exclusive to embedded SQLite applications and are paused on ${providerName}.`;
      await db.run(
        'UPDATE _cron_schedules SET enabled = 0, lastStatus = ?, lastError = ? WHERE id = ?',
        'failed',
        errorMsg,
        ctx.scheduleId
      );
      throw new AppError(errorMsg, 400);
    }

    const cleanSchedId = ctx.scheduleId.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const cleanNameSlug = ctx.scheduleName.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const cleanName = `cron-${cleanSchedId}-${cleanNameSlug}-${Date.now()}`;
    const snap = await snapshotService.createSnapshot({
      name: cleanName,
      description: `Automated scheduled snapshot for '${ctx.scheduleName}' (${ctx.scheduleId})`,
      evictOldest: true,
    });

    if (ctx.keepLast && ctx.keepLast > 0) {
      await this.pruneOldSnapshots(snapshotService, cleanSchedId, ctx.keepLast, ctx.scheduleId);
    }

    return {
      success: true,
      status: 'succeeded',
      executionRefId: snap.id,
      output: JSON.stringify({ snapshotId: snap.id, name: snap.name, size: snap.size }),
    };
  }

  private async pruneOldSnapshots(
    snapshotService: any,
    cleanSchedId: string,
    keepLast: number,
    scheduleId: string
  ): Promise<void> {
    try {
      const prefix = `cron-${cleanSchedId}-`;
      const allSnaps = await snapshotService.listSnapshots();
      const matchingSnaps = (allSnaps || [])
        .filter((s: any) => s.name && s.name.startsWith(prefix))
        .sort(
          (a: any, b: any) =>
            new Date(b.created || b.createdAt || 0).getTime() -
            new Date(a.created || a.createdAt || 0).getTime()
        );
      for (const oldSnap of matchingSnaps.slice(keepLast)) {
        try {
          await snapshotService.deleteSnapshot(oldSnap.id);
        } catch {
          // ignore
        }
      }
    } catch (pruneErr) {
      console.warn(
        `[SnapshotCronTargetExecutor] Failed to prune snapshot retention for '${scheduleId}':`,
        pruneErr
      );
    }
  }
}

export class HttpCronTargetExecutor implements ICronTargetExecutor {
  public readonly targetType = 'http';
  private static readonly MAX_RESPONSE_BYTES = 4096;

  public validateTarget(targetRef: string): void {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(targetRef);
    } catch {
      throw new AppError(`Invalid HTTP cron target URL '${targetRef}'`, 400);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new AppError(
        `Invalid HTTP cron target URL protocol '${parsedUrl.protocol}': only http and https are allowed`,
        400
      );
    }
  }

  public async execute(ctx: ExtendedCronTargetContext): Promise<ExtendedCronExecutionResult> {
    this.validateTarget(ctx.targetRef);
    const parsedUrl = new URL(ctx.targetRef);
    const normalizedHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');

    const guardedFetch = SsrfGuard.createGuardedFetch([normalizedHost], 15_000);
    const response = await guardedFetch(ctx.targetRef, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-nodestack-schedule-id': ctx.scheduleId,
        'x-nodestack-schedule-name': ctx.scheduleName,
      },
      body: JSON.stringify(ctx.payload ?? {}),
    });

    const bodyText = await this.readCappedBody(response, HttpCronTargetExecutor.MAX_RESPONSE_BYTES);
    const failed = response.status >= 400;
    return {
      success: !failed,
      status: failed ? 'failed' : 'succeeded',
      error: failed ? `HTTP target returned status ${response.status}` : undefined,
      output: JSON.stringify({ status: response.status, body: bodyText }),
      executionRefId: null,
    };
  }

  private async readCappedBody(
    response: { body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null; text?: () => Promise<string> },
    maxBytes: number
  ): Promise<string> {
    try {
      const reader = response.body?.getReader?.();
      if (!reader) {
        const text = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
        return text.slice(0, maxBytes);
      }
      const chunks: Uint8Array[] = [];
      let received = 0;
      try {
        while (received < maxBytes) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          const remaining = maxBytes - received;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          received += slice.byteLength;
          if (value.byteLength >= remaining) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    } catch {
      return '';
    }
  }
}

export class CronTargetExecutorRegistry {
  private readonly executors = new Map<string, ICronTargetExecutor>();
  private readonly dynamicProvider?: () => readonly ICronTargetExecutor[];

  constructor(
    initial: readonly ICronTargetExecutor[] = [],
    dynamicProvider?: () => readonly ICronTargetExecutor[]
  ) {
    for (const executor of initial) {
      this.register(executor);
    }
    this.dynamicProvider = dynamicProvider;
  }

  public register(executor: ICronTargetExecutor): void {
    this.executors.set(executor.targetType, executor);
  }

  public get(targetType: string): ICronTargetExecutor | undefined {
    // Dynamic multi-bound executors take override precedence over built-ins (last registered wins)
    if (this.dynamicProvider) {
      const dynamic = this.dynamicProvider();
      for (let i = dynamic.length - 1; i >= 0; i--) {
        if (dynamic[i]?.targetType === targetType) {
          return dynamic[i];
        }
      }
    }
    return this.executors.get(targetType);
  }

  public has(targetType: string): boolean {
    return this.get(targetType) !== undefined;
  }
}
