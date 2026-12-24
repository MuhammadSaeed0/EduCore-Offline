import { SqlError, type EngineCall, type Row, type RunResult, type SqlParams } from './sql';

/**
 * The parts of SQLite's object API (oo1) the engine uses. Kept narrow so the browser worker and the
 * tests can hand in their own build.
 */
export interface Oo1Db {
  selectObjects(sql: string, bind?: unknown): Row[];
  exec(options: { sql: string; bind?: unknown }): unknown;
  exec(sql: string): unknown;
  changes(): number;
  close(): void;
  readonly pointer: unknown;
}

export interface Sqlite3Api {
  capi: {
    sqlite3_last_insert_rowid(db: Oo1Db): number | bigint;
    sqlite3_js_db_export(db: unknown): Uint8Array;
  };
}

/** Where the database file lives: how to open it and how to replace it with other bytes. */
export interface DbFile {
  open(): Oo1Db;
  /** Writes `bytes` as the database file. Called with the database closed. */
  replace(bytes: Uint8Array): Promise<void> | void;
  /** Opens `bytes` on their own (not the database file), to check them before a restore. */
  openCopy(bytes: Uint8Array): Promise<Oo1Db> | Oo1Db;
  /** Forgets the copy opened by {@link openCopy} (after it was closed). */
  dropCopy(): void;
}

/** What every database of this app holds in `app_meta`, so a restore takes only its own files. */
export const appMarker = 'educore-offline';

/** SQLite files start with these 16 bytes. */
const sqliteHeader = 'SQLite format 3\0';

/**
 * Runs calls against one open SQLite database, one at a time. Used inside the database worker
 * (the browser's private file storage) and directly by the tests (in memory).
 */
export class SqliteEngine {
  private db: Oo1Db;

  constructor(
    private readonly sqlite3: Sqlite3Api,
    private readonly file: DbFile,
  ) {
    this.db = file.open();
    this.configure();
  }

  async call(call: EngineCall): Promise<unknown> {
    switch (call.op) {
      case 'all':
        return this.all(call.sql, call.params);
      case 'run':
        return this.run(call.sql, call.params);
      case 'exec':
        this.db.exec(call.sql);
        return null;
      case 'export':
        return this.sqlite3.capi.sqlite3_js_db_export(this.db.pointer);
      case 'import':
        await this.check(call.bytes, call.maxVersion);
        this.db.close();
        try {
          await this.file.replace(call.bytes);
        } finally {
          this.db = this.file.open();
          this.configure();
        }
        return null;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Refuses bytes that are not a sound database of this app (`not_a_backup`), before the database
   * file is touched.
   */
  private async check(bytes: Uint8Array, maxVersion: number): Promise<void> {
    const header = String.fromCharCode(...bytes.subarray(0, 16));
    if (header !== sqliteHeader) {
      throw new SqlError('The file is not an SQLite database.', 'not_a_backup');
    }
    let copy: Oo1Db | null = null;
    try {
      copy = await this.file.openCopy(bytes);
      const integrity = copy.selectObjects('PRAGMA integrity_check')[0];
      const marker = copy.selectObjects("SELECT value FROM app_meta WHERE key = 'app'")[0];
      if (Object.values(integrity ?? {})[0] !== 'ok' || marker?.['value'] !== appMarker) {
        throw new SqlError('The file is not a backup of this app.', 'not_a_backup');
      }
      const version = Number(copy.selectObjects('PRAGMA user_version')[0]?.['user_version'] ?? 0);
      if (version > maxVersion) {
        throw new SqlError('A newer version of the app saved the file.', 'newer_schema');
      }
    } catch (error) {
      throw error instanceof SqlError
        ? error
        : new SqlError('The file is not a backup of this app.', 'not_a_backup');
    } finally {
      copy?.close();
      this.file.dropCopy();
    }
  }

  private all(sql: string, params: SqlParams): Row[] {
    return this.db.selectObjects(sql, params.length > 0 ? [...params] : undefined);
  }

  private run(sql: string, params: SqlParams): RunResult {
    this.db.exec({ sql, bind: params.length > 0 ? [...params] : undefined });
    return {
      changes: this.db.changes(),
      lastId: Number(this.sqlite3.capi.sqlite3_last_insert_rowid(this.db)),
    };
  }

  private configure(): void {
    this.db.exec('PRAGMA foreign_keys = ON;');
  }
}
