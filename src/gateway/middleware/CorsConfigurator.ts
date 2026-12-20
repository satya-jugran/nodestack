import type { FastifyInstance, FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import type { ConfigService, CorsConfigOptions } from '../../kernel/config/ConfigService';

/**
 * Configures CORS policy on the Fastify gateway instance with strict
 * credential/wildcard protections (CWE-942).
 */
export class CorsConfigurator {
  constructor(private readonly config: ConfigService) {}

  public register(app: FastifyInstance): void {
    if (this.config.cors === false) {
      return;
    }

    const configCors: CorsConfigOptions =
      typeof this.config.cors === 'object' && this.config.cors !== null ? this.config.cors : {};

    const defaultMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
    const defaultExposedHeaders = [
      'x-request-id',
      'x-trace-id',
      'x-idempotency-replayed',
      'x-simulated-delay',
      'x-simulated-chaos',
      'x-simulated-error',
      'x-simulated-fail-rate',
    ];

    const methods = configCors.methods || defaultMethods;
    const exposedHeaders = configCors.exposedHeaders || defaultExposedHeaders;
    const allowedHeaders = configCors.allowedHeaders ?? null;
    const maxAge = configCors.maxAge ?? null;

    const localhostRegex = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

    const isWildcardOrigin =
      configCors.origin === '*' ||
      (typeof configCors.origin === 'string' && configCors.origin.trim() === '*') ||
      (Array.isArray(configCors.origin) &&
        configCors.origin.some((p) => typeof p === 'string' && p.trim() === '*'));

    const isPermissiveOrigin = configCors.origin === true || isWildcardOrigin;
    const isPermissiveCredentials =
      configCors.credentials === true ||
      (configCors as any)._permissiveCredentialsAttempted === true ||
      (configCors.origin === true && configCors.credentials !== false);

    if (isPermissiveOrigin && isPermissiveCredentials) {
      console.warn(
        '[HttpGateway] Warning: CORS configuration has both permissive origin and credentials enabled. Allowing credentialed requests from arbitrary or reflected origins poses a security risk.'
      );
    }

    const isMatch = (origin: string, pattern: string | RegExp | Array<string | RegExp>): boolean => {
      if (Array.isArray(pattern)) {
        return pattern.some((p) => isMatch(origin, p));
      }
      if (pattern instanceof RegExp) {
        if (pattern.global || pattern.sticky) {
          pattern.lastIndex = 0;
          return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).test(origin);
        }
        return pattern.test(origin);
      }
      if (typeof pattern === 'string') {
        const trimmed = pattern.trim();
        if (trimmed === '*') return false;
        return origin.replace(/\/+$/, '') === trimmed.replace(/\/+$/, '');
      }
      return false;
    };

    const isTrustedOrigin = (origin: string): boolean => {
      if (isWildcardOrigin || configCors.origin === false) {
        return false;
      }

      if (configCors.origin !== undefined && configCors.origin !== true) {
        if (typeof configCors.origin !== 'function') {
          return isMatch(origin, configCors.origin);
        }
      }

      if (this.config.dev) {
        if (localhostRegex.test(origin)) {
          return true;
        }
        if (this.config.host && this.config.host !== '0.0.0.0') {
          const selfHttp = `http://${this.config.host}:${this.config.port}`;
          const selfHttps = `https://${this.config.host}:${this.config.port}`;
          if (isMatch(origin, [selfHttp, selfHttps])) {
            return true;
          }
        }
      }

      return false;
    };

    app.register(cors, {
      delegator: (req: FastifyRequest, callback: (err: Error | null, corsOptions?: any) => void) => {
        const origin = req.headers.origin;

        if (!origin) {
          callback(null, { origin: false });
          return;
        }

        if (configCors.origin === false) {
          callback(null, { origin: false, credentials: false });
          return;
        }

        if (typeof configCors.origin === 'function') {
          const fn = configCors.origin;
          const handleResult = (allow: boolean) => {
            if (!allow) {
              callback(null, { origin: false, credentials: false });
            } else {
              callback(null, {
                origin,
                credentials: configCors.credentials !== false,
                methods,
                allowedHeaders,
                exposedHeaders,
                maxAge,
              });
            }
          };

          try {
            if (fn.length >= 2) {
              fn(origin, (err, allow) => {
                if (err) return callback(err);
                handleResult(Boolean(allow));
              });
            } else {
              const res = (fn as any)(origin);
              if (res && typeof res.then === 'function') {
                res.then((allow: boolean) => handleResult(Boolean(allow))).catch(callback);
              } else {
                handleResult(Boolean(res));
              }
            }
          } catch (err: any) {
            callback(err);
          }
          return;
        }

        if (isWildcardOrigin) {
          callback(null, {
            origin: '*',
            credentials: false,
            methods,
            allowedHeaders,
            exposedHeaders,
            maxAge,
          });
          return;
        }

        if (configCors.origin === true) {
          const trusted = isTrustedOrigin(origin);
          callback(null, {
            origin: true,
            credentials: trusted ? configCors.credentials !== false : false,
            methods,
            allowedHeaders,
            exposedHeaders,
            maxAge,
          });
          return;
        }

        if (isTrustedOrigin(origin)) {
          callback(null, {
            origin: true,
            credentials: configCors.credentials !== false,
            methods,
            allowedHeaders,
            exposedHeaders,
            maxAge,
          });
          return;
        }

        if (configCors.allowDevReflection && this.config.dev) {
          callback(null, {
            origin: true,
            credentials: false,
            methods,
            allowedHeaders,
            exposedHeaders,
            maxAge,
          });
          return;
        }

        callback(null, { origin: false, credentials: false });
      },
    });
  }
}
