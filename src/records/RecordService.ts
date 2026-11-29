import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import { DatabaseService } from '../database/DatabaseService';
import { SchemaService } from '../schema/SchemaService';
import { RuleEngine } from '../rules/RuleEngine';
import { EventBus } from '../core/events/EventBus';
import { RealtimeService } from '../realtime/RealtimeService';
import { FileStorageService } from '../files/FileStorageService';
import { QueryFilterParser } from './QueryFilterParser';
import { CsvHelper } from './CsvHelper';
import { FtsService } from './FtsService';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../core/errors/AppError';
import { CollectionModel } from '../schema/models/Collection';
import { SchemaField } from '../schema/models/Field';
import { hasScope } from '../auth/ApiKeyService';
import { validatePasswordStrength } from '../auth/AuthService';
import { RecordValidator } from './RecordValidator';
import { RecordSanitizer } from './RecordSanitizer';
import { ISqlDialect } from '../database/dialects/ISqlDialect';

export interface ListResult<T = any> {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: T[];
}

export interface QueryOptions {
  page?: number;
  perPage?: number;
  sort?: string;
  filter?: string;
  expand?: string;
  fields?: string;
  search?: string;
  snippetTag?: string;
  snippetLength?: number;
  snippetEllipsis?: string;
  mock_delay?: number | string;
  mock_error?: number | string;
  mock_fail_rate?: number;
  mock_jitter?: number;
  mock_error_message?: string;
  mockDelay?: number | string;
  mockError?: number | string;
  mockFailRate?: number;
  mockJitter?: number;
  mockErrorMessage?: string;
  [key: string]: any;
}

export interface ExportResult {
  data: string;
  mimeType: string;
  filename: string;
}

export interface ImportOptions {
  continueOnError?: boolean;
}

export interface ImportResult {
  success: boolean;
  total: number;
  imported: number;
  failed: number;
  errors: Array<{ row: number; error: string }>;
}

export class RecordService {
  private static lastTimestampMs = 0;

  /**
   * Generates a monotonic ISO timestamp ensuring non-decreasing timestamps
   * and preventing clock skew regressions.
   */
  public static getMonotonicIsoTimestamp(): string {
    const nowMs = Math.max(Date.now(), RecordService.lastTimestampMs);
    RecordService.lastTimestampMs = nowMs;
    return new Date(nowMs).toISOString();
  }

  private ruleEngine: RuleEngine;
  private eventBus: EventBus;
  private realtimeService?: RealtimeService;
  private fileStorageService?: FileStorageService;
  private ftsService: FtsService;

  constructor(
    private db: DatabaseService,
    private schemaService: SchemaService,
    ruleEngine?: RuleEngine,
    eventBus?: EventBus,
    realtimeService?: RealtimeService,
    fileStorageService?: FileStorageService,
    ftsService?: FtsService
  ) {
    this.ruleEngine = ruleEngine || new RuleEngine();
    this.eventBus = eventBus || new EventBus();
    this.realtimeService = realtimeService;
    this.fileStorageService = fileStorageService;
    this.ftsService = ftsService || new FtsService(this.db);
  }

  public async getList(
    collectionName: string,
    options: QueryOptions = {},
    auth?: any
  ): Promise<ListResult> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    const dialect = this.db.dialect;

    const page = Math.max(1, Number(options.page) || 1);
    const perPage = Math.min(500, Math.max(1, Number(options.perPage) || 30));
    const offset = (page - 1) * perPage;

    if (auth?.isApiKey) {
      if (!hasScope(auth, col.name, 'list')) {
        throw new ForbiddenError(`API Key missing required scope for '${col.name}:list'`);
      }
    }

    const ruleAllowedFields = this.buildRuleAllowedFields(col);
    const clientFilterAllowedFields = this.buildClientFilterAllowedFields(col, auth);

    // Rule check: listRule & row-level scope extraction
    const listRuleResult = this.ruleEngine.buildListFilter(col.listRule, { auth, query: options }, ruleAllowedFields);
    if (!listRuleResult.allowed) {
      throw new ForbiddenError(`You are not allowed to list records in '${collectionName}'`);
    }

    const searchTerm = typeof options.search === 'string' ? options.search.trim() : '';
    const ftsFields = this.ftsService.getFtsFields(col);
    const hasFtsIndex = col.type !== 'view' && (await this.ftsService.hasFtsIndex(col.name));
    const hasFts = Boolean(searchTerm && ftsFields.length > 0 && hasFtsIndex);

