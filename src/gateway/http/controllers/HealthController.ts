import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { ConfigService } from '../../../kernel/config/ConfigService';

export class HealthController extends BaseController {
  constructor(
    private config: ConfigService,
    private role: string = 'all-in-one'
  ) {
    super();
  }

  public async getHealth(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.ok(reply, {
      status: 'ok',
      version: '3.1.0',
      role: this.role,
      appName: this.config.appName,
      uptime: process.uptime(),
      memory: process.memoryUsage(),
    });
  }

  public async getSettings(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.ok(reply, {
      appName: this.config.appName,
      version: '3.1.0',
      role: this.role,
    });
  }
}
