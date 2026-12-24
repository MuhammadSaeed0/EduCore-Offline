import type { SqlExecutor } from '../db/sql';
import type { Role } from './context';
import { hashPassword, isStrongPassword, randomToken } from './passwords';
import { isEmail, normalizeEmail, normalizePhone } from './phones';
import type { UserRow } from './session';

export const fullNameMaxLength = 150;
export const maxLoginLength = 256;
export const maxPasswordLength = 128;

const userColumns = `id, full_name, email, phone, role, permissions, teacher_id, show_student_phones,
  is_active, security_stamp, manager_level`;

/** The account a sign-in box value names (an e-mail or a phone), active or not. */
export async function findForLogin(
  db: SqlExecutor,
  login: string,
): Promise<
  | (UserRow & { password_hash: string; failed_logins: number; locked_until: string | null })
  | undefined
> {
  const value = login.trim();
  if (!value) {
    return undefined;
  }
  const select = `SELECT ${userColumns}, password_hash, failed_logins, locked_until FROM users`;
  if (isEmail(value)) {
    return db.get(`${select} WHERE normalized_email = ?`, [normalizeEmail(value)]);
  }
  const phone = normalizePhone(value);
  return phone ? db.get(`${select} WHERE phone = ?`, [phone]) : undefined;
}

export interface Profile {
  fullName: string;
  email: string | null;
  phone: string | null;
  errors: string[];
}

/** A plain e-mail: something@domain.tld, no spaces (as .NET MailAddress accepts in practice). */
function isValidEmail(email: string): boolean {
  return /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]+$/.test(email);
}

/**
 * Tidies and checks an account's details, as the server's UserAccountService: codes such as
 * `invalid_full_name`, `email_or_phone_required`, `invalid_phone`, `invalid_email`,
 * `duplicate_email`, `duplicate_phone`. `exceptId` is the account being edited.
 */
export async function checkProfile(
  db: SqlExecutor,
  newName: unknown,
  newEmail: unknown,
  newPhone: unknown,
  exceptId: number | null,
): Promise<Profile> {
  const nameText = typeof newName === 'string' ? newName.trim() : '';
  const emailText = typeof newEmail === 'string' && newEmail.trim() ? newEmail.trim() : null;
  const phoneText = typeof newPhone === 'string' && newPhone.trim() ? newPhone : null;
  const phone = phoneText ? normalizePhone(phoneText) : null;
  const errors: string[] = [];
  if (nameText.length === 0 || nameText.length > fullNameMaxLength) {
    errors.push('invalid_full_name');
  }
  if (emailText === null && phone === null) {
    errors.push(phoneText ? 'invalid_phone' : 'email_or_phone_required');
  }
  if (phoneText && phone === null) {
    errors.push('invalid_phone');
  }
  if (emailText !== null && !isValidEmail(emailText)) {
    errors.push('invalid_email');
  }
  if (errors.length > 0) {
    return { fullName: nameText, email: emailText, phone, errors: [...new Set(errors)] };
  }
  if (emailText) {
    const owner = await findForLogin(db, emailText);
    if (owner && owner.id !== exceptId) {
      errors.push('duplicate_email');
    }
  }
  if (phone) {
    const owner = await findForLogin(db, phone);
    if (owner && owner.id !== exceptId) {
      errors.push('duplicate_phone');
    }
  }
  return { fullName: nameText, email: emailText, phone, errors };
}

/** Password codes as ASP.NET Identity names them, for the server's error mapping. */
export function passwordErrors(password: unknown): string[] {
  const text = typeof password === 'string' ? password : '';
  const errors: string[] = [];
  if (text.length < 8) {
    errors.push('PasswordTooShort');
  }
  if (!/\d/.test(text)) {
    errors.push('PasswordRequiresDigit');
  }
  return isStrongPassword(text) ? [] : errors;
}

export interface NewAccount {
  profile: Profile;
  password: string;
  role: Role;
  permissions: number;
  teacherId?: number | null;
  showStudentPhones?: boolean;
  now: string;
}

/**
 * Adds an account whose details were checked; returns its id. The first manager becomes the
 * owner: only they make master managers, and nobody can change their account.
 */
export async function insertAccount(db: SqlExecutor, account: NewAccount): Promise<number> {
  const owner =
    account.role === 'Manager' &&
    !(await db.get('SELECT 1 AS found FROM users WHERE manager_level = 2'));
  const result = await db.run(
    `INSERT INTO users (full_name, email, normalized_email, phone, role, password_hash, permissions,
       teacher_id, show_student_phones, is_active, security_stamp, created_at, manager_level)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [
      account.profile.fullName,
      account.profile.email,
      account.profile.email ? normalizeEmail(account.profile.email) : null,
      account.profile.phone,
      account.role,
      await hashPassword(account.password),
      account.permissions,
      account.teacherId ?? null,
      account.showStudentPhones ? 1 : 0,
      randomToken(),
      account.now,
      owner ? 2 : 0,
    ],
  );
  return result.lastId;
}

/** Sets a new password; the new stamp ends the account's other sessions. Returns the stamp. */
export async function setPassword(
  db: SqlExecutor,
  userId: number,
  password: string,
): Promise<string> {
  const stamp = randomToken();
  await db.run(
    'UPDATE users SET password_hash = ?, security_stamp = ?, failed_logins = 0, locked_until = NULL WHERE id = ?',
    [await hashPassword(password), stamp, userId],
  );
  return stamp;
}