    if (hasFts) {
      const sanitizedQuery = this.ftsService.sanitizeQuery(searchTerm);
      if (!sanitizedQuery) {
        return {
          page,
          perPage,
          totalItems: 0,
          totalPages: 0,
          items: [],
        };
      }

      const ftsTable = this.ftsService.getFtsTableName(col.name);
      const { clause: matchClause, params: matchParams } = this.ftsService.buildSearchPredicate(
        ftsTable,
        ftsFields,
        searchTerm,
        { ftsLanguage: col.options?.ftsLanguage }
      );

      const { clause: whereClause, params: queryParams } = this.buildCombinedWhereClause({
        initialConditions: [matchClause],
        initialParams: matchParams,
        ruleFilter: listRuleResult.filter,
        clientFilter: options.filter,
        ruleAllowedFields,
        clientFilterAllowedFields,
        tablePrefix: 't',
        dialect,
        allowSystemFields: col.type !== 'view',
      });

      let orderClause: string;
      if (options.sort && options.sort.trim()) {
        const cleanSort = options.sort.trim();
        if (
          cleanSort === '-_score' ||
          cleanSort === '_score' ||
          cleanSort === '+_score' ||
          (cleanSort === 'rank' && !clientFilterAllowedFields.has('rank'))
        ) {
          orderClause = dialect.name === 'sqlite' ? 'ORDER BY fts.rank ASC' : 'ORDER BY t.created DESC';
        } else if (cleanSort === '-rank' && !clientFilterAllowedFields.has('rank')) {
          orderClause = dialect.name === 'sqlite' ? 'ORDER BY fts.rank DESC' : 'ORDER BY t.created ASC';
        } else {
          orderClause = QueryFilterParser.parseSort(options.sort, clientFilterAllowedFields, 't', dialect);
        }
      } else {
        orderClause = dialect.name === 'sqlite' ? 'ORDER BY fts.rank ASC' : 'ORDER BY t.created DESC';
      }

      // Count query
      const countSql = `SELECT COUNT(*) as count FROM ${dialect.quoteIdentifier(ftsTable)} fts JOIN ${dialect.quoteIdentifier(col.name)} t ON t.id = fts.id ${whereClause}`;
      const totalRow = await this.db.get<any>(countSql, ...queryParams);
      const totalItems = Number(totalRow?.count || 0);
      const totalPages = Math.ceil(totalItems / perPage);

      // Records query with score and snippet generation
      const snippetSelect = this.ftsService.buildSnippetSelect(ftsTable, ftsFields, {
        snippetTag: options.snippetTag,
        snippetLength: options.snippetLength,
        snippetEllipsis: options.snippetEllipsis,
      });

      const pag = dialect.paginationSql('?', '?', Boolean(orderClause));
      const querySql = `SELECT t.*, ${snippetSelect} FROM ${dialect.quoteIdentifier(ftsTable)} fts JOIN ${dialect.quoteIdentifier(col.name)} t ON t.id = fts.id ${whereClause} ${orderClause} ${pag.clause}`;
      const pagParams = pag.paramOrder === 'limit-first' ? [perPage, offset] : [offset, perPage];
      const rawItems = await this.db.all<any>(querySql, ...queryParams, ...pagParams);

      this.ftsService.attachSnippetsAndScore(rawItems, ftsFields);

      // Sanitize and expand
      const items = await Promise.all(
        rawItems.map(async (item: any) => {
          const clean = this.sanitizeRecord(item, col, auth);
          if (options.expand) {
            await this.expandRecord(clean, col, options.expand, auth);
          }
          return clean;
        })
      );

      return {
        page,
        perPage,
        totalItems,
        totalPages,
        items,
      };
    }

    // Fallback if search was passed but no FTS table is available
    let searchFilter: string | undefined;
    if (searchTerm && !hasFts) {
      const textFields = col.schema.filter(
        (f) =>
          (f.type === 'text' || f.type === 'email' || f.type === 'url') &&
          !(f.options?.authEmail && !auth?.isAdmin)
      );
      if (textFields.length === 0) {
        return {
          page,
          perPage,
          totalItems: 0,
          totalPages: 0,
          items: [],
        };
      }
      const encoded = QueryFilterParser.encodeFilterString(searchTerm);
      searchFilter = textFields.map((f) => `${f.name} ~ ${encoded}`).join(' || ');
    }

    const { clause: whereClause, params: filterParams } = this.buildCombinedWhereClause({
      ruleFilter: listRuleResult.filter,
      clientFilter: options.filter,
      searchFilter,
      ruleAllowedFields,
      clientFilterAllowedFields,
      dialect,
      allowSystemFields: col.type !== 'view',
    });
    const orderClause = QueryFilterParser.parseSort(
      options.sort,
      clientFilterAllowedFields,
      undefined,
      dialect,
      col.type !== 'view'
    );

    // Count query
    const countSql = `SELECT COUNT(*) as count FROM ${dialect.quoteIdentifier(col.name)} ${whereClause}`;
    const totalRow = await this.db.get<any>(countSql, ...filterParams);
    const totalItems = Number(totalRow?.count || 0);
    const totalPages = Math.ceil(totalItems / perPage);

    // Records query
    const pag = dialect.paginationSql('?', '?', Boolean(orderClause));
    const pagParams = pag.paramOrder === 'limit-first' ? [perPage, offset] : [offset, perPage];
    const querySql = `SELECT * FROM ${dialect.quoteIdentifier(col.name)} ${whereClause} ${orderClause} ${pag.clause}`;
    const rawItems = await this.db.all<any>(querySql, ...filterParams, ...pagParams);

    // Sanitize and expand
    const CHUNK_SIZE = 500;
    const items: any[] = [];
    for (let i = 0; i < rawItems.length; i += CHUNK_SIZE) {
      const chunk = rawItems.slice(i, i + CHUNK_SIZE);
      const processedChunk = await Promise.all(
        chunk.map(async (item: any) => {
          const clean = this.sanitizeRecord(item, col, auth);
          if (options.expand) {
            await this.expandRecord(clean, col, options.expand, auth);
          }
          return clean;
        })
      );
      items.push(...processedChunk);
    }

