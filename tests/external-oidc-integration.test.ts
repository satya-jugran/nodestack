import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import { createHash } from 'node:crypto';
import { NodeStack } from '../src/NodeStack';
import { loadJose } from '../src/auth/ExternalOidcVerifier';

describe('External OIDC / JWKS End-to-End Integration', () => {
  const testDir = path.resolve(__dirname, '../.tmp_test_external_oidc_e2e');
  let app: NodeStack;
  let superAdminToken = '';
  let idpServer: http.Server;
  let idpBaseUrl = '';

  let primaryKeyPair: any;
  let rotatedKeyPair: any;
  let activeKids: any[] = [];
  let activeIntrospectSet = new Set<string>(['jti_member_1', 'jti_manager_1', 'jti_admin_1', 'jti_sse_1', 'jti_sse_2']);

  beforeAll(async () => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }

    const jose = await loadJose();
    primaryKeyPair = await jose.generateKeyPair('ML-DSA-65');
    rotatedKeyPair = await jose.generateKeyPair('ML-DSA-65');

    const jwk1Raw = await jose.exportJWK(primaryKeyPair.publicKey);
    const jwk2Raw = await jose.exportJWK(rotatedKeyPair.publicKey);
    const jwk1 = { kty: 'AKP', use: 'sig', alg: 'ML-DSA-65', kid: 'pq_1', pub: (jwk1Raw as any).pub };
    const jwk2 = { kty: 'AKP', use: 'sig', alg: 'ML-DSA-65', kid: 'pq_2', pub: (jwk2Raw as any).pub };
    activeKids = [jwk1];

    idpServer = http.createServer(async (req, res) => {
      const url = (req.url || '').split('?')[0];
      if (url === '/proj_1/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: `${idpBaseUrl}/proj_1`,
            jwks_uri: `${idpBaseUrl}/proj_1/.well-known/jwks.json`,
          })
        );
        return;
      }
      if (url === '/proj_1/.well-known/jwks.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: activeKids }));
        return;
      }
      if (url === '/proj_1/oauth/introspect' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(body);
        const token = params.get('token') || '';
        try {
          const decoded = jose.decodeJwt(token);
          const isActive = Boolean(decoded.jti && activeIntrospectSet.has(String(decoded.jti)));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ active: isActive }));
        } catch {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ active: false }));
        }
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => {
      idpServer.listen(0, '127.0.0.1', () => {
        const addr = idpServer.address() as any;
        idpBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    app = new NodeStack({
      dataDir: testDir,
      port: 0,
      dev: true,
    });
    await app.auth.createAdmin('super@nodestack.local', 'SuperAdminSecret123!');
    const adminLogin = await app.auth.authenticateAdmin('super@nodestack.local', 'SuperAdminSecret123!');
    superAdminToken = adminLogin.token;
  });

  afterAll(async () => {
    if (app) {
      await app.stop();
    }
    if (idpServer) {
      await new Promise<void>((resolve) => idpServer.close(() => resolve()));
    }
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {}
    }
  });

  async function mintIdpToken(
    claims: Record<string, any>,
    options: { keyPair?: any; kid?: string; audience?: string; expiresIn?: string | number; jti?: string } = {}
  ): Promise<string> {
    const jose = await loadJose();
    const kp = options.keyPair || primaryKeyPair;
    const kid = options.kid || 'pq_1';
    const jwt = new jose.SignJWT(claims)
      .setProtectedHeader({ alg: 'ML-DSA-65', typ: 'at+jwt', kid })
      .setIssuer(`${idpBaseUrl}/proj_1`)
      .setAudience(options.audience || 'urn:witsflow:app:tenant-a')
      .setIssuedAt()
      .setExpirationTime(options.expiresIn ?? '5m');
    if (options.jti) {
      jwt.setJti(options.jti);
    }
    return await jwt.sign(kp.privateKey);
  }

  it('creates external_oidc and local apps, redacts/preserves secrets on PATCH, and enforces discovery/lockouts', async () => {
    // Create Tenant A (external_oidc)
    const createRes = await app.server.inject({
      method: 'POST',
      url: '/api/apps',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: {
        name: 'Tenant A',
        slug: 'tenant-a',
        authMode: 'external_oidc',
        authConfig: {
          allowSuperAdminBypass: true,
          oidc: {
            issuer: `${idpBaseUrl}/proj_1`,
            audience: 'urn:witsflow:app:tenant-a',
            adminScopes: ['app:admin'],
            profileCollection: 'profiles',
            introspection: {
              enabled: true,
              endpoint: `${idpBaseUrl}/proj_1/oauth/introspect`,
              clientId: 'ns_tenant_a',
              clientSecret: 'very-secret-value',
              cacheTtlSec: 0,
            },
          },
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdApp = JSON.parse(createRes.body);
    expect(createdApp.authMode).toBe('external_oidc');
    expect(createdApp.authConfig.oidc.introspection.clientSecret).toBe('[REDACTED]');

    // GET /api/apps/:appId redacts secret
    const getRes = await app.server.inject({
      method: 'GET',
      url: '/api/apps/tenant-a',
      headers: { Authorization: `Bearer ${superAdminToken}` },
    });
    expect(getRes.statusCode).toBe(200);
    expect(JSON.parse(getRes.body).authConfig.oidc.introspection.clientSecret).toBe('[REDACTED]');

    // PATCH with [REDACTED] preserves encrypted plaintext secret internally
    const patchRes = await app.server.inject({
      method: 'PATCH',
      url: '/api/apps/tenant-a',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: {
        description: 'Updated description',
        authConfig: createdApp.authConfig,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(JSON.parse(patchRes.body).authConfig.oidc.introspection.clientSecret).toBe('[REDACTED]');
    const internalScope = await app.apps.getAsync('tenant-a');
    expect(internalScope.app.authConfig?.oidc?.introspection?.clientSecret).toBe('very-secret-value');

    // Public discovery endpoints
    const authConfigRes = await app.server.inject({
      method: 'GET',
      url: '/api/auth/config',
      headers: { 'x-nodestack-app': 'tenant-a' },
    });
    expect(authConfigRes.statusCode).toBe(200);
    const pubCfg = JSON.parse(authConfigRes.body);
    expect(pubCfg.authMode).toBe('external_oidc');
    expect(pubCfg.oidc.issuer).toBe(`${idpBaseUrl}/proj_1`);
    expect(pubCfg.oidc.introspection).toBeUndefined();

    const authMethodsRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections/users/auth-methods',
      headers: { 'x-nodestack-app': 'tenant-a' },
    });
    expect(authMethodsRes.statusCode).toBe(200);
    expect(JSON.parse(authMethodsRes.body).authMode).toBe('external_oidc');

    // Local auth endpoints return 403 EXTERNAL_AUTH_ENFORCED
    for (const reqSpec of [
      { method: 'POST' as const, url: '/api/collections/users/auth-with-password', payload: { identity: 'a@b.c', password: 'Password123!' } },
      { method: 'POST' as const, url: '/api/collections/users/auth-with-oauth2', payload: { provider: 'google', code: 'c', codeVerifier: 'v', state: 's' } },
      { method: 'POST' as const, url: '/api/collections/users/request-verification', payload: { email: 'a@b.c' } },
      { method: 'POST' as const, url: '/api/collections/users/confirm-verification', payload: { token: 't' } },
      { method: 'POST' as const, url: '/api/collections/users/records', payload: { email: 'a@b.c', password: 'Password123!' } },
    ]) {
      const blocked = await app.server.inject({
        ...reqSpec,
        headers: { 'x-nodestack-app': 'tenant-a' },
      });
      expect(blocked.statusCode).toBe(403);
      expect(JSON.parse(blocked.body).code).toBe('EXTERNAL_AUTH_ENFORCED');
    }

    // Create Tenant B (different audience) and Tenant C (local regression)
    const createB = await app.server.inject({
      method: 'POST',
      url: '/api/apps',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: {
        name: 'Tenant B',
        slug: 'tenant-b',
        authMode: 'external_oidc',
        authConfig: {
          allowSuperAdminBypass: false,
          oidc: {
            issuer: `${idpBaseUrl}/proj_1`,
            audience: 'urn:witsflow:app:tenant-b',
          },
        },
      },
    });
    expect(createB.statusCode).toBe(201);

    const createLocal = await app.server.inject({
      method: 'POST',
      url: '/api/apps',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: { name: 'Local App', slug: 'local-app' },
    });
    expect(createLocal.statusCode).toBe(201);
    expect(JSON.parse(createLocal.body).authMode).toBe('local');
  });

  it('enforces RLS (?=), prevents cross-app replay & super-admin escalation, records audit actorId, and allows scoped API keys', async () => {
    const scopeA = await app.apps.getAsync('tenant-a');
    await scopeA.schema.createCollection({
      name: 'projects',
      type: 'base',
      rlsEnabled: true,
      schema: [
        { id: 'f_proj_title', name: 'title', type: 'text', required: true },
        { id: 'f_proj_owner', name: 'owner_id', type: 'text', required: true },
      ],
    });
    await scopeA.authz.createPolicy({
      name: 'Projects Own Access',
      subjectType: 'authenticated',
      resourceType: 'collection',
      resourceName: 'projects',
      actions: ['list', 'view', 'create', 'update', 'delete'],
      rowScope: 'filtered',
      condition: 'owner_id = @request.auth.id',
    });
    await scopeA.authz.createPolicy({
      name: 'Projects Manager All Access',
      subjectType: 'scope',
      subjectValue: 'role:manager',
      resourceType: 'collection',
      resourceName: 'projects',
      actions: ['list', 'view', 'update'],
      rowScope: 'all',
    });
    await scopeA.authz.createPolicy({
      name: 'Tenant A App Admin',
      subjectType: 'scope',
      subjectValue: 'app:admin',
      resourceType: 'app',
      resourceName: '*',
      actions: ['admin'],
    });
    await scopeA.authz.createPolicy({
      name: 'Queue Jobs Reader',
      subjectType: 'scope',
      subjectValue: 'queues:read',
      resourceType: 'queue',
      resourceName: 'jobs',
      actions: ['read'],
    });

    const memberToken = await mintIdpToken(
      { sub: 'sub_member_1', scope: 'projects:read', azp: 'spa_1' },
      { jti: 'jti_member_1' }
    );
    const managerToken = await mintIdpToken(
      {
        sub: 'sub_member_1',
        scope: 'role:manager projects:write',
        azp: 'spa_1',
        act: { sub: 'agent_delegate_7' },
      },
      { jti: 'jti_manager_1' }
    );
    const appAdminToken = await mintIdpToken(
      { sub: 'sub_app_admin', scope: 'app:admin', azp: 'spa_1' },
      { jti: 'jti_admin_1' }
    );

    // Create records as member and another owner (via superAdmin)
    const c1 = await app.server.inject({
      method: 'POST',
      url: '/api/collections/projects/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${memberToken}` },
      payload: { title: 'Member Project', owner_id: 'sub_member_1' },
    });
    expect(c1.statusCode).toBe(201);

    const c2 = await app.server.inject({
      method: 'POST',
      url: '/api/collections/projects/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${superAdminToken}` },
      payload: { title: 'Other Project', owner_id: 'sub_other_99' },
    });
    expect(c2.statusCode).toBe(201);
    const otherProjId = JSON.parse(c2.body).id;

    // Member sees only own record
    const memberList = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${memberToken}` },
    });
    expect(memberList.statusCode).toBe(200);
    expect(JSON.parse(memberList.body).items).toHaveLength(1);

    // Manager (via ?=) sees all records and updates other's record with act.sub audit attribution
    const managerList = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${managerToken}` },
    });
    expect(managerList.statusCode).toBe(200);
    expect(JSON.parse(managerList.body).items).toHaveLength(2);

    const patchOther = await app.server.inject({
      method: 'PATCH',
      url: `/api/collections/projects/records/${otherProjId}`,
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${managerToken}` },
      payload: { title: 'Delegated Update' },
    });
    expect(patchOther.statusCode).toBe(200);

    // Audit log has authId = sub_member_1, actorId = agent_delegate_7, authProvider = external_oidc
    const auditByActor = await app.server.inject({
      method: 'GET',
      url: '/api/audit-logs?actorId=agent_delegate_7',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${superAdminToken}` },
    });
    expect(auditByActor.statusCode).toBe(200);
    const auditBody = JSON.parse(auditByActor.body);
    expect(auditBody.items.length).toBeGreaterThanOrEqual(1);
    expect(auditBody.items[0].authId).toBe('sub_member_1');
    expect(auditBody.items[0].actorId).toBe('agent_delegate_7');
    expect(auditBody.items[0].authProvider).toBe('external_oidc');

    // Audit filter by authId does NOT return only actorId matches
    const auditByAuth = await app.server.inject({
      method: 'GET',
      url: '/api/audit-logs?authId=agent_delegate_7',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${superAdminToken}` },
    });
    expect(JSON.parse(auditByAuth.body).items).toHaveLength(0);

    // Cross-app token replay: Tenant A token rejected on Tenant B
    const replayRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections',
      headers: { 'x-nodestack-app': 'tenant-b', Authorization: `Bearer ${appAdminToken}` },
    });
    expect(replayRes.statusCode).toBe(401);

    // SuperAdmin bypass disabled on Tenant B
    const bypassDenied = await app.server.inject({
      method: 'GET',
      url: '/api/collections',
      headers: { 'x-nodestack-app': 'tenant-b', Authorization: `Bearer ${superAdminToken}` },
    });
    expect(bypassDenied.statusCode).toBe(401);

    // App-level admin from external OIDC can manage Tenant A collections, NEVER host /api/apps
    const tenantColRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${appAdminToken}` },
    });
    expect(tenantColRes.statusCode).toBe(200);

    const escalateRes = await app.server.inject({
      method: 'GET',
      url: '/api/apps',
      headers: { Authorization: `Bearer ${appAdminToken}` },
    });
    // Host default app rejects Tenant A's external token (401) or blocks non-superAdmin (403)
    expect([401, 403]).toContain(escalateRes.statusCode);

    // Tenant-scoped nsk_ API key continues working in external_oidc mode
    const apiKeyRes = await scopeA.apiKeys.createKey({
      name: 'tenant-a-worker',
      role: 'admin',
      scopes: ['*'],
    });
    const keyColRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections',
      headers: { 'x-nodestack-app': 'tenant-a', 'x-api-key': apiKeyRes.secretKey },
    });
    expect(keyColRes.statusCode).toBe(200);

    // Local NodeStack JWT is rejected on external_oidc Tenant A
    const scopeLocal = await app.apps.getAsync('local-app');
    const localUser = await scopeLocal.records.create(
      'users',
      { email: 'local@test.com', password: 'LocalPassword123!' },
      { id: 'adm', email: 'super@nodestack.local', collection: '_admins', tokenKey: 'x', isAdmin: true }
    );
    const localLogin = await scopeLocal.auth.authenticateRecord('users', 'local@test.com', 'LocalPassword123!');
    expect(localUser.id).toBeDefined();
    const localJwtOnExt = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${localLogin.token}` },
    });
    expect(localJwtOnExt.statusCode).toBe(401);

    // Hybrid mode: routes external ML-DSA-65 strictly to externalAuth (no local fallback) and HS256 to local
    await app.server.inject({
      method: 'PATCH',
      url: '/api/apps/tenant-a',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: { authMode: 'hybrid' },
    });
    const hybridExtOk = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${memberToken}` },
    });
    expect(hybridExtOk.statusCode).toBe(200);

    // Switch back to external_oidc for remaining checks
    await app.server.inject({
      method: 'PATCH',
      url: '/api/apps/tenant-a',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: { authMode: 'external_oidc' },
    });

    // External OIDC scope recognized by requireAdminOrScope (e.g. queues:read) without needing isApiKey
    const queueDenied = await app.server.inject({
      method: 'GET',
      url: '/api/queues/jobs/messages',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${memberToken}` },
    });
    expect(queueDenied.statusCode).toBe(403);

    activeIntrospectSet.add('jti_queue_1');
    const queueReaderToken = await mintIdpToken(
      { sub: 'sub_q_1', scope: 'queues:read', azp: 'spa_1' },
      { jti: 'jti_queue_1' }
    );
    const queueAllowed = await app.server.inject({
      method: 'GET',
      url: '/api/queues/jobs/messages',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${queueReaderToken}` },
    });
    // Authorized by queues:read scope -> 200 OK
    expect(queueAllowed.statusCode).toBe(200);
  });

  it('revalidates Realtime SSE clients on external JWT revocation and key rotation', async () => {
    const scopeA = await app.apps.getAsync('tenant-a');
    const sseToken1 = await mintIdpToken(
      { sub: 'sub_sse_1', scope: 'projects:read', azp: 'spa_1' },
      { jti: 'jti_sse_1' }
    );
    const sseToken2 = await mintIdpToken(
      { sub: 'sub_sse_1', scope: 'projects:read', azp: 'spa_1' },
      { jti: 'jti_sse_2' }
    );

    const address = await app.start(0, '127.0.0.1');
    const baseUrl = address.replace(/\/+$/, '');

    // Connect SSE stream
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/realtime?app=tenant-a&token=${encodeURIComponent(sseToken1)}`, {
      signal: controller.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    const dataMatch = text.match(/data: (\{.*\})/);
    expect(dataMatch).toBeTruthy();
    const { clientId } = JSON.parse(dataMatch![1]);

    // Update subscriptions using refreshed token (new jti!) for same sub/issuer/app
    const subRes = await fetch(`${baseUrl}/api/realtime?app=tenant-a`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sseToken2}`,
      },
      body: JSON.stringify({ clientId, subscriptions: ['projects'] }),
    });
    expect(subRes.status).toBe(204);

    // Revoke token in IdP introspection -> next broadcast revokes & closes SSE client
    activeIntrospectSet.delete('jti_sse_1');
    await scopeA.realtime.broadcast('create', 'projects', { id: 'p_x', title: 'X', owner_id: 'sub_sse_1' });
    expect(scopeA.realtime.getConnectedClientsCount()).toBe(0);
    controller.abort();

    // Key rotation in IdP -> NodeStack refreshes JWKS automatically without restart
    const jose = await loadJose();
    const jwk2Raw = await jose.exportJWK(rotatedKeyPair.publicKey);
    activeKids.push({ kty: 'AKP', use: 'sig', alg: 'ML-DSA-65', kid: 'pq_2', pub: (jwk2Raw as any).pub });
    activeIntrospectSet.add('jti_rotated_1');
    const rotatedToken = await mintIdpToken(
      { sub: 'sub_rot_1', scope: 'projects:read', azp: 'spa_1' },
      { keyPair: rotatedKeyPair, kid: 'pq_2', jti: 'jti_rotated_1' }
    );

    const rotRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${rotatedToken}` },
    });
    expect(rotRes.statusCode).toBe(200);
  });

  it('accepts Authorization: DPoP <jwt> with valid ML-DSA-65 proof and rejects missing DPoP header', async () => {
    const jose = await loadJose();
    const dpopPair = await jose.generateKeyPair('ML-DSA-65');
    const dpopJwk = await jose.exportJWK(dpopPair.publicKey);
    const jkt = await jose.calculateJwkThumbprint(dpopJwk, 'sha256');

    activeIntrospectSet.add('jti_dpop_scheme_1');
    const boundToken = await mintIdpToken(
      { sub: 'sub_dpop_1', scope: 'role:manager', cnf: { jkt } },
      { jti: 'jti_dpop_scheme_1' }
    );

    const missingHeaderRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: {
        'x-nodestack-app': 'tenant-a',
        Authorization: `DPoP ${boundToken}`,
      },
    });
    expect(missingHeaderRes.statusCode).toBe(401);
    expect(JSON.parse(missingHeaderRes.body).message).toContain('DPoP proof header');

    const ath = createHash('sha256').update(boundToken, 'utf8').digest('base64url');
    const proof = await new jose.SignJWT({
      htm: 'GET',
      htu: 'http://localhost:80/api/collections/projects/records',
      jti: 'dpop_proof_1',
      ath,
    })
      .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ML-DSA-65', jwk: dpopJwk })
      .setIssuedAt()
      .sign(dpopPair.privateKey);

    const validDpopRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: {
        'x-nodestack-app': 'tenant-a',
        Authorization: `DPoP ${boundToken}`,
        DPoP: proof,
      },
    });
    expect(validDpopRes.statusCode).toBe(200);

    // Blocker 3: DPoP-bound token sent with Authorization: Bearer must be rejected even when requireDpop is false
    const bearerForBound = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: {
        'x-nodestack-app': 'tenant-a',
        Authorization: `Bearer ${boundToken}`,
      },
    });
    expect(bearerForBound.statusCode).toBe(401);

    // Blocker 3 (converse): unbound token with Authorization: DPoP + garbage DPoP header must be rejected
    activeIntrospectSet.add('jti_unbound_bad_dpop');
    const unboundToken = await mintIdpToken(
      { sub: 'sub_unbound_1', scope: 'role:manager' },
      { jti: 'jti_unbound_bad_dpop' }
    );
    const badDpopForUnbound = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: {
        'x-nodestack-app': 'tenant-a',
        Authorization: `DPoP ${unboundToken}`,
        DPoP: 'garbage',
      },
    });
    expect(badDpopForUnbound.statusCode).toBe(401);
  });

  it('allows super-admin bypass on default app, preserves primary OIDC error, allows users list/export, blocks generate-mock, and blocks ::ffff:169.254.169.254', async () => {
    // Note 1: Invalid/revoked external token on external_oidc + allowSuperAdminBypass=true preserves OIDC error
    const revokedToken = await mintIdpToken(
      { sub: 'sub_revoked', scope: 'role:manager' },
      { jti: 'jti_not_active_revoked' }
    );
    const revokedRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections/projects/records',
      headers: {
        'x-nodestack-app': 'tenant-a',
        Authorization: `Bearer ${revokedToken}`,
      },
    });
    expect(revokedRes.statusCode).toBe(401);
    expect(JSON.parse(revokedRes.body).message).toContain('revoked');

    // Blocker 2: GET users list & export succeed for admin, while import & generate-mock return 403 EXTERNAL_AUTH_ENFORCED
    const listUsersRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections/users/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${superAdminToken}` },
    });
    expect(listUsersRes.statusCode).toBe(200);

    const exportUsersRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections/users/export',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${superAdminToken}` },
    });
    expect(exportUsersRes.statusCode).toBe(200);

    const importUsersRes = await app.server.inject({
      method: 'POST',
      url: '/api/collections/users/import',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${superAdminToken}` },
      payload: [{ email: 'imp@test.com', password: 'Password123!' }],
    });
    expect(importUsersRes.statusCode).toBe(403);
    expect(JSON.parse(importUsersRes.body).code).toBe('EXTERNAL_AUTH_ENFORCED');

    const mockUsersRes = await app.server.inject({
      method: 'POST',
      url: '/api/collections/users/generate-mock',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${superAdminToken}` },
      payload: { count: 2 },
    });
    expect(mockUsersRes.statusCode).toBe(403);
    expect(JSON.parse(mockUsersRes.body).code).toBe('EXTERNAL_AUTH_ENFORCED');

    // Blocker 4: IPv4-mapped IPv6 cloud metadata URI is rejected in POST /api/apps
    const ssrfAppRes = await app.server.inject({
      method: 'POST',
      url: '/api/apps',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: {
        name: 'SSRF App',
        slug: 'ssrf-v6-mapped',
        authMode: 'external_oidc',
        authConfig: {
          oidc: {
            issuer: 'https://[::ffff:169.254.169.254]/proj_1',
            audience: 'urn:app:ssrf',
          },
        },
      },
    });
    expect(ssrfAppRes.statusCode).toBe(400);

    // Blocker 1: Enabling external_oidc on 'default' app with allowSuperAdminBypass=true does NOT lock out host super-admin
    const enableDefaultOidc = await app.server.inject({
      method: 'PATCH',
      url: '/api/apps/default',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: {
        authMode: 'external_oidc',
        authConfig: {
          allowSuperAdminBypass: true,
          oidc: {
            issuer: `${idpBaseUrl}/proj_1`,
            audience: 'urn:witsflow:app:default',
          },
        },
      },
    });
    expect(enableDefaultOidc.statusCode).toBe(200);

    try {
      const appsListWithBypass = await app.server.inject({
        method: 'GET',
        url: '/api/apps',
        headers: { Authorization: `Bearer ${superAdminToken}` },
      });
      expect(appsListWithBypass.statusCode).toBe(200);
    } finally {
      // Restore default app back to local
      const restoreDefault = await app.server.inject({
        method: 'PATCH',
        url: '/api/apps/default',
        headers: { Authorization: `Bearer ${superAdminToken}` },
        payload: { authMode: 'local', authConfig: null },
      });
      expect(restoreDefault.statusCode).toBe(200);
    }
  });

  it('auto-provisions _identities system collection, populates @request.auth.identityId, supports relation + expand, and syncs on mode switch', async () => {
    const scopeA = await app.apps.getAsync('tenant-a');
    const scopeLocal = await app.apps.getAsync('local-app');

    // 1. local-app does NOT have _identities; tenant-a DOES
    const localIdentities = await scopeLocal.schema.getCollection('_identities');
    expect(localIdentities).toBeUndefined();

    const identitiesCol = await scopeA.schema.getCollection('_identities');
    expect(identitiesCol).toBeDefined();
    expect(identitiesCol!.system).toBe(true);

    // 2. Authenticate with a non-alphanumeric IdP sub (e.g. auth0|user:99@example.com)
    const complexSub = 'auth0|user:99@example.com';
    activeIntrospectSet.add('jti_ident_1');
    const token1 = await mintIdpToken(
      { sub: complexSub, email: 'auth0user@example.com', scope: 'deals:write' },
      { jti: 'jti_ident_1' }
    );

    activeIntrospectSet.add('jti_ident_other');
    const otherToken = await mintIdpToken(
      { sub: 'auth0|user:other', email: 'other@example.com', scope: 'deals:write' },
      { jti: 'jti_ident_other' }
    );

    // Concurrent calls should safely provision a single _identities row
    const [list1a, list1b] = await Promise.all([
      app.server.inject({
        method: 'GET',
        url: '/api/collections/_identities/records',
        headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${token1}` },
      }),
      app.server.inject({
        method: 'GET',
        url: '/api/collections/_identities/records',
        headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${token1}` },
      }),
    ]);
    expect(list1a.statusCode).toBe(200);
    expect(list1b.statusCode).toBe(200);
    const itemsA = JSON.parse(list1a.body).items;
    const itemsB = JSON.parse(list1b.body).items;
    expect(itemsA).toHaveLength(1);
    expect(itemsA[0].id).toMatch(/^id_[0-9a-f]{12}$/);
    expect(itemsA[0].subject).toBe(complexSub);
    expect(itemsA[0].email).toBe('auth0user@example.com');
    expect(itemsB[0].id).toBe(itemsA[0].id);

    const identityId1 = itemsA[0].id;

    // Non-admin writes on _identities must be denied (createRule/updateRule/deleteRule = null)
    const mutDenied = await app.server.inject({
      method: 'POST',
      url: '/api/collections/_identities/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${token1}` },
      payload: { identityKey: 'k', issuer: 'i', subject: 's' },
    });
    expect(mutDenied.statusCode).toBe(403);

    // Second user sees only their own identity row
    const otherList = await app.server.inject({
      method: 'GET',
      url: '/api/collections/_identities/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${otherToken}` },
    });
    expect(otherList.statusCode).toBe(200);
    const otherItems = JSON.parse(otherList.body).items;
    expect(otherItems).toHaveLength(1);
    expect(otherItems[0].id).not.toBe(identityId1);

    // 3. User collection with relation -> _identities, RLS owner = @request.auth.identityId, and ?expand=owner
    await scopeA.schema.createCollection({
      name: 'accounts',
      type: 'base',
      rlsEnabled: true,
      schema: [
        { id: 'f_acc_title', name: 'title', type: 'text', required: true },
        { id: 'f_acc_owner', name: 'owner', type: 'relation', required: true, options: { collectionId: identitiesCol!.id } },
      ],
    });
    await scopeA.authz.createPolicy({
      name: 'Accounts Owner RLS',
      subjectType: 'authenticated',
      resourceType: 'collection',
      resourceName: 'accounts',
      actions: ['list', 'view', 'create', 'update', 'delete'],
      rowScope: 'filtered',
      condition: 'owner = @request.auth.identityId',
    });

    // Reject spoofed owner != @request.auth.identityId
    const spoofedCreate = await app.server.inject({
      method: 'POST',
      url: '/api/collections/accounts/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${token1}` },
      payload: { title: 'Spoofed', owner: otherItems[0].id },
    });
    expect(spoofedCreate.statusCode).toBe(403);

    const createAcc = await app.server.inject({
      method: 'POST',
      url: '/api/collections/accounts/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${token1}` },
      payload: { title: 'Auth0 Workspace', owner: identityId1 },
    });
    expect(createAcc.statusCode).toBe(201);

    const expandRes = await app.server.inject({
      method: 'GET',
      url: '/api/collections/accounts/records?expand=owner',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${token1}` },
    });
    expect(expandRes.statusCode).toBe(200);
    const expandedItems = JSON.parse(expandRes.body).items;
    expect(expandedItems).toHaveLength(1);
    expect(expandedItems[0].expand?.owner?.id).toBe(identityId1);
    expect(expandedItems[0].expand?.owner?.subject).toBe(complexSub);

    // 4. Admin delete invalidates identity cache so next request re-provisions a fresh _identities record
    const delIdentity = await app.server.inject({
      method: 'DELETE',
      url: `/api/collections/_identities/records/${identityId1}`,
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${superAdminToken}` },
    });
    expect(delIdentity.statusCode).toBe(204);

    const reList = await app.server.inject({
      method: 'GET',
      url: '/api/collections/_identities/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${token1}` },
    });
    expect(reList.statusCode).toBe(200);
    const reItems = JSON.parse(reList.body).items;
    expect(reItems).toHaveLength(1);
    expect(reItems[0].id).toMatch(/^id_[0-9a-f]{12}$/);
    expect(reItems[0].id).not.toBe(identityId1);

    // 5. Switching local-app to external_oidc immediately provisions _identities
    const switchLocal = await app.server.inject({
      method: 'PATCH',
      url: '/api/apps/local-app',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      payload: {
        authMode: 'external_oidc',
        authConfig: {
          oidc: {
            issuer: `${idpBaseUrl}/proj_1`,
            audience: 'urn:witsflow:app:local-app',
          },
        },
      },
    });
    expect(switchLocal.statusCode).toBe(200);
    const provisionedLocalIdentities = await scopeLocal.schema.getCollection('_identities');
    expect(provisionedLocalIdentities).toBeDefined();
    expect(provisionedLocalIdentities!.system).toBe(true);

    // 6. Out-of-band SQL row deletion + cached UPDATE path (changes === 0) evicts ghost ID and re-provisions
    const freshList = await app.server.inject({
      method: 'GET',
      url: '/api/collections/_identities/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${token1}` },
    });
    expect(freshList.statusCode).toBe(200);
    const ghostId = JSON.parse(freshList.body).items[0].id;

    await scopeA.db.run('DELETE FROM _identities WHERE id = ?', ghostId);
    activeIntrospectSet.add('jti_ident_email_change');
    const tokenEmailChanged = await mintIdpToken(
      { sub: complexSub, email: 'updated-email@example.com', scope: 'deals:write' },
      { jti: 'jti_ident_email_change' }
    );
    const recoveredList = await app.server.inject({
      method: 'GET',
      url: '/api/collections/_identities/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${tokenEmailChanged}` },
    });
    expect(recoveredList.statusCode).toBe(200);
    const recoveredItems = JSON.parse(recoveredList.body).items;
    expect(recoveredItems).toHaveLength(1);
    expect(recoveredItems[0].id).toMatch(/^id_[0-9a-f]{12}$/);
    expect(recoveredItems[0].id).not.toBe(ghostId);
    expect(recoveredItems[0].email).toBe('updated-email@example.com');

    const recoveredId = recoveredItems[0].id;

    // 7. Key edit cache eviction: invalidateByRecord clears old key when key fields change for existing id
    scopeA.identities.invalidateByRecord({
      id: recoveredId,
      identityKey: 'new_edited_key',
      issuer: `${idpBaseUrl}/proj_1`,
      subject: 'edited_sub',
    });

    // 8. snapshot:restore clears identity cache and re-ensures _identities if missing from restored DB
    await scopeA.db.exec('DROP TABLE IF EXISTS _identities');
    await scopeA.db.run('DELETE FROM _collections WHERE name = ?', '_identities');
    await scopeA.eventBus.emit('snapshot:restore', {});

    const restoredCol = await scopeA.schema.getCollection('_identities');
    expect(restoredCol).toBeDefined();
    expect(restoredCol!.system).toBe(true);

    const postRestoreList = await app.server.inject({
      method: 'GET',
      url: '/api/collections/_identities/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${tokenEmailChanged}` },
    });
    expect(postRestoreList.statusCode).toBe(200);
    const postRestoreItems = JSON.parse(postRestoreList.body).items;
    expect(postRestoreItems).toHaveLength(1);
    expect(postRestoreItems[0].id).toMatch(/^id_[0-9a-f]{12}$/);
    expect(postRestoreItems[0].id).not.toBe(recoveredId);

    // 9. DB driver switch re-init (`scope.init(true)`) clears ensurePromise/cache and re-ensures _identities
    await scopeA.db.exec('DROP TABLE IF EXISTS _identities');
    await scopeA.db.run('DELETE FROM _collections WHERE name = ?', '_identities');
    await scopeA.init(true);

    const postSwitchCol = await scopeA.schema.getCollection('_identities');
    expect(postSwitchCol).toBeDefined();
    const postSwitchList = await app.server.inject({
      method: 'GET',
      url: '/api/collections/_identities/records',
      headers: { 'x-nodestack-app': 'tenant-a', Authorization: `Bearer ${tokenEmailChanged}` },
    });
    expect(postSwitchList.statusCode).toBe(200);
    expect(JSON.parse(postSwitchList.body).items).toHaveLength(1);
  });
});
