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
} from './FtsHelpers';

export class PostgresFtsDriver implements IFtsDriver {
  constructor(private db: DatabaseService) {}

  private getSchemaName(): string | undefined {
    const schema = typeof this.db.getSchemaName === 'function' ? this.db.getSchemaName() : undefined;
    if (!schema || typeof schema !== 'string') return undefined;
    const clean = schema.trim();
    if (!clean || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(clean)) return undefined;
    return clean;
  }

  private qualifyIdentifier(identifier: string): string {
    const quoted = `"${identifier.replace(/"/g, '""')}"`;
    const schema = this.getSchemaName();
    return schema ? `"${schema}".${quoted}` : quoted;
  }

  /**
   * Executes a best-effort DDL statement inside a nested transaction (SAVEPOINT
   * when already inside an outer PostgreSQL transaction) so a failure never
   * leaves the outer PostgreSQL transaction in an aborted state.
   */
  private async execIgnoreInSavepoint(sql: string): Promise<void> {
    try {
      if (typeof this.db.transaction === 'function') {
        await this.db.transaction(async () => {
          await this.db.exec(sql);
        });
      } else {
        await this.db.exec(sql);
      }
    } catch {
      // Savepoint rolled back cleanly; outer transaction remains healthy
    }
  }

  private resolveLanguage(lang?: string): string {
    if (lang && typeof lang === 'string') {
      const clean = lang.trim().toLowerCase();
      if (/^[a-z_]{2,20}$/.test(clean)) {
        return clean;
      }
    }
    return 'english';
  }

  public async hasFtsIndex(collectionName: string): Promise<boolean> {
    const tableName = getFtsTableName(collectionName);
    const row = await this.db.get<{ table_name: string }>(
      'SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?',
      tableName
    );
    return Boolean(row?.table_name);
  }

  public async getFtsIndexColumns(collectionName: string): Promise<string[]> {
    const tableName = getFtsTableName(collectionName);
    try {
      const rows = await this.db.all<{ column_name: string }>(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position ASC',
        tableName
      );
      return (rows || [])
        .map((r: any) => r.column_name)
        .filter((n: any) => n !== 'id' && n !== 'search_vector');
    } catch {
      return [];
    }
  }

