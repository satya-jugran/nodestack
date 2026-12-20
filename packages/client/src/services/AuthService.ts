import { BaseService } from './BaseService';
import type {
  AuthMethodsList,
  AuthResponse,
  IamIdentityModel,
  IamUserModel,
  OAuth2AuthOptions,
  OAuthAuthResponse,
  PublicAppAuthConfig,
  RegisterOptions,
  UpdateAppAuthConfigDto,
  UpdateMeOptions,
} from '../types';

/**
 * End-user authentication & self-service identity management service
 * targeting the canonical `/api/auth/*` endpoints.
 */
export class AuthService extends BaseService {
  private get authPrefix(): string {
    return this.tenantPath('iam', '/auth');
  }

  /**
   * Registers a new local IAM user and persists the issued session token to authStore.
   */
  public async register(data: RegisterOptions): Promise<AuthResponse> {
    const result = await this.send<AuthResponse>(`${this.authPrefix}/register`, {
      method: 'POST',
      body: data,
    });

    if (result && result.token) {
      this.client.authStore.save(result.token, result.user as any);
    }

    return result;
  }

  /**
   * Authenticates an existing local IAM user by email and password.
   * On success, automatically persists the token and user to authStore.
   */
  public async login(email: string, password: string): Promise<AuthResponse> {
    const result = await this.send<AuthResponse>(`${this.authPrefix}/login`, {
      method: 'POST',
      body: { email, password },
    });

    if (result && result.token) {
      this.client.authStore.save(result.token, result.user as any);
    }

    return result;
  }

  /**
   * Refreshes the currently authenticated user's JWT and updates authStore.
   */
  public async refresh(): Promise<AuthResponse> {
    const result = await this.send<AuthResponse>(`${this.authPrefix}/refresh`, {
      method: 'POST',
    });

    if (result && result.token) {
      this.client.authStore.save(result.token, result.user as any);
    }

    return result;
  }

  /**
   * Logs out the current user (rotating their tokenKey server-side) and clears authStore.
   */
  public async logout(): Promise<void> {
    try {
      await this.send<void>(`${this.authPrefix}/logout`, {
        method: 'POST',
      });
    } finally {
      this.client.authStore.clear();
    }
  }

  /**
   * Returns the currently authenticated IAM user profile (including roles).
   */
  public async me(): Promise<IamUserModel> {
    const user = await this.send<IamUserModel>(`${this.authPrefix}/me`, {
      method: 'GET',
    });
    if (this.client.authStore.token && user) {
      this.client.authStore.save(this.client.authStore.token, user as any);
    }
    return user;
  }

  /**
   * Updates the currently authenticated user's self-service profile fields
   * (`displayName`, `avatar`, or password change with `oldPassword` + `password`).
   */
  public async updateMe(data: UpdateMeOptions): Promise<IamUserModel> {
    const user = await this.send<IamUserModel>(`${this.authPrefix}/me`, {
      method: 'PATCH',
      body: data,
    });
    if (this.client.authStore.token && user) {
      this.client.authStore.save(this.client.authStore.token, user as any);
    }
    return user;
  }

  /**
   * Lists enabled authentication methods and configured OAuth2 providers (with PKCE challenges).
   */
  public async listMethods(redirectUri?: string): Promise<AuthMethodsList> {
    return this.send<AuthMethodsList>(`${this.authPrefix}/methods`, {
      method: 'GET',
      query: redirectUri ? { redirectUri } : undefined,
    });
  }

