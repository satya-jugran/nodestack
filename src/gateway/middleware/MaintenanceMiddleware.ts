import type { FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode } from '@nodestackapp/contracts';
import type { MaintenanceGate } from '../../kernel/maintenance/MaintenanceGate';
import { CloudErrorSerializer } from '../CloudErrorSerializer';

/**
 * Coordinates incoming HTTP requests with the resolved tenant's `MaintenanceGate`
 * so exclusive operations (snapshot restore, database switches) drain in-flight requests cleanly.
 */
export class MaintenanceMiddleware {
  constructor(private readonly fallbackGate?: MaintenanceGate) {}

  public async handle(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
    const gate = req.appScope?.maintenanceGate || this.fallbackGate;
    if (!gate) return;

    const reqId = req._reqId || (req.id as string) || 'req_unknown';
    req._maintenanceGate = gate;

    const isExclusiveMutation =
      (req.method === 'POST' || req.method === 'DELETE' || req.method === 'PATCH') &&
      (req.url.includes('/restore') ||
        req.url.includes('/snapshots') ||
        req.url.includes('/database/switch') ||
        req.url.includes('/cron/schedules'));

    const isExempt =
      isExclusiveMutation ||
      req.url.includes('/restore') ||
      req.url.includes('/database/switch') ||
      req.url.includes('/database/migration-progress') ||
      req.url.startsWith('/api/realtime') ||
      req.url.includes('/messaging/realtime');

    try {
      await gate.trackRequestStart(reqId, isExempt);
    } catch (err: any) {
      const message = err?.message || 'Server is temporarily undergoing maintenance. Please retry.';
      if (req.isV1Api) {
        return CloudErrorSerializer.send(reply, req, {
          statusCode: 503,
          code: ErrorCode.MAINTENANCE_IN_PROGRESS,
          message,
        });
      }
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        message,
      });
    }

    if (req.raw && !req.raw.destroyed) {
      req.raw.once('close', () => {
        gate.trackRequestEnd(reqId);
      });
    }
  }

  public release(req: FastifyRequest): void {
    const reqId = req._reqId;
    const gate = req._maintenanceGate || req.appScope?.maintenanceGate || this.fallbackGate;
    if (reqId && gate) {
      gate.trackRequestEnd(reqId);
    }
  }
}
