import type { SqlExecutor, SqlValue } from '../db/sql';
import type { RequestContext } from './context';
import { Csv, CsvSheet, csvDownload, maxExportRows, tooManyRows } from './csv';
import {
  PagedResult,
  bodyOf,
  dateOrNull,
  intOr,
  likeText,
  optionalPhone,
  optionalText,
  queryFlag,
  queryInt,
  requiredText,
} from './input';
import { StaffRights } from './permissions';
import { normalizePhone, phoneSearchDigits } from './phones';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/** The centre's students, as the server's StudentService. */

export interface StudentListItem {
  id: number;
  fullName: string;
  phone: string | null;
  gradeId: number;
  gradeName: string;
  guardianName: string | null;
  guardianPhone: string | null;
  isActive: boolean;
  activeGroups: number;
}

export interface StudentEnrollmentView {
  id: number;
  groupId: number;
  groupName: string;
  enrolledOn: string;
  leftOn: string | null;
}

export interface StudentView {
  id: number;
  fullName: string;
  phone: string | null;
  gradeId: number;
  gradeName: string;
  guardianName: string | null;
  guardianPhone: string | null;
  guardianRelation: string | null;
  school: string | null;
  notes: string | null;
  joinedOn: string;
  isActive: boolean;
  enrollments: StudentEnrollmentView[];
}

export interface SimilarStudent {
  id: number;
  fullName: string;
  phone: string | null;
  gradeName: string;
  isActive: boolean;
  sameName: boolean;
  samePhone: boolean;
}

export const StudentLimits = {
  fullName: 150,
  guardianName: 150,
  guardianRelation: 30,
  school: 150,
  notes: 1000,
  defaultPageSize: 50,
  maxPageSize: 100,
  maxSearchLength: 100,
  maxPage: 100_000,
  maxSimilar: 5,
};

interface ListQuery {
  search: string | null;
  gradeId: number | null;
  groupId: number | null;
  includeArchived: boolean;
}

function listQueryOf(query: URLSearchParams): ListQuery {
  return {
    search: query.get('search'),
    gradeId: queryInt(query, 'gradeId'),
    groupId: queryInt(query, 'groupId'),
    includeArchived: queryFlag(query, 'includeArchived'),
  };
}

/** The WHERE clause and its values for the list's filters. */
function listFilter(query: ListQuery): { where: string; args: SqlValue[] } {
  const clauses = ['(? OR s.is_active = 1)'];
  const args: SqlValue[] = [query.includeArchived ? 1 : 0];
  let search = query.search?.trim() ?? '';
  if (search) {
    search = search.slice(0, StudentLimits.maxSearchLength);
    // Digits search the student's and the guardian's phone; anything else searches the name.
    const phone = phoneSearchDigits(search);
    if (phone !== null) {
      clauses.push('(s.phone LIKE ? OR s.guardian_phone LIKE ?)');
      args.push(`%${phone}%`, `%${phone}%`);
    } else {
      clauses.push("s.full_name LIKE ? ESCAPE '\\'");
      args.push(`%${likeText(search)}%`);
    }
  }
  if (query.gradeId !== null) {
    clauses.push('s.grade_id = ?');
    args.push(query.gradeId);
  }
  if (query.groupId !== null) {
    clauses.push(
      'EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id = s.id AND e.group_id = ? AND e.left_on IS NULL)',
    );
    args.push(query.groupId);
  }
  return { where: clauses.join(' AND '), args };
}

interface ListRow {
  id: number;
  full_name: string;
  phone: string | null;
  grade_id: number;
  grade_name: string;
  guardian_name: string | null;
  guardian_phone: string | null;
  is_active: number;
  active_groups: number;
}

async function list(
  db: SqlExecutor,
  query: ListQuery,
  page: number,
  pageSize: number,
): Promise<PagedResult<StudentListItem>> {
  const { where, args } = listFilter(query);
  const total =
    (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM students s WHERE ${where}`, args))?.n ??
    0;
  const rows = await db.all<ListRow>(
    `SELECT s.id, s.full_name, s.phone, s.grade_id, g.name AS grade_name, s.guardian_name,
       s.guardian_phone, s.is_active,
       (SELECT COUNT(*) FROM enrollments e WHERE e.student_id = s.id AND e.left_on IS NULL) AS active_groups
     FROM students s JOIN grades g ON g.id = s.grade_id
     WHERE ${where}
     ORDER BY s.full_name, s.id
     LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      fullName: r.full_name,
      phone: r.phone,
      gradeId: r.grade_id,
      gradeName: r.grade_name,
      guardianName: r.guardian_name,
      guardianPhone: r.guardian_phone,
      isActive: r.is_active === 1,
      activeGroups: r.active_groups,
    })),
    total,
    page,
    pageSize,
  };
}

