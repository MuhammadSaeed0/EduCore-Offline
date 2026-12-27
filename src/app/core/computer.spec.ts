import { ChosenFolder, CopyPlaces } from '../local/copy/places';
import { memoryPlace } from '../local/testing/memory-place';
import { BrowserNote, activationFile, launcherComputer, websiteComputer } from './computer';

const text = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : null);

describe('websiteComputer', () => {
  function open(identity: number | null, place = memoryPlace(), leave = true) {
    const browser: { note: BrowserNote | null } = { note: null };
    const folder: ChosenFolder = {
      name: 'Documents',
      place,
      allowed: () => Promise.resolve(leave),
      allow: () => Promise.resolve(leave),
    };
    const computer = websiteComputer(
      { chosen: () => Promise.resolve(folder) } as Partial<CopyPlaces> as CopyPlaces,
      { read: async () => browser.note, write: async (note) => void (browser.note = note) },
      () => Promise.resolve(identity === null ? null : new Uint8Array([identity])),
    );
    return { browser, place, computer };
  }

  it('keeps the note in the browser and in the chosen folder', async () => {
    const { browser, place, computer } = open(1);
    expect(await computer.keep('note', new Uint8Array([1]))).toBe(true);

    expect(browser.note?.note).toBe('note');
    expect(text(await place.read(activationFile))).toBe('note');
  });

  it('reads the folder after a clear, as this computer', async () => {
    const { place, computer } = open(1);
    await computer.keep('note', new Uint8Array([1]));

    expect(await open(1, place).computer.kept()).toEqual([
      { note: 'note', identity: new Uint8Array([1]) },
    ]);
    // Taken to another computer, the same file is offered with that computer's identity.
    expect(await open(2, place).computer.kept()).toEqual([
      { note: 'note', identity: new Uint8Array([2]) },
    ]);
  });

  it('keeps opening from the browser when the graphics card is hidden for a day', async () => {
    const { browser, computer, place } = open(1);
    await computer.keep('note', new Uint8Array([1]));
    const later = open(null, place, false);
    later.browser.note = browser.note;

    expect(await later.computer.kept()).toEqual([{ note: 'note', identity: new Uint8Array([1]) }]);
  });

  it('leaves a folder alone without leave to use it', async () => {
    const { place, computer } = open(1, memoryPlace(), false);
    expect(await computer.keep('note', new Uint8Array([1]))).toBe(false);
    expect(await place.read(activationFile)).toBeNull();
  });
});

describe('launcherComputer', () => {
  /** A launcher that signs with one key and shows `shown`. */
  async function serve(note: string | null, shown?: Uint8Array) {
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
    const pair = await crypto.subtle.generateKey(algorithm, false, ['sign', 'verify']);
    const key = shown ?? new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    const saved: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/sign')) {
        const signature = await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          pair.privateKey,
          init.body as BufferSource,
        );
        return Response.json({ key: base64(key), signature: base64(new Uint8Array(signature)) });
      }
      if (init.method === 'PUT') {
        saved.push(init.body as string);
        return Response.json({});
      }
      return note === null ? new Response('', { status: 404 }) : new Response(note);
    });
    return { key, saved };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('is known by the key it signs with', async () => {
    const { key } = await serve('note');
    expect(await launcherComputer.identity()).toEqual(key);
    expect(await launcherComputer.kept()).toEqual([{ note: 'note', identity: key }]);
  });

  it('is not believed when it shows a key it cannot sign with', async () => {
    const { key } = await serve('note');
    await serve('note', key);
    expect(await launcherComputer.identity()).toBeNull();
    expect(await launcherComputer.kept()).toEqual([]);
  });

  it('has no note at first and saves one only when it changed', async () => {
    const { key, saved } = await serve(null);
    expect(await launcherComputer.kept()).toEqual([]);
    await launcherComputer.keep('note', key);
    expect(saved).toEqual(['note']);

    const again = await serve('note');
    expect(await launcherComputer.keep('note', again.key)).toBe(true);
    expect(again.saved).toEqual([]);
  });
});
