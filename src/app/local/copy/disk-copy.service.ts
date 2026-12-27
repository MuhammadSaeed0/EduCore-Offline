import { DOCUMENT, DestroyRef, Injectable, effect, inject, signal, untracked } from '@angular/core';
import { LocalApi } from '../local-api';
import { CopyFile, CopyPlace, mainCopy, saveCopy } from './disk-copy';
import { COPY_PLACES, ChosenFolder } from './places';

/**
 * 'starting': still looking. 'none': this browser can only download backups. 'choose': no folder
 * chosen yet. 'ask': the browser wants the person's leave to save there again. 'on': saving.
 */
export type CopyState = 'starting' | 'none' | 'choose' | 'ask' | 'on';

/** Changes made close together are saved once. */
const settleMs = 1500;
const retryMs = 30_000;

/**
 * Keeps the copy of the data on the computer up to date: after every change, once at each start,
 * and again until it succeeds when a save fails. With the Windows launcher it needs nothing from
 * anyone; on the website the manager chooses a folder once.
 */
@Injectable({ providedIn: 'root' })
export class DiskCopyService {
  private readonly api = inject(LocalApi);
  private readonly places = inject(COPY_PLACES);
  private readonly doc = inject(DOCUMENT);

  readonly state = signal<CopyState>('starting');
  readonly kind = signal<CopyPlace['kind'] | null>(null);
  readonly folderName = signal<string | null>(null);
  /** When the copy last matched the data (ISO 8601 UTC); null before the first save here. */
  readonly savedAt = signal<string | null>(null);
  /** The last save failed; it is tried again by itself. */
  readonly failed = signal(false);
  /** The copies found, newest first: what a restore may bring back. */
  readonly copies = signal<CopyFile[]>([]);

  private place: CopyPlace | null = null;
  private folder: ChosenFolder | null = null;
  private started: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private dirty = false;

  constructor() {
    effect(() => {
      if (this.api.changes() > 0) {
        untracked(() => this.schedule(settleMs));
      }
    });
    // Leaving the page is a good moment to save what still waits, though it may not finish.
    const onHide = () => {
      if (this.doc.visibilityState === 'hidden' && this.dirty) {
        void this.save();
      }
    };
    this.doc.addEventListener('visibilitychange', onHide);
    inject(DestroyRef).onDestroy(() => {
      this.doc.removeEventListener('visibilitychange', onHide);
      clearTimeout(this.timer ?? undefined);
    });
  }

  /** Finds where the copies are kept, once. */
  start(): Promise<void> {
    this.started ??= this.find();
    return this.started;
  }

  private async find(): Promise<void> {
    const launcher = await this.places.launcher().catch(() => null);
    if (launcher) {
      return this.use(launcher);
    }
    if (!this.places.canChoose) {
      this.state.set('none');
      return;
    }
    const folder = await this.places.chosen().catch(() => null);
    if (!folder) {
      this.state.set('choose');
      return;
    }
    this.folder = folder;
    this.folderName.set(folder.name);
    if (await folder.allowed().catch(() => false)) {
      return this.use(folder.place);
    }
    this.state.set('ask');
  }

  /** Lets the person choose the folder; false when they changed their mind. Only from a click. */
  async choose(): Promise<boolean> {
    const folder = await this.places.choose();
    if (folder) {
      this.folder = folder;
      this.folderName.set(folder.name);
      await this.use(folder.place);
    }
    return folder !== null;
  }

  /** Asks the browser to save in the chosen folder again. Only from a click. */
  async allow(): Promise<void> {
    if (this.folder && (await this.folder.allow())) {
      await this.use(this.folder.place);
    }
  }

  private async use(place: CopyPlace): Promise<void> {
    this.place = place;
    this.kind.set(place.kind);
    this.state.set('on');
    await this.refresh();
    // Whatever changed before the place was known, and the very first copy.
    this.schedule(0);
  }

  private async refresh(): Promise<void> {
    const files = await this.place!.list().catch(() => []);
    this.copies.set(
      files
        .filter((file) => file.size > 0)
        .sort((a, b) =>
          a.name === mainCopy ? -1 : b.name === mainCopy ? 1 : b.modified.localeCompare(a.modified),
        ),
    );
  }

  read(name: string): Promise<Uint8Array | null> {
    return this.place!.read(name);
  }

  /** Saves soon. Also called once the centre has opened, so each start brings the copy up to date. */
  schedule(delay = 0): void {
    this.dirty = true;
    clearTimeout(this.timer ?? undefined);
    this.timer = setTimeout(() => void this.save(), delay);
  }

  /** Saves now, after any save already going on. */
  async save(): Promise<void> {
    while (this.running) {
      await this.running;
    }
    if (!this.dirty || !this.place || !this.api.database) {
      return;
    }
    this.running = this.saveOnce().finally(() => (this.running = null));
    await this.running;
  }

  private async saveOnce(): Promise<void> {
    this.dirty = false;
    try {
      const now = new Date();
      if ((await saveCopy(this.api.database!, this.place!, now)) !== 'empty') {
        this.savedAt.set(now.toISOString());
        await this.refresh();
      }
      this.failed.set(false);
    } catch (error) {
      console.error('The copy on the computer was not saved', error);
      if (this.folder && !(await this.folder.allowed().catch(() => false))) {
        // Leave to save there was taken back meanwhile.
        this.dirty = true;
        this.place = null;
        this.failed.set(false);
        this.state.set('ask');
        return;
      }
      this.failed.set(true);
      this.schedule(retryMs);
    }
  }
}
