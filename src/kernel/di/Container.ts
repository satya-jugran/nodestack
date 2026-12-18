import {
  Constructor,
  ServiceIdentifier,
  Token,
  createToken,
  describeIdentifier,
  normalizeIdentifierKey,
} from './Token';

export { createToken };
export type { Token, Constructor, ServiceIdentifier };

export type Factory<T> = (container: Container) => T;
export type Decorator<T> = (instance: T, container: Container) => T;

type BindingKey = symbol | string | Constructor;

interface Binding<T> {
  readonly type: 'instance' | 'class' | 'factory';
  readonly value?: T;
  readonly factory?: Factory<T>;
  readonly ctor?: Constructor<T>;
  readonly dependencies?: readonly ServiceIdentifier[];
  readonly isSingleton: boolean;
}

/**
 * Zero-dependency hierarchical IoC Container for NodeStack v3.
 *
 * Features:
 * - Phantom-typed `Token<T>` support alongside symbol/string/ctor keys
 * - Parent/child scoping (`createScope()`) for Control Plane -> Tenant isolation
 * - Multi-bindings (`bindMulti*` / `getAll`) for Open/Closed module extensibility
 * - Stackable service decoration (`decorate()`) for wrapping services cleanly via DI
 * - Active resolution-stack cycle detection across classes, factories, and decorators (`A -> B -> A`)
 * - Deferred token locking (`lockToken` / `lockTokens`)
 * - Deterministic reverse-order (LIFO) async `dispose()`
 */
export class Container {
  private readonly bindings = new Map<BindingKey, Binding<any>>();
  private readonly multiBindings = new Map<BindingKey, Array<Binding<any>>>();
  private readonly decorators = new Map<BindingKey, Array<Decorator<any>>>();
  private readonly singletons = new Map<BindingKey, any>();
  private readonly multiSingletons = new Map<BindingKey, Map<number, any>>();
  private readonly creationOrder: any[] = [];
  private readonly lockedTokens = new Set<BindingKey>();
  private readonly parent?: Container;
  public readonly scopeName: string;

  constructor(parent?: Container, scopeName = 'root') {
    this.parent = parent;
    this.scopeName = scopeName;
  }

  /**
   * Create an isolated child container inheriting read-only access to parent bindings.
   */
  public createScope(scopeName = 'child'): Container {
    return new Container(this, scopeName);
  }

  public getParent(): Container | undefined {
    return this.parent;
  }

  /**
   * Lock a token in this scope so its binding or decorators cannot be modified afterwards.
   */
  public lockToken(token: ServiceIdentifier): this {
    this.lockedTokens.add(normalizeIdentifierKey(token));
    return this;
  }

  /**
   * Lock multiple tokens in this scope.
   */
  public lockTokens(tokens: Iterable<ServiceIdentifier>): this {
    for (const token of tokens) {
      this.lockToken(token);
    }
    return this;
  }

  public isLocked(token: ServiceIdentifier): boolean {
    return this.lockedTokens.has(normalizeIdentifierKey(token));
  }

  private checkNotLocked(token: ServiceIdentifier): BindingKey {
    const key = normalizeIdentifierKey(token);
    if (this.lockedTokens.has(key)) {
      throw new Error(
        `[IoC Container:${this.scopeName}] Cannot override locked service token: ${describeIdentifier(key)}`
      );
    }
    return key;
  }

  private trackCreatedInstance(instance: unknown): void {
    if (instance && typeof instance === 'object' && !this.creationOrder.includes(instance)) {
      this.creationOrder.push(instance);
    }
  }

