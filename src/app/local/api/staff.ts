import type { SqlExecutor } from '../db/sql';
import { checkProfile, insertAccount, passwordErrors, setPassword } from './accounts';
import type { ManagerLevel, RequestContext } from './context';
import { managerLevelKeys } from './context';
import { bodyOf, requiredText } from './input';
import { randomToken } from './passwords';
import { normalizeEmail } from './phones';
import { everything, frontDesk, permissionFromKey, permissionKeys } from './permissions';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/**
 * Staff accounts, job titles and teachers' own accounts, as the server's StaffService,
 * StaffTitleService and TeacherAccountService.
 *
 * Who may change whom: every manager runs the employees; only a master manager adds or changes
 * managers; only the owner (the first manager) makes a manager a master or takes it back, and
 * changes other masters; nobody changes the owner. A manager never changes their own account
 * here. Changes that should end a person's sessions (role, deactivation, new password) change
 * the security stamp.
 */

const titleNameMaxLength = 60;
const centreRoles = ['Manager', 'Employee'] as const;
type CentreRole = (typeof centreRoles)[number];

const isMaster = (level: ManagerLevel) => level === 1 || level === 2;

/** Maps account check codes to a field and an API code, as the server's AccountErrors. */
function accountError(code: string): [string, string] {
  switch (code) {
    case 'invalid_full_name':
      return ['fullName', ErrorCodes.required];
    case 'email_or_phone_required':
      return ['email', ErrorCodes.required];
    case 'invalid_email':
      return ['email', ErrorCodes.invalidEmail];
    case 'duplicate_email':
      return ['email', ErrorCodes.duplicate];
    case 'invalid_phone':
      return ['phone', ErrorCodes.invalidPhone];
    case 'duplicate_phone':
      return ['phone', ErrorCodes.duplicate];
    default:
      return code.startsWith('Password') ? ['password', ErrorCodes.weakPassword] : ['form', code];
  }
}

function addAccountErrors(errors: ValidationErrors, codes: readonly string[]): void {
  const seen = new Set<string>();
  for (const code of codes) {
    const [field, mapped] = accountError(code);
    if (!seen.has(`${field}:${mapped}`)) {
      seen.add(`${field}:${mapped}`);
      errors.add(field, mapped);
    }
  }
}

/** Whether rows of money, settings or reminders name the account (it is deactivated instead of deleted). */
async function hasRecords(db: SqlExecutor, userId: number): Promise<boolean> {
  return !!(await db.get(
    `SELECT 1 AS found WHERE
       EXISTS (SELECT 1 FROM payments WHERE recorded_by_user_id = ?1 OR voided_by_user_id = ?1)
       OR EXISTS (SELECT 1 FROM closed_months WHERE closed_by_user_id = ?1)
       OR EXISTS (SELECT 1 FROM expenses WHERE recorded_by_user_id = ?1 OR voided_by_user_id = ?1)
       OR EXISTS (SELECT 1 FROM teacher_payouts WHERE recorded_by_user_id = ?1 OR voided_by_user_id = ?1)
       OR EXISTS (SELECT 1 FROM guardian_reminders WHERE recorded_by_user_id = ?1)`,
    [userId],
  ));
}

// Staff accounts.

interface StaffRow {
  id: number;
  full_name: string;
  email: string | null;
  phone: string | null;
  role: 'Manager' | 'Employee';
  is_active: number;
  permissions: number;
  manager_level: ManagerLevel;
  title_id: number | null;
  title_name: string | null;
}

function staffView(u: StaffRow) {
  const manager = u.role === 'Manager';
  return {
    id: u.id,
    fullName: u.full_name,
    email: u.email,
    phone: u.phone,
    role: u.role,
    isActive: u.is_active === 1,
    permissions: permissionKeys(manager ? everything : u.permissions),
    level: manager ? managerLevelKeys[u.manager_level] : null,
    titleId: manager ? null : u.title_id,
    titleName: manager ? null : u.title_name,
  };
}

