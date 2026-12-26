import type { SqlExecutor, SqlValue } from '../db/sql';
import type { RequestContext } from './context';
import { bodyOf, dateOrNull, intOr, queryFlag, queryInt, requiredText } from './input';
import { StaffRights } from './permissions';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';
import { nextNumber } from './students';

/** The centre's groups and their enrollments, as the server's GroupService and EnrollmentService. */

export interface ScheduleView {
  day: number;
  /** "HH:mm:ss" */
  startTime: string;
  endTime: string;
}

export interface GroupView {
  id: number;
  name: string;
  subjectId: number;
  subjectName: string;
  gradeId: number;
  gradeName: string;
  teacherId: number;
  teacherName: string;
  monthlyFeePiasters: number;
  isActive: boolean;
  activeStudents: number;
  schedules: ScheduleView[];
  capacity: number | null;
  waiting: number;
}

export interface EnrollmentView {
  id: number;
  studentId: number;
  studentName: string;
  studentPhone: string | null;
  enrolledOn: string;
  leftOn: string | null;
}

export const GroupLimits = {
  name: 150,
  maxSchedules: 14,
  maxMonthlyFeePiasters: 10_000_000,
  maxCapacity: 1000,
};

/** "16:30" or "16:30:00" as "16:30"; null when it is not a time of day. */
export function timeOrNull(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const [h, m, s] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  if (h > 23 || m > 59 || s > 59) {
    return null;
  }
  return `${String(h).padStart(2, '0')}:${match[2]}`;
}

/** A stored "HH:MM" as the server's "HH:mm:ss". */
export const timeView = (time: string): string => `${time}:00`;

interface GroupRow {
  id: number;
  name: string;
  subject_id: number;
  subject_name: string;
  grade_id: number;
  grade_name: string;
  teacher_id: number;
  teacher_name: string;
  monthly_fee_piasters: number;
  is_active: number;
  active_students: number;
  capacity: number | null;
  waiting: number;
}

const groupSelect = `SELECT g.id, g.name, g.subject_id, s.name AS subject_name, g.grade_id,
    gr.name AS grade_name, g.teacher_id, t.full_name AS teacher_name, g.monthly_fee_piasters,
    g.is_active, g.capacity,
    (SELECT COUNT(*) FROM waiting_entries w WHERE w.group_id = g.id) AS waiting,
    (SELECT COUNT(*) FROM enrollments e WHERE e.group_id = g.id AND e.left_on IS NULL) AS active_students
  FROM study_groups g
  JOIN subjects s ON s.id = g.subject_id
  JOIN grades gr ON gr.id = g.grade_id
  JOIN teachers t ON t.id = g.teacher_id`;

async function views(db: SqlExecutor, rows: GroupRow[]): Promise<GroupView[]> {
  if (rows.length === 0) {
    return [];
  }
  const schedules = await db.all<{
    group_id: number;
    day: number;
    start_time: string;
    end_time: string;
  }>(
    `SELECT group_id, day, start_time, end_time FROM group_schedules
     WHERE group_id IN (${rows.map(() => '?').join(', ')}) ORDER BY day, start_time`,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    subjectId: r.subject_id,
    subjectName: r.subject_name,
    gradeId: r.grade_id,
    gradeName: r.grade_name,
    teacherId: r.teacher_id,
    teacherName: r.teacher_name,
    monthlyFeePiasters: r.monthly_fee_piasters,
    isActive: r.is_active === 1,
    activeStudents: r.active_students,
    schedules: schedules
      .filter((s) => s.group_id === r.id)
      .map((s) => ({
        day: s.day,
        startTime: timeView(s.start_time),
        endTime: timeView(s.end_time),
      })),
    capacity: r.capacity,
    waiting: r.waiting,
  }));
}

export async function getGroup(db: SqlExecutor, id: number): Promise<GroupView | null> {
  const rows = await db.all<GroupRow>(`${groupSelect} WHERE g.id = ?`, [id]);
  return (await views(db, rows))[0] ?? null;
}

export interface GroupFilter {
  subjectId?: number | null;
  gradeId?: number | null;
  teacherId?: number | null;
  includeArchived?: boolean;
}

export async function listGroups(db: SqlExecutor, filter: GroupFilter): Promise<GroupView[]> {
  const clauses = ['(? OR g.is_active = 1)'];
  const args: SqlValue[] = [filter.includeArchived ? 1 : 0];
  for (const [column, value] of [
    ['g.subject_id', filter.subjectId],
    ['g.grade_id', filter.gradeId],
    ['g.teacher_id', filter.teacherId],
  ] as const) {
    if (value !== null && value !== undefined) {
      clauses.push(`${column} = ?`);
      args.push(value);
    }
  }
  const rows = await db.all<GroupRow>(
    `${groupSelect} WHERE ${clauses.join(' AND ')} ORDER BY g.name, g.id`,
    args,
  );
  return views(db, rows);
}