  public async getFtsIndexLanguage(collectionName: string): Promise<string | null> {
    const ftsTable = getFtsTableName(collectionName);
    const syncFnName = `${ftsTable}_sync`;
    try {
      // 1. Try checking table comment first if stored
      const commentRow = await this.db.get<{ comment: string }>(
        `SELECT obj_description(c.oid, 'pg_class') as comment
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema() AND c.relname = ?`,
        ftsTable
      );
      if (commentRow?.comment && commentRow.comment.startsWith('ftsLanguage:')) {
        return this.resolveLanguage(commentRow.comment.slice('ftsLanguage:'.length));
      }

      // 2. Inspect trigger function definition in pg_proc
      const procRow = await this.db.get<{ prosrc: string }>(
        `SELECT p.prosrc
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = current_schema() AND p.proname = ?`,
        syncFnName
      );
      if (procRow?.prosrc) {
        const match = procRow.prosrc.match(/to_tsvector\(\s*'([a-z_]+)'/i);
        if (match && match[1]) {
          return this.resolveLanguage(match[1]);
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  public async resolveCollectionLanguage(collectionName: string): Promise<string> {
    // 1. Inspect existing FTS index / trigger function definition (preserves configured or legacy 'simple' language)
    const indexLang = await this.getFtsIndexLanguage(collectionName);
    if (indexLang) {
      return indexLang;
    }

    // 2. Query configured collection options from _collections table
    try {
      const row = await this.db.get<{ options: string | Record<string, any> }>(
        `SELECT options FROM ${this.qualifyIdentifier('_collections')} WHERE name = ?`,
        collectionName
      );
      if (row?.options) {
        const opts = typeof row.options === 'string' ? JSON.parse(row.options) : row.options;
        if (opts?.ftsLanguage) {
          return this.resolveLanguage(opts.ftsLanguage);
        }
      }
    } catch {
      // ignore
    }

    // 3. Fallback default
    return 'english';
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
    const targetLang = this.resolveLanguage(col.options?.ftsLanguage);
    const existingLang = hasIndex ? await this.getFtsIndexLanguage(col.name) : null;

    const columnsMatch =
      hasIndex &&
      existingColumns.length === fieldNames.length &&
      existingColumns.every((colName, idx) => colName.toLowerCase() === fieldNames[idx].toLowerCase());

    const languageMatches = hasIndex && existingLang === targetLang;

    if (columnsMatch && languageMatches) {
      await this.reconcile(col.name, ftsTable, fieldNames, targetLang);
      return;
    }

    await this.db.transaction(async () => {
      await this.dropCollectionFts(col.name);
      await this.createFtsTableAndTriggers(col.name, ftsTable, fieldNames, targetLang);
    });
  }

  public async reconcile(
    collectionName: string,
    ftsTable?: string,
    fieldNames?: string[],
    lang?: string
  ): Promise<{ drifted: boolean; repaired: boolean }> {
    const table = ftsTable || getFtsTableName(collectionName);
    const cols = fieldNames || (await this.getFtsIndexColumns(collectionName));
    if (!cols || cols.length === 0) return { drifted: false, repaired: false };

    const effectiveLang = lang
      ? this.resolveLanguage(lang)
      : await this.resolveCollectionLanguage(collectionName);

    const baseTableRef = this.qualifyIdentifier(collectionName);
    const ftsTableRef = this.qualifyIdentifier(table);

    try {
      const baseCountRow = await this.db.get<{ count: string | number }>(`SELECT COUNT(*) as count FROM ${baseTableRef}`);
      const ftsCountRow = await this.db.get<{ count: string | number }>(`SELECT COUNT(*) as count FROM ${ftsTableRef}`);
      const baseCount = Number(baseCountRow?.count || 0);
      const ftsCount = Number(ftsCountRow?.count || 0);

      if (baseCount !== ftsCount) {
        await this.rebuildIndex(collectionName, effectiveLang);
        return { drifted: true, repaired: true };
      }

      if (baseCount > 0) {
        const colConditions = cols.map((c) => `(b."${c}" IS DISTINCT FROM f."${c}")`);
        const whereClause = ['f.id IS NULL', ...colConditions].join(' OR ');
        const mismatch = await this.db.get(
          `SELECT 1 as mismatch FROM ${baseTableRef} b LEFT JOIN ${ftsTableRef} f ON b.id = f.id WHERE ${whereClause} LIMIT 1`
        );

        if (mismatch) {
          await this.rebuildIndex(collectionName, effectiveLang);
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
    const baseTableRef = this.qualifyIdentifier(collectionName);
    const ftsTableRef = this.qualifyIdentifier(ftsTable);
    const fnRef = this.qualifyIdentifier(`${ftsTable}_sync`);

    await this.execIgnoreInSavepoint(`DROP TRIGGER IF EXISTS "${ftsTable}_trg" ON ${baseTableRef};`);
    await this.execIgnoreInSavepoint(`DROP FUNCTION IF EXISTS ${fnRef}() CASCADE;`);
    await this.execIgnoreInSavepoint(`DROP TABLE IF EXISTS ${ftsTableRef} CASCADE;`);
  }

  public async rebuildIndex(collectionName: string, lang?: string): Promise<void> {
    const ftsTable = getFtsTableName(collectionName);
    const existingColumns = await this.getFtsIndexColumns(collectionName);
    if (existingColumns.length === 0) return;

    const baseTableRef = this.qualifyIdentifier(collectionName);
    const ftsTableRef = this.qualifyIdentifier(ftsTable);
    const quotedCols = existingColumns.map((c) => `"${c}"`).join(', ');
    const vectorExpr = existingColumns
      .map((c) => `coalesce("${c}", '')`)
      .join(" || ' ' || ");

    const targetLang = lang
      ? this.resolveLanguage(lang)
      : await this.resolveCollectionLanguage(collectionName);

    await this.db.transaction(async () => {
      await this.db.exec(`DELETE FROM ${ftsTableRef};`);
      await this.db.exec(`
        INSERT INTO ${ftsTableRef} (id, search_vector, ${quotedCols})
        SELECT id, to_tsvector('${targetLang}', ${vectorExpr}), ${quotedCols} FROM ${baseTableRef};
      `);
      await this.db.exec(`COMMENT ON TABLE ${ftsTableRef} IS 'ftsLanguage:${targetLang}';`);
    });
  }

  public buildSnippetSelect(
    ftsTable: string,
    ftsFields: SchemaField[],
    options: FtsQueryOptions = {}
  ): string {
    const tableRef = ftsTable === 'fts' || ftsTable.startsWith('_fts_') ? 'fts' : `"${ftsTable}"`;
    const length = Math.max(5, Math.min(100, Number(options.snippetLength) || 100));
    const firstField = ftsFields[0]?.name || 'id';

    const selects: string[] = [
      `1.0 AS "${FTS_SCORE_ALIAS}"`,
      `SUBSTRING(coalesce(${tableRef}."${firstField}", ''), 1, ${length}) AS "${FTS_SNIPPET_ALIAS}"`,
    ];

    ftsFields.forEach((field) => {
      selects.push(
        `SUBSTRING(coalesce(${tableRef}."${field.name}", ''), 1, ${length}) AS "${FTS_SNIPPET_FIELD_PREFIX}${field.name}"`
      );
    });

    return selects.join(', ');
  }

  public buildSearchPredicate(
    ftsTable: string,
    ftsFields: SchemaField[],
    searchTerm: string,
    options?: FtsQueryOptions
  ): { clause: string; params: any[] } {
    const lang = this.resolveLanguage(options?.ftsLanguage);
    const tableRef = ftsTable === 'fts' || ftsTable.startsWith('_fts_') ? 'fts' : this.db.dialect.quoteIdentifier(ftsTable);
    return {
      clause: `${tableRef}.search_vector @@ plainto_tsquery('${lang}', ?)`,
      params: [searchTerm],
    };
  }

  private async createFtsTableAndTriggers(
    collectionName: string,
    ftsTable: string,
    fieldNames: string[],
    lang?: string
  ): Promise<void> {
    const safeLang = this.resolveLanguage(lang);
    const baseTableRef = this.qualifyIdentifier(collectionName);
    const ftsTableRef = this.qualifyIdentifier(ftsTable);
    const fnRef = this.qualifyIdentifier(`${ftsTable}_sync`);
    const quotedCols = fieldNames.map((c) => `"${c}" TEXT`).join(', ');
    const vectorExpr = fieldNames
      .map((c) => `coalesce("${c}", '')`)
      .join(" || ' ' || ");

    await this.db.transaction(async () => {
      await this.db.exec(`
        CREATE TABLE IF NOT EXISTS ${ftsTableRef} (
          id TEXT PRIMARY KEY,
          search_vector tsvector,
          ${quotedCols}
        );
        CREATE INDEX IF NOT EXISTS "idx_${ftsTable}_vec" ON ${ftsTableRef} USING GIN(search_vector);
        COMMENT ON TABLE ${ftsTableRef} IS 'ftsLanguage:${safeLang}';
      `);

      const colNames = fieldNames.map((c) => `"${c}"`).join(', ');
      await this.db.exec(`
        INSERT INTO ${ftsTableRef} (id, search_vector, ${colNames})
        SELECT id, to_tsvector('${safeLang}', ${vectorExpr}), ${colNames} FROM ${baseTableRef};
      `);

      // Trigger function
      await this.db.exec(`
        CREATE OR REPLACE FUNCTION ${fnRef}() RETURNS trigger AS $$
        BEGIN
          IF (TG_OP = 'DELETE') THEN
            DELETE FROM ${ftsTableRef} WHERE id = OLD.id;
            RETURN OLD;
          ELSIF (TG_OP = 'UPDATE') THEN
            DELETE FROM ${ftsTableRef} WHERE id = OLD.id;
            INSERT INTO ${ftsTableRef} (id, search_vector, ${colNames})
            VALUES (NEW.id, to_tsvector('${safeLang}', ${fieldNames.map((c) => `coalesce(NEW."${c}", '')`).join(" || ' ' || ")}), ${fieldNames.map((c) => `NEW."${c}"`).join(', ')});
            RETURN NEW;
          ELSIF (TG_OP = 'INSERT') THEN
            INSERT INTO ${ftsTableRef} (id, search_vector, ${colNames})
            VALUES (NEW.id, to_tsvector('${safeLang}', ${fieldNames.map((c) => `coalesce(NEW."${c}", '')`).join(" || ' ' || ")}), ${fieldNames.map((c) => `NEW."${c}"`).join(', ')});
            RETURN NEW;
          END IF;
          RETURN NULL;
        END;
        $$ LANGUAGE plpgsql;

        CREATE TRIGGER "${ftsTable}_trg"
        AFTER INSERT OR UPDATE OR DELETE ON ${baseTableRef}
        FOR EACH ROW EXECUTE FUNCTION ${fnRef}();
      `);
    });
  }
}
