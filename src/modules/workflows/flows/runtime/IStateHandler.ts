import { FlowState } from '../types';
import type { IFunctionInvoker } from '../../../../contracts/compute';

export interface FlowStateContext {
  flowName: string;
  stateName: string;
  payload: any;
  actor?: any;
  functionService?: IFunctionInvoker;
  loopCounters: Map<string, number>;
  executeSubFlow: (states: Record<string, FlowState>, startAt: string, input: any) => Promise<any>;
  signal?: AbortSignal;
}

export interface StateExecutionResult {
  nextState?: string;
  payload: any;
  isEnd?: boolean;
  status: 'succeeded' | 'failed';
  error?: string;
}

export interface IStateHandler<T extends FlowState = FlowState> {
  execute(state: T, context: FlowStateContext): Promise<StateExecutionResult>;
}
