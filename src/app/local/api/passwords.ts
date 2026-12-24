/**
 * Passwords are kept as PBKDF2-SHA256 hashes with a random salt, never as text:
 * `pbkdf2-sha256$iterations$salt$hash` (base64). Sign-in on this device only, so the hash keeps a
 * copied database file from giving the passwords away; it does not protect the data in it.
 */

const iterations = 120_000;
const scheme = 'pbkdf2-sha256';

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, iterations);
  return `${scheme}$${iterations}$${toBase64(salt)}$${toBase64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, count, salt, hash] = stored.split('$');
  if (kind !== scheme || !count || !salt || !hash) {
    return false;
  }
  const actual = await derive(password, fromBase64(salt), Number(count));
  const expected = fromBase64(hash);
  if (actual.length !== expected.length) {
    return false;
  }
  let difference = 0;
  for (let i = 0; i < actual.length; i++) {
    difference |= actual[i] ^ expected[i];
  }
  return difference === 0;
}

/** The server's rule: at least 8 characters with a digit. */
export function isStrongPassword(password: string): boolean {
  return password.length >= 8 && /\d/.test(password);
}

/** A random token, e.g. a session stamp. */
export function randomToken(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(16)));
}

async function derive(password: string, salt: Uint8Array, rounds: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: rounds },
    key,
    256,
  );
  return new Uint8Array(bits);
}

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return btoa(text);
}

function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}
