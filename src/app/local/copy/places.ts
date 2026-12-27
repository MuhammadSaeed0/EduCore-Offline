import { InjectionToken } from '@angular/core';
import { CopyFile, CopyPlace, copyName } from './disk-copy';

/** Where copies can be kept on this device. A seam so tests need neither a launcher nor a picker. */
export interface CopyPlaces {
  /** The Windows launcher's folder, when a launcher that keeps copies serves this page. */
  launcher(): Promise<CopyPlace | null>;
  /** Whether the browser can save into a folder the person chooses. */
  readonly canChoose: boolean;
  /** The folder chosen before, if any. */
  chosen(): Promise<ChosenFolder | null>;
  /** Asks the person for a folder; null when they changed their mind. Only from a click. */
  choose(): Promise<ChosenFolder | null>;
}

export interface ChosenFolder {
  /** The folder's name, as the person knows it. */
  readonly name: string;
  readonly place: CopyPlace;
  /** The browser may ask again after a restart. */
  allowed(): Promise<boolean>;
  /** Asks to save there again. Only from a click. */
  allow(): Promise<boolean>;
}

export const COPY_PLACES = new InjectionToken<CopyPlaces>('COPY_PLACES', {
  providedIn: 'root',
  factory: () => browserPlaces,
});

/* The Windows launcher */

/** Any page may send plain requests to this address; only the app's own page can add this header. */
const launcherHeaders = { 'X-EduCore-Copy': '1', 'ngsw-bypass': '1' };

const launcherPlace: CopyPlace = {
  kind: 'computer',
  list: async () => (await (await ask('')).json()) as CopyFile[],
  read: async (name) => {
    const response = await ask('/' + name, 'GET', undefined, true);
    return response.status === 404 ? null : new Uint8Array(await response.arrayBuffer());
  },
  write: async (name, bytes) => {
    await ask('/' + name, 'PUT', bytes);
  },
  remove: async (name) => {
    await ask('/' + name, 'DELETE');
  },
};

async function ask(
  path: string,
  method = 'GET',
  bytes?: Uint8Array,
  mayBeMissing = false,
): Promise<Response> {
  const response = await fetch('/__educore/copy' + path, {
    method,
    headers: launcherHeaders,
    body: bytes as BodyInit | undefined,
    cache: 'no-store',
  });
  if (!response.ok && !(mayBeMissing && response.status === 404)) {
    throw new Error(`The launcher answered ${response.status}.`);
  }
  return response;
}

async function findLauncher(): Promise<CopyPlace | null> {
  if (location.hostname !== 'localhost') {
    return null;
  }
  // One failed request must not leave a whole session without copies.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch('/__educore', { cache: 'no-store', headers: launcherHeaders });
      const marker = (await response.json().catch(() => null)) as { copy?: unknown } | null;
      return marker?.copy === 1 ? launcherPlace : null;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  return null;
}

/* A folder the person chooses (Chrome and Edge) */

/** The parts of the File System Access API that TypeScript's own types leave out. */
interface PickedFolder extends FileSystemDirectoryHandle {
  queryPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
}
interface PickerWindow {
  showDirectoryPicker?(options: object): Promise<PickedFolder>;
}

/** The copies sit in a folder of their own inside the one the person chose. */
export const copyFolder = 'EduCore-Data';

export function folderPlace(root: FileSystemDirectoryHandle): CopyPlace {
  // Someone looking for the copies may well choose that inner folder itself.
  const folder = async () =>
    root.name === copyFolder ? root : root.getDirectoryHandle(copyFolder, { create: true });
  return {
    kind: 'folder',
    list: async () => {
      const files: CopyFile[] = [];
      for await (const entry of (await folder()).values()) {
        if (entry.kind === 'file' && copyName.test(entry.name)) {
          const file = await (entry as FileSystemFileHandle).getFile();
          if (file.size > 0) {
            files.push({
              name: entry.name,
              size: file.size,
              modified: new Date(file.lastModified).toISOString(),
            });
          }
        }
      }
      return files;
    },
    read: async (name) => {
      try {
        const file = await (await (await folder()).getFileHandle(name)).getFile();
        return new Uint8Array(await file.arrayBuffer());
      } catch (error) {
        if ((error as DOMException).name === 'NotFoundError') {
          return null;
        }
        throw error;
      }
    },
    write: async (name, bytes) => {
      const handle = await (await folder()).getFileHandle(name, { create: true });
      // Written to a file beside it, which takes its place only on close.
      const stream = await handle.createWritable();
      try {
        await stream.write(bytes as BufferSource);
        await stream.close();
      } catch (error) {
        await stream.abort().catch(() => undefined);
        throw error;
      }
    },
    remove: async (name) => {
      await (await folder()).removeEntry(name);
    },
  };
}

function chosenFolder(handle: PickedFolder): ChosenFolder {
  const mode = { mode: 'readwrite' } as const;
  return {
    name: handle.name,
    place: folderPlace(handle),
    allowed: async () => (await handle.queryPermission(mode)) === 'granted',
    allow: async () => (await handle.requestPermission(mode)) === 'granted',
  };
}

const browserPlaces: CopyPlaces = {
  launcher: findLauncher,
  canChoose:
    typeof window !== 'undefined' &&
    typeof (window as PickerWindow).showDirectoryPicker === 'function',
  chosen: async () => {
    const handle = await keptHandle();
    return handle ? chosenFolder(handle) : null;
  },
  choose: async () => {
    try {
      const handle = await (window as PickerWindow).showDirectoryPicker!({
        id: 'educore',
        mode: 'readwrite',
        startIn: 'documents',
      });
      await keepHandle(handle);
      return chosenFolder(handle);
    } catch (error) {
      if ((error as DOMException).name === 'AbortError') {
        return null;
      }
      throw error;
    }
  },
};

/* The chosen folder is remembered in IndexedDB, the only storage that takes a folder handle. */

function handles<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('educore-copy', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('folder');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const transaction = open.result.transaction('folder', mode);
      const request = work(transaction.objectStore('folder'));
      transaction.oncomplete = () => {
        open.result.close();
        resolve(request.result);
      };
      transaction.onabort = () => {
        open.result.close();
        reject(transaction.error);
      };
    };
  });
}

const keptHandle = () =>
  handles<PickedFolder | undefined>('readonly', (store) => store.get('chosen'));
const keepHandle = (handle: PickedFolder) =>
  handles('readwrite', (store) => store.put(handle, 'chosen'));
