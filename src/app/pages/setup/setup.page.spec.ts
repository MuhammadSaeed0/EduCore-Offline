import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AuthService } from '../../core/auth.service';
import { PageReload } from '../../core/page-reload';
import { SetupPage } from './setup.page';

describe('SetupPage', () => {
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

  afterEach(() => http.verify());

  function open() {
    const fixture = TestBed.createComponent(SetupPage);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const field = (id: string, value: string) => {
      const input = el.querySelector<HTMLInputElement>(`#${id}`)!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    const submit = () => {
      el.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit'));
      fixture.detectChanges();
    };
    return { fixture, el, field, submit };
  }

  it('signs the new manager in and says it is done', async () => {
    const { fixture, field, submit } = open();
    const done = vi.fn();
    fixture.componentInstance.done.subscribe(done);
    field('centreName', 'سنتر النور');
    field('fullName', 'مدير السنتر');
    field('email', 'manager@example.com');
    field('password', 'secret123');
    field('confirm', 'secret123');
    submit();
    http
      .expectOne('/api/local/setup')
      .flush({ id: 1, fullName: 'مدير السنتر', roles: ['Manager'], permissions: [] });
    await fixture.whenStable();

    expect(done).toHaveBeenCalled();
    expect(TestBed.inject(AuthService).isManager()).toBe(true);
  });

  it('refuses two different passwords without asking the server', () => {
    const { el, field, submit } = open();
    field('password', 'secret123');
    field('confirm', 'secret124');
    submit();
    expect(el.querySelector('.field-error')!.textContent).toContain('غير متطابقتين');
  });

  it('shows what the server refused next to each field', async () => {
    const { fixture, el, submit } = open();
    submit();
    http.expectOne('/api/local/setup').flush(
      {
        title: 'invalid',
        status: 400,
        errors: {
          centreName: ['required'],
          account: ['email_or_phone_required'],
          password: ['weak_password'],
        },
      },
      { status: 400, statusText: 'Bad Request' },
    );
    await fixture.whenStable();
    const messages = [...el.querySelectorAll('.field-error')].map((e) => e.textContent!.trim());
    expect(messages).toEqual([
      'اكتب اسم السنتر.',
      'اكتب رقم الموبايل أو البريد الإلكتروني.',
      'كلمة المرور ٨ حروف على الأقل وفيها رقم.',
    ]);
  });

  it('restores a backup from another device and reloads', async () => {
    const { fixture, el } = open();
    const file = new File(['db'], 'educore-backup.sqlite3');
    const input = el.querySelector<HTMLInputElement>('#backup-file')!;
    Object.defineProperty(input, 'files', { value: [file] });
    input.dispatchEvent(new Event('change'));
    el.querySelector<HTMLButtonElement>('.restore button')!.click();
    const request = http.expectOne('/api/local/restore');
    expect(request.request.body).toBe(file);
    request.flush(null, { status: 204, statusText: 'No Content' });
    await fixture.whenStable();
    expect(reload).toHaveBeenCalled();
  });
});
