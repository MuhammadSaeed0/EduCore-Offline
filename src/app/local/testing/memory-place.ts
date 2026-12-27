import type { CopyPlace } from '../copy/disk-copy';

/** For tests: a place for copies, in memory. `now` is the date its files get when written. */
export function memoryPlace(start: Record<string, Uint8Array> = {}) {
  const files = new Map<string, { bytes: Uint8Array; modified: Date }>();
  const writes: string[] = [];
  const place = {
    kind: 'computer' as CopyPlace['kind'],
    files,
    writes,
    now: null as Date | null,
    /** Keeps only this many bytes of each write, as a full disk might. */
    cutTo: null as number | null,
    /** Every write fails while set. */
    broken: false,
    put(name: string, bytes: Uint8Array, modified: Date): void {
      files.set(name, { bytes, modified });
    },
    async list() {
      return [...files].map(([name, file]) => ({
        name,
        size: file.bytes.length,
        modified: file.modified.toISOString(),
      }));
    },
    async read(name: string) {
      return files.get(name)?.bytes ?? null;
    },
    async write(name: string, bytes: Uint8Array) {
      if (place.broken) {
        throw new Error('The place is broken.');
      }
      writes.push(name);
      const kept = place.cutTo === null ? bytes.slice() : bytes.slice(0, place.cutTo);
      files.set(name, { bytes: kept, modified: place.now ?? new Date('2026-12-24T10:00:00') });
    },
    async remove(name: string) {
      files.delete(name);
    },
  };
  for (const [name, bytes] of Object.entries(start)) {
    place.put(name, bytes, new Date('2026-12-24T10:00:00'));
  }
  return place satisfies CopyPlace;
}
