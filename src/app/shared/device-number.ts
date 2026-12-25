import { Component, ElementRef, OnInit, computed, inject, signal } from '@angular/core';
import { DeviceService, formatDeviceId } from '../core/device';

/**
 * This device's number, to send to the seller: an activation code made for it opens on this
 * device only. Shown on the activation screen and with the licence in the settings.
 */
@Component({
  selector: 'app-device-number',
  template: `
    <div class="device-number">
      <span class="device-number-label">رقم هذا الجهاز</span>
      @if (id() === undefined) {
        <span class="muted">جاري القراءة…</span>
      } @else if (id() === null) {
        <span class="muted" data-device-missing>تعذر قراءته في هذا المتصفح</span>
      } @else {
        <bdi dir="ltr" class="device-id" data-device-id>{{ shown() }}</bdi>
        <button type="button" class="secondary" data-copy-device (click)="copy()">
          {{ copied() ? 'تم النسخ' : 'نسخ الرقم' }}
        </button>
      }
    </div>
  `,
})
export class DeviceNumberComponent implements OnInit {
  private readonly device = inject(DeviceService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** Undefined while it is read; null when this browser cannot keep one. */
  protected readonly id = signal<string | null | undefined>(undefined);
  protected readonly shown = computed(() => formatDeviceId(this.id() ?? ''));
  protected readonly copied = signal(false);

  ngOnInit(): void {
    void this.device.id().then((id) => this.id.set(id));
  }

  protected async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.shown());
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 2000);
    } catch {
      // No clipboard here: select the number, so Ctrl+C copies it.
      const number = this.host.nativeElement.querySelector('.device-id');
      if (number) {
        window.getSelection()?.selectAllChildren(number);
      }
    }
  }
}
