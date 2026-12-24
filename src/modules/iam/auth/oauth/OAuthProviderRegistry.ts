import * as crypto from 'crypto';
import { IOAuthProvider, OAuthProviderConfig, AuthMethodProviderInfo, PkceSession } from './types';
import { AppError, ConflictError } from '../../../../kernel/errors/AppError';
import type { ICacheStore } from '../../../../contracts/distributed';
import { BaseOAuthProvider, IOAuthRegistrySessionStore } from './BaseOAuthProvider';
import { GoogleProvider } from './GoogleProvider';
import { GitHubProvider } from './GitHubProvider';
import { DiscordProvider } from './DiscordProvider';
import { MicrosoftProvider } from './MicrosoftProvider';
import { AppleProvider } from './AppleProvider';

export const BUILTIN_OAUTH_PROVIDERS = new Set<string>([
  'google',
  'github',
  'discord',
  'microsoft',
  'apple',
]);

export interface RegisterOAuthOptions {
  allowOverwrite?: boolean;
}

const PKCE_STATE_TTL_MS = 10 * 60 * 1000;

export class OAuthProviderRegistry implements IOAuthRegistrySessionStore {
  private providers: Map<string, IOAuthProvider> = new Map();
  private sessions: Map<string, PkceSession> = new Map();
  public readonly appId?: string;
  private cache?: ICacheStore;
  private unsubscribeStateConsumed?: () => void;

  constructor(customConfigs?: OAuthProviderConfig[], appId?: string, cache?: ICacheStore) {
    this.appId = appId;
    this.cache = cache;
    BaseOAuthProvider.registerRegistry(this);
    this.unsubscribeStateConsumed = BaseOAuthProvider.onStateConsumed((state) => {
      this.sessions.delete(state);
    });
    this.initDefaultProviders(customConfigs);
  }

  public setCacheStore(cache?: ICacheStore): void {
    this.cache = cache;
  }

  public getCacheStore(): ICacheStore | undefined {
    return this.cache;
  }

  private buildCacheKey(state: string, appId?: string): string {
    return `oauth:pkce:${appId || this.appId || 'default'}:${state}`;
  }

  public getSession(state: string): PkceSession | undefined {
    return this.sessions.get(state);
  }

  public async getSessionAsync(state: string, appId?: string): Promise<PkceSession | undefined> {
    const local = this.sessions.get(state);
    if (local) return local;
    if (!this.cache) return undefined;
    try {
      return await this.cache.get<PkceSession>(this.buildCacheKey(state, appId));
    } catch {
      return undefined;
    }
  }

  public deleteSession(state: string): boolean {
    return this.sessions.delete(state);
  }

  public async deleteSessionAsync(state: string, appId?: string): Promise<boolean> {
    const localDeleted = this.sessions.delete(state);
    let cacheDeleted = false;
    if (this.cache) {
      try {
        cacheDeleted = await this.cache.delete(this.buildCacheKey(state, appId));
      } catch {
        cacheDeleted = false;
      }
    }
    return localDeleted || cacheDeleted;
  }

  public setAppId(appId?: string): void {
    (this as any).appId = appId;
  }

  private initDefaultProviders(customConfigs?: OAuthProviderConfig[]): void {
    if (customConfigs && customConfigs.length > 0) {
      for (const cfg of customConfigs) {
        this.registerFromConfig(cfg);
      }
      return;
    }

    // Check environment variables
    const googleId = process.env.OAUTH_GOOGLE_CLIENT_ID;
    const googleSecret = process.env.OAUTH_GOOGLE_CLIENT_SECRET;
    if (googleId && googleSecret) {
      this.register(new GoogleProvider({ clientId: googleId, clientSecret: googleSecret }));
    }

    const githubId = process.env.OAUTH_GITHUB_CLIENT_ID;
    const githubSecret = process.env.OAUTH_GITHUB_CLIENT_SECRET;
    if (githubId && githubSecret) {
      this.register(new GitHubProvider({ clientId: githubId, clientSecret: githubSecret }));
    }

    const discordId = process.env.OAUTH_DISCORD_CLIENT_ID;
    const discordSecret = process.env.OAUTH_DISCORD_CLIENT_SECRET;
    if (discordId && discordSecret) {
      this.register(new DiscordProvider({ clientId: discordId, clientSecret: discordSecret }));
    }

    const msId = process.env.OAUTH_MICROSOFT_CLIENT_ID;
    const msSecret = process.env.OAUTH_MICROSOFT_CLIENT_SECRET;
    if (msId && msSecret) {
      this.register(new MicrosoftProvider({ clientId: msId, clientSecret: msSecret }));
    }

    const appleId = process.env.OAUTH_APPLE_CLIENT_ID;
    const appleSecret = process.env.OAUTH_APPLE_CLIENT_SECRET;
    if (appleId && appleSecret) {
      this.register(new AppleProvider({ clientId: appleId, clientSecret: appleSecret }));
    }
  }

