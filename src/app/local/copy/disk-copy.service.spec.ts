import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { backendHarness } from '../testing/backend-harness';
import { memoryPlace } from '../testing/memory-place';
import { LocalApi } from '../local-api';
import { mainCopy } from './disk-copy';
import { DiskCopyService } from './disk-copy.service';
import { COPY_PLACES, ChosenFolder, CopyPlaces } from './places';

describe('DiskCopyService', () => {
  afterEach(() => vi.restoreAllMocks());

  async function open(places: Partial<CopyPlaces>, centre = true) {
    const api = await backendHarness();
    if (centre) {
      await api.setUp();
    }
    TestBed.configureTestingModule({
      providers: [
        {
          provide: COPY_PLACES,
          useValue: {
            launcher: async () => null,
            canChoose: true,
            chosen: async () => null,
            choose: async () => null,
            ...places,
          } satisfies CopyPlaces,
        },
      ],
    });
    TestBed.inject(LocalApi).database = api.db;
    return { api, local: TestBed.inject(LocalApi), service: TestBed.inject(DiskCopyService) };
  }

  function folder(place = memoryPlace(), leave = { given: true, answer: true }) {
    place.kind = 'folder';
    const chosen: ChosenFolder = {
      name: 'Documents',
      place,
      allowed: async () => leave.given,
      allow: async () => (leave.given = leave.answer),
    };
    return { chosen, place, leave };
  }

  it('saves to the launcher by itself, and after a change', async () => {
    const place = memoryPlace();
    const { api, local, service } = await open({ launcher: async () => place });
    await service.start();
    await vi.waitFor(() => expect(service.savedAt()).not.toBeNull());
    expect(service.state()).toBe('on');
    const first = place.files.get(mainCopy)!.bytes;

    await api.db.run("UPDATE centre SET name = 'اسم جديد'");
    local.changes.update((n) => n + 1);
    TestBed.tick();
    await vi.waitFor(() => expect(place.files.get(mainCopy)!.bytes).not.toEqual(first), 4000);
  });

  it('leaves the copy as it is on an emptied browser, and offers it', async () => {
    const kept = new Uint8Array([1, 2, 3]);
    const place = memoryPlace({ [mainCopy]: kept });
    const { service } = await open({ launcher: async () => place }, false);
    await service.start();
    await service.save();
    expect(service.copies().map((c) => c.name)).toEqual([mainCopy]);
    expect(place.writes).toEqual([]);
    expect(service.savedAt()).toBeNull();
  });

  it('waits for the person to choose a folder on the website', async () => {
    const { chosen, place } = folder();
    const { service } = await open({ choose: async () => chosen });
    await service.start();
    expect(service.state()).toBe('choose');

    await service.choose();
    await service.save();
    expect(service.state()).toBe('on');
    expect(service.folderName()).toBe('Documents');
    expect(place.files.has(mainCopy)).toBe(true);
  });

  it('asks again when the browser forgot the leave to save, then saves what waited', async () => {
    const { chosen, place } = folder(memoryPlace(), { given: false, answer: true });
    const { service } = await open({ chosen: async () => chosen });
    await service.start();
    expect(service.state()).toBe('ask');
    expect(place.writes).toEqual([]);

    await service.allow();
    await service.save();
    expect(service.state()).toBe('on');
    expect(place.files.has(mainCopy)).toBe(true);
  });

  it('says so when a save fails, and recovers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const place = memoryPlace();
    place.broken = true;
    const { service } = await open({ launcher: async () => place });
    await service.start();
    await service.save();
    expect(service.failed()).toBe(true);

    place.broken = false;
    await service.save();
    expect(service.failed()).toBe(false);
    expect(place.files.has(mainCopy)).toBe(true);
  });

  it('goes back to asking when the leave is taken away while open', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { chosen, place, leave } = folder();
    const { service } = await open({ chosen: async () => chosen });
    place.broken = true;
    leave.given = false;
    chosen.allowed = async () => leave.given;
    await service.start();
    leave.given = true;
    await service.allow();
    leave.given = false;
    await service.save();
    expect(service.state()).toBe('ask');
  });

  it('knows a browser that cannot save to a folder', async () => {
    const { service } = await open({ canChoose: false });
    await service.start();
    expect(service.state()).toBe('none');
  });
});
