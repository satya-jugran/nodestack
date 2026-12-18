import type { IPermissionContributor, PermissionActionDefinition } from '../../contracts/iam';

/**
 * Open/Closed IAM permission catalog registry populated by service modules
 * via `MULTI_TOKENS.PermissionContributor` or direct registration.
 */
export class PermissionCatalogRegistry {
  private readonly contributors = new Map<string, IPermissionContributor>();

  constructor(initialContributors: readonly IPermissionContributor[] = []) {
    for (const contributor of initialContributors) {
      this.register(contributor);
    }
  }

  public register(contributor: IPermissionContributor): void {
    const service = String(contributor?.service || '').trim().toLowerCase();
    if (!service) {
      throw new Error('Permission contributor must declare a non-empty service namespace');
    }
    this.contributors.set(service, contributor);
  }

  public unregister(service: string): boolean {
    return this.contributors.delete(String(service || '').trim().toLowerCase());
  }

  public listServices(): string[] {
    return Array.from(this.contributors.keys()).sort();
  }

  public getContributors(): IPermissionContributor[] {
    return Array.from(this.contributors.values());
  }

  public getServiceDefinitions(service: string): readonly PermissionActionDefinition[] {
    const contributor = this.contributors.get(String(service || '').trim().toLowerCase());
    if (!contributor) return [];
    return contributor.getPermissionDefinitions();
  }

  public getAllDefinitions(): PermissionActionDefinition[] {
    const defs: PermissionActionDefinition[] = [];
    for (const service of this.listServices()) {
      const contributor = this.contributors.get(service);
      if (contributor) {
        defs.push(...contributor.getPermissionDefinitions());
      }
    }
    return defs;
  }

  public isKnownAction(service: string, action: string): boolean {
    const cleanService = String(service || '').trim().toLowerCase();
    const cleanAction = String(action || '').trim().toLowerCase();
    if (!cleanService || !cleanAction) return false;
    const defs = this.getServiceDefinitions(cleanService);
    return defs.some((d) =>
      d.actions.some((a) => a.trim().toLowerCase() === cleanAction || `${cleanService}:${a.trim().toLowerCase()}` === cleanAction)
    );
  }
}
