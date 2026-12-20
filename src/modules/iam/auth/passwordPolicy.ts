import { AppError } from '../../../kernel/errors/AppError';

export const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  '12345678',
  '123456789',
  '1234567890',
  'qwertyuiop',
  'asdfghjkl',
  'adminadmin',
  'letmein123',
  'welcome123',
  'iloveyou1',
]);

/**
 * Validates password strength, configurable minimum length, maximum length, and common weak passwords.
 */
export function validatePasswordStrength(password: string, minLength = 8): void {
  const effectiveMin = Math.max(8, Math.min(128, Math.floor(Number(minLength) || 8)));
  if (!password || typeof password !== 'string' || password.length < effectiveMin) {
    throw new AppError(`Password must be at least ${effectiveMin} characters long`, 400);
  }
  if (password.length > 128) {
    throw new AppError('Password must not exceed 128 characters', 400);
  }
  if (COMMON_WEAK_PASSWORDS.has(password.toLowerCase())) {
    throw new AppError('Password is too common and easily guessed. Please choose a stronger password.', 400);
  }
  if (/^(.)\1+$/.test(password)) {
    throw new AppError('Password cannot be composed of a single repeated character', 400);
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumberOrSymbol = /[0-9!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]/.test(password);
  if (!hasLetter || !hasNumberOrSymbol) {
    throw new AppError('Password must contain both letters and at least one number or special character', 400);
  }
}
