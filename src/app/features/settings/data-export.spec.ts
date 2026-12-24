import { HttpHeaders, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { LocalBackupStatus } from '../../core/api/local-data.api';
import { PageReload } from '../../core/page-reload';
import { DataExportComponent } from './data-export';

describe('DataExportComponent', () => {
  let http: HttpTestingController;
  const reload = vi.fn();

  beforeEach(() => {
    reload.mockReset();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PageReload, useValue: { reload } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    vi.restoreAllMocks();
  });

  async function open(
    status: LocalBackupStatus = { lastBackupAtUtc: null, lastBackupBy: null, overdue: true },
  ) {
    const fixture = TestBed.createComponent(DataExportComponent);
    fixture.detectChanges();
    http.expectOne('/api/local/backup').flush(status);
    await fixture.whenStable();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  function choose(el: HTMLElement, file: File): void {
    const input = el.querySelector<HTMLInputElement>('#restore-file')!;
    Object.defineProperty(input, 'files', { value: [file] });
    input.dispatchEvent(new Event('change'));
  }

  it('shows when the last backup was taken', async () => {
    const { el } = await open({
      lastBackupAtUtc: '2026-12-20T08:30:00Z',
      lastBackupBy: 'مدير السنتر',
      overdue: false,
    });
    const status = el.querySelector('[data-backup-status]')!;
    expect(status.textContent).toContain('مدير السنتر');
    expect(status.classList).not.toContain('error');
  });

  it('warns when no backup was ever taken', async () => {
    const { el } = await open();
    const status = el.querySelector('[data-backup-status]')!;
    expect(status.textContent).toContain('لم تُنزَّل أي نسخة');
    expect(status.classList).toContain('error');
  });

  it('downloads the backup under the name the server gives it', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe('educore-backup-2026-12-24.sqlite3');
    });
    const { fixture, el } = await open();

    el.querySelector<HTMLButtonElement>('[data-download]')!.click();
    fixture.detectChanges();
    expect(el.querySelector<HTMLButtonElement>('[data-download]')!.textContent!.trim()).toBe(
      'جاري تجهيز النسخة…',
    );
    http.expectOne('/api/export').flush(new Blob(['db']), {
      headers: new HttpHeaders({
        'Content-Disposition': "attachment; filename*=UTF-8''educore-backup-2026-12-24.sqlite3",
      }),
    });
    http
      .expectOne('/api/local/backup')
      .flush({ lastBackupAtUtc: '2026-12-24T10:00:00Z', lastBackupBy: 'مدير', overdue: false });
    await fixture.whenStable();

    expect(clicked).toHaveBeenCalled();
    expect(el.querySelector('[role=status]')!.textContent!.trim()).toBe('تم تنزيل النسخة.');
  });

  it('asks before replacing the data, then reloads the app', async () => {
    const { fixture, el } = await open();
    el.querySelector<HTMLButtonElement>('[data-restore]')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[role=alert]')!.textContent).toContain('اختر ملف');

    const file = new File(['db'], 'educore-backup.sqlite3');
    choose(el, file);
    el.querySelector<HTMLButtonElement>('[data-restore]')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-confirm]')).not.toBeNull();

    el.querySelector<HTMLButtonElement>('[data-restore-yes]')!.click();
    const request = http.expectOne('/api/local/restore');
    expect(request.request.body).toBe(file);
    request.flush(null, { status: 204, statusText: 'No Content' });
    await fixture.whenStable();
    expect(reload).toHaveBeenCalled();
  });

  it('explains a file that is not a backup', async () => {
    const { fixture, el } = await open();
    choose(el, new File(['x'], 'photo.png'));
    el.querySelector<HTMLButtonElement>('[data-restore]')!.click();
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('[data-restore-yes]')!.click();
    http
      .expectOne('/api/local/restore')
      .flush(
        { title: 'invalid', status: 400, errors: { file: ['not_a_backup'] } },
        { status: 400, statusText: 'Bad Request' },
      );
    await fixture.whenStable();
    expect(el.querySelector('[role=alert]')!.textContent).toContain('ليس نسخة احتياطية');
    expect(reload).not.toHaveBeenCalled();
  });
});