  public register(provider: IOAuthProvider, options?: RegisterOAuthOptions): void {
    const name = provider.name.toLowerCase();
    if (provider.enabled === false) {
      this.unregister(name);
      return;
    }
    if (this.providers.has(name) && !options?.allowOverwrite) {
      throw new ConflictError(
        `OAuth provider '${provider.name}' is already registered. Explicit overwrite must be specified with { allowOverwrite: true }.`
      );
    }
    if (this.providers.has(name)) {
      this.unregister(name);
    }
    if (provider instanceof BaseOAuthProvider) {
      provider.bindRegistry(this);
    }
    this.providers.set(name, provider);
  }

  public unregister(name: string): boolean {
    const provider = this.providers.get(name.toLowerCase());
    if (provider instanceof BaseOAuthProvider) {
      provider.unbindRegistry(this);
    }
    return this.providers.delete(name.toLowerCase());
  }

  public destroy(): void {
    BaseOAuthProvider.unregisterRegistry(this);
    if (this.unsubscribeStateConsumed) {
      this.unsubscribeStateConsumed();
      this.unsubscribeStateConsumed = undefined;
    }
    for (const p of this.providers.values()) {
      if (p instanceof BaseOAuthProvider) {
        p.unbindRegistry(this);
      }
    }
    this.sessions.clear();
  }

  public registerFromConfig(config: OAuthProviderConfig, options?: RegisterOAuthOptions): void {
    if (config.enabled === false) {
      this.unregister(config.name);
      return;
    }

    const opts = options ?? { allowOverwrite: true };
    const name = config.name.toLowerCase();
    switch (name) {
      case 'google':
        this.register(new GoogleProvider(config), opts);
        break;
      case 'github':
        this.register(new GitHubProvider(config), opts);
        break;
      case 'discord':
        this.register(new DiscordProvider(config), opts);
        break;
      case 'microsoft':
        this.register(new MicrosoftProvider(config), opts);
        break;
      case 'apple':
        this.register(new AppleProvider(config), opts);
        break;
      default:
        break;
    }
  }

  public getProvider(name: string): IOAuthProvider | undefined {
    const provider = this.providers.get(name.toLowerCase());
    if (!provider || provider.enabled === false) {
      return undefined;
    }
    return provider;
  }

  public isProviderEnabled(name: string): boolean {
    const provider = this.getProvider(name);
    return Boolean(provider && provider.enabled !== false);
  }

  public getEnabledProviders(): IOAuthProvider[] {
    return Array.from(this.providers.values()).filter((p) => p.enabled !== false);
  }

  /**
   * Generates PKCE challenge and state for each active provider,
   * securely binding the state to a short-lived PKCE transaction session.
   */
  public listAuthMethods(redirectUri?: string): AuthMethodProviderInfo[] {
    const { methods, sessions } = this.createAuthMethodsPayload(redirectUri);
    for (const sessionData of sessions) {
      this.persistSessionSync(sessionData);
    }
    return methods;
  }

  /**
   * Async variant that awaits distributed `ICacheStore` persistence so PKCE sessions
   * can be validated on any node in a multi-node cluster.
   */
  public async listAuthMethodsAsync(redirectUri?: string): Promise<AuthMethodProviderInfo[]> {
    const { methods, sessions } = this.createAuthMethodsPayload(redirectUri);
    for (const sessionData of sessions) {
      await this.persistSessionAsync(sessionData);
    }
    return methods;
  }

