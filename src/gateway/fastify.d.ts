import 'fastify';
import type { Container } from '../kernel/di/Container';
import type { AppScope } from '../apps/AppScope';
import type { AppModel } from '../apps/models/App';
import type { AuthClaims } from '../contracts/iam';
import type { ExecutionContextData } from '../kernel/context/ExecutionContext';
import type { LogTraceContext } from '../logger/LogContext';
import type { MaintenanceGate } from '../core/maintenance/MaintenanceGate';

declare module 'fastify' {
  interface FastifyRequest {
    /** Tenant child DI container for the resolved tenant runtime */
    tenant?: Container;
    /** Resolved tenant runtime (AppScope) */
    appScope?: AppScope;
    /** Resolved tenant metadata summary */
    appContext?: {
      app: AppModel;
      name: string;
      id: string;
    };
    /** Verified caller claims (admin, user, API key, or external OIDC) */
    auth?: AuthClaims | null;
    /** Request execution & tracing metadata */
    traceContext?: ExecutionContextData;
    /** Captured raw request body (for webhook HMAC verification / dynamic routes) */
    rawBody?: string;
    /** Indicates whether the matched route belongs to the v3 `/api/v1/*` API */
    isV1Api?: boolean;
    /** Indicates whether the matched route belongs to the control plane */
    isControlPlane?: boolean;
    /** Internal request tracking fields */
    _reqId?: string;
    _traceId?: string;
    _startTime?: [number, number];
    _logContext?: LogTraceContext;
    _maintenanceGate?: MaintenanceGate;
    _idempotencyScopeKey?: string;
    _idempotencyRequestHash?: string;
    _idempotencyReplayed?: boolean;
    corsPreflightEnabled?: boolean;
  }
}
