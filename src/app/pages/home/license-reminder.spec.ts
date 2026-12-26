import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { License, LicenseService } from '../../core/license';
import { Clock } from '../../shared/clock';
import { LicenseReminderComponent } from './license-reminder';

describe('LicenseReminderComponent', () => {
  const license = (expires: string | null): License => ({
    id: 'x',
    name: 'سنتر النور',
    issued: '2026-12-25',
    expires,
    device: null,
  });

  async function open(expires: string | null, today: string) {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: Clock, useValue: { today: () => today } }],
    });
    TestBed.inject(LicenseService).current.set(license(expires));
    const fixture = TestBed.createComponent(LicenseReminderComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  it('stays quiet for a code with no end', async () => {
    expect((await open(null, '2027-06-29')).querySelector('[data-license-reminder]')).toBeNull();
  });

  it('stays quiet while more than two weeks are left', async () => {
    expect(
      (await open('2027-06-30', '2027-06-15')).querySelector('[data-license-reminder]'),
    ).toBeNull();
  });

  it('asks for the next code in the last two weeks, with a link to enter it', async () => {
    const el = await open('2027-06-30', '2027-06-16');
    const reminder = el.querySelector('[data-license-reminder]')!;
    expect(reminder.textContent).toContain('ينتهي كود التفعيل يوم 30/06/2027، يتبقى 14 يومًا.');
    expect(el.querySelector('a')!.getAttribute('href')).toBe('/settings?tab=data');
  });

  it('says so on the last day', async () => {
    const el = await open('2027-06-30', '2027-06-30');
    expect(el.querySelector('[data-license-reminder]')!.textContent).toContain(
      'ينتهي كود التفعيل اليوم.',
    );
  });
});
