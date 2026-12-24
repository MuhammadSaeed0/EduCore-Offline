import { Component, OnDestroy, OnInit, inject, output, signal } from '@angular/core';
import { License, LicenseService } from '../../core/license';

/** What the browser hands over when the app can be installed (not in every browser's types). */
interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/**
 * The very first screen: the activation code the seller sent with the purchase, checked on this
 * device. It also offers to install the app, so it opens from the desktop without the browser bar.
 */
@Component({
  selector: 'app-activation-page',
  template: `
    <div class="login-page plain">
      <form class="card login activation" (submit)="$event.preventDefault(); submit()" novalidate>
        <h1>تفعيل البرنامج</h1>
        <p class="muted">
          الصق كود التفعيل الذي وصلك مع الشراء. يتم التحقق منه على هذا الجهاز، من غير إنترنت.
        </p>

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

  readonly activated = output<License>();

  protected readonly code = signal('');
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly installable = signal(false);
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
    const license = await this.licenses.activate(this.code());
    this.busy.set(false);
    if (license) {
      this.error.set(null);
      this.activated.emit(license);
    } else {
      this.error.set('كود التفعيل غير صحيح. انسخه كاملًا كما وصلك وحاول مرة أخرى.');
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
