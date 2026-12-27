import { backendHarness, BackendHarness } from '../testing/backend-harness';
import { memoryPlace } from '../testing/memory-place';
import { mainCopy, readCopyHeader, saveCopy } from './disk-copy';

const at = (date: string, time = '10:00:00') => new Date(`${date}T${time}`);

describe('the copy of the data on the computer', () => {
  let api: BackendHarness;

  beforeEach(async () => {
    api = await backendHarness();
  });

  it('never writes anything while the device has no centre', async () => {
    const place = memoryPlace({ [mainCopy]: new Uint8Array([1, 2, 3]) });
    expect(await saveCopy(api.db, place, at('2026-12-24'))).toBe('empty');
    expect(place.writes).toEqual([]);
  });

  it('saves the whole database, which opens as a backup', async () => {
    await api.setUp('سنتر النور');
    const place = memoryPlace();
    expect(await saveCopy(api.db, place, at('2026-12-24'))).toBe('saved');

    const other = await backendHarness();
    const restored = await other.post(
      '/api/local/restore',
      new Blob([place.files.get(mainCopy)!.bytes as BlobPart]),
    );
    expect(restored.status).toBe(204);
    expect((await other.get('/api/centre')).body).toMatchObject({ name: 'سنتر النور' });
  });

  it('writes over its own copy, and leaves it alone when nothing changed', async () => {
    await api.setUp();
    const place = memoryPlace();
    await saveCopy(api.db, place, at('2026-12-24'));
    expect(await saveCopy(api.db, place, at('2026-12-24', '11:00:00'))).toBe('same');

    await api.db.run("UPDATE centre SET name = 'اسم جديد'");
    expect(await saveCopy(api.db, place, at('2026-12-24', '12:00:00'))).toBe('saved');
    expect([...place.files.keys()]).toEqual([mainCopy]);
  });

  it("sets another centre's copy aside instead of writing over it", async () => {
    const first = await backendHarness();
    await first.setUp('سنتر قديم');
    const place = memoryPlace();
    await saveCopy(first.db, place, at('2026-12-24'));
    const before = place.files.get(mainCopy)!.bytes;

    await api.setUp('سنتر جديد');
    await saveCopy(api.db, place, at('2026-12-25', '14:03:12'));
    expect(place.files.get('educore-old-2026-12-25-140312.sqlite3')!.bytes).toEqual(before);
    expect(place.files.get(mainCopy)!.bytes).not.toEqual(before);
  });

  it('sets aside a copy saved by a newer version, and a file it does not know', async () => {
    await api.setUp();
    const place = memoryPlace();
    await saveCopy(api.db, place, at('2026-12-24'));
    const newer = place.files.get(mainCopy)!.bytes.slice();
    newer[63] = 99;
    place.put(mainCopy, newer, at('2026-12-24'));
    await saveCopy(api.db, place, at('2026-12-24', '15:00:00'));
    expect(place.files.get('educore-old-2026-12-24-150000.sqlite3')!.bytes).toEqual(newer);

    const unknown = new TextEncoder().encode('something else');
    place.put(mainCopy, unknown, at('2026-12-24'));
    await saveCopy(api.db, place, at('2026-12-24', '16:00:00'));
    expect(place.files.get('educore-old-2026-12-24-160000.sqlite3')!.bytes).toEqual(unknown);
  });

  it('keeps the last copy of each earlier day, for fourteen days of work', async () => {
    await api.setUp();
    const place = memoryPlace();
    for (let day = 1; day <= 20; day++) {
      const date = `2026-12-${String(day).padStart(2, '0')}`;
      await api.db.run('UPDATE centre SET name = ?', [`يوم ${day}`]);
      place.now = at(date);
      await saveCopy(api.db, place, at(date));
    }
    const days = [...place.files.keys()].filter((name) => /^educore-\d/.test(name)).sort();
    expect(days).toHaveLength(14);
    expect(days[0]).toBe('educore-2026-12-06.sqlite3');
    expect(days.at(-1)).toBe('educore-2026-12-19.sqlite3');
  });

  it('gives the data a new number after a restore, so the copy before it is set aside', async () => {
    await api.setUp('سنتر النور');
    const place = memoryPlace();
    await saveCopy(api.db, place, at('2026-12-24'));
    const copy = place.files.get(mainCopy)!.bytes;
    await api.post('/api/local/restore', new Blob([copy as BlobPart]));
    await saveCopy(api.db, place, at('2026-12-24', '17:00:00'));
    expect(place.files.get('educore-old-2026-12-24-170000.sqlite3')!.bytes).toEqual(copy);
    expect(readCopyHeader(place.files.get(mainCopy)!.bytes)!.id).not.toBe(readCopyHeader(copy)!.id);
  });

  it('fails when the place did not keep the whole file', async () => {
    await api.setUp();
    const place = memoryPlace();
    place.cutTo = 100;
    await expect(saveCopy(api.db, place, at('2026-12-24'))).rejects.toThrow();
  });
});
