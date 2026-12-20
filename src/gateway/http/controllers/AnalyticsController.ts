import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { TOKENS } from '../../../kernel/di/Tokens';
import { AnalyticsService } from '../../../modules/observability/analytics/AnalyticsService';

export class AnalyticsController extends BaseController {
  constructor(private analyticsService: AnalyticsService) {
    super();
  }

  public async getMetrics(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const analytics = this.resolveTenantService(req, TOKENS.AnalyticsService, this.analyticsService, 'analytics');
    const metrics = await analytics.getMetrics();
    this.ok(reply, metrics);
  }
}
