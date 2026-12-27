import {
  HttpErrorResponse,
  HttpHeaders,
  HttpInterceptorFn,
  HttpRequest,
  HttpResponse,
} from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { from, map } from 'rxjs';
import { LocalBackend } from './api/backend';
import { browserSessionStore, deviceClock } from './api/context';
import { ApiResponse, problem } from './api/http';
import { buildRouter } from './api/routes';
import { migrate } from './db/schema';
import type { Database } from './db/sql';
import { patiently } from './db/patiently';
import { WorkerDatabase } from './db/worker-database';

/** Why the database could not open on this device. */
export type DatabaseFailure = 'unsupported' | 'busy' | 'newer_schema' | 'failed';

/**
 * The app's server, on this device: opens the database worker once and answers every `/api`
 * request through {@link LocalBackend}. Only one window of the app may hold the database.
 */
@Injectable({ providedIn: 'root' })
export class LocalApi {
  private backend: Promise<LocalBackend> | null = null;

  /** The open database; null until it opens. */
  database: Database | null = null;
  /** Counts the requests that may have changed the data, for the copy on the computer. */
  readonly changes = signal(0);

  /** Set when the database could not open; the app explains it instead of its pages. */
  readonly failure = signal<DatabaseFailure | null>(null);

  async handle(request: {
    method: string;
    path: string;
    query: URLSearchParams;
    body: unknown;
  }): Promise<ApiResponse> {
    this.backend ??= this.start();
    let backend: LocalBackend;
    try {
      backend = await this.backend;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const failure: DatabaseFailure =
        code === 'unsupported' || code === 'busy' || code === 'newer_schema' ? code : 'failed';
      this.failure.set(failure);
      return problem(503, 'The database could not open on this device.', {
        code: `database_${failure}`,
      });
    }
    const response = await backend.handle(request);
    if (request.method !== 'GET' && response.status < 400) {
      this.changes.update((n) => n + 1);
    }
    return response;
  }

  private async start(): Promise<LocalBackend> {
    if (typeof Worker === 'undefined') {
      throw Object.assign(new Error('No web workers.'), { code: 'unsupported' });
    }
    await holdDatabaseLock();
    const worker = new Worker(new URL('./db/db.worker', import.meta.url), { type: 'module' });
    const db = new WorkerDatabase(worker);
    try {
      await migrate(db);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      throw Object.assign(new Error('The database could not open.'), {
        code: typeof code === 'string' ? code : 'failed',
      });
    }
    // Ask the browser to keep the data even when the disk is nearly full.
    void navigator.storage?.persist?.().catch(() => false);
    this.database = db;
    return new LocalBackend(db, buildRouter(), deviceClock, browserSessionStore());
  }
}

/**
 * Takes the app's lock for as long as this window stays open, so a second window says the app is
 * already open instead of failing on the database file. Waits a little first: the window or page
 * before this one may be just closing.
 */
function holdDatabaseLock(): Promise<void> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) {
    return Promise.resolve();
  }
  return patiently(
    () => takeDatabaseLock(locks),
    () => true,
    { tries: 12, waitMs: 250 },
  );
}

function takeDatabaseLock(locks: LockManager): Promise<void> {
  return new Promise((resolve, reject) => {
    void locks.request('educore-database', { ifAvailable: true }, (lock) => {
      if (!lock) {
        reject(Object.assign(new Error('Open in another window.'), { code: 'busy' }));
        return undefined;
      }
      resolve();
      // Held until the window closes.
      return new Promise<void>(() => undefined);
    });
  });
}

/** Answers `/api` requests on this device instead of sending them anywhere. */
export const localApiInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith('/api/')) {
    return next(req);
  }
  const api = inject(LocalApi);
  const url = new URL(req.urlWithParams, 'http://local');
  return from(
    api.handle({ method: req.method, path: url.pathname, query: url.searchParams, body: req.body }),
  ).pipe(map((response) => toHttp(req, response)));
};

function toHttp(req: HttpRequest<unknown>, response: ApiResponse): HttpResponse<unknown> {
  const headers = new HttpHeaders(response.headers ?? {});
  if (response.status >= 400) {
    throw new HttpErrorResponse({
      status: response.status,
      statusText: String(response.status),
      error: response.body,
      headers,
      url: req.url,
    });
  }
  let body = response.body;
  if (req.responseType === 'blob' && body !== null && !(body instanceof Blob)) {
    body = new Blob([JSON.stringify(body)], { type: 'application/json' });
  } else if (req.responseType === 'text' && typeof body !== 'string' && body !== null) {
    body = JSON.stringify(body);
  }
  return new HttpResponse({ status: response.status, body, headers, url: req.url });
}
