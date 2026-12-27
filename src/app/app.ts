import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, OnInit, effect, inject, signal, untracked } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { Router, RouterOutlet } from '@angular/router';
import { applyBranding } from './core/branding';
import { CentreLookup, CentreService, DatabaseProblem } from './core/centre.service';
import { ThemeService } from './core/theme.service';
import { Feature } from './core/features';
import { SetupPage } from './pages/setup/setup.page';
import { ActivationPage } from './pages/activation/activation.page';
import { LicenseService } from './core/license';
import { DiskCopyService } from './local/copy/disk-copy.service';
import { CopyNoticeComponent } from './shared/copy-notice';
import { UpdateNoticeComponent } from './shared/update-notice';

/** How often, at most, a window coming back into view checks its code again. */
const recheckMs = 60 * 60 * 1000;

const problemMessages: Record<DatabaseProblem, string> = {
  unsupported:
    'هذا المتصفح لا يدعم حفظ البيانات على الجهاز. استخدم أحدث إصدار من Google Chrome أو Microsoft Edge.',
  busy: 'البرنامج مفتوح في نافذة أو تبويب آخر. أغلقه ثم أعد تحميل هذه الصفحة.',
  newer_schema:
    'البيانات على هذا الجهاز من إصدار أحدث من البرنامج. أعد تحميل الصفحة ليتحدث البرنامج.',
  failed: 'تعذر فتح البيانات على هذا الجهاز. أعد تحميل الصفحة.',
};

@Component({
  imports: [RouterOutlet, SetupPage, ActivationPage, UpdateNoticeComponent, CopyNoticeComponent],
  selector: 'app-root',
  styleUrl: './app.css',
  templateUrl: './app.html',
})
export class App implements OnInit {
  private readonly centres = inject(CentreService);
  private readonly title = inject(Title);
  private readonly router = inject(Router);
  private readonly licenses = inject(LicenseService);
  private readonly copies = inject(DiskCopyService);
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private lastCheck = 0;

  protected readonly lookup = signal<CentreLookup | null>(null);
  /** Null while the saved activation code is being checked. */
  protected readonly licensed = signal<boolean | null>(null);
  protected readonly license = this.licenses.current;
  protected readonly problemMessages = problemMessages;

  constructor() {
    // The centre's colours, density and tab icon follow the loaded centre (defaults without one).
    const doc = inject(DOCUMENT);
    effect(() => applyBranding(doc, this.centres.centre()?.branding ?? null));
    // The designs this centre may use, and whether staff may switch between them.
    const theme = inject(ThemeService);
    effect(() => {
      const centre = this.centres.centre();
      const choice = centre?.branding?.themes;
      theme.configure({
        scope: centre?.slug ?? null,
        allowed: choice?.allowed ?? [],
        default: choice?.default ?? 'tabler',
        switcher: centre?.features?.includes(Feature.themeSwitcher) ?? false,
      });
    });
    // The folder may be chosen, or allowed again, long after the code was checked.
    effect(() => {
      if (this.copies.state() === 'on' && this.licenses.current()) {
        untracked(() => void this.licenses.keep());
      }
    });
  }

  ngOnInit(): void {
    // Before the activation too: an emptied browser says there that the data is still here.
    void this.copies.start();
    // Nothing opens, not even the data on this device, before the copy is activated.
    this.lastCheck = Date.now();
    void this.licenses.load().then((license) => {
      this.licensed.set(license !== null);
      if (license) {
        this.openCentre();
      }
    });

    // A window left open for days must still stop when its code reaches its last day: check
    // again when it comes back into view, at most once an hour.
    const doc = this.doc;
    const recheck = () => {
      if (
        doc.visibilityState !== 'visible' ||
        this.licensed() !== true ||
        Date.now() - this.lastCheck < recheckMs
      ) {
        return;
      }
      this.lastCheck = Date.now();
      void this.licenses.load().then((license) => {
        if (!license) {
          this.licensed.set(false);
        }
      });
    };
    doc.addEventListener('visibilitychange', recheck);
    this.destroyRef.onDestroy(() => doc.removeEventListener('visibilitychange', recheck));
  }

  protected activated(): void {
    this.licensed.set(true);
    this.openCentre();
  }

  private openCentre(): void {
    this.centres.current().subscribe((result) => this.show(result));
  }

  /** The first run finished: the centre exists and its manager is signed in. */
  protected started(): void {
    this.centres.refresh().subscribe((result) => {
      this.show(result);
      void this.router.navigateByUrl('/');
    });
  }

  private show(result: CentreLookup): void {
    this.lookup.set(result);
    if (result.kind === 'ok') {
      this.title.setTitle(result.centre.name);
      this.copies.schedule();
    }
  }
}
