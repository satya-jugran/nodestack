import type { DatabaseService } from '../datastore/database/DatabaseService';
import type { SchemaService } from '../datastore/schema/SchemaService';
import type { RecordService } from '../datastore/records/RecordService';
import type { IQueueClient } from '../../contracts/messaging';
import type { IPolicyEvaluator } from '../../contracts/iam';
import type { AuthService } from '../iam/auth/AuthService';
import type { ApiKeyService } from '../iam/auth/ApiKeyService';
import type { LogService } from '../observability/logger/LogService';
import type {
  FunctionConfig,
  FunctionCronContext,
  FunctionEventContext,
  FunctionHostServices,
  FunctionRecordQueryOptions,
  FunctionRequestContext,
} from './functions/types';
import { SsrfGuard } from '../../kernel/security/SsrfGuard';
import { ForbiddenError } from '../../kernel/errors/AppError';
import { getLogContext } from '../observability/logger/LogContext';

export interface HostBridgeDependencies {
  readonly db: DatabaseService;
  readonly appScope: { id: string; name: string; displayName?: string };
  readonly schemaService?: SchemaService;
  readonly recordService?: RecordService;
  readonly getQueueService: () => IQueueClient | undefined;
  readonly getAuthzService: () => IPolicyEvaluator | undefined;
  readonly getAuthService: () => AuthService | undefined;
  readonly getApiKeyService: () => ApiKeyService | undefined;
  readonly getLogService: () => LogService | undefined;
}

/**
 * Builds the isolated `core` host SDK bridge and resolves incoming headers/tokens
 * for sandboxed serverless function executions.
 */
export class HostBridgeFactory {
  constructor(private readonly deps: HostBridgeDependencies) {}

