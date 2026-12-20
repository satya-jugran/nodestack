import { FastifyReply, FastifyRequest } from 'fastify';
import { CloudErrorSerializer } from '../../CloudErrorSerializer';
import type { Token } from '../../../kernel/di/Token';
import { TOKENS } from '../../../kernel/di/Tokens';
import type { TenantRuntimeContext } from '../../../control-plane/tenants/TenantContext';
import type { AppModel } from '../../../control-plane/tenants/models/App';

/**
 * Builds an RFC 6266 / RFC 5987 compliant Content-Disposition header value.
 * Strips ASCII control characters and line separators to prevent HTTP header
 * injection, provides an ASCII-safe quoted fallback `filename="..."`, and
 * encodes the sanitized UTF-8 filename using `filename*=UTF-8''...`.
 */
export function buildContentDispositionHeader(
  filename: string,
  disposition: 'attachment' | 'inline' = 'attachment'
): string {
  const cleaned = (typeof filename === 'string' ? filename : '')
    .replace(/[\x00-\x1f\x7f\u2028\u2029]/g, '')
    .replace(/[/\\]/g, '_')
    .trim();

  const effectiveName = !cleaned || cleaned === '.' || cleaned === '..' ? 'download' : cleaned;
  const asciiFallback = effectiveName.replace(/[^\x20-\x7e]|["\\;]/g, '_') || 'download';

  let encodedInput = effectiveName;
  try {
    encodeURIComponent(encodedInput);
  } catch {
    encodedInput = asciiFallback;
  }

  const rfc5987Encoded = encodeURIComponent(encodedInput).replace(
    /['()*!]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987Encoded}`;
}

export abstract class BaseController {
  /**
   * Resolves a tenant-scoped service from the request's DI container (`req.tenant`),
   * falling back to the controller's default instance when invoked outside HTTP scope.
   */
  protected resolveTenantService<T>(
    req: FastifyRequest | any | undefined,
    token: Token<T>,
    fallback?: T,
    scopeKey?: string
  ): T {
    if (req && req.tenant) {
      const resolved = req.tenant.tryGet(token) as T | undefined;
      if (resolved !== undefined) return resolved;
    }
    if (req && scopeKey && req.appScope && req.appScope[scopeKey] !== undefined) {
      return req.appScope[scopeKey] as T;
    }
    return fallback as T;
  }

  /**
   * Returns the active tenant metadata (`AppModel`) from the request's DI `TenantContext`.
   */
  protected getTenantApp(req?: FastifyRequest | any): AppModel | undefined {
    if (req && req.tenant) {
      const ctx = req.tenant.tryGet(TOKENS.TenantContext) as TenantRuntimeContext | undefined;
      if (ctx) return ctx.getApp();
    }
    if (req && req.appScope && req.appScope.app) {
      return req.appScope.app as AppModel;
    }
    return undefined;
  }

  protected ok<T>(reply: FastifyReply, data: T, statusCode = 200): void {
    reply.status(statusCode).send(data);
  }

  protected noContent(reply: FastifyReply): void {
    reply.status(204).send();
  }

  protected setContentDisposition(
    reply: FastifyReply,
    filename: string,
    disposition: 'attachment' | 'inline' = 'attachment'
  ): void {
    reply.header('Content-Disposition', buildContentDispositionHeader(filename, disposition));
  }

  protected error(reply: FastifyReply, message: string, statusCode = 400, data?: any): void {
    const req = (reply as any).request;
    if (req?.isV1Api) {
      CloudErrorSerializer.send(reply, req, {
        statusCode,
        message,
        details: data,
      });
      return;
    }
    reply.status(statusCode).send({
      statusCode,
      message,
      data,
    });
  }
}
