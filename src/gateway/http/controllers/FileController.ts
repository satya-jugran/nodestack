import { FastifyRequest, FastifyReply } from 'fastify';
import * as fs from 'fs';
import * as path from 'path';
import { BaseController } from './BaseController';
import { TOKENS } from '../../../kernel/di/Tokens';
import { FileStorageService } from '../../../modules/storage/files/FileStorageService';
import { SchemaService } from '../../../modules/datastore/schema/SchemaService';
import { RuleEngine } from '../../../modules/datastore/rules/RuleEngine';
import { AuthorizationService } from '../../../modules/iam/authz/AuthorizationService';
import { DatabaseService } from '../../../modules/datastore/database/DatabaseService';
import { ForbiddenError, NotFoundError } from '../../../kernel/errors/AppError';
import { FakerEngine } from '../../../modules/datastore/records/FakerEngine';

export class FileController extends BaseController {
  constructor(
    private fileStorageService: FileStorageService,
    private schemaService: SchemaService,
    private ruleEngine: RuleEngine,
    private db: DatabaseService,
    private authz?: AuthorizationService
  ) {
    super();
  }

  private getAuthz(req: any): AuthorizationService {
    return (
      this.resolveTenantService<AuthorizationService | undefined>(req, TOKENS.AuthorizationService, this.authz, 'authz') ||
      new AuthorizationService(this.getDb(req), this.getSchema(req), this.getRuleEngine(req))
    );
  }

  private getFiles(req: any): FileStorageService {
    return this.resolveTenantService(req, TOKENS.FileStorageService, this.fileStorageService, 'files');
  }

  private getSchema(req: any): SchemaService {
    return this.resolveTenantService(req, TOKENS.SchemaService, this.schemaService, 'schema');
  }

  private getRuleEngine(req: any): RuleEngine {
    return this.resolveTenantService(req, TOKENS.RuleEngine, this.ruleEngine, 'ruleEngine');
  }

  private getDb(req: any): DatabaseService {
    return this.resolveTenantService(req, TOKENS.DatabaseService, this.db, 'db');
  }

  public async getFile(
    req: FastifyRequest<{
      Params: { collection: string; recordId: string; filename: string };
      Querystring: { download?: string; token?: string };
    }>,
    reply: FastifyReply
  ): Promise<void> {
    const { collection, recordId, filename } = req.params;
    const schema = this.getSchema(req);
    const db = this.getDb(req);
    const ruleEngine = this.getRuleEngine(req);
    const files = this.getFiles(req);

    // Validate parameters at boundary
    if (!recordId || !/^[a-zA-Z0-9_-]+$/.test(recordId.trim())) {
      throw new NotFoundError(`Record '${recordId}' not found`);
    }

    const safeFilename = path.basename(filename);
    if (!safeFilename || safeFilename === '.' || safeFilename === '..') {
      throw new NotFoundError(`File '${filename}' not found`);
    }

    const col = await schema.getCollectionOrThrow(collection);

    // Rule check: verify view access to the record owning this file
    const qTable = db.dialect.quoteIdentifier(col.name);
    const record = await db.get<any>(`SELECT * FROM ${qTable} WHERE id = ?`, recordId);
    if (!record) {
      throw new NotFoundError(`Record '${recordId}' not found`);
    }

    const authz = this.getAuthz(req);
    const viewDecision = await authz.authorizeCollectionRecord(req.auth, col, 'view', { record });
    if (!viewDecision.allowed) {
      throw new ForbiddenError(viewDecision.reason || 'You are not allowed to view this file');
    }

    // Collect all filenames declared in file fields on this record
    const declaredFilenames = new Set<string>();
    const fileFields = col.schema.filter((f) => f.type === 'file');

    for (const field of fileFields) {
      const val = record[field.name];
      if (!val) continue;

      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                if (typeof item === 'string' && item) {
                  declaredFilenames.add(path.basename(item));
                }
              }
            }
          } catch {
            declaredFilenames.add(path.basename(trimmed));
          }
        } else {
          declaredFilenames.add(path.basename(trimmed));
        }
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string' && item) {
            declaredFilenames.add(path.basename(item));
          }
        }
      }
    }

    if (typeof record.avatar === 'string' && record.avatar) {
      declaredFilenames.add(path.basename(record.avatar.trim()));
    }

    const isDeclared = declaredFilenames.has(safeFilename);

    const driver = files.getDriver();
    let localFilePath: string | null = null;
    let objectBody: Buffer | null = null;

    if (typeof driver.resolveLocalFilePath === 'function') {
      try {
        localFilePath = files.getFilePath(col.id, recordId, filename);
      } catch {
        // Hybrid drivers may return null for non-local objects; fall back to readRecordFile below
        localFilePath = null;
      }
    }

    if (!localFilePath) {
      try {
        const obj = await files.readRecordFile(col.id, recordId, filename);
        objectBody = obj.body;
      } catch (err) {
        // Dynamic healing: ONLY heal if requested filename matches a declared file field on this record!
        if (isDeclared && (safeFilename.startsWith('avatar_') || safeFilename.startsWith('image_'))) {
          const safeName = record.name || record.title || safeFilename;
          const isPng = safeFilename.toLowerCase().endsWith('.png');
          const buf = isPng
            ? FakerEngine.generateLocalPngAvatar(safeName, safeFilename)
            : FakerEngine.generateLocalSvgAvatar(safeName, safeFilename);
          const written = await files.writeRecordFile(col.id, recordId, safeFilename, buf);
          if (typeof driver.resolveLocalFilePath === 'function' && fs.existsSync(written)) {
            localFilePath = written;
          } else {
            objectBody = buf;
          }
        } else {
          throw err;
        }
      }
    }

    reply.header('Content-Security-Policy', "default-src 'none'");
    reply.header('X-Content-Type-Options', 'nosniff');

    const ext = filename.lastIndexOf('.') !== -1 ? filename.slice(filename.lastIndexOf('.')).toLowerCase() : '';
    const mimeMap: Record<string, string> = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.pdf': 'application/pdf',
      '.json': 'application/json',
      '.txt': 'text/plain',
      '.html': 'text/html',
      '.htm': 'text/html',
      '.xml': 'application/xml',
      '.mp4': 'video/mp4',
      '.mp3': 'audio/mpeg',
    };
    if (mimeMap[ext]) {
      reply.type(mimeMap[ext]);
    }

    const untrustedActiveExtensions = new Set(['.html', '.htm', '.svg', '.xml']);
    if (req.query.download === '1' || untrustedActiveExtensions.has(ext)) {
      this.setContentDisposition(reply, safeFilename);
    }

    if (localFilePath) {
      const stream = fs.createReadStream(localFilePath);
      return reply.send(stream);
    }
    return reply.send(objectBody);
  }
}
