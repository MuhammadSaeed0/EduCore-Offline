import { Injectable } from '@angular/core';

/** Reloads the whole app, e.g. after a backup replaced every record on this device. */
@Injectable({ providedIn: 'root' })
export class PageReload {
  reload(): void {
    location.reload();
  }
}
