import type { SqlExecutor } from '../db/sql';
import type { RequestContext } from './context';
import { bodyOf, intOr, optionalPhone, optionalText, queryFlag, requiredText } from './input';
import { randomToken } from './passwords';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/** The centre's grades, subjects and teachers, as the server's CatalogService and TeacherService. */

export interface GradeView {
  id: number;
  name: string;
  sortOrder: number;
  isActive: boolean;
}

export interface SubjectView {
  id: number;
  name: string;
  isActive: boolean;
}

export interface TeacherView {
  id: number;
  fullName: string;
  phone: string | null;
  notes: string | null;
  isActive: boolean;
}

export const gradeNameMaxLength = 100;
export const subjectNameMaxLength = 100;
export const teacherNameMaxLength = 150;
export const teacherNotesMaxLength = 1000;
export const maxSortOrder = 10_000;

/** The starting lists a new centre gets (the server's CentreCatalogDefaults). */
export const defaultGrades = [
  'الصف الأول الابتدائي',
  'الصف الثاني الابتدائي',
  'الصف الثالث الابتدائي',
  'الصف الرابع الابتدائي',
  'الصف الخامس الابتدائي',
  'الصف السادس الابتدائي',
  'الصف الأول الإعدادي',
  'الصف الثاني الإعدادي',
  'الصف الثالث الإعدادي',
  'الصف الأول الثانوي',
  'الصف الثاني الثانوي',
  'الصف الثالث الثانوي',
];

export const defaultSubjects = [
  'اللغة العربية',
  'اللغة الإنجليزية',
  'اللغة الفرنسية',
  'الرياضيات',
  'العلوم',
  'الدراسات الاجتماعية',
  'الفيزياء',
  'الكيمياء',
  'الأحياء',
  'التاريخ',
  'الجغرافيا',
  'الفلسفة والمنطق',
  'علم النفس والاجتماع',
];

/** Adds the default grades and subjects when there are none yet. Safe to call more than once. */
export async function provisionCatalog(db: SqlExecutor, now: string): Promise<void> {
  if (!(await db.get('SELECT 1 AS found FROM grades LIMIT 1'))) {
    for (const [i, name] of defaultGrades.entries()) {
      await db.run('INSERT INTO grades (name, sort_order, created_at) VALUES (?, ?, ?)', [
        name,
        (i + 1) * 10,
        now,
      ]);
    }
  }
  if (!(await db.get('SELECT 1 AS found FROM subjects LIMIT 1'))) {
    for (const name of defaultSubjects) {
      await db.run('INSERT INTO subjects (name, created_at) VALUES (?, ?)', [name, now]);
    }
  }
}

interface GradeRow {
  id: number;
  name: string;
  sort_order: number;
  is_active: number;
}

interface SubjectRow {
  id: number;
  name: string;
  is_active: number;
}

interface TeacherRow {
  id: number;
  full_name: string;
  phone: string | null;
  notes: string | null;
  is_active: number;
}

const gradeView = (r: GradeRow): GradeView => ({
  id: r.id,
  name: r.name,
  sortOrder: r.sort_order,
  isActive: r.is_active === 1,
});

const subjectView = (r: SubjectRow): SubjectView => ({
  id: r.id,
  name: r.name,
  isActive: r.is_active === 1,
});

export const teacherView = (r: TeacherRow): TeacherView => ({
  id: r.id,
  fullName: r.full_name,
  phone: r.phone,
  notes: r.notes,
  isActive: r.is_active === 1,
});

// Grades.

async function listGrades(ctx: RequestContext, includeArchived: boolean): Promise<GradeView[]> {
  const rows = await ctx.db.all<GradeRow>(
    `SELECT id, name, sort_order, is_active FROM grades
     WHERE ? OR is_active = 1 ORDER BY sort_order, name`,
    [includeArchived ? 1 : 0],
  );
  return rows.map(gradeView);
}

