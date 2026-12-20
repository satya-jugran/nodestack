import { AppError } from '../../kernel/errors/AppError';

/**
 * Validates and normalizes an object storage key into clean POSIX segments.
 * Rejects null bytes, backslashes, empty keys, absolute roots, and `.` / `..` traversal segments.
 */
export function normalizeStorageKey(rawKey: string, allowEmptyPrefix = false): string {
  if (typeof rawKey !== 'string') {
    throw new AppError('Invalid storage key: must be a string', 400);
  }
  if (rawKey.includes('\0') || rawKey.includes('\\')) {
    throw new AppError(`Invalid storage key '${rawKey}': contains prohibited characters`, 400);
  }
  const trimmed = rawKey.trim();
  if (trimmed === '') {
    if (allowEmptyPrefix) return '';
    throw new AppError('Invalid storage key: cannot be empty', 400);
  }
  if (trimmed.startsWith('/')) {
    throw new AppError(`Invalid storage key '${rawKey}': absolute paths are not permitted`, 400);
  }

  const rawSegments = trimmed.split('/').filter((seg) => seg.length > 0);
  if (rawSegments.length === 0) {
    if (allowEmptyPrefix) return '';
    throw new AppError('Invalid storage key: cannot be empty', 400);
  }

  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..' || seg.includes('..')) {
      throw new AppError(
        `Invalid storage key '${rawKey}': path traversal segments are not permitted`,
        400
      );
    }
  }

  return rawSegments.join('/');
}

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.zip': 'application/zip',
};

export function inferMimeTypeFromKey(key: string): string {
  const dot = key.lastIndexOf('.');
  if (dot === -1) return 'application/octet-stream';
  const ext = key.slice(dot).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}