  private createAuthMethodsPayload(redirectUri?: string): {
    methods: AuthMethodProviderInfo[];
    sessions: PkceSession[];
  } {
    this.cleanExpiredSessions();
    const methods: AuthMethodProviderInfo[] = [];
    const sessions: PkceSession[] = [];

    for (const provider of this.getEnabledProviders()) {
      const state = crypto.randomBytes(16).toString('hex');
      const codeVerifier = crypto.randomBytes(32).toString('hex');
      const codeChallenge = crypto
        .createHash('sha256')
        .update(codeVerifier)
        .digest('base64url');

      const authUrl = provider.buildAuthUrl(state, codeChallenge, redirectUri);

      // Bind state to short-lived transaction (10 minutes TTL) scoped strictly to this registry / app
      const sessionData: PkceSession = {
        state,
        provider: provider.name.toLowerCase(),
        appId: this.appId,
        codeChallenge,
        codeVerifier,
        redirectUri,
        expiresAt: Date.now() + PKCE_STATE_TTL_MS,
      };
      sessions.push(sessionData);

      methods.push({
        name: provider.name,
        displayName: provider.displayName,
        state,
        codeVerifier,
        codeChallenge,
        codeChallengeMethod: 'S256',
        authUrl,
      });
    }

    return { methods, sessions };
  }

  private syncSessionToLocalStores(sessionData: PkceSession): void {
    this.sessions.set(sessionData.state, sessionData);
    const provider = this.getProvider(sessionData.provider);
    if (provider instanceof BaseOAuthProvider) {
      provider.saveStateSession({
        ...sessionData,
        createdAt: Date.now(),
      });
    } else {
      BaseOAuthProvider.saveGlobalStateSession({
        ...sessionData,
        createdAt: Date.now(),
      });
    }
  }

  private persistSessionSync(sessionData: PkceSession): void {
    this.syncSessionToLocalStores(sessionData);
    if (this.cache) {
      const ttlMs = Math.max(1000, sessionData.expiresAt - Date.now());
      void this.cache
        .set(this.buildCacheKey(sessionData.state, sessionData.appId), sessionData, ttlMs)
        .catch(() => {});
    }
  }

  private async persistSessionAsync(sessionData: PkceSession): Promise<void> {
    this.syncSessionToLocalStores(sessionData);
    if (this.cache) {
      const ttlMs = Math.max(1000, sessionData.expiresAt - Date.now());
      await this.cache.set(
        this.buildCacheKey(sessionData.state, sessionData.appId),
        sessionData,
        ttlMs
      );
    }
  }

  /**
   * Registers a PKCE transaction session (useful for custom flows or test suites).
   */
  public registerSession(session: Partial<PkceSession> & { state: string; provider: string; appId?: string }): void {
    const fullSession: PkceSession = {
      state: session.state,
      provider: session.provider.toLowerCase(),
      appId: session.appId || this.appId,
      codeChallenge: session.codeChallenge || '',
      codeVerifier: session.codeVerifier,
      redirectUri: session.redirectUri,
      expiresAt: session.expiresAt || Date.now() + PKCE_STATE_TTL_MS,
    };
    this.persistSessionSync(fullSession);
  }

  /**
   * Async variant of `registerSession` that awaits `ICacheStore` persistence.
   */
  public async registerSessionAsync(
    session: Partial<PkceSession> & { state: string; provider: string; appId?: string }
  ): Promise<void> {
    const fullSession: PkceSession = {
      state: session.state,
      provider: session.provider.toLowerCase(),
      appId: session.appId || this.appId,
      codeChallenge: session.codeChallenge || '',
      codeVerifier: session.codeVerifier,
      redirectUri: session.redirectUri,
      expiresAt: session.expiresAt || Date.now() + PKCE_STATE_TTL_MS,
    };
    await this.persistSessionAsync(fullSession);
  }

  private findLocalSession(state: string, effectiveAppId?: string): PkceSession | undefined {
    const local = this.sessions.get(state);
    if (local) return local;

    const globalSession = BaseOAuthProvider.getGlobalStateSession(state);
    if (globalSession) {
      const matchesApp =
        (!effectiveAppId && !globalSession.appId) ||
        (effectiveAppId && globalSession.appId === effectiveAppId);
      if (matchesApp) {
        return {
          state: globalSession.state,
          provider: globalSession.provider,
          appId: globalSession.appId,
          codeChallenge: globalSession.codeChallenge || '',
          codeVerifier: globalSession.codeVerifier,
          redirectUri: globalSession.redirectUri,
          expiresAt: globalSession.expiresAt,
        };
      }
    }
    return undefined;
  }

