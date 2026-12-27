import { Provider, signal } from '@angular/core';
import { DeviceService, Remembered } from '../core/device';

/**
 * Codes issued with the seller's key for the tests. The version 2 ones cannot open a real copy:
 * the device codes name a made-up device number no browser can have, and the any-device code
 * expired on 2026-12-24, before it was made. The version 1 code predates device numbers and opens
 * any copy, so this file must stay in the private repo (the app's build never includes it).
 */

/** Version 1 (any device, no end): `node scripts/license.mjs issue "سنتر الاختبار"`. */
export const testLicenseCode =
  'EC1.eyJ2IjoxLCJpZCI6ImIyZjIzM2VmLTNmYmMtNGI2Mi05YzYxLWJjNzliMzMwNzZlMSIsIm5hbWUiOiLYs9mG2KrYsSDYp9mE2KfYrtiq2KjYp9ixIiwiaXNzdWVkIjoiMjAyNi0xMi0yNCJ9.otWZ9elcRRrlDl7fdnVLzhXHqxC-ux9m_D8cyMRT_5EACPxFVWOsOQ0yb6ggBNHPDLXHKFAJq5J-0Eyar4WsCg';

/** A made-up device number with a good check symbol (K7Q2-M9XH-4TR8-WC3X). */
export const testDeviceId = 'K7Q2M9XH4TR8WC3X';

/** For testDeviceId, no end: `issue "سنتر الاختبار" --device K7Q2M9XH4TR8WC3X`. */
export const testDeviceCode =
  'EC1.eyJ2IjoyLCJpZCI6ImYyNDEzYmFkLTk4MGQtNGJiMi1hYjRlLTQ2YzcwYzgwMmYyNSIsIm5hbWUiOiLYs9mG2KrYsSDYp9mE2KfYrtiq2KjYp9ixIiwiaXNzdWVkIjoiMjAyNi0xMi0yNSIsImRldmljZSI6Iks3UTJNOVhINFRSOFdDM1gifQ.L-pDr0GIxdUZoMvCGMdIrREJlqgGbN_82AfEP__1OWbOOtUjGB1wgrP4DjBPoKqEHHkXx49RhSYhT0tJK-ECKA';

/** For testDeviceId, last day 2027-06-30: `… --device K7Q2M9XH4TR8WC3X --until 2027-06-30`. */
export const testExpiringCode =
  'EC1.eyJ2IjoyLCJpZCI6ImNhZDg3YmU1LTQwMmUtNDZlMy1iOTI1LTU0MzU2OGUzMTY5NyIsIm5hbWUiOiLYs9mG2KrYsSDYp9mE2KfYrtiq2KjYp9ixIiwiaXNzdWVkIjoiMjAyNi0xMi0yNSIsImV4cGlyZXMiOiIyMDI3LTA2LTMwIiwiZGV2aWNlIjoiSzdRMk05WEg0VFI4V0MzWCJ9.pnIga2mZVZoKdfRlkwWj-u1G963o7-c5w0BXB2BvJMN_wY34nPI_ogu5ieKNa0qld4QDBf3WC-hF-_4l4Bqcow';

/** Any device, last day 2026-12-24: `issue "سنتر الاختبار" --until 2026-12-24`. */
export const testAnyDeviceCode =
  'EC1.eyJ2IjoyLCJpZCI6ImI5YjZlNGUzLWIxZmEtNDNlMS04ZDgyLTZkMmRkMmE5MGVkNyIsIm5hbWUiOiLYs9mG2KrYsSDYp9mE2KfYrtiq2KjYp9ixIiwiaXNzdWVkIjoiMjAyNi0xMi0yNSIsImV4cGlyZXMiOiIyMDI2LTEyLTI0In0.GN4E6bDQxMEvt4oz1TyrScOaFc-HN1-0AzWhHdhvm-EQnOwrfJNFO6wHGVU9WwqRIu-npnbvPychkpQYurrHaw';

/**
 * This device's number in tests (jsdom has no IndexedDB); null as a browser that cannot keep one.
 * `computer` stands for what the computer remembers outside the browser.
 */
export function provideTestDevice(
  id: string | null = testDeviceId,
  computer: { remembered: Remembered | null } = { remembered: null },
): Provider {
  const device: Pick<DeviceService, 'id' | 'owns' | 'recall' | 'remember' | 'remembered'> = {
    id: () => Promise.resolve(computer.remembered?.device ?? id),
    owns: (number) => Promise.resolve([id, computer.remembered?.device].includes(number)),
    recall: () => Promise.resolve(computer.remembered),
    remembered: signal(false),
    remember: (code, number, seen) => {
      const device = number ?? id;
      if (device) {
        computer.remembered = { code, device, seen };
      }
      return Promise.resolve();
    },
  };
  return { provide: DeviceService, useValue: device };
}
