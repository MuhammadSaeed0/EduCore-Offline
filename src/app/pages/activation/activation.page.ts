import { Component, OnDestroy, OnInit, computed, inject, output, signal } from '@angular/core';
import { License, LicenseProblem, LicenseService } from '../../core/license';
import { DiskCopyService } from '../../local/copy/disk-copy.service';
import { DeviceNumberComponent } from '../../shared/device-number';
import { licenseProblemText } from '../../shared/license-text';

/** What the browser hands over when the app can be installed (not in every browser's types). */
interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/**
 * The very first screen, and the one the app falls back to when its code stops working here
 * (another device, past its last day). It shows this device's number for the seller, takes the
 * code they send, and checks it on this device. On the website, where only a click can open the
 * folder that remembers the activation, it offers to choose that folder again. It also offers to
 * install the app, so it opens from the desktop without the browser bar.
 */
@Component({
  selector: 'app-activation-page',
  imports: [DeviceNumberComponent],
  template: `
    <div class="login-page plain">
      <form class="card login activation" (submit)="$event.preventDefault(); submit()" novalidate>
        <h1>تفعيل البرنامج</h1>
        @if (savedProblem(); as problem) {
          <p class="status error" role="alert" data-license-problem [attr.data-kind]="problem.kind">
            {{ text(problem) }}
          </p>
        }
        @if (copies.copies().length > 0) {
          <p class="status success" role="status" data-copy-safe>
            بيانات السنتر محفوظة على هذا الكمبيوتر، ويمكنك استرجاعها بعد التفعيل. أرسل الرقم الظاهر
            هنا إلى البائع ليرسل لك الكود.
          </p>
        }
        <p class="muted">
          لكل جهاز كود تفعيل خاص به: أرسل رقم هذا الجهاز إلى البائع، ثم الصق هنا الكود الذي يرسله
          لك. يتم التحقق منه على هذا الجهاز، من غير إنترنت.
        </p>

        <app-device-number />

        <label for="activation-code">كود التفعيل</label>
        <textarea
          id="activation-code"
          rows="4"
          dir="ltr"
          spellcheck="false"
          autocomplete="off"
          [value]="code()"
          (input)="code.set($any($event.target).value)"
        ></textarea>
        @if (error(); as message) {
          <p class="field-error" role="alert">{{ message }}</p>
        }

        <button type="submit" [disabled]="busy()">تفعيل</button>

        @if (canFind()) {
          <section aria-labelledby="find-activation-title">
            <h2 id="find-activation-title">استخدمت البرنامج على هذا الكمبيوتر من قبل؟</h2>
            <p class="muted">
              إذا كنت اخترت فولدر للحفظ التلقائي، فاختره مرة أخرى ليرجع التفعيل والبيانات من غير كود
              جديد.
            </p>
            @if (findError(); as message) {
              <p class="status error" role="alert" data-find-error>{{ message }}</p>
            }
            <button
              type="button"
              class="secondary"
              data-find-activation
              [disabled]="busy()"
              (click)="find()"
            >
              اختيار فولدر الحفظ
            </button>
          </section>
        }

        @if (installable()) {
          <button type="button" class="secondary install" (click)="install()">
            تثبيت البرنامج على هذا الجهاز
          </button>
        }
      </form>
    </div>
  `,
})
export class ActivationPage implements OnInit, OnDestroy {
  private readonly licenses = inject(LicenseService);
  protected readonly copies = inject(DiskCopyService);

  readonly activated = output<License>();

  protected readonly code = signal('');
  /** Why the code saved here stopped working; cleared once another code is tried. */
  protected readonly savedProblem = signal<LicenseProblem | null>(this.licenses.problem());
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  /** The launcher needs no asking: what it remembers was looked up before this screen opened. */
  protected readonly canFind = computed(
    () => ['choose', 'ask'].includes(this.copies.state()) || this.copies.kind() === 'folder',
  );
  protected readonly findError = signal<string | null>(null);
  protected readonly installable = signal(false);
  protected readonly text = licenseProblemText;
  private prompt: InstallPrompt | null = null;

  private readonly onPrompt = (event: Event) => {
    event.preventDefault();
    this.prompt = event as InstallPrompt;
    this.installable.set(true);
  };

  ngOnInit(): void {
    window.addEventListener('beforeinstallprompt', this.onPrompt);
  }

  ngOnDestroy(): void {
    window.removeEventListener('beforeinstallprompt', this.onPrompt);
  }

  protected async submit(): Promise<void> {
    if (!this.code().trim()) {
      this.error.set('الصق كود التفعيل.');
      return;
    }
    this.busy.set(true);
    const result = await this.licenses.activate(this.code());
    this.busy.set(false);
    if (result.ok) {
      this.error.set(null);
      this.activated.emit(result.license);
    } else {
      this.savedProblem.set(null);
      this.error.set(licenseProblemText(result.problem));
    }
  }

  /** Looks for the activation in the folder the copies were kept in before the browser was cleared. */
  protected async find(): Promise<void> {
    this.findError.set(null);
    this.busy.set(true);
    try {
      if (!(await this.copies.choose())) {
        return;
      }
      const license = await this.licenses.load();
      if (license) {
        this.activated.emit(license);
        return;
      }
      this.savedProblem.set(this.licenses.problem());
      if (!this.licenses.problem()) {
        this.findError.set(
          'لا يوجد في هذا الفولدر تفعيل لهذا الكمبيوتر. اختر فولدر آخر، أو اطلب من البائع كودًا للرقم الظاهر هنا.',
        );
      }
    } catch {
      this.findError.set('تعذر فتح هذا الفولدر. اختر فولدر آخر.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async install(): Promise<void> {
    const prompt = this.prompt;
    if (!prompt) {
      return;
    }
    await prompt.prompt();
    await prompt.userChoice;
    this.prompt = null;
    this.installable.set(false);
  }
}
