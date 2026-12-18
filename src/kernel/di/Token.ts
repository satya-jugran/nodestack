/**
 * Phantom-typed DI Token for compile-time safe container resolution.
 */
export interface Token<T = unknown> {
  readonly id: symbol;
  readonly name: string;
  /** Phantom type brand — never exists at runtime */
  readonly __type?: T;
}

export type Constructor<T = any> = { new (...args: any[]): T };

export type ServiceIdentifier<T = any> = Token<T> | symbol | string | Constructor<T>;

export function createToken<T>(name: string): Token<T> {
  return Object.freeze({
    id: Symbol(name),
    name,
    toString(): string {
      return name;
    },
  });
}

export function isToken(value: unknown): value is Token<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  const name = candidate.name;
  return typeof id === 'symbol' && typeof name === 'string';
}

export function normalizeIdentifierKey(token: ServiceIdentifier): symbol | string | Constructor {
  if (typeof token === 'symbol' || typeof token === 'string' || typeof token === 'function') {
    return token;
  }
  if (typeof token === 'object' && token !== null) {
    const candidate = token as unknown as Record<string, unknown>;
    const id = candidate.id;
    const name = candidate.name;
    if (typeof id === 'symbol' && typeof name === 'string') {
      return id;
    }
  }
  throw new TypeError('[DI] Invalid service identifier: expected a Token, symbol, string, or constructor');
}

export function describeIdentifier(token: ServiceIdentifier | Function): string {
  if (typeof token === 'object' && token !== null) {
    const candidate = token as unknown as Record<string, unknown>;
    const id = candidate.id;
    const name = candidate.name;
    if (typeof id === 'symbol' && typeof name === 'string') {
      return name;
    }
  }
  if (typeof token === 'symbol') return token.description || token.toString();
  if (typeof token === 'function') return token.name || '[AnonymousClass]';
  return String(token);
}
