export type FieldType =
  | 'text'
  | 'number'
  | 'bool'
  | 'email'
  | 'url'
  | 'date'
  | 'select'
  | 'json'
  | 'file'
  | 'relation';

export interface FieldOptions {
  maxSelect?: number;
  maxSize?: number;
  mimeTypes?: string[];
  values?: string[]; // for select
  collectionId?: string; // for relation
  cascadeDelete?: boolean;
  min?: number;
  max?: number;
  pattern?: string;
  fts?: boolean;
  [key: string]: any;
}

export interface SchemaField {
  id: string;
  name: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  adminOnly?: boolean;
  defaultValue?: any;
  options?: FieldOptions;
  fts?: boolean;
  isPII?: boolean;
}

/**
 * Classifies schema fields for GDPR / compliance PII handling using smart defaults
 * while honoring explicit `field.isPII` overrides.
 */
export class FieldPiiClassifier {
  /** Built-in `_users` columns that contain personally identifiable information by default. */
  public static readonly DEFAULT_USERS_PII_FIELDS: ReadonlySet<string> = new Set([
    'email',
    'displayName',
    'avatar',
    'metadata',
  ]);

  /**
   * Resolves the effective PII classification for a schema field:
   * - Explicit `field.isPII` (`true` or `false`) always wins.
   * - `type: 'email'` defaults to `true`.
   * - Built-in `_users` identity columns (`email`, `displayName`, `avatar`, `metadata`) default to `true`.
   */
  public static isPII(
    field: Pick<SchemaField, 'name' | 'type' | 'isPII'>,
    collectionName?: string
  ): boolean {
    if (typeof field.isPII === 'boolean') {
      return field.isPII;
    }
    if (field.type === 'email') {
      return true;
    }
    if (collectionName === '_users' && FieldPiiClassifier.DEFAULT_USERS_PII_FIELDS.has(field.name)) {
      return true;
    }
    return false;
  }
}
