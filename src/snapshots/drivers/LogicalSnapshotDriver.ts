import * as fs from 'fs';
import * as path from 'path';
import { DatabaseService } from '../../database/DatabaseService';
import { ISnapshotDriver } from './ISnapshotDriver';
import { DatabaseMigrationService } from '../../database/migration/DatabaseMigrationService';
import { ViewQueryValidator } from '../../schema/ViewQueryValidator';
import { SchemaService } from '../../schema/SchemaService';

export class LogicalSnapshotDriver implements ISnapshotDriver {
  constructor(private db: DatabaseService) {}

  public async captureSnapshot(targetDir: string): Promise<{ dbSizeBytes: number }> {
    const dumpFile = path.join(targetDir, 'snapshot.json');
    const collections = await this.db.all<any>('SELECT * FROM _collections ORDER BY created ASC');
    const dump: Record<string, any[]> = {
      _collections: collections,
    };

    for (const col of collections) {
      if (col.type === 'view' || col.name === '_users') continue;
      try {
        const rows = await this.db.all<any>(`SELECT * FROM ${this.db.dialect.quoteIdentifier(col.name)}`);
        dump[col.name] = rows;
      } catch {
        dump[col.name] = [];
      }
    }

    // Capture standard system tables
    const systemTables = [
      '_admins',
      '_users',
      '_identities',
      '_params',
      '_webhooks',
      '_webhook_deliveries',
      '_api_keys',
      '_resource_access',
      '_roles',
      '_user_roles',
      '_user_permissions',
      '_audit_logs',
      '_logs',
      '_functions',
      '_function_logs',
      '_flows',
      '_flow_executions',
      '_queues',
      '_queue_messages',
      '_plugin_settings',
      '_cron_schedules',
      '_cron_runs',
    ];

    for (const table of systemTables) {
      try {
        const rows = await this.db.all<any>(`SELECT * FROM ${this.db.dialect.quoteIdentifier(table)}`);
        dump[table] = rows;
      } catch {
        // table might not exist
      }
    }

    const jsonStr = JSON.stringify(dump, null, 2);
    fs.writeFileSync(dumpFile, jsonStr, 'utf-8');

    return { dbSizeBytes: Buffer.byteLength(jsonStr, 'utf-8') };
  }

  public async restoreSnapshot(sourceDir: string): Promise<void> {
    const dumpFile = path.join(sourceDir, 'snapshot.json');
    if (!fs.existsSync(dumpFile)) {
      throw new Error(`Snapshot JSON file not found at ${dumpFile}`);
    }

    const data: Record<string, any[]> = JSON.parse(fs.readFileSync(dumpFile, 'utf-8'));
    const driver = this.db.getRootDriver();

    // 1. If _collections exists in data, ensure physical collection tables and indexes exist on the target
    const viewCols: any[] = [];
    if (Array.isArray(data._collections)) {
      for (const col of data._collections) {
        if (col.type === 'view') {
          viewCols.push(col);
          continue;
        }
        if (col.name === '_users') {
          continue;
        }
        try {
          await DatabaseMigrationService.ensurePhysicalCollectionTable(col, driver);
          await DatabaseMigrationService.ensureCollectionIndexes(col, driver);
        } catch {
          // ignore
        }
      }
    }

    const viewNames = new Set(viewCols.map((v: any) => v.name));

    // 2. Clear and restore tables and views inside a single transaction
    const authColNames = new Set<string>(['_users']);

    await driver.transaction(async (tx) => {
      const dialect = tx.dialect || this.db.dialect;
      const existingViewCols = Array.isArray(data._collections)
        ? await this.readExistingViewCollections(tx, dialect?.name)
        : [];

      for (const [table, rows] of Object.entries(data)) {
        if (!Array.isArray(rows) || viewNames.has(table)) continue;
        try {
          await DatabaseMigrationService.withPostgresSavepoint(
            tx,
            'nodestack_snapshot_table',
            async () => {
              await tx.exec(`DELETE FROM ${dialect.quoteIdentifier(table)}`);
              if (rows.length === 0) return;

              for (const row of rows) {
                await DatabaseMigrationService.insertOrUpdateRecord(table, row, tx);
              }
            },
            dialect?.name
          );
        } catch {
          // ignore restore errors on secondary tables
        }
      }

      // 3. Drop pre-existing views (including post-snapshot views) and recreate snapshot views
      // inside the same transaction so failures roll back _collections & data
      const preparedViews = this.prepareSnapshotViews(viewCols, dialect.name, authColNames);
      const viewsToDrop = this.mergeViewsForDrop(viewCols, existingViewCols);

      if (viewsToDrop.length > 0) {
        const sortedViewsToDrop = SchemaService.sortViewsTopologically(viewsToDrop, dialect.name);
        await DatabaseMigrationService.dropViewsInReverseOrder(tx, sortedViewsToDrop, dialect);
      }

      if (preparedViews.length > 0) {
        let pendingViews = [...preparedViews];
        let maxPasses = pendingViews.length + 1;
        let lastErr: any;

        while (pendingViews.length > 0 && maxPasses-- > 0) {
          const nextPending: typeof preparedViews = [];
          for (const { col, validatedSql } of pendingViews) {
            try {
              await DatabaseMigrationService.withPostgresSavepoint(
                tx,
                'nodestack_snapshot_view',
                async () => {
                  await tx.exec(dialect.dropViewIfExists(col.name));
                  await tx.exec(dialect.createViewSql(col.name, validatedSql));
                  await tx.prepare(`SELECT * FROM ${dialect.quoteIdentifier(col.name)} WHERE 1 = 0`).all();
                },
                dialect?.name
              );
            } catch (err: any) {
              lastErr = err;
              nextPending.push({ col, validatedSql });
            }
          }

          if (nextPending.length > 0 && (nextPending.length === pendingViews.length || maxPasses === 0)) {
            throw lastErr || new Error('Failed to restore view collections from snapshot');
          }
          pendingViews = nextPending;
        }
      }
    });
  }

