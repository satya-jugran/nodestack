import { describe, it, expect, afterEach } from 'vitest';
import {
  InMemoryCacheStore,
  OAuthProviderRegistry,
  BaseOAuthProvider,
  PostgresDriver,
  MssqlDriver,
  DriverRegistry,
} from '../src';
import type { OAuthProfile } from '../src/modules/iam/auth/oauth/types';

class MockOAuthProvider extends BaseOAuthProvider {
  constructor(name = 'google') {
    super({
      name,
      displayName: 'Mock Provider',
      clientId: 'cid',
      clientSecret: 'csec',
      authUrl: 'https://example.test/oauth/authorize',
      tokenUrl: 'https://example.test/oauth/token',
      userinfoUrl: 'https://example.test/oauth/userinfo',
      scopes: ['openid', 'email'],
      redirectUri: 'https://app.test/callback',
    });
  }

  protected async fetchUserProfile(): Promise<OAuthProfile> {
    return {
      id: 'sub-1',
      email: 'alice@example.test',
      name: 'Alice',
      isEmailVerified: true,
    };
  }
}

describe('v3.0.1 exports & OAuthProviderRegistry ICacheStore backing', () => {
  const registries: OAuthProviderRegistry[] = [];

  afterEach(() => {
    for (const r of registries.splice(0)) {
      r.destroy();
    }
  });

  it('exports PostgresDriver, MssqlDriver, and DriverRegistry from package root', () => {
    expect(typeof PostgresDriver).toBe('function');
    expect(typeof MssqlDriver).toBe('function');
    expect(typeof DriverRegistry).toBe('function');
  });

  it('validates and consumes PKCE state across two registries sharing an ICacheStore', async () => {
    const sharedCache = new InMemoryCacheStore();

    const node1 = new OAuthProviderRegistry([], 'app_prod', sharedCache);
    const node2 = new OAuthProviderRegistry([], 'app_prod', sharedCache);
    registries.push(node1, node2);

    node1.register(new MockOAuthProvider('google'));
    node2.register(new MockOAuthProvider('google'));

    const methods = await node1.listAuthMethodsAsync('https://app.test/callback');
    expect(methods).toHaveLength(1);
    const { state, codeVerifier } = methods[0];

    // Simulate separate process: clear local/global in-memory stores so node2 MUST read from sharedCache
    node1.destroy();
    BaseOAuthProvider.consumeGlobalStateSession(state);

    const session = await node2.validateAndConsumeStateAsync(
      state,
      'google',
      codeVerifier,
      'https://app.test/callback',
      'app_prod'
    );

    expect(session.state).toBe(state);
    expect(session.provider).toBe('google');
    expect(session.appId).toBe('app_prod');

    // Replay must fail immediately after single-use consumption
    await expect(
      node2.validateAndConsumeStateAsync(
        state,
        'google',
        codeVerifier,
        'https://app.test/callback',
        'app_prod'
      )
    ).rejects.toThrow(/Invalid or expired OAuth state/i);
  });

  it('enforces tenant appId isolation and PKCE verifier verification via ICacheStore', async () => {
    const sharedCache = new InMemoryCacheStore();

    const appA = new OAuthProviderRegistry([], 'app_a', sharedCache);
    const appB = new OAuthProviderRegistry([], 'app_b', sharedCache);
    registries.push(appA, appB);

    appA.register(new MockOAuthProvider('google'));
    appB.register(new MockOAuthProvider('google'));

    const [method] = await appA.listAuthMethodsAsync('https://app.test/callback');
    BaseOAuthProvider.consumeGlobalStateSession(method.state);

    // Different tenant cannot consume app_a's PKCE state
    await expect(
      appB.validateAndConsumeStateAsync(
        method.state,
        'google',
        method.codeVerifier,
        'https://app.test/callback',
        'app_b'
      )
    ).rejects.toThrow(/Invalid or expired OAuth state/i);

    // Wrong code_verifier is rejected on the right tenant
    await expect(
      appA.validateAndConsumeStateAsync(
        method.state,
        'google',
        'wrong-verifier',
        'https://app.test/callback',
        'app_a'
      )
    ).rejects.toThrow(/code_verifier does not match/i);
  });
});
