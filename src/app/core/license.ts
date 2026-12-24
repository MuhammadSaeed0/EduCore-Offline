import { Injectable, signal } from '@angular/core';
import { licensePublicKey } from './license-key';

/** Who this copy was licensed to, as the seller signed it. */
export interface License {
  id: string;
  name: string;
  /** yyyy-MM-dd */
  issued: string;
}

export const licenseStorageKey = 'educore.license';
const prefix = 'EC1';

/**
 * The activation code: checked on this device against the seller's public key, so it needs no
 * server and works offline. A code can only be made with the seller's private key.
 */
@Injectable({ providedIn: 'root' })
export class LicenseService {
  readonly current = signal<License | null>(null);

  /** Reads the code saved on this device; null when there is none or it does not check out. */
  async load(): Promise<License | null> {
    const saved = localStorage.getItem(licenseStorageKey);
    const license = saved ? await this.check(saved) : null;
    this.current.set(license);
    return license;
  }

  /** Checks a code and saves it on this device when it is good. */
  async activate(code: string): Promise<License | null> {
    const cleaned = code.replace(/\s+/g, '');
    const license = await this.check(cleaned);
    if (license) {
      localStorage.setItem(licenseStorageKey, cleaned);
      this.current.set(license);
    }
    return license;
  }

  async check(code: string): Promise<License | null> {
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
      const ok = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        signature,
        data,
      );
      if (!ok) {
        return null;
      }
      const payload = JSON.parse(new TextDecoder().decode(data)) as Partial<License> & {
        v?: number;
      };
      return payload.v === 1 && payload.name && payload.id && payload.issued
        ? { id: payload.id, name: payload.name, issued: payload.issued }
        : null;
    } catch {
      return null;
    }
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
