import { InjectionToken, inject } from '@angular/core';
import { COPY_PLACES, CopyPlaces } from '../local/copy/places';
import { deviceStore } from './device-store';
import { findLauncherMarker, launcherHeaders } from './launcher';
import { identifyComputer } from './this-computer';

/** A note with the computer it was read on: it counts only when signed for that computer. */
export interface KeptNote {
  note: string;
  identity: Uint8Array;
}

/**
 * The computer the app runs on, as something that outlives the browser's data: it keeps the note
 * of the activation (see DeviceService) and can tell itself from another computer, so the note
 * is worth nothing when its file is taken elsewhere.
 */
export interface Computer {
  /** Which computer this is; null when that cannot be told. */
  identity(): Promise<Uint8Array | null>;
  kept(): Promise<KeptNote[]>;
  /** Whether it is kept outside the browser, where a clear does not reach it. */
  keep(note: string, identity: Uint8Array): Promise<boolean>;
}

/** Finds the computer: the Windows launcher when one serves this page, else what a website can do. */
export const COMPUTER = new InjectionToken<() => Promise<Computer | null>>('COMPUTER', {
  providedIn: 'root',
  factory: () => {
    const places = inject(COPY_PLACES);
    return async () => {
      const marker = await findLauncherMarker();
      if (marker?.activation === 1) {
        return launcherComputer;
      }
      return marker ? null : websiteComputer(places, browserNotes, identifyComputer);
    };
  },
});

/* The Windows launcher: a key it seals to this computer and never hands out proves which one it is. */

const notePath = '/__educore/activation';

async function askLauncher(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(notePath + path, {
    ...init,
    headers: launcherHeaders,
    cache: 'no-store',
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`The launcher answered ${response.status}.`);
  }
  return response;
}

async function launcherNote(): Promise<string | null> {
  const response = await askLauncher('');
  return response.status === 404 ? null : response.text();
}

export const launcherComputer: Computer = {
  identity: async () => {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const response = await askLauncher('/sign', { method: 'POST', body: challenge });
    const answer = (await response.json()) as { key: string; signature: string };
    const key = fromBase64(answer.key);
    return (await signedBy(key, fromBase64(answer.signature), challenge)) ? key : null;
  },
  kept: async () => {
    const note = await launcherNote();
    const identity = note === null ? null : await launcherComputer.identity();
    return note !== null && identity ? [{ note, identity }] : [];
  },
  keep: async (note) => {
    if ((await launcherNote()) !== note) {
      await askLauncher('', { method: 'PUT', body: note });
    }
    return true;
  },
};

/* The website: the note goes in the folder the manager chose, next to the copies of the data. */

export const activationFile = 'activation.json';

/** The browser's own copy of the note, so opening the app needs neither the folder nor its leave. */
export type BrowserNote = KeptNote;
export interface BrowserNoteStore {
  read(): Promise<BrowserNote | null>;
  write(note: BrowserNote): Promise<void>;
}

const browserNotes: BrowserNoteStore = {
  read: async () => (await deviceStore.read<BrowserNote>('computer')) ?? null,
  write: (note) => deviceStore.write('computer', note),
};

export function websiteComputer(
  places: CopyPlaces,
  browser: BrowserNoteStore,
  identity: () => Promise<Uint8Array | null>,
): Computer {
  const folder = async () => {
    const chosen = await places.chosen().catch(() => null);
    return chosen && (await chosen.allowed().catch(() => false)) ? chosen.place : null;
  };
  const read = async (): Promise<string | null> => {
    const bytes = await (await folder())?.read(activationFile);
    return bytes ? new TextDecoder().decode(bytes) : null;
  };
  return {
    identity,
    kept: async () => {
      const notes: KeptNote[] = [];
      const own = await browser.read();
      if (own) {
        notes.push(own);
      }
      const note = await read();
      const here = note === null ? null : await identity();
      if (note !== null && here && note !== own?.note) {
        notes.push({ note, identity: here });
      }
      return notes;
    },
    keep: async (note, signedFor) => {
      await browser.write({ note, identity: signedFor });
      const place = await folder();
      if (place && (await read()) !== note) {
        await place.write(activationFile, new TextEncoder().encode(note));
      }
      return place !== null;
    },
  };
}

/* Signatures */

/** Whether the holder of this public key (as raw bytes) signed the message. */
export async function signedBy(
  key: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array,
): Promise<boolean> {
  const curve = { name: 'ECDSA', namedCurve: 'P-256' };
  const imported = await crypto.subtle.importKey('raw', key as BufferSource, curve, false, [
    'verify',
  ]);
  const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
  return crypto.subtle.verify(
    algorithm,
    imported,
    signature as BufferSource,
    message as BufferSource,
  );
}

export const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (symbol) => symbol.charCodeAt(0));
