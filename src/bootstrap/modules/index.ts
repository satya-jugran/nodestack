import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { KernelModule, type KernelModuleOptions } from './KernelModule';
import { ControlPlaneModule, type ControlPlaneModuleOptions } from './ControlPlaneModule';
import { BackupModule } from './BackupModule';
import { DatastoreModule } from './DatastoreModule';
import { IamModule } from './IamModule';
import { ObservabilityModule } from './ObservabilityModule';
import { MessagingModule } from './MessagingModule';
import { ComputeModule } from './ComputeModule';
import { WorkflowsModule } from './WorkflowsModule';
import { SchedulerModule } from './SchedulerModule';
import { TemplatesModule } from './TemplatesModule';
import { createBuiltInTenantModules } from './tenantModules';

export {
  KernelModule,
  ControlPlaneModule,
  BackupModule,
  DatastoreModule,
  IamModule,
  ObservabilityModule,
  MessagingModule,
  ComputeModule,
  WorkflowsModule,
  SchedulerModule,
  TemplatesModule,
  createBuiltInTenantModules,
};

export type { KernelModuleOptions, ControlPlaneModuleOptions };

export interface BuiltInModulesOptions {
  readonly kernel?: KernelModuleOptions;
  readonly controlPlane?: ControlPlaneModuleOptions;
}

export function createBuiltInModules(options: BuiltInModulesOptions = {}): IServiceModule[] {
  return [
    new KernelModule(options.kernel),
    new ControlPlaneModule(options.controlPlane),
    new BackupModule(),
    ...createBuiltInTenantModules(),
  ];
}
