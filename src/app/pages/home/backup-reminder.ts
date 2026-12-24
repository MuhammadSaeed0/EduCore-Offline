import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { LocalBackupStatus, LocalDataApi } from '../../core/api/local-data.api';

/**
 * Reminds the manager to save the data to a backup file when the last one is more than a week
 * old (or there is none): it lives on this device only.
 */
@Component({
  selector: 'app-backup-reminder',
  imports: [RouterLink],
  template: `
    @if (status()?.overdue) {
      <div class="backup-reminder" role="status">
        <span>
          @if (status()?.lastBackupAtUtc) {
            مر أكثر من أسبوع على آخر نسخة احتياطية. البيانات محفوظة على هذا الجهاز فقط.
          } @else {
            لم تُنزَّل أي نسخة احتياطية بعد. البيانات محفوظة على هذا الجهاز فقط.
          }
        </span>
        <a class="button secondary" routerLink="/settings" [queryParams]="{ tab: 'data' }">
          تنزيل نسخة احتياطية
        </a>
      </div>
    }
  `,
})
export class BackupReminderComponent implements OnInit {
  private readonly api = inject(LocalDataApi);
  protected readonly status = signal<LocalBackupStatus | null>(null);

  ngOnInit(): void {
    this.api.backupStatus().subscribe({
      next: (status) => this.status.set(status),
      error: () => this.status.set(null),
    });
  }
}
