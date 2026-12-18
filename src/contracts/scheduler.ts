export interface CronTargetContext {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly targetType: string;
  readonly targetRef: string;
  readonly payload?: unknown;
  readonly triggeredAt: string;
  readonly triggerMode: 'scheduled' | 'manual';
}

export interface CronTargetExecutionResult {
  readonly success: boolean;
  readonly status?: string;
  readonly output?: unknown;
  readonly error?: string;
  readonly durationMs?: number;
}

/**
 * Multi-bound Strategy interface for Cron target execution (`function`, `flow`, `snapshot`, `http`, or custom targets).
 */
export interface ICronTargetExecutor {
  readonly targetType: string;
  validateTarget?(targetRef: string, config?: Record<string, unknown>): Promise<void> | void;
  execute(ctx: CronTargetContext): Promise<CronTargetExecutionResult>;
}

export interface ICronScheduler {
  listSchedules?(): Promise<any[]>;
  getSchedule?(idOrName: string): Promise<any | null>;
  createSchedule?(dto: any, auth?: any): Promise<any>;
  updateSchedule?(idOrName: string, dto: any, auth?: any): Promise<any>;
  deleteSchedule?(idOrName: string, auth?: any): Promise<void>;
  triggerSchedule?(idOrName: string, auth?: any): Promise<any>;
  start(): Promise<void>;
  dispose(): Promise<void>;
  [key: string]: any;
}
