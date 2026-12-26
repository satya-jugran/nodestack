---
sidebar_position: 7
id: backups
title: Backups & Smart Restore
description: Incremental-forever streaming backups, S3 offload, synthetic compaction, GFS retention, GDPR compliance erasure, and Cold Host DR restore across SQLite, PostgreSQL, and MSSQL
---

# Backups & Smart Restore

Introduced in **v3.1.0** (replacing the legacy SQLite-only Snapshots subsystem), NodeStack includes a unified **Incremental-Forever Backup & Smart Restore Engine** (`src/modules/backups/`). It captures database tables, schemas, system metadata, and content-addressed file blobs across **SQLite**, **PostgreSQL**, and **Microsoft SQL Server (MSSQL)**—streaming directly to local storage and/or S3-compatible object storage with Zstd compression.

```mermaid
flowchart LR
    LiveDB["Live Application State\n(SQLite / Postgres / MSSQL + Files)"]

    subgraph Engine["Incremental-Forever Backup Engine"]
        Base["Base Archive (.nsb.zst)\nStreaming Zstd Frames"]
        Journal["Transaction-Safe Journal\nRow-Level Delta Tracking"]
        Delta["Incremental Deltas\n(tl1 / seq 1..N)"]
        BlobPool["Content-Addressed\nBlob Pool (Deduplicated)"]
        Compact["Off-DB Synthetic Compactor\n& GFS Retention GC"]
    end

    subgraph Targets["Storage Targets"]
        Local["Local Backup Dir"]
        S3["S3 / R2 / MinIO (SigV4)"]
    end

    LiveDB -->|"Full Base"| Base
    LiveDB -->|"Mutations"| Journal --> Delta
    LiveDB -->|"Uploaded Files"| BlobPool
    Base --> Targets
    Delta --> Targets
    BlobPool --> Targets
    Delta -.->|"Fold Chain Off-DB"| Compact --> Base
    Targets -.->|"Smart Restore / Cold Host DR"| LiveDB
```

---

## Key Capabilities

1. **Multi-Engine Portability**: Works identically across **SQLite**, **PostgreSQL**, and **MSSQL** using a dialect-neutral `.nsb.zst` streaming tuple wire format (`TupleZstdCodec`).
2. **Incremental-Forever Deltas**: After the initial base backup, subsequent backups capture only row-level mutations via `BackupJournalManager` and `DeltaEngine`—minimizing database load and storage bandwidth.
3. **Content-Addressed File Deduplication**: Uploaded files are deduplicated into a shared `BlobPoolManager` so unchanged assets are never uploaded twice.
4. **Dual Targets (Local & S3 Offload)**: Write backups to local disk, S3-compatible storage (AWS S3, Cloudflare R2, MinIO via zero-SDK SigV4 with `SsrfGuard`), or both simultaneously.
5. **Off-DB Synthetic Compaction**: `SyntheticCompactor` folds long delta chains into standalone base archives entirely off the live database.
6. **GFS Retention & Pinning**: `RetentionEngine` supports `keepLast`, `maxAgeDays`, and Grandfather-Father-Son (`keepDaily`, `keepWeekly`, `keepMonthly`) policies with compact-before-prune safety and pin exemptions.
7. **GDPR Art. 17 Compliance Erasure**: `ComplianceErasureService` provides two-tier erasure—live deletion/anonymization with cryptographic certificates (Tier 1) plus deep rewriting of historical backup archives (Tier 2)—and full tenant offboarding (`purge-tenant`).
8. **Smart Restore & Cold Host DR**: Restore individual tenants online via API/Admin UI or perform full cold-host disaster recovery from local disk or S3 via CLI before the server boots, automatically honoring active PostgreSQL/MSSQL bindings in `system._db_configs` and advancing backup timelines (`tlN`).

---

## 3-Tier Backup Configuration

Backup settings follow a strict security-first 3-tier hierarchy (`BackupConfigService`):

| Tier | Scope | Source | Settings |
| :--- | :--- | :--- | :--- |
| **Tier 1** | Host Infrastructure | `.env` **only** (read-only via API/UI) | `NODESTACK_BACKUP_DIR`, `NODESTACK_BACKUP_PREFER_REPLICA`, `NODESTACK_S3_ALLOWED_INTERNAL_HOSTS` |
| **Tier 2** | Storage Targets & S3 Credentials | `.env` overrides DB (encrypted via `ISecretVault` when stored in DB) | `NODESTACK_BACKUP_TARGETS` (`local`, `s3`, or `local,s3`), `NODESTACK_BACKUP_S3_*` (falls back to `NODESTACK_S3_*`) |
| **Tier 3** | Retention & Host Schedules | Database (`system._params`) | `retention` (`keepLast`, `maxAgeDays`, `keepDaily`, `keepWeekly`, `keepMonthly`, `compactEveryDeltas`), `includeFiles`, `includeEphemeralTables`, and host backup cron schedules |

