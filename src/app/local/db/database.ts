import { Database, EngineCall, Row, RunResult, SqlError, SqlExecutor, SqlParams } from './sql';

/** Runs queued work one piece at a time, in the order it was queued. */
class Queue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/**
 * A database reached through engine calls (the worker in the browser, an in-memory engine in tests).
 * Every statement and transaction waits for the one before it, so a transaction never interleaves
 * with other statements.
 */
export abstract class EngineDatabase implements Database {
  private readonly queue = new Queue();
  private readonly direct: SqlExecutor = {
    all: <T = Row>(sql: string, params: SqlParams = []) =>
      this.send({ op: 'all', sql, params }) as Promise<T[]>,
    get: async <T = Row>(sql: string, params: SqlParams = []) =>
      ((await this.send({ op: 'all', sql, params })) as T[])[0],
    run: (sql: string, params: SqlParams = []) =>
      this.send({ op: 'run', sql, params }) as Promise<RunResult>,
    exec: async (sql: string) => {
      await this.send({ op: 'exec', sql });
    },
  };

  protected abstract send(call: EngineCall): Promise<unknown>;

  all<T = Row>(sql: string, params?: SqlParams): Promise<T[]> {
    return this.queue.run(() => this.direct.all<T>(sql, params));
  }

  get<T = Row>(sql: string, params?: SqlParams): Promise<T | undefined> {
    return this.queue.run(() => this.direct.get<T>(sql, params));
  }

  run(sql: string, params?: SqlParams): Promise<RunResult> {
    return this.queue.run(() => this.direct.run(sql, params));
  }

  exec(sql: string): Promise<void> {
    return this.queue.run(() => this.direct.exec(sql));
  }

  transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      await this.direct.exec('BEGIN IMMEDIATE');
      try {
        const result = await work(this.direct);
        await this.direct.exec('COMMIT');
        return result;
      } catch (error) {
        await this.direct.exec('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  }

  exportBytes(): Promise<Uint8Array> {
    return this.queue.run(() => this.send({ op: 'export' }) as Promise<Uint8Array>);
  }

  importBytes(bytes: Uint8Array, maxVersion: number): Promise<void> {
    return this.queue.run(async () => {
      await this.send({ op: 'import', bytes, maxVersion });
    });
  }
}

/** Turns whatever the engine threw into an {@link SqlError} with SQLite's code when it has one. */
export function toSqlError(error: unknown): SqlError {
  if (error instanceof SqlError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = /\b(SQLITE_[A-Z_]+)\b/.exec(message)?.[1] ?? null;
  return new SqlError(message, code);
}
