import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DeviceService } from '../../core/device';
import { CopyState, DiskCopyService } from '../../local/copy/disk-copy.service';
import { DiskCopyCardComponent } from './disk-copy-card';

describe('DiskCopyCardComponent', () => {
  const choose = vi.fn();

  function render(state: CopyState = 'choose', remembered = false) {
    choose.mockReset();
    TestBed.configureTestingModule({
      providers: [
        { provide: DeviceService, useValue: { remembered: signal(remembered) } },
        {
          provide: DiskCopyService,
          useValue: {
            state: signal(state),
            kind: signal(null),
            folderName: signal(null),
            savedAt: signal(null),
            failed: signal(false),
            choose,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(DiskCopyCardComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  // Chrome and Edge refuse "Documents" and "Desktop" themselves, but take a folder inside them.
  it('asks for a new folder inside Documents, not Documents itself', () => {
    const { el } = render();

    expect(el.textContent).toContain('فولدر جديد داخل المستندات');
    expect(el.textContent).toContain('لا يقبل المستندات نفسها');
  });

  it('promises that no new code is needed only when the activation is really kept', () => {
    expect(render('on', true).el.textContent).toContain('التفعيل محفوظ');
    TestBed.resetTestingModule();
    const without = render('on', false).el.textContent;
    expect(without).not.toContain('التفعيل محفوظ');
    expect(without).toContain('قد تحتاج إلى كود جديد');
  });

  it('says so when the chosen folder is refused', async () => {
    const { fixture, el } = render();
    choose.mockRejectedValue(new DOMException('', 'NotAllowedError'));

    el.querySelector<HTMLButtonElement>('[data-copy-choose]')!.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('[role=alert]')?.textContent).toContain('اختر فولدر آخر');
  });
});
