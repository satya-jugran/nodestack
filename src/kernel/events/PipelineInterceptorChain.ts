import { ErrorCode } from '@nodestackapp/contracts';
import type {
  InterceptorContext,
  IPipelineInterceptorChain,
  PipelineInterceptor,
} from '../../contracts/distributed';
import { AppError } from '../errors/AppError';

interface RegisteredInterceptor {
  readonly operation: string;
  readonly target?: string;
  readonly handler: PipelineInterceptor<any>;
}

/**
 * In-transaction / synchronous pre-mutation interceptor pipeline.
 * Separates synchronous validation/cancellation hooks from asynchronous CloudEvents.
 */
export class PipelineInterceptorChain implements IPipelineInterceptorChain {
  private readonly interceptors: RegisteredInterceptor[] = [];

  public register<TPayload = unknown>(
    operation: string,
    targetOrHandler: string | PipelineInterceptor<TPayload>,
    handler?: PipelineInterceptor<TPayload>
  ): () => void {
    let entry: RegisteredInterceptor;
    if (typeof targetOrHandler === 'string' && handler) {
      entry = { operation, target: targetOrHandler, handler: handler as PipelineInterceptor<any> };
    } else if (typeof targetOrHandler === 'function') {
      entry = { operation, handler: targetOrHandler as PipelineInterceptor<any> };
    } else {
      return () => {};
    }
    this.interceptors.push(entry);
    return () => {
      const idx = this.interceptors.indexOf(entry);
      if (idx !== -1) {
        this.interceptors.splice(idx, 1);
      }
    };
  }

  public async execute<TPayload = unknown>(
    operation: string,
    target: string,
    payload: TPayload
  ): Promise<InterceptorContext<TPayload>> {
    let canceled = false;
    let cancelReason: string | undefined;

    const ctx: InterceptorContext<TPayload> = {
      operation,
      target,
      payload,
      cancel(reason?: string) {
        canceled = true;
        cancelReason = reason || 'Operation canceled by interceptor';
      },
      get isCanceled() {
        return canceled;
      },
      get cancelReason() {
        return cancelReason;
      },
    };

    for (const entry of [...this.interceptors]) {
      if (entry.operation !== operation) continue;
      if (entry.target && entry.target !== '*' && entry.target !== target) continue;
      await entry.handler(ctx);
      if (canceled) {
        throw new AppError(
          cancelReason || 'Operation canceled by interceptor',
          400,
          undefined,
          ErrorCode.VALIDATION_ERROR
        );
      }
    }

    return ctx;
  }

  public clear(): void {
    this.interceptors.length = 0;
  }
}
