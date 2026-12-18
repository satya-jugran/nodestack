/**
 * Re-exports the v3 modular `HttpGateway` under the `HttpServer` name.
 * All HTTP middleware, CORS, error serialization, idempotency, and route registrars
 * live cleanly under `src/gateway/`.
 */
export { HttpGateway as HttpServer, HttpGateway, type HttpGatewayOptions } from '../gateway/HttpGateway';
