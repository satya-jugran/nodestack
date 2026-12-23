import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NodeStack } from '../src/bootstrap/NodeStack';

describe('Unified IAM — Canonical HTTP Auth, Admin Users, Expand Privacy & SQL View Guards', () => {
  let tempDir: string;
  let app: NodeStack;
  let baseUrl: string;
  let adminToken: string;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-iam-http-'));
    app = await NodeStack.create({ enableTransitionalLegacyRoutes: true, dataDir: tempDir, dev: true });
    baseUrl = (await app.start(0, '127.0.0.1')).replace(/\/+$/, '');

    await app.auth.createAdmin('superadmin@nodestack.dev', 'SuperAdminPass123!');
    const loginRes = await fetch(`${baseUrl}/api/admins/auth-with-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identity: 'superadmin@nodestack.dev', password: 'SuperAdminPass123!' }),
    });
    const loginJson: any = await loginRes.json();
    adminToken = loginJson.token;
    expect(adminToken).toBeTruthy();
  });

  afterAll(async () => {
    await app.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('rejects type: "auth" collection creation with 400 and returns 404 on legacy /api/collections/:name/auth-with-password', async () => {
    const badCol = await fetch(`${baseUrl}/api/collections`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ name: 'members', type: 'auth', schema: [] }),
    });
    expect(badCol.status).toBe(400);

    const legacyRoute = await fetch(`${baseUrl}/api/collections/users/auth-with-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identity: 'a@b.com', password: 'Password123!' }),
    });
    expect(legacyRoute.status).toBe(404);
  });

  it('supports full end-user auth lifecycle (/register, /login, /me, /refresh, /logout, /methods, /config)', async () => {
    // 1. Public config & methods
    const cfgRes = await fetch(`${baseUrl}/api/auth/config`);
    expect(cfgRes.status).toBe(200);
    const cfg: any = await cfgRes.json();
    expect(cfg.authMode).toBe('local');
    expect(cfg.allowSelfRegistration).toBe(true);

    const methodsRes = await fetch(`${baseUrl}/api/auth/methods`);
    expect(methodsRes.status).toBe(200);
    const methods: any = await methodsRes.json();
    expect(methods.authMode).toBe('local');
    expect(methods.passwordEnabled).toBe(true);

    // 2. Register
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'jane@example.com',
        password: 'JanePassword123!',
        displayName: 'Jane Doe',
      }),
    });
    expect(regRes.status).toBe(201);
    const regData: any = await regRes.json();
    expect(regData.token).toBeTruthy();
    expect(regData.user.id).toMatch(/^usr_/);
    expect(regData.user.email).toBe('jane@example.com');
    expect(regData.user.displayName).toBe('Jane Doe');

    // 3. GET /api/auth/me
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${regData.token}` },
    });
    expect(meRes.status).toBe(200);
    const meData: any = await meRes.json();
    expect(meData.id).toBe(regData.user.id);

    // 4. PATCH /api/auth/me — allows displayName, rejects privileged fields (verified / metadata / disabled)
    const badPatch = await fetch(`${baseUrl}/api/auth/me`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regData.token}`,
      },
      body: JSON.stringify({ verified: true }),
    });
    expect(badPatch.status).toBe(403);

    const okPatch = await fetch(`${baseUrl}/api/auth/me`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regData.token}`,
      },
      body: JSON.stringify({ displayName: 'Jane Updated' }),
    });
    expect(okPatch.status).toBe(200);
    expect(((await okPatch.json()) as any).displayName).toBe('Jane Updated');

    // 5. Refresh
    const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regData.token}` },
    });
    expect(refreshRes.status).toBe(200);
    const refreshed: any = await refreshRes.json();
    expect(refreshed.token).toBeTruthy();

    // 6. Logout rotates tokenKey -> subsequent /me with same token returns 401
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${refreshed.token}` },
    });
    expect(logoutRes.status).toBe(204);

    const afterLogoutMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${refreshed.token}` },
    });
    expect(afterLogoutMe.status).toBe(401);

    // 7. Login works again
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'jane@example.com', password: 'JanePassword123!' }),
    });
    expect(loginRes.status).toBe(200);
    const loggedIn: any = await loginRes.json();
    expect(loggedIn.user.id).toBe(regData.user.id);
  });

  it('protects email privacy on relation -> _users ?expand= and SQL View JOIN _users (Option A)', async () => {
    // Create two users via Admin API
    const u1Res = await fetch(`${baseUrl}/api/auth/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        email: 'author@example.com',
        password: 'AuthorPassword123!',
        displayName: 'Author One',
        verified: true,
      }),
    });
    expect(u1Res.status).toBe(201);
    const author: any = await u1Res.json();

    const u2Res = await fetch(`${baseUrl}/api/auth/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        email: 'reader@example.com',
        password: 'ReaderPassword123!',
        displayName: 'Reader Two',
        verified: true,
      }),
    });
    expect(u2Res.status).toBe(201);

    const authorLogin: any = await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'author@example.com', password: 'AuthorPassword123!' }),
      })
    ).json();

    const readerLogin: any = await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'reader@example.com', password: 'ReaderPassword123!' }),
      })
    ).json();

    // Create articles collection with relation -> _users
    const colRes = await fetch(`${baseUrl}/api/collections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'articles',
        type: 'base',
        rlsEnabled: true,
        schema: [
          { name: 'title', type: 'text', required: true },
          { name: 'author', type: 'relation', options: { collectionId: '_users' } },
        ],
      }),
    });
    expect(colRes.status).toBe(201);

    // Open articles for public read
    await fetch(`${baseUrl}/api/auth/access/collection/articles`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        enabled: true,
        rules: [{ subject: 'public', actions: ['list', 'view'], rowScope: 'all' }],
      }),
    });

    // Create an article linked to author
    const artRes = await fetch(`${baseUrl}/api/collections/articles/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ title: 'Hello IAM', author: author.id }),
    });
    expect(artRes.status).toBe(201);

    // Guest expand -> NO email, NO passwordHash/tokenKey
    const guestList: any = await (await fetch(`${baseUrl}/api/collections/articles/records?expand=author`)).json();
    expect(guestList.items[0].expand.author.displayName).toBe('Author One');
    expect(guestList.items[0].expand.author.email).toBeUndefined();
    expect(guestList.items[0].expand.author.passwordHash).toBeUndefined();

    // Another authenticated user expand -> NO email
    const readerList: any = await (
      await fetch(`${baseUrl}/api/collections/articles/records?expand=author`, {
        headers: { Authorization: `Bearer ${readerLogin.token}` },
      })
    ).json();
    expect(readerList.items[0].expand.author.displayName).toBe('Author One');
    expect(readerList.items[0].expand.author.email).toBeUndefined();

    // Self expand -> email IS included
    const selfList: any = await (
      await fetch(`${baseUrl}/api/collections/articles/records?expand=author`, {
        headers: { Authorization: `Bearer ${authorLogin.token}` },
      })
    ).json();
    expect(selfList.items[0].expand.author.email).toBe('author@example.com');

    // Admin expand -> email IS included
    const adminList: any = await (
      await fetch(`${baseUrl}/api/collections/articles/records?expand=author`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(adminList.items[0].expand.author.email).toBe('author@example.com');

    // SQL View Option A: reject credential columns and wildcards on _users
    for (const unsafeSql of [
      'SELECT u.* FROM _users u',
      'SELECT a.id, u.passwordHash FROM articles a JOIN _users u ON a.author = u.id',
      'SELECT a.id, u.tokenKey FROM articles a JOIN _users u ON a.author = u.id',
      'SELECT * FROM _identities',
    ]) {
      const badView = await fetch(`${baseUrl}/api/collections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          name: 'bad_view_' + Math.random().toString(36).slice(2, 6),
          type: 'view',
          options: { viewQueries: { sqlite: unsafeSql } },
        }),
      });
      expect([400, 422]).toContain(badView.status);
    }

    // SQL View Option A: allow explicit non-credential columns from _users and mask email for non-admin/non-owner
    const goodView = await fetch(`${baseUrl}/api/collections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'article_authors_view',
        type: 'view',
        rlsEnabled: true,
        options: {
          viewQueries: {
            sqlite:
              'SELECT a.id, a.title, u.id AS authorId, u.displayName, u.email FROM articles a JOIN _users u ON a.author = u.id',
          },
        },
      }),
    });
    expect(goodView.status).toBe(201);

    await fetch(`${baseUrl}/api/auth/access/collection/article_authors_view`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        enabled: true,
        rules: [{ subject: 'public', actions: ['list', 'view'], rowScope: 'all' }],
      }),
    });

    const guestViewRows: any = await (await fetch(`${baseUrl}/api/collections/article_authors_view/records`)).json();
    expect(guestViewRows.items).toHaveLength(1);
    expect(guestViewRows.items[0].displayName).toBe('Author One');
    expect(guestViewRows.items[0].email).toBeUndefined();

    const adminViewRows: any = await (
      await fetch(`${baseUrl}/api/collections/article_authors_view/records`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(adminViewRows.items[0].email).toBe('author@example.com');
  });

  it('enforces PUT /api/auth/config policies (allowSelfRegistration, minPasswordLength, defaultRoleIds, requireVerifiedEmail) and multi-app tenant routes', async () => {
    // Create a tenant app
    const appRes = await fetch(`${baseUrl}/api/apps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: 'policy-app', displayName: 'Policy App' }),
    });
    expect(appRes.status).toBe(201);

    // Create a default role inside policy-app
    const roleRes = await fetch(`${baseUrl}/api/apps/policy-app/auth/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: 'Member', permissions: ['collection:notes:list'] }),
    });
    expect(roleRes.status).toBe(201);
    const memberRole: any = await roleRes.json();

    // Update auth policy via PUT /api/apps/policy-app/auth/config
    const putCfg = await fetch(`${baseUrl}/api/apps/policy-app/auth/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        allowSelfRegistration: true,
        minPasswordLength: 12,
        requireVerifiedEmail: true,
        defaultRoleIds: [memberRole.id],
      }),
    });
    expect(putCfg.status).toBe(200);

    // Password shorter than 12 chars fails
    const shortReg = await fetch(`${baseUrl}/api/apps/policy-app/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@policy.dev', password: 'Short123!' }),
    });
    expect(shortReg.status).toBe(400);

    // Valid registration assigns defaultRoleIds automatically
    const okReg = await fetch(`${baseUrl}/api/apps/policy-app/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@policy.dev', password: 'LongSecurePassword123!' }),
    });
    expect(okReg.status).toBe(201);
    const regUser: any = await okReg.json();

    const accessDetail: any = await (
      await fetch(`${baseUrl}/api/apps/policy-app/auth/users/${regUser.user.id}/permissions`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(accessDetail.roleIds).toContain(memberRole.id);

    // Login blocked until verified because requireVerifiedEmail = true
    const blockedLogin = await fetch(`${baseUrl}/api/apps/policy-app/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@policy.dev', password: 'LongSecurePassword123!' }),
    });
    expect(blockedLogin.status).toBe(403);

    // Admin marks verified -> login succeeds
    await fetch(`${baseUrl}/api/apps/policy-app/auth/users/${regUser.user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ verified: true }),
    });

    const okLogin = await fetch(`${baseUrl}/api/apps/policy-app/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@policy.dev', password: 'LongSecurePassword123!' }),
    });
    expect(okLogin.status).toBe(200);

    // Disable self-registration -> register returns 403
    await fetch(`${baseUrl}/api/apps/policy-app/auth/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ allowSelfRegistration: false }),
    });

    const closedReg = await fetch(`${baseUrl}/api/apps/policy-app/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'blocked@policy.dev', password: 'LongSecurePassword123!' }),
    });
    expect(closedReg.status).toBe(403);
  });

  it('atomically updates roleIds & permissions on PATCH /api/auth/users/:userId and enforces external_oidc role guard', async () => {
    const roleA: any = await (
      await fetch(`${baseUrl}/api/auth/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ name: 'PatchRoleA', permissions: ['collection:articles:list'] }),
      })
    ).json();
    const roleB: any = await (
      await fetch(`${baseUrl}/api/auth/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ name: 'PatchRoleB', permissions: ['collection:articles:view'] }),
      })
    ).json();

    const created: any = await (
      await fetch(`${baseUrl}/api/auth/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          email: 'patch.roles@example.com',
          password: 'PatchPassword123!',
          displayName: 'Original Name',
          roleIds: [roleA.id],
          permissions: ['function:alpha:invoke'],
        }),
      })
    ).json();
    expect(created.roleIds).toEqual([roleA.id]);
    expect(created.permissions).toEqual(['function:alpha:invoke']);

    // Replace roleIds & permissions atomically via PATCH /api/auth/users/:userId
    const patchRes = await fetch(`${baseUrl}/api/auth/users/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        displayName: 'Updated Name',
        roleIds: [roleB.id],
        permissions: ['function:beta:invoke'],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched: any = await patchRes.json();
    expect(patched.displayName).toBe('Updated Name');
    expect(patched.roleIds).toEqual([roleB.id]);
    expect(patched.permissions).toEqual(['function:beta:invoke']);
    expect(patched.effectivePermissions).toContain('collection:articles:view');
    expect(patched.effectivePermissions).not.toContain('collection:articles:list');

    // Invalid roleId must reject AND leave displayName & existing roles untouched
    const badPatch = await fetch(`${baseUrl}/api/auth/users/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        displayName: 'Should Not Persist',
        roleIds: ['role_does_not_exist'],
      }),
    });
    expect(badPatch.status).toBe(404);

    const afterBad: any = await (
      await fetch(`${baseUrl}/api/auth/users/${created.id}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(afterBad.displayName).toBe('Updated Name');
    expect(afterBad.roleIds).toEqual([roleB.id]);

    // External OIDC app must reject roleIds on PATCH /api/auth/users/:userId with 403 EXTERNAL_AUTH_ENFORCED
    const oidcAppRes = await fetch(`${baseUrl}/api/apps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'oidc-role-guard-app',
        displayName: 'OIDC Role Guard',
        authMode: 'external_oidc',
        authConfig: {
          oidc: { issuer: 'https://idp.guard.test', audience: 'urn:guard' },
        },
      }),
    });
    expect(oidcAppRes.status).toBe(201);

    const oidcUserRes = await fetch(`${baseUrl}/api/apps/oidc-role-guard-app/auth/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ email: 'oidc.user@guard.test', displayName: 'OIDC User' }),
    });
    expect(oidcUserRes.status).toBe(201);
    const oidcUser: any = await oidcUserRes.json();

    const blockedRolePatch = await fetch(
      `${baseUrl}/api/apps/oidc-role-guard-app/auth/users/${oidcUser.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ roleIds: ['any_role'] }),
      }
    );
    expect(blockedRolePatch.status).toBe(403);
    const blockedBody: any = await blockedRolePatch.json();
    expect(blockedBody.code || blockedBody.data?.code).toBe('EXTERNAL_AUTH_ENFORCED');
  });
});
