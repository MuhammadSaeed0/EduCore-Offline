import { Component, inject } from '@angular/core';
import { DiskCopyService } from '../local/copy/disk-copy.service';

/** A bar above every page while changes are not reaching the copy on the computer. */
@Component({
  selector: 'app-copy-notice',
  host: { class: 'no-print' },
  template: `
    @if (copy.state() === 'ask') {
      <div class="app-notice" role="status" data-notice="copy-ask">
        <span>
          الحفظ التلقائي متوقف. اسمح للمتصفح بالحفظ في فولدر
          <bdi>{{ copy.folderName() }}</bdi>، واختر «السماح في كل زيارة» إذا ظهرت.
        </span>
        <button type="button" class="secondary" (click)="copy.allow()">السماح بالحفظ</button>
      </div>
    } @else if (copy.failed()) {
      <div class="app-notice" role="alert" data-notice="copy-failed">
        <span>
          تعذر حفظ نسخة البيانات على الكمبيوتر. بياناتك موجودة في البرنامج، وستُعاد المحاولة تلقائيًا.
          إذا استمرت الرسالة، نزّل نسخة احتياطية من الإعدادات.
        </span>
        <button type="button" class="secondary" (click)="copy.schedule()">إعادة المحاولة</button>
      </div>
    }
  `,
})
export class CopyNoticeComponent {
  protected readonly copy = inject(DiskCopyService);
}
