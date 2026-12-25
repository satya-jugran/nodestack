import * as crypto from 'crypto';

/**
 * Canonical 3-character entity ID prefixes across NodeStack.
 * Every generated internal ID is strictly 30 characters:
 * `<3-char prefix>_<26-char lowercase Crockford Base32 ULID>`.
 */
export type IdPrefix =
  | 'app' // Application
  | 'col' // Collection
  | 'fld' // Schema Field
  | 'rec' // Collection Record
  | 'fnc' // Function
  | 'fnl' // Function Log
  | 'flw' // Flow
  | 'flx' // Flow Execution
  | 'crn' // Cron Schedule
  | 'crr' // Cron Run Log
  | 'que' // Queue
  | 'msg' // Queue Message
  | 'acc' // Resource Access Config
  | 'rul' // Access Rule
  | 'rol' // Local Auth Role
  | 'uro' // User Role Assignment
  | 'upr' // User Direct Permission
  | 'key' // API Key
  | 'adm' // Admin
  | 'usr' // IAM User (_users)
  | 'ext' // External Identity (_identities)
  | 'whk' // Webhook
  | 'whd' // Webhook Delivery
  | 'snp' // Snapshot
  | 'aud' // Audit Log
  | 'log' // Request / App Log
  | 'trc' // Trace / Request ID
  | 'cli' // Realtime Client
  | 'dbc' // Database Config
  | 'bak' // Backup Snapshot
  | 'ers' // Compliance Erasure Certificate
  | 'evt'; // Domain Event Envelope

export const ID_PREFIXES: readonly IdPrefix[] = [
  'app',
  'col',
  'fld',
  'rec',
  'fnc',
  'fnl',
  'flw',
  'flx',
  'crn',
  'crr',
  'que',
  'msg',
  'acc',
  'rul',
  'rol',
  'uro',
  'upr',
  'key',
  'adm',
  'usr',
  'ext',
  'whk',
  'whd',
  'snp',
  'aud',
  'log',
  'trc',
  'cli',
  'dbc',
  'bak',
  'ers',
  'evt',
] as const;

// Lowercase Crockford Base32 alphabet (excludes i, l, o, u to avoid visual ambiguity)
const CROCKFORD_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const ULID_TIME_LEN = 10; // 48-bit timestamp -> 10 base32 chars
const ULID_RAND_LEN = 16; // 80-bit randomness -> 16 base32 chars
const ULID_REGEX = /^[0-9a-hjkmnp-tv-z]{26}$/;
const PREFIXED_ULID_REGEX = /^[a-z]{3}_[0-9a-hjkmnp-tv-z]{26}$/;

let lastTimestampMs = 0;
const lastRandomDigits = new Uint8Array(ULID_RAND_LEN);

function encodeTime(nowMs: number): string {
  let value = nowMs;
  const chars = new Array<string>(ULID_TIME_LEN);
  for (let i = ULID_TIME_LEN - 1; i >= 0; i--) {
    const mod = value % 32;
    chars[i] = CROCKFORD_ALPHABET[mod];
    value = Math.floor(value / 32);
  }
  return chars.join('');
}

function fillRandomDigits(target: Uint8Array): void {
  // 10 random bytes = 80 bits -> 16 x 5-bit Base32 digits with zero modulo bias
  const bytes = crypto.randomBytes(10);
  // Extract 16 5-bit groups from 80 bits
  let bitBuffer = 0;
  let bitsInBuffer = 0;
  let outIdx = 0;
  for (let i = 0; i < bytes.length; i++) {
    bitBuffer = (bitBuffer << 8) | bytes[i];
    bitsInBuffer += 8;
    while (bitsInBuffer >= 5 && outIdx < ULID_RAND_LEN) {
      bitsInBuffer -= 5;
      target[outIdx++] = (bitBuffer >>> bitsInBuffer) & 0x1f;
    }
  }
}

function incrementRandomDigits(digits: Uint8Array): boolean {
  for (let i = digits.length - 1; i >= 0; i--) {
    if (digits[i] < 31) {
      digits[i] += 1;
      return true;
    }
    digits[i] = 0;
  }
  return false;
}

/**
 * Generates a 26-character monotonic lowercase Crockford Base32 ULID.
 */
export function generateUlid(nowMs: number = Date.now()): string {
  const ts = Math.max(0, Math.floor(nowMs));
  if (ts > lastTimestampMs) {
    lastTimestampMs = ts;
    fillRandomDigits(lastRandomDigits);
  } else {
    // Same (or clock-regressed) millisecond: monotonically increment random payload
    if (!incrementRandomDigits(lastRandomDigits)) {
      lastTimestampMs += 1;
      fillRandomDigits(lastRandomDigits);
    }
  }

  let randStr = '';
  for (let i = 0; i < ULID_RAND_LEN; i++) {
    randStr += CROCKFORD_ALPHABET[lastRandomDigits[i]];
  }
  return encodeTime(lastTimestampMs) + randStr;
}

/**
 * Generates a canonical 30-character NodeStack internal ID:
 * `<3-char prefix>_<26-char lowercase Crockford Base32 ULID>`.
 */
export function generateId(prefix: IdPrefix): string {
  return `${prefix}_${generateUlid()}`;
}

/**
 * Checks whether a value is a valid 30-character prefixed ULID (optionally for a specific prefix).
 */
export function isPrefixedUlid(value: unknown, prefix?: IdPrefix): boolean {
  if (typeof value !== 'string') return false;
  if (prefix) {
    return value.startsWith(`${prefix}_`) && ULID_REGEX.test(value.slice(4));
  }
  return PREFIXED_ULID_REGEX.test(value);
}
