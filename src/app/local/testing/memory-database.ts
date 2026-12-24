import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { EngineDatabase, toSqlError } from '../db/database';
import { DbFile, Oo1Db, SqliteEngine, Sqlite3Api } from '../db/engine';
import { migrate } from '../db/schema';
import type { EngineCall } from '../db/sql';

/**
 * For tests only: the same engine as the browser's database worker, in memory (SQLite's in-memory
 * file system) and on the test's own thread. Each database gets its own file.
 */

interface Sqlite3Memory extends Sqlite3Api {
  oo1: { DB: new (name: string, flags: string) => Oo1Db };
  capi: Sqlite3Api['capi'] & {
    sqlite3_js_posix_create_file(name: string, data: Uint8Array): void;
  };
}

let loaded: Promise<Sqlite3Memory> | null = null;
let files = 0;

function load(): Promise<Sqlite3Memory> {
  loaded ??= (async () => {
    // Read from disk: the tests run in Node, which cannot fetch the module's file URL.
    const fsName = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsName)) as {
      readFileSync(path: string): Uint8Array;
    };
    const wasmBinary = fs.readFileSync('node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm');
    const init = sqlite3InitModule as unknown as (options: object) => Promise<Sqlite3Memory>;
    return init({ wasmBinary, print: () => undefined, printErr: () => undefined });
  })();
  return loaded;
}

export class MemoryDatabase extends EngineDatabase {
  constructor(private readonly engine: SqliteEngine) {
    super();
  }

  protected async send(call: EngineCall): Promise<unknown> {
    try {
      return await this.engine.call(call);
    } catch (error) {
      throw toSqlError(error);
    }
  }
}

/** A new, empty database with the current schema (unless `empty`). */
export async function memoryDatabase(options: { empty?: boolean } = {}): Promise<MemoryDatabase> {
  const sqlite3 = await load();
  const id = ++files;
  const name = `/memory-${id}.sqlite3`;
  const copy = `/memory-${id}-check.sqlite3`;
  const file: DbFile = {
    open: () => new sqlite3.oo1.DB(name, 'c'),
    replace: (bytes) => sqlite3.capi.sqlite3_js_posix_create_file(name, bytes),
    openCopy: (bytes) => {
      sqlite3.capi.sqlite3_js_posix_create_file(copy, bytes);
      return new sqlite3.oo1.DB(copy, 'c');
    },
    dropCopy: () => undefined,
  };
  const db = new MemoryDatabase(new SqliteEngine(sqlite3, file));
  if (!options.empty) {
    await migrate(db);
  }
  return db;
}
