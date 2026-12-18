import type { FastifyInstance } from 'fastify';
import type { Container } from '../kernel/di/Container';

export type HttpPlane = 'control' | 'data';

export interface RouteRegistrationContext {
  readonly app: FastifyInstance;
  readonly rootContainer: Container;
  readonly prefix: string;
}

/**
 * Multi-bound HTTP route registrar implemented by each service module.
 */
export interface IRouteRegistrar {
  readonly plane: HttpPlane;
  readonly service: string;
  registerRoutes(ctx: RouteRegistrationContext): void;
}

/**
 * Multi-bound OpenAPI fragment contributor implemented by each service module.
 */
export interface IOpenApiContributor {
  readonly service: string;
  contribute(spec: Record<string, any>, options?: Record<string, any>): void;
}

/**
 * Multi-bound Admin UI navigation contributor for built-in and extension modules.
 */
export interface IAdminNavContributor {
  readonly id: string;
  getNavItems(context?: Record<string, any>): Array<{
    id: string;
    label: string;
    icon?: string;
    section?: string;
    order?: number;
  }>;
}

/**
 * Multi-bound CLI command contributor for built-in and extension modules.
 */
export interface ICliCommandContributor {
  readonly name: string;
  registerCommands(program: any): void;
}