  private createResolutionView(visiting: Set<BindingKey>, trail: string[]): Container {
    const self = this;
    const view = Object.create(self) as Container;
    view.get = <T>(token: ServiceIdentifier<T>): T => self.resolveInternal<T>(token, visiting, trail);
    view.tryGet = <T>(token: ServiceIdentifier<T>): T | undefined => {
      const key = normalizeIdentifierKey(token) as ServiceIdentifier<T>;
      if (!self.hasBinding(key)) {
        return undefined;
      }
      return self.resolveInternal<T>(key, visiting, trail);
    };
    view.getAll = <T>(token: ServiceIdentifier<T>): T[] =>
      self.resolveAllInternal<T>(token, visiting, trail, true);
    view.getAllOwn = <T>(token: ServiceIdentifier<T>): T[] =>
      self.resolveAllInternal<T>(token, visiting, trail, false);
    return view;
  }

  private resolveBindingOwner(key: BindingKey): { owner: Container; binding: Binding<any> } | undefined {
    const local = this.bindings.get(key);
    if (local) {
      return { owner: this, binding: local };
    }
    return this.parent?.resolveBindingOwner(key);
  }

  /**
   * Bind a pre-built instance directly to a token.
   */
  public bindInstance<T>(token: ServiceIdentifier<T>, instance: T): this {
    const key = this.checkNotLocked(token);
    this.bindings.set(key, {
      type: 'instance',
      value: instance,
      isSingleton: true,
    });
    if (this.decorators.has(key)) {
      this.singletons.delete(key);
    } else {
      this.singletons.set(key, instance);
      this.trackCreatedInstance(instance);
    }
    return this;
  }

  /**
   * Bind a factory function to a token.
   */
  public bindFactory<T>(
    token: ServiceIdentifier<T>,
    factory: Factory<T>,
    isSingleton = true
  ): this {
    const key = this.checkNotLocked(token);
    this.bindings.set(key, {
      type: 'factory',
      factory,
      isSingleton,
    });
    this.singletons.delete(key);
    return this;
  }

  /**
   * Bind a class constructor with its dependency tokens.
   */
  public bindClass<T>(
    token: ServiceIdentifier<T>,
    ctor: Constructor<T>,
    dependencies: readonly ServiceIdentifier[] = [],
    isSingleton = true
  ): this {
    const key = this.checkNotLocked(token);
    this.bindings.set(key, {
      type: 'class',
      ctor,
      dependencies,
      isSingleton,
    });
    this.singletons.delete(key);
    return this;
  }

  /**
   * Register an additional multi-bound instance under a shared token.
   */
  public bindMultiInstance<T>(token: ServiceIdentifier<T>, instance: T): this {
    const key = this.checkNotLocked(token);
    const list = this.multiBindings.get(key) || [];
    list.push({ type: 'instance', value: instance, isSingleton: true });
    this.multiBindings.set(key, list);
    this.trackCreatedInstance(instance);
    return this;
  }

  /**
   * Register an additional multi-bound factory under a shared token.
   */
  public bindMultiFactory<T>(
    token: ServiceIdentifier<T>,
    factory: Factory<T>,
    isSingleton = true
  ): this {
    const key = this.checkNotLocked(token);
    const list = this.multiBindings.get(key) || [];
    list.push({ type: 'factory', factory, isSingleton });
    this.multiBindings.set(key, list);
    return this;
  }

  /**
   * Register an additional multi-bound class under a shared token.
   */
  public bindMultiClass<T>(
    token: ServiceIdentifier<T>,
    ctor: Constructor<T>,
    dependencies: readonly ServiceIdentifier[] = [],
    isSingleton = true
  ): this {
    const key = this.checkNotLocked(token);
    const list = this.multiBindings.get(key) || [];
    list.push({ type: 'class', ctor, dependencies, isSingleton });
    this.multiBindings.set(key, list);
    return this;
  }

  /**
   * Register a decorator wrapping the resolved instance of `token` in this scope.
   * Multiple decorators stack in registration order (first registered wraps inner directly).
   * Decorating a token inherited from a parent scope preserves the parent's singleton/transient
   * lifetime and never transfers disposal ownership of an unchanged parent singleton to the child.
   */
  public decorate<T>(token: ServiceIdentifier<T>, decorator: Decorator<T>): this {
    const key = this.checkNotLocked(token);
    const list = this.decorators.get(key) || [];
    list.push(decorator);
    this.decorators.set(key, list);
    this.singletons.delete(key);
    return this;
  }

