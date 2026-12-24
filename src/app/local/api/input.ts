import { normalizePhone } from './phones';
import { ErrorCodes, ValidationErrors } from './result';

/**
 * Reads what people type, as the server's Input class: trims, checks lengths and phones, and
 * records problems in a {@link ValidationErrors}.
 */

/** A body as an object (an empty one for anything else), so handlers read fields safely. */
export function bodyOf(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return '';
}

/** Trimmed, inner whitespace collapsed; records `required` or `too_long`. */
export function requiredText(
  value: unknown,
  maxLength: number,
  field: string,
  errors: ValidationErrors,
): string {
  const text = asText(value).split(/\s+/).filter(Boolean).join(' ');
  if (text.length === 0) {
    errors.add(field, ErrorCodes.required);
  } else if (text.length > maxLength) {
    errors.add(field, ErrorCodes.tooLong);
  }
  return text;
}

/** Trimmed, or null when blank; records `too_long`. */
export function optionalText(
  value: unknown,
  maxLength: number,
  field: string,
  errors: ValidationErrors,
): string | null {
  const text = asText(value).trim();
  if (!text) {
    return null;
  }
  if (text.length > maxLength) {
    errors.add(field, ErrorCodes.tooLong);
  }
  return text;
}

/** Phone digits as stored, or null when blank; records `invalid_phone`. */
export function optionalPhone(
  value: unknown,
  field: string,
  errors: ValidationErrors,
): string | null {
  const text = asText(value);
  if (!text.trim()) {
    return null;
  }
  const phone = normalizePhone(text);
  if (phone === null) {
    errors.add(field, ErrorCodes.invalidPhone);
  }
  return phone;
}

/** A whole number, or null when the value is not one. */
export function intOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === 'string' && /^-?\d{1,15}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

/** A whole number, or the fallback when missing (as a C# `int` defaults to 0). */
export function intOr(value: unknown, fallback = 0): number {
  return intOrNull(value) ?? fallback;
}

export function boolOf(value: unknown): boolean {
  return value === true || value === 'true' || value === 1;
}

/** A query flag such as `includeArchived=true`. */
export function queryFlag(query: URLSearchParams, name: string): boolean {
  return (query.get(name) ?? '').toLowerCase() === 'true';
}

export function queryInt(query: URLSearchParams, name: string): number | null {
  const value = query.get(name);
  return value === null || value === '' ? null : intOrNull(value);
}

/** True for a real calendar date written 'YYYY-MM-DD'. */
export function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** A date given as 'YYYY-MM-DD' or a longer ISO string, or null. */
export function dateOrNull(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const text = value.trim().slice(0, 10);
  return isDate(text) ? text : null;
}

/** A month given as 'YYYY-MM' or a date, as its first day; null when it is not one. */
export function monthOrNull(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const text = value.trim();
  if (/^\d{4}-\d{2}$/.test(text)) {
    return isDate(`${text}-01`) ? `${text}-01` : null;
  }
  const date = dateOrNull(text);
  return date ? `${date.slice(0, 7)}-01` : null;
}

/** 'YYYY-MM-DD' plus whole days. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const moved = new Date(Date.UTC(y, m - 1, d + days));
  return moved.toISOString().slice(0, 10);
}

/** The first day of the month `months` after the month of `date`. */
export function addMonths(date: string, months: number): string {
  const [y, m] = date.split('-').map(Number);
  const moved = new Date(Date.UTC(y, m - 1 + months, 1));
  return moved.toISOString().slice(0, 10);
}

export function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

/** The last day of the month of `date`. */
export function monthEnd(date: string): string {
  return addDays(addMonths(date, 1), -1);
}

/** Day of the week, 0 = Sunday (as .NET DayOfWeek). */
export function dayOfWeek(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Whole days from `from` to `to`. */
export function daysBetween(from: string, to: string): number {
  const ms = (value: string) => {
    const [y, m, d] = value.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

/** Paging as the server's: page from 1, size clamped to 1..max (default when missing). */
export function paging(
  query: URLSearchParams,
  defaultSize = 50,
  maxSize = 200,
): { page: number; pageSize: number; offset: number } {
  const page = Math.max(1, queryInt(query, 'page') ?? 1);
  const pageSize = Math.min(maxSize, Math.max(1, queryInt(query, 'pageSize') ?? defaultSize));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** As the server's PagedResult. */
export interface PagedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** Placeholders for an IN list: `(?, ?, ?)`. */
export function inList(values: readonly unknown[]): string {
  return `(${values.map(() => '?').join(', ')})`;
}

/** Text for a LIKE pattern, with its wildcards escaped (use with `ESCAPE '\\'`). */
export function likeText(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
