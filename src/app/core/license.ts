import { Injectable, inject, signal } from '@angular/core';
import { Clock } from '../shared/clock';
import { DeviceService, LastSeen } from './device';
import { licensePublicKey } from './license-key';

/** Who this copy was licensed to and on what terms, as the seller signed it. */
export interface License {
  id: string;
  name: string;
  /** yyyy-MM-dd */
  issued: string;
  /** The last day the code works (yyyy-MM-dd, by this device's calendar); null when it has no end. */
  expires: string | null;
  /** The number of the one device the code was made for; null when any device may use it. */
  device: string | null;
}

/** Why a code does not open the app on this device. */
export type LicenseProblem =
  | { kind: 'invalid' }
  | { kind: 'device'; license: License }
  | { kind: 'expired'; license: License }
  /** The device's clock is set before the last time the code was seen working here. */
  | { kind: 'clock'; license: License; lastSeenUtc: string }
  /** The code is for one device, and this browser cannot keep a device number. */
  | { kind: 'storage' };

export type LicenseCheck = { ok: true; license: License } | { ok: false; problem: LicenseProblem };

export const licenseStorageKey = 'educore.license';
/** The latest time this device saw its expiring code working: { id, at }. */
export const licenseSeenKey = 'educore.license.seen';
const prefix = 'EC1';
/**
 * A clock may be corrected or a time zone changed. Only a clock set back further than this, to
 * stretch an expiring code past its last day, is refused.
 */
const clockSlackMs = 48 * 60 * 60 * 1000;

/**
 * The activation code: checked on this device against the seller's public key, so it needs no
 * server and works offline. Only the seller's private key can make one. A code may be limited to
 * one device (its number) and to a last day.
 */
@Injectable({ providedIn: 'root' })
export class LicenseService {
  private readonly clock = inject(Clock);
  private readonly device = inject(DeviceService);

  /** The code this copy runs on; null before it is checked or when it does not work here. */
  readonly current = signal<License | null>(null);
  /** Why the code saved on this device does not work here; null when it does or there is none. */
  readonly problem = signal<LicenseProblem | null>(null);

  /**
   * Checks the code saved on this device; null when there is none or it does not work here. After
   * the browser is cleared, the computer still remembers it (DeviceService).
   */
  async load(): Promise<License | null> {
    const saved = localStorage.getItem(licenseStorageKey);
    let result = saved ? await this.check(saved) : null;
    if (!result?.ok) {
      const kept = (await this.device.recall())?.code;
      const again = kept && kept !== saved ? await this.check(kept) : null;
      if (kept && again && (again.ok || !result)) {
        result = again;
        localStorage.setItem(licenseStorageKey, kept);
      }
    }
    if (result?.ok) {
      await this.markSeen(result.license);
      void this.keep();
    }
    this.current.set(result?.ok ? result.license : null);
    this.problem.set(result && !result.ok ? result.problem : null);
    return result?.ok ? result.license : null;
  }

  /** Checks a code and, when it works here, saves it on this device in place of the old one. */
  async activate(code: string): Promise<LicenseCheck> {
    const cleaned = code.replace(/\s+/g, '');
    const result = await this.check(cleaned);
    if (result.ok) {
      localStorage.setItem(licenseStorageKey, cleaned);
      await this.markSeen(result.license);
      this.current.set(result.license);
      this.problem.set(null);
      await this.keep();
    }
    return result;
  }

  /** Has the computer remember the working code; also once there is a new place to keep it. */
  async keep(): Promise<void> {
    const code = localStorage.getItem(licenseStorageKey);
    const license = code ? await read(code) : null;
    if (code && license) {
      const seen = readSeen();
      await this.device.remember(code, license.device, seen?.id === license.id ? seen : null);
    }
  }

  async check(code: string): Promise<LicenseCheck> {
    const license = await read(code);
    if (!license) {
      return { ok: false, problem: { kind: 'invalid' } };
    }
    if (license.device) {
      if (!(await this.device.owns(license.device))) {
        return (await this.device.id())
          ? { ok: false, problem: { kind: 'device', license } }
          : { ok: false, problem: { kind: 'storage' } };
      }
    }
    if (license.expires) {
      if (this.clock.today() > license.expires) {
        return { ok: false, problem: { kind: 'expired', license } };
      }
      const seen = await this.lastSeen(license.id);
      if (seen && this.clock.now() < seen.at - clockSlackMs) {
        const lastSeenUtc = new Date(seen.at).toISOString();
        return { ok: false, problem: { kind: 'clock', license, lastSeenUtc } };
      }
    }
    return { ok: true, license };
  }

  /** Remembers the latest time an expiring code worked here; it never moves back. */
  private async markSeen(license: License): Promise<void> {
    if (!license.expires) {
      return;
    }
    const at = Math.max((await this.lastSeen(license.id))?.at ?? 0, this.clock.now());
    localStorage.setItem(licenseSeenKey, JSON.stringify({ id: license.id, at }));
  }

  /** Clearing the browser does not reset it: then the computer still remembers it. */
  private async lastSeen(id: string): Promise<LastSeen | null> {
    const here = readSeen();
    const seen = here?.id === id ? here : ((await this.device.recall())?.seen ?? null);
    return seen?.id === id ? seen : null;
  }
}

/** The code's terms when the seller's signature checks out; null for anything else. */
async function read(code: string): Promise<License | null> {
  const parts = code.trim().split('.');
  if (parts.length !== 3 || parts[0] !== prefix) {
    return null;
  }
  try {
    const data = fromBase64Url(parts[1]);
    const signature = fromBase64Url(parts[2]);
    const key = await crypto.subtle.importKey(
      'jwk',
      licensePublicKey,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, data);
    return ok ? toLicense(JSON.parse(new TextDecoder().decode(data))) : null;
  } catch {
    return null;
  }
}

/**
 * Version 1 codes (any device, no end) keep working. Version 2 adds an optional last day and
 * an optional device number; a code from a later version is refused rather than half-read.
 */
function toLicense(payload: unknown): License | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const id = text(p['id']);
  const name = text(p['name']);
  const issued = text(p['issued']);
  if ((p['v'] !== 1 && p['v'] !== 2) || !id || !name || !issued) {
    return null;
  }
  const expires = p['v'] === 2 ? text(p['expires']) : null;
  const device = p['v'] === 2 ? text(p['device']) : null;
  if (expires !== null && !/^\d{4}-\d{2}-\d{2}$/.test(expires)) {
    return null;
  }
  return { id, name, issued, expires, device };
}

function readSeen(): LastSeen | null {
  try {
    const seen = JSON.parse(localStorage.getItem(licenseSeenKey) ?? 'null') as {
      id?: unknown;
      at?: unknown;
    } | null;
    return typeof seen?.id === 'string' && typeof seen.at === 'number' && Number.isFinite(seen.at)
      ? { id: seen.id, at: seen.at }
      : null;
  } catch {
    return null;
  }
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
