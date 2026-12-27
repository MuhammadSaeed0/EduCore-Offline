import { Injectable, InjectionToken, inject } from '@angular/core';

/**
 * This device's number. It comes from a key pair the browser makes once and keeps on this device
 * without ever handing out its private half, so the number cannot be taken to another device by
 * typing it in there. An activation code made for one device names its number and opens nowhere
 * else, so a customer cannot pass their code on.
 *
 * The number is lost with the browser's data for the app ("clear site data", a new computer, a
 * new browser profile): that device gets a new number and needs a new code.
 * The data itself has a copy outside the browser (src/app/local/copy), which this does not touch.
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

@Injectable({ providedIn: 'root' })
export class DeviceService {
  private readonly store = inject(DEVICE_KEY_STORE);
  private known: Promise<string | null> | null = null;

  /** This device's number (16 symbols, no dashes); null when the browser cannot keep it. */
  id(): Promise<string | null> {
    this.known ??= this.findOrMake().catch(() => null);
    return this.known;
  }

  private async findOrMake(): Promise<string> {
    // Two windows opened together on a new device must not make two different numbers.
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    const pair = locks
      ? await locks.request('educore-device-key', () => this.pair())
      : await this.pair();
    return deviceIdOf(pair.publicKey);
  }

  private async pair(): Promise<CryptoKeyPair> {
    const saved = await this.store.read();
    if (saved && (await belongTogether(saved))) {
      return saved;
    }
    const made = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ]);
    await this.store.write(made);
    return made;
  }
}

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

async function deviceIdOf(publicKey: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', publicKey);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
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

const databaseName = 'educore-device';
const storeName = 'keys';
const keyName = 'device';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const request = work(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

/** The browser keeps the key pair as it is: the private half stays unreadable to any page. */
const browserKeyStore: DeviceKeyStore = {
  read: async () =>
    ((await withStore('readonly', (store) => store.get(keyName))) as CryptoKeyPair | undefined) ??
    null,
  write: async (pair) => {
    await withStore('readwrite', (store) => store.put(pair, keyName));
  },
};
