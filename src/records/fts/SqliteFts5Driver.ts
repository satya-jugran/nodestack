import { DatabaseService } from '../../database/DatabaseService';
import { CollectionModel } from '../../schema/models/Collection';
import { SchemaField } from '../../schema/models/Field';
import { FtsQueryOptions, IFtsDriver } from './IFtsDriver';
import {
  FTS_SCORE_ALIAS,
  FTS_SNIPPET_ALIAS,
  FTS_SNIPPET_FIELD_PREFIX,
  getFtsFields,
  getFtsTableName,
  sanitizeFtsQuery,
} from './FtsHelpers';

export class SqliteFts5Driver implements IFtsDriver {
  constructor(private db: DatabaseService) {}

  public async hasFtsIndex(collectionName: string): Promise<boolean> {
    const tableName = getFtsTableName(collectionName);
    const row = await this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get<{ name: string }>(tableName);
    return Boolean(row?.name);
  }

  public async getFtsIndexColumns(collectionName: string): Promise<string[]> {
    const tableName = getFtsTableName(collectionName);
    try {
      const rows = await this.db.prepare(`PRAGMA table_info("${tableName}")`).all<{ name: string }>();
      return (rows || []).map((r: any) => r.name).filter((n: any) => n !== 'id');
    } catch {
      return [];
    }
  }

  private resolveTokenizer(options?: Record<string, any>): string {
    const rawTokenizer =
      options?.ftsTokenizer ||
      (options?.ftsLanguage && options.ftsLanguage !== 'english' ? 'unicode61' : 'porter unicode61');
    return String(rawTokenizer).replace(/[^a-zA-Z0-9_\s]/g, '').trim() || 'porter unicode61';
  }

