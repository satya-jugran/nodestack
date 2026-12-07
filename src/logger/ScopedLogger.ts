import { LogCategory, LogEventInput, LogLevel } from './types';
import { getLogContext } from './LogContext';

export interface ILogEmitter {
  emit(entry: LogEventInput, options?: { skipConsole?: boolean; skipTail?: boolean }): void;
}

export class ScopedLogger {
  constructor(
    private emitter: ILogEmitter,
    private category: LogCategory,
    private defaultStream: string = 'default',
    private defaultTraceId?: string
  ) {}

  public withStream(stream: string): ScopedLogger {
    return new ScopedLogger(this.emitter, this.category, stream, this.defaultTraceId);
  }

  public withTrace(traceId: string): ScopedLogger {
    return new ScopedLogger(this.emitter, this.category, this.defaultStream, traceId);
  }

  public log(
    level: LogLevel,
    message: string,
    meta?: Record<string, any>,
    overrides: Partial<LogEventInput> = {}
  ): void {
    const ctx = getLogContext();
    this.emitter.emit(
      {
        category: this.category,
        stream: overrides.stream || this.defaultStream,
        level,
        message,
        traceId: overrides.traceId || this.defaultTraceId || ctx?.traceId,
        requestId: overrides.requestId || ctx?.requestId,
        authId: overrides.authId || ctx?.actorId,
        authCollection: overrides.authCollection || ctx?.actorCollection,
        appSlug: overrides.appSlug || ctx?.appSlug,
        data: meta !== undefined ? meta : overrides.data,
        ...overrides,
      },
      { skipConsole: true }
    );
  }

  public debug(message: string, meta?: Record<string, any>, overrides: Partial<LogEventInput> = {}): void {
    this.log('debug', message, meta, overrides);
  }

  public info(message: string, meta?: Record<string, any>, overrides: Partial<LogEventInput> = {}): void {
    this.log('info', message, meta, overrides);
  }

  public warn(message: string, meta?: Record<string, any>, overrides: Partial<LogEventInput> = {}): void {
    this.log('warn', message, meta, overrides);
  }

  public error(message: string, meta?: Record<string, any>, overrides: Partial<LogEventInput> = {}): void {
    this.log('error', message, meta, overrides);
  }

  public fatal(message: string, meta?: Record<string, any>, overrides: Partial<LogEventInput> = {}): void {
    this.log('fatal', message, meta, overrides);
  }
}
