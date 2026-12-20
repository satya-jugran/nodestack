import { ConcurrencyLimitError } from '../kernel/errors/AppError';
import type {
  FunctionConfig,
  FunctionExecutionResult,
} from '../modules/compute/functions/types';

/**
 * Raised when serverless function concurrency limits are exceeded.
 * Lives in contracts so both Compute and Messaging/Queue modules can catch it without cycles.
 */
export class FunctionConcurrencyLimitError extends ConcurrencyLimitError {
  constructor(message = 'Serverless function concurrency limit reached. Please retry shortly.') {
    super(message);
  }
}

/**
 * Cross-module Compute invocation port (breaks FunctionService <-> FlowService <-> QueueService cycles).
 */
export interface IFunctionInvoker {
  getFunctionById(id: string): Promise<FunctionConfig | null>;
  getFunctionByName(name: string): Promise<FunctionConfig | null>;
  getAllFunctions?(options?: { search?: string; enabled?: boolean }): Promise<FunctionConfig[]>;
  executeFunction(nameOrId: string, ...args: any[]): Promise<FunctionExecutionResult>;
  executeQueueMessage(nameOrId: string, ...args: any[]): Promise<FunctionExecutionResult>;
  executeScheduledFunction?(nameOrId: string, ...args: any[]): Promise<FunctionExecutionResult>;
  getAvailableCapacity(): number;
  getActiveExecutions(): number;
  getMaxConcurrent(): number;
  [key: string]: any;
}
