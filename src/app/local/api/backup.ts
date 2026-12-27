import { migrate, schemaVersion } from '../db/schema';
import { SqlError, type Database } from '../db/sql';
import { renumber } from '../copy/disk-copy';
import type { RequestContext } from './context';
import { ApiResponse, file, noContent, ok, problem, validationProblem } from './http';
import { Roles, Router } from './router';

/** A backup is due when the last one is older than this. */
const overdueDays = 7;
/** The largest file a restore reads. */
const maxRestoreBytes = 512 * 1024 * 1024;

/** Routes marked `noTransaction` get the database itself. */
function database(ctx: RequestContext): Database {
  return ctx.db as Database;
}

export interface BackupStatus {
  lastBackupAtUtc: string | null;
  lastBackupBy: string | null;
  overdue: boolean;
}

export async function backupStatus(ctx: RequestContext): Promise<BackupStatus> {
  const rows = await ctx.db.all<{ key: string; value: string | null }>(
    "SELECT key, value FROM app_meta WHERE key IN ('last_backup_at', 'last_backup_by')",
  );
  const value = (key: string) => rows.find((r) => r.key === key)?.value ?? null;
  const at = value('last_backup_at');
  const age = at ? Date.parse(ctx.clock.now()) - Date.parse(at) : Infinity;
  return {
    lastBackupAtUtc: at,
    lastBackupBy: value('last_backup_by'),
    overdue: age > overdueDays * 86_400_000,
  };
}

/**
 * The whole database as one SQLite file. The time and the manager are noted first, so a restored
 * copy knows when it was taken.
 */
async function download(ctx: RequestContext): Promise<ApiResponse> {
  const db = database(ctx);
  const now = ctx.clock.now();
  await db.transaction(async (tx) => {
    await tx.run(
      "INSERT INTO app_meta (key, value) VALUES ('last_backup_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [now],
    );
    await tx.run(
      "INSERT INTO app_meta (key, value) VALUES ('last_backup_by', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [ctx.actor.name],
    );
    await tx.run(
      `INSERT INTO audit_entries (actor_user_id, actor_name, action, entity_type, entity_ref, details, created_at)
       VALUES (?, ?, 'settings.data_exported', 'centre', NULL, NULL, ?)`,
      [ctx.actor.userId, ctx.actor.name, now],
    );
  });
  const bytes = await db.exportBytes();
  const day = ctx.clock.today();
  return file(
    new Blob([bytes as BlobPart], { type: 'application/vnd.sqlite3' }),
    `educore-backup-${day}.sqlite3`,
  );
}

async function bytesOf(body: unknown): Promise<Uint8Array | null> {
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  return null;
}

/**
 * Replaces everything on this device with a backup file. Before the first run anyone may restore
 * (moving to a new device); afterwards only a manager. Everyone is signed out afterwards: the
 * accounts are the backup's now.
 */
async function restore(ctx: RequestContext, body: unknown): Promise<ApiResponse> {
  const db = database(ctx);
  const setUp = !!(await db.get('SELECT 1 FROM centre'));
  if (setUp && !ctx.user) {
    return problem(401, 'Unauthorized.');
  }
  if (setUp && !ctx.isManager) {
    return problem(403, 'Forbidden.');
  }
  const bytes = await bytesOf(body);
  if (!bytes || bytes.length === 0) {
    return validationProblem({ file: ['required'] });
  }
  if (bytes.length > maxRestoreBytes) {
    return validationProblem({ file: ['too_large'] });
  }
  try {
    await db.importBytes(bytes, schemaVersion);
  } catch (error) {
    if (
      error instanceof SqlError &&
      (error.code === 'not_a_backup' || error.code === 'newer_schema')
    ) {
      return validationProblem({ file: [error.code] });
    }
    throw error;
  }
  await migrate(db);
  // Other data from now on: the copy on the computer from before the restore is set aside.
  await renumber(db);
  ctx.session.write(null);
  return noContent();
}

export function backupRoutes(router: Router): void {
  router.post('/api/export', { roles: Roles.manager, noTransaction: true }, download);
  router.get('/api/local/backup', { roles: Roles.manager }, async (ctx) =>
    ok(await backupStatus(ctx)),
  );
  router.post(
    '/api/local/restore',
    { anonymous: true, noTransaction: true },
    (ctx, _params, request) => restore(ctx, request.body),
  );
}
