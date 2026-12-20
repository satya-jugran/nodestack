import type { IDatabaseDriver } from '../drivers/IDatabaseDriver';
import { slugifyResourceName } from '../../../../kernel/resourceId';

export interface DialectColumnTypes {
  readonly pk: string;
  readonly unq: string;
  readonly idx: string;
  readonly txt: string;
  readonly bool: string;
  readonly num: string;
  readonly date: string;
}

export function getDialectTypes(driver: IDatabaseDriver): DialectColumnTypes {
  const dialect = driver.dialect;
  return {
    pk: dialect.mapFieldType('text', { isPrimaryKey: true }),
    unq: dialect.mapFieldType('text', { isUnique: true }),
    idx: dialect.mapFieldType('text', { isIndexed: true }),
    txt: dialect.mapFieldType('text'),
    bool: dialect.mapFieldType('bool'),
    num: dialect.mapFieldType('number'),
    date: dialect.mapFieldType('date'),
  };
}

/**
 * Safely executes a DDL statement, ignoring already-exists errors on idempotent upgrades.
 */
export async function execIgnoreError(driver: IDatabaseDriver, sql: string): Promise<void> {
  try {
    await driver.exec(sql);
  } catch {
    // Expected when column/index already exists during idempotent migration runs
  }
}

/**
 * Adds a column to an existing table across SQLite, PostgreSQL, MySQL, and MSSQL.
 */
export async function addColumnIfMissing(
  driver: IDatabaseDriver,
  table: string,
  columnName: string,
  columnDef: string
): Promise<void> {
  const dialect = driver.dialect;
  if (dialect.name === 'sqlite') {
    await execIgnoreError(driver, `ALTER TABLE ${table} ADD COLUMN ${columnName} ${columnDef}`);
    return;
  }
  if (dialect.name === 'postgres') {
    await execIgnoreError(
      driver,
      `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${columnName}" ${columnDef}`
    );
    return;
  }
  await execIgnoreError(driver, dialect.addColumnSql(table, `${columnName} ${columnDef}`));
}

/**
 * Creates an index safely across dialects, applying PostgreSQL identifier quoting when needed.
 */
export async function createIndexSafe(
  driver: IDatabaseDriver,
  indexName: string,
  table: string,
  columns: string,
  unique = false
): Promise<void> {
  const dialect = driver.dialect;
  const cols =
    dialect.name === 'postgres'
      ? columns
          .split(',')
          .map((part) => {
            const trimmed = part.trim();
            const match = /^"?([a-zA-Z0-9_]+)"?(\s+(?:ASC|DESC))?$/i.exec(trimmed);
            if (!match) return trimmed;
            return `"${match[1]}"${match[2] || ''}`;
          })
          .join(', ')
      : columns;
  await execIgnoreError(driver, dialect.createIndexIfNotExists(indexName, table, cols, unique));
}

/**
 * Backfills canonical slug names and display names on resource tables (`_flows`, `_cron_schedules`)
 * before creating a unique index on `name`.
 */
export async function normalizeCanonicalResourceNames(
  driver: IDatabaseDriver,
  table: string,
  fallbackPrefix: string
): Promise<void> {
  try {
    const allRows =
      (await driver.prepare(`SELECT id, name, displayName FROM ${table} ORDER BY created ASC`).all<any>()) || [];
    const canonicalOwners = new Map<string, string>();
    const used = new Set<string>();

    for (const row of allRows) {
      const rawName = String(row.name || '').trim();
      if (/^[a-z][a-z0-9_-]{0,62}$/.test(rawName) && !canonicalOwners.has(rawName)) {
        canonicalOwners.set(rawName, row.id);
        used.add(rawName);
      }
    }

    for (const row of allRows) {
      const rawName = String(row.name || '').trim();
      const displayName = String(row.displayName || '').trim() || rawName || row.id;
      let candidate: string;
      if (canonicalOwners.get(rawName) === row.id) {
        candidate = rawName;
      } else {
        const isCanonical = /^[a-z][a-z0-9_-]{0,62}$/.test(rawName);
        const base = isCanonical
          ? rawName
          : slugifyResourceName(rawName || row.id, fallbackPrefix);
        candidate = base;
        let suffix = 2;
        while (used.has(candidate)) {
          candidate = `${base.slice(0, 58)}-${suffix++}`;
        }
        used.add(candidate);
      }

      if (candidate !== rawName || !row.displayName) {
        await driver
          .prepare(`UPDATE ${table} SET name = ?, displayName = ? WHERE id = ?`)
          .run(candidate, displayName, row.id);
      }
    }
  } catch {
    // Ignore when table does not yet have legacy rows
  }
}
