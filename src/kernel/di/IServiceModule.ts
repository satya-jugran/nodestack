import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from './Container';

/**
 * Explicit lifecycle participant managed by Host or TenantRuntime.
 * Constructors MUST remain side-effect free; all DDL, timers, subscriptions,
 * and recovery logic run inside these explicit hooks.
 */
export interface ILifecycleParticipant {
  readonly name?: string;
  init?(): Promise<void> | void;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

/**
 * Self-contained Service Module contract implemented by built-in and extension modules.
 */
export interface IServiceModule {
  readonly name: string;
  readonly namespace: string;
  registerHost?(root: Container, role: RuntimeRole): void;
  registerTenant?(tenant: Container, role: RuntimeRole): void;
}
