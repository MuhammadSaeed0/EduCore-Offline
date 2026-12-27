import { Injector } from '@angular/core';
import { testComputer } from '../testing/computer';
import { testDeviceId } from '../testing/license';
import {
  DEVICE_KEY_STORE,
  DeviceKeyStore,
  DeviceService,
  formatDeviceId,
  isDeviceId,
  normalizeDeviceId,
} from './device';
import { COMPUTER, Computer } from './computer';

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
const serviceWith = (store: DeviceKeyStore, computer: Computer | null = null) =>
  Injector.create({
    providers: [
      { provide: DEVICE_KEY_STORE, useValue: store },
      { provide: COMPUTER, useValue: () => Promise.resolve(computer) },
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

describe('DeviceService on a computer that remembers', () => {
  const seen = { id: 'a', at: 5 };

  /** A computer activated with "code", and its number. */
  async function activated() {
    const computer = testComputer();
    const store = memoryStore();
    const device = serviceWith(store, computer);
    const number = (await device.id())!;
    await device.remember('code', number, seen);
    return { computer, store, number };
  }

  it('remembers the number and the code after the browser is cleared', async () => {
    const { computer, number } = await activated();
    const emptied = memoryStore();
    const device = serviceWith(emptied, computer);

    expect(await device.recall()).toEqual({ device: number, code: 'code', seen });
    expect(await device.id()).toBe(number);
    expect(await device.owns(number)).toBe(true);
    // No second number is made while the first is remembered.
    expect(emptied.saved).toBeNull();
  });

  it('still remembers after a second clear and a renewed code', async () => {
    const { computer, number } = await activated();
    await serviceWith(memoryStore(), computer).remember('renewed', number, null);

    const device = serviceWith(memoryStore(), computer);
    expect(await device.recall()).toEqual({ device: number, code: 'renewed', seen: null });
  });

  it('remembers nothing on another computer, even with the note copied there', async () => {
    const { computer, number } = await activated();
    const other = testComputer(computer.note);
    const device = serviceWith(memoryStore(), other);

    expect(await device.recall()).toBeNull();
    expect(await device.owns(number)).toBe(false);
    expect(await device.id()).not.toBe(number);
  });

  it('does not take the number of another device written into the note', async () => {
    const mine = await activated();
    const theirs = await activated();
    const note = JSON.parse(mine.computer.note!);
    note.key = JSON.parse(theirs.computer.note!).key;
    mine.computer.note = JSON.stringify(note);

    expect(await serviceWith(memoryStore(), mine.computer).recall()).toBeNull();
  });

  it('keeps the browser number working when the note is unreadable, and mends the note', async () => {
    const { computer, store, number } = await activated();
    computer.note = '{ half a note';
    const device = serviceWith(store, computer);

    expect(await device.recall()).toBeNull();
    expect(await device.id()).toBe(number);
    await device.remember('code', number, null);
    expect((await serviceWith(memoryStore(), computer).recall())?.device).toBe(number);
  });

  it('accepts both numbers when the browser made a new one meanwhile', async () => {
    const { computer, number } = await activated();
    const store = memoryStore();
    const newer = (await serviceWith(store).id())!;
    const device = serviceWith(store, computer);

    expect(await device.owns(newer)).toBe(true);
    expect(await device.owns(number)).toBe(true);
    // Activated again for the newer number: that is the one remembered from now on.
    await device.remember('newer code', newer, null);
    expect(await serviceWith(memoryStore(), computer).recall()).toEqual({
      device: newer,
      code: 'newer code',
      seen: null,
    });
  });

  it('never fails when the computer cannot be read', async () => {
    const broken: Computer = {
      identity: () => Promise.reject(new Error('gone')),
      kept: () => Promise.reject(new Error('gone')),
      keep: () => Promise.reject(new Error('gone')),
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const device = serviceWith(memoryStore(), broken);

    const number = await device.id();
    expect(number).not.toBeNull();
    await expect(device.remember('code', number, null)).resolves.toBeUndefined();
    vi.restoreAllMocks();
  });

  it('does not sign again while nothing about the computer changed', async () => {
    const { computer, store, number } = await activated();
    const before = computer.note;
    await serviceWith(store, computer).remember('code', number, seen);
    expect(computer.note).toBe(before);
  });

  it('signs again when the computer changed while the browser still has its key', async () => {
    const { computer, store, number } = await activated();
    const upgraded = testComputer(computer.note);
    const device = serviceWith(store, upgraded);
    expect(await device.recall()).toBeNull();

    await device.remember('code', number, seen);
    expect((await serviceWith(memoryStore(), upgraded).recall())?.device).toBe(number);
  });

  it('writes nothing on a computer it cannot tell from others', async () => {
    const computer = { ...testComputer(), identity: () => Promise.resolve(null) };
    const device = serviceWith(memoryStore(), computer);
    await device.remember('code', (await device.id())!, null);
    expect(computer.note).toBeNull();
  });

  it('says the code is remembered only once it can come back after a clear', async () => {
    const { computer, store, number } = await activated();
    const remembered = async (computer: Computer, keys = store) => {
      const device = serviceWith(keys, computer);
      expect(device.remembered()).toBe(false);
      await device.remember('code', number, null);
      return device.remembered();
    };

    expect(await remembered(computer)).toBe(true);
    expect(await remembered({ ...testComputer(), identity: () => Promise.resolve(null) })).toBe(
      false,
    );
    // Kept in the browser alone: the folder is not chosen yet.
    expect(await remembered({ ...testComputer(), keep: () => Promise.resolve(false) })).toBe(false);
    // A new graphics card after the key was lost: the old note cannot be signed for it.
    const kept = await computer.kept();
    const changed = { ...testComputer(), kept: () => Promise.resolve(kept) };
    expect(await remembered(changed, memoryStore())).toBe(false);
  });

  it('remembers a code for any device as well', async () => {
    const computer = testComputer();
    await serviceWith(memoryStore(), computer).remember('any', null, null);
    expect((await serviceWith(memoryStore(), computer).recall())?.code).toBe('any');
  });
});
