import type { Database } from '../db/sql';

/**
 * A copy of the whole database in an ordinary file on the computer, beside the browser's own
 * storage: clearing the browser takes the working database away, never this file.
 *
 * The rules that keep it safe:
 * - a device with no centre writes nothing, so an emptied browser cannot empty the copy;
 * - the copy is written over only when it is an earlier save of the same data. Anything else (the
 *   data before a restore or a fresh start, another centre, a newer version, an unknown file) is
 *   first set aside under a name of its own, and never deleted;
 * - the last copy of each earlier day is kept for {@link keptDays} days of work.
 */

export interface CopyFile {
  name: string;
  size: number;
  /** ISO 8601 UTC moment of the last write. */
  modified: string;
}

/** Where the copies are kept. A write is kept whole or not at all. */
export interface CopyPlace {
  /** 'computer': the Windows launcher's own folder. 'folder': one the person chose. */
  readonly kind: 'computer' | 'folder';
  list(): Promise<CopyFile[]>;
  read(name: string): Promise<Uint8Array | null>;
  write(name: string, bytes: Uint8Array): Promise<void>;
  remove(name: string): Promise<void>;
}

/** The latest copy. */
export const mainCopy = 'educore.sqlite3';
/** Every name a copy may have; the launcher checks the same. */
export const copyName = /^educore(-old)?(-\d{4}-\d{2}-\d{2}(-\d{6})?)?\.sqlite3$/;
const dayCopy = /^educore-\d{4}-\d{2}-\d{2}\.sqlite3$/;
const keptDays = 14;

/** 'empty': no centre yet; 'same': the copy already holds exactly this data. */
export type SaveResult = 'saved' | 'same' | 'empty';

/**
 * Whose data a file holds and in which schema, from SQLite's own header: the application id (our
 * number for the data) at byte 68 and the user version at byte 60. Null when it is not SQLite.
 */
export function readCopyHeader(bytes: Uint8Array): { id: number; schema: number } | null {
  if (bytes.length < 100 || String.fromCharCode(...bytes.subarray(0, 15)) !== 'SQLite format 3') {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { id: view.getInt32(68), schema: view.getInt32(60) };
}

/** Gives the data a new number, so its earlier copies count as other data from now on. */
export async function renumber(db: Database): Promise<void> {
  const id = 1 + (crypto.getRandomValues(new Uint32Array(1))[0] % 0x7ffffffe);
  await db.exec(`PRAGMA application_id = ${id}`);
}

export async function saveCopy(db: Database, place: CopyPlace, now: Date): Promise<SaveResult> {
  if (!(await db.get('SELECT 1 FROM centre'))) {
    return 'empty';
  }
  if (!(await db.get<{ application_id: number }>('PRAGMA application_id'))?.application_id) {
    await renumber(db);
  }
  const bytes = await db.exportBytes();
  const mine = readCopyHeader(bytes)!;
  const old = await place.read(mainCopy);
  if (old && old.length > 0) {
    const theirs = readCopyHeader(old);
    if (!theirs || theirs.id !== mine.id || theirs.schema > mine.schema) {
      await place.write(`educore-old-${day(now)}-${time(now)}.sqlite3`, old);
    } else if (equal(old, bytes)) {
      return 'same';
    } else {
      await keepEarlierDay(place, old, now);
    }
  }
  await place.write(mainCopy, bytes);
  const written = (await place.list()).find((file) => file.name === mainCopy);
  if (written?.size !== bytes.length) {
    throw new Error('The copy was not written whole.');
  }
  return 'saved';
}

async function keepEarlierDay(place: CopyPlace, old: Uint8Array, now: Date): Promise<void> {
  const files = await place.list();
  const main = files.find((file) => file.name === mainCopy);
  const saved = main ? day(new Date(main.modified)) : day(now);
  if (saved >= day(now)) {
    return;
  }
  const name = `educore-${saved}.sqlite3`;
  await place.write(name, old);
  const days = files.map((file) => file.name).filter((n) => dayCopy.test(n) && n !== name);
  for (const extra of [...days, name].sort().reverse().slice(keptDays)) {
    await place.remove(extra);
  }
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

const two = (value: number) => String(value).padStart(2, '0');
const day = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const time = (d: Date) => two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds());
