import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Title } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { App } from './app';
import { CentreService } from './core/centre.service';
import { DeviceService } from './core/device';
import { licenseStorageKey } from './core/license';
import { DiskCopyService } from './local/copy/disk-copy.service';
import { Clock } from './shared/clock';
import {
  provideTestDevice,
  testAnyDeviceCode,
  testDeviceCode,
  testExpiringCode,
  testLicenseCode,
} from './testing/license';

describe('App', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideTestDevice(),
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    localStorage.setItem(licenseStorageKey, testLicenseCode);
  });

  afterEach(() => {
    http.verify();
    localStorage.clear();
  });

  /** The centre is asked for once the saved activation code checked out. */
  const centreRequest = () => vi.waitFor(() => http.expectOne('/api/centre'));

  async function render(respond: (req: ReturnType<HttpTestingController['expectOne']>) => void) {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    respond(await centreRequest());
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  it('opens the app for the centre resolved by the server and uses its name as the page title', async () => {
    const el = await render((req) =>
      req.flush({
        slug: 'alnoor',
        name: 'Alnoor Centre',
        currency: 'EGP',
        primaryHostName: 'alnoor.test',
      }),
    );

    expect(el.querySelector('router-outlet')).not.toBeNull();
    expect(TestBed.inject(CentreService).centre()?.name).toBe('Alnoor Centre');
    expect(TestBed.inject(Title).getTitle()).toBe('Alnoor Centre');
  });

  it('opens the first-run setup when this device has no centre yet', async () => {
    const el = await render((req) =>
      req.flush({ code: 'not_set_up' }, { status: 404, statusText: 'Not Found' }),
    );

    expect(el.querySelector('app-setup-page')).not.toBeNull();
    expect(el.querySelector('router-outlet')).toBeNull();
  });

  it('opens the centre once the first-run setup is done', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    (await centreRequest()).flush({ code: 'not_set_up' }, { status: 404, statusText: 'Not Found' });
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-license]')!.textContent!.trim()).toBe(
      'نسخة مرخصة لـ سنتر الاختبار',
    );

    const field = (id: string, value: string) => {
      const input = el.querySelector<HTMLInputElement>(`#${id}`)!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    field('centreName', 'سنتر النور');
    field('fullName', 'مدير السنتر');
    field('phone', '01012345678');
    field('password', 'secret123');
    field('confirm', 'secret123');
    el.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit'));
    const setup = http.expectOne('/api/local/setup');
    expect(setup.request.body).toEqual({
      centreName: 'سنتر النور',
      fullName: 'مدير السنتر',
      phone: '01012345678',
      email: null,
      password: 'secret123',
    });
    setup.flush({ id: 1, fullName: 'مدير السنتر', roles: ['Manager'], permissions: [] });
    http
      .expectOne('/api/centre')
      .flush({ slug: 'local', name: 'سنتر النور', currency: 'EGP', features: [] });
    await fixture.whenStable();

    expect(el.querySelector('router-outlet')).not.toBeNull();
    expect(TestBed.inject(Title).getTitle()).toBe('سنتر النور');
  });

  it('explains when the app is already open in another window', async () => {
    const el = await render((req) =>
      req.flush({ code: 'database_busy' }, { status: 503, statusText: 'Service Unavailable' }),
    );

    const status = el.querySelector('.status')!;
    expect(status.getAttribute('data-state')).toBe('database');
    expect(status.getAttribute('data-problem')).toBe('busy');
    expect(status.textContent).toContain('مفتوح في نافذة أو تبويب آخر');
  });

  it('asks for the activation code before opening anything', async () => {
    localStorage.clear();
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => expect(el.querySelector('app-activation-page')).not.toBeNull());
    http.expectNone('/api/centre');

    // The device number to send to the seller.
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[data-device-id]')?.textContent).toBe('K7Q2-M9XH-4TR8-WC3X');
    });

    const code = el.querySelector<HTMLTextAreaElement>('#activation-code')!;
    code.value = 'EC1.wrong.code';
    code.dispatchEvent(new Event('input'));
    el.querySelector<HTMLFormElement>('form.activation')!.dispatchEvent(new Event('submit'));
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.field-error')?.textContent).toContain('غير صحيح');
    });
    http.expectNone('/api/centre');

    // The code the seller made for this device's number.
    code.value = testDeviceCode;
    code.dispatchEvent(new Event('input'));
    el.querySelector<HTMLFormElement>('form.activation')!.dispatchEvent(new Event('submit'));
    (await centreRequest()).flush({ slug: 'local', name: 'سنتر النور', currency: 'EGP' });
    await fixture.whenStable();
    expect(el.querySelector('router-outlet')).not.toBeNull();
    expect(localStorage.getItem(licenseStorageKey)).toBe(testDeviceCode);
  });

  it('says why when the saved code no longer opens the app here', async () => {
    // Its last day was 2026-12-24.
    localStorage.setItem(licenseStorageKey, testAnyDeviceCode);
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[data-license-problem]')?.getAttribute('data-kind')).toBe('expired');
    });
    expect(el.querySelector('[data-license-problem]')!.textContent).toContain('24/12/2026');
    expect(el.querySelector('[data-license-problem]')!.textContent).toContain('بياناتك محفوظة');
    http.expectNone('/api/centre');
  });

  it('stops at the activation screen when the code ends while the window stays open', async () => {
    localStorage.setItem(licenseStorageKey, testExpiringCode);
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    (await centreRequest()).flush({ slug: 'local', name: 'سنتر النور', currency: 'EGP' });
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('router-outlet')).not.toBeNull();

    // Two hours later, on the day after its last day, the window comes back into view.
    const today = vi.spyOn(Clock.prototype, 'today').mockReturnValue('2027-07-01');
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    now.mockRestore();
    delete (document as { visibilityState?: unknown }).visibilityState;

    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[data-license-problem]')?.getAttribute('data-kind')).toBe('expired');
    });
    expect(el.querySelector('router-outlet')).toBeNull();
    today.mockRestore();
  });

  it('shows an offline state when the API cannot be reached', async () => {
    const el = await render((req) => req.error(new ProgressEvent('error')));

    expect(el.querySelector('.status')?.getAttribute('data-state')).toBe('offline');
  });

  it('has the computer remember the code once there is a folder to keep it in', async () => {
    await render((req) => req.flush({ slug: 'local', name: 'سنتر النور', currency: 'EGP' }));
    const remember = vi.spyOn(TestBed.inject(DeviceService), 'remember');

    TestBed.inject(DiskCopyService).state.set('on');
    TestBed.tick();

    await vi.waitFor(() => expect(remember).toHaveBeenCalledWith(testLicenseCode, null, null));
  });
});
