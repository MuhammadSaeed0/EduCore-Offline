import { Component, inject, signal } from '@angular/core';
import { LicenseService } from '../../core/license';
import { Clock, daysBetween } from '../../shared/clock';
import { DeviceNumberComponent } from '../../shared/device-number';
import { countOf, formatDate } from '../../shared/format';
import { licenseProblemText } from '../../shared/license-text';

/**
 * Who this copy is licensed to and on what terms, and the place to enter the next code (a longer
 * period, another name) before the current one ends.
 */
@Component({
  selector: 'app-license-card',
  imports: [DeviceNumberComponent],
  template: `
    @if (license(); as l) {
      <section class="card license-card" aria-labelledby="license-title">
        <h2 id="license-title">الترخيص</h2>
        <p data-license>نسخة مرخصة لـ {{ l.name }}.</p>
        <dl class="license-terms">
          <div>
            <dt>تاريخ الكود</dt>
            <dd>{{ date(l.issued) }}</dd>
          </div>
          <div>
            <dt>المدة</dt>
            <dd data-expires>
              @if (l.expires) {
                حتى {{ date(l.expires) }}، {{ left(l.expires) }}
              } @else {
                بلا نهاية
              }
            </dd>
          </div>
          <div>
            <dt>الأجهزة</dt>
            <dd data-devices>{{ l.device ? 'هذا الجهاز فقط' : 'أي جهاز' }}</dd>
          </div>
        </dl>
        <app-device-number />

        <form class="license-renew" (submit)="$event.preventDefault(); renew()" novalidate>
          <label for="new-license-code">كود جديد</label>
          <p class="muted">
            لتجديد المدة أو تغيير الترخيص: أرسل رقم هذا الجهاز إلى البائع، ثم الصق هنا الكود الجديد.
            يحل محل الكود الحالي، ولا يمس البيانات.
          </p>
          <textarea
            id="new-license-code"
            rows="3"
            dir="ltr"
            spellcheck="false"
            autocomplete="off"
            [value]="code()"
            (input)="code.set($any($event.target).value); done.set(false)"
          ></textarea>
          @if (error(); as message) {
            <p class="field-error" role="alert">{{ message }}</p>
          }
          @if (done()) {
            <p class="status success" role="status">تم تفعيل الكود الجديد.</p>
          }
          <div class="actions">
            <button type="submit" [disabled]="busy()">تفعيل الكود الجديد</button>
          </div>
        </form>
      </section>
    }
  `,
})
export class LicenseCardComponent {
  private readonly licenses = inject(LicenseService);
  private readonly clock = inject(Clock);

  protected readonly license = this.licenses.current;
  protected readonly code = signal('');
  protected readonly error = signal<string | null>(null);
  protected readonly done = signal(false);
  protected readonly busy = signal(false);
  protected readonly date = formatDate;

  protected left(expires: string): string {
    const days = daysBetween(this.clock.today(), expires);
    return days <= 0 ? 'وينتهي اليوم' : `يتبقى ${countOf(days, 'days')}`;
  }

  protected async renew(): Promise<void> {
    this.done.set(false);
    if (!this.code().trim()) {
      this.error.set('الصق كود التفعيل الجديد.');
      return;
    }
    this.busy.set(true);
    const result = await this.licenses.activate(this.code());
    this.busy.set(false);
    if (result.ok) {
      this.error.set(null);
      this.code.set('');
      this.done.set(true);
    } else {
      this.error.set(licenseProblemText(result.problem));
    }
  }
}