  public async getFtsTokenizer(collectionName: string): Promise<string | null> {
    const tableName = getFtsTableName(collectionName);
    try {
      const row = await this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get<{ sql: string }>(tableName);
      if (!row?.sql) return null;
      const match = row.sql.match(/tokenize\s*=\s*['"]?([^'",\)]+?)['"]?(?:\s*[,)]|$)/i);
      return match ? match[1].trim() : null;
    } catch {
      return null;
    }
  }

  public async syncCollection(col: CollectionModel): Promise<void> {
    const ftsFields = getFtsFields(col);
    const ftsTable = getFtsTableName(col.name);

    if (ftsFields.length === 0) {
      if (await this.hasFtsIndex(col.name)) {
        await this.dropCollectionFts(col.name);
      }
      return;
    }

    const fieldNames = ftsFields.map((f) => f.name);
    const existingColumns = await this.getFtsIndexColumns(col.name);

    const hasIndex = await this.hasFtsIndex(col.name);
    const targetTokenizer = this.resolveTokenizer(col.options);
    const existingTokenizer = hasIndex ? await this.getFtsTokenizer(col.name) : null;

    const columnsMatch =
      hasIndex &&
      existingColumns.length === fieldNames.length &&
      existingColumns.every(
        (colName: string, idx: number) => colName.toLowerCase() === fieldNames[idx].toLowerCase()
      );

    const tokenizerMatches = hasIndex && existingTokenizer === targetTokenizer;

    if (columnsMatch && tokenizerMatches) {
      await this.createTriggers(col.name, ftsTable, fieldNames);
      await this.reconcile(col.name, ftsTable, fieldNames);
      return;
    }

    await this.db.transaction(async () => {
      await this.dropCollectionFts(col.name);
      await this.createFtsTableAndTriggers(col.name, ftsTable, fieldNames, col.options);
    });
  }

  public async reconcile(
    collectionName: string,
    ftsTable?: string,
    fieldNames?: string[]
  ): Promise<{ drifted: boolean; repaired: boolean }> {
    const table = ftsTable || getFtsTableName(collectionName);
    const cols = fieldNames || (await this.getFtsIndexColumns(collectionName));
    if (!cols || cols.length === 0) return { drifted: false, repaired: false };

    try {
      const baseCountRow = await this.db
        .prepare(`SELECT COUNT(*) as count FROM "${collectionName}"`)
        .get<{ count: number }>();
      const ftsCountRow = await this.db
        .prepare(`SELECT COUNT(*) as count FROM "${table}"`)
        .get<{ count: number }>();
      const baseCount = Number(baseCountRow?.count || 0);
      const ftsCount = Number(ftsCountRow?.count || 0);

      if (baseCount !== ftsCount) {
        await this.rebuildIndex(collectionName);
        return { drifted: true, repaired: true };
      }

      if (baseCount > 0) {
        const colConditions = cols.map((c) => `(b."${c}" IS NOT f."${c}")`);
        const whereClause = ['f.id IS NULL', ...colConditions].join(' OR ');
        const mismatch = await this.db
          .prepare(
            `SELECT 1 as mismatch FROM "${collectionName}" b LEFT JOIN "${table}" f ON b.id = f.id WHERE ${whereClause} LIMIT 1`
          )
          .get<{ mismatch: number }>();

        if (mismatch) {
          await this.rebuildIndex(collectionName);
          return { drifted: true, repaired: true };
        }
      }
    } catch {
      // ignore
    }
    return { drifted: false, repaired: false };
  }

  public async dropCollectionFts(collectionName: string): Promise<void> {
    const ftsTable = getFtsTableName(collectionName);
    try {
      await this.db.exec(`DROP TRIGGER IF EXISTS "${ftsTable}_ai";`);
      await this.db.exec(`DROP TRIGGER IF EXISTS "${ftsTable}_au";`);
      await this.db.exec(`DROP TRIGGER IF EXISTS "${ftsTable}_ad";`);
      await this.db.exec(`DROP TABLE IF EXISTS "${ftsTable}";`);
    } catch {
      // ignore
    }
  }

  public async rebuildIndex(collectionName: string): Promise<void> {
    const ftsTable = getFtsTableName(collectionName);
    const existingColumns = await this.getFtsIndexColumns(collectionName);
    if (existingColumns.length === 0) return;

    const quotedCols = existingColumns.map((c: any) => `"${c}"`).join(', ');
    await this.db.transaction(async () => {
      await this.db.exec(`DELETE FROM "${ftsTable}";`);
      await this.db.exec(`
        INSERT INTO "${ftsTable}" (id, ${quotedCols})
        SELECT id, ${quotedCols} FROM "${collectionName}";
      `);
    });
  }

  public buildSnippetSelect(
    ftsTable: string,
    ftsFields: SchemaField[],
    options: FtsQueryOptions = {}
  ): string {
    const tag =
      (options.snippetTag ? String(options.snippetTag).replace(/[^a-zA-Z0-9_-]/g, '') : '') || 'mark';
    const startTag = `<${tag}>`;
    const endTag = `</${tag}>`;
    const length = Math.max(5, Math.min(100, Number(options.snippetLength) || 15));
    const rawEllipsis =
      options.snippetEllipsis !== undefined && typeof options.snippetEllipsis === 'string'
        ? options.snippetEllipsis
        : '...';
    const ellipsis = rawEllipsis.replace(/'/g, "''");

    const selects: string[] = [
      `bm25("${ftsTable}") AS "${FTS_SCORE_ALIAS}"`,
      `snippet("${ftsTable}", -1, '${startTag}', '${endTag}', '${ellipsis}', ${length}) AS "${FTS_SNIPPET_ALIAS}"`,
    ];

    ftsFields.forEach((field, idx) => {
      const colIdx = idx + 1;
      selects.push(
        `snippet("${ftsTable}", ${colIdx}, '${startTag}', '${endTag}', '${ellipsis}', ${length}) AS "${FTS_SNIPPET_FIELD_PREFIX}${field.name}"`
      );
    });

    return selects.join(', ');
  }

  public buildSearchPredicate(
    ftsTable: string,
    _ftsFields: SchemaField[],
    searchTerm: string,
    _options?: FtsQueryOptions
  ): { clause: string; params: any[] } {
    return {
      clause: `${this.db.dialect.quoteIdentifier(ftsTable)} MATCH ?`,
      params: [sanitizeFtsQuery(searchTerm)],
    };
  }

  private async createFtsTableAndTriggers(
    collectionName: string,
    ftsTable: string,
    fieldNames: string[],
    options?: Record<string, any>
  ): Promise<void> {
    const quotedCols = fieldNames.map((c) => `"${c}"`).join(', ');
    const safeTokenizer = this.resolveTokenizer(options);

    await this.db.transaction(async () => {
      await this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS "${ftsTable}" USING fts5(
          id UNINDEXED,
          ${quotedCols},
          tokenize = '${safeTokenizer}'
        );
      `);

      await this.db.exec(`
        INSERT INTO "${ftsTable}" (id, ${quotedCols})
        SELECT id, ${quotedCols} FROM "${collectionName}";
      `);

      await this.createTriggers(collectionName, ftsTable, fieldNames);
    });
  }

  private async createTriggers(
    collectionName: string,
    ftsTable: string,
    fieldNames: string[]
  ): Promise<void> {
    const quotedCols = fieldNames.map((c) => `"${c}"`).join(', ');
    const newQuotedCols = fieldNames.map((c) => `new."${c}"`).join(', ');

    await this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS "${ftsTable}_ai" AFTER INSERT ON "${collectionName}" BEGIN
        INSERT INTO "${ftsTable}" (id, ${quotedCols}) VALUES (new.id, ${newQuotedCols});
      END;
    `);

    await this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS "${ftsTable}_ad" AFTER DELETE ON "${collectionName}" BEGIN
        DELETE FROM "${ftsTable}" WHERE id = old.id;
      END;
    `);

    await this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS "${ftsTable}_au" AFTER UPDATE ON "${collectionName}" BEGIN
        DELETE FROM "${ftsTable}" WHERE id = old.id;
        INSERT INTO "${ftsTable}" (id, ${quotedCols}) VALUES (new.id, ${newQuotedCols});
      END;
    `);
  }
}
