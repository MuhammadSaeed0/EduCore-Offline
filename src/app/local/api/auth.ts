import { provisionCatalog } from './catalog';
import {
  checkProfile,
  findForLogin,
  insertAccount,
  maxLoginLength,
  maxPasswordLength,
  passwordErrors,
  setPassword,
} from './accounts';
import { keepingChanges } from './backend';
import { managerLevelKeys, type RequestContext, type SessionUser } from './context';
import { ApiResponse, created, noContent, ok, problem, validationProblem } from './http';
import { verifyPassword } from './passwords';
import { everything, permissionKeys } from './permissions';
import { Router } from './router';
import { toSessionUser } from './session';

/** After this many wrong passwords in a row, the account waits {@link lockoutMinutes}. */
const maxFailedLogins = 5;
const lockoutMinutes = 15;
const centreNameMaxLength = 150;

export interface CurrentUserResponse {
  id: number;
  fullName: string;
  email: string | null;
  phone: string | null;
  roles: string[];
  isPlatformAdmin: boolean;
  permissions: string[];
  managerLevel: 'owner' | 'master' | 'manager' | null;
}

export function currentUser(user: SessionUser): CurrentUserResponse {
  const mask =
    user.role === 'Manager' ? everything : user.role === 'Teacher' ? 0 : user.permissions;
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    phone: user.phone,
    roles: [user.role],
    isPlatformAdmin: false,
    permissions: permissionKeys(mask),
    managerLevel: user.role === 'Manager' ? managerLevelKeys[user.managerLevel] : null,
  };
}

const invalidCredentials = (): ApiResponse =>
  problem(401, 'Invalid sign-in details.', { code: 'invalid_credentials' });

async function login(ctx: RequestContext, body: unknown): Promise<ApiResponse> {
  const input = (body ?? {}) as { login?: unknown; password?: unknown };
  const loginText = typeof input.login === 'string' ? input.login.trim() : '';
  const password = typeof input.password === 'string' ? input.password : '';
  if (
    !loginText ||
    loginText.length > maxLoginLength ||
    !password ||
    password.length > maxPasswordLength
  ) {
    return invalidCredentials();
  }
  const user = await findForLogin(ctx.db, loginText);
  if (!user) {
    return invalidCredentials();
  }
  const now = ctx.clock.now();
  if (user.locked_until && user.locked_until > now) {
    return invalidCredentials();
  }
  if (!(await verifyPassword(password, user.password_hash))) {
    const failed = user.failed_logins + 1;
    const lock = failed >= maxFailedLogins;
    await ctx.db.run('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', [
      lock ? 0 : failed,
      lock ? new Date(Date.parse(now) + lockoutMinutes * 60_000).toISOString() : null,
      user.id,
    ]);
    // Wrong password, locked out and turned off all look the same to the caller.
    return keepingChanges(invalidCredentials());
  }
  if (user.is_active !== 1) {
    return invalidCredentials();
  }
  await ctx.db.run('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', [
    user.id,
  ]);
  ctx.session.write({ userId: user.id, stamp: user.security_stamp });
  return ok(currentUser(toSessionUser(user)));
}

async function changePassword(ctx: RequestContext, body: unknown): Promise<ApiResponse> {
  const input = (body ?? {}) as { currentPassword?: unknown; newPassword?: unknown };
  const current = typeof input.currentPassword === 'string' ? input.currentPassword : '';
  const next = typeof input.newPassword === 'string' ? input.newPassword : '';
  const user = ctx.user!;
  const errors: Record<string, string[]> = {};
  if (!current || current.length > maxPasswordLength) {
    errors['currentPassword'] = [current ? 'wrong_password' : 'required'];
  }
  if (!next) {
    errors['newPassword'] = ['required'];
  } else if (next.length > maxPasswordLength) {
    errors['newPassword'] = ['too_long'];
  }
  if (Object.keys(errors).length === 0) {
    const row = await ctx.db.get<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = ?',
      [user.id],
    );
    if (!row || !(await verifyPassword(current, row.password_hash))) {
      errors['currentPassword'] = ['wrong_password'];
    } else if (passwordErrors(next).length > 0) {
      errors['newPassword'] = ['weak_password'];
    } else {
      const stamp = await setPassword(ctx.db, user.id, next);
      ctx.session.write({ userId: user.id, stamp });
      await ctx.audit('settings.password_changed', 'user', user.id, { fullName: user.fullName });
      return noContent();
    }
  }
  return validationProblem(errors);
}

