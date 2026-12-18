import * as crypto from 'crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import { TOKENS } from '../../kernel/di/Tokens';
import type { IIdempotencyStore } from '../../contracts/distributed';
import { CloudErrorSerializer } from '../CloudErrorSerializer';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_KEY_LENGTH = 255;

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function canonicalizeQuery(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return '';
  const params = Array.from(new URLSearchParams(rawUrl.slice(qIdx + 1)).entries());
  params.sort(([aKey, aVal], [bKey, bVal]) => (aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey)));
  return params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

/**
 * HTTP `Idempotency-Key` middleware for authenticated mutating `/api/v1/*` requests.
 *
 * Attached via Fastify's `onRoute` hook to the END of each mutating `/api/v1/*` route's
 * `preHandler` chain so route-level authorization (`requireAdmin`, `requirePermission`,
 * `requireSuperAdmin`) and rate-limit guards ALWAYS run before any cached response replay.
 * Backed dynamically by `TOKENS.IdempotencyStore` (swappable via `configureHost()`).
 */
export class IdempotencyMiddleware {
  constructor(
    private readonly rootContainer: Container,
    private readonly ttlMs: number = DEFAULT_IDEMPOTENCY_TTL_MS
  ) {}

  private getStore(): IIdempotencyStore | undefined {
    return this.rootContainer.tryGet<IIdempotencyStore>(TOKENS.IdempotencyStore);
  }

  private async handlePreHandler(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
    if (!req.isV1Api || !MUTATING_METHODS.has(req.method)) {
      return;
    }

    const rawHeader = req.headers['idempotency-key'];
    if (rawHeader === undefined) {
      return;
    }

    const key = Array.isArray(rawHeader) ? rawHeader[0]?.trim() : String(rawHeader).trim();
    if (!key || key.length > MAX_KEY_LENGTH) {
      return CloudErrorSerializer.send(reply, req, {
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: `Idempotency-Key header must be a non-empty string up to ${MAX_KEY_LENGTH} characters`,
      });
    }

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('multipart/form-data')) {
      return CloudErrorSerializer.send(reply, req, {
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Idempotency-Key is not supported on multipart/form-data requests',
      });
    }

    // Only cache/replay idempotent responses for authenticated principals to prevent cross-caller anonymous leaks
    const actorId = req.auth?.id;
    if (!actorId) {
      return;
    }

    const store = this.getStore();
    if (!store) return;

    const rawUrl = req.url || '';
    const urlPath = rawUrl.split('?')[0];
    const canonicalQuery = canonicalizeQuery(rawUrl);
    const tenantPart = req.isControlPlane ? 'control' : req.appScope?.app?.name || 'default';
    const scopeKey = `${tenantPart}:${actorId}:${req.method}:${urlPath}:${key}`;

    const payloadHash = crypto
      .createHash('sha256')
      .update(`${req.method}\n${urlPath}\n${canonicalQuery}\n${stableStringify(req.body ?? null)}`)
      .digest('hex');

    const state = await store.tryBegin(scopeKey, payloadHash, this.ttlMs);

    if (state === 'completed') {
      const record = await store.get(scopeKey);
      if (record) {
        req._idempotencyReplayed = true;
        reply.header('x-idempotency-replayed', 'true');
        if (record.headers) {
          for (const [hKey, hVal] of Object.entries(record.headers)) {
            reply.header(hKey, hVal);
          }
        }
        return reply.status(record.statusCode).send(record.body);
      }
    }

    if (state === 'conflict') {
      return CloudErrorSerializer.send(reply, req, {
        statusCode: 409,
        code: ErrorCode.IDEMPOTENCY_CONFLICT,
        message: 'Idempotency-Key has already been used with a different request payload',
      });
    }

    if (state === 'in_progress') {
      return CloudErrorSerializer.send(reply, req, {
        statusCode: 409,
        code: ErrorCode.IDEMPOTENCY_CONFLICT,
        message: 'A request with this Idempotency-Key is currently in progress',
      });
    }

    req._idempotencyScopeKey = scopeKey;
    req._idempotencyRequestHash = payloadHash;
  }

  public register(app: FastifyInstance): void {
    const preHandler = (req: FastifyRequest, reply: FastifyReply) => this.handlePreHandler(req, reply);

    // Append idempotency preHandler AFTER every mutating /api/v1/* route's authz & rate-limit preHandlers
    app.addHook('onRoute', (routeOptions) => {
      const url = routeOptions.url || '';
      if (!url.startsWith('/api/v1/')) return;

      const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
      const hasMutatingMethod = methods.some((m) => MUTATING_METHODS.has(String(m).toUpperCase()));
      if (!hasMutatingMethod) return;

      if (!routeOptions.preHandler) {
        routeOptions.preHandler = [preHandler];
      } else if (Array.isArray(routeOptions.preHandler)) {
        routeOptions.preHandler = [...routeOptions.preHandler, preHandler];
      } else {
        routeOptions.preHandler = [routeOptions.preHandler, preHandler];
      }
    });

    app.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply, payload: any) => {
      const scopeKey = req._idempotencyScopeKey;
      const requestHash = req._idempotencyRequestHash;
      if (!scopeKey || !requestHash || req._idempotencyReplayed) {
        return payload;
      }

      const store = this.getStore();
      if (!store) return payload;

      req._idempotencyScopeKey = undefined;
      req._idempotencyRequestHash = undefined;

      // Consistently release the key on any error response (4xx/5xx) so clients can fix & retry cleanly
      if (reply.statusCode >= 400) {
        await store.release(scopeKey).catch(() => {});
        return payload;
      }

      let bodyToStore: unknown = payload;
      if (typeof payload === 'string') {
        try {
          bodyToStore = JSON.parse(payload);
        } catch {
          bodyToStore = payload;
        }
      }

      const contentType = reply.getHeader('content-type');
      const headers: Record<string, string> = {};
      if (typeof contentType === 'string') {
        headers['content-type'] = contentType;
      }

      await store
        .complete(
          scopeKey,
          {
            requestHash,
            statusCode: reply.statusCode,
            body: bodyToStore,
            headers,
          },
          this.ttlMs
        )
        .catch(() => {});

      return payload;
    });

    app.addHook('onError', async (req: FastifyRequest) => {
      const scopeKey = req._idempotencyScopeKey;
      if (!scopeKey) return;
      req._idempotencyScopeKey = undefined;
      req._idempotencyRequestHash = undefined;
      const store = this.getStore();
      if (store) {
        await store.release(scopeKey).catch(() => {});
      }
    });
  }
}
