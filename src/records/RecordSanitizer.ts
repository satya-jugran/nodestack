import { CollectionModel } from '../schema/models/Collection';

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
  private static isTruthyVisibility(val: any): boolean {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val === 1;
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase();
      return normalized === '1' || normalized === 'true';
    }
    return false;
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

    // Hide auth internal and sensitive fields
    if (col.type === 'auth') {
      for (const field of SENSITIVE_AUTH_FIELDS) {
        delete clean[field];
      }
      clean.verified = Boolean(clean.verified);
      clean.emailVisibility = Boolean(clean.emailVisibility);

      // If emailVisibility is false and not owner or admin, mask email
      const isSameCollection =
        !auth?.isApiKey &&
        (!auth?.collection || String(auth.collection).toLowerCase() === col.name.toLowerCase());
      const isRecordOwner =
        isOwner || Boolean(auth?.id && clean.id && auth.id === clean.id && isSameCollection);
      const isAdmin = Boolean(auth?.isAdmin);

      if (!clean.emailVisibility && !isRecordOwner && !isAdmin) {
        delete clean.email;
      }
    } else if (col.type === 'view') {
      for (const field of SENSITIVE_AUTH_FIELDS) {
        delete clean[field];
      }
      const isAdmin = Boolean(auth?.isAdmin);
      for (const field of col.schema || []) {
        if (field.options?.authEmail) {
          const visField = field.options.authEmailVisibilityField;
          const isEmailVisible = visField ? this.isTruthyVisibility(clean[visField]) : false;
          const idField = field.options.authIdField;
          const authCol = field.options.authCollection;
          const isSameCollection =
            !auth?.isApiKey &&
            Boolean(authCol) &&
            (!auth?.collection || String(auth.collection).toLowerCase() === String(authCol).toLowerCase());
          const isRecordOwner =
            isOwner || Boolean(auth?.id && idField && clean[idField] === auth.id && isSameCollection);
          if (!isEmailVisible && !isRecordOwner && !isAdmin) {
            delete clean[field.name];
          }
        }
      }
    }

    return clean;
  }
}