  /** Reads view collections currently tracked in `_collections` before restore overwrites metadata. */
  private async readExistingViewCollections(tx: any, dialectName?: string): Promise<any[]> {
    const existingViewCols: any[] = [];
    try {
      await DatabaseMigrationService.withPostgresSavepoint(
        tx,
        'nodestack_snapshot_read_views',
        async () => {
          const stmt = tx.prepare("SELECT * FROM _collections WHERE type = 'view'");
          if (typeof stmt?.all !== 'function') return;
          const rows = await stmt.all();
          if (!Array.isArray(rows)) return;
          for (const col of rows) {
            if (col && col.type === 'view' && col.name) {
              existingViewCols.push(col);
            }
          }
        },
        dialectName
      );
    } catch {
      // _collections may not exist yet on a fresh target or minimal mock driver
    }
    return existingViewCols;
  }

  /** Validates and topologically orders snapshot view definitions for recreation. */
  private prepareSnapshotViews(
    viewCols: any[],
    dialectName: string,
    authColNames: Set<string>
  ): Array<{ col: any; validatedSql: string }> {
    if (viewCols.length === 0) return [];
    const sortedViews = SchemaService.sortViewsTopologically(viewCols, dialectName);
    return sortedViews.map((col) => {
      const opts = typeof col.options === 'string' ? JSON.parse(col.options || '{}') : (col.options || {});
      const viewQuery = ViewQueryValidator.resolveViewQuery(opts, dialectName);
      if (!viewQuery || !viewQuery.trim()) {
        throw new Error(`View '${col.name}' has no SQL query defined for dialect '${dialectName}'`);
      }
      const validatedSql = ViewQueryValidator.validate(viewQuery, dialectName, col.name, authColNames);
      return { col, validatedSql };
    });
  }

  /** Merges snapshot and live view metadata, preferring live definitions for dependency-safe drop order. */
  private mergeViewsForDrop(snapshotViews: any[], existingViews: any[]): any[] {
    const viewsByName = new Map<string, any>();
    for (const col of snapshotViews) {
      const key = String(col?.name || '').trim().toLowerCase();
      if (key) viewsByName.set(key, col);
    }
    for (const col of existingViews) {
      const key = String(col?.name || '').trim().toLowerCase();
      if (key) viewsByName.set(key, col);
    }
    return Array.from(viewsByName.values());
  }
}
