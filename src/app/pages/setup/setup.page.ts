import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, output, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { LocalDataApi } from '../../core/api/local-data.api';
import { AuthService } from '../../core/auth.service';
import { PageReload } from '../../core/page-reload';
import { CopyRestoreComponent } from './copy-restore';

const accountMessages: Record<string, string> = {
  invalid_full_name: 'اكتب اسمك.',
  email_or_phone_required: 'اكتب رقم الموبايل أو البريد الإلكتروني.',
  invalid_phone: 'رقم الموبايل غير صحيح.',
  invalid_email: 'البريد الإلكتروني غير صحيح.',
};

const restoreMessages: Record<string, string> = {
  required: 'اختر ملف النسخة الاحتياطية.',
  too_large: 'الملف أكبر من المسموح.',
  not_a_backup: 'هذا الملف ليس نسخة احتياطية من البرنامج.',
  newer_schema: 'هذه النسخة من إصدار أحدث من البرنامج. حدّث الصفحة ثم حاول مرة أخرى.',
};

type Errors = Record<string, string[]>;

/**
 * The first screen on a new device: names the centre and creates its manager, or brings the
 * data over from a backup file taken on another device.
 */
@Component({
  selector: 'app-setup-page',
  imports: [ReactiveFormsModule, CopyRestoreComponent],
  template: `
    <div class="login-page plain">
      <div class="setup-stack">
        <app-copy-restore />
        <form class="card login setup" [formGroup]="form" (ngSubmit)="submit()" novalidate>
          <h1>أهلًا بك في البرنامج</h1>
          <p class="muted">تُحفظ كل البيانات على هذا الجهاز فقط. ابدأ باسم السنتر وحساب المدير.</p>

          <label for="centreName">اسم السنتر</label>
          <input id="centreName" formControlName="centreName" autocomplete="organization" />
          @if (fieldError('centreName'); as message) {
            <p class="field-error" role="alert">{{ message }}</p>
          }

          <label for="fullName">اسم المدير</label>
          <input id="fullName" formControlName="fullName" autocomplete="name" />

          <label for="phone">رقم الموبايل</label>
          <input id="phone" formControlName="phone" autocomplete="tel" dir="ltr" inputmode="tel" />

          <label for="email">البريد الإلكتروني (اختياري)</label>
          <input id="email" formControlName="email" autocomplete="email" dir="ltr" />
          @if (fieldError('account'); as message) {
            <p class="field-error" role="alert">{{ message }}</p>
          }

          <label for="password">كلمة المرور</label>
          <input
            id="password"
            type="password"
            formControlName="password"
            autocomplete="new-password"
            dir="ltr"
          />
          <label for="confirm">تأكيد كلمة المرور</label>
          <input
            id="confirm"
            type="password"
            formControlName="confirm"
            autocomplete="new-password"
            dir="ltr"
          />
          <p class="muted">٨ حروف على الأقل وفيها رقم واحد على الأقل.</p>
          @if (fieldError('password'); as message) {
            <p class="field-error" role="alert">{{ message }}</p>
          }

          @if (failed()) {
            <p class="status error" role="alert">تعذر الحفظ على هذا الجهاز. حاول مرة أخرى.</p>
          }
          <button type="submit" [disabled]="busy()">ابدأ</button>
        </form>

        <section class="card login restore" aria-labelledby="restore-title">
          <h2 id="restore-title">لديك نسخة احتياطية؟</h2>
          <p class="muted">إذا كنت تنقل البرنامج من جهاز آخر، اختر ملف النسخة الاحتياطية.</p>
          <label for="backup-file">ملف النسخة الاحتياطية</label>
          <input
            id="backup-file"
            type="file"
            accept=".sqlite3,application/vnd.sqlite3"
            (change)="pick($event)"
          />
          @if (restoreError(); as message) {
            <p class="status error" role="alert">{{ message }}</p>
          }
          <button type="button" class="secondary" [disabled]="busy()" (click)="restore()">
            استرجاع النسخة
          </button>
        </section>
      </div>
    </div>
  `,
})
export class SetupPage {
  private readonly api = inject(LocalDataApi);
  private readonly auth = inject(AuthService);
  private readonly page = inject(PageReload);

  /** The centre and its manager now exist, and the manager is signed in. */
  readonly done = output<void>();

  protected readonly busy = signal(false);
  protected readonly failed = signal(false);
  protected readonly errors = signal<Errors>({});
  protected readonly restoreError = signal<string | null>(null);
  private backup: File | null = null;

  protected readonly form = inject(NonNullableFormBuilder).group({
    centreName: '',
    fullName: '',
    phone: '',
    email: '',
    password: '',
    confirm: '',
  });

  protected fieldError(field: string): string | null {
    const code = this.errors()[field]?.[0];
    if (!code) {
      return null;
    }
    switch (field) {
      case 'centreName':
        return code === 'too_long' ? 'اسم السنتر طويل جدًا.' : 'اكتب اسم السنتر.';
      case 'account':
        return accountMessages[code] ?? 'راجع بيانات المدير.';
      case 'password':
        return code === 'mismatch'
          ? 'كلمتا المرور غير متطابقتين.'
          : 'كلمة المرور ٨ حروف على الأقل وفيها رقم.';
      default:
        return null;
    }
  }

  submit(): void {
    if (this.busy()) {
      return;
    }
    const value = this.form.getRawValue();
    if (value.password !== value.confirm) {
      this.errors.set({ password: ['mismatch'] });
      return;
    }
    this.busy.set(true);
    this.failed.set(false);
    this.errors.set({});
    this.api
      .setUp({
        centreName: value.centreName,
        fullName: value.fullName,
        phone: value.phone.trim() || null,
        email: value.email.trim() || null,
        password: value.password,
      })
      .subscribe({
        next: (user) => {
          this.busy.set(false);
          this.auth.signedIn(user);
          this.done.emit();
        },
        error: (error: HttpErrorResponse) => {
          this.busy.set(false);
          const errors = (error.error as { errors?: Errors } | null)?.errors;
          if (error.status === 409) {
            // Another window finished the setup first: the data is there now.
            this.page.reload();
          } else if (error.status === 400 && errors) {
            this.errors.set(errors);
          } else {
            this.failed.set(true);
          }
        },
      });
  }

  pick(event: Event): void {
    this.backup = (event.target as HTMLInputElement).files?.[0] ?? null;
    this.restoreError.set(null);
  }

  restore(): void {
    if (this.busy()) {
      return;
    }
    if (!this.backup) {
      this.restoreError.set(restoreMessages['required']);
      return;
    }
    this.busy.set(true);
    this.restoreError.set(null);
    this.api.restore(this.backup).subscribe({
      next: () => this.page.reload(),
      error: (error: HttpErrorResponse) => {
        this.busy.set(false);
        const code = (error.error as { errors?: Errors } | null)?.errors?.['file']?.[0];
        this.restoreError.set(
          (code && restoreMessages[code]) ?? 'تعذر استرجاع النسخة على هذا الجهاز.',
        );
      },
    });
  }
}
