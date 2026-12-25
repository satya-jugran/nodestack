import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { BackupQueueWorker } from '../src/modules/backups/BackupQueueWorker';
import { BackupScheduler } from '../src/modules/backups/BackupScheduler';
import { SchedulerMigrationContributor } from '../src/modules/datastore/database/migrations/contributors/SchedulerMigrationContributor';
import { InMemoryPubSubBus } from '../src/kernel/distributed/InMemoryPubSubBus';
import { TOKENS } from '../src/kernel/di/Tokens';
import { MockS3Server } from './helpers/MockS3Server';

describe('Milestone 4: _system:backup Worker Queue, 3-Tier Config, Dual-Plane REST, Cron, Demo Reset & Hard Snapshot Removal', () => {
  let tempDir: string;
  let mockS3: MockS3Server;
  const savedEnv: Record<string, string | undefined> = {};

  const ENV_KEYS = [
    'NODESTACK_BACKUP_DIR',
    'NODESTACK_BACKUP_TARGETS',
    'NODESTACK_BACKUP_PREFER_REPLICA',
    'NODESTACK_S3_ALLOWED_INTERNAL_HOSTS',
    'NODESTACK_BACKUP_S3_BUCKET',
    'NODESTACK_BACKUP_S3_REGION',
    'NODESTACK_BACKUP_S3_ENDPOINT',
    'NODESTACK_BACKUP_S3_ACCESS_KEY_ID',
    'NODESTACK_BACKUP_S3_SECRET_ACCESS_KEY',
    'NODESTACK_BACKUP_S3_FORCE_PATH_STYLE',
    'NODESTACK_BACKUP_S3_PREFIX',
    'NODESTACK_S3_BUCKET',
    'NODESTACK_S3_ACCESS_KEY_ID',
    'NODESTACK_S3_SECRET_ACCESS_KEY',
  ];

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodestack-m4-'));
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    mockS3 = new MockS3Server('m4-backups');
    await mockS3.start();
  });

  afterEach(async () => {
    await mockS3.stop();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Ignore transient Windows SQLite WAL handle cleanup lag
    }
  });

  async function bootstrapAdmin(app: NodeStack): Promise<string> {
    await app.auth.createInitialAdmin('super@m4.test', 'SuperStrongPassword123!');
    const auth = await app.auth.authenticateAdmin('super@m4.test', 'SuperStrongPassword123!');
    return auth.token;
  }

  it('REQ-M4-01: enforces 3-Tier Backup Config (Tier 1 read-only, Tier 2 DB vault + [REDACTED] + .env lock 409, POST /config/test works when locked)', async () => {
    const app = await NodeStack.create({
      dataDir: path.join(tempDir, 'tier-cfg'),
      s3AllowedInternalHosts: ['127.0.0.1', 'localhost'],
    });
    try {
      const token = await bootstrapAdmin(app);

      // 1. Default GET /config
      const get1 = await app.server.inject({
        method: 'GET',
        url: '/api/v1/control/backups/config',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(get1.statusCode).toBe(200);
      const cfg1 = get1.json();
      expect(cfg1.tier1.source).toBe('env');
      expect(cfg1.tier1.readOnly).toBe(true);
      expect(cfg1.tier2.source).toBe('database');
      expect(cfg1.tier2.s3LockedByEnv).toBe(false);
      expect(cfg1.tier3.retention.keepLast).toBe(14);
      expect(cfg1.tier3.retention.maxAgeDays).toBe(30);
      expect(cfg1.tier3.retention.compactEveryDeltas).toBe(7);

      // 2. Attempting to mutate Tier 1 fields via PUT /config fails with 409 Conflict
      const tier1Attempt = await app.server.inject({
        method: 'PUT',
        url: '/api/v1/control/backups/config',
        headers: { authorization: `Bearer ${token}` },
        payload: { backupDir: '/tmp/evil-path' },
      });
      expect(tier1Attempt.statusCode).toBe(409);

      // 3. Save Tier 2 S3 + Tier 3 retention into DB vault
      const putDb = await app.server.inject({
        method: 'PUT',
        url: '/api/v1/control/backups/config',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          targets: ['local', 's3'],
          s3: {
            bucket: 'm4-backups',
            region: 'us-east-1',
            endpoint: mockS3.endpoint,
            accessKeyId: 'AKIA_M4_TEST',
            secretAccessKey: 'SECRET_M4_TEST_VALUE_999',
            forcePathStyle: true,
            prefix: 'backups',
          },
          retention: {
            keepLast: 21,
            maxAgeDays: 45,
            compactEveryDeltas: 5,
          },
        },
      });
      expect(putDb.statusCode).toBe(200);
      const cfg2 = putDb.json();
      expect(cfg2.tier2.targets).toEqual(['local', 's3']);
      expect(cfg2.tier2.s3.configured).toBe(true);
      expect(cfg2.tier2.s3.secretAccessKey).toBe('[REDACTED]');
      expect(JSON.stringify(cfg2)).not.toContain('SECRET_M4_TEST_VALUE_999');
      expect(cfg2.tier3.retention.keepLast).toBe(21);
      expect(cfg2.tier3.retention.maxAgeDays).toBe(45);
      expect(cfg2.tier3.retention.compactEveryDeltas).toBe(5);

      // Verify raw _params value is encrypted (never contains plaintext secret)
      const rawParam = await app.registry
        .getDriver()
        .prepare("SELECT value FROM _params WHERE key = '_backup_config_v1'")
        .get<{ value: string }>();
      expect(rawParam?.value).toBeDefined();
      expect(rawParam!.value).not.toContain('SECRET_M4_TEST_VALUE_999');

      // 4. POST /config/test succeeds against MockS3Server
      const testRes = await app.server.inject({
        method: 'POST',
        url: '/api/v1/control/backups/config/test',
        headers: { authorization: `Bearer ${token}` },
        payload: {},
      });
      expect(testRes.statusCode).toBe(200);
      expect(testRes.json().ok).toBe(true);

      // 5. Set Tier 2 .env vars -> Admin UI / PUT /config locks Tier 2 with 409, while Tier 3 & /config/test still work!
      process.env.NODESTACK_BACKUP_TARGETS = 'local,s3';
      process.env.NODESTACK_BACKUP_S3_BUCKET = 'm4-backups';
      process.env.NODESTACK_BACKUP_S3_REGION = 'us-east-1';
      process.env.NODESTACK_BACKUP_S3_ENDPOINT = mockS3.endpoint;
      process.env.NODESTACK_BACKUP_S3_ACCESS_KEY_ID = 'AKIA_M4_TEST';
      process.env.NODESTACK_BACKUP_S3_SECRET_ACCESS_KEY = 'SECRET_M4_TEST_VALUE_999';
      process.env.NODESTACK_BACKUP_S3_FORCE_PATH_STYLE = 'true';

      const lockedGet = await app.server.inject({
        method: 'GET',
        url: '/api/v1/control/backups/config',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(lockedGet.statusCode).toBe(200);
      expect(lockedGet.json().tier2.source).toBe('env');
      expect(lockedGet.json().tier2.s3LockedByEnv).toBe(true);
      expect(lockedGet.json().tier2.targetsLockedByEnv).toBe(true);
      expect(JSON.stringify(lockedGet.json())).not.toContain('SECRET_M4_TEST_VALUE_999');

      const lockedPutS3 = await app.server.inject({
        method: 'PUT',
        url: '/api/v1/control/backups/config',
        headers: { authorization: `Bearer ${token}` },
        payload: { s3: { bucket: 'other-bucket' } },
      });
      expect(lockedPutS3.statusCode).toBe(409);

      // Tier 3 update still succeeds while Tier 2 is env-locked
      const tier3Put = await app.server.inject({
        method: 'PUT',
        url: '/api/v1/control/backups/config',
        headers: { authorization: `Bearer ${token}` },
        payload: { retention: { keepLast: 10 } },
      });
      expect(tier3Put.statusCode).toBe(200);
      expect(tier3Put.json().tier3.retention.keepLast).toBe(10);

      // POST /config/test still succeeds when env-locked
      const lockedTest = await app.server.inject({
        method: 'POST',
        url: '/api/v1/control/backups/config/test',
        headers: { authorization: `Bearer ${token}` },
        payload: {},
      });
      expect(lockedTest.statusCode).toBe(200);
      expect(lockedTest.json().ok).toBe(true);
    } finally {
      await app.stop();
    }
  }, 30_000);

  it('REQ-M4-02: queues API backups onto hidden _system:backup with split-role gateway (enqueue-only) vs worker execution and zero journal feedback', async () => {
    const gatewayDir = path.join(tempDir, 'split-role');
    const gateway = await NodeStack.create({
      dataDir: gatewayDir,
      role: 'api-gateway',
    });
    try {
      await gateway.auth.createInitialAdmin('gw@m4.test', 'SuperStrongPassword123!');
      const auth = await gateway.auth.authenticateAdmin('gw@m4.test', 'SuperStrongPassword123!');

      await gateway.schema.createCollection({
        name: 'orders',
        type: 'base',
        schema: [{ id: 'f_amt', name: 'amount', type: 'number', required: true }],
      });
      await gateway.records.create('orders', { amount: 120 }, { isAdmin: true });

      // api-gateway role MUST NOT execute backup jobs locally
      expect(gateway.backupQueueWorker.shouldExecuteJobs()).toBe(false);

      const postRes = await gateway.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/backups',
        headers: { authorization: `Bearer ${auth.token}` },
        payload: { label: 'split-role-test' },
      });
      expect(postRes.statusCode).toBe(202);
      const queuedJob = postRes.json();
      expect(queuedJob.jobId).toBeDefined();
      expect(queuedJob.queue).toBe(BackupQueueWorker.TENANT_QUEUE_NAME);
      expect(queuedJob.status).toBe('queued');

      // Queue metadata must be hidden (isSystem: true, concurrency: 1, strictOrder: true)
      const qCfg = await gateway.queue.getQueue(BackupQueueWorker.TENANT_QUEUE_NAME);
      expect(qCfg?.isSystem).toBe(true);
      expect(qCfg?.concurrency).toBe(1);
      expect(qCfg?.strictOrder).toBe(true);

      // Simulate dedicated worker node binding to the same durable queue and processing the job
      const journalBefore = await gateway.db.get<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM _backup_journal'
      );
      const worker = new BackupQueueWorker(gateway.backups, 'worker');
      expect(worker.shouldExecuteJobs()).toBe(true);
      await worker.bindTenantQueue(gateway.queue);
      await gateway.queue.start();

      // Poll GET .../jobs/:jobId until completed
      let finalJob: any = null;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const jobRes = await gateway.server.inject({
          method: 'GET',
          url: `/api/v1/tenants/default/datastore/backups/jobs/${encodeURIComponent(queuedJob.jobId)}`,
          headers: { authorization: `Bearer ${auth.token}` },
        });
        expect(jobRes.statusCode).toBe(200);
        finalJob = jobRes.json();
        if (finalJob.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(finalJob?.status).toBe('completed');
      expect(finalJob?.result?.id).toBeDefined();

      // _queue_messages is ephemeral and unjournaled: running the backup worker must NOT add journal rows!
      const journalAfter = await gateway.db.get<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM _backup_journal'
      );
      expect(Number(journalAfter?.cnt || 0)).toBeLessThanOrEqual(Number(journalBefore?.cnt || 0));
    } finally {
      await gateway.stop();
    }
  }, 30_000);

  it('REQ-M4-03 & REQ-M4-04: Control Plane host backups/schedules, BackupScheduler role gating, Data Plane API with nsk_* key, synchronous restore + PubSubBus cross-node cache invalidation, and Tier 1 vs Tier 2 erasures', async () => {
    const sharedPubSub = new InMemoryPubSubBus();
    const app = await NodeStack.create({
      dataDir: path.join(tempDir, 'dual-plane'),
      configureHost: (root) => {
        root.bindInstance(TOKENS.PubSubBus, sharedPubSub);
      },
    });
    await app.start(0, '127.0.0.1');

    try {
      const superToken = await bootstrapAdmin(app);

      // Create a tenant admin nsk_* API key on default tenant
      const apiKeyCreated = await app.apiKeys.createKey({
        name: 'tenant-backup-admin',
        role: 'admin',
      });
      const tenantApiKey = apiKeyCreated.secretKey;

      // Seed collection with PII email + non-PII amount
      await app.schema.createCollection({
        name: 'customers',
        type: 'base',
        schema: [
          { id: 'f_email', name: 'email', type: 'email', isPII: true },
          { id: 'f_tier', name: 'tier', type: 'text', isPII: false },
        ],
      });
      const rec = await app.records.create(
        'customers',
        { email: 'alice@m4.test', tier: 'gold' },
        { isAdmin: true }
      );

      // 1. Data Plane: create backup (?wait=true) using tenant nsk_* API key -> 200 OK
      const createTenantRes = await app.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/backups?wait=true',
        headers: { authorization: `Bearer ${tenantApiKey}` },
        payload: { label: 'dp-bak-1' },
      });
      expect(createTenantRes.statusCode).toBe(200);
      const tenantBackupId = createTenantRes.json().result.id;
      expect(tenantBackupId).toBeDefined();

      // 2. Data Plane: list & inspect using tenant nsk_* key
      const listTenantRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/datastore/backups',
        headers: { authorization: `Bearer ${tenantApiKey}` },
      });
      expect(listTenantRes.statusCode).toBe(200);
      expect(listTenantRes.json().items.some((b: any) => b.id === tenantBackupId)).toBe(true);

      const inspectRes = await app.server.inject({
        method: 'GET',
        url: `/api/v1/tenants/default/datastore/backups/${encodeURIComponent(tenantBackupId)}`,
        headers: { authorization: `Bearer ${tenantApiKey}` },
      });
      expect(inspectRes.statusCode).toBe(200);
      expect(inspectRes.json().backupId).toBe(tenantBackupId);

      // 3. Mutate data after backup, then verify non-super-admin (service) nsk_* key is blocked from restore (403)
      await app.records.create(
        'customers',
        { email: 'bob@m4.test', tier: 'silver' },
        { isAdmin: true }
      );
      const serviceKey = await app.apiKeys.createKey({
        name: 'tenant-service-key',
        role: 'service',
      });
      const deniedRestore = await app.server.inject({
        method: 'POST',
        url: `/api/v1/tenants/default/datastore/backups/${encodeURIComponent(tenantBackupId)}/restore`,
        headers: { authorization: `Bearer ${serviceKey.secretKey}` },
        payload: { confirm: true },
      });
      expect(deniedRestore.statusCode).toBe(403);

      // 4. Super-admin restore succeeds synchronously & broadcasts 'nodestack:backup:restore' over PubSubBus!
      const receivedBroadcasts: any[] = [];
      const unsub = await sharedPubSub.subscribe('nodestack:backup:restore', (payload) => {
        receivedBroadcasts.push(payload);
      });
      const restoreRes = await app.server.inject({
        method: 'POST',
        url: `/api/v1/tenants/default/datastore/backups/${encodeURIComponent(tenantBackupId)}/restore`,
        headers: { authorization: `Bearer ${superToken}` },
        payload: { confirm: true },
      });
      await unsub();
      expect(restoreRes.statusCode).toBe(200);
      expect(receivedBroadcasts.some((m) => m?.tenant === 'default')).toBe(true);

      const afterRestoreList = await app.records.getList(
        'customers',
        { perPage: 20 },
        { isAdmin: true }
      );
      expect(afterRestoreList.items.length).toBe(1);
      expect(afterRestoreList.items[0].email).toBe('alice@m4.test');

      // 5. Tier 1 synchronous erasure -> 200 OK (mode: 'anonymize' preserves record with redacted PII!); Tier 2 -> 202
      const tier1Res = await app.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/backups/erasures',
        headers: { authorization: `Bearer ${tenantApiKey}` },
        payload: {
          subjectCollection: 'customers',
          subjectId: rec.id,
          mode: 'anonymize',
          reason: 'GDPR Art. 17 Tier 1',
          scrubArchives: false,
        },
      });
      expect(tier1Res.statusCode).toBe(200);
      expect(tier1Res.json().certificate.erasureId).toMatch(/^ers_/);

      // Blocker #1 regression check: record MUST survive anonymization with non-PII fields intact and PII redacted
      const anonymizedRec = await app.records.getOne('customers', rec.id, {}, { isAdmin: true });
      expect(anonymizedRec).toBeDefined();
      expect(anonymizedRec.id).toBe(rec.id);
      expect(anonymizedRec.tier).toBe('gold');
      expect(anonymizedRec.email).toBe('[ERASED]');

      const tier2Res = await app.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/backups/erasures',
        headers: { authorization: `Bearer ${tenantApiKey}` },
        payload: {
          subjectCollection: 'customers',
          subjectId: rec.id,
          mode: 'anonymize',
          reason: 'GDPR Art. 17 Tier 2',
          scrubArchives: true,
        },
      });
      expect(tier2Res.statusCode).toBe(202);
      expect(tier2Res.json().scrubJobId).toBeDefined();

      // 6. Control Plane host schedules CRUD + BackupScheduler role gating
      const createSched = await app.server.inject({
        method: 'POST',
        url: '/api/v1/control/backups/schedules',
        headers: { authorization: `Bearer ${superToken}` },
        payload: { name: 'nightly-host', cronExpression: '0 2 * * *', enabled: true },
      });
      expect(createSched.statusCode).toBe(201);
      const schedId = createSched.json().id;

      const listSched = await app.server.inject({
        method: 'GET',
        url: '/api/v1/control/backups/schedules',
        headers: { authorization: `Bearer ${superToken}` },
      });
      expect(listSched.statusCode).toBe(200);
      expect(listSched.json().items.some((s: any) => s.id === schedId)).toBe(true);

      const patchSched = await app.server.inject({
        method: 'PATCH',
        url: `/api/v1/control/backups/schedules/${encodeURIComponent(schedId)}`,
        headers: { authorization: `Bearer ${superToken}` },
        payload: { enabled: false },
      });
      expect(patchSched.statusCode).toBe(200);
      expect(patchSched.json().enabled).toBe(false);

      const delSched = await app.server.inject({
        method: 'DELETE',
        url: `/api/v1/control/backups/schedules/${encodeURIComponent(schedId)}`,
        headers: { authorization: `Bearer ${superToken}` },
      });
      expect(delSched.statusCode).toBe(204);

      // Role gating check on BackupScheduler
      const gwScheduler = new BackupScheduler(
        'api-gateway',
        app.backupConfig,
        app.backupQueueWorker,
        () => app.queue
      );
      expect(gwScheduler.shouldRun()).toBe(false);
      const schedRoleScheduler = new BackupScheduler(
        'scheduler',
        app.backupConfig,
        app.backupQueueWorker,
        () => app.queue
      );
      expect(schedRoleScheduler.shouldRun()).toBe(true);

      // Control Plane host backup (?wait=true): child snapshots stay hidden from Tenant Backups list,
      // direct deletion of host-referenced child is blocked (409), and deleting the Host Backup
      // cascade-deletes its internal child snapshots while preserving newer standalone tenant backups.
      const hostCreate = await app.server.inject({
        method: 'POST',
        url: '/api/v1/control/backups?wait=true',
        headers: { authorization: `Bearer ${superToken}` },
        payload: { label: 'host-m4' },
      });
      expect(hostCreate.statusCode).toBe(200);
      const hostId = hostCreate.json().result.id;
      expect(hostCreate.json().result.scope).toBe('host');

      // Default Tenant Backups list MUST NOT be cluttered by internal host child snapshots
      const visibleTenantSnaps = await app.backups.listBackups({
        scope: 'tenant',
        tenant: 'default',
        source: 'local',
      });
      expect(visibleTenantSnaps.some((s) => s.id.startsWith(hostId))).toBe(false);

      // Internal host child snapshot still exists when includeHostChildren: true
      const allTenantSnaps = await app.backups.listBackups({
        scope: 'tenant',
        tenant: 'default',
        source: 'local',
        includeHostChildren: true,
      });
      const hostLinkedTenantSnap = allTenantSnaps.find((s) => s.id.startsWith(hostId));
      expect(hostLinkedTenantSnap).toBeDefined();
      expect(hostLinkedTenantSnap?.hostBackupId).toBe(hostId);

      // Direct deletion of host-referenced child snapshot is rejected with 409 Conflict (even with force=true)
      const denyHostRef = await app.server.inject({
        method: 'DELETE',
        url: `/api/v1/tenants/default/datastore/backups/${encodeURIComponent(hostLinkedTenantSnap!.id)}?force=true`,
        headers: { authorization: `Bearer ${superToken}` },
      });
      expect(denyHostRef.statusCode).toBe(409);
      const denyBody = denyHostRef.json();
      expect(String(denyBody.error?.message || denyBody.message || '')).toContain(hostId);

      // Create a standalone tenant backup AFTER the host backup (chaining onto the host child)
      const postHostTenantRes = await app.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/backups?wait=true',
        headers: { authorization: `Bearer ${superToken}` },
        payload: { label: 'post-host-standalone' },
      });
      expect(postHostTenantRes.statusCode).toBe(200);
      const postHostTenantId = postHostTenantRes.json().result.id;

      // Verify GET /api/v1/control/backups/topology returns chronological nodes with exact replay chains & host-slice links
      const topoRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/control/backups/topology?days=30',
        headers: { authorization: `Bearer ${superToken}` },
      });
      expect(topoRes.statusCode).toBe(200);
      const topo = topoRes.json();
      expect(topo.tenants).toContain('default');
      const topoHostNode = topo.nodes.find((n: any) => n.id === hostId);
      const topoChildNode = topo.nodes.find((n: any) => n.id === hostLinkedTenantSnap!.id);
      const topoPostTenantNode = topo.nodes.find((n: any) => n.id === postHostTenantId);
      expect(topoHostNode?.scope).toBe('host');
      expect(topoHostNode?.childIds).toContain(hostLinkedTenantSnap!.id);
      expect(topoChildNode?.hostBackupId).toBe(hostId);
      expect(topoPostTenantNode?.parentId).toBe(hostLinkedTenantSnap!.id);
      expect(topoPostTenantNode?.replayIds).toContain(hostLinkedTenantSnap!.id);
      expect(topoPostTenantNode?.replayIds).toContain(postHostTenantId);
      expect(topoChildNode?.dependentCount).toBeGreaterThanOrEqual(1);

      // Deleting the Host Backup cascade-deletes its internal child snapshots across system & tenants
      const delHostRes = await app.server.inject({
        method: 'DELETE',
        url: `/api/v1/control/backups/${encodeURIComponent(hostId)}`,
        headers: { authorization: `Bearer ${superToken}` },
      });
      expect(delHostRes.statusCode).toBe(200);

      const allAfterHostDel = await app.backups.listBackups({
        scope: 'tenant',
        tenant: 'default',
        source: 'local',
        includeHostChildren: true,
      });
      expect(allAfterHostDel.some((s) => s.id === hostLinkedTenantSnap!.id)).toBe(false);
      // Standalone tenant backup taken after the host backup MUST remain intact & visible!
      expect(allAfterHostDel.some((s) => s.id === postHostTenantId)).toBe(true);
      const sysAfterHostDel = await app.backups.listBackups({
        scope: 'system',
        source: 'local',
        includeHostChildren: true,
      });
      expect(sysAfterHostDel.some((s) => s.id === `${hostId}_sys`)).toBe(false);
    } finally {
      await app.stop();
    }
  }, 30_000);

  it('REQ-M4-05 & REQ-M4-06: auto-migrates legacy cron targetType snapshot->backup, executes DemoProvisioner.resetDemoApp() via API, exposes OpenAPI backups + isPII, and removes legacy /snapshots', async () => {
    const app = await NodeStack.create({
      dataDir: path.join(tempDir, 'mig-demo-openapi'),
    });
    try {
      const token = await bootstrapAdmin(app);

      // 1. Seed legacy _cron_schedules & _cron_runs with targetType='snapshot' and run SchedulerMigrationContributor
      const now = new Date().toISOString();
      await app.db.run(
        `INSERT INTO _cron_schedules (id, name, displayName, targetType, targetId, cronExpression, timezone, missedRunPolicy, isSystemBound, enabled, created, updated)
         VALUES ('sched_legacy_1', 'legacy-snap', 'Legacy Snap', 'snapshot', 'data.db', '0 2 * * *', 'UTC', 'catch_up_once', 0, 1, ?, ?)`,
        now,
        now
      );
      await app.db.run(
        `INSERT INTO _cron_runs (id, scheduleId, scheduleName, targetType, targetId, scheduledAt, startedAt, durationMs, status, isCatchUp)
         VALUES ('run_legacy_1', 'sched_legacy_1', 'legacy-snap', 'snapshot', 'data.db', ?, ?, 10, 'succeeded', 0)`,
        now,
        now
      );

      const contributor = new SchedulerMigrationContributor();
      await contributor.migrate(app.db.getRootDriver());

      const migratedSched = await app.db.get<{ targetType: string }>(
        "SELECT targetType FROM _cron_schedules WHERE id = 'sched_legacy_1'"
      );
      const migratedRun = await app.db.get<{ targetType: string }>(
        "SELECT targetType FROM _cron_runs WHERE id = 'run_legacy_1'"
      );
      expect(migratedSched?.targetType).toBe('backup');
      expect(migratedRun?.targetType).toBe('backup');

      // 2. DemoProvisioner.resetDemoApp() via Control Plane API
      await app.apps.ensureDemoAppInitialized(true);
      const demoScope = await app.apps.get('ecommerce-demo');
      await demoScope.records.create(
        'products',
        { name: 'Extra Demo Item', slug: 'extra-demo-item', price: 15, stock: 2, image: 'extra.jpg' },
        { isAdmin: true }
      );
      expect((await demoScope.records.getList('products', { perPage: 50 })).items.length).toBe(21);

      const resetRes = await app.server.inject({
        method: 'POST',
        url: '/api/v1/control/tenants/ecommerce-demo/reset',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(resetRes.statusCode).toBe(200);
      expect((await demoScope.records.getList('products', { perPage: 50 })).items.length).toBe(20);

      // 3. OpenAPI spec includes Backup paths & CollectionField.isPII, zero /snapshots
      const spec = await app.generateOpenApi();
      expect(spec.components.schemas.CollectionField.properties.isPII).toEqual({ type: 'boolean' });
      expect(spec.paths['/api/v1/control/backups/config']).toBeDefined();
      expect(spec.paths['/api/v1/tenants/default/datastore/backups']).toBeDefined();
      expect(Object.keys(spec.paths).some((p) => p.includes('/snapshots'))).toBe(false);

      // 4. Legacy /snapshots endpoint is permanently removed (404)
      const legacySnapRes = await app.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/datastore/snapshots',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(legacySnapRes.statusCode).toBe(404);
    } finally {
      await app.stop();
    }
  }, 30_000);

  it('Round 1 Hardening (B2, B4, B5, Note 1): pins cron backup to owning tenant & runs migrated data.db schedule, invalidates peer ApiKeyService cache on PubSub restore, honors includePinned=true, and applies Tier 3/Tier 1 defaults', async () => {
    const sharedDir = path.join(tempDir, 'r1-hardening');
    const sharedPubSub = new InMemoryPubSubBus();

    const primary = await NodeStack.create({
      dataDir: sharedDir,
      configureHost: (c) => {
        c.bindInstance(TOKENS.PubSubBus, sharedPubSub);
      },
    });
    const peer = await NodeStack.create({
      dataDir: sharedDir,
      role: 'api-gateway',
      configureHost: (c) => {
        c.bindInstance(TOKENS.PubSubBus, sharedPubSub);
      },
    });

    try {
      const superToken = await bootstrapAdmin(primary);

      // B4: Take backup BEFORE creating a post-backup API key, warm peer ApiKeyService cache, then restore & assert immediate peer rejection
      const preKeyBak = await primary.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/backups?wait=true',
        headers: { authorization: `Bearer ${superToken}` },
        payload: { label: 'pre-key-snapshot', pin: true },
      });
      expect(preKeyBak.statusCode).toBe(200);
      const preKeyBakId = preKeyBak.json().result.id;

      const postKey = await primary.apiKeys.createKey({
        name: 'ephemeral-post-backup-key',
        role: 'admin',
      });
      // Warm peer apiKeys cache via a real authenticated Data Plane request
      const peerWarm = await peer.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/datastore/backups',
        headers: { authorization: `Bearer ${postKey.secretKey}` },
      });
      expect(peerWarm.statusCode).toBe(200);

      // Restore pre-key backup on primary -> broadcasts 'nodestack:backup:restore' over sharedPubSub
      const restoreRes = await primary.server.inject({
        method: 'POST',
        url: `/api/v1/tenants/default/datastore/backups/${encodeURIComponent(preKeyBakId)}/restore`,
        headers: { authorization: `Bearer ${superToken}` },
        payload: { confirm: true },
      });
      expect(restoreRes.statusCode).toBe(200);

      // Peer node MUST reject the previously cached post-backup key immediately!
      const peerAfterRestore = await peer.server.inject({
        method: 'GET',
        url: '/api/v1/tenants/default/datastore/backups',
        headers: { authorization: `Bearer ${postKey.secretKey}` },
      });
      expect([401, 403]).toContain(peerAfterRestore.statusCode);
      expect((await peer.apiKeys.verifyKey(postKey.secretKey)).valid).toBe(false);

      // B5: Pinned backup delete rejects without force/includePinned, succeeds with includePinned=true
      const denyPinned = await primary.server.inject({
        method: 'DELETE',
        url: `/api/v1/tenants/default/datastore/backups/${encodeURIComponent(preKeyBakId)}`,
        headers: { authorization: `Bearer ${superToken}` },
      });
      expect(denyPinned.statusCode).toBe(409);

      const allowIncludePinned = await primary.server.inject({
        method: 'DELETE',
        url: `/api/v1/tenants/default/datastore/backups/${encodeURIComponent(preKeyBakId)}?includePinned=true`,
        headers: { authorization: `Bearer ${superToken}` },
      });
      expect(allowIncludePinned.statusCode).toBe(200);

      // B2: Migrated legacy 'snapshot' schedule with targetId='data.db' + attacker payload.tenant='victim-tenant'
      const createVictimRes = await primary.server.inject({
        method: 'POST',
        url: '/api/v1/control/tenants',
        headers: { authorization: `Bearer ${superToken}` },
        payload: { name: 'victim-tenant', displayName: 'Victim Tenant' },
      });
      expect(createVictimRes.statusCode).toBe(201);
      const now = new Date().toISOString();
      await primary.db.run(
        `INSERT INTO _cron_schedules (id, name, displayName, targetType, targetId, payload, cronExpression, timezone, missedRunPolicy, isSystemBound, enabled, created, updated)
         VALUES ('sched_migrated_exec', 'migrated-snap-exec', 'Migrated Snap Exec', 'snapshot', 'data.db', '{"tenant":"victim-tenant"}', '0 2 * * *', 'UTC', 'catch_up_once', 0, 1, ?, ?)`,
        now,
        now
      );
      await new SchedulerMigrationContributor().migrate(primary.db.getRootDriver());

      const beforeDefaultCount = (
        await primary.backups.listBackups({ scope: 'tenant', tenant: 'default', source: 'local' })
      ).length;
      const runResult = await primary.cron.triggerSchedule('sched_migrated_exec');
      expect(runResult.status).toBe('succeeded');

      // Wait briefly for _system:backup worker to finish the enqueued job
      const parsedOut = JSON.parse(runResult.output || '{}');
      expect(parsedOut.tenant).toBe('default');
      if (parsedOut.jobId) {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const st = await primary.backupQueueWorker.getJobStatus(primary.queue, parsedOut.jobId);
          if (st && (st.status === 'completed' || st.status === 'failed')) break;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      const afterDefaultCount = (
        await primary.backups.listBackups({ scope: 'tenant', tenant: 'default', source: 'local' })
      ).length;
      const victimBackups = await primary.backups.listBackups({
        scope: 'tenant',
        tenant: 'victim-tenant',
        source: 'local',
      });
      expect(afterDefaultCount).toBe(beforeDefaultCount + 1);
      expect(victimBackups.length).toBe(0);

      // Note 1: Tier 3 includeFiles/includeEphemeralTables & Tier 1 preferReplica defaults apply on POST .../backups
      process.env.NODESTACK_BACKUP_PREFER_REPLICA = 'true';
      const saveTier3 = await primary.server.inject({
        method: 'PUT',
        url: '/api/v1/control/backups/config',
        headers: { authorization: `Bearer ${superToken}` },
        payload: { includeFiles: false, includeEphemeralTables: true },
      });
      expect(saveTier3.statusCode).toBe(200);
      expect(saveTier3.json().tier1.preferReplica).toBe(true);
      expect(saveTier3.json().tier3.includeFiles).toBe(false);
      expect(saveTier3.json().tier3.includeEphemeralTables).toBe(true);

      const defaultAppliedCreate = await primary.server.inject({
        method: 'POST',
        url: '/api/v1/tenants/default/datastore/backups?wait=true',
        headers: { authorization: `Bearer ${superToken}` },
        payload: { label: 'tier3-defaults-applied' },
      });
      expect(defaultAppliedCreate.statusCode).toBe(200);
      const createdId = defaultAppliedCreate.json().result.id;
      const inspected = await primary.backups.inspectBackup(createdId, {
        scope: 'tenant',
        tenant: 'default',
        source: 'local',
      });
      expect((inspected.manifest as any).includeEphemeralTables).toBe(true);
    } finally {
      await peer.stop();
      await primary.stop();
    }
  }, 30_000);
});
