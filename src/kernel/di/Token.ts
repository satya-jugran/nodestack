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
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof (value as Token<unknown>).id === 'symbol' &&
    'name' in value &&
    typeof (value as Token<unknown>).name === 'string'
  );
}

export function normalizeIdentifierKey(token: ServiceIdentifier): symbol | string | Function {
  return isToken(token) ? token.id : (token as symbol | string | Function);
}

export function describeIdentifier(token: ServiceIdentifier): string {
  if (isToken(token)) return token.name;
  if (typeof token === 'symbol') return token.description || token.toString();
  if (typeof token === 'function') return token.name || '[AnonymousClass]';
  return String(token);
}
