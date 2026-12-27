import { Computer } from '../core/computer';

export interface TestComputer extends Computer {
  /** The file the note is kept in; free to read and to change, as on a real disk. */
  note: string | null;
}

/** A computer with an identity of its own that keeps one note. */
export function testComputer(note: string | null = null): TestComputer {
  const identity = crypto.getRandomValues(new Uint8Array(32));
  return {
    note,
    identity: () => Promise.resolve(identity),
    async kept() {
      return this.note === null ? [] : [{ note: this.note, identity }];
    },
    async keep(text) {
      this.note = text;
      return true;
    },
  };
}
