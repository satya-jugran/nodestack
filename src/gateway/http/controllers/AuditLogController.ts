import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { TOKENS } from '../../../kernel/di/Tokens';
import { AuditLogService, AuditQueryOptions } from '../../../modules/observability/audit/AuditLogService';

export class AuditLogController extends BaseController {
  constructor(private auditLogService: AuditLogService) {
    super();
  }

  private getAuditService(req: FastifyRequest): AuditLogService {
    return this.resolveTenantService(req, TOKENS.AuditLogService, this.auditLogService, 'auditLogs');
  }

  public async getGlobalLogs(
    req: FastifyRequest<{ Querystring: AuditQueryOptions }>,
    reply: FastifyReply
  ): Promise<void> {
    const auditService = this.getAuditService(req);
    const result = await auditService.getGlobalLogs(req.query || {});
    this.ok(reply, result);
  }

  public async getRecordHistory(
    req: FastifyRequest<{
      Params: { collection: string; id: string };
      Querystring: { page?: number; perPage?: number };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const { collection, id } = req.params;
    const page = Math.max(1, Number(req.query.page) || 1);
    const perPage = Math.min(100, Math.max(1, Number(req.query.perPage) || 25));

    const auditService = this.getAuditService(req);
    const result = await auditService.getRecordHistory(collection, id, page, perPage);
    this.ok(reply, result);
  }

  public async pruneLogs(
    req: FastifyRequest<{ Body: { olderThanDays: number } }>,
    reply: FastifyReply
  ): Promise<void> {
    const days = Math.max(1, Number(req.body?.olderThanDays) || 90);
    const auditService = this.getAuditService(req);
    const deletedCount = await auditService.pruneLogs(days);
    this.ok(reply, { success: true, deletedCount, olderThanDays: days });
  }
}