const staffSelect = `SELECT u.id, u.full_name, u.email, u.phone, u.role, u.is_active, u.permissions,
    u.manager_level, u.title_id, t.name AS title_name
  FROM users u LEFT JOIN staff_titles t ON t.id = u.title_id
  WHERE u.role IN ('Manager', 'Employee')`;

async function listStaff(db: SqlExecutor) {
  const rows = await db.all<StaffRow>(
    `${staffSelect} ORDER BY u.is_active DESC, u.full_name, u.id`,
  );
  return rows.map(staffView);
}

async function staffById(db: SqlExecutor, id: number) {
  const row = await db.get<StaffRow>(`${staffSelect} AND u.id = ?`, [id]);
  return row ? staffView(row) : null;
}

/** The signed-in person's level if they are still an active manager, otherwise null. */
async function actorLevel(ctx: RequestContext): Promise<ManagerLevel | null> {
  const row = await ctx.db.get<{ manager_level: ManagerLevel }>(
    "SELECT manager_level FROM users WHERE id = ? AND is_active = 1 AND role = 'Manager'",
    [ctx.actor.userId],
  );
  return row ? row.manager_level : null;
}

function readRole(value: unknown, errors: ValidationErrors): CentreRole | null {
  if (typeof value !== 'string' || !value.trim()) {
    errors.add('role', ErrorCodes.required);
    return null;
  }
  const role = centreRoles.find((r) => r === value.trim());
  if (!role) {
    errors.add('role', ErrorCodes.outOfRange);
    return null;
  }
  return role;
}