async function checkReference(
  db: SqlExecutor,
  table: string,
  id: number,
  field: string,
  unchanged: boolean,
  errors: ValidationErrors,
): Promise<void> {
  const row = await db.get<{ is_active: number }>(`SELECT is_active FROM ${table} WHERE id = ?`, [
    id,
  ]);
  if (!row) {
    errors.add(field, ErrorCodes.notFound);
  } else if (row.is_active === 0 && !unchanged) {
    errors.add(field, ErrorCodes.archived);
  }
}

async function save(
  ctx: RequestContext,
  id: number | null,
  body: unknown,
): Promise<Result<GroupView>> {
  const current =
    id === null
      ? null
      : await ctx.db.get<{ subject_id: number; grade_id: number; teacher_id: number }>(
          'SELECT subject_id, grade_id, teacher_id FROM study_groups WHERE id = ?',
          [id],
        );
  if (id !== null && !current) {
    return Results.notFound();
  }
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const name = requiredText(input['name'], GroupLimits.name, 'name', errors);
  const fee = intOr(input['monthlyFeePiasters']);
  if (fee < 0 || fee > GroupLimits.maxMonthlyFeePiasters) {
    errors.add('monthlyFee', ErrorCodes.outOfRange);
  }
  const rawCapacity = input['capacity'] ?? null;
  const capacity = rawCapacity === null ? null : intOr(rawCapacity);
  if (capacity !== null && (capacity < 1 || capacity > GroupLimits.maxCapacity)) {
    errors.add('capacity', ErrorCodes.outOfRange);
  }
  const rawSchedules = Array.isArray(input['schedules']) ? (input['schedules'] as unknown[]) : [];
  if (rawSchedules.length > GroupLimits.maxSchedules) {
    errors.add('schedules', ErrorCodes.tooMany);
  }
  const schedules: { day: number; start: string; end: string }[] = [];
  let badTimes = false;
  for (const raw of rawSchedules) {
    const s = bodyOf(raw);
    const day = intOr(s['day'], -1);
    const start = timeOrNull(s['startTime']);
    const end = timeOrNull(s['endTime']);
    if (day < 0 || day > 6 || !start || !end || end <= start) {
      badTimes = true;
    } else {
      schedules.push({ day, start, end });
    }
  }
  if (badTimes) {
    errors.add('schedules', ErrorCodes.invalidTimes);
  }
  const subjectId = intOr(input['subjectId']);
  const gradeId = intOr(input['gradeId']);
  const teacherId = intOr(input['teacherId']);
  await checkReference(
    ctx.db,
    'subjects',
    subjectId,
    'subjectId',
    current?.subject_id === subjectId,
    errors,
  );
  await checkReference(ctx.db, 'grades', gradeId, 'gradeId', current?.grade_id === gradeId, errors);
  await checkReference(
    ctx.db,
    'teachers',
    teacherId,
    'teacherId',
    current?.teacher_id === teacherId,
    errors,
  );
  if (errors.any) {
    return Results.invalidMany(errors);
  }

  const now = ctx.clock.now();
  let groupId = id;
  if (groupId === null) {
    groupId = (
      await ctx.db.run(
        `INSERT INTO study_groups (number, name, subject_id, grade_id, teacher_id, monthly_fee_piasters, capacity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          await nextNumber(ctx.db, 'study_groups'),
          name,
          subjectId,
          gradeId,
          teacherId,
          fee,
          capacity,
          now,
        ],
      )
    ).lastId;
  } else {
    await ctx.db.run(
      `UPDATE study_groups SET name = ?, subject_id = ?, grade_id = ?, teacher_id = ?,
         monthly_fee_piasters = ?, capacity = ?, updated_at = ? WHERE id = ?`,
      [name, subjectId, gradeId, teacherId, fee, capacity, now, groupId],
    );
    // The schedule is replaced as a whole.
    await ctx.db.run('DELETE FROM group_schedules WHERE group_id = ?', [groupId]);
  }
  schedules.sort((a, b) => a.day - b.day || a.start.localeCompare(b.start));
  for (const s of schedules) {
    await ctx.db.run(
      'INSERT INTO group_schedules (group_id, day, start_time, end_time) VALUES (?, ?, ?, ?)',
      [groupId, s.day, s.start, s.end],
    );
  }
  const view = (await getGroup(ctx.db, groupId))!;
  if (id === null) {
    await ctx.audit('students.group_created', 'group', groupId, {
      name,
      teacher: view.teacherName,
      subject: view.subjectName,
      grade: view.gradeName,
      monthlyFeePiasters: fee,
      capacity,
    });
  }
  return Results.ok(view);
}

async function setActive(
  ctx: RequestContext,
  id: number,
  active: boolean,
): Promise<Result<GroupView>> {
  const group = await ctx.db.get<{ name: string; is_active: number }>(
    'SELECT name, is_active FROM study_groups WHERE id = ?',
    [id],
  );
  if (!group) {
    return Results.notFound();
  }
  if ((group.is_active === 1) !== active) {
    await ctx.audit(active ? 'students.group_restored' : 'students.group_archived', 'group', id, {
      name: group.name,
    });
  }
  await ctx.db.run('UPDATE study_groups SET is_active = ?, updated_at = ? WHERE id = ?', [
    active ? 1 : 0,
    ctx.clock.now(),
    id,
  ]);
  return Results.ok((await getGroup(ctx.db, id))!);
}

// Enrollments.

/** Every seat of the group is taken; a group without a limit is never full. */
export async function isFull(db: SqlExecutor, groupId: number): Promise<boolean> {
  const group = await db.get<{ is_full: number }>(
    `SELECT capacity IS NOT NULL AND capacity <= (SELECT COUNT(*) FROM enrollments e
       WHERE e.group_id = g.id AND e.left_on IS NULL) AS is_full
     FROM study_groups g WHERE g.id = ?`,
    [groupId],
  );
  return group?.is_full === 1;
}

async function listEnrollments(
  db: SqlExecutor,
  groupId: number,
  includeEnded: boolean,
): Promise<Result<EnrollmentView[]>> {
  if (!(await db.get('SELECT 1 AS found FROM study_groups WHERE id = ?', [groupId]))) {
    return Results.notFound();
  }
  const rows = await db.all<{
    id: number;
    student_id: number;
    full_name: string;
    phone: string | null;
    enrolled_on: string;
    left_on: string | null;
  }>(
    `SELECT e.id, e.student_id, s.full_name, s.phone, e.enrolled_on, e.left_on
     FROM enrollments e JOIN students s ON s.id = e.student_id
     WHERE e.group_id = ? AND (? OR e.left_on IS NULL)
     ORDER BY e.left_on IS NOT NULL, s.full_name, e.id`,
    [groupId, includeEnded ? 1 : 0],
  );
  return Results.ok(
    rows.map((r) => ({
      id: r.id,
      studentId: r.student_id,
      studentName: r.full_name,
      studentPhone: r.phone,
      enrolledOn: r.enrolled_on,
      leftOn: r.left_on,
    })),
  );
}

export async function enroll(
  ctx: RequestContext,
  groupId: number,
  studentId: number,
  enrolledOn: string | null,
): Promise<Result<EnrollmentView>> {
  const group = await ctx.db.get<{ name: string; is_active: number }>(
    'SELECT name, is_active FROM study_groups WHERE id = ?',
    [groupId],
  );
  if (!group) {
    return Results.notFound();
  }
  const errors = new ValidationErrors();
  if (group.is_active === 0) {
    errors.add('groupId', ErrorCodes.archived);
  }
  const student = await ctx.db.get<{ full_name: string; phone: string | null; is_active: number }>(
    'SELECT full_name, phone, is_active FROM students WHERE id = ?',
    [studentId],
  );
  if (!student) {
    errors.add('studentId', ErrorCodes.notFound);
  } else if (student.is_active === 0) {
    errors.add('studentId', ErrorCodes.archived);
  }
  if (errors.any || !student) {
    return Results.invalidMany(errors);
  }
  if (
    await ctx.db.get(
      'SELECT 1 AS found FROM enrollments WHERE group_id = ? AND student_id = ? AND left_on IS NULL',
      [groupId, studentId],
    )
  ) {
    return Results.conflict('studentId', ErrorCodes.alreadyEnrolled);
  }
  if (await isFull(ctx.db, groupId)) {
    return Results.conflict('groupId', ErrorCodes.groupFull);
  }
  const day = enrolledOn ?? ctx.clock.today();
  const id = (
    await ctx.db.run(
      'INSERT INTO enrollments (student_id, group_id, enrolled_on, created_at) VALUES (?, ?, ?, ?)',
      [studentId, groupId, day, ctx.clock.now()],
    )
  ).lastId;
  const waited = await ctx.db.get<{ id: number }>(
    'SELECT id FROM waiting_entries WHERE group_id = ? AND student_id = ?',
    [groupId, studentId],
  );
  if (waited) {
    await ctx.db.run('DELETE FROM waiting_entries WHERE id = ?', [waited.id]);
  }
  await ctx.audit('students.enrolled', 'enrollment', id, {
    studentName: student.full_name,
    group: group.name,
    enrolledOn: day,
    ...(waited ? { fromWaitingList: true } : {}),
  });
  return Results.ok({
    id,
    studentId,
    studentName: student.full_name,
    studentPhone: student.phone,
    enrolledOn: day,
    leftOn: null,
  });
}

async function endEnrollment(
  ctx: RequestContext,
  groupId: number,
  enrollmentId: number,
  leftOn: string | null,
): Promise<Result<EnrollmentView>> {
  const e = await ctx.db.get<{
    student_id: number;
    full_name: string;
    phone: string | null;
    enrolled_on: string;
    left_on: string | null;
  }>(
    `SELECT e.student_id, s.full_name, s.phone, e.enrolled_on, e.left_on
     FROM enrollments e JOIN students s ON s.id = e.student_id
     WHERE e.id = ? AND e.group_id = ?`,
    [enrollmentId, groupId],
  );
  if (!e) {
    return Results.notFound();
  }
  if (e.left_on !== null) {
    return Results.conflict('enrollmentId', ErrorCodes.alreadyEnded);
  }
  const end = leftOn ?? ctx.clock.today();
  if (end < e.enrolled_on) {
    return Results.invalid('leftOn', ErrorCodes.beforeStart);
  }
  await ctx.db.run('UPDATE enrollments SET left_on = ? WHERE id = ?', [end, enrollmentId]);
  await ctx.audit('students.enrollment_ended', 'enrollment', enrollmentId, {
    groupId,
    studentId: e.student_id,
    studentName: e.full_name,
    leftOn: end,
  });
  return Results.ok({
    id: enrollmentId,
    studentId: e.student_id,
    studentName: e.full_name,
    studentPhone: e.phone,
    enrolledOn: e.enrolled_on,
    leftOn: end,
  });
}

export function groupRoutes(router: Router): void {
  const groupsGate = { roles: Roles.staff, permissions: [StaffRights.groups] };
  const studentsGate = { roles: Roles.staff, permissions: [StaffRights.students] };

  router.get('/api/groups', { roles: Roles.staff }, async (ctx, _p, req) => ({
    status: 200,
    body: await listGroups(ctx.db, {
      subjectId: queryInt(req.query, 'subjectId'),
      gradeId: queryInt(req.query, 'gradeId'),
      teacherId: queryInt(req.query, 'teacherId'),
      includeArchived: queryFlag(req.query, 'includeArchived'),
    }),
  }));
  router.get('/api/groups/:id', { roles: Roles.staff }, async (ctx, p) => {
    const group = await getGroup(ctx.db, idParam(p));
    return fromResult(group ? Results.ok(group) : Results.notFound());
  });
  router.post('/api/groups', groupsGate, async (ctx, _p, req) =>
    fromResult(await save(ctx, null, req.body), true),
  );
  router.put('/api/groups/:id', groupsGate, async (ctx, p, req) =>
    fromResult(await save(ctx, idParam(p), req.body)),
  );
  router.post('/api/groups/:id/archive', groupsGate, async (ctx, p) =>
    fromResult(await setActive(ctx, idParam(p), false)),
  );
  router.post('/api/groups/:id/restore', groupsGate, async (ctx, p) =>
    fromResult(await setActive(ctx, idParam(p), true)),
  );
  router.get('/api/groups/:id/enrollments', { roles: Roles.staff }, async (ctx, p, req) =>
    fromResult(await listEnrollments(ctx.db, idParam(p), queryFlag(req.query, 'includeEnded'))),
  );
  router.post('/api/groups/:id/enrollments', studentsGate, async (ctx, p, req) => {
    const input = bodyOf(req.body);
    return fromResult(
      await enroll(ctx, idParam(p), intOr(input['studentId']), dateOrNull(input['enrolledOn'])),
      true,
    );
  });
  router.post('/api/groups/:id/enrollments/:enrollmentId/end', studentsGate, async (ctx, p, req) =>
    fromResult(
      await endEnrollment(
        ctx,
        idParam(p),
        idParam(p, 'enrollmentId'),
        dateOrNull(bodyOf(req.body)['leftOn']),
      ),
    ),
  );
}
