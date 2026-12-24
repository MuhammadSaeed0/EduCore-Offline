import { TestBed } from '@angular/core/testing';
import { testLicenseCode } from '../testing/license';
import { LicenseService, licenseStorageKey } from './license';

describe('LicenseService', () => {
  let licenses: LicenseService;

  beforeEach(() => {
    localStorage.clear();
    licenses = TestBed.inject(LicenseService);
  });

  afterEach(() => localStorage.clear());

  it('accepts a code signed with the seller key and names the customer', async () => {
    expect(await licenses.check(testLicenseCode)).toEqual({
      id: 'b2f233ef-3fbc-4b62-9c61-bc79b33076e1',
      name: 'سنتر الاختبار',
      issued: '2026-12-24',
    });
  });

  it('refuses a code whose name or signature was changed', async () => {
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
    expect(await licenses.check(`${prefix}.${otherName}.${signature}`)).toBeNull();
    expect(await licenses.check(`${prefix}.${data}.${signature.slice(0, -4)}AAAA`)).toBeNull();
    expect(await licenses.check('not a code')).toBeNull();
    expect(await licenses.check('')).toBeNull();
  });

  it('saves a good code on the device and reads it back', async () => {
    expect(await licenses.activate('bad')).toBeNull();
    expect(localStorage.getItem(licenseStorageKey)).toBeNull();

    // Spaces and line breaks from a pasted message are ignored.
    const pasted = testLicenseCode.slice(0, 40) + '\n ' + testLicenseCode.slice(40);
    expect((await licenses.activate(pasted))?.name).toBe('سنتر الاختبار');
    expect(localStorage.getItem(licenseStorageKey)).toBe(testLicenseCode);

    licenses.current.set(null);
    expect((await licenses.load())?.name).toBe('سنتر الاختبار');
    expect(licenses.current()?.name).toBe('سنتر الاختبار');
  });

  it('treats a tampered saved code as no licence', async () => {
    localStorage.setItem(licenseStorageKey, testLicenseCode.slice(0, -2) + 'zz');
    expect(await licenses.load()).toBeNull();
  });
});