async function addStaff(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  requiredText(input['fullName'], 150, 'fullName', errors);
  const role = readRole(input['role'], errors);
  const password = typeof input['password'] === 'string' ? input['password'] : '';
  if (!password) {
    errors.add('password', ErrorCodes.required);
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const actor = await actorLevel(ctx);
  if (actor === null) {
    return Results.conflict('id', ErrorCodes.notManager);
  }
  if (role === 'Manager' && !isMaster(actor)) {
    return Results.conflict('role', ErrorCodes.notMaster);
  }
  let title: { id: number; name: string; permissions: number } | undefined;
  const titleId = input['titleId'];
  if (role === 'Employee' && typeof titleId === 'number') {
    title = await ctx.db.get('SELECT id, name, permissions FROM staff_titles WHERE id = ?', [
      titleId,
    ]);
    if (!title) {
      return Results.invalid('titleId', ErrorCodes.notFound);
    }
  }
  const profile = await checkProfile(
    ctx.db,
    input['fullName'],
    input['email'],
    input['phone'],
    null,
  );
  const codes = [...profile.errors, ...passwordErrors(password)];
  if (codes.length > 0) {
    addAccountErrors(errors, codes);
    return Results.invalidMany(errors);
  }
  const id = await insertAccount(ctx.db, {
    profile,
    password,
    role: role!,
    permissions: title?.permissions ?? frontDesk,
    now: ctx.clock.now(),
  });
  if (title) {
    await ctx.db.run('UPDATE users SET title_id = ? WHERE id = ?', [title.id, id]);
  }
  await ctx.audit('settings.staff_added', 'user', id, {
    fullName: profile.fullName,
    role,
    title: title?.name ?? null,
  });
  return Results.ok(await staffById(ctx.db, id));
}

interface Target {
  user: StaffRow;
  actor: ManagerLevel;
}

/**
 * Loads a staff member (not the actor) and applies a change; null from the change means done
 * (the account is read again), anything else is the answer.
 */
async function change(
  ctx: RequestContext,
  id: number,
  apply: (target: Target) => Promise<Result<unknown> | null>,
): Promise<Result<unknown>> {
  const actor = await actorLevel(ctx);
  if (actor === null) {
    return Results.conflict('id', ErrorCodes.notManager);
  }
  // Teachers' accounts are run from the teacher's page, not here.
  const user = await ctx.db.get<StaffRow>(`${staffSelect} AND u.id = ?`, [id]);
  if (!user) {
    return Results.notFound();
  }
  if (user.id === ctx.actor.userId) {
    return Results.conflict('id', ErrorCodes.self);
  }
  if (user.role === 'Manager') {
    if (user.manager_level === 2) {
      return Results.conflict('id', ErrorCodes.isOwner);
    }
    if (user.manager_level === 1 && actor !== 2) {
      return Results.conflict('id', ErrorCodes.notOwner);
    }
    if (!isMaster(actor)) {
      return Results.conflict('id', ErrorCodes.notMaster);
    }
  }
  const answer = await apply({ user, actor });
  return answer ?? Results.ok(await staffById(ctx.db, id));
}

async function updateStaff(ctx: RequestContext, id: number, body: unknown) {
  const input = bodyOf(body);
  return change(ctx, id, async ({ user }) => {
    const profile = await checkProfile(
      ctx.db,
      input['fullName'],
      input['email'],
      input['phone'],
      id,
    );
    if (profile.errors.length > 0) {
      const errors = new ValidationErrors();
      addAccountErrors(errors, profile.errors);
      return Results.invalidMany(errors);
    }
    const changed: string[] = [];
    if (user.full_name !== profile.fullName) changed.push('fullName');
    if (user.email !== profile.email) changed.push('email');
    if (user.phone !== profile.phone) changed.push('phone');
    if (changed.length > 0) {
      await ctx.db.run(
        'UPDATE users SET full_name = ?, email = ?, normalized_email = ?, phone = ? WHERE id = ?',
        [
          profile.fullName,
          profile.email,
          profile.email ? normalizeEmail(profile.email) : null,
          profile.phone,
          id,
        ],
      );
      await ctx.audit('settings.staff_updated', 'user', id, {
        fullName: profile.fullName,
        changed,
      });
    }
    return null;
  });
}

async function deleteStaff(ctx: RequestContext, id: number) {
  return change(ctx, id, async ({ user }) => {
    if (await hasRecords(ctx.db, id)) {
      return Results.conflict('id', ErrorCodes.hasRecords);
    }
    const view = staffView(user);
    await ctx.db.run('DELETE FROM users WHERE id = ?', [id]);
    await ctx.audit('settings.staff_removed', 'user', id, { fullName: user.full_name });
    return Results.ok(view);
  });
}

async function setRole(ctx: RequestContext, id: number, body: unknown) {
  const errors = new ValidationErrors();
  const role = readRole(bodyOf(body)['role'], errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  return change(ctx, id, async ({ user, actor }) => {
    if (user.role === role) {
      return null;
    }
    // Making an employee a manager is a change to the managers.
    if (role === 'Manager' && !isMaster(actor)) {
      return Results.conflict('role', ErrorCodes.notMaster);
    }
    await ctx.db.run(
      'UPDATE users SET role = ?, manager_level = 0, title_id = NULL, security_stamp = ? WHERE id = ?',
      [role, randomToken(), id],
    );
    await ctx.audit('settings.staff_role_set', 'user', id, {
      fullName: user.full_name,
      from: user.role,
      to: role,
    });
    return null;
  });
}

async function setMaster(ctx: RequestContext, id: number, body: unknown) {
  const master = bodyOf(body)['master'];
  if (typeof master !== 'boolean') {
    return Results.invalid('master', ErrorCodes.required);
  }
  return change(ctx, id, async ({ user, actor }) => {
    if (actor !== 2) {
      return Results.conflict('id', ErrorCodes.notOwner);
    }
    if (user.role !== 'Manager') {
      return Results.conflict('id', ErrorCodes.isEmployee);
    }
    const wanted = master ? 1 : 0;
    if (user.manager_level === wanted) {
      return null;
    }
    await ctx.db.run('UPDATE users SET manager_level = ? WHERE id = ?', [wanted, id]);
    await ctx.audit('settings.staff_master_set', 'user', id, { fullName: user.full_name, master });
    return null;
  });
}

async function setActive(ctx: RequestContext, id: number, body: unknown) {
  const active = bodyOf(body)['active'];
  if (typeof active !== 'boolean') {
    return Results.invalid('active', ErrorCodes.required);
  }
  return change(ctx, id, async ({ user }) => {
    if ((user.is_active === 1) === active) {
      return null;
    }
    await ctx.db.run('UPDATE users SET is_active = ?, security_stamp = ? WHERE id = ?', [
      active ? 1 : 0,
      randomToken(),
      id,
    ]);
    await ctx.audit(
      active ? 'settings.staff_reactivated' : 'settings.staff_deactivated',
      'user',
      id,
      { fullName: user.full_name },
    );
    return null;
  });
}

async function setStaffPassword(ctx: RequestContext, id: number, body: unknown) {
  const password = bodyOf(body)['password'];
  if (typeof password !== 'string' || !password) {
    return Results.invalid('password', ErrorCodes.required);
  }
  return change(ctx, id, async ({ user }) => {
    if (passwordErrors(password).length > 0) {
      return Results.invalid('password', ErrorCodes.weakPassword);
    }
    await setPassword(ctx.db, id, password);
    await ctx.audit('settings.staff_password_set', 'user', id, { fullName: user.full_name });
    return null;
  });
}

function readPermissionKeys(value: unknown): number | 'required' | 'out_of_range' {
  if (!Array.isArray(value)) {
    return 'required';
  }
  let mask = 0;
  for (const key of value) {
    const permission = permissionFromKey(key);
    if (permission === null) {
      return 'out_of_range';
    }
    mask |= permission;
  }
  return mask;
}

/** Replaces what an employee may do, as their own set (any job title is taken off). */
async function setPermissions(ctx: RequestContext, id: number, body: unknown) {
  const wanted = readPermissionKeys(bodyOf(body)['permissions']);
  if (typeof wanted === 'string') {
    return Results.invalid('permissions', wanted);
  }
  return change(ctx, id, async ({ user }) => {
    if (user.role !== 'Employee') {
      return Results.conflict('id', ErrorCodes.isManager);
    }
    const before = user.permissions & everything;
    if (before === wanted && user.title_id === null) {
      return null;
    }
    await ctx.db.run('UPDATE users SET permissions = ?, title_id = NULL WHERE id = ?', [
      wanted,
      id,
    ]);
    await ctx.audit('settings.staff_permissions_set', 'user', id, {
      fullName: user.full_name,
      added: permissionKeys(wanted & ~before),
      removed: permissionKeys(before & ~wanted),
    });
    return null;
  });
}

/** Gives an employee a job title (its permissions); null takes it off and leaves its permissions. */
async function setTitle(ctx: RequestContext, id: number, body: unknown) {
  const raw = bodyOf(body)['titleId'];
  const titleId = typeof raw === 'number' ? raw : null;
  return change(ctx, id, async ({ user }) => {
    if (user.role !== 'Employee') {
      return Results.conflict('id', ErrorCodes.isManager);
    }
    if (user.title_id === titleId) {
      return null;
    }
    let title: { id: number; name: string; permissions: number } | undefined;
    if (titleId !== null) {
      title = await ctx.db.get('SELECT id, name, permissions FROM staff_titles WHERE id = ?', [
        titleId,
      ]);
      if (!title) {
        return Results.invalid('titleId', ErrorCodes.notFound);
      }
      await ctx.db.run('UPDATE users SET title_id = ?, permissions = ? WHERE id = ?', [
        title.id,
        title.permissions,
        id,
      ]);
    } else {
      await ctx.db.run('UPDATE users SET title_id = NULL WHERE id = ?', [id]);
    }
    await ctx.audit('settings.staff_title_set', 'user', id, {
      fullName: user.full_name,
      title: title?.name ?? null,
    });
    return null;
  });
}

// Job titles.

async function listTitles(db: SqlExecutor) {
  const rows = await db.all<{ id: number; name: string; permissions: number; members: number }>(
    `SELECT t.id, t.name, t.permissions,
       (SELECT COUNT(*) FROM users u WHERE u.title_id = t.id) AS members
     FROM staff_titles t ORDER BY t.name`,
  );
  return rows.map((t) => ({
    id: t.id,
    name: t.name,
    permissions: permissionKeys(t.permissions),
    members: t.members,
  }));
}

function readTitle(body: unknown) {
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const name = requiredText(input['name'], titleNameMaxLength, 'name', errors);
  const permissions = readPermissionKeys(input['permissions']);
  if (typeof permissions === 'string') {
    errors.add('permissions', permissions);
  }
  return { name, permissions: typeof permissions === 'number' ? permissions : 0, errors };
}

async function addTitle(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const { name, permissions, errors } = readTitle(body);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  if (await ctx.db.get('SELECT 1 AS found FROM staff_titles WHERE name = ?', [name])) {
    return Results.invalid('name', ErrorCodes.duplicate);
  }
  const { lastId } = await ctx.db.run(
    'INSERT INTO staff_titles (name, normalized_name, permissions, created_at) VALUES (?, ?, ?, ?)',
    [name, name.toUpperCase(), permissions, ctx.clock.now()],
  );
  await ctx.audit('settings.staff_title_added', 'staff_title', lastId, {
    name,
    permissions: permissionKeys(permissions),
  });
  return Results.ok({ id: lastId, name, permissions: permissionKeys(permissions), members: 0 });
}

async function updateTitle(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<unknown>> {
  const { name, permissions, errors } = readTitle(body);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const title = await ctx.db.get<{ name: string; permissions: number }>(
    'SELECT name, permissions FROM staff_titles WHERE id = ?',
    [id],
  );
  if (!title) {
    return Results.notFound();
  }
  if (
    await ctx.db.get('SELECT 1 AS found FROM staff_titles WHERE id <> ? AND name = ?', [id, name])
  ) {
    return Results.invalid('name', ErrorCodes.duplicate);
  }
  await ctx.db.run(
    'UPDATE staff_titles SET name = ?, normalized_name = ?, permissions = ? WHERE id = ?',
    [name, name.toUpperCase(), permissions, id],
  );
  const members = (
    await ctx.db.run('UPDATE users SET permissions = ? WHERE title_id = ?', [permissions, id])
  ).changes;
  if (title.name !== name || title.permissions !== permissions) {
    await ctx.audit('settings.staff_title_updated', 'staff_title', id, {
      name,
      added: permissionKeys(permissions & ~title.permissions),
      removed: permissionKeys(title.permissions & ~permissions),
      members,
    });
  }
  return Results.ok({ id, name, permissions: permissionKeys(permissions), members });
}

/** Deletes a title; its members keep its permissions as their own. */
async function deleteTitle(ctx: RequestContext, id: number): Promise<Result<unknown>> {
  const title = await ctx.db.get<{ name: string; permissions: number }>(
    'SELECT name, permissions FROM staff_titles WHERE id = ?',
    [id],
  );
  if (!title) {
    return Results.notFound();
  }
  const members = (await ctx.db.run('UPDATE users SET title_id = NULL WHERE title_id = ?', [id]))
    .changes;
  await ctx.db.run('DELETE FROM staff_titles WHERE id = ?', [id]);
  await ctx.audit('settings.staff_title_removed', 'staff_title', id, { name: title.name, members });
  return Results.ok({
    id,
    name: title.name,
    permissions: permissionKeys(title.permissions),
    members: 0,
  });
}

// Teachers' own accounts.

interface TeacherUser {
  id: number;
  full_name: string;
  email: string | null;
  phone: string | null;
  is_active: number;
  show_student_phones: number;
}

function findTeacherUser(db: SqlExecutor, teacherId: number) {
  return db.get<TeacherUser>(
    `SELECT id, full_name, email, phone, is_active, show_student_phones FROM users
     WHERE teacher_id = ?`,
    [teacherId],
  );
}

async function teacherAccountView(db: SqlExecutor, teacherId: number) {
  const user = await findTeacherUser(db, teacherId);
  return {
    teacherId,
    exists: !!user,
    email: user?.email ?? null,
    phone: user?.phone ?? null,
    isActive: user?.is_active === 1,
    showStudentPhones: user?.show_student_phones === 1,
  };
}

async function getTeacherAccount(ctx: RequestContext, teacherId: number): Promise<Result<unknown>> {
  if (!(await ctx.db.get('SELECT 1 AS found FROM teachers WHERE id = ?', [teacherId]))) {
    return Results.notFound();
  }
  return Results.ok(await teacherAccountView(ctx.db, teacherId));
}

async function createTeacherAccount(
  ctx: RequestContext,
  teacherId: number,
  body: unknown,
): Promise<Result<unknown>> {
  const input = bodyOf(body);
  const password = typeof input['password'] === 'string' ? input['password'] : '';
  if (!password) {
    return Results.invalid('password', ErrorCodes.required);
  }
  if ((await actorLevel(ctx)) === null) {
    return Results.conflict('id', ErrorCodes.notManager);
  }
  const teacher = await ctx.db.get<{ full_name: string; is_active: number }>(
    'SELECT full_name, is_active FROM teachers WHERE id = ?',
    [teacherId],
  );
  if (!teacher) {
    return Results.notFound();
  }
  if (teacher.is_active !== 1) {
    return Results.conflict('id', ErrorCodes.archived);
  }
  if (await findTeacherUser(ctx.db, teacherId)) {
    return Results.conflict('id', ErrorCodes.duplicate);
  }
  const profile = await checkProfile(
    ctx.db,
    teacher.full_name,
    input['email'],
    input['phone'],
    null,
  );
  const codes = [...profile.errors, ...passwordErrors(password)];
  if (codes.length > 0) {
    const errors = new ValidationErrors();
    addAccountErrors(errors, codes);
    return Results.invalidMany(errors);
  }
  await insertAccount(ctx.db, {
    profile,
    password,
    role: 'Teacher',
    permissions: 0,
    teacherId,
    showStudentPhones: input['showStudentPhones'] === true,
    now: ctx.clock.now(),
  });
  await ctx.audit('settings.teacher_account_added', 'teacher', teacherId, {
    fullName: profile.fullName,
  });
  return Results.ok(await teacherAccountView(ctx.db, teacherId));
}

async function changeTeacherAccount(
  ctx: RequestContext,
  teacherId: number,
  apply: (user: TeacherUser) => Promise<Result<unknown> | null>,
): Promise<Result<unknown>> {
  if ((await actorLevel(ctx)) === null) {
    return Results.conflict('id', ErrorCodes.notManager);
  }
  const user = (await ctx.db.get('SELECT 1 AS found FROM teachers WHERE id = ?', [teacherId]))
    ? await findTeacherUser(ctx.db, teacherId)
    : undefined;
  if (!user) {
    return Results.notFound();
  }
  return (await apply(user)) ?? Results.ok(await teacherAccountView(ctx.db, teacherId));
}

export function teacherAccountRoutes(router: Router): void {
  const manager = { roles: Roles.manager };
  router.get('/api/teachers/:id/account', manager, async (ctx, p) =>
    fromResult(await getTeacherAccount(ctx, idParam(p))),
  );
  router.post('/api/teachers/:id/account', manager, async (ctx, p, req) =>
    fromResult(await createTeacherAccount(ctx, idParam(p), req.body), true),
  );
  router.put('/api/teachers/:id/account/active', manager, async (ctx, p, req) => {
    const teacherId = idParam(p);
    const active = bodyOf(req.body)['active'];
    if (typeof active !== 'boolean') {
      return fromResult(Results.invalid('active', ErrorCodes.required));
    }
    return fromResult(
      await changeTeacherAccount(ctx, teacherId, async (user) => {
        if ((user.is_active === 1) === active) {
          return null;
        }
        if (
          active &&
          !(await ctx.db.get('SELECT 1 AS found FROM teachers WHERE id = ? AND is_active = 1', [
            teacherId,
          ]))
        ) {
          return Results.conflict('id', ErrorCodes.archived);
        }
        await ctx.db.run('UPDATE users SET is_active = ?, security_stamp = ? WHERE id = ?', [
          active ? 1 : 0,
          randomToken(),
          user.id,
        ]);
        await ctx.audit(
          active ? 'settings.teacher_account_reactivated' : 'settings.teacher_account_deactivated',
          'teacher',
          teacherId,
          { fullName: user.full_name },
        );
        return null;
      }),
    );
  });
  router.put('/api/teachers/:id/account/password', manager, async (ctx, p, req) => {
    const teacherId = idParam(p);
    const password = bodyOf(req.body)['password'];
    if (typeof password !== 'string' || !password) {
      return fromResult(Results.invalid('password', ErrorCodes.required));
    }
    return fromResult(
      await changeTeacherAccount(ctx, teacherId, async (user) => {
        if (passwordErrors(password).length > 0) {
          return Results.invalid('password', ErrorCodes.weakPassword);
        }
        await setPassword(ctx.db, user.id, password);
        await ctx.audit('settings.teacher_account_password_set', 'teacher', teacherId, {
          fullName: user.full_name,
        });
        return null;
      }),
    );
  });
  router.put('/api/teachers/:id/account/phones', manager, async (ctx, p, req) => {
    const teacherId = idParam(p);
    const show = bodyOf(req.body)['showStudentPhones'];
    if (typeof show !== 'boolean') {
      return fromResult(Results.invalid('showStudentPhones', ErrorCodes.required));
    }
    return fromResult(
      await changeTeacherAccount(ctx, teacherId, async (user) => {
        if ((user.show_student_phones === 1) === show) {
          return null;
        }
        await ctx.db.run('UPDATE users SET show_student_phones = ? WHERE id = ?', [
          show ? 1 : 0,
          user.id,
        ]);
        await ctx.audit('settings.teacher_account_phones_set', 'teacher', teacherId, {
          fullName: user.full_name,
          showStudentPhones: show,
        });
        return null;
      }),
    );
  });
  router.delete('/api/teachers/:id/account', manager, async (ctx, p) => {
    const teacherId = idParam(p);
    return fromResult(
      await changeTeacherAccount(ctx, teacherId, async (user) => {
        if (await hasRecords(ctx.db, user.id)) {
          return Results.conflict('id', ErrorCodes.hasRecords);
        }
        await ctx.db.run('DELETE FROM users WHERE id = ?', [user.id]);
        await ctx.audit('settings.teacher_account_removed', 'teacher', teacherId, {
          fullName: user.full_name,
        });
        return null;
      }),
    );
  });
}

export function staffRoutes(router: Router): void {
  const manager = { roles: Roles.manager };
  router.get('/api/users', manager, async (ctx) => ({
    status: 200,
    body: await listStaff(ctx.db),
  }));
  router.post('/api/users', manager, async (ctx, _p, req) =>
    fromResult(await addStaff(ctx, req.body), true),
  );
  router.put('/api/users/:id', manager, async (ctx, p, req) =>
    fromResult(await updateStaff(ctx, idParam(p), req.body)),
  );
  router.delete('/api/users/:id', manager, async (ctx, p) =>
    fromResult(await deleteStaff(ctx, idParam(p))),
  );
  router.put('/api/users/:id/role', manager, async (ctx, p, req) =>
    fromResult(await setRole(ctx, idParam(p), req.body)),
  );
  router.put('/api/users/:id/active', manager, async (ctx, p, req) =>
    fromResult(await setActive(ctx, idParam(p), req.body)),
  );
  router.put('/api/users/:id/permissions', manager, async (ctx, p, req) =>
    fromResult(await setPermissions(ctx, idParam(p), req.body)),
  );
  router.put('/api/users/:id/master', manager, async (ctx, p, req) =>
    fromResult(await setMaster(ctx, idParam(p), req.body)),
  );
  router.put('/api/users/:id/title', manager, async (ctx, p, req) =>
    fromResult(await setTitle(ctx, idParam(p), req.body)),
  );
  router.put('/api/users/:id/password', manager, async (ctx, p, req) =>
    fromResult(await setStaffPassword(ctx, idParam(p), req.body)),
  );

  router.get('/api/staff-titles', manager, async (ctx) => ({
    status: 200,
    body: await listTitles(ctx.db),
  }));
  router.post('/api/staff-titles', manager, async (ctx, _p, req) =>
    fromResult(await addTitle(ctx, req.body), true),
  );
  router.put('/api/staff-titles/:id', manager, async (ctx, p, req) =>
    fromResult(await updateTitle(ctx, idParam(p), req.body)),
  );
  router.delete('/api/staff-titles/:id', manager, async (ctx, p) =>
    fromResult(await deleteTitle(ctx, idParam(p))),
  );
}
