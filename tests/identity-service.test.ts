import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NodeStack } from '../src/bootstrap/NodeStack';

describe('Unified IAM — IdentityService (Federation, Auto-Link, Deduplication & Lockout Guard)', () => {
  let tempDir: string;
  let app: NodeStack;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-iam-identity-svc-'));
    app = await NodeStack.create({ dataDir: tempDir, dev: true });
    await app.users.ensureSystemCollection();
  });

  afterEach(async () => {
    await app.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('JIT-provisions OIDC/OAuth users with and without email and deduplicates concurrent requests', async () => {
    // Fire 5 concurrent resolutions for the exact same OIDC subject
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.identities.resolveOrProvision({
          providerType: 'external_oidc',
          provider: 'external_oidc',
          issuer: 'https://idp.example.com',
          subject: 'auth0|concurrent_001',
          email: 'federated@example.com',
          emailVerified: true,
          displayName: 'Federated User',
          autoLinkVerifiedEmail: true,
        })
      )
    );

    const uniqueUserIds = new Set(results.map((r) => r.user.id));
    expect(uniqueUserIds.size).toBe(1);
    expect(results[0].user.id).toMatch(/^usr_/);
    expect(results[0].identity.id).toMatch(/^ext_/);

    // JIT provisioning without an email works seamlessly
    const noEmailRes = await app.identities.resolveOrProvision({
      providerType: 'external_oidc',
      provider: 'external_oidc',
      issuer: 'https://idp.example.com',
      subject: 'm2m|subject_no_email',
      email: null,
      emailVerified: false,
      displayName: 'Service Principal',
      autoLinkVerifiedEmail: true,
    });
    expect(noEmailRes.isNew).toBe(true);
    expect(noEmailRes.user.email).toBeNull();
    expect(noEmailRes.user.authSource).toBe('external_oidc');
  });

  it('auto-links verified email when enabled, blocks unverified email match with 409 ACCOUNT_LINK_REQUIRED, and blocks disabled users with 403 ACCOUNT_DISABLED', async () => {
    const localUser = await app.users.createUser(
      {
        email: 'hybrid@example.com',
        password: 'LocalPassword123!',
        displayName: 'Hybrid User',
        verified: true,
      },
      { isAdmin: true }
    );

    // 1. Unverified email claim must NOT auto-link (prevents account takeover)
    await expect(
      app.identities.resolveOrProvision({
        providerType: 'oauth2',
        provider: 'github',
        issuer: 'oauth2:github',
        subject: 'gh_unverified_1',
        email: 'hybrid@example.com',
        emailVerified: false,
        autoLinkVerifiedEmail: true,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'ACCOUNT_LINK_REQUIRED' });

    // 2. Auto-linking disabled in app policy also returns 409 ACCOUNT_LINK_REQUIRED
    await expect(
      app.identities.resolveOrProvision({
        providerType: 'oauth2',
        provider: 'google',
        issuer: 'oauth2:google',
        subject: 'goog_verified_1',
        email: 'hybrid@example.com',
        emailVerified: true,
        autoLinkVerifiedEmail: false,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'ACCOUNT_LINK_REQUIRED' });

    // 3. Verified email with autoLinkVerifiedEmail: true links to existing local user
    const linked = await app.identities.resolveOrProvision({
      providerType: 'oauth2',
      provider: 'google',
      issuer: 'oauth2:google',
      subject: 'goog_verified_1',
      email: 'hybrid@example.com',
      emailVerified: true,
      autoLinkVerifiedEmail: true,
    });
    expect(linked.user.id).toBe(localUser.id);
    expect(linked.isNew).toBe(false);

    // 4. Disabling the user blocks subsequent federated resolution with 403 ACCOUNT_DISABLED
    await app.users.updateUser(localUser.id, { disabled: true }, { isAdmin: true });
    await expect(
      app.identities.resolveOrProvision({
        providerType: 'oauth2',
        provider: 'google',
        issuer: 'oauth2:google',
        subject: 'goog_verified_1',
        email: 'hybrid@example.com',
        emailVerified: true,
        autoLinkVerifiedEmail: true,
      })
    ).rejects.toMatchObject({ statusCode: 403, code: 'ACCOUNT_DISABLED' });
  });

  it('prevents self-lockout (400 CANNOT_UNLINK_LAST_IDENTITY) when unlinking sole auth method without a password', async () => {
    const prov = await app.identities.resolveOrProvision({
      providerType: 'oauth2',
      provider: 'google',
      issuer: 'oauth2:google',
      subject: 'goog_solo_1',
      email: 'solo@example.com',
      emailVerified: true,
      autoLinkVerifiedEmail: true,
    });

    // User has no password and only 1 identity -> unlinking must fail
    await expect(
      app.identities.unlinkIdentity(prov.user.id, prov.identity.id)
    ).rejects.toMatchObject({ statusCode: 400, code: 'CANNOT_UNLINK_LAST_IDENTITY' });

    // Once a password is set (or a second identity is linked), unlinking succeeds
    await app.users.updateUser(prov.user.id, { password: 'BackupPassword123!' }, { isAdmin: true });
    await app.identities.unlinkIdentity(prov.user.id, prov.identity.id);
    const remaining = await app.identities.listUserIdentities(prov.user.id);
    expect(remaining).toHaveLength(0);
  });
});
