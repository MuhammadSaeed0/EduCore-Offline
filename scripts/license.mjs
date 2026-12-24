#!/usr/bin/env node
// Activation codes for the offline app.
//
// The seller keeps a private key; the app holds only the matching public key
// (src/app/core/license-key.ts) and checks codes on the device, with no server.
// A code names the customer, so every copy shows who it was licensed to.
//
//   node scripts/license.mjs keygen                 make the key pair (once)
//   node scripts/license.mjs issue "Customer name"  print an activation code
//   node scripts/license.mjs verify <code>          check a code with the public key
//
// The private key is read from EDUCORE_LICENSE_KEY, or from
// ~/.educore-license/private-key.pem. It must never be committed or shared:
// whoever has it can make codes. Keep a backup of it somewhere safe.

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const keyPath =
  process.env.EDUCORE_LICENSE_KEY || join(homedir(), '.educore-license', 'private-key.pem');
const publicKeyFile = join(root, 'src', 'app', 'core', 'license-key.ts');
const prefix = 'EC1';

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function keygen() {
  if (existsSync(keyPath)) {
    fail(
      `A private key already exists at ${keyPath}. A new one would make every code issued so far stop working.`,
    );
  }
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writePublicKey(publicKey.export({ format: 'jwk' }));
  console.log(`Private key: ${keyPath} (back it up; never commit it)`);
  console.log(`Public key written to ${publicKeyFile}; commit that file and rebuild the app.`);
}

function writePublicKey(jwk) {
  const body = `/**
 * The public half of the seller's activation key (P-256). Made by \`node scripts/license.mjs keygen\`.
 * It can only check codes, not make them; the private half never leaves the seller.
 */
export const licensePublicKey: JsonWebKey = {
  kty: '${jwk.kty}',
  crv: '${jwk.crv}',
  x: '${jwk.x}',
  y: '${jwk.y}',
};
`;
  writeFileSync(publicKeyFile, body);
}

function issue(name) {
  if (!name || !name.trim()) {
    fail('Give the customer name: node scripts/license.mjs issue "Customer name"');
  }
  if (!existsSync(keyPath)) {
    fail(`No private key at ${keyPath}. Run keygen first, or set EDUCORE_LICENSE_KEY.`);
  }
  const key = createPrivateKey(readFileSync(keyPath));
  const payload = {
    v: 1,
    id: randomUUID(),
    name: name.trim(),
    issued: new Date().toISOString().slice(0, 10),
  };
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  // IEEE P1363 (r || s) is the signature format WebCrypto verifies.
  const signature = sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' });
  const code = `${prefix}.${b64url(data)}.${b64url(signature)}`;
  console.log(code);
  console.error(`Issued to ${payload.name} on ${payload.issued} (id ${payload.id}).`);
}

function check(code) {
  const parts = (code || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== prefix) {
    fail('Not an activation code.');
  }
  const source = readFileSync(publicKeyFile, 'utf8');
  const field = (k) => source.match(new RegExp(`\\b${k}: '([^']+)'`))?.[1];
  const key = createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: field('x'), y: field('y') },
    format: 'jwk',
  });
  const data = Buffer.from(parts[1], 'base64url');
  const ok = verify(
    'sha256',
    data,
    { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(parts[2], 'base64url'),
  );
  if (!ok) {
    fail('Invalid: the signature does not match the public key in the app.');
  }
  console.log(`Valid: ${JSON.stringify(JSON.parse(data.toString('utf8')))}`);
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case 'keygen':
    keygen();
    break;
  case 'issue':
    issue(rest.join(' '));
    break;
  case 'verify':
    check(rest[0]);
    break;
  default:
    fail('Usage: node scripts/license.mjs keygen | issue "Customer name" | verify <code>');
}
