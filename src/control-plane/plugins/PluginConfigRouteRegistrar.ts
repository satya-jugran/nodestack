import type { FastifyReply, FastifyRequest } from 'fastify';
import type { IPluginHost } from '../../contracts/plugins';
import type { PluginConfigResult } from './types';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { AppScope } from '../tenants/AppScope';
import type { OfficialPluginMetadata } from './PluginRegistry';
import { CloudErrorSerializer, statusCodeToErrorCode } from '../../gateway/CloudErrorSerializer';

export interface PluginConfigRouteActions {
  ensureSettingsLoaded: (db?: DatabaseService) => Promise<void>;
  getOfficialCatalog: (db?: DatabaseService) => OfficialPluginMetadata[];
  enableOfficialPlugin: (id: string, scopeOrDb?: AppScope | DatabaseService) => Promise<PluginConfigResult | null>;
  disableOfficialPlugin: (id: string, scopeOrDb?: AppScope | DatabaseService) => Promise<void>;
  getPluginConfig: (name: string, db?: DatabaseService) => PluginConfigResult;
  updatePluginConfig: (name: string, updates: Record<string, any>, db?: DatabaseService) => Promise<PluginConfigResult>;
}

/**
 * Registers plugin catalog, enable/disable, and configuration HTTP routes on Fastify.
 */
export class PluginConfigRouteRegistrar {
  constructor(
    private readonly host: IPluginHost,
    private readonly actions: PluginConfigRouteActions
  ) {}

  public register(): void {
    const fastify = this.host.server?.app;
    if (!fastify) return;

    const gateway = this.host.server as any;
    if (typeof gateway?.shouldMountPlane === 'function' && !gateway.shouldMountPlane('control')) {
      return;
    }

    this.mountPrefix('/api/v1/control/tenants/:tenantId/extensions', false);

    const includeLegacy =
      typeof gateway?.isLegacyRoutesEnabled === 'function'
        ? gateway.isLegacyRoutesEnabled()
        : false;
    if (includeLegacy) {
      this.mountPrefix('/api', true);
      this.mountPrefix('/api/apps/:appId', true);
    }
  }

  private sendRouteError(req: FastifyRequest, reply: FastifyReply, statusCode: number, message: string): FastifyReply {
    if (req.isV1Api) {
      return CloudErrorSerializer.send(reply, req, {
        code: statusCodeToErrorCode(statusCode),
        message,
        statusCode,
      });
    }
    return reply.status(statusCode).send({ statusCode, message });
  }

  private mountPrefix(prefix: string, isLegacy = false): void {
    const fastify = this.host.server.app;
    const legacyOnSend = async (_req: FastifyRequest, reply: FastifyReply, payload: any) => {
      reply.header('Deprecation', 'true');
      reply.header('Link', '</api/v1/control/openapi.json>; rel="successor-version"');
      return payload;
    };
    const routeOpts: Record<string, any> = {
      preHandler: this.host.authMiddleware.requireSuperAdmin(),
      ...(isLegacy ? { onSend: legacyOnSend } : {}),
    };

    fastify.get(`${prefix}/plugins/available`, routeOpts, async (req: FastifyRequest, reply: FastifyReply) => {
      const targetDb = (req as any).appScope?.db || this.host.db;
      await this.actions.ensureSettingsLoaded(targetDb);
      return reply.send({ plugins: this.actions.getOfficialCatalog(targetDb) });
    });

    fastify.post(`${prefix}/plugins/:name/enable`, routeOpts, async (req: FastifyRequest, reply: FastifyReply) => {
      const { name } = req.params as { name: string };
      const targetScope = (req as any).appScope || this.host.defaultApp;
      try {
        const config = await this.actions.enableOfficialPlugin(name, targetScope);
        return reply.send({
          success: true,
          message: `Plugin "${name}" enabled successfully`,
          config,
        });
      } catch (err: any) {
        const statusCode = err.statusCode || 400;
        return this.sendRouteError(req, reply, statusCode, err.message || `Failed to enable plugin "${name}"`);
      }
    });

    fastify.post(`${prefix}/plugins/:name/disable`, routeOpts, async (req: FastifyRequest, reply: FastifyReply) => {
      const { name } = req.params as { name: string };
      const targetScope = (req as any).appScope || this.host.defaultApp;
      try {
        await this.actions.disableOfficialPlugin(name, targetScope);
        return reply.send({
          success: true,
          message: `Plugin "${name}" disabled successfully`,
        });
      } catch (err: any) {
        const statusCode = err.statusCode || 400;
        return this.sendRouteError(req, reply, statusCode, err.message || `Failed to disable plugin "${name}"`);
      }
    });

    fastify.get(`${prefix}/plugins/:name/config`, routeOpts, async (req: FastifyRequest, reply: FastifyReply) => {
      const { name } = req.params as { name: string };
      const targetDb = (req as any).appScope?.db || this.host.db;
      try {
        await this.actions.ensureSettingsLoaded(targetDb);
        return reply.send(this.actions.getPluginConfig(name, targetDb));
      } catch (err: any) {
        const statusCode = err.statusCode || 404;
        return this.sendRouteError(req, reply, statusCode, err.message || `Plugin "${name}" not found`);
      }
    });

    fastify.put(`${prefix}/plugins/:name/config`, routeOpts, async (req: FastifyRequest, reply: FastifyReply) => {
      const { name } = req.params as { name: string };
      const body = (req.body as any) || {};
      const targetDb = (req as any).appScope?.db || this.host.db;
      try {
        return reply.send(await this.actions.updatePluginConfig(name, body, targetDb));
      } catch (err: any) {
        const statusCode = err.statusCode || 400;
        return this.sendRouteError(req, reply, statusCode, err.message || `Failed to update plugin "${name}" config`);
      }
    });
  }
}
