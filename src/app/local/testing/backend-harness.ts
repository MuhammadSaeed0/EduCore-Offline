import { LocalBackend } from '../api/backend';
import { Clock, memorySessionStore } from '../api/context';
import type { ApiResponse } from '../api/http';
import { buildRouter } from '../api/routes';
import { memoryDatabase } from './memory-database';

/** For tests: the local API over an in-memory database, with a clock the test sets. */
export async function backendHarness() {
  const db = await memoryDatabase();
  const session = memorySessionStore();
  const time = { today: '2026-12-24', now: '2026-12-24T10:00:00.000Z' };
  const clock: Clock = { today: () => time.today, now: () => time.now };
  const backend = new LocalBackend(db, buildRouter(), clock, session);

  const call = (method: string, url: string, body: unknown = null): Promise<ApiResponse> => {
    const parsed = new URL(url, 'http://local');
    return backend.handle({ method, path: parsed.pathname, query: parsed.searchParams, body });
  };

  const manager = { fullName: 'مدير السنتر', email: 'manager@example.com', password: 'secret123' };

  return {
    db,
    session,
    time,
    backend,
    call,
    get: (url: string) => call('GET', url),
    post: (url: string, body: unknown = null) => call('POST', url, body),
    put: (url: string, body: unknown = null) => call('PUT', url, body),
    del: (url: string) => call('DELETE', url),
    manager,
    /** Runs the first-run setup; the manager stays signed in. */
    async setUp(centreName = 'سنتر النور'): Promise<ApiResponse> {
      return call('POST', '/api/local/setup', { centreName, ...manager });
    },
  };
}

export type BackendHarness = Awaited<ReturnType<typeof backendHarness>>;
