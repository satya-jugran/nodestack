import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { RecordSanitizer } from '../src/modules/datastore/records/RecordSanitizer';
import { CollectionModel } from '../src/modules/datastore/schema/models/Collection';
import { SYSTEM_USERS_COLLECTION, SYSTEM_USERS_COLLECTION_ID } from '../src/modules/iam/auth/UserService';

describe('Realtime SSE Record Sanitization & Email Privacy (BOLA Prevention)', () => {
  describe('Unit: RecordSanitizer & RealtimeService.sanitizeRecord', () => {
    const usersCol: CollectionModel = {
      id: SYSTEM_USERS_COLLECTION_ID,
      name: SYSTEM_USERS_COLLECTION,
      type: 'base',
      system: true,
      schema: [
        { name: 'email', type: 'email', required: false },
        { name: 'displayName', type: 'text', required: false },
        { name: 'avatar', type: 'text', required: false },
        { name: 'verified', type: 'bool', required: false },
        { name: 'disabled', type: 'bool', required: false },
        { name: 'metadata', type: 'json', required: false },
      ],
      indexes: [],
      rlsEnabled: true,
      options: {},
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
    };

    const baseCol: CollectionModel = {
      id: 'col_posts',
      name: 'posts',
      type: 'base',
      system: false,
      schema: [
        { name: 'title', type: 'text', required: true },
        { name: 'email', type: 'email', required: false },
      ],
      indexes: [],
      rlsEnabled: true,
      options: {},
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
    };

    const rawUserRecord = {
      id: 'usr_victim_123',
      email: 'victim@example.com',
      verified: 1,
      disabled: 0,
      passwordHash: '$2a$10$abcdefghijklmnopqrstuvwxyz123456',
      tokenKey: 'tok_secret_key_123',
      password: 'PlainPasswordShouldNeverLeak',
      displayName: 'Victim User',
      metadata: '{"theme":"dark"}',
    };

    it('should strip passwordHash, tokenKey, and password unconditionally for _users', () => {
      const sanitized = RecordSanitizer.sanitize(rawUserRecord, usersCol, { isAdmin: true });
      expect(sanitized.passwordHash).toBeUndefined();
      expect(sanitized.tokenKey).toBeUndefined();
      expect(sanitized.password).toBeUndefined();
      expect(sanitized.verified).toBe(true);
      expect(sanitized.disabled).toBe(false);
      expect(sanitized.metadata).toEqual({ theme: 'dark' });
    });

    it('should mask email for anonymous/unauthenticated subscribers on _users', () => {
      const sanitized = RecordSanitizer.sanitize(rawUserRecord, usersCol, undefined);
      expect(sanitized.email).toBeUndefined();
      expect(sanitized.id).toBe('usr_victim_123');
      expect(sanitized.displayName).toBe('Victim User');
    });

    it('should mask email for third-party user subscribers on _users', () => {
      const thirdPartyAuth = { id: 'usr_attacker_456', isAdmin: false };
      const sanitized = RecordSanitizer.sanitize(rawUserRecord, usersCol, thirdPartyAuth);
      expect(sanitized.email).toBeUndefined();
      expect(sanitized.id).toBe('usr_victim_123');
    });

    it('should retain email for the record owner on _users', () => {
      const ownerAuth = { id: 'usr_victim_123', isAdmin: false };
      const sanitized = RecordSanitizer.sanitize(rawUserRecord, usersCol, ownerAuth);
      expect(sanitized.email).toBe('victim@example.com');
    });

    it('should retain email for admin subscribers on _users', () => {
      const adminAuth = { id: 'adm_admin_999', isAdmin: true };
      const sanitized = RecordSanitizer.sanitize(rawUserRecord, usersCol, adminAuth);
      expect(sanitized.email).toBe('victim@example.com');
    });

    it('should enforce email privacy on projectExpandedUser (relation -> _users expansion)', () => {
      expect(RecordSanitizer.projectExpandedUser(rawUserRecord, undefined).email).toBeUndefined();
      expect(
        RecordSanitizer.projectExpandedUser(rawUserRecord, { id: 'usr_thirdparty', isAdmin: false }).email
      ).toBeUndefined();
      expect(
        RecordSanitizer.projectExpandedUser(rawUserRecord, { id: 'usr_victim_123', isApiKey: true, isAdmin: false }).email
      ).toBeUndefined();
      expect(
        RecordSanitizer.projectExpandedUser(rawUserRecord, { id: 'usr_victim_123', isAdmin: false }).email
      ).toBe('victim@example.com');
      expect(
        RecordSanitizer.projectExpandedUser(rawUserRecord, { id: 'adm_1', isAdmin: true }).email
      ).toBe('victim@example.com');
    });

    it('should not mask email in regular base collections', () => {
      const postRecord = {
        id: 'post_123',
        title: 'Hello World',
        email: 'contact@example.com',
      };
      const sanitized = RecordSanitizer.sanitize(postRecord, baseCol, undefined);
      expect(sanitized.email).toBe('contact@example.com');
      expect(sanitized.title).toBe('Hello World');
    });

    it('should prevent non-admin API keys and other users from unmasking _users or view emails', () => {
      const apiKeyNonAdminAuth = { id: 'usr_victim_123', isApiKey: true, isAdmin: false };
      expect(RecordSanitizer.sanitize(rawUserRecord, usersCol, apiKeyNonAdminAuth).email).toBeUndefined();

      const viewCol: CollectionModel = {
        id: 'col_view_deals',
        name: 'view_deals',
        type: 'view',
        system: false,
        schema: [
          { name: 'buyer_id', type: 'text' },
          {
            name: 'buyer_email',
            type: 'email',
            options: {
              authEmail: true,
              authIdField: 'buyer_id',
            },
          },
          { name: 'seller_id', type: 'text' },
          {
            name: 'seller_email',
            type: 'email',
            options: {
              authEmail: true,
              authIdField: 'seller_id',
            },
          },
        ],
        indexes: [],
        rlsEnabled: true,
        options: {},
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
      };

      const rawViewRow = {
        buyer_id: 'usr_victim_123',
        buyer_email: 'buyer@example.com',
        seller_id: 'usr_seller_999',
        seller_email: 'seller@example.com',
      };

      // Anonymous & non-admin API key cannot unmask buyer_email even with matching ID
      expect(RecordSanitizer.sanitize(rawViewRow, viewCol, undefined).buyer_email).toBeUndefined();
      expect(RecordSanitizer.sanitize(rawViewRow, viewCol, apiKeyNonAdminAuth).buyer_email).toBeUndefined();

      // Matching user owner unmasks ONLY buyer_email, never seller_email
      const buyerAuth = { id: 'usr_victim_123', isAdmin: false };
      const buyerClean = RecordSanitizer.sanitize(rawViewRow, viewCol, buyerAuth);
      expect(buyerClean.buyer_email).toBe('buyer@example.com');
      expect(buyerClean.seller_email).toBeUndefined();

      // Admin sees both emails
      const adminClean = RecordSanitizer.sanitize(rawViewRow, viewCol, { id: 'adm_1', isAdmin: true });
      expect(adminClean.buyer_email).toBe('buyer@example.com');
      expect(adminClean.seller_email).toBe('seller@example.com');
    });
  });

  describe('Integration: Realtime SSE Broadcast & Relation Expand Email Privacy', () => {
    const testDir = path.resolve(__dirname, '../.test_realtime_email_privacy');
    const port = 8189;
    let app: NodeStack;
    let adminToken: string;

    beforeAll(async () => {
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
      app = await NodeStack.create({ enableTransitionalLegacyRoutes: true,
        dataDir: testDir,
        port,
      });
      await app.start();

      // Create admin
      await app.auth.createAdmin('admin@realtime-privacy.test', 'AdminPassword123!');
      const adminAuth = await app.auth.authenticateAdmin('admin@realtime-privacy.test', 'AdminPassword123!');
      adminToken = adminAuth.token;

      // Enable RLS and allow public read on _users ONLY for this SSE sanitization verification test
      await app.schema.updateCollection(SYSTEM_USERS_COLLECTION, {
        rlsEnabled: true,
      });
      await app.defaultApp.authz.setResourceAccess('collection', SYSTEM_USERS_COLLECTION, {
        enabled: true,
        rules: [{ subject: 'public', actions: ['list', 'view'], rowScope: 'all' }],
      }, { allowSystem: true });
    });

    afterAll(async () => {
      await app.stop();
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });

    function connectSSE(token?: string): Promise<{
      clientId: string;
      clientSecret: string;
      events: any[];
      close: () => void;
    }> {
      return new Promise((resolve, reject) => {
        const events: any[] = [];
        let clientId = '';
        let clientSecret = '';
        const url = token
          ? `http://127.0.0.1:${port}/api/realtime?token=${token}`
          : `http://127.0.0.1:${port}/api/realtime`;

        const req = http.get(url, (res) => {
          let buffer = '';
          res.on('data', (chunk) => {
            buffer += chunk.toString();
            const blocks = buffer.split('\n\n');
            buffer = blocks.pop() || '';
            for (const block of blocks) {
              if (block.includes('NS_CONNECT')) {
                const dataMatch = block.match(/data: (\{.*\})/);
                if (dataMatch && !clientId) {
                  const parsed = JSON.parse(dataMatch[1]);
                  clientId = parsed.clientId;
                  clientSecret = parsed.clientSecret || '';
                  resolve({
                    clientId,
                    clientSecret,
                    events,
                    close: () => {
                      try {
                        req.destroy();
                        res.destroy();
                      } catch {}
                    },
                  });
                }
              } else if (block.includes(`event: ${SYSTEM_USERS_COLLECTION}`)) {
                const dataMatch = block.match(/data: (\{.*\})/);
                if (dataMatch) {
                  try {
                    events.push(JSON.parse(dataMatch[1]));
                  } catch {}
                }
              }
            }
          });
        });
        req.on('error', reject);
      });
    }

    it('should not leak email or credentials of _users to guest or third-party SSE subscribers, while retaining email for self and admin', async () => {
      // Create a third-party user and a target user
      const thirdParty = await app.users.createUser({
        email: 'thirdparty@nodestack.test',
        password: 'ThirdPartyPassword123!',
        displayName: 'Third Party',
      }, { isAdmin: true });
      const thirdPartyAuth = await app.auth.loginWithPassword('thirdparty@nodestack.test', 'ThirdPartyPassword123!');

      const targetReg = await app.auth.register({
        email: 'private_user@nodestack.test',
        password: 'UserSecretPassword123!',
        displayName: 'Private User',
      });
      expect(thirdParty.id).not.toBe(targetReg.user.id);

      const guestSSE = await connectSSE();
      const thirdPartySSE = await connectSSE(thirdPartyAuth.token);
      const ownerSSE = await connectSSE(targetReg.token);
      const adminSSE = await connectSSE(adminToken);

      try {
        for (const [sse, tok] of [
          [guestSSE, undefined],
          [thirdPartySSE, thirdPartyAuth.token],
          [ownerSSE, targetReg.token],
          [adminSSE, adminToken],
        ] as const) {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (tok) headers.Authorization = `Bearer ${tok}`;
          const subRes = await fetch(`http://127.0.0.1:${port}/api/realtime`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              clientId: sse.clientId,
              clientSecret: sse.clientSecret,
              subscriptions: [SYSTEM_USERS_COLLECTION],
            }),
          });
          expect(subRes.status).toBe(204);
        }

        const rawUser = await app.users.getRawById(targetReg.user.id);
        expect(rawUser).toBeDefined();

        // Broadcast create event containing raw _users row (with email, passwordHash, tokenKey)
        await app.realtime.broadcast('create', SYSTEM_USERS_COLLECTION, rawUser as any);
        await new Promise((r) => setTimeout(r, 150));

        // Guest subscriber MUST receive the event WITHOUT email, passwordHash, or tokenKey
        const guestEvent = guestSSE.events.find((e) => e.record?.id === targetReg.user.id);
        expect(guestEvent).toBeDefined();
        expect(guestEvent.action).toBe('create');
        expect(guestEvent.record.email).toBeUndefined();
        expect(guestEvent.record.passwordHash).toBeUndefined();
        expect(guestEvent.record.tokenKey).toBeUndefined();
        expect(guestEvent.record.displayName).toBe('Private User');

        // Third-party authenticated user MUST NOT receive email
        const thirdPartyEvent = thirdPartySSE.events.find((e) => e.record?.id === targetReg.user.id);
        expect(thirdPartyEvent).toBeDefined();
        expect(thirdPartyEvent.record.email).toBeUndefined();
        expect(thirdPartyEvent.record.passwordHash).toBeUndefined();

        // Owner subscriber MUST receive their own email (without passwordHash/tokenKey)
        const ownerEvent = ownerSSE.events.find((e) => e.record?.id === targetReg.user.id);
        expect(ownerEvent).toBeDefined();
        expect(ownerEvent.record.email).toBe('private_user@nodestack.test');
        expect(ownerEvent.record.passwordHash).toBeUndefined();
        expect(ownerEvent.record.tokenKey).toBeUndefined();

        // Admin subscriber MUST receive the event WITH email (without passwordHash/tokenKey)
        const adminEvent = adminSSE.events.find((e) => e.record?.id === targetReg.user.id);
        expect(adminEvent).toBeDefined();
        expect(adminEvent.record.email).toBe('private_user@nodestack.test');
        expect(adminEvent.record.passwordHash).toBeUndefined();
        expect(adminEvent.record.tokenKey).toBeUndefined();
      } finally {
        guestSSE.close();
        thirdPartySSE.close();
        ownerSSE.close();
        adminSSE.close();
      }
    });

    it('should mask email on expanded relation -> _users for guests and third-party users, while exposing to self and admin', async () => {
      await app.schema.createCollection({
        name: 'public_articles',
        type: 'base',
        rlsEnabled: true,
        schema: [
          { name: 'title', type: 'text', required: true },
          { name: 'author', type: 'relation', required: true, options: { collectionId: SYSTEM_USERS_COLLECTION } },
        ],
      });
      await app.defaultApp.authz.setResourceAccess('collection', 'public_articles', {
        enabled: true,
        rules: [{ subject: 'public', actions: ['list', 'view'], rowScope: 'all' }],
      });

      const authorReg = await app.auth.register({
        email: 'author_privacy@nodestack.test',
        password: 'AuthorPassword123!',
        displayName: 'Article Author',
      });
      const readerReg = await app.auth.register({
        email: 'reader_privacy@nodestack.test',
        password: 'ReaderPassword123!',
        displayName: 'Reader User',
      });

      const article = await app.records.create(
        'public_articles',
        { title: 'Privacy Guide', author: authorReg.user.id },
        { isAdmin: true }
      );

      // Guest expand -> email omitted
      const guestRes = await fetch(`http://127.0.0.1:${port}/api/collections/public_articles/records/${article.id}?expand=author`);
      expect(guestRes.status).toBe(200);
      const guestData = await guestRes.json();
      expect(guestData.expand?.author?.id).toBe(authorReg.user.id);
      expect(guestData.expand?.author?.displayName).toBe('Article Author');
      expect(guestData.expand?.author?.email).toBeUndefined();

      // Third-party user expand -> email omitted
      const readerRes = await fetch(`http://127.0.0.1:${port}/api/collections/public_articles/records/${article.id}?expand=author`, {
        headers: { Authorization: `Bearer ${readerReg.token}` },
      });
      expect(readerRes.status).toBe(200);
      const readerData = await readerRes.json();
      expect(readerData.expand?.author?.email).toBeUndefined();

      // Self (author) expand -> email retained
      const selfRes = await fetch(`http://127.0.0.1:${port}/api/collections/public_articles/records/${article.id}?expand=author`, {
        headers: { Authorization: `Bearer ${authorReg.token}` },
      });
      expect(selfRes.status).toBe(200);
      const selfData = await selfRes.json();
      expect(selfData.expand?.author?.email).toBe('author_privacy@nodestack.test');

      // Admin expand -> email retained
      const adminRes = await fetch(`http://127.0.0.1:${port}/api/collections/public_articles/records/${article.id}?expand=author`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(adminRes.status).toBe(200);
      const adminData = await adminRes.json();
      expect(adminData.expand?.author?.email).toBe('author_privacy@nodestack.test');
    });

    it('should re-sanitize and mask email on update and delete events for _users', async () => {
      const user = await app.users.createUser({
        email: 'update_delete_victim@nodestack.test',
        password: 'SecretPassword123!',
        displayName: 'Before Update',
      }, { isAdmin: true });

      const guestSSE = await connectSSE();
      const adminSSE = await connectSSE(adminToken);

      try {
        const subRes = await fetch(`http://127.0.0.1:${port}/api/realtime`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: guestSSE.clientId,
            clientSecret: guestSSE.clientSecret,
            subscriptions: [SYSTEM_USERS_COLLECTION],
          }),
        });
        expect(subRes.status).toBe(204);
        const adminSubRes = await fetch(`http://127.0.0.1:${port}/api/realtime`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            clientId: adminSSE.clientId,
            clientSecret: adminSSE.clientSecret,
            subscriptions: [SYSTEM_USERS_COLLECTION],
          }),
        });
        expect(adminSubRes.status).toBe(204);

        // 1. Update user & broadcast
        await app.users.updateUser(user.id, { displayName: 'After Update' }, { isAdmin: true });
        const updatedRaw = await app.users.getRawById(user.id);
        await app.realtime.broadcast('update', SYSTEM_USERS_COLLECTION, updatedRaw as any);

        await new Promise((r) => setTimeout(r, 150));

        const guestUpdateEvent = guestSSE.events.find((e) => e.action === 'update' && e.record?.id === user.id);
        expect(guestUpdateEvent).toBeDefined();
        expect(guestUpdateEvent.record.displayName).toBe('After Update');
        expect(guestUpdateEvent.record.email).toBeUndefined();
        expect(guestUpdateEvent.record.passwordHash).toBeUndefined();

        const adminUpdateEvent = adminSSE.events.find((e) => e.action === 'update' && e.record?.id === user.id);
        expect(adminUpdateEvent).toBeDefined();
        expect(adminUpdateEvent.record.email).toBe('update_delete_victim@nodestack.test');
        expect(adminUpdateEvent.record.passwordHash).toBeUndefined();

        // 2. Delete user & broadcast
        await app.users.deleteUser(user.id);
        await app.realtime.broadcast('delete', SYSTEM_USERS_COLLECTION, updatedRaw as any);

        await new Promise((r) => setTimeout(r, 150));

        const guestDeleteEvent = guestSSE.events.find((e) => e.action === 'delete' && e.record?.id === user.id);
        expect(guestDeleteEvent).toBeDefined();
        expect(guestDeleteEvent.record.email).toBeUndefined();

        const adminDeleteEvent = adminSSE.events.find((e) => e.action === 'delete' && e.record?.id === user.id);
        expect(adminDeleteEvent).toBeDefined();
        expect(adminDeleteEvent.record.email).toBe('update_delete_victim@nodestack.test');
      } finally {
        guestSSE.close();
        adminSSE.close();
      }
    });
  });
});
