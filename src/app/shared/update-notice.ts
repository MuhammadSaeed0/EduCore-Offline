import { Component, inject } from '@angular/core';
import { PageReload } from '../core/page-reload';
import { UpdateService } from '../core/update.service';

/** A bar above every page once a new version of the app is on the device. */
@Component({
  selector: 'app-update-notice',
  host: { class: 'no-print' },
  template: `
    @if (updates.ready()) {
      <div class="app-notice" role="status" data-notice="update">
        <span>يوجد تحديث. احفظ ما تكتبه، ثم أعد التحميل.</span>
        <button type="button" class="secondary" (click)="pages.reload()">إعادة التحميل</button>
      </div>
    }
  `,
})
export class UpdateNoticeComponent {
  protected readonly updates = inject(UpdateService);
  protected readonly pages = inject(PageReload);
}
