import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { ErrorCode } from '@nodestackapp/contracts';
import { AppError } from '../../kernel/errors/AppError';
import type { GatewayRateLimiters } from '../registrars/types';

/**
 * Registers `@fastify/rate-limit` and exposes lazy route-level guard hooks for
 * registration, verification, and SDK log ingestion endpoints.
 */
export class RateLimitConfigurator {
  private registrationHook?: (req: any, reply: any) => Promise<any> | void;
  private verificationHook?: (req: any, reply: any) => Promise<any> | void;
  private logIngestHook?: (req: any, reply: any) => Promise<any> | void;

  public register(app: FastifyInstance): GatewayRateLimiters {
    app.register(rateLimit, {
      global: false,
      addHeaders: {
        'x-ratelimit-limit': true,
        'x-ratelimit-remaining': true,
        'x-ratelimit-reset': true,
        'retry-after': true,
      },
    });

    app.after(() => {
      if (typeof (app as any).rateLimit !== 'function') return;

      const buildLimitErr = (req: FastifyRequest, msg: string) =>
        req.isV1Api
          ? new AppError(msg, 429, undefined, ErrorCode.RATE_LIMIT_EXCEEDED)
          : { statusCode: 429, error: 'Too Many Requests', message: msg };

      this.registrationHook = (app as any).rateLimit({
        max: 10,
        timeWindow: 60000,
        keyGenerator: (req: any) => req.ip,
        errorResponseBuilder: (req: FastifyRequest, context: any) =>
          buildLimitErr(
            req,
            `Too many registration attempts. Please try again in ${Math.ceil(context.ttl / 1000)} seconds.`
          ),
      });

      this.verificationHook = (app as any).rateLimit({
        max: 10,
        timeWindow: 60000,
        keyGenerator: (req: any) => req.ip,
        errorResponseBuilder: (req: FastifyRequest, context: any) =>
          buildLimitErr(
            req,
            `Too many verification requests. Please try again in ${Math.ceil(context.ttl / 1000)} seconds.`
          ),
      });

      this.logIngestHook = (app as any).rateLimit({
        max: 120,
        timeWindow: 60000,
        keyGenerator: (req: any) => req.auth?.apiKeyId || req.auth?.id || req.ip,
        errorResponseBuilder: (req: FastifyRequest, context: any) =>
          buildLimitErr(
            req,
            `Log ingestion rate limit exceeded. Retry in ${Math.ceil(context.ttl / 1000)} seconds.`
          ),
      });
    });

    return {
      registration: async (req: FastifyRequest, reply: FastifyReply) => {
        if (this.registrationHook) return this.registrationHook(req, reply);
      },
      verification: async (req: FastifyRequest, reply: FastifyReply) => {
        if (this.verificationHook) return this.verificationHook(req, reply);
      },
      logIngest: async (req: FastifyRequest, reply: FastifyReply) => {
        if (this.logIngestHook) return this.logIngestHook(req, reply);
      },
    };
  }
}
