import type { SqlExecutor } from '../db/sql';

export type Role = 'Manager' | 'Employee' | 'Teacher';

/** The signed-in person, read from the database on each request. */
export interface SessionUser {
  id: number;
  fullName: string;
  email: string | null;
  phone: string | null;
  role: Role;
  /** Employee permissions (bit flags); managers have them all. */
  permissions: number;
  teacherId: number | null;
  showStudentPhones: boolean;
  /** For a manager: 0 an ordinary manager, 1 a master manager, 2 the owner (the first manager). */
  managerLevel: ManagerLevel;
}

export type ManagerLevel = 0 | 1 | 2;
export const managerLevelKeys = ['manager', 'master', 'owner'] as const;

/** Who did something: kept on payments, receipts and the audit trail. */
export interface Actor {
  userId: number;
  name: string;
}

/** Today and now, from the device. A seam so tests can fix the day. */
export interface Clock {
  /** Local date, 'YYYY-MM-DD'. */
  today(): string;
  /** ISO 8601 UTC moment. */
  now(): string;
}

export const deviceClock: Clock = {
  today: () => {
    const now = new Date();
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  },
  now: () => new Date().toISOString(),
};

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Who is signed in on this device (one window): the user's id and the stamp they signed in with. */
export interface SessionStore {
  read(): { userId: number; stamp: string } | null;
  write(session: { userId: number; stamp: string } | null): void;
}

/** Kept for the window only: closing it signs out; a reload does not. */
export function browserSessionStore(storage: Storage = sessionStorage): SessionStore {
  const key = 'educore.session';
  return {
    read: () => {
      try {
        const value = JSON.parse(storage.getItem(key) ?? 'null') as {
          userId?: unknown;
          stamp?: unknown;
        } | null;
        return typeof value?.userId === 'number' && typeof value.stamp === 'string'
          ? { userId: value.userId, stamp: value.stamp }
          : null;
      } catch {
        return null;
      }
    },
    write: (session) => {
      if (session) {
        storage.setItem(key, JSON.stringify(session));
      } else {
        storage.removeItem(key);
      }
    },
  };
}

export function memorySessionStore(): SessionStore {
  let current: { userId: number; stamp: string } | null = null;
  return {
    read: () => current,
    write: (session) => {
      current = session;
    },
  };
}

/** One request: its transaction, the signed-in person, the clock and the session. */
export class RequestContext {
  private readonly cache = new Map<string, unknown>();

  constructor(
    readonly db: SqlExecutor,
    readonly user: SessionUser | null,
    readonly clock: Clock,
    readonly session: SessionStore,
  ) {}

  get isManager(): boolean {
    return this.user?.role === 'Manager';
  }

  /** The signed-in person as an actor (the gates make sure someone is signed in). */
  get actor(): Actor {
    if (!this.user) {
      throw new Error('No one is signed in.');
    }
    return { userId: this.user.id, name: this.user.fullName };
  }

  /** Computes a value once per request (e.g. the feature states). */
  async once<T>(key: string, compute: () => Promise<T>): Promise<T> {
    if (!this.cache.has(key)) {
      this.cache.set(key, await compute());
    }
    return this.cache.get(key) as T;
  }

  forget(key: string): void {
    this.cache.delete(key);
  }

  /**
   * Adds an entry to the audit trail, in the request's transaction: kept with the change it
   * describes, or not at all.
   */
  async audit(
    action: string,
    entityType: string,
    entityRef: unknown,
    details?: unknown,
  ): Promise<void> {
    await this.db.run(
      `INSERT INTO audit_entries (actor_user_id, actor_name, action, entity_type, entity_ref, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        this.user?.id ?? null,
        this.user?.fullName ?? '',
        action,
        entityType,
        entityRef === null || entityRef === undefined ? null : String(entityRef),
        details === undefined || details === null ? null : JSON.stringify(details),
        this.clock.now(),
      ],
    );
  }
}
