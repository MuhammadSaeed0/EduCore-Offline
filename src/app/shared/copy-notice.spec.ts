import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { DiskCopyService } from '../local/copy/disk-copy.service';
import { CopyNoticeComponent } from './copy-notice';

describe('CopyNoticeComponent', () => {
  function open(state: string, failed = false) {
    const copy = {
      state: signal(state),
      failed: signal(failed),
      folderName: signal('Documents'),
      allow: vi.fn(),
      schedule: vi.fn(),
    };
    TestBed.configureTestingModule({ providers: [{ provide: DiskCopyService, useValue: copy }] });
    const fixture = TestBed.createComponent(CopyNoticeComponent);
    fixture.detectChanges();
    return { copy, el: fixture.nativeElement as HTMLElement };
  }

  it('stays away while the copy is being saved', () => {
    expect(open('on').el.querySelector('.app-notice')).toBeNull();
  });

  it('asks for the leave to save again', () => {
    const { copy, el } = open('ask');
    expect(el.textContent).toContain('Documents');
    el.querySelector('button')!.click();
    expect(copy.allow).toHaveBeenCalled();
  });

  it('warns when the copy could not be saved', () => {
    const { copy, el } = open('on', true);
    expect(el.querySelector('[role=alert]')?.textContent).toContain('تعذر حفظ');
    el.querySelector('button')!.click();
    expect(copy.schedule).toHaveBeenCalled();
  });
});
