#!/usr/bin/env node
// Activation codes for the offline app, from the command line. Activation-Codes.cmd opens the
// same thing as a window (scripts/license-gui.mjs).
//
// The seller keeps a private key; the app holds only the matching public key
// (src/app/core/license-key.ts) and checks codes on the device, with no server.
// A code names the customer, so every copy shows who it was licensed to.
//
//   node scripts/license.mjs keygen          make the key pair (once, ever)
//   node scripts/license.mjs issue "Customer name" [--device XXXX-XXXX-XXXX-XXXX]
//                                            [--days N | --months N | --until yyyy-mm-dd]
//                                            [--note "for the log only"]
//   node scripts/license.mjs verify <code>   show what a code says, checked with the public key
//
// --device ties the code to the customer's device number (shown on the app's activation
// screen): it opens nowhere else, so it cannot be passed on. Without it the code works on any
// device. --days, --months or --until give the code a last day; without one it has no end.
//
// The private key is read from EDUCORE_LICENSE_KEY, or from
// ~/.educore-license/private-key.pem. It must never be committed or shared:
// whoever has it can make codes. Keep a backup of it somewhere safe.
// Codes made are logged next to it (issued.jsonl), or in EDUCORE_LICENSE_LOG.

import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  LicenseError,
  addDays,
  addMonths,
  formatDeviceId,
  isIsoDate,
  issueCode,
  keyPath,
  localDate,
  logPath,
  publicKeyFile,
  readCode,
} from './license-core.mjs';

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

/** "Name words --device X --days 30" → { name: "Name words", device: "X", days: "30" }. */
function parseIssue(args) {
  const options = {};
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const match = /^--(device|days|months|until|note)$/.exec(args[i]);
    if (match) {
      if (i + 1 >= args.length) {
        fail(`--${match[1]} needs a value.`);
      }
      options[match[1]] = args[++i];
    } else if (args[i].startsWith('--')) {
      fail(`Unknown option ${args[i]}.`);
    } else {
      words.push(args[i]);
    }
  }
  return { name: words.join(' '), ...options };
}

function lastDayOf({ days, months, until }) {
  const given = [days, months, until].filter((value) => value !== undefined);
  if (given.length > 1) {
    fail('Give only one of --days, --months or --until.');
  }
  const count = (value, what) => {
    if (!/^\d+$/.test(value)) {
      fail(`--${what} takes a whole number.`);
    }
    return Number(value);
  };
  if (days !== undefined) {
    return addDays(localDate(), count(days, 'days'));
  }
  if (months !== undefined) {
    return addMonths(localDate(), count(months, 'months'));
  }
  if (until !== undefined && !isIsoDate(until)) {
    fail('--until takes a real date, as yyyy-mm-dd.');
  }
  return until ?? '';
}

function issue(args) {
  const options = parseIssue(args);
  if (!options.name.trim()) {
    fail('Give the customer name: node scripts/license.mjs issue "Customer name" --device XXXX-XXXX-XXXX-XXXX');
  }
  const expires = lastDayOf(options);
  try {
    const { code, payload } = issueCode({
      name: options.name,
      device: options.device ?? '',
      expires,
      note: options.note ?? '',
    });
    console.log(code);
    const terms = [
      payload.device ? `device ${formatDeviceId(payload.device)}` : 'ANY device',
      payload.expires ? `last day ${payload.expires}` : 'no end',
    ];
    console.error(`Issued to ${payload.name} on ${payload.issued}: ${terms.join(', ')} (id ${payload.id}).`);
    if (!payload.device) {
      console.error('Warning: without --device this code opens on any device, so it can be passed on.');
    }
    if (payload.expires && payload.expires < payload.issued) {
      console.error('Warning: the last day is already past, so the code is expired from the start.');
    }
    console.error(`Logged in ${logPath}.`);
  } catch (error) {
    if (error instanceof LicenseError) {
      fail(error.message);
    }
    throw error;
  }
}

function check(code) {
  const result = readCode(code);
  if (!result.ok) {
    fail(
      result.reason === 'not_a_code'
        ? 'Not an activation code.'
        : 'Invalid: the signature does not match the public key in the app.',
    );
  }
  const p = result.payload;
  console.log(`Valid: ${JSON.stringify(p)}`);
  const today = localDate();
  if (p.expires) {
    console.log(p.expires < today ? `Expired after ${p.expires}.` : `Works through ${p.expires}.`);
  }
  console.log(p.device ? `Only on device ${formatDeviceId(p.device)}.` : 'On any device.');
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case 'keygen':
    keygen();
    break;
  case 'issue':
    issue(rest);
    break;
  case 'verify':
    check(rest[0]);
    break;
  default:
    fail(
      'Usage: node scripts/license.mjs keygen | issue "Customer name" [--device X] [--days N | --months N | --until yyyy-mm-dd] [--note text] | verify <code>',
    );
}
