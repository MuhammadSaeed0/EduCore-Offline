import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { License, licenseStorageKey } from '../../core/license';
import { CopyFile } from '../../local/copy/disk-copy';
import { CopyState, DiskCopyService } from '../../local/copy/disk-copy.service';
import { Remembered } from '../../core/device';
import { provideTestDevice, testDeviceCode, testDeviceId } from '../../testing/license';
import { ActivationPage } from './activation.page';

describe('ActivationPage', () => {
  const choose = vi.fn();
  const kept: Remembered = { device: testDeviceId, code: testDeviceCode, seen: null };

  afterEach(() => localStorage.clear());

  /** An emptied browser: its new number is not the one the code names. */
  function render(state: CopyState, kind: 'computer' | 'folder' | null = null) {
    localStorage.clear();
    choose.mockReset();
    const computer: { remembered: Remembered | null } = { remembered: null };
    const copies = {
      state: signal<CopyState>(state),
      kind: signal(kind),
      copies: signal<CopyFile[]>([]),
      choose,
    };
    TestBed.configureTestingModule({
      providers: [
        provideTestDevice('AAAABBBBCCCCDDDD', computer),
        { provide: DiskCopyService, useValue: copies },
      ],
    });
    const fixture = TestBed.createComponent(ActivationPage);
    const activated: License[] = [];
    fixture.componentInstance.activated.subscribe((license) => activated.push(license));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const button = () => el.querySelector<HTMLButtonElement>('[data-find-activation]');
    return { fixture, el, copies, computer, activated, button };
  }

  it('brings the activation back from the folder chosen before, without a new code', async () => {
    const { computer, copies, activated, button } = render('choose');
    choose.mockImplementation(async () => {
      copies.state.set('on');
      copies.kind.set('folder');
      computer.remembered = kept;
      return true;
    });

    button()!.click();

    await vi.waitFor(() => expect(activated).toHaveLength(1));
    expect(activated[0].device).toBe(testDeviceId);
    expect(localStorage.getItem(licenseStorageKey)).toBe(testDeviceCode);
  });

  it('says so when the folder has no activation for this computer, and lets another be chosen', async () => {
    const { fixture, el, copies, activated, button } = render('choose');
    choose.mockImplementation(async () => {
      copies.state.set('on');
      copies.kind.set('folder');
      return true;
    });

    button()!.click();

    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[data-find-error]')?.textContent).toContain(
        'لا يوجد في هذا الفولدر',
      );
    });
    expect(activated).toEqual([]);
    expect(button()!.disabled).toBe(false);
  });

  it('says nothing when the person closes the folder window', async () => {
    const { fixture, el, button } = render('choose');
    choose.mockResolvedValue(false);

    button()!.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('[data-find-error]')).toBeNull();
  });

  it('says so when the browser refuses the folder', async () => {
    const { fixture, el, button } = render('choose');
    choose.mockRejectedValue(new DOMException('', 'NotAllowedError'));

    button()!.click();

    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[data-find-error]')?.textContent).toContain('تعذر فتح هذا الفولدر');
    });
    expect(button()!.disabled).toBe(false);
  });

  it('offers no folder where there is none to choose', () => {
    expect(render('none').button()).toBeNull();
    TestBed.resetTestingModule();
    expect(render('on', 'computer').button()).toBeNull();
  });
});
