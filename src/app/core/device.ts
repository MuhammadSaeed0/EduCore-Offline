import { Injectable, InjectionToken, inject, signal } from '@angular/core';
import { COMPUTER, Computer, fromBase64, signedBy, toBase64 } from './computer';
import { deviceStore } from './device-store';

/**
 * This device's number. It comes from a key pair the browser makes once and keeps on this device
 * without ever handing out its private half, so the number cannot be taken to another device by
 * typing it in there. An activation code made for one device names its number and opens nowhere
 * else, so a customer cannot pass their code on.
 *
 * The key is lost with the browser's data for the app ("clear site data", a new browser profile).
 * So once a code works here, the key signs a note: "this computer has my number, and this is its
 * code". The computer keeps the note outside the browser (computer.ts), and after a clear it gives
 * the number and the code back. The note names one computer: on another it proves nothing, and that
 * one needs a code of its own.
 */

/** Where the key pair is kept: IndexedDB in the app, memory in tests (jsdom has no IndexedDB). */
export interface DeviceKeyStore {
  read(): Promise<CryptoKeyPair | null>;
  write(pair: CryptoKeyPair): Promise<void>;
}

export const DEVICE_KEY_STORE = new InjectionToken<DeviceKeyStore>('DEVICE_KEY_STORE', {
  providedIn: 'root',
  factory: () => browserKeyStore,
});

/** Crockford's base 32: no I, L, O or U, so a number read out or copied by hand stays clear. */
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Fifteen symbols from the key, then one check symbol. */
const bodyLength = 15;

/** The latest time an expiring code worked here. */
export interface LastSeen {
  /** The code's id. */
  id: string;
  at: number;
}

/** What this computer remembers of its activation. */
export interface Remembered {
  device: string;
  code: string;
  seen: LastSeen | null;
}

/** The note as it is kept. `key` is the public key the number comes from; the rest is base 64. */
interface Note {
  code: string;
  seen: LastSeen | null;
  key: string;
  /** The key's signature on the computer's identity. */
  signature: string;
}

interface Proven extends Remembered {
  note: Note;
  identity: Uint8Array;
}

@Injectable({ providedIn: 'root' })
export class DeviceService {
  private readonly store = inject(DEVICE_KEY_STORE);
  private readonly findComputer = inject(COMPUTER);
  private computer: Computer | null = null;
  private proven: Proven | null = null;

  /** Whether the activation would come back if the browser were cleared now. */
  readonly remembered = signal(false);

  /** This device's number (16 symbols, no dashes); null when the browser cannot keep it. */
  async id(): Promise<string | null> {
    try {
      return (await this.recall())?.device ?? (await deviceIdOf(await this.keys(true)));
    } catch {
      return null;
    }
  }

  /** Whether the number is this device's: the browser's own, or the one the computer remembers. */
  async owns(number: string): Promise<boolean> {
    const own = await this.keys(false).catch(() => null);
    return (
      (own !== null && (await deviceIdOf(own)) === number) ||
      (await this.recall())?.device === number
    );
  }

  /** The activation this computer remembers; null when there is none or it is another computer's. */
  async recall(): Promise<Remembered | null> {
    const proven = await this.prove();
    return proven && { device: proven.device, code: proven.code, seen: proven.seen };
  }

  /**
   * Has the computer remember a code that works here (`number`: the device it is for, null for
   * any). Nothing depends on it now, so a failure is only logged; it is tried at each start.
   */
  async remember(code: string, number: string | null, seen: LastSeen | null): Promise<void> {
    try {
      const computer = await this.thisComputer();
      if (!computer) {
        return;
      }
      const known = await this.prove();
      let vouched = known && (number === null || known.device === number) ? known : null;
      const pair = await this.keys(number === null && !vouched);
      const own = pair && (number === null || (await deviceIdOf(pair)) === number) ? pair : null;
      const here = await computer.identity();
      // The computer may have changed (a new graphics card): sign again while the key is here.
      if (own && here && !(vouched && sameBytes(vouched.identity, here))) {
        const key = await rawKeyOf(own);
        const signature = await crypto.subtle.sign(signing, own.privateKey, statement(here));
        vouched = {
          device: await deviceIdOf(own),
          code,
          seen,
          note: { code, seen, key: toBase64(key), signature: toBase64(new Uint8Array(signature)) },
          identity: here,
        };
      }
      if (!vouched) {
        this.remembered.set(false);
        return;
      }
      const note: Note = { ...vouched.note, code, seen };
      const outside = await computer.keep(JSON.stringify(note), vouched.identity);
      this.proven = { ...vouched, code, seen, note };
      this.remembered.set(outside && here !== null && sameBytes(vouched.identity, here));
    } catch (error) {
      this.remembered.set(false);
      console.error('The computer did not remember the activation', error);
    }
  }

