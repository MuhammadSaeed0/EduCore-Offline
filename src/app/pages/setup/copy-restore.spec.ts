import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { PageReload } from '../../core/page-reload';
import { mainCopy } from '../../local/copy/disk-copy';
import { DiskCopyService } from '../../local/copy/disk-copy.service';
import { COPY_PLACES, CopyPlaces } from '../../local/copy/places';
import { memoryPlace } from '../../local/testing/memory-place';
import { CopyRestoreComponent } from './copy-restore';

describe('CopyRestoreComponent', () => {
  const reload = vi.fn();

  async function open(places: Partial<CopyPlaces>) {
    reload.mockReset();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PageReload, useValue: { reload } },
        {
          provide: COPY_PLACES,
          useValue: {
            launcher: async () => null,
            canChoose: true,
            chosen: async () => null,
            choose: async () => null,
            ...places,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(CopyRestoreComponent);
    await TestBed.inject(DiskCopyService).start();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const click = async (selector: string) => {
      el.querySelector<HTMLButtonElement>(selector)!.click();
      await fixture.whenStable();
    };
    return { fixture, el, click, http: TestBed.inject(HttpTestingController) };
  }

  const bytes = (n: number) => new Uint8Array([n]);

  it('brings back the latest copy from the computer', async () => {
    const place = memoryPlace({ 'educore-2026-12-20.sqlite3': bytes(1), [mainCopy]: bytes(2) });
    const { el, click, http } = await open({ launcher: async () => place });
    expect([...el.querySelectorAll('option')].map((o) => o.value)).toEqual([
      mainCopy,
      'educore-2026-12-20.sqlite3',
    ]);
    await click('[data-copy-restore-yes]');
    const request = await vi.waitFor(() => http.expectOne('/api/local/restore'));
    expect(new Uint8Array(await (request.request.body as Blob).arrayBuffer())).toEqual(bytes(2));
    request.flush(null);
    expect(reload).toHaveBeenCalled();
  });

  it('says when a copy is broken, and lets an earlier day be chosen', async () => {
    const place = memoryPlace({ 'educore-2026-12-20.sqlite3': bytes(1), [mainCopy]: bytes(2) });
    const { fixture, el, click, http } = await open({ launcher: async () => place });
    await click('[data-copy-restore-yes]');
    (await vi.waitFor(() => http.expectOne('/api/local/restore'))).flush(
      { errors: { file: ['not_a_backup'] } },
      { status: 400, statusText: '400' },
    );
    await fixture.whenStable();
    expect(el.querySelector('[role=alert]')?.textContent).toContain('غير سليمة');
    expect(reload).not.toHaveBeenCalled();

    const select = el.querySelector('select')!;
    select.value = 'educore-2026-12-20.sqlite3';
    select.dispatchEvent(new Event('change'));
    await click('[data-copy-restore-yes]');
    const request = await vi.waitFor(() => http.expectOne('/api/local/restore'));
    expect(new Uint8Array(await (request.request.body as Blob).arrayBuffer())).toEqual(bytes(1));
  });

  it('shows nothing when the launcher has no copy', async () => {
    const { el } = await open({ launcher: async () => memoryPlace() });
    expect(el.querySelector('section')).toBeNull();
  });

  it('looks in the folder the person chooses on the website', async () => {
    const empty = memoryPlace();
    const full = memoryPlace({ [mainCopy]: bytes(2) });
    empty.kind = full.kind = 'folder';
    const folders = [empty, full].map((place) => ({
      name: 'Documents',
      place,
      allowed: async () => true,
      allow: async () => true,
    }));
    const { fixture, el, click } = await open({ choose: async () => folders.shift()! });
    await click('[data-copy-look]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[role=alert]')?.textContent).toContain('لا توجد بيانات');
    });
    await click('[data-copy-look]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[data-copy-restore-yes]')).not.toBeNull();
    });
  });
});