export async function getStudent(db: SqlExecutor, id: number): Promise<StudentView | null> {
  const s = await db.get<{
    id: number;
    full_name: string;
    phone: string | null;
    grade_id: number;
    grade_name: string;
    guardian_name: string | null;
    guardian_phone: string | null;
    guardian_relation: string | null;
    school: string | null;
    notes: string | null;
    joined_on: string;
    is_active: number;
  }>(
    `SELECT s.*, g.name AS grade_name FROM students s JOIN grades g ON g.id = s.grade_id WHERE s.id = ?`,
    [id],
  );
  if (!s) {
    return null;
  }
  const enrollments = await db.all<{
    id: number;
    group_id: number;
    group_name: string;
    enrolled_on: string;
    left_on: string | null;
  }>(
    `SELECT e.id, e.group_id, g.name AS group_name, e.enrolled_on, e.left_on
     FROM enrollments e JOIN study_groups g ON g.id = e.group_id
     WHERE e.student_id = ?
     ORDER BY e.left_on IS NOT NULL, e.enrolled_on DESC`,
    [id],
  );
  return {
    id: s.id,
    fullName: s.full_name,
    phone: s.phone,
    gradeId: s.grade_id,
    gradeName: s.grade_name,
    guardianName: s.guardian_name,
    guardianPhone: s.guardian_phone,
    guardianRelation: s.guardian_relation,
    school: s.school,
    notes: s.notes,
    joinedOn: s.joined_on,
    isActive: s.is_active === 1,
    enrollments: enrollments.map((e) => ({
      id: e.id,
      groupId: e.group_id,
      groupName: e.group_name,
      enrolledOn: e.enrolled_on,
      leftOn: e.left_on,
    })),
  };
}

/** The next free number for a table with a `number` column. */
export async function nextNumber(db: SqlExecutor, table: string): Promise<number> {
  const row = await db.get<{ n: number | null }>(`SELECT MAX(number) AS n FROM ${table}`);
  return (row?.n ?? 0) + 1;
}

export interface CleanStudent {
  fullName: string;
  phone: string | null;
  gradeId: number;
  guardianName: string | null;
  guardianPhone: string | null;
  guardianRelation: string | null;
  school: string | null;
  notes: string | null;
}

/** Checks a student's details; `currentGradeId` may stay even when archived. */
export async function checkStudent(
  db: SqlExecutor,
  body: unknown,
  currentGradeId: number | null,
  errors: ValidationErrors,
): Promise<CleanStudent> {
  const input = bodyOf(body);
  const clean: CleanStudent = {
    fullName: requiredText(input['fullName'], StudentLimits.fullName, 'fullName', errors),
    phone: optionalPhone(input['phone'], 'phone', errors),
    gradeId: intOr(input['gradeId']),
    guardianName: optionalText(
      input['guardianName'],
      StudentLimits.guardianName,
      'guardianName',
      errors,
    ),
    guardianPhone: optionalPhone(input['guardianPhone'], 'guardianPhone', errors),
    guardianRelation: optionalText(
      input['guardianRelation'],
      StudentLimits.guardianRelation,
      'guardianRelation',
      errors,
    ),
    school: optionalText(input['school'], StudentLimits.school, 'school', errors),
    notes: optionalText(input['notes'], StudentLimits.notes, 'notes', errors),
  };
  const grade = await db.get<{ is_active: number }>('SELECT is_active FROM grades WHERE id = ?', [
    clean.gradeId,
  ]);
  if (!grade) {
    errors.add('gradeId', ErrorCodes.notFound);
  } else if (grade.is_active === 0 && currentGradeId !== clean.gradeId) {
    errors.add('gradeId', ErrorCodes.archived);
  }
  return clean;
}

