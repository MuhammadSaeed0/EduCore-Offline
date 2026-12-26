import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { PageReload } from '../core/page-reload';
import { UpdateService } from '../core/update.service';
import { UpdateNoticeComponent } from './update-notice';

describe('UpdateNoticeComponent', () => {
  it('offers a reload when a new version is ready, and never reloads by itself', async () => {
    const ready = signal(false);
    const reload = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        { provide: UpdateService, useValue: { ready } },
        { provide: PageReload, useValue: { reload } },
      ],
    });
    const fixture = TestBed.createComponent(UpdateNoticeComponent);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent!.trim()).toBe('');

    ready.set(true);
    await fixture.whenStable();
    expect(el.querySelector('[role=status]')!.textContent).toContain('يوجد تحديث');
    expect(reload).not.toHaveBeenCalled();
    el.querySelector('button')!.click();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