/**
 * First run on this device: names the centre and makes its manager account, then signs the
 * manager in. Refused once a centre exists (409 `already_set_up`).
 */
async function firstRun(ctx: RequestContext, body: unknown): Promise<ApiResponse> {
  const input = (body ?? {}) as {
    centreName?: unknown;
    fullName?: unknown;
    email?: unknown;
    phone?: unknown;
    password?: unknown;
  };
  if (await ctx.db.get('SELECT 1 FROM centre')) {
    return validationProblem({ centre: ['already_set_up'] }, 409);
  }
  const errors: Record<string, string[]> = {};
  const centreName = typeof input.centreName === 'string' ? input.centreName.trim() : '';
  if (!centreName) {
    errors['centreName'] = ['required'];
  } else if (centreName.length > centreNameMaxLength) {
    errors['centreName'] = ['too_long'];
  }
  const profile = await checkProfile(ctx.db, input.fullName, input.email, input.phone, null);
  if (profile.errors.length > 0) {
    errors['account'] = profile.errors;
  }
  const password = typeof input.password === 'string' ? input.password : '';
  if (passwordErrors(password).length > 0 || password.length > maxPasswordLength) {
    errors['password'] = ['weak_password'];
  }
  if (Object.keys(errors).length > 0) {
    return validationProblem(errors);
  }
  const now = ctx.clock.now();
  await ctx.db.run('INSERT INTO centre (id, name, created_at) VALUES (1, ?, ?)', [centreName, now]);
  await ctx.db.run('INSERT INTO branding (id, created_at) VALUES (1, ?)', [now]);
  await provisionCatalog(ctx.db, now);
  const id = await insertAccount(ctx.db, {
    profile,
    password,
    role: 'Manager',
    permissions: everything,
    now,
  });
  const row = await ctx.db.get<{ security_stamp: string }>(
    'SELECT security_stamp FROM users WHERE id = ?',
    [id],
  );
  ctx.session.write({ userId: id, stamp: row!.security_stamp });
  return created(
    currentUser({
      id,
      fullName: profile.fullName,
      email: profile.email,
      phone: profile.phone,
      role: 'Manager',
      permissions: everything,
      teacherId: null,
      showStudentPhones: false,
      managerLevel: 2,
    }),
  );
}

export function authRoutes(router: Router): void {
  router.get('/api/auth/session', { anonymous: true }, async (ctx) =>
    ok({ authenticated: !!ctx.user, user: ctx.user ? currentUser(ctx.user) : null }),
  );
  router.post('/api/auth/login', { anonymous: true }, (ctx, _params, request) =>
    login(ctx, request.body),
  );
  router.post('/api/auth/logout', { anonymous: true }, async (ctx) => {
    ctx.session.write(null);
    return noContent();
  });
  router.post(
    '/api/auth/password',
    { roles: ['Manager', 'Employee', 'Teacher'] },
    (ctx, _params, request) => changePassword(ctx, request.body),
  );
  router.get('/api/auth/me', { roles: ['Manager', 'Employee', 'Teacher'] }, async (ctx) =>
    ok(currentUser(ctx.user!)),
  );
  router.post('/api/local/setup', { anonymous: true }, (ctx, _params, request) =>
    firstRun(ctx, request.body),
  );
}
