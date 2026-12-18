import { describe, it, expect } from 'vitest';
import { Container, createToken } from '../src/kernel/di/Container';
import { TOKENS } from '../src/kernel/di/Tokens';

describe('IoC Container (v3 Hierarchical DI)', () => {
  it('should register and resolve instances with typed tokens', () => {
    const container = new Container();
    const token = createToken<{ name: string }>('TestToken');
    const myService = { name: 'TestService' };

    container.bindInstance(token, myService);
    container.bindInstance(TOKENS.ConfigService, myService);

    expect(container.has(token)).toBe(true);
    expect(container.get(token)).toBe(myService);
    expect(container.get(TOKENS.ConfigService)).toBe(myService);
  });

  it('should register and resolve factories with singleton and transient lifetimes', () => {
    const container = new Container();
    let singletonCount = 0;
    let transientCount = 0;

    container.bindFactory('SingletonCounter', () => ({ count: ++singletonCount }), true);
    container.bindFactory('TransientCounter', () => ({ count: ++transientCount }), false);

    const first = container.get<{ count: number }>('SingletonCounter');
    const second = container.get<{ count: number }>('SingletonCounter');
    expect(first.count).toBe(1);
    expect(second.count).toBe(1);
    expect(first).toBe(second);

    const t1 = container.get<{ count: number }>('TransientCounter');
    const t2 = container.get<{ count: number }>('TransientCounter');
    expect(t1.count).toBe(1);
    expect(t2.count).toBe(2);
    expect(t1).not.toBe(t2);
  });

  it('should resolve class constructors with dependencies', () => {
    const container = new Container();

    class DepA {
      public value = 'A';
    }

    class ServiceB {
      constructor(public depA: DepA) {}
    }

    const depAToken = createToken<DepA>('DepA');
    const serviceBToken = createToken<ServiceB>('ServiceB');

    container.bindClass(depAToken, DepA);
    container.bindClass(serviceBToken, ServiceB, [depAToken]);

    const b = container.get(serviceBToken);
    expect(b.depA).toBeInstanceOf(DepA);
    expect(b.depA.value).toBe('A');
  });

  it('should throw when token is not found and return undefined from tryGet', () => {
    const container = new Container();
    expect(() => container.get('UnknownToken')).toThrow(/No binding found/);
    expect(container.tryGet('UnknownToken')).toBeUndefined();
  });

  it('should isolate child scopes while inheriting parent bindings', async () => {
    const root = new Container(undefined, 'root');
    const hostToken = createToken<string>('HostConfig');
    const tenantToken = createToken<string>('TenantDb');

    root.bindInstance(hostToken, 'host-global');
    root.lockToken(hostToken);

    const tenantA = root.createScope('tenant-a');
    const tenantB = root.createScope('tenant-b');
    tenantA.bindInstance(tenantToken, 'db-a');
    tenantB.bindInstance(tenantToken, 'db-b');

    expect(tenantA.get(hostToken)).toBe('host-global');
    expect(tenantB.get(hostToken)).toBe('host-global');
    expect(tenantA.get(tenantToken)).toBe('db-a');
    expect(tenantB.get(tenantToken)).toBe('db-b');
    expect(root.has(tenantToken)).toBe(false);

    // Locking in root prevents overriding in root, while tenantA can still override locally
    expect(() => root.bindInstance(hostToken, 'mutated')).toThrow(/Cannot override locked/);
    tenantA.bindInstance(hostToken, 'tenant-a-override');
    expect(tenantA.get(hostToken)).toBe('tenant-a-override');
    expect(root.get(hostToken)).toBe('host-global');

    // Disposing child does not dispose parent
    let rootDisposed = false;
    let tenantADisposed = false;
    const rootSvc = createToken<{ dispose: () => void }>('RootSvc');
    const tenantSvc = createToken<{ dispose: () => void }>('TenantSvc');
    root.bindInstance(rootSvc, { dispose: () => { rootDisposed = true; } });
    tenantA.bindInstance(tenantSvc, { dispose: () => { tenantADisposed = true; } });

    await tenantA.dispose();
    expect(tenantADisposed).toBe(true);
    expect(rootDisposed).toBe(false);
  });

  it('should support multi-bindings merged across parent and child scopes', () => {
    const root = new Container(undefined, 'root');
    const routeToken = createToken<string>('RouteRegistrar');

    root.bindMultiInstance(routeToken, 'control-routes');
    root.bindMultiFactory(routeToken, () => 'host-plugin-routes');

    const tenant = root.createScope('tenant-1');
    tenant.bindMultiInstance(routeToken, 'tenant-data-routes');

    expect(root.getAll(routeToken)).toEqual(['control-routes', 'host-plugin-routes']);
    expect(tenant.getAll(routeToken)).toEqual([
      'control-routes',
      'host-plugin-routes',
      'tenant-data-routes',
    ]);
  });

  it('should support stackable decorate() locally and across parent/child scopes', () => {
    const root = new Container(undefined, 'root');
    const evalToken = createToken<(action: string) => string>('PolicyEvaluator');

    root.bindFactory(evalToken, () => (action: string) => `base:${action}`);

    // Stack two decorators in child scope without mutating root
    const tenant = root.createScope('tenant-ext');
    tenant.decorate(evalToken, (inner) => (action) => `scp(${inner(action)})`);
    tenant.decorate(evalToken, (inner) => (action) => `audit(${inner(action)})`);

    expect(tenant.get(evalToken)('read')).toBe('audit(scp(base:read))');
    expect(root.get(evalToken)('read')).toBe('base:read');

    // Locked token cannot be decorated afterwards
    tenant.lockToken(evalToken);
    expect(() => tenant.decorate(evalToken, (x) => x)).toThrow(/Cannot override locked/);
  });

  it('should detect circular dependencies with a clear diagnostic chain', () => {
    const container = new Container();
    const tokenA = createToken<any>('ServiceA');
    const tokenB = createToken<any>('ServiceB');

    class ServiceA {
      constructor(public b: any) {}
    }
    class ServiceB {
      constructor(public a: any) {}
    }

    container.bindClass(tokenA, ServiceA, [tokenB]);
    container.bindClass(tokenB, ServiceB, [tokenA]);

    expect(() => container.get(tokenA)).toThrow(/Circular dependency detected: ServiceA -> ServiceB -> ServiceA/);
  });

  it('should dispose singletons in reverse creation order (LIFO)', async () => {
    const container = new Container();
    const disposedOrder: string[] = [];

    const dbToken = createToken<{ dispose: () => void }>('DB');
    const queueToken = createToken<{ dispose: () => void }>('Queue');
    const cronToken = createToken<{ dispose: () => void }>('Cron');

    container.bindFactory(dbToken, () => ({
      dispose: () => disposedOrder.push('DB'),
    }));
    container.bindFactory(queueToken, (c) => {
      c.get(dbToken);
      return { dispose: () => disposedOrder.push('Queue') };
    });
    container.bindFactory(cronToken, (c) => {
      c.get(queueToken);
      return { dispose: () => disposedOrder.push('Cron') };
    });

    container.get(cronToken);
    await container.dispose();

    expect(disposedOrder).toEqual(['Cron', 'Queue', 'DB']);
  });

  it('should detect cycles across factories, mixed class/factory graphs, and decorators', () => {
    // 1. Factory <-> Factory cycle
    const c1 = new Container();
    const fa = createToken<any>('FactoryA');
    const fb = createToken<any>('FactoryB');
    c1.bindFactory(fa, (c) => ({ b: c.get(fb) }));
    c1.bindFactory(fb, (c) => ({ a: c.get(fa) }));
    expect(() => c1.get(fa)).toThrow(/Circular dependency detected: FactoryA -> FactoryB -> FactoryA/);

    // 2. Class -> Factory -> Class cycle
    const c2 = new Container();
    const clsToken = createToken<any>('ClassX');
    const facToken = createToken<any>('FactoryY');
    class ClassX {
      constructor(public y: any) {}
    }
    c2.bindClass(clsToken, ClassX, [facToken]);
    c2.bindFactory(facToken, (c) => ({ x: c.get(clsToken) }));
    expect(() => c2.get(clsToken)).toThrow(/Circular dependency detected: ClassX -> FactoryY -> ClassX/);

    // 3. Decorator cyclic resolution
    const c3 = new Container();
    const decA = createToken<any>('DecA');
    const decB = createToken<any>('DecB');
    c3.bindFactory(decA, () => ({ name: 'A' }));
    c3.bindFactory(decB, (c) => ({ a: c.get(decA) }));
    c3.decorate(decA, (inner, c) => ({ inner, b: c.get(decB) }));
    expect(() => c3.get(decA)).toThrow(/Circular dependency detected: DecA -> DecB -> DecA/);
  });

  it('should return undefined from tryGet() on multi-bound-only tokens', () => {
    const container = new Container();
    const multiToken = createToken<string>('MultiOnly');
    container.bindMultiInstance(multiToken, 'item-1');
    container.bindMultiInstance(multiToken, 'item-2');

    expect(container.has(multiToken)).toBe(true);
    expect(container.hasBinding(multiToken)).toBe(false);
    expect(container.tryGet(multiToken)).toBeUndefined();
    expect(container.getAll(multiToken)).toEqual(['item-1', 'item-2']);
  });

  it('should preserve parent transient lifetime and disposal boundary when child decorates parent token', async () => {
    const root = new Container(undefined, 'root');

    // 1. Parent singleton returned unchanged by child decorator must NOT be disposed on child.dispose()
    let parentDisposed = false;
    const parentSingleton = {
      configuredByChild: false,
      dispose: () => {
        parentDisposed = true;
      },
    };
    const singletonToken = createToken<typeof parentSingleton>('ParentSingleton');
    root.bindInstance(singletonToken, parentSingleton);

    const child1 = root.createScope('child-1');
    child1.decorate(singletonToken, (inner) => {
      inner.configuredByChild = true;
      return inner;
    });

    const resolved1 = child1.get(singletonToken);
    expect(resolved1).toBe(parentSingleton);
    expect(resolved1.configuredByChild).toBe(true);

    await child1.dispose();
    expect(parentDisposed).toBe(false);

    // 2. Parent transient decorated in child must stay transient (not silently promoted to singleton)
    let createdCount = 0;
    const transientToken = createToken<{ id: number; tagged?: boolean }>('ParentTransient');
    root.bindFactory(transientToken, () => ({ id: ++createdCount }), false);

    const child2 = root.createScope('child-2');
    child2.decorate(transientToken, (inner) => ({ ...inner, tagged: true }));

    const t1 = child2.get(transientToken);
    const t2 = child2.get(transientToken);
    expect(t1.id).toBe(1);
    expect(t2.id).toBe(2);
    expect(t1.tagged).toBe(true);
    expect(t2.tagged).toBe(true);
    expect(t1).not.toBe(t2);
  });
});