  /**
   * Authenticates using OAuth2 with PKCE code exchange via `/api/auth/oauth2`.
   * Supports both direct code exchange and browser popup/callback flows.
   */
  public async authWithOAuth2(options: OAuth2AuthOptions): Promise<OAuthAuthResponse> {
    let code = options.code;
    let codeVerifier = options.codeVerifier;

    if (
      (options.urlCallback || options.popup || (typeof window !== 'undefined' && !code && !codeVerifier)) &&
      (!code || !codeVerifier)
    ) {
      const authMethods = await this.listMethods(options.redirectUrl);
      const provider = authMethods.authProviders.find(
        (p) => p.name.toLowerCase() === options.provider.toLowerCase()
      );

      if (!provider) {
        throw new Error(`OAuth provider '${options.provider}' is not enabled or configured.`);
      }

      codeVerifier = provider.codeVerifier;
      const expectedState = provider.state;

      let expectedOrigin: string | null = null;
      if (typeof window !== 'undefined' && window.location) {
        if (options.redirectUrl) {
          try {
            expectedOrigin = new URL(options.redirectUrl, window.location.href).origin;
          } catch {
            expectedOrigin = window.location.origin;
          }
        } else {
          expectedOrigin = window.location.origin;
        }
      }

      let popup: Window | null = options.popup || null;
      if (options.urlCallback) {
        const cbResult = options.urlCallback(provider.authUrl);
        if (!popup && cbResult && typeof (cbResult as any).postMessage === 'function') {
          popup = cbResult as Window;
        }
      } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
        popup = window.open(provider.authUrl, '_blank', 'width=600,height=700');
        if (!popup) {
          throw new Error('Failed to open OAuth popup window. It may have been blocked by the browser.');
        }
      }

      return new Promise<OAuthAuthResponse>((resolve, reject) => {
        if (typeof window !== 'undefined' && window.addEventListener) {
          let pollTimer: any = null;

          const cleanup = () => {
            if (pollTimer) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            if (typeof window !== 'undefined' && window.removeEventListener) {
              window.removeEventListener('message', handler);
            }
          };

          const handler = async (event: MessageEvent) => {
            if (!event.data || typeof event.data !== 'object' || event.data.type !== 'nodestack_oauth_callback') {
              return;
            }
            if (expectedOrigin && event.origin !== expectedOrigin) {
              return;
            }
            if (popup) {
              if (event.source !== popup) {
                return;
              }
            } else if (event.source === window) {
              return;
            }
            if (expectedState && event.data.state !== expectedState) {
              return;
            }

            cleanup();

            if (popup && typeof popup.close === 'function') {
              try {
                popup.close();
              } catch {}
            }

            if (event.data.error) {
              const errMsg =
                typeof event.data.error === 'string'
                  ? event.data.error
                  : event.data.error.message || event.data.error_description || JSON.stringify(event.data.error);
              return reject(new Error(errMsg));
            }

            if (!event.data.code) {
              return reject(new Error('OAuth callback message is missing authorization code.'));
            }

            try {
              const res = await this.authWithOAuth2({
                provider: options.provider,
                code: event.data.code,
                codeVerifier,
                redirectUrl: options.redirectUrl,
                state: expectedState,
                user: event.data.user || options.user,
                extraData: event.data.extraData || options.extraData,
              });
              resolve(res);
            } catch (err) {
              reject(err);
            }
          };

          window.addEventListener('message', handler);

          if (popup) {
            pollTimer = setInterval(() => {
              if (popup && popup.closed) {
                cleanup();
                reject(new Error('The OAuth popup window was closed before completing authentication.'));
              }
            }, 500);
          }
        } else {
          reject(new Error('urlCallback requires code and codeVerifier in non-browser environments.'));
        }
      });
    }

    if (!code || !codeVerifier) {
      throw new Error('Both code and codeVerifier are required for OAuth2 authentication');
    }

    const result = await this.send<OAuthAuthResponse>(`${this.authPrefix}/oauth2`, {
      method: 'POST',
      body: {
        provider: options.provider,
        code,
        codeVerifier,
        state: options.state,
        redirectUrl: options.redirectUrl,
        user: options.user,
        extraData: options.extraData,
      },
    });

    if (result && result.token) {
      this.client.authStore.save(result.token, result.user as any);
    }

    return result;
  }

  /**
   * Lists external social/OIDC identities linked to the currently authenticated user.
   */
  public async listMyIdentities(): Promise<IamIdentityModel[]> {
    const res = await this.send<{ items: IamIdentityModel[]; totalItems: number } | IamIdentityModel[]>(
      `${this.authPrefix}/me/identities`,
      { method: 'GET' }
    );
    return Array.isArray(res) ? res : res?.items || [];
  }

  /**
   * Unlinks an external identity from the currently authenticated user.
   */
  public async unlinkMyIdentity(identityId: string): Promise<boolean> {
    await this.send<void>(`${this.authPrefix}/me/identities/${encodeURIComponent(identityId)}`, {
      method: 'DELETE',
    });
    return true;
  }

  /**
   * Requests an email verification token/email for the given address.
   */
  public async requestVerification(email: string): Promise<{ message: string }> {
    return this.send<{ message: string }>(`${this.authPrefix}/request-verification`, {
      method: 'POST',
      body: { email },
    });
  }

  /**
   * Confirms email verification using a verification token.
   */
  public async confirmVerification(token: string): Promise<{ message: string; verified: boolean }> {
    return this.send<{ message: string; verified: boolean }>(`${this.authPrefix}/confirm-verification`, {
      method: 'POST',
      body: { token },
    });
  }

  /**
   * Retrieves public authentication configuration (`authMode`, registration policy, OIDC metadata).
   */
  public async getConfig(): Promise<PublicAppAuthConfig> {
    return this.send<PublicAppAuthConfig>(`${this.authPrefix}/config`, {
      method: 'GET',
    });
  }

  /**
   * Updates application authentication policy configuration (Admin / App Admin).
   */
  public async updateConfig(data: UpdateAppAuthConfigDto): Promise<any> {
    return this.send(`${this.authPrefix}/config`, {
      method: 'PUT',
      body: data,
    });
  }
}
