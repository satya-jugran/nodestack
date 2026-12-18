import type { DatabaseService } from '../../database/DatabaseService';
import type { CollectionModel } from '../../schema/models/Collection';
import type { SchemaField } from '../../schema/models/Field';
import { AppError, ConflictError } from '../../core/errors/AppError';
import { isReservedFtsFieldName } from '../../records/FtsService';

export interface RecreateViewOptions {
  inTransaction?: boolean;
  dependents?: CollectionModel[];
  allowDropOnIncompatibleReplace?: boolean;
  skipReplaceIfRenameOnly?: boolean;
}

/**
 * Executes physical table/view DDL mutations across SQLite, PostgreSQL, MySQL, and MSSQL,
 * including PostgreSQL SAVEPOINT-guarded view replacements.
 */
export class SchemaDdlExecutor {
  constructor(private readonly db: DatabaseService) {}

  public validateSchemaFields(schema: SchemaField[]): void {
    const names = new Set<string>();
    const reservedNames = new Set(['id', 'created', 'updated']);

    for (const f of schema) {
      const clean = f.name?.trim().toLowerCase();
      if (!clean || !/^[a-zA-Z0-9_]+$/.test(clean)) {
        throw new AppError(
          `Field name '${f.name}' is invalid. Only letters, numbers, and underscores allowed.`,
          400
        );
      }
      if ((f.fts === true || f.options?.fts === true) && (clean === 'rank' || clean === 'rowid')) {
        throw new ConflictError(
          `Field '${f.name}' cannot have FTS indexing enabled because it is a reserved SQLite FTS5 column name`
        );
      }
      if (reservedNames.has(clean)) {
        throw new ConflictError(`Field name '${f.name}' collides with reserved system field`);
      }
      if (isReservedFtsFieldName(clean)) {
        throw new ConflictError(`Field name '${f.name}' is reserved for search metadata`);
      }
      if (names.has(clean)) {
        throw new AppError(`Duplicate field name '${f.name}' in collection schema`, 400);
      }
      names.add(clean);
    }
  }

  public async createSqlTable(name: string, schema: SchemaField[]): Promise<void> {
    const dialect = this.db.dialect;
    const pkType = dialect.mapFieldType('text', { isPrimaryKey: true });
    const dateType = dialect.mapFieldType('date');

    const columns: string[] = [`${dialect.quoteIdentifier('id')} ${pkType} PRIMARY KEY`];
    for (const field of schema) {
      columns.push(this.fieldToColumnDef(field));
    }
    columns.push(`${dialect.quoteIdentifier('created')} ${dateType} NOT NULL`);
    columns.push(`${dialect.quoteIdentifier('updated')} ${dateType} NOT NULL`);

    await this.db.exec(dialect.createTableIfNotExists(name, columns.join(', ')));
  }

  public async syncTableColumns(
    tableName: string,
    oldSchema: SchemaField[],
    newSchema: SchemaField[]
  ): Promise<void> {
    const oldFieldNames = new Set(oldSchema.map((f) => f.name.toLowerCase()));
    for (const field of newSchema) {
      if (!oldFieldNames.has(field.name.toLowerCase())) {
        const colDef = this.fieldToColumnDef(field);
        try {
          await this.db.exec(this.db.dialect.addColumnSql(tableName, colDef));
        } catch (e: any) {
          console.warn(`Column ${field.name} warning:`, e.message);
        }
      }
    }
  }

  public async renameTable(oldName: string, newName: string): Promise<void> {
    await this.db.exec(this.db.dialect.renameTableSql(oldName, newName));
  }

  public async dropView(name: string, cascade = false): Promise<void> {
    await this.db.exec(this.db.dialect.dropViewIfExists(name, cascade));
  }

  public async dropTable(name: string, cascade = false): Promise<void> {
    await this.db.exec(this.db.dialect.dropTableIfExists(name, cascade));
  }

