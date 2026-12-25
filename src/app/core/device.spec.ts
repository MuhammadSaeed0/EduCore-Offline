import { Injector } from '@angular/core';
import { testDeviceId } from '../testing/license';
import {
  DEVICE_KEY_STORE,
  DeviceKeyStore,
  DeviceService,
  formatDeviceId,
  isDeviceId,
  normalizeDeviceId,
} from './device';

const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function memoryStore(): DeviceKeyStore & { saved: CryptoKeyPair | null } {
  return {
    saved: null,
    async read() {
      return this.saved;
    },
    async write(pair) {
      this.saved = pair;
    },
  };
}

/** A fresh service over the given store, as when the app is opened again. */
const serviceWith = (store: DeviceKeyStore) =>
  Injector.create({
    providers: [
      { provide: DEVICE_KEY_STORE, useValue: store },
      { provide: DeviceService, useClass: DeviceService, deps: [] },
    ],
  }).get(DeviceService);

describe('device numbers', () => {
  it('reads a number however it was typed or pasted', () => {
    expect(normalizeDeviceId(' k7q2-m9xh 4tr8-wc3x ')).toBe(testDeviceId);
    expect(normalizeDeviceId('o1il')).toBe('0111');
    expect(formatDeviceId(testDeviceId)).toBe('K7Q2-M9XH-4TR8-WC3X');
  });

  it('checks the last symbol, so any one wrong symbol is caught', () => {
    expect(isDeviceId(testDeviceId)).toBe(true);
    expect(isDeviceId('k7q2-m9xh-4tr8-wc3x')).toBe(true);
    for (let i = 0; i < testDeviceId.length; i++) {
      for (const symbol of alphabet) {
        if (symbol !== testDeviceId[i]) {
          const typo = testDeviceId.slice(0, i) + symbol + testDeviceId.slice(i + 1);
          expect(isDeviceId(typo), typo).toBe(false);
        }
      }
    }
    expect(isDeviceId(testDeviceId.slice(0, 15))).toBe(false);
    expect(isDeviceId(testDeviceId + '0')).toBe(false);
    expect(isDeviceId('K7Q2M9XH4TR8WC3U')).toBe(false);
    expect(isDeviceId('')).toBe(false);
  });
});

describe('DeviceService', () => {
  it('makes a number once and keeps it on the device', async () => {
    const store = memoryStore();
    const first = await serviceWith(store).id();
    expect(first).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
    expect(isDeviceId(first!)).toBe(true);
    expect(store.saved).not.toBeNull();

    // Opened again later: the same key pair, so the same number.
    expect(await serviceWith(store).id()).toBe(first);
  });

  it('makes a new number when the kept halves do not belong together', async () => {
    const real = memoryStore();
    const realNumber = await serviceWith(real).id();

    // Another device's public half next to this device's own private half.
    const own = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ]);
    const borrowed = memoryStore();
    borrowed.saved = { publicKey: real.saved!.publicKey, privateKey: own.privateKey };

    const number = await serviceWith(borrowed).id();
    expect(number).not.toBeNull();
    expect(number).not.toBe(realNumber);
    expect(borrowed.saved.publicKey).not.toBe(real.saved!.publicKey);
  });

  it('has no number when the browser cannot keep one', async () => {
    const broken: DeviceKeyStore = {
      read: () => Promise.reject(new Error('no storage')),
      write: () => Promise.resolve(),
    };
    expect(await serviceWith(broken).id()).toBeNull();
  });
});