async function saveGrade(
  ctx: RequestContext,
  id: number | null,
  body: unknown,
): Promise<Result<GradeView>> {
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const name = requiredText(input['name'], gradeNameMaxLength, 'name', errors);
  const sortOrder = intOr(input['sortOrder']);
  if (sortOrder < 0 || sortOrder > maxSortOrder) {
    errors.add('sortOrder', ErrorCodes.outOfRange);
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  if (id !== null && !(await ctx.db.get('SELECT 1 AS found FROM grades WHERE id = ?', [id]))) {
    return Results.notFound();
  }
  const clash = await ctx.db.get<{ id: number }>(
    'SELECT id FROM grades WHERE name = ? AND id IS NOT ?',
    [name, id],
  );
  if (clash) {
    return Results.conflict('name', ErrorCodes.duplicate);
  }
  let gradeId = id;
  if (gradeId === null) {
    gradeId = (
      await ctx.db.run('INSERT INTO grades (name, sort_order, created_at) VALUES (?, ?, ?)', [
        name,
        sortOrder,
        ctx.clock.now(),
      ])
    ).lastId;
  } else {
    await ctx.db.run('UPDATE grades SET name = ?, sort_order = ? WHERE id = ?', [
      name,
      sortOrder,
      gradeId,
    ]);
  }
  return Results.ok(
    gradeView((await ctx.db.get<GradeRow>('SELECT * FROM grades WHERE id = ?', [gradeId]))!),
  );
}

async function setGradeActive(
  ctx: RequestContext,
  id: number,
  active: boolean,
): Promise<Result<GradeView>> {
  const row = await ctx.db.get<GradeRow>('SELECT * FROM grades WHERE id = ?', [id]);
  if (!row) {
    return Results.notFound();
  }
  await ctx.db.run('UPDATE grades SET is_active = ? WHERE id = ?', [active ? 1 : 0, id]);
  return Results.ok(gradeView({ ...row, is_active: active ? 1 : 0 }));
}

// Subjects.

async function listSubjects(ctx: RequestContext, includeArchived: boolean): Promise<SubjectView[]> {
  const rows = await ctx.db.all<SubjectRow>(
    'SELECT id, name, is_active FROM subjects WHERE ? OR is_active = 1 ORDER BY name',
    [includeArchived ? 1 : 0],
  );
  return rows.map(subjectView);
}

async function saveSubject(
  ctx: RequestContext,
  id: number | null,
  body: unknown,
): Promise<Result<SubjectView>> {
  const errors = new ValidationErrors();
  const name = requiredText(bodyOf(body)['name'], subjectNameMaxLength, 'name', errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  if (id !== null && !(await ctx.db.get('SELECT 1 AS found FROM subjects WHERE id = ?', [id]))) {
    return Results.notFound();
  }
  if (await ctx.db.get('SELECT id FROM subjects WHERE name = ? AND id IS NOT ?', [name, id])) {
    return Results.conflict('name', ErrorCodes.duplicate);
  }
  let subjectId = id;
  if (subjectId === null) {
    subjectId = (
      await ctx.db.run('INSERT INTO subjects (name, created_at) VALUES (?, ?)', [
        name,
        ctx.clock.now(),
      ])
    ).lastId;
  } else {
    await ctx.db.run('UPDATE subjects SET name = ? WHERE id = ?', [name, subjectId]);
  }
  return Results.ok(
    subjectView(
      (await ctx.db.get<SubjectRow>('SELECT * FROM subjects WHERE id = ?', [subjectId]))!,
    ),
  );
}

async function setSubjectActive(
  ctx: RequestContext,
  id: number,
  active: boolean,
): Promise<Result<SubjectView>> {
  const row = await ctx.db.get<SubjectRow>('SELECT * FROM subjects WHERE id = ?', [id]);
  if (!row) {
    return Results.notFound();
  }
  await ctx.db.run('UPDATE subjects SET is_active = ? WHERE id = ?', [active ? 1 : 0, id]);
  return Results.ok(subjectView({ ...row, is_active: active ? 1 : 0 }));
}

// Teachers.

export async function getTeacher(db: SqlExecutor, id: number): Promise<TeacherView | null> {
  const row = await db.get<TeacherRow>(
    'SELECT id, full_name, phone, notes, is_active FROM teachers WHERE id = ?',
    [id],
  );
  return row ? teacherView(row) : null;
}

async function listTeachers(ctx: RequestContext, includeArchived: boolean): Promise<TeacherView[]> {
  const rows = await ctx.db.all<TeacherRow>(
    `SELECT id, full_name, phone, notes, is_active FROM teachers
     WHERE ? OR is_active = 1 ORDER BY full_name`,
    [includeArchived ? 1 : 0],
  );
  return rows.map(teacherView);
}

async function saveTeacher(
  ctx: RequestContext,
  id: number | null,
  body: unknown,
): Promise<Result<TeacherView>> {
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const fullName = requiredText(input['fullName'], teacherNameMaxLength, 'fullName', errors);
  const phone = optionalPhone(input['phone'], 'phone', errors);
  const notes = optionalText(input['notes'], teacherNotesMaxLength, 'notes', errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const now = ctx.clock.now();
  if (id === null) {
    const newId = (
      await ctx.db.run(
        'INSERT INTO teachers (full_name, phone, notes, created_at) VALUES (?, ?, ?, ?)',
        [fullName, phone, notes, now],
      )
    ).lastId;
    await ctx.audit('students.teacher_created', 'teacher', newId, { name: fullName });
    return Results.ok((await getTeacher(ctx.db, newId))!);
  }
  if (!(await getTeacher(ctx.db, id))) {
    return Results.notFound();
  }
  await ctx.db.run(
    'UPDATE teachers SET full_name = ?, phone = ?, notes = ?, updated_at = ? WHERE id = ?',
    [fullName, phone, notes, now, id],
  );
  return Results.ok((await getTeacher(ctx.db, id))!);
}

async function setTeacherActive(
  ctx: RequestContext,
  id: number,
  active: boolean,
): Promise<Result<TeacherView>> {
  if (!(await getTeacher(ctx.db, id))) {
    return Results.notFound();
  }
  await ctx.db.run('UPDATE teachers SET is_active = ?, updated_at = ? WHERE id = ?', [
    active ? 1 : 0,
    ctx.clock.now(),
    id,
  ]);
  if (!active) {
    // An archived teacher's own account stops working at once.
    const account = await ctx.db.get<{ id: number; full_name: string; is_active: number }>(
      'SELECT id, full_name, is_active FROM users WHERE teacher_id = ?',
      [id],
    );
    if (account && account.is_active === 1) {
      await ctx.db.run('UPDATE users SET is_active = 0, security_stamp = ? WHERE id = ?', [
        randomToken(),
        account.id,
      ]);
      await ctx.audit('settings.teacher_account_deactivated', 'teacher', id, {
        fullName: account.full_name,
      });
    }
  }
  return Results.ok((await getTeacher(ctx.db, id))!);
}

export function catalogRoutes(router: Router): void {
  router.get('/api/grades', { roles: Roles.staff }, async (ctx, _p, req) => ({
    status: 200,
    body: await listGrades(ctx, queryFlag(req.query, 'includeArchived')),
  }));
  router.post('/api/grades', { roles: Roles.manager }, async (ctx, _p, req) =>
    fromResult(await saveGrade(ctx, null, req.body), true),
  );
  router.put('/api/grades/:id', { roles: Roles.manager }, async (ctx, p, req) =>
    fromResult(await saveGrade(ctx, idParam(p), req.body)),
  );
  router.post('/api/grades/:id/archive', { roles: Roles.manager }, async (ctx, p) =>
    fromResult(await setGradeActive(ctx, idParam(p), false)),
  );
  router.post('/api/grades/:id/restore', { roles: Roles.manager }, async (ctx, p) =>
    fromResult(await setGradeActive(ctx, idParam(p), true)),
  );

  router.get('/api/subjects', { roles: Roles.staff }, async (ctx, _p, req) => ({
    status: 200,
    body: await listSubjects(ctx, queryFlag(req.query, 'includeArchived')),
  }));
  router.post('/api/subjects', { roles: Roles.manager }, async (ctx, _p, req) =>
    fromResult(await saveSubject(ctx, null, req.body), true),
  );
  router.put('/api/subjects/:id', { roles: Roles.manager }, async (ctx, p, req) =>
    fromResult(await saveSubject(ctx, idParam(p), req.body)),
  );
  router.post('/api/subjects/:id/archive', { roles: Roles.manager }, async (ctx, p) =>
    fromResult(await setSubjectActive(ctx, idParam(p), false)),
  );
  router.post('/api/subjects/:id/restore', { roles: Roles.manager }, async (ctx, p) =>
    fromResult(await setSubjectActive(ctx, idParam(p), true)),
  );

  router.get('/api/teachers', { roles: Roles.staff }, async (ctx, _p, req) => ({
    status: 200,
    body: await listTeachers(ctx, queryFlag(req.query, 'includeArchived')),
  }));
  router.get('/api/teachers/:id', { roles: Roles.staff }, async (ctx, p) => {
    const teacher = await getTeacher(ctx.db, idParam(p));
    return fromResult(teacher ? Results.ok(teacher) : Results.notFound());
  });
  router.post('/api/teachers', { roles: Roles.manager }, async (ctx, _p, req) =>
    fromResult(await saveTeacher(ctx, null, req.body), true),
  );
  router.put('/api/teachers/:id', { roles: Roles.manager }, async (ctx, p, req) =>
    fromResult(await saveTeacher(ctx, idParam(p), req.body)),
  );
  router.post('/api/teachers/:id/archive', { roles: Roles.manager }, async (ctx, p) =>
    fromResult(await setTeacherActive(ctx, idParam(p), false)),
  );
  router.post('/api/teachers/:id/restore', { roles: Roles.manager }, async (ctx, p) =>
    fromResult(await setTeacherActive(ctx, idParam(p), true)),
  );
}
