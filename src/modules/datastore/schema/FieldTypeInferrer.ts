import { FieldType } from './models/Field';

/**
 * Checks whether a given string is a valid ISO 8601 or standard date string.
 */
export function isDateString(val: any): boolean {
  if (typeof val !== 'string') return false;
  const str = val.trim();
  if (str.length < 8 || str.length > 35) return false;
  if (/^\d+(\.\d+)?$/.test(str)) return false;
  const dateRegex =
    /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;
  if (!dateRegex.test(str)) return false;
  const parsed = Date.parse(str);
  return !isNaN(parsed);
}

/**
 * Infers the NodeStack FieldType (text, number, bool, date, json)
 * from a list of collected values for a specific field.
 */
export function inferFieldType(values: any[]): FieldType {
  const nonNull = values.filter((v) => v !== undefined && v !== null && v !== '');
  if (nonNull.length === 0) {
    return 'text';
  }

  const hasObjectOrArray = nonNull.some((v) => typeof v === 'object');
  if (hasObjectOrArray) {
    return 'json';
  }

  const allBool = nonNull.every((v) => typeof v === 'boolean' || v === 'true' || v === 'false');
  if (allBool) {
    return 'bool';
  }

  const allNumber = nonNull.every((v) => {
    if (typeof v === 'number') {
      return !isNaN(v) && isFinite(v);
    }
    if (typeof v === 'string') {
      const s = v.trim();
      return /^-?\d+(\.\d+)?$/.test(s) && !/^0\d+/.test(s);
    }
    return false;
  });
  if (allNumber) {
    return 'number';
  }

  const allDate = nonNull.every((v) => isDateString(v));
  if (allDate) {
    return 'date';
  }

  return 'text';
}
