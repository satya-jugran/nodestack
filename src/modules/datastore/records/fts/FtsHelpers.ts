import { CollectionModel } from '../../schema/models/Collection';
import { SchemaField } from '../../schema/models/Field';

export const FTS_SCORE_ALIAS = '__fts_score';
export const FTS_SNIPPET_ALIAS = '__fts_snippet';
export const FTS_SNIPPET_FIELD_PREFIX = '__fts_snippet_';
export const RESERVED_FTS_FIELDS = ['_score', '_snippet', '_snippets'] as const;

export function isReservedFtsFieldName(name: string): boolean {
  if (!name || typeof name !== 'string') return false;
  const lower = name.toLowerCase().trim();
  if (lower === '_score' || lower === '_snippet' || lower === '_snippets') {
    return true;
  }
  if (lower.startsWith('_snippet_') || lower.startsWith('__fts_')) {
    return true;
  }
  return false;
}

export function isFtsField(field: SchemaField): boolean {
  const lower = (field.name || '').toLowerCase().trim();
  if (lower === 'rank' || lower === 'rowid' || isReservedFtsFieldName(field.name)) {
    return false;
  }
  if (field.fts === true || field.options?.fts === true) {
    return true;
  }
  if (field.fts === false || field.options?.fts === false) {
    return false;
  }
  return field.type === 'text';
}

export function getFtsFields(col: CollectionModel): SchemaField[] {
  if (!col || col.type === 'view' || !Array.isArray(col.schema)) return [];
  return col.schema.filter(isFtsField);
}

export function getFtsTableName(collectionName: string): string {
  const clean = collectionName.trim().toLowerCase();
  return `_fts_${clean}`;
}

export function sanitizeFtsQuery(query: string): string {
  if (!query || typeof query !== 'string') return '';

  const normalized = query.replace(/\+/g, ' ').trim();
  if (!normalized) return '';

  const regex = /"([^"]+)"|(\S+)/g;
  const tokens: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = regex.exec(normalized)) !== null) {
    if (match[1]) {
      const phrase = match[1].trim();
      if (phrase) {
        const cleanPhrase = phrase.replace(/"/g, '""');
        tokens.push(`"${cleanPhrase}"`);
      }
    } else if (match[2]) {
      let word = match[2].trim();
      const isPrefix = word.endsWith('*') && word.length > 1;
      if (isPrefix) {
        word = word.slice(0, -1);
      }
      const cleanWord = word.replace(/["*^:{}()[\]]/g, '').trim();
      if (cleanWord) {
        tokens.push(isPrefix ? `"${cleanWord}"*` : `"${cleanWord}"`);
      }
    }
  }

  return tokens.join(' ');
}
