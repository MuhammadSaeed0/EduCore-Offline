import { Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { LicenseService } from '../../core/license';
import { Clock, daysBetween } from '../../shared/clock';
import { countOf, formatDate } from '../../shared/format';

/** How many days before its last day the manager starts seeing the reminder. */
const noticeDays = 14;

/**
 * Tells the manager, in the last two weeks of an activation code, to ask the seller for the next
 * one: past its last day the app stops at the activation screen until a new code is entered.
 */
@Component({
  selector: 'app-license-reminder',
  imports: [RouterLink],
  template: `
    @if (ending(); as e) {
      <div class="backup-reminder license-reminder" role="status" data-license-reminder>
        <span>
          @if (e.days <= 0) {
            ينتهي كود التفعيل اليوم.
          } @else {
            ينتهي كود التفعيل يوم {{ date(e.expires) }}، يتبقى {{ count(e.days) }}.
          }
          اطلب كودًا جديدًا من البائع وأدخله من الإعدادات، حتى لا يتوقف البرنامج.
        </span>
        <a class="button secondary" routerLink="/settings" [queryParams]="{ tab: 'data' }">
          إدخال كود جديد
        </a>
      </div>
    }
  `,
})
export class LicenseReminderComponent {
  private readonly license = inject(LicenseService).current;
  private readonly clock = inject(Clock);

  protected readonly ending = computed(() => {
    const expires = this.license()?.expires;
    if (!expires) {
      return null;
    }
    const days = daysBetween(this.clock.today(), expires);
    return days <= noticeDays ? { expires, days } : null;
  });
  protected readonly date = formatDate;
  protected count(days: number): string {
    return countOf(days, 'days');
  }
}