    return {
      page,
      perPage,
      totalItems,
      totalPages,
      items,
    };
  }

  public async getOne(
    collectionName: string,
    id: string,
    options: QueryOptions = {},
    auth?: any
  ): Promise<Record<string, any>> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    if (col.type === 'view' && !col.schema.some((f) => f.name === 'id')) {
      throw new AppError(`View collection '${col.name}' does not expose an 'id' column`, 400);
    }
    const dialect = this.db.dialect;
    const raw = await this.db.get<any>(
      `SELECT * FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('id')} = ?`,
      id
    );

    if (!raw) {
      throw new NotFoundError(`Record with id '${id}' not found in '${collectionName}'`);
    }

    if (auth?.isApiKey) {
      if (!hasScope(auth, col.name, 'view')) {
        throw new ForbiddenError(`API Key missing required scope for '${col.name}:view'`);
      }
    }

    // Rule check: viewRule
    if (!this.ruleEngine.evaluate(col.viewRule, { auth, record: raw, query: options })) {
      throw new ForbiddenError(`You are not allowed to view this record in '${collectionName}'`);
    }

    const clean = this.sanitizeRecord(raw, col, auth);
    if (options.expand) {
      await this.expandRecord(clean, col, options.expand, auth);
    }

    return clean;
  }

  public async create(
    collectionName: string,
    data: Record<string, any>,
    auth?: any,
    httpContext?: any
  ): Promise<Record<string, any>> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    if (col.type === 'view') {
      throw new AppError(`Collection '${col.name}' is a read-only view`, 405);
    }
    const dialect = this.db.dialect;

    if (auth?.isApiKey) {
      if (!hasScope(auth, col.name, 'create')) {
        throw new ForbiddenError(`API Key missing required scope for '${col.name}:create'`);
      }
    }

    // Rule check: createRule
    if (!this.ruleEngine.evaluate(col.createRule, { auth, data })) {
      throw new ForbiddenError(`You are not allowed to create records in '${collectionName}'`);
    }

    RecordValidator.assertProtectedFieldsOnCreate(col.schema, data, Boolean(auth?.isAdmin));

    // Lifecycle hook: onRecordBeforeCreate
    const processedData = await this.eventBus.triggerRecordBeforeCreate(
      col.name,
      data,
      auth,
      httpContext
    );

    const safeId = RecordValidator.validateRecordId(processedData.id);
    if (safeId) {
      const existing = await this.db.get<any>(
        `SELECT id FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('id')} = ?`,
        safeId
      );
      if (existing) {
        throw new ConflictError(`Record with ID '${safeId}' already exists in '${col.name}'`);
      }
    }
    const id = safeId || `r_${crypto.randomBytes(6).toString('hex')}`;
    const now = RecordService.getMonotonicIsoTimestamp();

    // Prepare fields
    const recordToInsert: Record<string, any> = {
      id,
      created: now,
      updated: now,
    };

    // Auth collection specific fields
    if (col.type === 'auth') {
      if (!processedData.email) {
        throw new ValidationError('Email is required for auth records');
      }
      if (!processedData.password) {
        throw new ValidationError('Password is required for auth records');
      }
      validatePasswordStrength(processedData.password);

      // Check unique email
      const existing = await this.db.get<any>(
        `SELECT id FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('email')} = ?`,
        processedData.email.trim().toLowerCase()
      );
      if (existing) {
        throw new ConflictError(`Email '${processedData.email}' is already registered`);
      }

      recordToInsert.email = processedData.email.trim().toLowerCase();
      recordToInsert.emailVisibility = RecordValidator.toBoolean(processedData.emailVisibility);
      // Public / non-admin callers cannot self-assert verified: true during registration
      recordToInsert.verified = auth?.isAdmin ? RecordValidator.toBoolean(processedData.verified) : false;
      recordToInsert.passwordHash = await bcrypt.hash(processedData.password, 10);
      recordToInsert.tokenKey = crypto.randomBytes(16).toString('hex');
    }

    // Validate and map schema fields
    for (const field of col.schema) {
      const val = processedData[field.name];
      const effectiveVal = val === undefined && field.defaultValue !== undefined ? field.defaultValue : val;
      this.validateField(field, effectiveVal);
      recordToInsert[field.name] = this.normalizeFieldValue(field, val);
    }

    // Insert into DB
    const columns = Object.keys(recordToInsert).map((k) => dialect.quoteIdentifier(k));
    const placeholders = Object.keys(recordToInsert).map(() => '?');
    const values = Object.values(recordToInsert);

    const sql = `INSERT INTO ${dialect.quoteIdentifier(col.name)} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`;
    try {
      await this.db.run(sql, ...values);
    } catch (err: any) {
      if (err instanceof ConflictError) {
        throw err;
      }
      const errMsg = err?.message || String(err);
      const isUniqueOrPkViolation =
        errMsg.includes('UNIQUE constraint failed') ||
        errMsg.includes('PRIMARY KEY constraint failed') ||
        errMsg.includes('PRIMARY KEY must be unique') ||
        errMsg.includes('duplicate key') ||
        errMsg.includes('ER_DUP_ENTRY') ||
        err?.code === '23505' ||
        err?.code === 'ER_DUP_ENTRY' ||
        err?.errno === 1062 ||
        err?.number === 2627 ||
        err?.number === 2601 ||
        /unique|primary key|duplicate/i.test(errMsg);

      if (isUniqueOrPkViolation) {
        if (safeId) {
          // Check driver constraint metadata across SQLite, MySQL, and PostgreSQL
          const isIdConstraint =
            errMsg.includes(safeId) ||
            /primary key|\.PRIMARY\b|_pkey\b/i.test(errMsg) ||
            errMsg.includes(`${col.name}.id`) ||
            err?.constraint === `${col.name}_pkey` ||
            (typeof err?.constraint === 'string' && /(_pkey|primary)$/i.test(err.constraint)) ||
            (typeof err?.detail === 'string' && (err.detail.includes('(id)=') || err.detail.includes(safeId))) ||
            err?.column === 'id';

          if (isIdConstraint) {
            throw new ConflictError(`Record with ID '${safeId}' already exists in '${col.name}'`);
          }

          // In concurrent insert race conditions, re-check the ID in the database before falling back
          try {
            const existingAfter = await this.db.get<any>(
              `SELECT id FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('id')} = ?`,
              safeId
            );
            if (existingAfter) {
              throw new ConflictError(`Record with ID '${safeId}' already exists in '${col.name}'`);
            }
          } catch (checkErr) {
            if (checkErr instanceof ConflictError) throw checkErr;
          }
        }
        throw new ConflictError(
          col.type === 'auth' && recordToInsert.email
            ? `Email '${recordToInsert.email}' is already registered`
            : `Record with unique value already exists in '${col.name}'`
        );
      }
      throw err;
    }

    const insertedRecord = this.sanitizeRecord(recordToInsert, col, auth, true);
    const hookRecord = (col.type === 'auth' && recordToInsert.passwordHash)
      ? { ...insertedRecord, password: '[SET]' }
      : insertedRecord;

    // Lifecycle hook: onRecordAfterCreate
    await this.eventBus.triggerRecordAfterCreate(col.name, hookRecord, auth, httpContext);

    // Broadcast realtime event
    this.realtimeService?.broadcast('create', col.name, insertedRecord);

    return insertedRecord;
  }

  public async update(
    collectionName: string,
    id: string,
    data: Record<string, any>,
    auth?: any,
    httpContext?: any
  ): Promise<Record<string, any>> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    if (col.type === 'view') {
      throw new AppError(`Collection '${col.name}' is a read-only view`, 405);
    }
    const dialect = this.db.dialect;
    const current = await this.db.get<any>(
      `SELECT * FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('id')} = ?`,
      id
    );

    if (!current) {
      throw new NotFoundError(`Record '${id}' not found in '${collectionName}'`);
    }

    if (auth?.isApiKey) {
      if (!hasScope(auth, col.name, 'update')) {
        throw new ForbiddenError(`API Key missing required scope for '${col.name}:update'`);
      }
    }

    // Rule check: updateRule
    if (!this.ruleEngine.evaluate(col.updateRule, { auth, record: current, data })) {
      throw new ForbiddenError(`You are not allowed to update this record in '${collectionName}'`);
    }

    RecordValidator.assertProtectedFieldsOnUpdate(col.schema, current, data, Boolean(auth?.isAdmin));

    // Lifecycle hook: onRecordBeforeUpdate
    const processedData = await this.eventBus.triggerRecordBeforeUpdate(
      col.name,
      { ...current, ...data },
      auth,
      httpContext
    );

    let now = RecordService.getMonotonicIsoTimestamp();
    if (current.created && current.created > now) {
      // Guard against clock skew: updated must not precede created
      now = current.created;
    }
    const updates: Record<string, any> = {
      updated: now,
    };

    // Auth fields update
    if (col.type === 'auth') {
      if (processedData.password) {
        validatePasswordStrength(processedData.password);
        updates.passwordHash = await bcrypt.hash(processedData.password, 10);
        updates.tokenKey = crypto.randomBytes(16).toString('hex');
      }
      if (processedData.email && processedData.email !== current.email) {
        const cleanEmail = processedData.email.trim().toLowerCase();
        const existing = await this.db.get<any>(
          `SELECT id FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('email')} = ? AND ${dialect.quoteIdentifier('id')} != ?`,
          cleanEmail,
          id
        );
        if (existing) {
          throw new ConflictError(`Email '${cleanEmail}' is already registered`);
        }
        updates.email = cleanEmail;
        // Invalidate in-flight tokens and reset verification when email address changes
        updates.tokenKey = crypto.randomBytes(16).toString('hex');
        updates.verified = false;
      }
      if (processedData.emailVisibility !== undefined) {
        updates.emailVisibility = RecordValidator.toBoolean(processedData.emailVisibility);
      }
      if (processedData.verified !== undefined) {
        // Disallow non-admin callers from self-asserting verified during update
        if (auth?.isAdmin) {
          updates.verified = RecordValidator.toBoolean(processedData.verified);
        }
      }
    }

    // Schema fields update
    for (const field of col.schema) {
      if (Object.prototype.hasOwnProperty.call(processedData, field.name)) {
        const val = processedData[field.name];
        this.validateField(field, val);
        updates[field.name] = this.normalizeFieldValue(field, val);
      }
    }

    const setClauses = Object.keys(updates).map((k) => `${dialect.quoteIdentifier(k)} = ?`);
    const values = [...Object.values(updates), id];
    const sql = `UPDATE ${dialect.quoteIdentifier(col.name)} SET ${setClauses.join(', ')} WHERE ${dialect.quoteIdentifier('id')} = ?`;

    await this.db.run(sql, ...values);

    const updatedRaw = await this.db.get<any>(
      `SELECT * FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('id')} = ?`,
      id
    );
    const updatedRecord = this.sanitizeRecord(updatedRaw, col, auth);
    const sanitizedCurrent = this.sanitizeRecord(current, col, auth);

    const passwordChanged = Boolean(
      updates.passwordHash ||
      (current.passwordHash && updatedRaw.passwordHash && current.passwordHash !== updatedRaw.passwordHash)
    );
    const hookRecord = passwordChanged
      ? { ...updatedRecord, password: '[UPDATED]' }
      : updatedRecord;
    const hookOriginalRecord = passwordChanged
      ? { ...sanitizedCurrent, password: '[ORIGINAL]' }
      : sanitizedCurrent;

    // Lifecycle hook: onRecordAfterUpdate
    await this.eventBus.triggerRecordAfterUpdate(col.name, hookRecord, auth, httpContext, hookOriginalRecord);

    // Broadcast realtime event
    this.realtimeService?.broadcast('update', col.name, updatedRecord);

    return updatedRecord;
  }

  public async delete(
    collectionName: string,
    id: string,
    auth?: any,
    httpContext?: any
  ): Promise<void> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    if (col.type === 'view') {
      throw new AppError(`Collection '${col.name}' is a read-only view`, 405);
    }
    const dialect = this.db.dialect;
    const current = await this.db.get<any>(
      `SELECT * FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('id')} = ?`,
      id
    );

    if (!current) {
      throw new NotFoundError(`Record '${id}' not found in '${collectionName}'`);
    }

    if (auth?.isApiKey) {
      if (!hasScope(auth, col.name, 'delete')) {
        throw new ForbiddenError(`API Key missing required scope for '${col.name}:delete'`);
      }
    }

    // Rule check: deleteRule
    if (!this.ruleEngine.evaluate(col.deleteRule, { auth, record: current })) {
      throw new ForbiddenError(`You are not allowed to delete this record in '${collectionName}'`);
    }

    // Lifecycle hook: onRecordBeforeDelete
    await this.eventBus.triggerRecordBeforeDelete(col.name, current, auth, httpContext);

    // Remove record files
    await this.fileStorageService?.deleteRecordFiles(col.id, id);

    await this.db.run(
      `DELETE FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('id')} = ?`,
      id
    );

    const deletedRecord = this.sanitizeRecord(current, col, auth);
    const hookRecord = (col.type === 'auth' && current.passwordHash)
      ? { ...deletedRecord, password: '[REDACTED]' }
      : deletedRecord;

    // Lifecycle hook: onRecordAfterDelete
    await this.eventBus.triggerRecordAfterDelete(col.name, hookRecord, auth, httpContext);

    // Broadcast realtime event
    this.realtimeService?.broadcast('delete', col.name, deletedRecord);
  }

  public async exportRecords(
    collectionName: string,
    format: 'csv' | 'json',
    options: QueryOptions = {},
    auth?: any
  ): Promise<ExportResult> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    const dialect = this.db.dialect;

    if (auth?.isApiKey) {
      if (!hasScope(auth, col.name, 'export') && !hasScope(auth, col.name, 'read')) {
        throw new ForbiddenError(`API Key missing required scope for '${col.name}:export'`);
      }
    }

    const ruleAllowedFields = this.buildRuleAllowedFields(col);
    const clientFilterAllowedFields = this.buildClientFilterAllowedFields(col, auth);

    // Rule check: listRule & row-level scope extraction
    const listRuleResult = this.ruleEngine.buildListFilter(col.listRule, { auth, query: options }, ruleAllowedFields);
    if (!listRuleResult.allowed) {
      throw new ForbiddenError(`You are not allowed to export records from '${collectionName}'`);
    }

    const searchTerm = typeof options.search === 'string' ? options.search.trim() : '';
    const ftsFields = this.ftsService.getFtsFields(col);
    const hasFtsIndex = col.type !== 'view' && (await this.ftsService.hasFtsIndex(col.name));
    const hasFts = Boolean(searchTerm && ftsFields.length > 0 && hasFtsIndex);

    let rawItems: any[] = [];
    if (hasFts) {
      const sanitizedQuery = this.ftsService.sanitizeQuery(searchTerm);
      if (!sanitizedQuery) {
        rawItems = [];
      } else {
        const ftsTable = this.ftsService.getFtsTableName(col.name);
        const { clause: matchClause, params: matchParams } = this.ftsService.buildSearchPredicate(
          ftsTable,
          ftsFields,
          searchTerm,
          { ftsLanguage: col.options?.ftsLanguage }
        );

        const { clause: whereClause, params: queryParams } = this.buildCombinedWhereClause({
          initialConditions: [matchClause],
          initialParams: matchParams,
          ruleFilter: listRuleResult.filter,
          clientFilter: options.filter,
          ruleAllowedFields,
          clientFilterAllowedFields,
          tablePrefix: 't',
          dialect,
          allowSystemFields: col.type !== 'view',
        });

        let orderClause: string;
        if (options.sort && options.sort.trim()) {
          const cleanSort = options.sort.trim();
          if (
            cleanSort === '-_score' ||
            cleanSort === '_score' ||
            cleanSort === '+_score' ||
            (cleanSort === 'rank' && !clientFilterAllowedFields.has('rank'))
          ) {
            orderClause = dialect.name === 'sqlite' ? 'ORDER BY fts.rank ASC' : 'ORDER BY t.created DESC';
          } else if (cleanSort === '-rank' && !clientFilterAllowedFields.has('rank')) {
            orderClause = dialect.name === 'sqlite' ? 'ORDER BY fts.rank DESC' : 'ORDER BY t.created ASC';
          } else {
            orderClause = QueryFilterParser.parseSort(options.sort, clientFilterAllowedFields, 't', dialect);
          }
        } else {
          orderClause = dialect.name === 'sqlite' ? 'ORDER BY fts.rank ASC' : 'ORDER BY t.created DESC';
        }
        const querySql = `SELECT t.* FROM ${dialect.quoteIdentifier(ftsTable)} fts JOIN ${dialect.quoteIdentifier(col.name)} t ON t.id = fts.id ${whereClause} ${orderClause}`;
        rawItems = await this.db.all<any>(querySql, ...queryParams);
      }
    } else {
      let searchFilter: string | undefined;
      let skipQuery = false;
      if (searchTerm && !hasFts) {
        const textFields = col.schema.filter(
          (f) =>
            (f.type === 'text' || f.type === 'email' || f.type === 'url') &&
            !(f.options?.authEmail && !auth?.isAdmin)
        );
        if (textFields.length === 0) {
          rawItems = [];
          skipQuery = true;
        } else {
          const encoded = QueryFilterParser.encodeFilterString(searchTerm);
          searchFilter = textFields.map((f) => `${f.name} ~ ${encoded}`).join(' || ');
        }
      }
      if (!skipQuery) {
        const { clause: whereClause, params: filterParams } = this.buildCombinedWhereClause({
          ruleFilter: listRuleResult.filter,
          clientFilter: options.filter,
          searchFilter,
          ruleAllowedFields,
          clientFilterAllowedFields,
          dialect,
          allowSystemFields: col.type !== 'view',
        });
        const orderClause = QueryFilterParser.parseSort(
          options.sort,
          clientFilterAllowedFields,
          undefined,
          dialect,
          col.type !== 'view'
        );
        const querySql = `SELECT * FROM ${dialect.quoteIdentifier(col.name)} ${whereClause} ${orderClause}`;
        rawItems = await this.db.all<any>(querySql, ...filterParams);
      }
    }

    const CHUNK_SIZE = 500;
    const items: any[] = [];
    for (let i = 0; i < rawItems.length; i += CHUNK_SIZE) {
      const chunk = rawItems.slice(i, i + CHUNK_SIZE);
      const processedChunk = await Promise.all(
        chunk.map(async (item: any) => {
          const clean = this.sanitizeRecord(item, col, auth);
          if (options.expand) {
            await this.expandRecord(clean, col, options.expand, auth);
          }
          return clean;
        })
      );
      items.push(...processedChunk);
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

    if (format === 'csv') {
      let headers: string[];
      if (col.type === 'view') {
        headers = col.schema.map((f) => f.name);
      } else {
        headers = ['id'];
        if (col.type === 'auth') {
          headers.push('email', 'verified', 'emailVisibility');
        }
        for (const field of col.schema) {
          headers.push(field.name);
        }
        headers.push('created', 'updated');
      }

      const csvData = CsvHelper.serialize(headers, items);

      return {
        data: csvData,
        mimeType: 'text/csv; charset=utf-8',
        filename: `${col.name}_${timestamp}.csv`,
      };
    } else {
      return {
        data: JSON.stringify(items, null, 2),
        mimeType: 'application/json; charset=utf-8',
        filename: `${col.name}_${timestamp}.json`,
      };
    }
  }

  public async importRecords(
    collectionName: string,
    records: Array<Record<string, any>>,
    auth?: any,
    options: ImportOptions = {},
    httpContext?: any
  ): Promise<ImportResult> {
    const col = await this.schemaService.getCollectionOrThrow(collectionName);
    if (col.type === 'view') {
      throw new AppError(`Collection '${col.name}' is a read-only view`, 405);
    }
    const dialect = this.db.dialect;

    if (auth?.isApiKey) {
      if (!hasScope(auth, col.name, 'import') && !hasScope(auth, col.name, 'write')) {
        throw new ForbiddenError(`API Key missing required scope for '${col.name}:import'`);
      }
    }

    // Rule check: createRule
    if (!this.ruleEngine.evaluate(col.createRule, { auth })) {
      throw new ForbiddenError(`You are not allowed to create records in '${collectionName}'`);
    }

    if (!Array.isArray(records) || records.length === 0) {
      return {
        success: true,
        total: 0,
        imported: 0,
        failed: 0,
        errors: [],
      };
    }

    const continueOnError = options.continueOnError ?? true;
    const errors: Array<{ row: number; error: string }> = [];
    const validPreparedRecords: Array<{ rawData: Record<string, any>; insertData: Record<string, any> }> = [];

    // Pre-validate records
    for (let i = 0; i < records.length; i++) {
      const rowNumber = i + 1;
      const data = records[i];

      if (!data || typeof data !== 'object') {
        errors.push({ row: rowNumber, error: 'Row is not a valid object' });
        if (!continueOnError) {
          throw new ValidationError(`Row ${rowNumber}: Invalid record format`);
        }
        continue;
      }

      try {
        let safeId: string | undefined;
        try {
          safeId = RecordValidator.validateRecordId(data.id);
        } catch (idErr: any) {
          throw new ValidationError(`Row ${rowNumber}: ${idErr.message}`);
        }
        const id = safeId || `r_${crypto.randomBytes(6).toString('hex')}`;
        const now = new Date().toISOString();
        const created = data.created && !isNaN(Date.parse(data.created)) ? new Date(data.created).toISOString() : now;
        const updated = data.updated && !isNaN(Date.parse(data.updated)) ? new Date(data.updated).toISOString() : now;

        const recordToInsert: Record<string, any> = {
          id,
          created,
          updated,
        };

        if (col.type === 'auth') {
          if (!data.email || !String(data.email).trim()) {
            throw new ValidationError('Email is required for auth records');
          }
          const email = String(data.email).trim().toLowerCase();
          // Check unique email in DB
          const existing = await this.db.get<any>(
            `SELECT id FROM ${dialect.quoteIdentifier(col.name)} WHERE ${dialect.quoteIdentifier('email')} = ?`,
            email
          );
          if (existing && existing.id !== id) {
            throw new ConflictError(`Email '${email}' is already registered`);
          }

          // Check duplicate in the current import batch
          const alreadyInBatch = validPreparedRecords.some((r) => r.insertData.email === email);
          if (alreadyInBatch) {
            throw new ConflictError(`Duplicate email '${email}' in import batch`);
          }

          recordToInsert.email = email;
          recordToInsert.emailVisibility = RecordValidator.toBoolean(data.emailVisibility);
          recordToInsert.verified = RecordValidator.toBoolean(data.verified);
          const password = data.password ? String(data.password) : crypto.randomBytes(8).toString('hex');
          recordToInsert.passwordHash = await bcrypt.hash(password, 10);
          recordToInsert.tokenKey = crypto.randomBytes(16).toString('hex');
        }

        // Validate and normalize schema fields
        RecordValidator.assertProtectedFieldsOnCreate(col.schema, data, Boolean(auth?.isAdmin));
        for (const field of col.schema) {
          const val = data[field.name];
          const effectiveVal = val === undefined && field.defaultValue !== undefined ? field.defaultValue : val;
          this.validateField(field, effectiveVal);
          recordToInsert[field.name] = this.normalizeFieldValue(field, val);
        }

        validPreparedRecords.push({ rawData: data, insertData: recordToInsert });
      } catch (err: any) {
        errors.push({ row: rowNumber, error: err.message || String(err) });
        if (!continueOnError) {
          throw err;
        }
      }
    }

    if (validPreparedRecords.length === 0) {
      return {
        success: errors.length === 0,
        total: records.length,
        imported: 0,
        failed: errors.length,
        errors,
      };
    }

    // Insert inside database transaction
    const insertedRecords: Array<Record<string, any>> = [];
    await this.db.transaction(async (tx) => {
      for (const item of validPreparedRecords) {
        const recordToInsert = item.insertData;
        const columns = Object.keys(recordToInsert).map((k) => dialect.quoteIdentifier(k));
        const placeholders = Object.keys(recordToInsert).map(() => '?');
        const values = Object.values(recordToInsert);

        const sql = `INSERT INTO ${dialect.quoteIdentifier(col.name)} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`;
        await tx.prepare(sql).run(...values);

        const sanitized = this.sanitizeRecord(recordToInsert, col, auth, true);
        insertedRecords.push(sanitized);
      }
    });

    // Trigger lifecycle hooks & broadcast realtime
    for (const rec of insertedRecords) {
      this.eventBus.triggerRecordAfterCreate(col.name, rec, auth, httpContext).catch(() => {});
      this.realtimeService?.broadcast('create', col.name, rec);
    }

    return {
      success: errors.length === 0,
      total: records.length,
      imported: insertedRecords.length,
      failed: errors.length,
      errors,
    };
  }

  /**
   * Builds the full set of collection fields available to server-side listRule compilation,
   * including authEmail / auth email columns so row-level rules can scope against them.
   */
  private buildRuleAllowedFields(col: CollectionModel): Set<string> {
    if (col.type === 'view') {
      return new Set(col.schema.map((f) => f.name));
    }
    const allowedFields = new Set(col.schema.map((f) => f.name));
    allowedFields.add('id');
    allowedFields.add('created');
    allowedFields.add('updated');
    if (col.type === 'auth') {
      allowedFields.add('email');
      allowedFields.add('emailVisibility');
      allowedFields.add('verified');
    }
    return allowedFields;
  }

  /**
   * Builds the field allowlist for client-supplied query filters and sorts,
   * excluding authEmail / auth email columns for non-admins to prevent email enumeration.
   */
  private buildClientFilterAllowedFields(col: CollectionModel, auth?: any): Set<string> {
    const allowedFields = new Set<string>();
    for (const f of col.schema) {
      if (f.options?.authEmail && !auth?.isAdmin) {
        continue;
      }
      allowedFields.add(f.name);
    }
    if (col.type === 'view') {
      return allowedFields;
    }
    allowedFields.add('id');
    allowedFields.add('created');
    allowedFields.add('updated');
    if (col.type === 'auth') {
      if (auth?.isAdmin) {
        allowedFields.add('email');
      }
      allowedFields.add('emailVisibility');
      allowedFields.add('verified');
    }
    return allowedFields;
  }

  /**
   * Parses rule, client, and search filters separately against their respective field allowlists
   * and combines them into a single parameterized SQL WHERE clause.
   */
  private buildCombinedWhereClause(params: {
    ruleFilter?: string;
    clientFilter?: string;
    searchFilter?: string;
    ruleAllowedFields: Set<string>;
    clientFilterAllowedFields: Set<string>;
    tablePrefix?: string;
    dialect: ISqlDialect;
    allowSystemFields: boolean;
    initialConditions?: string[];
    initialParams?: any[];
  }): { clause: string; params: any[] } {
    const conditions = [...(params.initialConditions ?? [])];
    const queryParams = [...(params.initialParams ?? [])];

    const stages: Array<[string | undefined, Set<string>]> = [
      [params.ruleFilter, params.ruleAllowedFields],
      [params.clientFilter, params.clientFilterAllowedFields],
      [params.searchFilter, params.clientFilterAllowedFields],
    ];

    for (const [filterExpr, allowedFields] of stages) {
      if (!filterExpr || !filterExpr.trim()) {
        continue;
      }
      const parsed = QueryFilterParser.parseFilter(
        filterExpr,
        allowedFields,
        params.tablePrefix,
        params.dialect,
        params.allowSystemFields
      );
      if (parsed.clause) {
        const innerClause = parsed.clause.replace(/^WHERE\s+/i, '');
        conditions.push(`(${innerClause})`);
        queryParams.push(...parsed.params);
      }
    }

    return {
      clause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
      params: queryParams,
    };
  }

  private validateField(field: SchemaField, value: any): void {
    RecordValidator.validateField(field, value);
  }

  private normalizeFieldValue(field: SchemaField, value: any): any {
    return RecordValidator.normalizeFieldValue(field, value);
  }

  private sanitizeRecord(
    raw: Record<string, any>,
    col: CollectionModel,
    auth?: any,
    isOwner = false
  ): Record<string, any> {
    return RecordSanitizer.sanitize(raw, col, auth, isOwner);
  }

  private async expandRecord(
    record: Record<string, any>,
    col: CollectionModel,
    expandStr: string,
    auth?: any
  ): Promise<void> {
    const expandFields = expandStr.split(',').map((s) => s.trim()).filter(Boolean);
    const expandMap: Record<string, any> = {};

    for (const fieldName of expandFields) {
      const field = col.schema.find((f) => f.name === fieldName);
      if (!field || field.type !== 'relation' || !field.options?.collectionId) {
        continue;
      }

      const relatedCol = await this.schemaService.getCollection(field.options.collectionId);
      if (!relatedCol) {
        continue;
      }

      const { isArray, ids } = this.parseRelationIds(record[fieldName]);
      if (ids.length === 0) {
        continue;
      }

      const isMulti = isArray || Boolean(field.options.maxSelect && field.options.maxSelect > 1);
      if (isMulti) {
        const results = await Promise.all(
          ids.map(async (id) => {
            try {
              return await this.getOne(relatedCol.name, id, {}, auth);
            } catch {
              // ignore if relation is inaccessible or missing
              return null;
            }
          })
        );
        const relRecords = results.filter((r): r is Record<string, any> => r !== null);
        if (relRecords.length > 0) {
          expandMap[fieldName] = relRecords;
        }
      } else {
        try {
          const relRecord = await this.getOne(relatedCol.name, ids[0], {}, auth);
          expandMap[fieldName] = relRecord;
        } catch {
          // ignore if relation is inaccessible
        }
      }
    }

    if (Object.keys(expandMap).length > 0) {
      record.expand = expandMap;
    }
  }

  /**
   * Extract single or multiple relation IDs from a raw or JSON-encoded array field value.
   */
  private parseRelationIds(value: any): { isArray: boolean; ids: string[] } {
    if (value === undefined || value === null || value === '') {
      return { isArray: false, ids: [] };
    }

    if (Array.isArray(value)) {
      const ids = value
        .filter((v) => typeof v === 'string' || typeof v === 'number')
        .map((v) => String(v).trim())
        .filter(Boolean);
      return { isArray: true, ids };
    }

    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) {
        return { isArray: false, ids: [] };
      }

      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            const ids = parsed
              .filter((v) => typeof v === 'string' || typeof v === 'number')
              .map((v) => String(v).trim())
              .filter(Boolean);
            return { isArray: true, ids };
          }
        } catch {
          // Malformed JSON; fall back to treating as a single ID string
        }
      }

      return { isArray: false, ids: [trimmed] };
    }

    return { isArray: false, ids: [] };
  }
}
