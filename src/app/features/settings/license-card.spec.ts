import { TestBed } from '@angular/core/testing';
import { LicenseService, licenseStorageKey } from '../../core/license';
import { Clock } from '../../shared/clock';
import {
  provideTestDevice,
  testDeviceCode,
  testExpiringCode,
  testLicenseCode,
} from '../../testing/license';
import { LicenseCardComponent } from './license-card';

describe('LicenseCardComponent', () => {
  let today: string;

  async function open(saved: string) {
    localStorage.setItem(licenseStorageKey, saved);
    TestBed.configureTestingModule({
      providers: [
        provideTestDevice(),
        {
          provide: Clock,
          useValue: { today: () => today, now: () => Date.parse(`${today}T10:00:00Z`) },
        },
      ],
    });
    await TestBed.inject(LicenseService).load();
    const fixture = TestBed.createComponent(LicenseCardComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture;
  }

  beforeEach(() => {
    localStorage.clear();
    today = '2027-06-20';
  });

  afterEach(() => localStorage.clear());

  it('shows who the copy is for, until when, and on which device', async () => {
    const fixture = await open(testExpiringCode);
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-license]')!.textContent!.trim()).toBe(
      'نسخة مرخصة لـ سنتر الاختبار.',
    );
    expect(el.querySelector('[data-expires]')!.textContent!.trim()).toBe(
      'حتى 30/06/2027، يتبقى 10 أيام',
    );
    expect(el.querySelector('[data-devices]')!.textContent!.trim()).toBe('هذا الجهاز فقط');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[data-device-id]')?.textContent).toBe('K7Q2-M9XH-4TR8-WC3X');
    });
  });

  it('says when a code has no end and works on any device', async () => {
    const el = (await open(testLicenseCode)).nativeElement as HTMLElement;
    expect(el.querySelector('[data-expires]')!.textContent!.trim()).toBe('بلا نهاية');
    expect(el.querySelector('[data-devices]')!.textContent!.trim()).toBe('أي جهاز');
  });

  it('takes the next code in place of the current one', async () => {
    const fixture = await open(testExpiringCode);
    const el = fixture.nativeElement as HTMLElement;
    const code = el.querySelector<HTMLTextAreaElement>('#new-license-code')!;
    const submit = () =>
      el.querySelector<HTMLFormElement>('form.license-renew')!.dispatchEvent(new Event('submit'));

    submit();
    await fixture.whenStable();
    expect(el.querySelector('.field-error')!.textContent).toContain('الصق كود التفعيل الجديد');

    code.value = 'EC1.wrong.code';
    code.dispatchEvent(new Event('input'));
    submit();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.field-error')?.textContent).toContain('غير صحيح');
    });
    expect(localStorage.getItem(licenseStorageKey)).toBe(testExpiringCode);

    code.value = testDeviceCode;
    code.dispatchEvent(new Event('input'));
    submit();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.status.success')?.textContent).toContain('تم تفعيل الكود الجديد');
    });
    expect(localStorage.getItem(licenseStorageKey)).toBe(testDeviceCode);
    expect(el.querySelector('[data-expires]')!.textContent!.trim()).toBe('بلا نهاية');
    expect(el.querySelector('.field-error')).toBeNull();
  });
});
