import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../src/bootstrap/NodeStack';

describe('Control-Plane Super-Admin Lifecycle, Single Source of Truth & Security', () => {
  const testDir = path.resolve(__dirname, '../.test_super_admin_mgmt_data');
  let app: NodeStack;
  let baseUrl: string;
  let primaryToken: string;
  let primaryAdminId: string;

  beforeAll(async () => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    app = await NodeStack.create({
      dataDir: testDir,
      port: 0,
      host: '127.0.0.1',
      appName: 'SuperAdmin Mgmt Test',
    });
    baseUrl = await app.start(0, '127.0.0.1');

    const initRes = await fetch(`${baseUrl}/api/v1/control/admins/create-initial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'founder@nodestack.io',
        password: 'FounderPassword123!',
        displayName: 'Platform Founder',
      }),
    });
    expect(initRes.status).toBe(201);
    const initData = await initRes.json();
    primaryToken = initData.token;
    primaryAdminId = initData.admin.id;
    expect(initData.admin.displayName).toBe('Platform Founder');
    expect(initData.admin.disabled).toBe(false);
  });

  afterAll(async () => {
    if (app) {
      await app.stop();
    }
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('persists host super-admins exclusively in system.db and does not create _admins in tenant DBs', async () => {
    const regAdmins = await app.registry.getAllAdmins();
    expect(regAdmins.length).toBe(1);
    expect(regAdmins[0].email).toBe('founder@nodestack.io');

    const defaultAdminsTable = await app.db.get<any>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_admins'"
    );
    expect(defaultAdminsTable).toBeUndefined();
  });

  it('blocks IAM policy-elevated _users (app:*:admin) from creating or managing host super-admins', async () => {
    // Enable app:*:admin policy for permissioned users and grant app:*:admin to a regular _users account
    await app.authz.setResourceAccess('app', '*', {
      enabled: true,
      rules: [
        {
          id: 'rule_app_admin',
          subject: 'permissioned',
          actions: ['admin'],
        },
      ],
    });

    const user = await app.users.createUser(
      {
        email: 'elevated@nodestack.io',
        password: 'ElevatedUserPass123!',
        verified: true,
        permissions: ['app:admin'],
      },
      { isAdmin: true }
    );
    expect(user.id).toBeDefined();

    const loginRes = await fetch(`${baseUrl}/api/v1/tenants/default/iam/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'elevated@nodestack.io',
        password: 'ElevatedUserPass123!',
      }),
    });
    expect(loginRes.status).toBe(200);
    const { token: elevatedToken } = await loginRes.json();

    // Elevated user can NOT create a super-admin
    const createRes = await fetch(`${baseUrl}/api/v1/control/admins`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${elevatedToken}`,
      },
      body: JSON.stringify({
        email: 'escalated@evil.com',
        password: 'EscalatedPassword123!',
      }),
    });
    expect(createRes.status).toBe(403);

    // Elevated user can NOT list super-admins
    const listRes = await fetch(`${baseUrl}/api/v1/control/admins`, {
      headers: { Authorization: `Bearer ${elevatedToken}` },
    });
    expect(listRes.status).toBe(403);

    // Elevated user can NOT read /admins/me
    const meRes = await fetch(`${baseUrl}/api/v1/control/admins/me`, {
      headers: { Authorization: `Bearer ${elevatedToken}` },
    });
    expect(meRes.status).toBe(401);
  });

  it('prevents disabling or deleting self or the last active super-admin', async () => {
    // Cannot disable self
    const selfDisable = await fetch(`${baseUrl}/api/v1/control/admins/${primaryAdminId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${primaryToken}`,
      },
      body: JSON.stringify({ disabled: true }),
    });
    expect(selfDisable.status).toBe(400);

    // Cannot delete self
    const selfDelete = await fetch(`${baseUrl}/api/v1/control/admins/${primaryAdminId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${primaryToken}` },
    });
    expect(selfDelete.status).toBe(400);

    // Programmatic/CLI path also blocks disabling or deleting the last active super-admin
    await expect(app.auth.updateAdmin(primaryAdminId, { disabled: true })).rejects.toThrow(
      /last active super-admin/i
    );
    await expect(app.auth.deleteAdmin(primaryAdminId)).rejects.toThrow(/last active super-admin/i);
  });

  it('supports full super-admin CRUD, disable/enable, session revocation, and self account updates', async () => {
    // 1. Create second super-admin
    const createRes = await fetch(`${baseUrl}/api/v1/control/admins`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${primaryToken}`,
      },
      body: JSON.stringify({
        email: 'ops@nodestack.io',
        password: 'OpsPassword123!',
        displayName: 'Ops Engineer',
      }),
    });
    expect(createRes.status).toBe(201);
    const opsAdmin = await createRes.json();
    expect(opsAdmin.email).toBe('ops@nodestack.io');
    expect(opsAdmin.displayName).toBe('Ops Engineer');
    expect(opsAdmin.passwordHash).toBeUndefined();
    expect(opsAdmin.tokenKey).toBeUndefined();

    // 2. List super-admins
    const listRes = await fetch(`${baseUrl}/api/v1/control/admins`, {
      headers: { Authorization: `Bearer ${primaryToken}` },
    });
    expect(listRes.status).toBe(200);
    const listData = await listRes.json();
    expect(listData.totalItems).toBe(2);
    expect(listData.items.map((a: any) => a.email)).toEqual(['founder@nodestack.io', 'ops@nodestack.io']);

    // 3. Authenticate second super-admin & verify lastLoginAt recorded
    const opsLoginRes = await fetch(`${baseUrl}/api/v1/control/admins/auth-with-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ops@nodestack.io', password: 'OpsPassword123!' }),
    });
    expect(opsLoginRes.status).toBe(200);
    const opsLogin = await opsLoginRes.json();
    const opsToken = opsLogin.token;
    expect(opsLogin.admin.lastLoginAt).toBeTruthy();

    // 4. Disable second super-admin -> invalidates active JWT and blocks login with 403 ACCOUNT_DISABLED
    const disableRes = await fetch(`${baseUrl}/api/v1/control/admins/${opsAdmin.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${primaryToken}`,
      },
      body: JSON.stringify({ disabled: true }),
    });
    expect(disableRes.status).toBe(200);
    expect((await disableRes.json()).disabled).toBe(true);

    const opsMeWhileDisabled = await fetch(`${baseUrl}/api/v1/control/admins/me`, {
      headers: { Authorization: `Bearer ${opsToken}` },
    });
    expect(opsMeWhileDisabled.status).toBe(401);

    // Wrong password for a disabled super-admin must return 401 (never leak disabled status via 403)
    const opsWrongPassDisabled = await fetch(`${baseUrl}/api/v1/control/admins/auth-with-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ops@nodestack.io', password: 'CompletelyWrongPassword!' }),
    });
    expect(opsWrongPassDisabled.status).toBe(401);

    // Correct password for a disabled super-admin returns 403 ACCOUNT_DISABLED
    const opsReloginDisabled = await fetch(`${baseUrl}/api/v1/control/admins/auth-with-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ops@nodestack.io', password: 'OpsPassword123!' }),
    });
    expect(opsReloginDisabled.status).toBe(403);

    // 5. Re-enable & revoke sessions
    const enableRes = await fetch(`${baseUrl}/api/v1/control/admins/${opsAdmin.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${primaryToken}`,
      },
      body: JSON.stringify({ disabled: false, displayName: 'Senior Ops' }),
    });
    expect(enableRes.status).toBe(200);
    expect((await enableRes.json()).displayName).toBe('Senior Ops');

    const opsReloginRes = await fetch(`${baseUrl}/api/v1/control/admins/auth-with-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ops@nodestack.io', password: 'OpsPassword123!' }),
    });
    expect(opsReloginRes.status).toBe(200);
    const freshOpsToken = (await opsReloginRes.json()).token;

    const revokeRes = await fetch(`${baseUrl}/api/v1/control/admins/${opsAdmin.id}/revoke-sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${primaryToken}` },
    });
    expect(revokeRes.status).toBe(204);

    const opsAfterRevoke = await fetch(`${baseUrl}/api/v1/control/admins/me`, {
      headers: { Authorization: `Bearer ${freshOpsToken}` },
    });
    expect(opsAfterRevoke.status).toBe(401);

    // 6. Self profile + password update via PATCH /admins/me rotates token
    const updateMeRes = await fetch(`${baseUrl}/api/v1/control/admins/me`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${primaryToken}`,
      },
      body: JSON.stringify({
        displayName: 'Lead Founder',
        oldPassword: 'FounderPassword123!',
        password: 'NewFounderPassword456!',
      }),
    });
    expect(updateMeRes.status).toBe(200);
    const updatedMe = await updateMeRes.json();
    expect(updatedMe.displayName).toBe('Lead Founder');
    expect(updatedMe.token).toBeTruthy();
    const oldPrimaryToken = primaryToken;
    primaryToken = updatedMe.token;

    // Old token must now be invalid, rotated token must work
    const oldTokCheck = await fetch(`${baseUrl}/api/v1/control/admins/me`, {
      headers: { Authorization: `Bearer ${oldPrimaryToken}` },
    });
    expect(oldTokCheck.status).toBe(401);

    const newTokCheck = await fetch(`${baseUrl}/api/v1/control/admins/me`, {
      headers: { Authorization: `Bearer ${primaryToken}` },
    });
    expect(newTokCheck.status).toBe(200);

    // 7. Delete second super-admin
    const delRes = await fetch(`${baseUrl}/api/v1/control/admins/${opsAdmin.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${primaryToken}` },
    });
    expect(delRes.status).toBe(204);

    const listAfterDel = await fetch(`${baseUrl}/api/v1/control/admins`, {
      headers: { Authorization: `Bearer ${primaryToken}` },
    });
    expect((await listAfterDel.json()).totalItems).toBe(1);
  });

  it('rejects deleted super-admin JWT immediately and never resurrects from stale default-DB _admins rows on restart', async () => {
    const restartDir = path.resolve(__dirname, '../.test_super_admin_no_resurrect_data');
    if (fs.existsSync(restartDir)) {
      fs.rmSync(restartDir, { recursive: true, force: true });
    }

    let firstBoot: NodeStack | undefined;
    let secondBoot: NodeStack | undefined;
    try {
      firstBoot = await NodeStack.create({ dataDir: restartDir });
      const admin1 = await firstBoot.auth.createInitialAdmin('owner@nodestack.io', 'OwnerPassword123!');
      const admin2 = await firstBoot.auth.createAdmin('temp_ops@nodestack.io', 'TempOpsPassword123!');
      const admin2Login = await firstBoot.auth.authenticateAdmin('temp_ops@nodestack.io', 'TempOpsPassword123!');
      const rawAdmin2 = await firstBoot.registry.getAdminById(admin2.id);

      // Simulate a stale _admins table + row left behind in default/data.db
      await firstBoot.db.exec(`
        CREATE TABLE IF NOT EXISTS _admins (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE NOT NULL,
          passwordHash TEXT NOT NULL,
          tokenKey TEXT NOT NULL,
          avatar TEXT,
          verified INTEGER NOT NULL DEFAULT 0,
          created TEXT NOT NULL,
          updated TEXT NOT NULL
        )
      `);
      await firstBoot.db.run(
        `INSERT INTO _admins (id, email, passwordHash, tokenKey, avatar, verified, created, updated)
         VALUES (?, ?, ?, ?, NULL, 1, ?, ?)`,
        rawAdmin2.id,
        rawAdmin2.email,
        rawAdmin2.passwordHash,
        rawAdmin2.tokenKey,
        rawAdmin2.created,
        rawAdmin2.updated
      );

      // Delete admin2 from control plane
      await firstBoot.auth.deleteAdmin(admin2.id, admin1.id);

      // 1. Existing JWT must be rejected immediately (no fallback to default/data.db)
      await expect(firstBoot.auth.verifyToken(admin2Login.token)).rejects.toThrow(/revoked or expired/i);

      await firstBoot.close();
      firstBoot = undefined;

      // 2. Restart must NOT resurrect admin2 from stale default/data.db rows
      secondBoot = await NodeStack.create({ dataDir: restartDir });
      const allAfterRestart = await secondBoot.auth.listAdmins();
      expect(allAfterRestart.map((a) => a.email)).toEqual(['owner@nodestack.io']);
      await expect(secondBoot.auth.verifyToken(admin2Login.token)).rejects.toThrow(/revoked or expired/i);
      await expect(
        secondBoot.auth.authenticateAdmin('temp_ops@nodestack.io', 'TempOpsPassword123!')
      ).rejects.toThrow(/Invalid admin credentials/i);
    } finally {
      if (firstBoot) await firstBoot.close();
      if (secondBoot) await secondBoot.close();
      if (fs.existsSync(restartDir)) {
        try {
          fs.rmSync(restartDir, { recursive: true, force: true });
        } catch {}
      }
    }
  });

  it('atomically prevents concurrent disable/delete calls from leaving zero active super-admins', async () => {
    const raceDir = path.resolve(__dirname, '../.test_super_admin_last_active_race');
    if (fs.existsSync(raceDir)) {
      fs.rmSync(raceDir, { recursive: true, force: true });
    }

    let raceApp: NodeStack | undefined;
    try {
      raceApp = await NodeStack.create({ dataDir: raceDir });
      const a1 = await raceApp.auth.createInitialAdmin('race1@nodestack.io', 'RacePassword123!');
      const a2 = await raceApp.auth.createAdmin('race2@nodestack.io', 'RacePassword123!');

      // Concurrently try to disable both of the last 2 active super-admins
      const disableResults = await Promise.allSettled([
        raceApp.auth.updateAdmin(a1.id, { disabled: true }),
        raceApp.auth.updateAdmin(a2.id, { disabled: true }),
      ]);
      expect(disableResults.filter((r) => r.status === 'fulfilled').length).toBe(1);
      expect(disableResults.filter((r) => r.status === 'rejected').length).toBe(1);
      expect(await raceApp.registry.countActiveAdmins()).toBe(1);

      // Re-enable the disabled one, then concurrently try to delete both
      const disabledId = (await raceApp.auth.listAdmins()).find((a) => a.disabled)!.id;
      await raceApp.auth.updateAdmin(disabledId, { disabled: false });
      expect(await raceApp.registry.countActiveAdmins()).toBe(2);

      const deleteResults = await Promise.allSettled([
        raceApp.auth.deleteAdmin(a1.id),
        raceApp.auth.deleteAdmin(a2.id),
      ]);
      expect(deleteResults.filter((r) => r.status === 'fulfilled').length).toBe(1);
      expect(deleteResults.filter((r) => r.status === 'rejected').length).toBe(1);
      expect(await raceApp.registry.countActiveAdmins()).toBe(1);
    } finally {
      if (raceApp) await raceApp.close();
      if (fs.existsSync(raceDir)) {
        try {
          fs.rmSync(raceDir, { recursive: true, force: true });
        } catch {}
      }
    }
  });
});
