---
sidebar_position: 3
id: backup-and-recovery
title: Backup & Recovery
description: Automated incremental-forever backups, S3 offload, retention policies, and Cold Host disaster recovery
---

# Backup & Recovery

Starting in **v3.1.0**, NodeStack ships with a built-in **Incremental-Forever Backup & Smart Restore Engine** that works across **SQLite**, **PostgreSQL**, and **Microsoft SQL Server (MSSQL)** with optional S3/R2/MinIO offload. See the [Backups & Smart Restore Guide](../core-concepts/backups.md) for the complete architecture, API, and SDK reference.

---

## 1. Automated Backups with S3 Offload (Recommended)

Configure backup storage targets in your environment (`.env`) or via the Admin UI (**Config → Host Backups**):

```bash
# Tier 1: Host infrastructure (.env only)
NODESTACK_BACKUP_DIR=/var/backups/nodestack

# Tier 2: Targets & S3-compatible offload (AWS S3, Cloudflare R2, MinIO)
NODESTACK_BACKUP_TARGETS=local,s3
NODESTACK_BACKUP_S3_BUCKET=my-nodestack-backups
NODESTACK_BACKUP_S3_REGION=us-east-1
NODESTACK_BACKUP_S3_ENDPOINT=https://s3.amazonaws.com
NODESTACK_BACKUP_S3_ACCESS_KEY_ID=AKIA...
NODESTACK_BACKUP_S3_SECRET_ACCESS_KEY=...
NODESTACK_BACKUP_S3_PREFIX=backups
```

Verify S3 connectivity and run an initial full-host backup:

```bash
npx @nodestackapp/server backups test-s3
npx @nodestackapp/server backups create --scope host --targets local,s3 --label "Baseline"
```

### Scheduling & Retention

* **Host Backup Schedules**: Configure recurring full-host schedules in the Admin UI under **Config → Host Backups** (or via `POST /api/v1/control/backups/schedules`). Host schedules automatically enforce your global Tier 3 retention policy (`keepLast`, `maxAgeDays`, GFS `keepDaily` / `keepWeekly` / `keepMonthly`) and compact delta chains off-DB before pruning.
* **Tenant Backup Schedules**: Create per-tenant recurring schedules with `targetType: 'backup'` in the **Schedules** view or via `client.cron.createSchedule(...)`.

---

## 2. Cold Host Disaster Recovery (DR)

To restore an entire NodeStack host onto a fresh machine from local disk or S3 before starting the server:

1. Stop any running NodeStack process:
   ```bash
   sudo systemctl stop nodestack
   ```
2. Ensure your environment variables (`NODESTACK_DATA_DIR`, `NODESTACK_JWT_SECRET`, and `NODESTACK_BACKUP_S3_*` if restoring from S3) are set.
3. Run Cold Host DR restore via CLI:
   ```bash
   # Restore the latest full-host backup from S3
   npx @nodestackapp/server backups restore --scope host --source s3 --latest --yes

   # Or restore a specific backup ID from local storage
   npx @nodestackapp/server backups restore <backup-id> --scope host --source local --yes
   ```
   > [!NOTE]
   > If you are restoring onto a new environment with a rotated JWT or API-key secret, pass `--allow-secret-mismatch`. To keep source `_db_configs` connection pointers verbatim during host restore, pass `--preserve-db-configs`.
4. Start the NodeStack service:
   ```bash
   sudo systemctl start nodestack
   ```

---

## 3. Manual SQLite File-Level Backup (Fallback)

If you run single-node embedded SQLite and want an additional OS-level file copy outside NodeStack's backup engine, SQLite WAL mode supports safe online backups via `sqlite3`:

```bash
sqlite3 ./.nodestack/data/data.db "VACUUM INTO './backups/data-$(date +%Y%m%d%H%M).db';"
tar -czf "./backups/storage-$(date +%Y%m%d%H%M).tar.gz" -C ./.nodestack/data/storage .
```

To restore a raw SQLite copy manually, stop NodeStack, replace `data.db`, remove stale `data.db-wal` and `data.db-shm` files, restore `storage/`, and restart the service.