> [!TIP]
> When Tier 2 variables are defined in `.env`, the Admin UI displays them as environment-locked and `PUT /api/v1/control/backups/config` rejects mutations with `409 Conflict`. When unset in `.env`, S3 secrets can be configured in the Admin UI and are stored encrypted at rest via `ISecretVault` (always returned as `[REDACTED]`).

---

## Admin UI & Topology Visualizer

The embedded Admin Console (`http://localhost:8090/_/`) provides dedicated views for both scopes:

* **Tenant Backups** (per-application sidebar): Create full or incremental backups, monitor live job progress, inspect chronological backup chains in the interactive **Topology Visualizer**, trigger compaction/GC, manage GDPR erasure certificates, restore tenant state, and copy ready-to-run CLI restore commands with 1 click.
* **Host Backups & Config** (global **Config** navigation / Command Palette): Manage full-host backups (covering `system.db` plus all tenants), configure Tier 2 S3 targets and Tier 3 retention policies, test S3 connectivity, and create recurring host backup schedules. Host-linked child snapshots are automatically hidden from tenant lists and cascade-deleted with their parent host backup.

---

## Client SDK (`nodestack-client`)

Access backups via `client.backups`, `client.datastore.backups` (tenant Data Plane), or `client.controlPlane.backups` (host Control Plane):

```typescript
import NodeStackClient from 'nodestack-client';

const client = new NodeStackClient('http://localhost:8090');
await client.admins.authWithPassword('admin@example.com', 'AdminPassword123!');

// 1. Create a tenant backup (incremental by default; pass wait: true to await completion)
const job = await client.backups.create({
  label: 'Pre-Migration Checkpoint',
  targets: ['local', 's3'],
  pin: true,
  wait: true,
});

// 2. List tenant backups across Local & S3 targets
const list = await client.backups.list({ source: 'all' });

// 3. Compact delta chains or run retention garbage collection
await client.backups.compact({ wait: true });
await client.backups.gc({
  policy: { keepLast: 7, maxAgeDays: 30, keepDaily: 7, keepWeekly: 4 },
  wait: true,
});

// 4. Smart restore a tenant backup (Super-Admin)
const restored = await client.backups.restore(list.items[0].id, {
  source: 'local',
  includeFiles: true,
  confirm: true,
});

// 5. Control Plane: host backups, config, and recurring host schedules
const cfg = await client.controlPlane.backups.getConfig();
const hostJob = await client.controlPlane.backups.createHost({ label: 'Nightly Host', wait: true });
await client.controlPlane.backups.createSchedule({
  name: 'Daily Full-Host Offload',
  cronExpression: '0 2 * * *',
  timezone: 'UTC',
  targets: ['local', 's3'],
});
```

---

## CLI Commands (`nodestack backups`)

All backup, compaction, retention, compliance erasure, and disaster recovery operations are available via the CLI:

```bash
# Create a tenant or full-host backup
npx @nodestackapp/server backups create --scope tenant --tenant default --label "Pre-Deploy"
npx @nodestackapp/server backups create --scope host --targets local,s3 --pin

# Force a full base snapshot instead of an incremental delta
npx @nodestackapp/server backups create --scope tenant --tenant shop --full

# List and inspect backups
npx @nodestackapp/server backups list --source all
npx @nodestackapp/server backups inspect <backup-id> --source local --limit 50

# Smart Restore (Tenant or Cold Host DR from local disk or S3)
npx @nodestackapp/server backups restore <backup-id> --scope tenant --tenant default --yes
npx @nodestackapp/server backups restore --scope host --source s3 --latest --yes

# Synthetic compaction & GFS retention garbage collection
npx @nodestackapp/server backups compact --scope tenant --tenant default
npx @nodestackapp/server backups gc --scope host --keep-last 7 --keep-daily 7 --keep-weekly 4 --keep-monthly 12

# GDPR Art. 17 compliance erasure & deep archive scrub
npx @nodestackapp/server backups scrub --tenant default --collection _users --record-id usr_01J... --anonymize-related orders:userId --yes

# Permanently purge all backups & blobs for an offboarded tenant
npx @nodestackapp/server backups purge-tenant legacy-app --reason "Tenant offboarding" --yes

# Verify S3 storage connectivity and SigV4 credentials
npx @nodestackapp/server backups test-s3
```
