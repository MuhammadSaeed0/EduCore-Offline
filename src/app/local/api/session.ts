import type { SqlExecutor } from '../db/sql';
import type { ManagerLevel, Role, SessionStore, SessionUser } from './context';

interface UserRow {
  id: number;
  full_name: string;
  email: string | null;
  phone: string | null;
  role: Role;
  permissions: number;
  teacher_id: number | null;
  show_student_phones: number;
  is_active: number;
  security_stamp: string;
  manager_level: ManagerLevel;
}

/**
 * The person signed in on this window, or null. A session ends when the account is turned off or
 * its stamp changed (a new password), as the server's security stamp check.
 */
export async function readSessionUser(
  db: SqlExecutor,
  store: SessionStore,
): Promise<SessionUser | null> {
  const session = store.read();
  if (!session) {
    return null;
  }
  const row = await db.get<UserRow>(
    `SELECT id, full_name, email, phone, role, permissions, teacher_id, show_student_phones,
            is_active, security_stamp, manager_level
     FROM users WHERE id = ?`,
    [session.userId],
  );
  if (!row || row.is_active !== 1 || row.security_stamp !== session.stamp) {
    return null;
  }
  return toSessionUser(row);
}

export function toSessionUser(row: UserRow): SessionUser {
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    permissions: row.permissions,
    teacherId: row.teacher_id,
    showStudentPhones: row.show_student_phones === 1,
    managerLevel: row.role === 'Manager' ? row.manager_level : 0,
  };
}

export type { UserRow };
