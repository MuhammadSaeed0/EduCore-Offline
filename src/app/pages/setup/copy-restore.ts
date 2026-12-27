import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { LocalDataApi } from '../../core/api/local-data.api';
import { PageReload } from '../../core/page-reload';
import { CopyFile, mainCopy } from '../../local/copy/disk-copy';
import { DiskCopyService } from '../../local/copy/disk-copy.service';
import { formatDateTime } from '../../shared/format';

/**
 * On a device with no centre: brings back the copy the app kept on the computer, after the
 * browser's data was cleared. The copy stays where it is.
 */
@Component({
  selector: 'app-copy-restore',
  template: `
    @if (copy.state() === 'on' && copy.copies().length > 0) {
      <section class="card login" aria-labelledby="copy-restore-title" data-copy-restore>
        <h2 id="copy-restore-title">بياناتك محفوظة على هذا الكمبيوتر</h2>
        <p class="muted">
          وجد البرنامج نسخة من بيانات السنتر على الكمبيوتر. استرجعها لتكمل من آخر حفظ، بنفس الحسابات
          وكلمات المرور.
        </p>
        <label for="copy-choice">النسخة</label>
        <select id="copy-choice" (change)="name.set($any($event.target).value)">
          @for (file of copy.copies(); track file.name) {
            <option [value]="file.name">{{ label(file) }}</option>
          }
        </select>
        @if (error(); as message) {
          <p class="field-error" role="alert">{{ message }}</p>
        }
        <button type="button" data-copy-restore-yes [disabled]="busy()" (click)="restore()">
          {{ busy() ? 'جاري الاسترجاع…' : 'استرجاع البيانات' }}
        </button>
      </section>
    } @else if (copy.state() === 'choose' || copy.state() === 'ask' || copy.kind() === 'folder') {
      <section class="card login" aria-labelledby="copy-find-title" data-copy-find>
        <h2 id="copy-find-title">كنت تستخدم البرنامج هنا من قبل؟</h2>
        <p class="muted">
          إذا كنت اخترت فولدر للحفظ التلقائي، فاختره مرة أخرى ليسترجع البرنامج بياناتك منه.
        </p>
        @if (looked()) {
          <p class="field-error" role="alert">لا توجد بيانات للبرنامج في هذا الفولدر.</p>
        }
        <button type="button" class="secondary" data-copy-look (click)="look()">
          اختيار فولدر الحفظ
        </button>
      </section>
    }
  `,
})
export class CopyRestoreComponent {
  protected readonly copy = inject(DiskCopyService);
  private readonly api = inject(LocalDataApi);
  private readonly page = inject(PageReload);

  protected readonly name = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly looked = signal(false);
  protected readonly error = signal<string | null>(null);

  protected label(file: CopyFile): string {
    const when = formatDateTime(file.modified);
    if (file.name === mainCopy) {
      return `آخر حفظ: ${when}`;
    }
    return file.name.startsWith('educore-old')
      ? `بيانات أقدم وُضعت جانبًا: ${when}`
      : `نسخة يوم سابق: ${when}`;
  }

  protected look(): void {
    this.looked.set(false);
    this.copy.choose().then(
      () => this.looked.set(this.copy.state() === 'on' && this.copy.copies().length === 0),
      () => this.looked.set(true),
    );
  }

  protected async restore(): Promise<void> {
    if (this.busy()) {
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    const bytes = await this.copy.read(this.name() ?? this.copy.copies()[0].name).catch(() => null);
    if (!bytes) {
      this.fail('تعذر قراءة النسخة. حاول مرة أخرى.');
      return;
    }
    this.api.restore(new Blob([bytes as BlobPart])).subscribe({
      next: () => this.page.reload(),
      error: (error: HttpErrorResponse) => {
        const code = (error.error as { errors?: Record<string, string[]> } | null)?.errors?.[
          'file'
        ]?.[0];
        this.fail(
          code === 'newer_schema'
            ? 'هذه النسخة من إصدار أحدث من البرنامج. حدّث البرنامج ثم حاول مرة أخرى.'
            : 'هذه النسخة غير سليمة. اختر نسخة أخرى من القائمة.',
        );
      },
    });
  }

  private fail(message: string): void {
    this.busy.set(false);
    this.error.set(message);
  }
}