  private async thisComputer(): Promise<Computer | null> {
    return (this.computer ??= await this.findComputer());
  }

  private async prove(): Promise<Proven | null> {
    if (this.proven) {
      return this.proven;
    }
    const kept = await this.thisComputer()
      .then((computer) => computer?.kept() ?? [])
      .catch(() => []);
    for (const { note: text, identity } of kept) {
      const note = readNote(text);
      const key = note && fromBase64(note.key);
      if (
        note &&
        key &&
        (await signedBy(key, fromBase64(note.signature), statement(identity)).catch(() => false))
      ) {
        const device = await numberOf(key);
        this.proven = { device, code: note.code, seen: note.seen, note, identity };
        return this.proven;
      }
    }
    return null;
  }

  /** The browser's key pair for this device; made when missing and `make` is set. */
  private keys(make: true): Promise<CryptoKeyPair>;
  private keys(make: boolean): Promise<CryptoKeyPair | null>;
  private keys(make: boolean): Promise<CryptoKeyPair | null> {
    // Two windows opened together on a new device must not make two different numbers.
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    return locks ? locks.request('educore-device-key', () => this.pair(make)) : this.pair(make);
  }

  private async pair(make: boolean): Promise<CryptoKeyPair | null> {
    const saved = await this.store.read();
    if (saved && (await belongTogether(saved))) {
      return saved;
    }
    if (!make) {
      return null;
    }
    const made = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ]);
    await this.store.write(made);
    return made;
  }
}

const signing = { name: 'ECDSA', hash: 'SHA-256' };

/** What a device's key signs: that the computer with this identity has its number. */
function statement(identity: Uint8Array): Uint8Array<ArrayBuffer> {
  const start = new TextEncoder().encode('educore-computer:');
  const bytes = new Uint8Array(start.length + identity.length);
  bytes.set(start);
  bytes.set(identity, start.length);
  return bytes;
}

function readNote(text: string): Note | null {
  try {
    const note = JSON.parse(text) as Partial<Note> | null;
    const { code, key, signature, seen } = note ?? {};
    if (typeof code !== 'string' || typeof key !== 'string' || typeof signature !== 'string') {
      return null;
    }
    // Broken base 64 is a broken note.
    fromBase64(key);
    fromBase64(signature);
    const whole = typeof seen?.id === 'string' && Number.isFinite(seen.at);
    return { code, seen: whole ? { id: seen.id, at: seen.at } : null, key, signature };
  } catch {
    return null;
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * The private half signs and the public half checks it. Someone who put another device's public
 * key next to their own private key, to borrow that device's number, fails here.
 */
async function belongTogether(pair: CryptoKeyPair): Promise<boolean> {
  try {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
    const signature = await crypto.subtle.sign(algorithm, pair.privateKey, challenge);
    return await crypto.subtle.verify(algorithm, pair.publicKey, signature, challenge);
  } catch {
    return false;
  }
}

const rawKeyOf = async (pair: CryptoKeyPair) =>
  new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));

const deviceIdOf = async (pair: CryptoKeyPair) => numberOf(await rawKeyOf(pair));

async function numberOf(rawKey: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', rawKey as BufferSource));
  const body = symbolsOf(digest, bodyLength);
  return body + checkSymbolOf(body);
}

/** The leading bits of the bytes, five at a time, as base-32 symbols. */
function symbolsOf(bytes: Uint8Array, count: number): string {
  let symbols = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      symbols += alphabet[(value >> bits) & 31];
      if (symbols.length === count) {
        return symbols;
      }
    }
  }
  return symbols;
}

/**
 * Luhn mod 32: catches any one wrong symbol and most swapped neighbours, so a number with a typo
 * is refused when the seller types it, before a code is made for a device that does not exist.
 * scripts/license-core.mjs computes the same.
 */
function checkSymbolOf(body: string): string {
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
export function normalizeDeviceId(text: string): string {
  return text
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

/** True for a whole device number whose check symbol matches. */
export function isDeviceId(text: string): boolean {
  const id = normalizeDeviceId(text);
  return (
    id.length === bodyLength + 1 &&
    [...id].every((symbol) => alphabet.includes(symbol)) &&
    checkSymbolOf(id.slice(0, bodyLength)) === id[bodyLength]
  );
}

/** "ABCDEFGHJKMNPQRS" → "ABCD-EFGH-JKMN-PQRS", for reading and copying. */
export function formatDeviceId(id: string): string {
  return id.match(/.{1,4}/g)?.join('-') ?? id;
}

/** The browser keeps the key pair as it is: the private half stays unreadable to any page. */
const browserKeyStore: DeviceKeyStore = {
  read: async () => (await deviceStore.read<CryptoKeyPair>('device')) ?? null,
  write: (pair) => deviceStore.write('device', pair),
};
