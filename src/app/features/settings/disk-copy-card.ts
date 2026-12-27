import { Component, inject, signal } from '@angular/core';
import { DeviceService } from '../../core/device';
import { DiskCopyService } from '../../local/copy/disk-copy.service';
import { formatDateTime } from '../../shared/format';

/** The copy of the data the app keeps on the computer by itself, outside the browser. */
@Component({
  selector: 'app-disk-copy-card',
  template: `
    @if (copy.state() !== 'starting') {
      <section class="card" aria-labelledby="disk-copy-title" [attr.data-copy-state]="copy.state()">
        <h2 id="disk-copy-title">الحفظ التلقائي على الكمبيوتر</h2>
        @switch (copy.state()) {
          @case ('on') {
            <p class="muted">
              بعد كل تعديل يحفظ البرنامج نسخة من كل البيانات في ملف خارج المتصفح، ومعها نسخة من كل
              يوم عمل لآخر ١٤ يومًا. إذا مُسحت بيانات المتصفح، يعرض عليك البرنامج استرجاعها.
            </p>
            <p class="muted">{{ activationText() }}</p>
            @if (copy.failed()) {
              <p class="status error" role="alert">تعذر الحفظ. ستُعاد المحاولة تلقائيًا.</p>
            } @else if (copy.savedAt(); as at) {
              <p class="status success" role="status" data-copy-saved>آخر حفظ: {{ when(at) }}</p>
            }
            @if (copy.kind() === 'computer') {
              <p class="muted">مكان الملفات:</p>
              <pre dir="ltr">%LOCALAPPDATA%\\EduCore Offline\\App-Data</pre>
            } @else {
              <p class="muted">
                مكان الملفات: فولدر <bdi dir="ltr">EduCore-Data</bdi> داخل
                <bdi>{{ copy.folderName() }}</bdi>
              </p>
            }
          }
          @case ('none') {
            <p class="muted">
              هذا المتصفح لا يسمح بالحفظ التلقائي في ملف. استخدم
              <bdi dir="ltr">Google Chrome</bdi> أو <bdi dir="ltr">Microsoft Edge</bdi> على كمبيوتر،
              أو نزّل نسخة احتياطية بانتظام.
            </p>
          }
          @case ('ask') {
            <p class="status error" role="alert">
              المتصفح يطلب إذنك من جديد للحفظ في فولدر <bdi>{{ copy.folderName() }}</bdi>.
            </p>
          }
          @case ('choose') {
            <p class="muted">
              البيانات محفوظة داخل المتصفح فقط، ومسح بيانات المتصفح يمسحها. اضغط الزر، واعمل فولدر
              جديد داخل المستندات، واختره ليحفظ البرنامج نسخة فيه بعد كل تعديل. المتصفح لا يقبل
              المستندات نفسها ولا سطح المكتب نفسه.
            </p>
          }
        }
        @if (error()) {
          <p class="status error" role="alert">تعذر الحفظ في هذا الفولدر. اختر فولدر آخر.</p>
        }
        <div class="actions">
          @if (copy.state() === 'ask') {
            <button type="button" data-copy-allow (click)="copy.allow()">السماح بالحفظ</button>
          }
          @if (copy.state() === 'choose') {
            <button type="button" data-copy-choose (click)="choose()">اختيار الفولدر</button>
          } @else if (copy.kind() === 'folder' || copy.state() === 'ask') {
            <button type="button" class="secondary" data-copy-choose (click)="choose()">
              تغيير الفولدر
            </button>
          }
        </div>
      </section>
    }
  `,
})
export class DiskCopyCardComponent {
  protected readonly copy = inject(DiskCopyService);
  private readonly device = inject(DeviceService);
  protected readonly error = signal(false);
  protected readonly when = formatDateTime;

  protected activationText(): string {
    if (!this.device.remembered()) {
      return 'لم يُحفظ التفعيل خارج المتصفح، فقد تحتاج إلى كود جديد إذا مُسحت بيانات المتصفح.';
    }
    return this.copy.kind() === 'computer'
      ? 'التفعيل محفوظ على هذا الكمبيوتر أيضًا، فلا تحتاج إلى كود جديد بعد المسح.'
      : 'التفعيل محفوظ في نفس الفولدر. بعد المسح اختر الفولدر من شاشة التفعيل، فيرجع من غير كود جديد على نفس الكمبيوتر.';
  }

  protected choose(): void {
    this.error.set(false);
    this.copy.choose().catch(() => this.error.set(true));
  }
}
