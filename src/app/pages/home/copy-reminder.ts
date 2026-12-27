import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DiskCopyService } from '../../local/copy/disk-copy.service';

/** On the website: asks the manager to choose the folder the data is saved in, until they do. */
@Component({
  selector: 'app-copy-reminder',
  imports: [RouterLink],
  template: `
    @if (copy.state() === 'choose') {
      <div class="backup-reminder" role="status" data-copy-reminder>
        <span>
          بياناتك محفوظة داخل المتصفح فقط، ومسح بيانات المتصفح يمسحها. اختر فولدر على الكمبيوتر
          ليحفظ البرنامج نسخة فيه بعد كل تعديل.
        </span>
        <a class="button secondary" routerLink="/settings" [queryParams]="{ tab: 'data' }">
          اختيار الفولدر
        </a>
      </div>
    }
  `,
})
export class CopyReminderComponent {
  protected readonly copy = inject(DiskCopyService);
}
