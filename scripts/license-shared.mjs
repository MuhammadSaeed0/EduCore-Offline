// Device numbers and dates for activation codes, in plain JavaScript with no Node imports: used by
// license-core.mjs on the command line and by the codes window's page (served as /shared.mjs).
// The app computes device numbers the same way in src/app/core/device.ts.

// Device numbers: Crockford's base 32 (no I, L, O or U), fifteen symbols and a Luhn mod 32 check
// symbol, so a number with a typo is refused before a code is made for a device that does not exist.
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const bodyLength = 15;

function checkSymbolOf(body) {
  let factor = 2;
  let sum = 0;
  for (let i = body.length - 1; i >= 0; i--) {
    const product = factor * alphabet.indexOf(body[i]);
    sum += Math.floor(product / 32) + (product % 32);
    factor = factor === 2 ? 1 : 2;
  }
  return alphabet[(32 - (sum % 32)) % 32];
}

/** As typed or pasted ("abcd efgh-…") → "ABCDEFGH…", reading O as 0 and I or L as 1. */
export function normalizeDeviceId(text) {
  return String(text ?? '')
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

/** True for a whole device number whose check symbol matches. */
export function isDeviceId(text) {
  const id = normalizeDeviceId(text);
  return (
    id.length === bodyLength + 1 &&
    [...id].every((symbol) => alphabet.includes(symbol)) &&
    checkSymbolOf(id.slice(0, bodyLength)) === id[bodyLength]
  );
}

/** "ABCDEFGHJKMNPQRS" → "ABCD-EFGH-JKMN-PQRS". */
export function formatDeviceId(id) {
  return String(id).match(/.{1,4}/g)?.join('-') ?? String(id);
}

/** Fifteen symbols → a whole device number; for tests and examples only. */
export function withCheckSymbol(body) {
  return body + checkSymbolOf(body);
}

// Dates are "yyyy-mm-dd" on the seller's local calendar, as the app reads them on the customer's.

const pad = (n) => String(n).padStart(2, '0');

export function localDate(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function addDays(value, days) {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** "2027-01-31" + 1 month → "2027-02-28": the day is kept unless the month is shorter. */
export function addMonths(value, months) {
  const [year, month, day] = value.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}-${pad(Math.min(day, last))}`;
}