  public async recreateSqlView(
    oldName: string,
    targetName: string,
    selectSql: string,
    options?: RecreateViewOptions,
    buildPgCascadeError?: (
      targetName: string,
      operation: 'delete' | 'modify',
      dependents: CollectionModel[],
      reason?: string
    ) => ConflictError
  ): Promise<void> {
    const run = async () => {
      const dialect = this.db.dialect;
      if (dialect?.name === 'postgres') {
        await this.recreatePostgresSqlView(oldName, targetName, selectSql, options, buildPgCascadeError);
        return;
      }

      await this.db.exec(dialect.dropViewIfExists(oldName));
      if (oldName !== targetName) {
        await this.db.exec(dialect.dropViewIfExists(targetName));
      }
      await this.db.exec(dialect.createViewSql(targetName, selectSql));
      await this.db.all(`SELECT * FROM ${dialect.quoteIdentifier(targetName)} WHERE 1 = 0`);
    };

    if (typeof (this.db as any).withPrimary === 'function') {
      return await (this.db as any).withPrimary(run);
    }
    return await run();
  }

  private async recreatePostgresSqlView(
    oldName: string,
    targetName: string,
    selectSql: string,
    options?: RecreateViewOptions,
    buildPgCascadeError?: (
      targetName: string,
      operation: 'delete' | 'modify',
      dependents: CollectionModel[],
      reason?: string
    ) => ConflictError
  ): Promise<void> {
    const dialect = this.db.dialect;
    const isRename = oldName !== targetName;

    if (isRename) {
      if (typeof dialect.renameViewSql === 'function') {
        await this.db.exec(dialect.renameViewSql(oldName, targetName));
      } else {
        await this.db.exec(dialect.dropViewIfExists(oldName));
        await this.db.exec(dialect.dropViewIfExists(targetName));
      }
    }

    if (!(isRename && options?.skipReplaceIfRenameOnly)) {
      if (options?.inTransaction) {
        await this.replacePostgresViewInSavepoint(
          oldName,
          targetName,
          selectSql,
          options,
          buildPgCascadeError
        );
      } else {
        await this.db.exec(dialect.createViewSql(targetName, selectSql));
      }
    }

    await this.db.all(`SELECT * FROM ${dialect.quoteIdentifier(targetName)} WHERE 1 = 0`);
  }

  private async replacePostgresViewInSavepoint(
    oldName: string,
    targetName: string,
    selectSql: string,
    options?: RecreateViewOptions,
    buildPgCascadeError?: (
      targetName: string,
      operation: 'delete' | 'modify',
      dependents: CollectionModel[],
      reason?: string
    ) => ConflictError
  ): Promise<void> {
    const dialect = this.db.dialect;
    await this.db.exec('SAVEPOINT nodestack_view_replace');
    try {
      await this.db.exec(dialect.createViewSql(targetName, selectSql));
      await this.db.exec('RELEASE SAVEPOINT nodestack_view_replace');
      return;
    } catch (err: any) {
      await this.db.exec('ROLLBACK TO SAVEPOINT nodestack_view_replace');
      await this.db.exec('RELEASE SAVEPOINT nodestack_view_replace');
      if (err?.code !== '42P16') {
        throw err;
      }
    }

    if (options?.allowDropOnIncompatibleReplace === false && buildPgCascadeError) {
      throw buildPgCascadeError(
        oldName,
        'modify',
        options?.dependents || [],
        `Cannot modify existing columns of PostgreSQL view '${oldName}' in-place while dependent SQL view(s) exist without cascade=true`
      );
    }

    try {
      await this.db.exec(dialect.dropViewIfExists(targetName));
    } catch (dropErr: any) {
      if (dropErr?.code === '2BP01' && buildPgCascadeError) {
        throw buildPgCascadeError(
          oldName,
          'modify',
          options?.dependents || [],
          `Cannot drop and recreate PostgreSQL view '${oldName}' while dependent SQL view(s) exist without cascade=true`
        );
      }
      throw dropErr;
    }
    await this.db.exec(dialect.createViewSql(targetName, selectSql));
  }

  private fieldToColumnDef(field: SchemaField): string {
    const dialect = this.db.dialect;
    const sqlType = dialect.mapFieldType(field.type, { isUnique: field.unique });
    let def = `${dialect.quoteIdentifier(field.name)} ${sqlType}`;
    if (field.required) {
      def += ` NOT NULL DEFAULT ${this.requiredFieldDefault(field.type)}`;
    }
    if (field.unique) {
      def += ' UNIQUE';
    }
    return def;
  }

  private requiredFieldDefault(type: string): string {
    switch (type) {
      case 'number':
        return '0';
      case 'bool':
        return this.db.dialect.booleanLiteral(false);
      case 'json':
        return "'{}'";
      default:
        return "''";
    }
  }
}
