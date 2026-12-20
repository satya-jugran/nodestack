import { CollectionModel } from '../schema/models/Collection';
import {
  SYSTEM_USERS_COLLECTION,
  ExpandedUserDto,
  projectExpandedUser,
} from '../../../contracts/iam';

const SENSITIVE_AUTH_FIELDS = new Set([
  'passwordHash',
  'password_hash',
  'tokenKey',
  'token_key',
  'password',
  'resetToken',
  'reset_token',
  'verificationToken',
  'verification_token',
  'totpSecret',
  'totp_secret',
  'twoFactorSecret',
  'two_factor_secret',
  'backupCodes',
  'backup_codes',
  'recoveryCodes',
  'recovery_codes',
  'securityAnswers',
  'security_answers',
  'internalNotes',
  'internal_notes',
  'failedLoginAttempts',
  'failed_login_attempts',
]);

export class RecordSanitizer {
  public static projectExpandedUser(raw: Record<string, any>, auth?: any): ExpandedUserDto {
    return projectExpandedUser(raw, auth);
  }

  public static sanitize(
    raw: Record<string, any>,
    col: CollectionModel,
    auth?: any,
    isOwner = false
  ): Record<string, any> {
    const clean = { ...raw };

    // Format booleans and parse JSON fields
    if (col.schema) {
      for (const field of col.schema) {
        if (field.type === 'bool' && clean[field.name] !== undefined) {
          clean[field.name] = Boolean(clean[field.name]);
        }
        if (field.type === 'json' && typeof clean[field.name] === 'string') {
          try {
            clean[field.name] = JSON.parse(clean[field.name]);
          } catch {
            // keep as string
          }
        }
        if ((field as any).hidden || (field as any).private || field.options?.private || field.options?.hidden) {
          delete clean[field.name];
        }
      }
    }

    // Hide auth internal and sensitive fields for system _users and SQL views
    if (col.name === SYSTEM_USERS_COLLECTION) {
      for (const field of SENSITIVE_AUTH_FIELDS) {
        delete clean[field];
      }
      if (clean.verified !== undefined) clean.verified = Boolean(clean.verified);
      if (clean.disabled !== undefined) clean.disabled = Boolean(clean.disabled);

      const isRecordOwner =
        isOwner || Boolean(auth?.id && clean.id && auth.id === clean.id && !auth?.isApiKey);
      const isAdmin = Boolean(auth?.isAdmin);
      if (!isRecordOwner && !isAdmin) {
        delete clean.email;
      }
    } else if (col.type === 'view') {
      for (const field of SENSITIVE_AUTH_FIELDS) {
        delete clean[field];
      }
      const isAdmin = Boolean(auth?.isAdmin);
      for (const field of col.schema || []) {
        if (field.options?.authEmail) {
          const idField = field.options.authIdField;
          const isRecordOwner =
            isOwner || Boolean(auth?.id && idField && clean[idField] === auth.id && !auth?.isApiKey);
          if (!isRecordOwner && !isAdmin) {
            delete clean[field.name];
          }
        }
      }
    }

    return clean;
  }
}