  /**
   * Resolve a single-bound service instance from this container (falling back to parent scope).
   */
  public get<T>(token: ServiceIdentifier<T>): T {
    return this.resolveInternal<T>(token, new Set<BindingKey>(), []);
  }

  /**
   * Resolve a single-bound service instance if bound in this container or any ancestor; otherwise `undefined`.
   * Returns `undefined` for multi-bound-only tokens (use `getAll()` for multi-bindings).
   */
  public tryGet<T>(token: ServiceIdentifier<T>): T | undefined {
    const key = normalizeIdentifierKey(token) as ServiceIdentifier<T>;
    if (!this.hasBinding(key)) {
      return undefined;
    }
    return this.get<T>(key);
  }

  /**
   * Resolve all multi-bound contributions under `token` (parent contributions first, then local).
   */
  public getAll<T>(token: ServiceIdentifier<T>): T[] {
    return this.resolveAllInternal<T>(token, new Set<BindingKey>(), [], true);
  }

  /**
   * Resolve only the multi-bound contributions registered directly on this container scope
   * (excluding parent scopes). Useful for scope-owned lifecycle participants.
   */
  public getAllOwn<T>(token: ServiceIdentifier<T>): T[] {
    return this.resolveAllInternal<T>(token, new Set<BindingKey>(), [], false);
  }

  private resolveAllInternal<T>(
    token: ServiceIdentifier<T>,
    visiting: Set<BindingKey>,
    trail: string[],
    includeParent = true
  ): T[] {
    const key = normalizeIdentifierKey(token);
    const results: T[] =
      includeParent && this.parent
        ? this.parent.resolveAllInternal<T>(key as ServiceIdentifier<T>, visiting, trail, true)
        : [];

    const localList = this.multiBindings.get(key);
    if (!localList || localList.length === 0) {
      return results;
    }

    let cache = this.multiSingletons.get(key);
    if (!cache) {
      cache = new Map<number, any>();
      this.multiSingletons.set(key, cache);
    }

    for (let i = 0; i < localList.length; i++) {
      const binding = localList[i];
      if (binding.isSingleton && cache.has(i)) {
        results.push(cache.get(i));
        continue;
      }
      const instance = this.instantiateBinding<T>(binding, token, visiting, trail);
      if (binding.isSingleton) {
        cache.set(i, instance);
        this.trackCreatedInstance(instance);
      }
      results.push(instance);
    }

    return results;
  }

  private resolveInternal<T>(
    token: ServiceIdentifier<T>,
    visiting: Set<BindingKey>,
    trail: string[]
  ): T {
    const key = normalizeIdentifierKey(token);
    const label = describeIdentifier(key);

    if (this.singletons.has(key)) {
      return this.singletons.get(key);
    }

    if (visiting.has(key)) {
      const cyclePath = [...trail, label].join(' -> ');
      throw new Error(`[IoC Container:${this.scopeName}] Circular dependency detected: ${cyclePath}`);
    }

    const localBinding = this.bindings.get(key);
    const localDecorators = this.decorators.get(key);

    if (!localBinding) {
      if (this.parent && this.parent.hasBinding(key)) {
        const ancestorMeta = this.parent.resolveBindingOwner(key);
        const parentInstance = this.parent.resolveInternal<T>(
          key as ServiceIdentifier<T>,
          visiting,
          trail
        );
        if (!localDecorators || localDecorators.length === 0) {
          return parentInstance;
        }
        visiting.add(key);
        trail.push(label);
        try {
          const view = this.createResolutionView(visiting, trail);
          let wrapped = parentInstance;
          for (const dec of localDecorators) {
            wrapped = dec(wrapped, view);
          }
          const isSingleton = ancestorMeta ? ancestorMeta.binding.isSingleton : true;
          if (isSingleton) {
            this.singletons.set(key, wrapped);
            if (wrapped !== parentInstance) {
              this.trackCreatedInstance(wrapped);
            }
          }
          return wrapped;
        } finally {
          visiting.delete(key);
          trail.pop();
        }
      }
      throw new Error(
        `[IoC Container:${this.scopeName}] No binding found for token: ${label}`
      );
    }

    visiting.add(key);
    trail.push(label);
    try {
      let instance = this.instantiateBinding<T>(
        localBinding,
        key as ServiceIdentifier<T>,
        visiting,
        trail
      );

      if (localDecorators && localDecorators.length > 0) {
        const view = this.createResolutionView(visiting, trail);
        for (const dec of localDecorators) {
          instance = dec(instance, view);
        }
      }

      if (localBinding.isSingleton) {
        this.singletons.set(key, instance);
        this.trackCreatedInstance(instance);
      }

      return instance;
    } finally {
      visiting.delete(key);
      trail.pop();
    }
  }

