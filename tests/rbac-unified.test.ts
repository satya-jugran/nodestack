import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { JSDOM } from 'jsdom';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { NodeStackClient, MemoryAuthStore } from '../packages/client/src';
import { runCli } from '../src/cli/cli';

describe('Unified Authorization: Hydrated Roles, Protected Fields, Custom Functions/Flows & Scoped API Keys', () => {
  const testDataDir = path.resolve('./.test_rbac_unified_data');
  let app: NodeStack;
  let serverUrl: string;
  let adminToken: string;

  beforeEach(async () => {
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }

    app = await NodeStack.create({ enableTransitionalLegacyRoutes: true,
      dataDir: testDataDir,
      port: 0,
      host: '127.0.0.1',
      jwtSecret: 'test_rbac_unified_secret_1234567890abcdef',
    });

    serverUrl = await app.start(0, '127.0.0.1');

    await app.auth.createAdmin('admin@nodestack.local', 'AdminSecretPass123!');
    const adminAuth = await app.auth.authenticateAdmin('admin@nodestack.local', 'AdminSecretPass123!');
    adminToken = adminAuth.token;
  }, 30000);

  afterEach(async () => {
    await app.stop();
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  describe('1. End-User Role Hydration, Cache Invalidation & Protected (adminOnly) Fields', () => {
    it('enforces adminOnly protected fields and hydrates updated Local Roles onto existing JWTs without re-login', async () => {
      await app.schema.createCollection({
        name: 'profiles',
        type: 'base',
        rlsEnabled: true,
        schema: [
          {
            id: 'f_owner',
            name: 'owner',
            type: 'relation',
            required: true,
            options: { collectionId: '_users' },
          },
          {
            id: 'f_name',
            name: 'name',
            type: 'text',
            required: false,
          },
          {
            id: 'f_tier',
            name: 'tier',
            type: 'select',
            required: true,
            unique: false,
            adminOnly: true,
            defaultValue: 'free',
            options: { values: ['free', 'pro', 'enterprise'] },
          },
        ],
      });
      await app.defaultApp.authz.setResourceAccess('collection', 'profiles', {
        enabled: true,
        rules: [
          { subject: 'authenticated', actions: ['create'], rowScope: 'all' },
          { subject: 'authenticated', actions: ['view', 'update'], rowScope: 'filtered', condition: 'owner = @request.auth.id' },
        ],
      });

      await app.schema.createCollection({
        name: 'editorial_posts',
        type: 'base',
        rlsEnabled: true,
        schema: [{ id: 'f_ep_title', name: 'title', type: 'text', required: true }],
      });
      await app.defaultApp.authz.setResourceAccess('collection', 'editorial_posts', {
        enabled: true,
        rules: [
          { subject: 'authenticated', actions: ['list', 'view'], rowScope: 'all' },
          { subject: 'permissioned', actions: ['create', 'update', 'delete'], rowScope: 'all' },
        ],
      });

      await app.schema.createCollection({
        name: 'vendor_listings',
        type: 'base',
        rlsEnabled: true,
        schema: [{ id: 'f_vl_sku', name: 'sku', type: 'text', required: true }],
      });
      await app.defaultApp.authz.setResourceAccess('collection', 'vendor_listings', {
        enabled: true,
        rules: [
          { subject: 'authenticated', actions: ['list', 'view'], rowScope: 'all' },
          { subject: 'permissioned', actions: ['create'], rowScope: 'all' },
        ],
      });

      const moderatorRole = await app.defaultApp.authz.createRole({
        name: 'moderator',
        permissions: [
          'collection:editorial_posts:create',
          'collection:editorial_posts:update',
          'collection:editorial_posts:delete',
        ],
      });
      const verifiedSellerRole = await app.defaultApp.authz.createRole({
        name: 'verified_seller',
        permissions: ['collection:vendor_listings:create'],
      });

      // (a) Public registration via /api/auth/register creates a Unified IAM user
      const signupRes = await fetch(`${serverUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.com',
          password: 'UserPass123!',
          displayName: 'Alice',
        }),
      });
      expect(signupRes.status).toBe(201);
      const { token: aliceToken, user: alice } = await signupRes.json();
      expect(alice.id.startsWith('usr_')).toBe(true);

      // (b) Self-service /api/auth/me rejects protected IAM attributes (verified, roleIds) with 403
      const selfEscalateIam = await fetch(`${serverUrl}/api/auth/me`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ verified: true, roleIds: [moderatorRole.id] }),
      });
      expect(selfEscalateIam.status).toBe(403);

      // (c) Creating a profile omitting adminOnly 'tier' assigns defaultValue 'free'
      const createProfileRes = await fetch(`${serverUrl}/api/collections/profiles/records`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ owner: alice.id, name: 'Alice' }),
      });
      expect(createProfileRes.status).toBe(201);
      const aliceProfile = await createProfileRes.json();
      expect(aliceProfile.tier).toBe('free');

      // (d) Attempting to self-assign protected 'tier' on create -> 403 Forbidden
      const escalateCreateRes = await fetch(`${serverUrl}/api/collections/profiles/records`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ owner: alice.id, name: 'Attacker', tier: 'enterprise' }),
      });
      expect(escalateCreateRes.status).toBe(403);
      const escalateErr = await escalateCreateRes.json();
      expect(escalateErr.message).toContain("Field 'tier' is protected");

      // (e) Self-update passing unchanged protected field succeeds (200), modifying it is rejected (403)
      const sameTierPatch = await fetch(`${serverUrl}/api/collections/profiles/records/${aliceProfile.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ name: 'Alice Updated', tier: 'free' }),
      });
      expect(sameTierPatch.status).toBe(200);

      const escalatePatch = await fetch(`${serverUrl}/api/collections/profiles/records/${aliceProfile.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ tier: 'enterprise' }),
      });
      expect(escalatePatch.status).toBe(403);

      // Admin can modify protected 'tier' field
      const adminTierPatch = await fetch(`${serverUrl}/api/collections/profiles/records/${aliceProfile.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ tier: 'pro' }),
      });
      expect(adminTierPatch.status).toBe(200);
      expect((await adminTierPatch.json()).tier).toBe('pro');

      // (f) Alice without 'moderator' role is forbidden from creating editorial_posts
      const deniedPost = await fetch(`${serverUrl}/api/collections/editorial_posts/records`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ title: 'Unauthorized draft' }),
      });
      expect(deniedPost.status).toBe(403);

      // (g) Admin assigns Local Role 'moderator' to Alice -> cache invalidates -> existing JWT works immediately!
      const adminPromote = await fetch(`${serverUrl}/api/auth/users/${alice.id}/roles`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ roleIds: [moderatorRole.id] }),
      });
      expect(adminPromote.status).toBe(200);

      const allowedPost = await fetch(`${serverUrl}/api/collections/editorial_posts/records`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ title: 'Moderator Approved' }),
      });
      expect(allowedPost.status).toBe(201);

      // (h) Cross-role boundary: Alice ('moderator') cannot create vendor_listings
      const crossRoleDenied = await fetch(`${serverUrl}/api/collections/vendor_listings/records`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ sku: 'SKU-WRONG-ROLE' }),
      });
      expect(crossRoleDenied.status).toBe(403);

      // Vendor signup & role assignment to 'verified_seller' succeeds on vendor_listings
      const vendorSignup = await fetch(`${serverUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'shop@vendor.com', password: 'VendorPass123!', displayName: 'Shop Co' }),
      });
      expect(vendorSignup.status).toBe(201);
      const { token: vendorToken, user: vendorUser } = await vendorSignup.json();

      // Admin assigns verified_seller role
      const promoteVendor = await fetch(`${serverUrl}/api/auth/users/${vendorUser.id}/roles`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ roleIds: [verifiedSellerRole.id] }),
      });
      expect(promoteVendor.status).toBe(200);

      const vendorAllowed = await fetch(`${serverUrl}/api/collections/vendor_listings/records`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vendorToken}`,
        },
        body: JSON.stringify({ sku: 'SKU-VALID-001' }),
      });
      expect(vendorAllowed.status).toBe(201);

      // Vendor cannot create editorial_posts
      const vendorCrossDenied = await fetch(`${serverUrl}/api/collections/editorial_posts/records`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vendorToken}`,
        },
        body: JSON.stringify({ title: 'Vendor Unauthorized' }),
      });
      expect(vendorCrossDenied.status).toBe(403);
    });
  });

  describe('2. Dual-Track authPolicy: custom on Functions & HTTP Flows + Execution Polling Isolation', () => {
    it('enforces invokeRule and scoped API keys on both Functions and HTTP Flows with actor isolation', async () => {
      // Create userA (granted canonical scopes) and userB (no scopes) via /api/auth/register
      const uARes = await fetch(`${serverUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'mod@example.com', password: 'ModUserPass123!', displayName: 'Mod User' }),
      });
      expect(uARes.status).toBe(201);
      const { user: userA, token: modToken } = await uARes.json();

      const uBRes = await fetch(`${serverUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'regular@example.com', password: 'RegUserPass123!', displayName: 'Reg User' }),
      });
      expect(uBRes.status).toBe(201);
      const { token: regToken } = await uBRes.json();

      // Assign canonical permissions to userA via Admin-only _user_permissions
      await app.defaultApp.authz.setUserPermissions(userA.id, [
        'function:mod-audit-fn:invoke',
        'flow:mod-approval-flow:execute',
      ]);

      // Provision Function governed by centralized _access_policies
      await app.functions.createFunction({
        name: 'mod-audit-fn',
        code: `export default async function(core, ctx) { return { status: 200, body: { auth: ctx.request.auth } }; }`,
        enabled: true,
        methods: ['POST'],
        timeoutMs: 1000,
        memoryLimitMb: 32,
        allowedDomains: [],
        elevated: false,
        env: {},
      });
      await app.defaultApp.authz.setResourceAccess('function', 'mod-audit-fn', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['invoke'] }],
      });

      const scopedFnKey = await app.apiKeys.createKey({
        name: 'Audit Fn Key',
        role: 'service',
        scopes: ['function:mod-audit-fn:invoke'],
      });
      const wrongKey = await app.apiKeys.createKey({
        name: 'Unrelated Key',
        role: 'service',
        scopes: ['collection:orders:list'],
      });

      // Function checks: anon (403), regular user (403), moderator (200), scoped key (200), wrong key (403)
      const fnAnon = await fetch(`${serverUrl}/api/functions/mod-audit-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect([401, 403]).toContain(fnAnon.status);

      const fnReg = await fetch(`${serverUrl}/api/functions/mod-audit-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${regToken}` },
        body: JSON.stringify({}),
      });
      expect(fnReg.status).toBe(403);

      const fnMod = await fetch(`${serverUrl}/api/functions/mod-audit-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${modToken}` },
        body: JSON.stringify({}),
      });
      expect(fnMod.status).toBe(200);
      const fnModBody = await fnMod.json();
      expect(fnModBody.auth.id).toBe(userA.id);
      expect(fnModBody.auth.email).toBe('mod@example.com');
      expect(fnModBody.auth.scopes).toEqual(expect.arrayContaining(['function:mod-audit-fn:invoke']));
      expect(fnModBody.auth.tokenKey).toBeUndefined();

      const fnKeyAllowed = await fetch(`${serverUrl}/api/functions/mod-audit-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${scopedFnKey.secretKey}` },
        body: JSON.stringify({}),
      });
      expect(fnKeyAllowed.status).toBe(200);

      const fnKeyDenied = await fetch(`${serverUrl}/api/functions/mod-audit-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${wrongKey.secretKey}` },
        body: JSON.stringify({}),
      });
      expect(fnKeyDenied.status).toBe(403);

      // Provision HTTP Flow governed by centralized _access_policies
      await app.flows.createFlow({
        name: 'mod-approval-flow',
        enabled: true,
        triggerType: 'http',
        definition: {
          startAt: 'ApproveStep',
          states: {
            ApproveStep: { type: 'Pass', result: { approved: true }, end: true },
          },
        },
      });
      await app.defaultApp.authz.setResourceAccess('flow', 'mod-approval-flow', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['execute'] }],
      });

      const scopedFlowKey = await app.apiKeys.createKey({
        name: 'Flow Key',
        role: 'service',
        scopes: ['flow:mod-approval-flow:execute'],
      });

      const anotherScopedFlowKey = await app.apiKeys.createKey({
        name: 'Another Flow Key',
        role: 'service',
        scopes: ['flow:mod-approval-flow:execute'],
      });

      // Flow checks: anon (403), regular user (403), moderator (202 + poll 200), wrong user poll (403), scoped key (202 + poll 200), wrong key (403)
      const flowAnon = await fetch(`${serverUrl}/api/flows/mod-approval-flow/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: 1 }),
      });
      expect([401, 403]).toContain(flowAnon.status);

      const flowReg = await fetch(`${serverUrl}/api/flows/mod-approval-flow/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${regToken}` },
        body: JSON.stringify({ orderId: 1 }),
      });
      expect(flowReg.status).toBe(403);

      const flowMod = await fetch(`${serverUrl}/api/flows/mod-approval-flow/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${modToken}` },
        body: JSON.stringify({ orderId: 1 }),
      });
      expect(flowMod.status).toBe(202);
      const modExec = await flowMod.json();
      expect(modExec.executionId).toBeDefined();

      // Moderator can poll their own execution
      const pollOwner = await fetch(`${serverUrl}/api/flows/executions/${modExec.executionId}`, {
        headers: { Authorization: `Bearer ${modToken}` },
      });
      expect(pollOwner.status).toBe(200);

      // Different user cannot poll Moderator's execution
      const pollOther = await fetch(`${serverUrl}/api/flows/executions/${modExec.executionId}`, {
        headers: { Authorization: `Bearer ${regToken}` },
      });
      expect(pollOther.status).toBe(403);

      // Scoped flow API key can execute & poll
      const flowKeyRes = await fetch(`${serverUrl}/api/flows/mod-approval-flow/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${scopedFlowKey.secretKey}` },
        body: JSON.stringify({ orderId: 2 }),
      });
      expect(flowKeyRes.status).toBe(202);
      const keyExec = await flowKeyRes.json();

      const pollKey = await fetch(`${serverUrl}/api/flows/executions/${keyExec.executionId}`, {
        headers: { Authorization: `ApiKey ${scopedFlowKey.secretKey}` },
      });
      expect(pollKey.status).toBe(200);

      // Another scoped key (with same flow scope) CANNOT poll this execution (actor isolation)
      const pollAnotherKey = await fetch(`${serverUrl}/api/flows/executions/${keyExec.executionId}`, {
        headers: { Authorization: `ApiKey ${anotherScopedFlowKey.secretKey}` },
      });
      expect(pollAnotherKey.status).toBe(403);

      // Scoped key CANNOT poll an execution created by a different actor (Moderator)
      const pollModExecByKey = await fetch(`${serverUrl}/api/flows/executions/${modExec.executionId}`, {
        headers: { Authorization: `ApiKey ${scopedFlowKey.secretKey}` },
      });
      expect(pollModExecByKey.status).toBe(403);

      // Moderator CANNOT poll an execution created by an API key
      const pollKeyExecByMod = await fetch(`${serverUrl}/api/flows/executions/${keyExec.executionId}`, {
        headers: { Authorization: `Bearer ${modToken}` },
      });
      expect(pollKeyExecByMod.status).toBe(403);

      const flowKeyDenied = await fetch(`${serverUrl}/api/flows/mod-approval-flow/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${wrongKey.secretKey}` },
        body: JSON.stringify({ orderId: 3 }),
      });
      expect(flowKeyDenied.status).toBe(403);

      // Service boundary enforcement on app.flows.executeFlow()
      // 1. Direct invocation without actor on protected HTTP flow fails
      await expect(
        app.flows.executeFlow('mod-approval-flow', { orderId: 4 })
      ).rejects.toThrow(/Access denied|no policy grants/i);

      // 2. Direct invocation with non-moderator actor or untrusted scalar role fails (B3)
      await expect(
        app.flows.executeFlow('mod-approval-flow', { orderId: 4 }, { id: 'u_user', role: 'user' })
      ).rejects.toThrow(/Access denied|no policy grants/i);
      await expect(
        app.flows.executeFlow('mod-approval-flow', { orderId: 4 }, { id: 'u_spoof', role: 'moderator' })
      ).rejects.toThrow(/Access denied|no policy grants/i);

      // 3. Direct invocation with authorized actor carrying canonical scope succeeds
      const directModExec = await app.flows.executeFlow(
        'mod-approval-flow',
        { orderId: 4 },
        { id: 'u_mod', scopes: ['flow:mod-approval-flow:execute'] },
        { wait: true }
      );
      expect(directModExec.status).toBe('succeeded');

      // 4. Explicit trusted internal execution (e.g. event triggers) succeeds without external actor
      const directTrustedExec = await app.flows.executeFlow(
        'mod-approval-flow',
        { orderId: 5 },
        undefined,
        { wait: true, trusted: true }
      );
      expect(directTrustedExec.status).toBe('succeeded');
    });
  });

  describe('3. Per-Queue API Key Scopes (queues:<name>:send)', () => {
    it('restricts REST queue ingestion and core.sdk.queue.send() to the authorized target queue only', async () => {
      await app.queue.upsertQueue({ name: 'email-jobs' });
      await app.queue.upsertQueue({ name: 'payout-jobs' });

      await app.functions.createFunction({
        name: 'queue-proxy-fn',
        code: `
          export default async function(core, ctx) {
            const targetQueue = ctx.request.body.targetQueue;
            const job = await core.sdk.queue(targetQueue).send({ task: 'ping' });
            return { status: 200, body: { jobId: job.id } };
          }
        `,
        enabled: true,
        methods: ['POST'],
        timeoutMs: 1000,
        memoryLimitMb: 32,
        allowedDomains: [],
        elevated: false,
        env: {},
      });
      await app.defaultApp.authz.setResourceAccess('function', 'queue-proxy-fn', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['invoke'] }],
      });
      await app.defaultApp.authz.setResourceAccess('queue', 'email-jobs', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['send'] }],
      });

      const emailWorkerKey = await app.apiKeys.createKey({
        name: 'Email Queue Key',
        role: 'service',
        scopes: ['queue:email-jobs:send', 'function:queue-proxy-fn:invoke'],
      });

      // REST enqueue: email-jobs succeeds (201), payout-jobs is rejected (403)
      const emailRest = await fetch(`${serverUrl}/api/queues/email-jobs/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${emailWorkerKey.secretKey}` },
        body: JSON.stringify({ payload: { to: 'user@example.com' } }),
      });
      expect(emailRest.status).toBe(201);

      const payoutRest = await fetch(`${serverUrl}/api/queues/payout-jobs/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${emailWorkerKey.secretKey}` },
        body: JSON.stringify({ payload: { amount: 5000 } }),
      });
      expect(payoutRest.status).toBe(403);

      // Inside non-elevated function: email-jobs succeeds (200), payout-jobs fails (403 / 500 error)
      const fnAllowed = await fetch(`${serverUrl}/api/functions/queue-proxy-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${emailWorkerKey.secretKey}` },
        body: JSON.stringify({ targetQueue: 'email-jobs' }),
      });
      expect(fnAllowed.status).toBe(200);
      const fnAllowedBody = await fnAllowed.json();
      expect(fnAllowedBody.jobId).toBeDefined();

      const fnDenied = await fetch(`${serverUrl}/api/functions/queue-proxy-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${emailWorkerKey.secretKey}` },
        body: JSON.stringify({ targetQueue: 'payout-jobs' }),
      });
      expect([403, 500]).toContain(fnDenied.status);
      const fnDeniedBody = await fnDenied.json();
      expect(fnDeniedBody.message).toMatch(/Access denied|no policy grants|missing required scope/i);
    });

    it('enforces that claiming queue messages requires read policy and rejects send-only keys', async () => {
      await app.functions.createFunction({
        name: 'queue-claim-fn',
        code: `
          export default async function(core, ctx) {
            const queueName = ctx.request.body.queueName;
            const messages = await core.sdk.queue(queueName).claim();
            return { status: 200, body: { count: messages.length } };
          }
        `,
        enabled: true,
        methods: ['POST'],
        timeoutMs: 1000,
        memoryLimitMb: 32,
        allowedDomains: [],
        elevated: false,
        env: {},
      });
      await app.defaultApp.authz.setResourceAccess('function', 'queue-claim-fn', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['invoke'] }],
      });
      await app.defaultApp.authz.setResourceAccess('queue', 'email-jobs', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['read'] }],
      });

      const sendOnlyKey = await app.apiKeys.createKey({
        name: 'Send Only Key',
        role: 'service',
        scopes: ['queue:email-jobs:send', 'function:queue-claim-fn:invoke'],
      });

      const readKey = await app.apiKeys.createKey({
        name: 'Read Key',
        role: 'service',
        scopes: ['queue:email-jobs:read', 'function:queue-claim-fn:invoke'],
      });

      // send-only key attempting to claim should fail
      const claimDenied = await fetch(`${serverUrl}/api/functions/queue-claim-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${sendOnlyKey.secretKey}` },
        body: JSON.stringify({ queueName: 'email-jobs' }),
      });
      expect([403, 500]).toContain(claimDenied.status);
      const claimDeniedBody = await claimDenied.json();
      expect(claimDeniedBody.message).toMatch(/Access denied|no policy grants|missing required scope/i);

      // read key attempting to claim should succeed
      const claimAllowed = await fetch(`${serverUrl}/api/functions/queue-claim-fn/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `ApiKey ${readKey.secretKey}` },
        body: JSON.stringify({ queueName: 'email-jobs' }),
      });
      expect(claimAllowed.status).toBe(200);
      const claimAllowedBody = await claimAllowed.json();
      expect(claimAllowedBody.count).toBeDefined();
    });
  });

  describe('4. Admin UI JSDOM Verification (API Keys Manager, Secure Defaults, Custom Rules & Protected Fields)', () => {
    it('renders #nav-api-keys, 4-subsystem scope matrix, admin UI defaults, standalone rule editor, and role preset', async () => {
      const bundledHtmlPath = path.resolve('dist/gateway/admin/ui/index.html');
      const html = fs.readFileSync(bundledHtmlPath, 'utf8');

      const dom = new JSDOM(html, {
        runScripts: 'dangerously',
        url: 'http://localhost:8090/_/',
        beforeParse(window: any) {
          window.setInterval = vi.fn().mockReturnValue(1);
          window.clearInterval = vi.fn();
          window.fetch = vi.fn().mockImplementation(async () => ({
            ok: true,
            json: async () => ({ hasAdmins: true }),
          }));
        },
      });
      const win = dom.window as any;
      const doc = win.document;

      try {
        win.api = vi.fn().mockImplementation(async (endpoint: string) => {
          if (endpoint === '/api/api-keys') return [];
          if (endpoint === '/api/functions') return [{ id: 'fn_1', name: 'my-fn' }];
          if (endpoint === '/api/flows') return [{ id: 'fl_1', name: 'my-flow', triggerType: 'http' }];
          if (endpoint === '/api/queues') return [{ name: 'email-jobs', isSystem: false }];
          return [];
        });
        win.state.collections = [
          { id: 'c_customers', name: 'customers', type: 'base', system: false, schema: [{ id: 'f1', name: 'name', type: 'text' }] },
          { id: 'c_orders', name: 'orders', type: 'base', system: false, schema: [{ id: 'f2', name: 'title', type: 'text' }] },
        ];

        // 1. Sidebar link & navigation to Authentication -> API Keys tab
        const navAuth = doc.getElementById('nav-auth');
        expect(navAuth).not.toBeNull();
        await win.selectNav('api-keys', false);
        expect(doc.getElementById('page-view-auth')?.style.display).toBe('block');
        expect(doc.getElementById('auth-tab-api-keys')?.classList.contains('active')).toBe(true);

        // 2. Open API Key Drawer & check Dropdown-Driven Canonical Scope Picker across subsystems
        await win.openApiKeyDrawer();
        const drawerText = doc.getElementById('drawer-root')?.textContent || '';
        expect(drawerText).toContain('Scoped Permissions (Canonical)');
        const typeSelect = doc.getElementById('apikey-perm-type') as HTMLSelectElement;
        expect(typeSelect).not.toBeNull();
        expect(typeSelect.textContent).toContain('Collection (2)');
        expect(typeSelect.textContent).toContain('Function (1)');
        expect(typeSelect.textContent).toContain('Flow (1)');
        expect(typeSelect.textContent).toContain('Queue (1)');

        // 2a. Canonical scope values & per-collection wildcard (*) mutual exclusion
        const getScopeCb = (val: string) =>
          doc.querySelector(`input.apikey-scope-cb[value="${val}"]`) as HTMLInputElement;

        expect(getScopeCb('collection:customers:list')).not.toBeNull();
        expect(getScopeCb('collection:customers:*')).not.toBeNull();

        // Checking collection '*' disables specific actions on that collection only
        win.toggleApiKeyPickerScope('collection:customers:*', true, true);
        expect(getScopeCb('collection:customers:list').disabled).toBe(true);
        expect(getScopeCb('collection:customers:create').disabled).toBe(true);

        win.toggleApiKeyPickerScope('collection:customers:*', false, true);
        expect(getScopeCb('collection:customers:list').disabled).toBe(false);
        expect(getScopeCb('collection:customers:create').disabled).toBe(false);

        // Checking specific action disables '*' for that collection
        win.toggleApiKeyPickerScope('collection:customers:list', true, false);
        expect(getScopeCb('collection:customers:*').disabled).toBe(true);
        win.toggleApiKeyPickerScope('collection:customers:list', false, false);
        expect(getScopeCb('collection:customers:*').disabled).toBe(false);

        // Canonical scopes on Functions, Flows, and Queues via Resource Type selector
        win.onApiKeyPermTypeChange('function');
        expect(getScopeCb('function:my-fn:invoke')).not.toBeNull();

        win.onApiKeyPermTypeChange('flow');
        expect(getScopeCb('flow:my-flow:execute')).not.toBeNull();

        win.onApiKeyPermTypeChange('queue');
        expect(doc.getElementById('drawer-root')?.textContent || '').toContain('email-jobs');
        expect(getScopeCb('queue:email-jobs:send')).not.toBeNull();
        expect(getScopeCb('queue:email-jobs:read')).not.toBeNull();
        expect(getScopeCb('queue:email-jobs:delete')).not.toBeNull();
        win.closeApiKeyDrawer();

        // 2b. Initial drawer sync when editing an existing key with canonical scopes
        win.apiKeysState.keys = [
          { id: 'k_existing', name: 'Order Writer', role: 'service', scopes: ['collection:orders:update', 'function:my-fn:invoke'] },
        ];
        await win.openApiKeyDrawer('k_existing');
        expect(win.apiKeysState.scopePicker.selectedScopes.has('collection:orders:update')).toBe(true);
        expect(win.apiKeysState.scopePicker.selectedScopes.has('function:my-fn:invoke')).toBe(true);
        win.onApiKeyPermResourceChange('orders');
        expect(getScopeCb('collection:orders:update').checked).toBe(true);
        expect(getScopeCb('collection:orders:*').disabled).toBe(true);
        win.onApiKeyPermTypeChange('function');
        expect(getScopeCb('function:my-fn:invoke').checked).toBe(true);
        win.closeApiKeyDrawer();

        // 2c. API Key Permissions Tester Modal
        win.renderApiKeysView();
        const testBtn = doc.querySelector('button[data-action="test"][data-key-id="k_existing"]') as HTMLButtonElement;
        expect(testBtn).not.toBeNull();
        await win.openApiKeyTesterModal('k_existing');
        expect(doc.getElementById('apikey-tester-title')?.textContent).toContain('API Key Permissions Tester');
        expect(doc.getElementById('tester-subsystem-select')).not.toBeNull();
        expect(doc.getElementById('btn-run-api-key-test')).not.toBeNull();

        // Switch to Queues in tester
        win.handleTesterSubsystemChange('queue', 'k_existing');
        const actSelect = doc.getElementById('tester-action-select') as HTMLSelectElement;
        expect(actSelect.textContent).toContain('send');
        expect(actSelect.textContent).toContain('claim');

        // Mock simulation response and trigger simulation
        win.api = vi.fn().mockImplementation(async (endpoint: string, opts?: any) => {
          if (endpoint.includes('/simulate')) {
            return {
              allowed: true,
              status: 200,
              reason: "Granted by scope 'queue:email-jobs:send'",
              matchedScope: 'queue:email-jobs:send',
              curlExample: 'curl -X POST "/api/queues/email-jobs/messages"',
            };
          }
          return [];
        });
        await win.runApiKeySimulation('k_existing');
        expect(doc.getElementById('api-key-tester-result')?.textContent).toContain('ACCESS GRANTED');
        expect(doc.getElementById('api-key-tester-result')?.textContent).toContain('queue:email-jobs:send');
        win.closeApiKeyTesterModal();

        // 3. New Function UI removes scattered authPolicy dropdown and points to central Policies
        await win.openCreateFunctionModal();
        expect(doc.getElementById('fn-editor-auth')).toBeNull();
        win.closeFunctionEditor(false);

        // 4. New HTTP Flow modal removes scattered authPolicy dropdown
        win.openCreateFlowModal();
        expect(doc.getElementById('new-flow-auth-policy')).toBeNull();
        win.closeFlowModal();

        // 5. Schema UI renders Protected (adminOnly) checkbox and _users relation target on base collections
        win.state.activeCollection = JSON.parse(JSON.stringify(win.state.collections[0]));
        win.renderSchemaView();
        expect(doc.querySelectorAll('.field-admin-only-cb').length).toBeGreaterThan(0);

        win.addFieldToSchema();
        const newIdx = win.state.activeCollection.schema.length - 1;
        win.updateField(newIdx, 'type', 'relation');
        const relSelect = doc.querySelector('.field-relation-select') as HTMLSelectElement;
        expect(relSelect).not.toBeNull();
        expect(relSelect.innerHTML).toContain('value="_users"');
      } finally {
        dom.window.close();
      }
    });
  });

  describe('5. Client SDK (client.apiKeys), CLI (nodestack api-keys) & Server Scope Normalization', () => {
    it('supports full API key lifecycle + server-side scope normalization via NodeStackClient SDK', async () => {
      await app.schema.createCollection({
        name: 'orders',
        type: 'base',
        rlsEnabled: true,
        schema: [{ name: 'title', type: 'text', required: true }],
      });
      await app.defaultApp.authz.setResourceAccess('collection', 'orders', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['list', 'view'], rowScope: 'all' }],
      });

      const adminClient = new NodeStackClient(serverUrl, {
        authStore: new MemoryAuthStore(),
      });
      await adminClient.admins.authWithPassword('admin@nodestack.local', 'AdminSecretPass123!');

      // Create key with canonical scopes (trimmed & deduplicated)
      const created = await adminClient.apiKeys.create({
        name: 'SDK Worker',
        role: 'service',
        scopes: [
          'collection:orders:list',
          'collection:orders:list',
          'function:mod-audit-fn:invoke',
          'queue:email-jobs:send',
          'queue:email-jobs:read',
        ],
      });

      expect(created.secretKey.startsWith('nsk_')).toBe(true);
      expect(created.apiKey.scopes).toEqual([
        'collection:orders:list',
        'function:mod-audit-fn:invoke',
        'queue:email-jobs:send',
        'queue:email-jobs:read',
      ]);

      const listed = await adminClient.apiKeys.getList();
      expect(listed.some((k) => k.id === created.apiKey.id)).toBe(true);

      const fetched = await adminClient.apiKeys.getOne(created.apiKey.id);
      expect(fetched.name).toBe('SDK Worker');

      // Rotate key secret
      const rotated = await adminClient.apiKeys.rotate(created.apiKey.id);
      expect(rotated.secretKey.startsWith('nsk_')).toBe(true);
      expect(rotated.secretKey).not.toBe(created.secretKey);

      // Revoke and verify access is denied, then restore and verify access resumes
      const revoked = await adminClient.apiKeys.revoke(created.apiKey.id);
      expect(revoked.status).toBe('revoked');

      const keyClient = new NodeStackClient(serverUrl, { apiKey: rotated.secretKey });
      let rejectedStatus = 0;
      try {
        await keyClient.collection('orders').getList();
      } catch (err: any) {
        rejectedStatus = err?.status || 0;
      }
      expect([401, 403]).toContain(rejectedStatus);

      const restored = await adminClient.apiKeys.restore(created.apiKey.id);
      expect(restored.status).toBe('active');
      const ordersRes = await keyClient.collection('orders').getList();
      expect(Array.isArray(ordersRes.items)).toBe(true);

      // Update scopes -> deduplicates cleanly
      const updated = await adminClient.apiKeys.update(created.apiKey.id, {
        scopes: ['flow:execute', 'flow:execute', 'flow:mod-approval-flow'],
      });
      expect(updated.scopes).toEqual(['flow:execute', 'flow:mod-approval-flow']);

      // Delete
      const deleted = await adminClient.apiKeys.delete(created.apiKey.id);
      expect(deleted).toBe(true);
      const afterDelete = await adminClient.apiKeys.getList();
      expect(afterDelete.some((k) => k.id === created.apiKey.id)).toBe(false);
    });

    it('manages API keys end-to-end via CLI (nodestack api-keys list/create/rotate/revoke/restore/delete)', async () => {
      const cliDir = path.resolve('./.test_rbac_cli_apikeys_data');
      if (fs.existsSync(cliDir)) {
        fs.rmSync(cliDir, { recursive: true, force: true });
      }

      const captureLogs = async (fn: () => Promise<void>): Promise<string> => {
        const logs: string[] = [];
        const origLog = console.log;
        console.log = (...args: any[]) => logs.push(args.join(' '));
        try {
          await fn();
        } finally {
          console.log = origLog;
        }
        return logs.join('\n').trim();
      };

      try {
        // 1. Create with --scopes including redundant collection write
        const createOut = await captureLogs(async () => {
          await runCli([
            'node',
            'nodestack',
            'api-keys',
            'create',
            'CLI Pipeline Key',
            '--scopes',
            '*:write,orders:write,queue:jobs:send',
            '-d',
            cliDir,
            '--json',
          ]);
        });
        const created = JSON.parse(createOut);
        expect(created.secretKey.startsWith('nsk_')).toBe(true);
        expect(created.apiKey.name).toBe('CLI Pipeline Key');
        expect(created.apiKey.scopes).toEqual(['*:write', 'orders:write', 'queue:jobs:send']);

        const keyId = created.apiKey.id;

        // 2. List
        const listOut = await captureLogs(async () => {
          await runCli(['node', 'nodestack', 'api-keys', 'list', '-d', cliDir, '--json']);
        });
        const list = JSON.parse(listOut);
        expect(list).toHaveLength(1);
        expect(list[0].id).toBe(keyId);
        expect(list[0].secretKey).toBeUndefined();
        expect(list[0].secretHash).toBeUndefined();

        // 3. Rotate
        const rotateOut = await captureLogs(async () => {
          await runCli(['node', 'nodestack', 'api-keys', 'rotate', keyId, '-d', cliDir, '--json']);
        });
        const rotated = JSON.parse(rotateOut);
        expect(rotated.secretKey.startsWith('nsk_')).toBe(true);
        expect(rotated.secretKey).not.toBe(created.secretKey);

        // 4. Revoke
        const revokeOut = await captureLogs(async () => {
          await runCli(['node', 'nodestack', 'api-keys', 'revoke', keyId, '-d', cliDir, '--json']);
        });
        expect(JSON.parse(revokeOut).status).toBe('revoked');

        // 5. Restore
        const restoreOut = await captureLogs(async () => {
          await runCli(['node', 'nodestack', 'api-keys', 'restore', keyId, '-d', cliDir, '--json']);
        });
        expect(JSON.parse(restoreOut).status).toBe('active');

        // 6. Delete
        const deleteOut = await captureLogs(async () => {
          await runCli(['node', 'nodestack', 'api-keys', 'delete', keyId, '-d', cliDir, '--json']);
        });
        expect(JSON.parse(deleteOut)).toEqual({ id: keyId, deleted: true });

        const listAfterOut = await captureLogs(async () => {
          await runCli(['node', 'nodestack', 'api-keys', 'list', '-d', cliDir, '--json']);
        });
        expect(JSON.parse(listAfterOut)).toEqual([]);
      } finally {
        if (fs.existsSync(cliDir)) {
          fs.rmSync(cliDir, { recursive: true, force: true });
        }
      }
    });
  });

  describe('6. Policy Engine Dry-Run API Key Simulation Endpoint (/api/api-keys/:id/simulate)', () => {
    it('accurately evaluates permissions across Collections, Functions, Flows, and Queues with IP checks', async () => {
      await app.schema.createCollection({
        name: 'orders',
        type: 'base',
        rlsEnabled: true,
        schema: [{ name: 'title', type: 'text', required: true }],
      });
      await app.defaultApp.authz.setResourceAccess('collection', 'orders', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['list', 'view'], rowScope: 'all' }],
      });
      await app.defaultApp.authz.setResourceAccess('function', 'queue-proxy-fn', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['invoke'] }],
      });
      await app.defaultApp.authz.setResourceAccess('flow', 'mod-approval-flow', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['execute'] }],
      });
      await app.defaultApp.authz.setResourceAccess('queue', 'email-jobs', {
        enabled: true,
        rules: [{ subject: 'permissioned', actions: ['send'] }],
      });

      // 1. Create a scoped service key with canonical scopes
      const createdKey = await app.apiKeys.createKey({
        name: 'Multi-Role Worker',
        role: 'service',
        scopes: [
          'collection:orders:list',
          'collection:orders:view',
          'function:queue-proxy-fn:invoke',
          'flow:mod-approval-flow:execute',
          'queue:email-jobs:send',
        ],
        allowedIps: ['127.0.0.1', '10.0.0.0/24'],
      });
      const key = createdKey.apiKey;

      // Simulation requires Admin token
      const simulateCall = async (body: any) => {
        const res = await fetch(`${serverUrl}/api/api-keys/${key.id}/simulate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
      };

      // 2. Collections: orders:list succeeds, orders:create is denied
      const colAllowed = await simulateCall({ subsystem: 'collection', resource: 'orders', action: 'list' });
      expect(colAllowed.status).toBe(200);
      expect(colAllowed.body.allowed).toBe(true);
      expect(colAllowed.body.matchedScope).toBe('collection:orders:list');
      expect(colAllowed.body.curlExample).toContain('GET "/api/collections/orders/records"');

      const colDenied = await simulateCall({ subsystem: 'collection', resource: 'orders', action: 'create' });
      expect(colDenied.status).toBe(200);
      expect(colDenied.body.allowed).toBe(false);
      expect(colDenied.body.status).toBe(403);
      expect(colDenied.body.reason).toMatch(/Access denied|no policy grants/i);

      // 3. Functions: queue-proxy-fn succeeds, unknown-fn is denied
      const fnAllowed = await simulateCall({ subsystem: 'function', resource: 'queue-proxy-fn', action: 'invoke' });
      expect(fnAllowed.body.allowed).toBe(true);
      expect(fnAllowed.body.matchedScope).toBe('function:queue-proxy-fn:invoke');

      const fnDenied = await simulateCall({ subsystem: 'function', resource: 'unknown-fn', action: 'invoke' });
      expect(fnDenied.body.allowed).toBe(false);

      // 4. Flows: mod-approval-flow succeeds, unknown-flow is denied
      const flowAllowed = await simulateCall({ subsystem: 'flow', resource: 'mod-approval-flow', action: 'execute' });
      expect(flowAllowed.body.allowed).toBe(true);
      expect(flowAllowed.body.matchedScope).toBe('flow:mod-approval-flow:execute');

      const flowDenied = await simulateCall({ subsystem: 'flow', resource: 'other-flow', action: 'execute' });
      expect(flowDenied.body.allowed).toBe(false);

      // 5. Queues: send succeeds, read/claim is denied
      const queueSend = await simulateCall({ subsystem: 'queue', resource: 'email-jobs', action: 'send' });
      expect(queueSend.body.allowed).toBe(true);
      expect(queueSend.body.matchedScope).toBe('queue:email-jobs:send');

      const queueRead = await simulateCall({ subsystem: 'queue', resource: 'email-jobs', action: 'read' });
      expect(queueRead.body.allowed).toBe(false);
      expect(queueRead.body.reason).toMatch(/Access denied|no policy grants/i);

      // 6. IP Allowlist checks
      const ipAllowed = await simulateCall({
        subsystem: 'queue',
        resource: 'email-jobs',
        action: 'send',
        clientIp: '127.0.0.1',
      });
      expect(ipAllowed.body.allowed).toBe(true);
      expect(ipAllowed.body.ipCheck.enforced).toBe(true);
      expect(ipAllowed.body.ipCheck.allowed).toBe(true);

      const ipDenied = await simulateCall({
        subsystem: 'queue',
        resource: 'email-jobs',
        action: 'send',
        clientIp: '198.51.100.25',
      });
      expect(ipDenied.body.allowed).toBe(false);
      expect(ipDenied.body.reason).toContain('not in allowed IP list');
      expect(ipDenied.body.ipCheck.allowed).toBe(false);

      // 7. Revocation checks
      await app.apiKeys.updateKey(key.id, { status: 'revoked' });
      const revokedCheck = await simulateCall({ subsystem: 'collection', resource: 'orders', action: 'list' });
      expect(revokedCheck.body.allowed).toBe(false);
      expect(revokedCheck.body.reason).toContain('API key is revoked');
    });
  });
});
