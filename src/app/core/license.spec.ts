import { TestBed } from '@angular/core/testing';
import { Remembered } from './device';
import { Clock } from '../shared/clock';
import {
  provideTestDevice,
  testAnyDeviceCode,
  testDeviceCode,
  testDeviceId,
  testExpiringCode,
  testLicenseCode,
} from '../testing/license';
import { LicenseService, licenseSeenKey, licenseStorageKey } from './license';

const otherDevice = '0123456789ABCDEZ';
const expiringId = 'cad87be5-402e-46e3-b925-543568e31697';

describe('LicenseService', () => {
  let today: string;
  let now: number;

  /** The service on a device with this number (null: the browser cannot keep one). */
  function on(
    device: string | null = testDeviceId,
    computer: { remembered: Remembered | null } = { remembered: null },
  ): LicenseService {
    TestBed.configureTestingModule({
      providers: [
        provideTestDevice(device, computer),
        { provide: Clock, useValue: { today: () => today, now: () => now } },
      ],
    });
    return TestBed.inject(LicenseService);
  }

  const at = (day: string, time = '10:00:00') => {
    today = day;
    now = Date.parse(`${day}T${time}Z`);
  };

  beforeEach(() => {
    localStorage.clear();
    at('2026-12-25');
  });

  afterEach(() => localStorage.clear());

  it('accepts a version 1 code on any device, with no end', async () => {
    expect(await on(null).check(testLicenseCode)).toEqual({
      ok: true,
      license: {
        id: 'b2f233ef-3fbc-4b62-9c61-bc79b33076e1',
        name: 'سنتر الاختبار',
        issued: '2026-12-24',
        expires: null,
        device: null,
      },
    });
  });

  it('refuses a code whose name or signature was changed', async () => {
    const licenses = on();
    const invalid = { ok: false, problem: { kind: 'invalid' } };
    const [prefix, data, signature] = testLicenseCode.split('.');
    const otherName = btoa(
      String.fromCharCode(
        ...new TextEncoder().encode(
          JSON.stringify({ v: 1, id: 'x', name: 'Someone else', issued: '2026-12-24' }),
        ),
      ),
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(await licenses.check(`${prefix}.${otherName}.${signature}`)).toEqual(invalid);
    expect(await licenses.check(`${prefix}.${data}.${signature.slice(0, -4)}AAAA`)).toEqual(
      invalid,
    );
    expect(await licenses.check('not a code')).toEqual(invalid);
    expect(await licenses.check('')).toEqual(invalid);
  });

  it('opens a code made for a device on that device', async () => {
    expect(await on().check(testDeviceCode)).toEqual({
      ok: true,
      license: {
        id: 'f2413bad-980d-4bb2-ab4e-46c70c802f25',
        name: 'سنتر الاختبار',
        issued: '2026-12-25',
        expires: null,
        device: testDeviceId,
      },
    });
  });

  it('refuses a code made for another device', async () => {
    expect(await on(otherDevice).check(testDeviceCode)).toMatchObject({
      ok: false,
      problem: { kind: 'device', license: { device: testDeviceId } },
    });
  });

  it('refuses a device code when this browser cannot keep a device number', async () => {
    expect(await on(null).check(testDeviceCode)).toEqual({
      ok: false,
      problem: { kind: 'storage' },
    });
  });

  it('works through its last day and stops the day after', async () => {
    const licenses = on();
    at('2027-06-30', '23:00:00');
    expect(await licenses.check(testExpiringCode)).toMatchObject({
      ok: true,
      license: { expires: '2027-06-30', device: testDeviceId },
    });
    at('2027-07-01', '00:30:00');
    expect(await licenses.check(testExpiringCode)).toMatchObject({
      ok: false,
      problem: { kind: 'expired', license: { expires: '2027-06-30' } },
    });
  });

  it('lets an any-device code with a last day open anywhere until then', async () => {
    const licenses = on(null);
    at('2026-12-24');
    expect(await licenses.check(testAnyDeviceCode)).toMatchObject({
      ok: true,
      license: { expires: '2026-12-24', device: null },
    });
    at('2026-12-25');
    expect(await licenses.check(testAnyDeviceCode)).toMatchObject({
      ok: false,
      problem: { kind: 'expired' },
    });
  });

  it('refuses an expiring code when the clock is set back past the last time it worked', async () => {
    const licenses = on();
    expect((await licenses.activate(testExpiringCode)).ok).toBe(true);

    // A day back is a correction, not a trick.
    at('2026-12-24');
    expect(await licenses.load()).not.toBeNull();

    // Three days back would stretch the code, so it is refused, saying when it last worked.
    at('2026-12-22');
    expect(await licenses.load()).toBeNull();
    expect(licenses.problem()).toEqual({
      kind: 'clock',
      license: expect.objectContaining({ id: expiringId }),
      lastSeenUtc: '2026-12-25T10:00:00.000Z',
    });

    // With the clock right again it works, and the mark moves forward.
    at('2026-12-26', '09:00:00');
    expect(await licenses.load()).not.toBeNull();
    expect(licenses.problem()).toBeNull();
    expect(JSON.parse(localStorage.getItem(licenseSeenKey)!)).toEqual({ id: expiringId, at: now });
  });

  it('starts the clock check afresh for a new code', async () => {
    localStorage.setItem(
      licenseSeenKey,
      JSON.stringify({ id: 'an-older-code', at: Date.parse('2027-01-10T00:00:00Z') }),
    );
    expect((await on().activate(testExpiringCode)).ok).toBe(true);
    expect(JSON.parse(localStorage.getItem(licenseSeenKey)!)).toEqual({ id: expiringId, at: now });
  });

  it('keeps no clock mark for a code with no end', async () => {
    expect((await on().activate(testDeviceCode)).ok).toBe(true);
    expect(localStorage.getItem(licenseSeenKey)).toBeNull();
  });

  it('saves a good code on the device and reads it back', async () => {
    const licenses = on();
    expect(await licenses.activate('bad')).toEqual({ ok: false, problem: { kind: 'invalid' } });
    expect(localStorage.getItem(licenseStorageKey)).toBeNull();

    // Spaces and line breaks from a pasted message are ignored.
    const pasted = testLicenseCode.slice(0, 40) + '\n ' + testLicenseCode.slice(40);
    expect(await licenses.activate(pasted)).toMatchObject({
      ok: true,
      license: { name: 'سنتر الاختبار' },
    });
    expect(localStorage.getItem(licenseStorageKey)).toBe(testLicenseCode);

    licenses.current.set(null);
    expect((await licenses.load())?.name).toBe('سنتر الاختبار');
    expect(licenses.current()?.name).toBe('سنتر الاختبار');
  });

  it('keeps the working code when a new one does not work here', async () => {
    const licenses = on(otherDevice);
    await licenses.activate(testLicenseCode);
    expect(await licenses.activate(testDeviceCode)).toMatchObject({
      ok: false,
      problem: { kind: 'device' },
    });
    expect(localStorage.getItem(licenseStorageKey)).toBe(testLicenseCode);
    expect(licenses.current()?.id).toBe('b2f233ef-3fbc-4b62-9c61-bc79b33076e1');
  });

  it('says why the saved code no longer opens the app', async () => {
    localStorage.setItem(licenseStorageKey, testExpiringCode);
    at('2027-07-01');
    const licenses = on();
    expect(await licenses.load()).toBeNull();
    expect(licenses.current()).toBeNull();
    expect(licenses.problem()).toMatchObject({ kind: 'expired' });
  });

  it('treats a tampered saved code as no licence', async () => {
    localStorage.setItem(licenseStorageKey, testLicenseCode.slice(0, -2) + 'zz');
    const licenses = on();
    expect(await licenses.load()).toBeNull();
    expect(licenses.problem()).toEqual({ kind: 'invalid' });
  });

  it('has nothing to report when no code was ever saved', async () => {
    const licenses = on();
    expect(await licenses.load()).toBeNull();
    expect(licenses.problem()).toBeNull();
  });

  describe('on a computer that remembers', () => {
    /** The app opened again with nothing left in the browser, which made another number. */
    function cleared(computer: { remembered: Remembered | null }) {
      localStorage.clear();
      TestBed.resetTestingModule();
      return on(otherDevice, computer);
    }

    it('needs no new code after the browser is cleared', async () => {
      const computer = { remembered: null };
      await on(testDeviceId, computer).activate(testDeviceCode);

      const licenses = cleared(computer);
      expect((await licenses.load())?.device).toBe(testDeviceId);
      expect(licenses.current()?.device).toBe(testDeviceId);
      expect(licenses.problem()).toBeNull();
      expect(localStorage.getItem(licenseStorageKey)).toBe(testDeviceCode);
    });

    it('learns the code of a copy activated before computers remembered', async () => {
      const computer: { remembered: Remembered | null } = { remembered: null };
      localStorage.setItem(licenseStorageKey, testDeviceCode);
      await on(testDeviceId, computer).load();
      await vi.waitFor(() => expect(computer.remembered?.code).toBe(testDeviceCode));
    });

    it('gains no time for an expiring code by clearing the browser', async () => {
      const computer = { remembered: null };
      await on(testDeviceId, computer).activate(testExpiringCode);

      at('2026-12-22');
      const licenses = cleared(computer);
      expect(await licenses.load()).toBeNull();
      expect(licenses.problem()).toMatchObject({ kind: 'clock' });

      at('2027-07-01');
      expect(await licenses.load()).toBeNull();
      expect(licenses.problem()).toMatchObject({ kind: 'expired' });
    });

    it('does not let the last-seen time creep back with repeated clears', async () => {
      const computer: { remembered: Remembered | null } = { remembered: null };
      await on(testDeviceId, computer).activate(testExpiringCode);
      const first = now;

      at('2026-12-24');
      expect(await cleared(computer).load()).not.toBeNull();
      await vi.waitFor(() => expect(localStorage.getItem(licenseSeenKey)).not.toBeNull());
      expect(JSON.parse(localStorage.getItem(licenseSeenKey)!).at).toBe(first);
      expect(computer.remembered?.seen?.at).toBe(first);
    });

    it('uses the remembered code when the one in the browser is spoilt', async () => {
      const computer = { remembered: null };
      await on(testDeviceId, computer).activate(testDeviceCode);
      localStorage.setItem(licenseStorageKey, 'spoilt');
      TestBed.resetTestingModule();
      expect(await on(testDeviceId, computer).load()).not.toBeNull();
    });
  });
});
