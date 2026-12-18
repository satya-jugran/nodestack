import type {
  FlowConfig,
  FlowExecution,
} from '../flows/types';

/**
 * Cross-module Workflow launcher port (breaks FunctionService <-> FlowService cycle).
 */
export interface IWorkflowLauncher {
  getFlow(nameOrId: string): Promise<FlowConfig | null>;
  getAllFlows(options?: { search?: string; enabled?: boolean }): Promise<FlowConfig[]>;
  getFlowsReferencingFunction(functionName: string, functionId?: string): Promise<FlowConfig[]>;
  executeFlow(nameOrId: string, ...args: any[]): Promise<FlowExecution>;
  getExecutionById?(executionId: string): Promise<FlowExecution | null>;
  cancelExecution?(executionId: string, reason?: string): Promise<any>;
  [key: string]: any;
}
