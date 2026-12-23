import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '../src/kernel/config/ConfigService';
import { DatabaseService } from '../src/modules/datastore/database/DatabaseService';
import { SchemaService } from '../src/modules/datastore/schema/SchemaService';
import { AuthService } from '../src/modules/iam/auth/AuthService';
import { UserService } from '../src/modules/iam/auth/UserService';
import { IdentityService } from '../src/modules/iam/auth/IdentityService';
import { AuthorizationService } from '../src/modules/iam/authz/AuthorizationService';
import { RecordService } from '../src/modules/datastore/records/RecordService';
import { EventBus } from '../src/kernel/events/EventBus';
import { AppRegistry } from '../src/control-plane/tenants/AppRegistry';

describe('Sprint 3 Performance & Architecture Tests', () => {
  const testDir = path.resolve(__dirname, '../.test_performance_data');
  let config: ConfigService;
  let registry: AppRegistry;
  let db: DatabaseService;
  let schema: SchemaService;
  let authz: AuthorizationService;
  let userService: UserService;
  let identityService: IdentityService;
  let authService: AuthService;
  let eventBus: EventBus;
  let recordService: RecordService;

  beforeEach(async () => {
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
    fs.mkdirSync(testDir, { recursive: true });

    config = new ConfigService({ dataDir: testDir, jwtSecret: 'perf_test_secret_32_bytes_long!!' });
    registry = new AppRegistry(config);
    await registry.init();
    db = new DatabaseService(config);
    await db.init();

    schema = new SchemaService(db);
    authz = new AuthorizationService(db, schema);
    eventBus = new EventBus();

    userService = new UserService(db, schema, authz);
    await userService.ensureSystemCollection();
    identityService = new IdentityService(db, userService, authz);
    authService = new AuthService(db, config, userService, identityService, registry, undefined, eventBus);
    authService.setAuthorizationService(authz);
    await authService.init();

    recordService = new RecordService(db, schema, undefined, eventBus, undefined, undefined, undefined, authz);

    // Create a base collection for batch import / export tests
    await schema.createCollection({
      name: 'contacts',
      type: 'base',
      rlsEnabled: true,
      schema: [
        { name: 'email', type: 'email', required: true },
        { name: 'name', type: 'text', required: false },
      ],
    });
    await authz.setResourceAccess('collection', 'contacts', {
      enabled: true,
      rules: [{ subject: 'public', actions: ['list', 'view', 'create', 'update', 'delete', 'import'], rowScope: 'all' }],
    });
  });

  afterEach(async () => {
    if (db && db.isOpen()) {
      await db.close();
    }
    if (registry) {
      await registry.close();
    }
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
  });

  describe('1. Unified IAM Snapshot & Admin TokenKey LRU Cache with TTL & Invalidation', () => {
    it('should cache user auth snapshot on verifyToken and invalidate on session revocation', async () => {
      const user = await userService.createUser(
        {
          email: 'alice@example.com',
          password: 'Password123!',
          displayName: 'Alice',
        },
        { isAdmin: true }
      );

      const authResult = await authService.loginWithPassword('alice@example.com', 'Password123!');
      const token = authResult.token;

      // Verify token initial call (populates snapshot cache)
      const verified = await authService.verifyToken(token);
      expect(verified.id).toBe(user.id);
      const cachedSnap = (userService as any).snapshotCache.get(user.id);
      expect(cachedSnap).toBeDefined();
      expect(typeof cachedSnap.snapshot.tokenKey).toBe('string');

      // Verify token subsequently hits cache
      const cachedVerify = await authService.verifyToken(token);
      expect(cachedVerify.id).toBe(user.id);

      // Revoke user sessions
      await authService.revokeUserSessions(user.id);

      // Cache should be invalidated immediately
      expect((userService as any).snapshotCache.has(user.id)).toBe(false);

      // Subsequent verifyToken with old token must now throw UnauthorizedError
      await expect(authService.verifyToken(token)).rejects.toThrow(/revoked or expired/);
    });

    it('should invalidate user auth snapshot cache when user is updated or deleted', async () => {
      const user = await userService.createUser(
        {
          email: 'bob@example.com',
          password: 'Password123!',
          displayName: 'Bob',
        },
        { isAdmin: true }
      );

      const authResult = await authService.loginWithPassword('bob@example.com', 'Password123!');
      const token = authResult.token;

      await authService.verifyToken(token);
      expect((userService as any).snapshotCache.has(user.id)).toBe(true);

      // Update user displayName via UserService
      await userService.updateUser(user.id, { displayName: 'Bob Updated' }, { isAdmin: true });
      expect((userService as any).snapshotCache.has(user.id)).toBe(false);

      // Re-populate cache, then delete user
      await authService.verifyToken(token);
      expect((userService as any).snapshotCache.has(user.id)).toBe(true);

      await userService.deleteUser(user.id);
      expect((userService as any).snapshotCache.has(user.id)).toBe(false);
      await expect(authService.verifyToken(token)).rejects.toThrow(/revoked or expired/);
    });

    it('should rotate tokenKey and invalidate snapshot cache when user password is changed', async () => {
      const user = await userService.createUser(
        {
          email: 'charlie@example.com',
          password: 'Password123!',
          displayName: 'Charlie',
        },
        { isAdmin: true }
      );

      const authResult = await authService.loginWithPassword('charlie@example.com', 'Password123!');
      const token = authResult.token;

      // Verify and populate cache
      await authService.verifyToken(token);
      expect((userService as any).snapshotCache.has(user.id)).toBe(true);

      // Password change rotates tokenKey and evicts cache
      await userService.updateUser(user.id, { password: 'NewPassword456!' }, { isAdmin: true });

      expect((userService as any).snapshotCache.has(user.id)).toBe(false);
      await expect(authService.verifyToken(token)).rejects.toThrow(/revoked or expired/);
    });

    it('should resolve canonical admin id and invalidate cache when revokeAdminSessions is called with email', async () => {
      const admin = await authService.createAdmin('admin_revocation@example.com', 'AdminPass123!');
      const adminAuth = await authService.authenticateAdmin('admin_revocation@example.com', 'AdminPass123!');
      const token = adminAuth.token;
      const tokenService = authService.getTokenService();

      // Verify and populate TokenService admin cache under admin.id
      await authService.verifyToken(token);
      expect((tokenService as any).localAdminCache.has(admin.id)).toBe(true);

      // Revoke admin session using email
      await authService.revokeAdminSessions('admin_revocation@example.com');

      // The canonical admin ID entry must be invalidated
      expect((tokenService as any).localAdminCache.has(admin.id)).toBe(false);
      await expect(authService.verifyToken(token)).rejects.toThrow(/revoked or expired/);
    });

    it('should promote entry to most recently used on cache hit for true LRU ordering', async () => {
      // Admin cache LRU promotion via TokenService
      const tokenService = authService.getTokenService();
      tokenService.setCachedAdminEntry('adm_1', 'val1');
      tokenService.setCachedAdminEntry('adm_2', 'val2');
      tokenService.setCachedAdminEntry('adm_3', 'val3');

      let adminKeys = Array.from((tokenService as any).localAdminCache.keys());
      expect(adminKeys).toEqual(['adm_1', 'adm_2', 'adm_3']);

      const hit = await tokenService.getCachedAdminEntry('adm_1');
      expect(hit?.tokenKey).toBe('val1');

      adminKeys = Array.from((tokenService as any).localAdminCache.keys());
      expect(adminKeys).toEqual(['adm_2', 'adm_3', 'adm_1']);

      // User snapshot cache LRU promotion
      const mkSnap = (id: string) => ({
        id,
        email: `${id}@example.com`,
        displayName: id,
        avatar: null,
        tokenKey: `tk_${id}`,
        verified: false,
        disabled: false,
        authSource: 'local' as const,
      });
      (userService as any).setCachedSnapshot(mkSnap('usr_1'));
      (userService as any).setCachedSnapshot(mkSnap('usr_2'));
      (userService as any).setCachedSnapshot(mkSnap('usr_3'));

      let userKeys = Array.from((userService as any).snapshotCache.keys());
      expect(userKeys).toEqual(['usr_1', 'usr_2', 'usr_3']);

      const snapHit = (userService as any).getCachedSnapshot('usr_1');
      expect(snapHit?.tokenKey).toBe('tk_usr_1');

      userKeys = Array.from((userService as any).snapshotCache.keys());
      expect(userKeys).toEqual(['usr_2', 'usr_3', 'usr_1']);
    });
  });

  describe('2. Non-blocking Asynchronous Password Hashing & Batch Record Imports', () => {
    it('should asynchronously hash passwords for concurrent IAM user creation and support batch record imports', async () => {
      const usersToCreate = [
        { email: 'u1@test.com', password: 'SecretPassword1!', displayName: 'User 1' },
        { email: 'u2@test.com', password: 'SecretPassword2!', displayName: 'User 2' },
        { email: 'u3@test.com', password: 'SecretPassword3!', displayName: 'User 3' },
      ];

      const created = await Promise.all(
        usersToCreate.map((u) => userService.createUser(u, { isAdmin: true }))
      );
      expect(created).toHaveLength(3);

      const dbUser = await db.get<any>('SELECT * FROM "_users" WHERE email = ?', ['u1@test.com']);
      expect(dbUser).toBeDefined();
      expect(dbUser.passwordHash).toBeDefined();
      expect(dbUser.passwordHash).toMatch(/^\$2[aby]\$/); // Valid bcrypt hash
      expect(dbUser.tokenKey).toBeDefined();

      const validPass = await authService.verifyPassword('SecretPassword1!', dbUser.passwordHash);
      expect(validPass).toBe(true);

      // Generic importRecords works for base collections and refuses direct mutation of _users
      const importRes = await recordService.importRecords('contacts', [
        { email: 'c1@test.com', name: 'Contact 1' },
        { email: 'c2@test.com', name: 'Contact 2' },
      ]);
      expect(importRes.success).toBe(true);
      expect(importRes.imported).toBe(2);

      await expect(
        recordService.importRecords('_users', [{ email: 'bad@test.com' }], { isAdmin: true })
      ).rejects.toThrow(/cannot be modified via generic records API/i);
    });
  });

  describe('3. Memory-Efficient Chunked exportRecords', () => {
    it('should export _users in chunked batches without leaking passwordHash or tokenKey for CSV and JSON', async () => {
      const adminAuth = { isAdmin: true };

      // Create 15 IAM users
      for (let i = 1; i <= 15; i++) {
        await userService.createUser(
          {
            email: `bulk_${i}@test.com`,
            password: `pass_${i}_test!`,
            displayName: `Bulk User ${i}`,
          },
          { isAdmin: true }
        );
      }

      // Test CSV Export
      const csvExport = await recordService.exportRecords('_users', 'csv', {}, adminAuth);
      expect(csvExport.mimeType).toBe('text/csv; charset=utf-8');
      expect(csvExport.data).toContain('id,email,displayName');
      expect(csvExport.data).toContain('bulk_1@test.com');
      expect(csvExport.data).toContain('bulk_15@test.com');
      expect(csvExport.data).not.toContain('passwordHash');
      expect(csvExport.data).not.toContain('tokenKey');

      // Test JSON Export
      const jsonExport = await recordService.exportRecords('_users', 'json', {}, adminAuth);
      expect(jsonExport.mimeType).toBe('application/json; charset=utf-8');
      const parsed = JSON.parse(jsonExport.data);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBe(15);
      expect(parsed[0].passwordHash).toBeUndefined(); // Sanitized!
      expect(parsed[0].tokenKey).toBeUndefined(); // Sanitized!
    }, 15000);
  });
});
