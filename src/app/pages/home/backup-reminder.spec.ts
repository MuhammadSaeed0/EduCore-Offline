import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { BackupReminderComponent } from './backup-reminder';

describe('BackupReminderComponent', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  async function open(overdue: boolean, lastBackupAtUtc: string | null) {
    const fixture = TestBed.createComponent(BackupReminderComponent);
    fixture.detectChanges();
    http.expectOne('/api/local/backup').flush({ lastBackupAtUtc, lastBackupBy: null, overdue });
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  it('links to the backup when none was ever taken', async () => {
    const el = await open(true, null);
    expect(el.textContent).toContain('لم تُنزَّل أي نسخة');
    expect(el.querySelector('a')!.getAttribute('href')).toBe('/settings?tab=data');
  });

  it('reminds when the last backup is more than a week old', async () => {
    const el = await open(true, '2026-12-01T10:00:00Z');
    expect(el.textContent).toContain('أكثر من أسبوع');
  });

  it('stays quiet after a recent backup', async () => {
    const el = await open(false, '2026-12-23T10:00:00Z');
    expect(el.querySelector('.backup-reminder')).toBeNull();
  });
});