  private instantiateBinding<T>(
    binding: Binding<T>,
    token: ServiceIdentifier<T>,
    visiting: Set<BindingKey>,
    trail: string[]
  ): T {
    if (binding.type === 'instance') {
      return binding.value as T;
    }
    if (binding.type === 'factory' && binding.factory) {
      const view = this.createResolutionView(visiting, trail);
      return binding.factory(view);
    }
    if (binding.type === 'class' && binding.ctor) {
      const resolvedDeps = (binding.dependencies || []).map((dep) =>
        this.resolveInternal(dep, visiting, trail)
      );
      return new binding.ctor(...resolvedDeps);
    }
    throw new Error(
      `[IoC Container:${this.scopeName}] Invalid binding configuration for token: ${describeIdentifier(token)}`
    );
  }

  /**
   * Check whether a single-binding exists in this container or any ancestor scope.
   */
  public hasBinding(token: ServiceIdentifier): boolean {
    const key = normalizeIdentifierKey(token);
    if (this.bindings.has(key)) {
      return true;
    }
    return this.parent ? this.parent.hasBinding(key) : false;
  }

  /**
   * Check whether a single-binding exists directly in this container (ignoring ancestors).
   */
  public hasOwnBinding(token: ServiceIdentifier): boolean {
    return this.bindings.has(normalizeIdentifierKey(token));
  }

  /**
   * Check whether a token (single or multi) is bound in this container or any ancestor scope.
   */
  public has(token: ServiceIdentifier): boolean {
    const key = normalizeIdentifierKey(token);
    if (this.bindings.has(key) || this.multiBindings.has(key)) {
      return true;
    }
    return this.parent ? this.parent.has(key) : false;
  }

  /**
   * Check whether a token (single or multi) is bound directly in this container (ignoring ancestors).
   */
  public hasOwn(token: ServiceIdentifier): boolean {
    const key = normalizeIdentifierKey(token);
    return this.bindings.has(key) || this.multiBindings.has(key);
  }

  /**
   * Dispose all disposable singletons created in THIS scope in reverse creation order (LIFO),
   * then clear all local bindings, decorators, and caches. Does NOT dispose parent singletons.
   */
  public async dispose(): Promise<void> {
    const ordered = [...this.creationOrder].reverse();
    for (const instance of ordered) {
      if (instance && typeof instance.dispose === 'function') {
        try {
          await instance.dispose();
        } catch (e) {
          console.error(`[IoC Container:${this.scopeName}] Error disposing service:`, e);
        }
      }
    }
    this.creationOrder.length = 0;
    this.bindings.clear();
    this.multiBindings.clear();
    this.decorators.clear();
    this.singletons.clear();
    this.multiSingletons.clear();
    this.lockedTokens.clear();
  }
}
