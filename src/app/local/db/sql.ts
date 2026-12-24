/** A value SQLite stores: text, a number, nothing, or bytes. */
export type SqlValue = string | number | null | Uint8Array;

/** Positional parameters for the `?` marks of a statement. */
export type SqlParams = readonly SqlValue[];

export type Row = Record<string, SqlValue>;

export interface RunResult {
  /** Rows the statement changed. */
  changes: number;
  /** The id of the last row inserted on this connection. */
  lastId: number;
}

/** Runs statements: the whole database, or one open transaction. */
export interface SqlExecutor {
  all<T = Row>(sql: string, params?: SqlParams): Promise<T[]>;
  get<T = Row>(sql: string, params?: SqlParams): Promise<T | undefined>;
  run(sql: string, params?: SqlParams): Promise<RunResult>;
  /** Runs one or more statements with no parameters (e.g. a schema step). */
  exec(sql: string): Promise<void>;
}

/** The centre's database file. One request at a time: each runs in its own transaction. */
export interface Database extends SqlExecutor {
  /** Runs `work` in one transaction: every change it makes is kept, or none. */
  transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  /** The whole database as an SQLite file. */
  exportBytes(): Promise<Uint8Array>;
  /**
   * Replaces the whole database with an SQLite file. Refused (`not_a_backup`) unless it is a sound
   * database of this app, or (`newer_schema`) when a newer build saved it.
   */
  importBytes(bytes: Uint8Array, maxVersion: number): Promise<void>;
}

/** One call to the engine, as sent to the database worker. */
export type EngineCall =
  | { op: 'all'; sql: string; params: SqlParams }
  | { op: 'run'; sql: string; params: SqlParams }
  | { op: 'exec'; sql: string }
  | { op: 'export' }
  | { op: 'import'; bytes: Uint8Array; maxVersion: number };

/** Raised by the engine; `code` is SQLite's result code name when known (e.g. SQLITE_CONSTRAINT_UNIQUE). */
export class SqlError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'SqlError';
  }
}

/** Whether the error is a broken UNIQUE constraint (two rows with the same key). */
export function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof SqlError &&
    (error.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
      error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
      /UNIQUE constraint failed/.test(error.message))
  );
}
