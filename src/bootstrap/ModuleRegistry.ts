import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../kernel/di/Container';
import type { IServiceModule } from '../kernel/di/IServiceModule';

/**
 * Ordered registry of built-in and extension `IServiceModule`s.
 * Drives host-level and tenant-level dependency registration across the runtime.
 */
export class ModuleRegistry {
  private readonly modules: IServiceModule[] = [];
  private readonly names = new Set<string>();

  constructor(initialModules: readonly IServiceModule[] = []) {
    this.registerMany(initialModules);
  }

  public register(module: IServiceModule): this {
    const cleanName = String(module?.name || '').trim();
    if (!cleanName) {
      throw new Error('IServiceModule must declare a non-empty name');
    }
    if (this.names.has(cleanName)) {
      throw new Error(`Service module '${cleanName}' is already registered`);
    }
    this.names.add(cleanName);
    this.modules.push(module);
    return this;
  }

  public registerMany(modules: readonly IServiceModule[]): this {
    for (const mod of modules) {
      this.register(mod);
    }
    return this;
  }

  public has(name: string): boolean {
    return this.names.has(String(name || '').trim());
  }

  public getModules(): readonly IServiceModule[] {
    return [...this.modules];
  }

  public registerHost(root: Container, role: RuntimeRole): void {
    for (const mod of this.modules) {
      mod.registerHost?.(root, role);
    }
  }

  public registerTenant(tenant: Container, role: RuntimeRole): void {
    for (const mod of this.modules) {
      mod.registerTenant?.(tenant, role);
    }
  }
}
