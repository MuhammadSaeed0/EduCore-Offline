/**
 * What people type for a phone or e-mail, read as the server reads it (LoginIdentifier): phone
 * numbers become digits, Arabic digits included, and +20 / 0020 become 0.
 */

const minPhoneDigits = 8;
const maxPhoneDigits = 15;

export function isEmail(value: string): boolean {
  return value.includes('@');
}

/** Upper case, trimmed: how e-mails are compared (as ASP.NET Identity does). */
export function normalizeEmail(value: string): string {
  return value.trim().toUpperCase();
}

function digitsOf(value: string, allowPlusOnce: boolean): { digits: string; plus: boolean } | null {
  let digits = '';
  let plus = false;
  for (const ch of value.trim()) {
    const code = ch.charCodeAt(0);
    if (ch >= '0' && ch <= '9') {
      digits += ch;
    } else if (code >= 0x0660 && code <= 0x0669) {
      digits += String(code - 0x0660);
    } else if (code >= 0x06f0 && code <= 0x06f9) {
      digits += String(code - 0x06f0);
    } else if (ch === '+' && digits.length === 0 && (!plus || !allowPlusOnce)) {
      plus = true;
    } else if (!' -().'.includes(ch)) {
      return null;
    }
  }
  return { digits, plus };
}

function national(digits: string, plus: boolean): string {
  if (plus && digits.startsWith('20')) {
    return '0' + digits.slice(2);
  }
  if (digits.startsWith('0020')) {
    return '0' + digits.slice(4);
  }
  return digits;
}

/** The phone as stored, or null when it is not a plausible phone number. */
export function normalizePhone(value: string | null | undefined): string | null {
  if (!value || !value.trim()) {
    return null;
  }
  const read = digitsOf(value, false);
  if (!read) {
    return null;
  }
  const number = national(read.digits, read.plus);
  return number.length >= minPhoneDigits && number.length <= maxPhoneDigits ? number : null;
}

/** A search box read as part of a phone number, or null to search it as a name. */
export function phoneSearchDigits(value: string | null | undefined): string | null {
  if (!value || !value.trim()) {
    return null;
  }
  const read = digitsOf(value, true);
  if (!read) {
    return null;
  }
  const number = national(read.digits, read.plus);
  return number.length > 0 ? number : null;
}
