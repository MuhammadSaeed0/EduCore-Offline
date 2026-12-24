/// <reference lib="webworker" />

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { toSqlError } from './database';
import { DbFile, Oo1Db, SqliteEngine, Sqlite3Api } from './engine';
import type { EngineCall } from './sql';

/**
 * The database worker: keeps the centre's SQLite file in the browser's private storage (OPFS,
 * through SQLite's "SAH pool", which needs no special server headers) and runs one call at a time.
 */

const databaseFile = '/educore.sqlite3';
const checkFile = '/restore-check.sqlite3';

interface SahPool {
  OpfsSAHPoolDb: new (name: string) => Oo1Db;
  importDb(name: string, bytes: Uint8Array): Promise<number>;
  unlink(name: string): boolean;
}

interface Sqlite3Worker extends Sqlite3Api {
  installOpfsSAHPoolVfs(options: { name: string; initialCapacity: number }): Promise<SahPool>;
}

type Init = (options: object) => Promise<Sqlite3Worker>;

/** Why the database could not open: the browser lacks the storage, or another window holds it. */
export type OpenFailure = 'unsupported' | 'busy';

async function start(): Promise<SqliteEngine> {
  const sqlite3 = await (sqlite3InitModule as unknown as Init)({
    locateFile: (name: string) => new URL(name, self.location.href).href,
    print: () => undefined,
    printErr: () => undefined,
  });
  if (typeof navigator.storage?.getDirectory !== 'function') {
    throw failure('unsupported');
  }
  let pool: SahPool;
  try {
    pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'educore', initialCapacity: 6 });
  } catch (error) {
    // The pool's files are held by another window of the app (each file opens in one place only).
    const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
    throw failure(
      /NoModificationAllowed|InvalidState|access handle/i.test(message) ? 'busy' : 'unsupported',
    );
  }
  const file: DbFile = {
    open: () => new pool.OpfsSAHPoolDb(databaseFile),
    replace: async (bytes) => {
      await pool.importDb(databaseFile, bytes);
    },
    openCopy: async (bytes) => {
      await pool.importDb(checkFile, bytes);
      return new pool.OpfsSAHPoolDb(checkFile);
    },
    dropCopy: () => {
      pool.unlink(checkFile);
    },
  };
  return new SqliteEngine(sqlite3, file);
}

function failure(code: OpenFailure): Error {
  return Object.assign(new Error(`database_${code}`), { code });
}

const engine = start();

addEventListener('message', async ({ data }: MessageEvent<{ id: number; call: EngineCall }>) => {
  try {
    const result = await (await engine).call(data.call);
    postMessage({ id: data.id, ok: true, result });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const sql = toSqlError(error);
    postMessage({
      id: data.id,
      ok: false,
      message: sql.message,
      code: typeof code === 'string' ? code : sql.code,
    });
  }
});
