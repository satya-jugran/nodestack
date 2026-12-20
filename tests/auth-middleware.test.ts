import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { AuthMiddleware } from '../src/gateway/http/middleware/AuthMiddleware';
import { RecordSanitizer } from '../src/modules/datastore/records/RecordSanitizer';
import { UserService } from '../src/modules/iam/auth/UserService';

describe('AuthMiddleware - Token Validation & Immediate 401 Rejection', () => {
  const testDir = path.resolve(__dirname, '../.test_auth_middleware_data');
  let app: NodeStack;
  let serverUrl: string;

  beforeAll(async () => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    app = await NodeStack.create({
      dataDir: testDir,
      port: 8149,
    });
    await app.start();
    serverUrl = 'http://127.0.0.1:8149';

    // Create a public collection (rlsEnabled: true + public read policy)
    await app.schema.createCollection({
      name: 'articles',
      type: 'base',
      rlsEnabled: true,
      schema: [
        { id: 'f_art_title', name: 'title', type: 'text', required: true },
        { id: 'f_art_content', name: 'content', type: 'text' },
      ],
    });
    await app.authz.setResourceAccess('collection', 'articles', {
      enabled: true,
      rules: [{ subject: 'public', actions: ['list', 'view'], rowScope: 'all' }],
    });

    // Populate a test record
    await app.records.create(
      'articles',
      {
        title: 'Public Announcement',
        content: 'This is visible to anyone.',
      },
      { isAdmin: true }
    );

    // Create an admin
    await app.auth.createAdmin('admin@nodestack.test', 'AdminPassword123!');
  });

  afterAll(async () => {
    await app.stop();
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('1. Unit Tests for AuthMiddleware.handle', () => {
    it('should authenticate valid user token and not send reply', async () => {
      const user = await app.users.createUser({
        email: 'user1@nodestack.test',
        password: 'UserPass123!',
      }, { isAdmin: true });
      const auth = await app.auth.loginWithPassword('user1@nodestack.test', 'UserPass123!');

      const middleware = new AuthMiddleware(app.auth);
      const req: any = {
        headers: { authorization: `Bearer ${auth.token}` },
      };
      const reply: any = {
        sent: false,
        status: vi.fn().mockReturnThis(),
        send: vi.fn().mockImplementation(function () {
          this.sent = true;
          return this;
        }),
      };

      await middleware.handle(req, reply);
      expect(req.auth).toBeDefined();
      expect(req.auth.id).toBe(user.id);
      expect(req.auth.email).toBe('user1@nodestack.test');
      expect(reply.sent).toBe(false);
      expect(reply.status).not.toHaveBeenCalled();
    });

    it('should reject tampered token with 401 immediately', async () => {
      const middleware = new AuthMiddleware(app.auth);
      const req: any = {
        headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.tampered.signature' },
      };
      let sentStatus: number | undefined;
      let sentBody: any;
      const reply: any = {
        sent: false,
        status: vi.fn().mockImplementation((status: number) => {
          sentStatus = status;
          return reply;
        }),
        send: vi.fn().mockImplementation(function (body: any) {
          this.sent = true;
          sentBody = body;
          return this;
        }),
      };

      await middleware.handle(req, reply);
      expect(req.auth).toBeNull();
      expect(reply.sent).toBe(true);
      expect(sentStatus).toBe(401);
      expect(sentBody).toMatchObject({
        statusCode: 401,
        message: expect.stringMatching(/invalid|expired/i),
      });
    });

    it('should reject expired token with 401 immediately', async () => {
      const adminAuth = await app.auth.authenticateAdmin('admin@nodestack.test', 'AdminPassword123!');
      const claims = await app.auth.verifyToken(adminAuth.token);
      // Generate expired token (-10s)
      const expiredToken = app.auth.generateToken(
        {
          id: claims.id,
          email: claims.email,
          principalType: claims.principalType,
          tokenKey: claims.tokenKey,
          isAdmin: true,
        },
        '-10s'
      );

      const middleware = new AuthMiddleware(app.auth);
      const req: any = {
        headers: { authorization: `Bearer ${expiredToken}` },
      };
      let sentStatus: number | undefined;
      const reply: any = {
        sent: false,
        status: vi.fn().mockImplementation((status: number) => {
          sentStatus = status;
          return reply;
        }),
        send: vi.fn().mockImplementation(function () {
          this.sent = true;
          return this;
        }),
      };

      await middleware.handle(req, reply);
      expect(req.auth).toBeNull();
      expect(reply.sent).toBe(true);
      expect(sentStatus).toBe(401);
    });

    it('should not interfere when no token is present', async () => {
      const middleware = new AuthMiddleware(app.auth);
      const req: any = {
        headers: {},
      };
      const reply: any = {
        sent: false,
        status: vi.fn().mockReturnThis(),
        send: vi.fn().mockImplementation(function () {
          this.sent = true;
          return this;
        }),
      };

      await middleware.handle(req, reply);
      expect(req.auth).toBeNull();
      expect(reply.sent).toBe(false);
      expect(reply.status).not.toHaveBeenCalled();
    });

    it('should abort requireAdmin and return 401 without sending 403 when token is invalid', async () => {
      const middleware = new AuthMiddleware(app.auth);
      const requireAdmin = middleware.requireAdmin();

      const req: any = {
        headers: { authorization: 'Bearer invalid.tampered.token' },
      };
      let sentStatus: number | undefined;
      const reply: any = {
        sent: false,
        status: vi.fn().mockImplementation((status: number) => {
          sentStatus = status;
          return reply;
        }),
        send: vi.fn().mockImplementation(function () {
          this.sent = true;
          return this;
        }),
      };

      await requireAdmin(req, reply);
      expect(reply.sent).toBe(true);
      expect(sentStatus).toBe(401);
      // Ensure reply.status was called once with 401, not overridden by 403
      expect(reply.status).toHaveBeenCalledTimes(1);
      expect(reply.status).toHaveBeenCalledWith(401);
    });
  });

  describe('2. HTTP End-to-End Tests', () => {
    it('should permit anonymous requests to public collection without token', async () => {
      const res = await fetch(`${serverUrl}/api/collections/articles/records`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.items.length).toBeGreaterThanOrEqual(1);
    });

    it('should reject tampered admin token with 401 on public collection instead of silently downgrading', async () => {
      const validAuth = await app.auth.authenticateAdmin('admin@nodestack.test', 'AdminPassword123!');
      // Tamper with the token payload / signature
      const parts = validAuth.token.split('.');
      const tamperedToken = `${parts[0]}.${parts[1]}.tampered_signature_xyz`;

      const res = await fetch(`${serverUrl}/api/collections/articles/records`, {
        headers: {
          authorization: `Bearer ${tamperedToken}`,
        },
      });

      // Must be 401 Unauthorized, NOT 200 OK (downgrade to anonymous)
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.statusCode).toBe(401);
    });

    it('should reject expired token with 401 on public collection', async () => {
      const validAuth = await app.auth.authenticateAdmin('admin@nodestack.test', 'AdminPassword123!');
      const claims = await app.auth.verifyToken(validAuth.token);
      const expiredToken = app.auth.generateToken(
        {
          id: claims.id,
          email: claims.email,
          principalType: claims.principalType,
          tokenKey: claims.tokenKey,
          isAdmin: true,
        },
        '-5s'
      );

      const res = await fetch(`${serverUrl}/api/collections/articles/records`, {
        headers: {
          authorization: `Bearer ${expiredToken}`,
        },
      });

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.statusCode).toBe(401);
    });

    it('should reject tampered token with 401 on admin endpoint instead of 403 Forbidden', async () => {
      const res = await fetch(`${serverUrl}/api/collections`, {
        headers: {
          authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.invalid.signature',
        },
      });

      // Must be 401 Unauthorized (invalid token), NOT 403 Forbidden (missing admin privilege)
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.statusCode).toBe(401);
    });

    it('should reject invalid token passed via query parameter (?token=...) with 401', async () => {
      const res = await fetch(`${serverUrl}/api/collections/articles/records?token=invalid.tampered.token`);
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.statusCode).toBe(401);
    });

    it('should succeed with valid admin token on admin endpoint', async () => {
      const validAuth = await app.auth.authenticateAdmin('admin@nodestack.test', 'AdminPassword123!');
      const res = await fetch(`${serverUrl}/api/collections`, {
        headers: {
          authorization: `Bearer ${validAuth.token}`,
        },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body.items)).toBe(true);
    });

    it('should sanitize sensitive internal fields from admin and IAM user responses', async () => {
      // 1. Check admin login record output
      const adminAuth = await app.auth.authenticateAdmin('admin@nodestack.test', 'AdminPassword123!');
      expect(adminAuth.record).toBeDefined();
      expect(adminAuth.record.id).toBeDefined();
      expect(adminAuth.record.email).toBe('admin@nodestack.test');
      expect((adminAuth.record as any).passwordHash).toBeUndefined();
      expect((adminAuth.record as any).tokenKey).toBeUndefined();

      // 2. Check RecordSanitizer strips sensitive columns on _users
      const usersCol = await app.schema.getCollectionOrThrow('_users');
      const rawUserRecord = {
        id: 'usr_sensitive_test',
        email: 'user@nodestack.test',
        passwordHash: '$2a$10$abcdef',
        tokenKey: 'secret_token_key',
        resetToken: 'secret_reset_token',
        totpSecret: 'JBSWY3DPEHPK3PXP',
        backupCodes: '["code1", "code2"]',
        internalNotes: 'VIP high-risk account',
        failedLoginAttempts: 3,
        displayName: 'Safe User',
      };

      const sanitized = RecordSanitizer.sanitize(rawUserRecord, usersCol, { id: 'usr_sensitive_test', isAdmin: false });
      expect(sanitized.id).toBe('usr_sensitive_test');
      expect(sanitized.email).toBe('user@nodestack.test');
      expect(sanitized.displayName).toBe('Safe User');
      expect((sanitized as any).passwordHash).toBeUndefined();
      expect((sanitized as any).tokenKey).toBeUndefined();
      expect((sanitized as any).resetToken).toBeUndefined();
      expect((sanitized as any).totpSecret).toBeUndefined();
      expect((sanitized as any).backupCodes).toBeUndefined();
      expect((sanitized as any).internalNotes).toBeUndefined();
      expect((sanitized as any).failedLoginAttempts).toBeUndefined();

      // 3. Check email privacy for owner vs non-owner in RecordSanitizer & UserService.toExpandedUser
      const privateRecord = {
        id: 'usr_priv_test',
        email: 'secret@nodestack.test',
        displayName: 'Private User',
        avatar: null,
        verified: true,
        created: new Date().toISOString(),
        passwordHash: 'hash123',
        tokenKey: 'secret_tk',
      };
      const ownerSanitized = RecordSanitizer.sanitize(privateRecord, usersCol, undefined, true);
      expect(ownerSanitized.email).toBe('secret@nodestack.test'); // Owner retains email
      expect((ownerSanitized as any).passwordHash).toBeUndefined();

      const nonOwnerSanitized = RecordSanitizer.sanitize(privateRecord, usersCol, { id: 'usr_other', isAdmin: false }, false);
      expect(nonOwnerSanitized.email).toBeUndefined(); // Non-owner has email masked
      expect((nonOwnerSanitized as any).passwordHash).toBeUndefined();

      const expandedNonOwner = UserService.toExpandedUser(privateRecord, { id: 'usr_other', isAdmin: false });
      expect(expandedNonOwner.email).toBeUndefined();
      expect((expandedNonOwner as any).passwordHash).toBeUndefined();
      expect((expandedNonOwner as any).tokenKey).toBeUndefined();

      const expandedOwner = UserService.toExpandedUser(privateRecord, { id: 'usr_priv_test', isAdmin: false });
      expect(expandedOwner.email).toBe('secret@nodestack.test');

      const expandedAdmin = UserService.toExpandedUser(privateRecord, { id: 'adm_1', isAdmin: true });
      expect(expandedAdmin.email).toBe('secret@nodestack.test');
    });

    it('should not set isSuperAdmin when registry.getAdminById resolves to undefined and preserve it on cache hit', async () => {
      const adminAuth = await app.auth.authenticateAdmin('admin@nodestack.test', 'AdminPassword123!');
      const registry = (app.auth as any).registry;
      expect(registry).toBeDefined();

      // Invalidate token cache so fresh verification occurs
      app.auth.invalidateTokenCache('_admins', adminAuth.record.id);

      // Spy on registry.getAdminById to resolve to undefined
      const spy = vi.spyOn(registry, 'getAdminById').mockResolvedValue(undefined);

      try {
        // Initial verification (cache miss)
        const claims = await app.auth.verifyToken(adminAuth.token);
        expect(claims.isAdmin).toBe(true);
        expect(claims.isSuperAdmin).toBe(false);

        // Second verification (cache hit)
        const cachedClaims = await app.auth.verifyToken(adminAuth.token);
        expect(cachedClaims.isAdmin).toBe(true);
        expect(cachedClaims.isSuperAdmin).toBe(false);
      } finally {
        spy.mockRestore();
        app.auth.invalidateTokenCache('_admins', adminAuth.record.id);
      }
    });
  });

  describe('4. First-time Onboarding with Stale Authorization Token', () => {
    const onboardingDir = path.resolve(__dirname, '../.test_onboarding_stale_token_data');
    let freshApp: NodeStack;
    let freshUrl: string;

    beforeAll(async () => {
      if (fs.existsSync(onboardingDir)) {
        fs.rmSync(onboardingDir, { recursive: true, force: true });
      }
      freshApp = await NodeStack.create({
        dataDir: onboardingDir,
        host: '127.0.0.1',
        port: 0,
      });
      const address = await freshApp.start(0, '127.0.0.1');
      freshUrl = address.replace(/\/+$/, '');
    });

    afterAll(async () => {
      if (freshApp) {
        await freshApp.stop();
      }
      if (fs.existsSync(onboardingDir)) {
        try {
          fs.rmSync(onboardingDir, { recursive: true, force: true });
        } catch {}
      }
    });

    it('allows initial admin creation despite stale Bearer token, then rejects invalid tokens once admin exists', async () => {
      const staleHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.stale_payload.invalid_sig',
      };

      // 1. First-time onboarding succeeds even when browser/client sends a stale JWT
      const firstRes = await fetch(`${freshUrl}/api/admins/create-initial`, {
        method: 'POST',
        headers: staleHeaders,
        body: JSON.stringify({
          email: 'owner@nodestack.test',
          password: 'InitialPassword123!',
        }),
      });
      expect(firstRes.status).toBe(201);
      const firstBody = (await firstRes.json()) as any;
      expect(firstBody.token).toBeTruthy();
      expect(firstBody.admin?.email).toBe('owner@nodestack.test');

      // 2. Once an admin exists, sending an invalid Bearer token is rejected with 401 immediately
      const secondRes = await fetch(`${freshUrl}/api/admins/create-initial`, {
        method: 'POST',
        headers: staleHeaders,
        body: JSON.stringify({
          email: 'second@nodestack.test',
          password: 'SecondPassword123!',
        }),
      });
      expect(secondRes.status).toBe(401);
    });
  });
});