  public async resolveAuthFromHeaders(
    headers: Record<string, any> = {}
  ): Promise<{ hasAuthHeader: boolean; resolvedAuth: any }> {
    let authHeader: string | undefined;
    let xApiKey: string | undefined;

    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === 'authorization' && typeof v === 'string') {
        authHeader = v;
      } else if ((lower === 'x-api-key' || lower === 'x-apikey') && typeof v === 'string') {
        xApiKey = v;
      }
    }

    if (xApiKey && xApiKey.trim()) {
      return {
        hasAuthHeader: true,
        resolvedAuth: await this.verifyApiKeyClaims(xApiKey.trim()),
      };
    }

    if (authHeader && authHeader.trim()) {
      const headerVal = authHeader.trim();
      const lower = headerVal.toLowerCase();
      const isApiKeyHeader = lower.startsWith('bearer nsk_') || lower.startsWith('apikey ');
      const token =
        lower.startsWith('bearer ') || lower.startsWith('apikey ')
          ? headerVal.substring(7).trim()
          : headerVal;

      if (!token) {
        return { hasAuthHeader: true, resolvedAuth: null };
      }

      if (isApiKeyHeader || token.startsWith('nsk_')) {
        return {
          hasAuthHeader: true,
          resolvedAuth: await this.verifyApiKeyClaims(token),
        };
      }

      const authService = this.deps.getAuthService();
      if (authService) {
        try {
          const claims = await authService.verifyToken(token);
          await this.applyAdminElevation(claims);
          return { hasAuthHeader: true, resolvedAuth: claims };
        } catch {
          return { hasAuthHeader: true, resolvedAuth: null };
        }
      }
      return { hasAuthHeader: true, resolvedAuth: null };
    }

    return { hasAuthHeader: false, resolvedAuth: undefined };
  }

  public buildHostServices(
    fn: FunctionConfig,
    requestCtx?: FunctionRequestContext,
    eventCtx?: FunctionEventContext,
    actor?: any,
    cronCtx?: FunctionCronContext
  ): FunctionHostServices {
    const effectiveAuth = fn.elevated ? { isAdmin: true, id: 'service-role' } : actor || null;
    const safeFetch = SsrfGuard.createGuardedFetch(fn.allowedDomains, fn.timeoutMs);
    const activeCtx = getLogContext();
    const logService = this.deps.getLogService();
    const fnLogger = logService
      ? logService.child('functions', `fn:${fn.name}`, activeCtx?.traceId)
      : undefined;

    return {
      sdk: {
        records: this.buildRecordsBridge(effectiveAuth),
        queue: this.buildQueueBridge(fn, effectiveAuth),
      },
      network: {
        fetch: safeFetch as any,
      },
      observability: {
        logger: fnLogger
          ? {
              debug: (...args: any[]) => fnLogger.debug(args.map(String).join(' ')),
              log: (...args: any[]) => fnLogger.info(args.map(String).join(' ')),
              info: (...args: any[]) => fnLogger.info(args.map(String).join(' ')),
              warn: (...args: any[]) => fnLogger.warn(args.map(String).join(' ')),
              error: (...args: any[]) => fnLogger.error(args.map(String).join(' ')),
            }
          : undefined,
        log: () => {},
      },
      context: {
        app: this.deps.appScope,
        request: requestCtx,
        event: eventCtx,
        cron: cronCtx,
        env: fn.env || {},
        auth: requestCtx && requestCtx.auth !== undefined ? requestCtx.auth : effectiveAuth || null,
      },
    };
  }

  private async verifyApiKeyClaims(rawKey: string): Promise<any> {
    const apiKeyService = this.deps.getApiKeyService();
    if (!apiKeyService) return null;

    const result = await apiKeyService.verifyKey(rawKey);
    if (!result.valid || !result.apiKey) return null;

    const claims: any = {
      id: result.apiKey.id,
      email: `${result.apiKey.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}@service.nodestack.local`,
      collection: '_api_keys',
      tokenKey: result.apiKey.id,
      authProvider: 'api_key',
      isAdmin: result.apiKey.role === 'admin',
      isApiKey: true,
      apiKeyId: result.apiKey.id,
      apiKeyName: result.apiKey.name,
      scopes: result.apiKey.scopes,
      allowedIps: result.apiKey.allowedIps,
    };
    await this.applyAdminElevation(claims);
    return claims;
  }

  private async applyAdminElevation(claims: any): Promise<void> {
    const authzService = this.deps.getAuthzService();
    if (!claims.isAdmin && authzService && (await authzService.isAppAdmin(claims))) {
      claims.isAdmin = true;
      claims.elevatedByPolicy = true;
    }
  }

  private buildRecordsBridge(effectiveAuth: any) {
    const { db, recordService, schemaService } = this.deps;
    return {
      get: async (collection: string, id: string) => {
        if (recordService) {
          try {
            return await recordService.getOne(collection, id, {}, effectiveAuth);
          } catch (err: any) {
            if (
              err?.name === 'NotFoundError' ||
              err?.statusCode === 404 ||
              (err?.message && err.message.includes('not found'))
            ) {
              return null;
            }
            throw err;
          }
        }
        const quotedCol = db.dialect.quoteIdentifier(collection);
        return await db.get<any>(`SELECT * FROM ${quotedCol} WHERE id = ?`, id);
      },
      list: async (collection: string, options?: FunctionRecordQueryOptions) => {
        if (recordService) {
          try {
            return await recordService.getList(
              collection,
              {
                filter: options?.filter,
                sort: options?.sort,
                page: options?.page || 1,
                perPage: options?.perPage || 30,
                search: options?.search,
              },
              effectiveAuth
            );
          } catch (err: any) {
            if (
              (err?.name === 'ForbiddenError' || err?.statusCode === 403) &&
              !effectiveAuth?.isApiKey &&
              err?.message?.includes('not allowed to list records')
            ) {
              const col = await schemaService?.getCollection(collection);
              if (col && col.rlsEnabled) {
                const limit = options?.perPage || 30;
                const page = options?.page || 1;
                return { items: [], totalItems: 0, totalPages: 0, page, perPage: limit };
              }
            }
            throw err;
          }
        }
        const quotedCol = db.dialect.quoteIdentifier(collection);
        const limit = options?.perPage || 30;
        const page = options?.page || 1;
        const offset = (page - 1) * limit;
        const sql = db.dialect.paginate(`SELECT * FROM ${quotedCol}`, limit, offset);
        const rows = await db.all<any>(sql);
        return { items: rows, totalItems: rows.length, totalPages: 1, page, perPage: limit };
      },
      create: async (collection: string, data: Record<string, any>) => {
        if (!recordService) throw new Error('RecordService not available in function context');
        return await recordService.create(collection, data, effectiveAuth);
      },
      update: async (collection: string, id: string, data: Record<string, any>) => {
        if (!recordService) throw new Error('RecordService not available in function context');
        return await recordService.update(collection, id, data, effectiveAuth);
      },
      delete: async (collection: string, id: string): Promise<boolean> => {
        if (!recordService) throw new Error('RecordService not available in function context');
        await recordService.delete(collection, id, effectiveAuth);
        return true;
      },
    };
  }

  private buildQueueBridge(fn: FunctionConfig, effectiveAuth: any) {
    const requireQueue = () => {
      const qs = this.deps.getQueueService();
      if (!qs) throw new Error('QueueService not available in function context');
      return qs;
    };

    const assertValidUserQueue = (queueName: string, actionLabel: string) => {
      if (!queueName || typeof queueName !== 'string' || !queueName.trim()) {
        throw new Error('Queue name is required');
      }
      const trimmed = queueName.trim();
      if (trimmed.startsWith('_system:')) {
        throw new Error(`Cannot ${actionLabel} reserved _system:* queues from user functions`);
      }
      return trimmed;
    };

    return {
      send: async (queueName: string, payload: any, options?: any) => {
        const qs = requireQueue();
        const trimmed = assertValidUserQueue(queueName, 'enqueue messages into');
        if (options && typeof options === 'object' && typeof options.queue === 'string' && options.queue.trim().startsWith('_system:')) {
          throw new Error('Cannot enqueue messages into reserved _system:* queues from user functions');
        }
        const authzService = this.deps.getAuthzService();
        if (!effectiveAuth?.isAdmin && authzService) {
          const decision = await authzService.authorizeEntity(effectiveAuth, 'queue', trimmed, 'send');
          if (!decision.allowed) {
            throw new ForbiddenError(decision.reason || `Access denied to enqueue messages to '${queueName}'`);
          }
        }
        return await qs.send(trimmed, payload, options);
      },
      claim: async (queueName: string, options?: { visibilityTimeoutSeconds?: number; limit?: number }) => {
        const qs = requireQueue();
        const trimmed = assertValidUserQueue(queueName, 'claim messages from');
        const authzService = this.deps.getAuthzService();
        if (!effectiveAuth?.isAdmin && authzService) {
          const decision = await authzService.authorizeEntity(effectiveAuth, 'queue', trimmed, 'read');
          if (!decision.allowed) {
            throw new ForbiddenError(decision.reason || `Access denied to claim messages from '${queueName}'`);
          }
        }
        const visibility = options?.visibilityTimeoutSeconds ?? 30;
        const limit = Math.max(1, Math.min(options?.limit ?? 1, 50));
        return await qs.claim(trimmed, visibility, limit, `fn_worker_${fn.id}`);
      },
      complete: async (messageId: string, result?: any, claimToken?: string) => {
        const qs = requireQueue();
        if (!messageId || typeof messageId !== 'string') {
          throw new Error('Message ID is required to complete a queue message');
        }
        const msg = await qs.getMessage(messageId);
        if (!msg) return false;
        if (msg.queue.startsWith('_system:')) {
          throw new Error('Cannot complete messages belonging to reserved _system:* queues from user functions');
        }
        return await qs.complete(messageId, result, claimToken);
      },
      fail: async (messageId: string, error?: string, options?: { backoffDelayMs?: number; claimToken?: string }) => {
        const qs = requireQueue();
        if (!messageId || typeof messageId !== 'string') {
          throw new Error('Message ID is required to fail a queue message');
        }
        const msg = await qs.getMessage(messageId);
        if (!msg) return { retried: false, deadLettered: false, attempts: 0 };
        if (msg.queue.startsWith('_system:')) {
          throw new Error('Cannot fail messages belonging to reserved _system:* queues from user functions');
        }
        return await qs.fail(messageId, error || 'Failed by function worker', options?.backoffDelayMs, options?.claimToken);
      },
      touch: async (messageId: string, extensionSeconds?: number, claimToken?: string) => {
        const qs = requireQueue();
        if (!messageId || typeof messageId !== 'string') {
          throw new Error('Message ID is required to touch a queue message');
        }
        const msg = await qs.getMessage(messageId);
        if (!msg) return false;
        if (msg.queue.startsWith('_system:')) {
          throw new Error('Cannot touch messages belonging to reserved _system:* queues from user functions');
        }
        return await qs.touch(messageId, extensionSeconds ?? 30, claimToken);
      },
      getMessage: async (messageId: string) => {
        const qs = requireQueue();
        if (!messageId || typeof messageId !== 'string') return null;
        const msg = await qs.getMessage(messageId);
        if (msg && msg.queue.startsWith('_system:')) return null;
        return msg;
      },
    };
  }
}
