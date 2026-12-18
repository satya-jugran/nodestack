import type {
  GatewayControllerBundle,
  GatewayDynamicRouteBridge,
  GatewayRateLimiters,
  IBuiltInRouteRegistrar,
} from './types';
import { ControlPlaneRouteRegistrar } from './ControlPlaneRouteRegistrar';
import { IamRouteRegistrar } from './IamRouteRegistrar';
import { DatastoreRouteRegistrar } from './DatastoreRouteRegistrar';
import { StorageRouteRegistrar } from './StorageRouteRegistrar';
import { ComputeRouteRegistrar } from './ComputeRouteRegistrar';
import { WorkflowsRouteRegistrar } from './WorkflowsRouteRegistrar';
import { MessagingRouteRegistrar } from './MessagingRouteRegistrar';
import { SchedulerRouteRegistrar } from './SchedulerRouteRegistrar';
import { ObservabilityRouteRegistrar } from './ObservabilityRouteRegistrar';

export {
  ControlPlaneRouteRegistrar,
  IamRouteRegistrar,
  DatastoreRouteRegistrar,
  StorageRouteRegistrar,
  ComputeRouteRegistrar,
  WorkflowsRouteRegistrar,
  MessagingRouteRegistrar,
  SchedulerRouteRegistrar,
  ObservabilityRouteRegistrar,
};

export type {
  GatewayControllerBundle,
  GatewayDynamicRouteBridge,
  GatewayRateLimiters,
  IBuiltInRouteRegistrar,
};

export function createBuiltInRouteRegistrars(
  controllers: GatewayControllerBundle,
  rateLimiters: GatewayRateLimiters,
  dynamicRoutes: GatewayDynamicRouteBridge
): IBuiltInRouteRegistrar[] {
  return [
    new ControlPlaneRouteRegistrar(controllers, rateLimiters),
    new IamRouteRegistrar(controllers, rateLimiters),
    new DatastoreRouteRegistrar(controllers),
    new StorageRouteRegistrar(controllers),
    new ComputeRouteRegistrar(controllers),
    new WorkflowsRouteRegistrar(controllers),
    new MessagingRouteRegistrar(controllers, dynamicRoutes),
    new SchedulerRouteRegistrar(controllers),
    new ObservabilityRouteRegistrar(controllers, rateLimiters),
  ];
}
