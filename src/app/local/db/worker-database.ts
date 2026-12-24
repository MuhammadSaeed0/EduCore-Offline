import { EngineDatabase } from './database';
import { EngineCall, SqlError } from './sql';

type Reply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; message: string; code: string | null };

/** The database in the browser: every call goes to the database worker and back. */
export class WorkerDatabase extends EngineDatabase {
  private nextId = 1;
  private readonly waiting = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();

  constructor(private readonly worker: Worker) {
    super();
    worker.addEventListener('message', ({ data }: MessageEvent<Reply>) => {
      const call = this.waiting.get(data.id);
      if (!call) {
        return;
      }
      this.waiting.delete(data.id);
      if (data.ok) {
        call.resolve(data.result);
      } else {
        call.reject(new SqlError(data.message, data.code));
      }
    });
    worker.addEventListener('error', (event) => {
      const error = new SqlError(event.message || 'The database worker failed.', 'worker_failed');
      for (const call of this.waiting.values()) {
        call.reject(error);
      }
      this.waiting.clear();
    });
  }

  protected send(call: EngineCall): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ id, call });
    });
  }
}
