import { FastifyRequest, FastifyReply } from 'fastify';
import { BaseController } from './BaseController';
import { AppManager } from '../../../control-plane/tenants/AppManager';
import { CreateAppDto, redactAppModel, UpdateAppDto } from '../../../control-plane/tenants/models/App';

export class AppController extends BaseController {
  constructor(private appManager: AppManager) {
    super();
  }

  public async list(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const apps = (await this.appManager.list()).map((app) => redactAppModel(app));
    this.ok(reply, {
      items: apps,
      totalItems: apps.length,
    });
  }

  public async getOne(
    req: FastifyRequest<{ Params: { appId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const scope = await this.appManager.get(req.params.appId);
    this.ok(reply, redactAppModel(scope.app));
  }

  public async create(
    req: FastifyRequest<{ Body: CreateAppDto }>,
    reply: FastifyReply
  ): Promise<void> {
    const scope = await this.appManager.create(req.body);
    this.ok(reply, redactAppModel(scope.app), 201);
  }

  public async update(
    req: FastifyRequest<{ Params: { appId: string }; Body: UpdateAppDto }>,
    reply: FastifyReply
  ): Promise<void> {
    const updated = await this.appManager.update(req.params.appId, req.body);
    this.ok(reply, redactAppModel(updated));
  }

  public async delete(
    req: FastifyRequest<{ Params: { appId: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    await this.appManager.delete(req.params.appId);
    this.noContent(reply);
  }

  public async resetDemo(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const scope = await this.appManager.resetDemoApp();
    this.ok(reply, {
      success: true,
      tenant: 'ecommerce-demo',
      app: scope ? redactAppModel(scope.app) : null,
    });
  }
}