/** Adds a checked student and records it; returns the id. */
export async function insertStudent(
  ctx: RequestContext,
  s: CleanStudent,
  joinedOn: string,
): Promise<number> {
  const now = ctx.clock.now();
  const id = (
    await ctx.db.run(
      `INSERT INTO students (number, full_name, phone, grade_id, guardian_name, guardian_phone,
         guardian_relation, school, notes, joined_on, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        await nextNumber(ctx.db, 'students'),
        s.fullName,
        s.phone,
        s.gradeId,
        s.guardianName,
        s.guardianPhone,
        s.guardianRelation,
        s.school,
        s.notes,
        joinedOn,
        now,
      ],
    )
  ).lastId;
  return id;
}

async function save(
  ctx: RequestContext,
  id: number | null,
  body: unknown,
): Promise<Result<StudentView>> {
  type Row = {
    full_name: string;
    phone: string | null;
    grade_id: number;
    guardian_name: string | null;
    guardian_phone: string | null;
    guardian_relation: string | null;
    school: string | null;
    notes: string | null;
    joined_on: string;
  };
  let current: Row | undefined;
  if (id !== null) {
    current = await ctx.db.get<Row>('SELECT * FROM students WHERE id = ?', [id]);
    if (!current) {
      return Results.notFound();
    }
  }
  const errors = new ValidationErrors();
  const clean = await checkStudent(ctx.db, body, current?.grade_id ?? null, errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const joinedOn = dateOrNull(bodyOf(body)['joinedOn']);

  if (id === null || !current) {
    const newId = await insertStudent(ctx, clean, joinedOn ?? ctx.clock.today());
    const grade = await ctx.db.get<{ name: string }>('SELECT name FROM grades WHERE id = ?', [
      clean.gradeId,
    ]);
    await ctx.audit('students.student_created', 'student', newId, {
      name: clean.fullName,
      grade: grade?.name,
      joinedOn: joinedOn ?? ctx.clock.today(),
    });
    return Results.ok((await getStudent(ctx.db, newId))!);
  }

  const next: Row = {
    full_name: clean.fullName,
    phone: clean.phone,
    grade_id: clean.gradeId,
    guardian_name: clean.guardianName,
    guardian_phone: clean.guardianPhone,
    guardian_relation: clean.guardianRelation,
    school: clean.school,
    notes: clean.notes,
    joined_on: joinedOn ?? current.joined_on,
  };
  // Only the names of the fields that changed: the entry says what was edited, not the details.
  const names: Record<keyof Row, string> = {
    full_name: 'fullName',
    phone: 'phone',
    grade_id: 'gradeId',
    guardian_name: 'guardianName',
    guardian_phone: 'guardianPhone',
    guardian_relation: 'guardianRelation',
    school: 'school',
    notes: 'notes',
    joined_on: 'joinedOn',
  };
  const changed = (Object.keys(names) as (keyof Row)[])
    .filter((k) => current![k] !== next[k])
    .map((k) => names[k]);
  await ctx.db.run(
    `UPDATE students SET full_name = ?, phone = ?, grade_id = ?, guardian_name = ?, guardian_phone = ?,
       guardian_relation = ?, school = ?, notes = ?, joined_on = ?, updated_at = ? WHERE id = ?`,
    [
      next.full_name,
      next.phone,
      next.grade_id,
      next.guardian_name,
      next.guardian_phone,
      next.guardian_relation,
      next.school,
      next.notes,
      next.joined_on,
      ctx.clock.now(),
      id,
    ],
  );
  await ctx.audit('students.student_updated', 'student', id, { name: next.full_name, changed });
  return Results.ok((await getStudent(ctx.db, id))!);
}

const ignoredMarks = '\u064B\u064C\u064D\u064E\u064F\u0650\u0651\u0652\u0670\u0640';

/**
 * A name folded for comparing: no spaces, tashkeel or tatweel, lower case, and one spelling of
 * alef, taa marbuta and yaa.
 */
export function nameKey(name: string | null | undefined): string {
  let folded = '';
  for (const c of name ?? '') {
    if (/\s/.test(c) || ignoredMarks.includes(c)) {
      continue;
    }
    folded +=
      c === 'أ' || c === 'إ' || c === 'آ'
        ? 'ا'
        : c === 'ة'
          ? 'ه'
          : c === 'ى'
            ? 'ي'
            : c.toLowerCase();
  }
  return folded;
}

/** Students who may be the one being added (a warning for the desk, never a block). */
async function similar(
  db: SqlExecutor,
  fullName: string | null,
  phone: string | null,
): Promise<SimilarStudent[]> {
  const name = nameKey(fullName);
  const number = normalizePhone(phone);
  if (name.length === 0 && number === null) {
    return [];
  }
  const rows = await db.all<{
    id: number;
    full_name: string;
    phone: string | null;
    grade_name: string;
    is_active: number;
  }>(
    `SELECT s.id, s.full_name, s.phone, g.name AS grade_name, s.is_active
     FROM students s JOIN grades g ON g.id = s.grade_id
     ORDER BY s.is_active DESC, s.full_name, s.id`,
  );
  return rows
    .map((s) => ({
      id: s.id,
      fullName: s.full_name,
      phone: s.phone,
      gradeName: s.grade_name,
      isActive: s.is_active === 1,
      sameName: name.length > 0 && nameKey(s.full_name) === name,
      samePhone: number !== null && s.phone === number,
    }))
    .filter((s) => s.sameName || s.samePhone)
    .slice(0, StudentLimits.maxSimilar);
}

async function setActive(
  ctx: RequestContext,
  id: number,
  active: boolean,
): Promise<Result<StudentView>> {
  const student = await ctx.db.get<{ full_name: string; is_active: number }>(
    'SELECT full_name, is_active FROM students WHERE id = ?',
    [id],
  );
  if (!student) {
    return Results.notFound();
  }
  if ((student.is_active === 1) !== active) {
    await ctx.audit(
      active ? 'students.student_restored' : 'students.student_archived',
      'student',
      id,
      {
        name: student.full_name,
      },
    );
  }
  await ctx.db.run('UPDATE students SET is_active = ?, updated_at = ? WHERE id = ?', [
    active ? 1 : 0,
    ctx.clock.now(),
    id,
  ]);
  if (!active) {
    // An archived student leaves every current group today (or on a future start date).
    const today = ctx.clock.today();
    await ctx.db.run(
      `UPDATE enrollments SET left_on = CASE WHEN enrolled_on > ? THEN enrolled_on ELSE ? END
       WHERE student_id = ? AND left_on IS NULL`,
      [today, today, id],
    );
    await ctx.db.run('DELETE FROM waiting_entries WHERE student_id = ?', [id]);
  }
  return Results.ok((await getStudent(ctx.db, id))!);
}

async function exportList(ctx: RequestContext, query: URLSearchParams) {
  const filters = listQueryOf(query);
  const all = await list(ctx.db, filters, 1, maxExportRows);
  if (all.total > maxExportRows) {
    return tooManyRows();
  }
  const sheet = new CsvSheet(
    'الاسم',
    'الموبايل',
    'الصف',
    'ولي الأمر',
    'موبايل ولي الأمر',
    'المجموعات الحالية',
    'الحالة',
  );
  for (const s of all.items) {
    sheet.add(
      Csv.text(s.fullName),
      Csv.phone(s.phone),
      Csv.text(s.gradeName),
      Csv.text(s.guardianName),
      Csv.phone(s.guardianPhone),
      Csv.number(s.activeGroups),
      Csv.text(s.isActive ? 'نشط' : 'مؤرشف'),
    );
  }
  return csvDownload(ctx, 'students', filters, sheet);
}

export function studentRoutes(router: Router): void {
  router.get('/api/students', { roles: Roles.staff }, async (ctx, _p, req) => {
    const page = Math.min(StudentLimits.maxPage, Math.max(1, queryInt(req.query, 'page') ?? 1));
    const pageSize = Math.min(
      StudentLimits.maxPageSize,
      Math.max(1, queryInt(req.query, 'pageSize') ?? StudentLimits.defaultPageSize),
    );
    return { status: 200, body: await list(ctx.db, listQueryOf(req.query), page, pageSize) };
  });
  router.post('/api/students/export', { roles: Roles.staff }, (ctx, _p, req) =>
    exportList(ctx, req.query),
  );
  router.get('/api/students/similar', { roles: Roles.staff }, async (ctx, _p, req) => ({
    status: 200,
    body: await similar(ctx.db, req.query.get('fullName'), req.query.get('phone')),
  }));
  router.get('/api/students/:id', { roles: Roles.staff }, async (ctx, p) => {
    const student = await getStudent(ctx.db, idParam(p));
    return fromResult(student ? Results.ok(student) : Results.notFound());
  });
  router.post(
    '/api/students',
    { roles: Roles.staff, permissions: [StaffRights.students] },
    async (ctx, _p, req) => fromResult(await save(ctx, null, req.body), true),
  );
  router.put(
    '/api/students/:id',
    { roles: Roles.staff, permissions: [StaffRights.students] },
    async (ctx, p, req) => fromResult(await save(ctx, idParam(p), req.body)),
  );
  router.post('/api/students/:id/archive', { roles: Roles.manager }, async (ctx, p) =>
    fromResult(await setActive(ctx, idParam(p), false)),
  );
  router.post('/api/students/:id/restore', { roles: Roles.manager }, async (ctx, p) =>
    fromResult(await setActive(ctx, idParam(p), true)),
  );
}
