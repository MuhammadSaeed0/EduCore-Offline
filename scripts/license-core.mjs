// Activation codes, shared by the command line (license.mjs) and the window (license-gui.mjs).
//
// A code is "EC1.<payload>.<signature>": the payload is JSON, the signature is ECDSA P-256 over
// it with the seller's private key. The app checks it with the public key in
// src/app/core/license-key.ts, on the device and with no server.
//
// Payload, version 2 (version 1 codes have no "expires" or "device" and keep working):
//   { v: 2, id, name, issued: "yyyy-mm-dd", expires?: "yyyy-mm-dd", device?: "16 symbols" }
// "expires" is the last day the code works, by the customer's own calendar. "device" is the
// customer's device number (shown on the app's activation screen); the code opens nowhere else.
//
// Every code made here is also written to a log next to the private key (one JSON per line),
// so the seller can look a customer up or send the same code again.

import { createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeviceId, isIsoDate, localDate, normalizeDeviceId } from './license-shared.mjs';

export * from './license-shared.mjs';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const keyPath =
  process.env.EDUCORE_LICENSE_KEY || join(homedir(), '.educore-license', 'private-key.pem');
export const logPath = process.env.EDUCORE_LICENSE_LOG || join(dirname(keyPath), 'issued.jsonl');
export const publicKeyFile = join(root, 'src', 'app', 'core', 'license-key.ts');
export const prefix = 'EC1';

/** A request the seller can fix: the code says what, the message says it in English. */
export class LicenseError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const hasKey = () => existsSync(keyPath);

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

/**
 * Makes and logs a code. `device` and `expires` are optional: without a device the code opens on
 * any device (it can be passed on), without `expires` it has no end.
 */
export function issueCode({ name, device = '', expires = '', note = '' } = {}) {
  const customer = String(name ?? '').trim();
  if (!customer) {
    throw new LicenseError('name_required', 'Give the customer name.');
  }
  if (customer.length > 120) {
    throw new LicenseError('name_too_long', 'The customer name is longer than 120 characters.');
  }
  const deviceId = device ? normalizeDeviceId(device) : '';
  if (deviceId && !isDeviceId(deviceId)) {
    throw new LicenseError(
      'device_invalid',
      'That device number is not complete or has a typo: it is 16 symbols, as the activation screen shows it.',
    );
  }
  const lastDay = String(expires ?? '').trim();
  if (lastDay && !isIsoDate(lastDay)) {
    throw new LicenseError('date_invalid', 'The last day must be a real date, as yyyy-mm-dd.');
  }
  if (!hasKey()) {
    throw new LicenseError('no_key', `There is no private key at ${keyPath}.`);
  }
  const key = createPrivateKey(readFileSync(keyPath));
  const payload = { v: 2, id: randomUUID(), name: customer, issued: localDate() };
  if (lastDay) {
    payload.expires = lastDay;
  }
  if (deviceId) {
    payload.device = deviceId;
  }
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  // IEEE P1363 (r || s) is the signature format WebCrypto verifies.
  const signature = sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' });
  const code = `${prefix}.${b64url(data)}.${b64url(signature)}`;
  appendLog({ at: new Date().toISOString(), ...payload, note: String(note ?? '').trim(), code });
  return { code, payload };
}

/** What a code says, when it is signed with the seller's key: { ok, payload } or { ok, reason }. */
export function readCode(text) {
  const parts = String(text ?? '')
    .replace(/\s+/g, '')
    .split('.');
  if (parts.length !== 3 || parts[0] !== prefix) {
    return { ok: false, reason: 'not_a_code' };
  }
  try {
    const source = readFileSync(publicKeyFile, 'utf8');
    const field = (k) => source.match(new RegExp(`\\b${k}: '([^']+)'`))?.[1];
    const key = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: field('x'), y: field('y') },
      format: 'jwk',
    });
    const data = Buffer.from(parts[1], 'base64url');
    const signature = Buffer.from(parts[2], 'base64url');
    if (!verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature)) {
      return { ok: false, reason: 'bad_signature' };
    }
    return { ok: true, payload: JSON.parse(data.toString('utf8')) };
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }
}

function appendLog(entry) {
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
}

/** Every logged code, newest first; a damaged line is skipped. */
export function readLog() {
  if (!existsSync(logPath)) {
    return [];
  }
  return readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    })
    .reverse();
}
