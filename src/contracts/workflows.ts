import type {
  FlowConfig,
  FlowDefinition,
  FlowExecution,
  FlowState,
} from '../modules/workflows/flows/types';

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

/**
 * Pure JSON-graph walker extracting all function names referenced by a Flow definition.
 * Placed in `contracts/workflows.ts` so Compute (`FunctionRepository`) can validate
 * delete/rename references without importing `modules/workflows/*`.
 */
export function extractReferencedFunctionsFromFlow(
  defOrStates: FlowDefinition | Record<string, FlowState> | null | undefined
): Set<string> {
  const referenced = new Set<string>();
  if (!defOrStates || typeof defOrStates !== 'object') {
    return referenced;
  }

  const states: Record<string, FlowState> =
    (defOrStates as FlowDefinition).states || (defOrStates as Record<string, FlowState>);
  if (!states || typeof states !== 'object') {
    return referenced;
  }

  function scanStates(stateRecord: Record<string, any>) {
    if (!stateRecord || typeof stateRecord !== 'object') return;
    for (const state of Object.values(stateRecord)) {
      if (!state || typeof state !== 'object') continue;
      if (state.type === 'Task' && typeof state.function === 'string' && state.function.trim()) {
        referenced.add(state.function.trim());
      } else if (state.type === 'Map' && state.iterator && typeof state.iterator === 'object' && state.iterator.states) {
        scanStates(state.iterator.states);
      } else if (state.type === 'Parallel' && Array.isArray(state.branches)) {
        for (const branch of state.branches) {
          if (branch && typeof branch === 'object' && branch.states) {
            scanStates(branch.states);
          }
        }
      }
    }
  }

  scanStates(states);
  return referenced;
}

/**
 * Pure JSON-graph mutator renaming all references to a function inside a Flow definition.
 */
export function renameReferencedFunctionInFlow(
  defOrStates: FlowDefinition | Record<string, FlowState> | null | undefined,
  oldName: string,
  newName: string
): boolean {
  if (!defOrStates || typeof defOrStates !== 'object') {
    return false;
  }

  const states: Record<string, FlowState> =
    (defOrStates as FlowDefinition).states || (defOrStates as Record<string, FlowState>);
  if (!states || typeof states !== 'object') {
    return false;
  }

  let modified = false;

  function mutateStates(stateRecord: Record<string, any>) {
    if (!stateRecord || typeof stateRecord !== 'object') return;
    for (const state of Object.values(stateRecord)) {
      if (!state || typeof state !== 'object') continue;
      if (state.type === 'Task' && state.function === oldName) {
        state.function = newName;
        modified = true;
      } else if (state.type === 'Map' && state.iterator && typeof state.iterator === 'object' && state.iterator.states) {
        mutateStates(state.iterator.states);
      } else if (state.type === 'Parallel' && Array.isArray(state.branches)) {
        for (const branch of state.branches) {
          if (branch && typeof branch === 'object' && branch.states) {
            mutateStates(branch.states);
          }
        }
      }
    }
  }

  mutateStates(states);
  return modified;
}