  private consumeLocalAndGlobal(state: string): void {
    this.sessions.delete(state);
    BaseOAuthProvider.consumeGlobalStateSession(state);
    BaseOAuthProvider.notifyStateConsumed(state);
    for (const p of this.providers.values()) {
      if (p instanceof BaseOAuthProvider) {
        p.consumeLocalState(state);
      }
    }
  }

  private verifySession(
    session: PkceSession,
    providerName: string,
    codeVerifier?: string,
    redirectUri?: string,
    effectiveAppId?: string
  ): PkceSession {
    if (Date.now() > session.expiresAt) {
      throw new AppError('OAuth authorization session has expired', 400);
    }

    // Strictly validate app identifier binding to prevent cross-app session hijacking
    if (session.appId && effectiveAppId && session.appId !== effectiveAppId) {
      throw new AppError(
        `OAuth state app mismatch: expected '${session.appId}', got '${effectiveAppId}'`,
        400
      );
    }

    if (session.provider !== providerName.toLowerCase()) {
      throw new AppError(
        `OAuth state provider mismatch: expected '${session.provider}', got '${providerName.toLowerCase()}'`,
        400
      );
    }

    if (session.redirectUri && redirectUri && session.redirectUri !== redirectUri) {
      throw new AppError(
        `OAuth state redirect_uri mismatch: expected '${session.redirectUri}', got '${redirectUri}'`,
        400
      );
    }

    if (session.codeChallenge) {
      if (!codeVerifier) {
        throw new AppError('PKCE code_verifier is required', 400);
      }
      const computedChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      if (computedChallenge !== session.codeChallenge) {
        throw new AppError('PKCE code_verifier does not match the session code_challenge', 400);
      }
    }

    return session;
  }

  /**
   * Validates and immediately consumes the OAuth state parameter to prevent login-CSRF and replay attacks.
   */
  public validateAndConsumeState(
    state: string,
    providerName: string,
    codeVerifier?: string,
    redirectUri?: string,
    appId?: string
  ): PkceSession {
    this.cleanExpiredSessions();

    if (!state || typeof state !== 'string') {
      throw new AppError('OAuth state parameter is required', 400);
    }

    const effectiveAppId = appId || this.appId;
    const session = this.findLocalSession(state, effectiveAppId);

    if (!session) {
      throw new AppError('Invalid or expired OAuth state parameter', 400);
    }

    // Immediately consume across all stores (registry, global, providers, and cache) to prevent replay attacks
    this.consumeLocalAndGlobal(state);
    if (this.cache) {
      void this.cache.delete(this.buildCacheKey(state, session.appId || effectiveAppId)).catch(() => {});
    }

    return this.verifySession(session, providerName, codeVerifier, redirectUri, effectiveAppId);
  }

  /**
   * Async variant supporting distributed `ICacheStore` lookups and single-use consumption
   * across multiple nodes behind a load balancer.
   */
  public async validateAndConsumeStateAsync(
    state: string,
    providerName: string,
    codeVerifier?: string,
    redirectUri?: string,
    appId?: string
  ): Promise<PkceSession> {
    this.cleanExpiredSessions();

    if (!state || typeof state !== 'string') {
      throw new AppError('OAuth state parameter is required', 400);
    }

    const effectiveAppId = appId || this.appId;
    const cacheKey = this.buildCacheKey(state, effectiveAppId);
    let session: PkceSession | undefined;

    if (this.cache) {
      const cached = await this.cache.get<PkceSession>(cacheKey);
      if (cached) {
        // Delete immediately from distributed cache before returning to enforce single-use
        const deleted = await this.cache.delete(cacheKey);
        if (deleted) {
          session = cached;
        }
      }
    }

    if (!session) {
      session = this.findLocalSession(state, effectiveAppId);
    }

    if (!session) {
      throw new AppError('Invalid or expired OAuth state parameter', 400);
    }

    this.consumeLocalAndGlobal(state);
    if (this.cache) {
      await this.cache.delete(this.buildCacheKey(state, session.appId || effectiveAppId));
    }

    return this.verifySession(session, providerName, codeVerifier, redirectUri, effectiveAppId);
  }

  private cleanExpiredSessions(): void {
    const now = Date.now();
    for (const [state, session] of this.sessions.entries()) {
      if (now > session.expiresAt) {
        this.sessions.delete(state);
      }
    }
  }
}
