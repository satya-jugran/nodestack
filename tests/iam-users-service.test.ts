import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NodeStack } from '../src/bootstrap/NodeStack';

describe('Unified IAM — UserService', () => {
  let tempDir: string;
  let app: NodeStack;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-iam-users-svc-'));
    app = await NodeStack.create({ dataDir: tempDir, dev: true });
    await app.users.ensureSystemCollection();
  });

  afterEach(async () => {
    await app.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('creates, lists, updates, and deletes users with usr_ ULID IDs and nullable-unique emails', async () => {
    const u1 = await app.users.createUser(
      {
        email: 'Alice@Example.com',
        password: 'Password123!',
        displayName: 'Alice',
        verified: true,
        metadata: { department: 'engineering' },
      },
      { isAdmin: true }
    );

    expect(u1.id).toMatch(/^usr_[0-9a-z]{26}$/);
    expect(u1.email).toBe('alice@example.com');
    expect(u1.displayName).toBe('Alice');
    expect(u1.verified).toBe(true);
    expect(u1.disabled).toBe(false);
    expect(u1.authSource).toBe('local');
    expect(u1.metadata).toEqual({ department: 'engineering' });
    expect((u1 as any).passwordHash).toBeUndefined();
    expect((u1 as any).tokenKey).toBeUndefined();

    // Duplicate email (case-insensitive) fails with 409
    await expect(
      app.users.createUser({ email: 'ALICE@example.com', password: 'Password123!' })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Multiple email-less users (e.g. OIDC / OAuth subjects without email) are permitted
    const noEmail1 = await app.users.createUser(
      {
        email: null,
        displayName: 'Anon OIDC 1',
        authSource: 'external_oidc',
      },
      { isAdmin: true }
    );
    const noEmail2 = await app.users.createUser(
      {
        email: null,
        displayName: 'Anon OIDC 2',
        authSource: 'external_oidc',
      },
      { isAdmin: true }
    );
    expect(noEmail1.email).toBeNull();
    expect(noEmail2.email).toBeNull();

    // Search & filter
    const searchRes = await app.users.listUsers({ search: 'alice' });
    expect(searchRes.totalItems).toBe(1);
    expect(searchRes.items[0].id).toBe(u1.id);

    const oidcRes = await app.users.listUsers({ authSource: 'external_oidc' });
    expect(oidcRes.totalItems).toBe(2);

    // Update displayName and metadata
    const updated = await app.users.updateUser(
      u1.id,
      {
        displayName: 'Alice Smith',
        metadata: { department: 'platform', level: 5 },
      },
      { isAdmin: true }
    );
    expect(updated.displayName).toBe('Alice Smith');
    expect(updated.metadata).toEqual({ department: 'platform', level: 5 });

    // Delete cascades cleanly
    await app.users.deleteUser(u1.id);
    const afterDel = await app.users.getRawById(u1.id);
    expect(afterDel).toBeUndefined();
  });

  it('enforces password policy (minLength) and validates oldPassword on self password change', async () => {
    await expect(
      app.users.createUser(
        { email: 'short@example.com', password: '123' },
        { minPasswordLength: 8 }
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      app.users.createUser(
        { email: 'medium@example.com', password: 'Password1!' },
        { minPasswordLength: 14 }
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    const u = await app.users.createUser({
      email: 'self@example.com',
      password: 'OldPassword123!',
      displayName: 'Self User',
    });

    // Self password change with wrong oldPassword fails
    await expect(
      app.users.updateUser(
        u.id,
        {
          oldPassword: 'WrongPassword!',
          password: 'NewPassword123!',
        },
        { isAdmin: false }
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    // Self password change with right oldPassword succeeds and rotates tokenKey
    const beforeSnap = await app.users.getAuthSnapshot(u.id);
    await app.users.updateUser(
      u.id,
      {
        displayName: 'Self Updated',
        oldPassword: 'OldPassword123!',
        password: 'NewPassword123!',
      },
      { isAdmin: false }
    );
    const afterSnap = await app.users.getAuthSnapshot(u.id);
    expect(afterSnap?.displayName).toBe('Self Updated');
    expect(afterSnap?.tokenKey).not.toBe(beforeSnap?.tokenKey);
  });

  it('atomically assigns roles & permissions and revokes sessions / disconnects SSE on disable or revokeSessions', async () => {
    const role = await app.authz.createRole({
      name: 'SupportAgent',
      permissions: ['collection:tickets:list', 'collection:tickets:view'],
    });

    const revokedFilters: any[] = [];
    app.users.onSessionRevoked((filter) => revokedFilters.push(filter));

    const user = await app.users.createUser(
      {
        email: 'agent@example.com',
        password: 'AgentPassword123!',
        roleIds: [role.id],
        permissions: ['function:notify:invoke'],
      },
      { isAdmin: true }
    );

    const access = await app.authz.getUserAccessDetail(user.id);
    expect(access.roleIds).toEqual([role.id]);
    expect(access.effectivePermissions).toContain('collection:tickets:list');
    expect(access.effectivePermissions).toContain('function:notify:invoke');

    const beforeKey = (await app.users.getAuthSnapshot(user.id))?.tokenKey;

    // Disabling rotates tokenKey and notifies session revocation
    await app.users.updateUser(user.id, { disabled: true }, { isAdmin: true });
    const afterDisable = await app.users.getAuthSnapshot(user.id);
    expect(afterDisable?.disabled).toBe(true);
    expect(afterDisable?.tokenKey).not.toBe(beforeKey);
    expect(revokedFilters.some((f) => f.id === user.id)).toBe(true);

    // Explicit revokeSessions rotates tokenKey again
    const keyBeforeRevoke = afterDisable?.tokenKey;
    await app.users.revokeSessions(user.id);
    const keyAfterRevoke = (await app.users.getAuthSnapshot(user.id))?.tokenKey;
    expect(keyAfterRevoke).not.toBe(keyBeforeRevoke);

    // Cascade delete removes user roles and direct permissions
    await app.users.deleteUser(user.id);
    const roleMembers = await app.db.all('SELECT * FROM _user_roles WHERE userId = ?', user.id);
    const directPerms = await app.db.all('SELECT * FROM _user_permissions WHERE userId = ?', user.id);
    expect(roleMembers).toHaveLength(0);
    expect(directPerms).toHaveLength(0);
  });
});
