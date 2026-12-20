import type { AppModel } from './models/App';
import type { ExternalOidcVerifier } from '../../modules/iam/auth/ExternalOidcVerifier';

/**
 * Per-tenant runtime metadata and mutable state carrier bound to `TOKENS.TenantContext`
 * inside each tenant child `Container`.
 */
export interface TenantRuntimeContext {
  getApp(): AppModel;
  setApp(app: AppModel): void;
  readonly isProduction: () => boolean;
  readonly appDir: string;
  readonly appStorageDir: string;
  readonly appDbPath: string;
  readonly appSnapshotDir: string;
  readonly isControlPlane: boolean;
  getExternalAuth(): ExternalOidcVerifier | undefined;
  setExternalAuth(verifier: ExternalOidcVerifier | undefined): void;
}
