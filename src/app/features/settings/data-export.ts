import { HttpErrorResponse } from '@angular/common/http';
import { Component, OnInit, inject, signal } from '@angular/core';
import { BackupsApi, downloadName, saveFile } from '../../core/api/backups.api';
import { LocalBackupStatus, LocalDataApi } from '../../core/api/local-data.api';
import { LicenseService } from '../../core/license';
import { PageReload } from '../../core/page-reload';
import { failureText } from '../../shared/errors';
import { formatDateTime } from '../../shared/format';

const restoreMessages: Record<string, string> = {
  required: 'اختر ملف النسخة الاحتياطية.',
  too_large: 'الملف أكبر من المسموح.',
  not_a_backup: 'هذا الملف ليس نسخة احتياطية من البرنامج.',
  newer_schema: 'هذه النسخة من إصدار أحدث من البرنامج. أعد تحميل الصفحة ثم حاول مرة أخرى.',
};

/**
 * The centre's data lives on this device only: managers save it to a backup file, and bring a
 * backup back to replace everything here (another device, or a day that went wrong).
 */
@Component({
  selector: 'app-data-export',
  template: `
    <section class="card" aria-labelledby="export-title">
      <h2 id="export-title">النسخة الاحتياطية</h2>
      <p class="muted">
        كل بيانات السنتر محفوظة على هذا الجهاز فقط. نزّل نسخة احتياطية مرة في الأسبوع على الأقل
        واحفظها على فلاشة أو في مكان آمن، لأنها تحتوي على أرقام تليفونات الطلاب وأولياء الأمور.
      </p>
      @if (status(); as known) {
        <p class="status" [class.error]="known.overdue" data-backup-status>
          @if (known.lastBackupAtUtc) {
            آخر نسخة: {{ when(known.lastBackupAtUtc) }}
            @if (known.lastBackupBy) {
              بواسطة {{ known.lastBackupBy }}
            }
          } @else {
            لم تُنزَّل أي نسخة احتياطية بعد.
          }
        </p>
      }
      @if (error(); as message) {
        <p class="status error" role="alert">{{ message }}</p>
      }
      @if (done()) {
        <p class="status success" role="status">تم تنزيل النسخة.</p>
      }
      <div class="actions">
        <button type="button" data-download (click)="download()" [disabled]="busy()">
          {{ busy() ? 'جاري تجهيز النسخة…' : 'تنزيل نسخة احتياطية' }}
        </button>
      </div>
    </section>

    <section class="card" aria-labelledby="restore-title">
      <h2 id="restore-title">استرجاع نسخة احتياطية</h2>
      <p class="muted">
        يستبدل كل البيانات الموجودة على هذا الجهاز ببيانات الملف، ثم يطلب من الجميع تسجيل الدخول من
        جديد بحسابات النسخة.
      </p>
      <label for="restore-file">ملف النسخة الاحتياطية</label>
      <input
        id="restore-file"
        type="file"
        accept=".sqlite3,application/vnd.sqlite3"
        (change)="pick($event)"
      />
      @if (restoreError(); as message) {
        <p class="status error" role="alert">{{ message }}</p>
      }
      @if (confirming()) {
        <p class="status error" role="alert" data-confirm>
          سيتم حذف كل البيانات الحالية على هذا الجهاز واستبدالها بالنسخة. هل أنت متأكد؟
        </p>
        <div class="actions">
          <button
            type="button"
            class="danger"
            data-restore-yes
            [disabled]="busy()"
            (click)="restore()"
          >
            نعم، استبدل البيانات
          </button>
          <button
            type="button"
            class="secondary"
            [disabled]="busy()"
            (click)="confirming.set(false)"
          >
            إلغاء
          </button>
        </div>
      } @else {
        <div class="actions">
          <button type="button" class="secondary" data-restore (click)="ask()">
            استرجاع النسخة
          </button>
        </div>
      }
    </section>

    @if (license(); as l) {
      <section class="card" aria-labelledby="license-title">
        <h2 id="license-title">الترخيص</h2>
        <p data-license>نسخة مرخصة لـ {{ l.name }}، منذ {{ l.issued }}.</p>
      </section>
    }
  `,
})
export class DataExportComponent implements OnInit {
  protected readonly license = inject(LicenseService).current;
  private readonly api = inject(BackupsApi);
  private readonly local = inject(LocalDataApi);
  private readonly page = inject(PageReload);

  protected readonly status = signal<LocalBackupStatus | null>(null);
  protected readonly busy = signal(false);
  protected readonly done = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly confirming = signal(false);
  protected readonly restoreError = signal<string | null>(null);
  private file: File | null = null;

  ngOnInit(): void {
    this.loadStatus();
  }

  protected when(utc: string): string {
    return formatDateTime(utc);
  }

  protected download(): void {
    this.busy.set(true);
    this.done.set(false);
    this.error.set(null);
    this.api.centreExport().subscribe({
      next: (response) => {
        saveFile(response.body!, downloadName(response, 'educore-backup.sqlite3'));
        this.busy.set(false);
        this.done.set(true);
        this.loadStatus();
      },
      error: (error: unknown) => {
        this.busy.set(false);
        this.error.set(failureText(error));
      },
    });
  }

  protected pick(event: Event): void {
    this.file = (event.target as HTMLInputElement).files?.[0] ?? null;
    this.restoreError.set(null);
    this.confirming.set(false);
  }

  protected ask(): void {
    if (!this.file) {
      this.restoreError.set(restoreMessages['required']);
      return;
    }
    this.restoreError.set(null);
    this.confirming.set(true);
  }

  protected restore(): void {
    if (!this.file || this.busy()) {
      return;
    }
    this.busy.set(true);
    this.local.restore(this.file).subscribe({
      next: () => this.page.reload(),
      error: (error: HttpErrorResponse) => {
        this.busy.set(false);
        this.confirming.set(false);
        const errors = (error.error as { errors?: Record<string, string[]> } | null)?.errors;
        const code = errors?.['file']?.[0];
        this.restoreError.set((code && restoreMessages[code]) ?? failureText(error));
      },
    });
  }

  private loadStatus(): void {
    this.local.backupStatus().subscribe({
      next: (status) => this.status.set(status),
      error: () => this.status.set(null),
    });
  }
}
