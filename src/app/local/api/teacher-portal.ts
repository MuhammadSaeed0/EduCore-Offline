import { getSession, listSessions, saveSession, type SessionView } from './attendance';
import { earliestMonth, parseMonth } from './billing';
import type { RequestContext } from './context';
import {
  createExam,
  examPage,
  ExamLimits,
  getExam,
  listExams,
  saveResults,
  updateExam,
} from './exams';
import { FeatureKeys } from './features';
import { getGroup, listGroups, type GroupView } from './groups';
import { ApiRequest, ApiResponse, invalid, problem } from './http';
import { bodyOf, isDate, monthStart } from './input';
import { statement } from './payroll';
import { ErrorCodes, Result, Results, fromResult } from './result';
import { Roles, RouteParams, Router, idParam } from './router';
import { listChanges, readPeriod } from './session-changes';

/**
 * Everything a teacher's own account reaches, as the server's TeacherPortalService: their groups,
 * the attendance and marks of those groups, and their own pay (read-only). Every call checks the
 * group or exam is this teacher's; anything else answers 404, as if it did not exist.
 */

interface SignedInTeacher {
  teacherId: number;
  showStudentPhones: boolean;
}

/**
 * The signed-in teacher, read from the database on each request: an account the manager turned
 * off, or a teacher archived, has no access from the next request on.
 */
async function currentTeacher(ctx: RequestContext): Promise<SignedInTeacher | null> {
  const row = await ctx.db.get<{ teacher_id: number; show_student_phones: number }>(
    `SELECT u.teacher_id, u.show_student_phones FROM users u
     JOIN teachers t ON t.id = u.teacher_id AND t.is_active = 1
     WHERE u.id = ? AND u.is_active = 1`,
    [ctx.actor.userId],
  );
  return row
    ? { teacherId: row.teacher_id, showStudentPhones: row.show_student_phones === 1 }
    : null;
}

const noTeacher = (): ApiResponse =>
  problem(403, 'This account has no teacher access.', { code: 'no_teacher' });

async function ownsGroup(ctx: RequestContext, me: SignedInTeacher, groupId: number) {
  return !!(await ctx.db.get(
    'SELECT 1 AS found FROM study_groups WHERE id = ? AND teacher_id = ?',
    [groupId, me.teacherId],
  ));
}

async function ownsExam(ctx: RequestContext, me: SignedInTeacher, examId: number) {
  return !!(await ctx.db.get(
    `SELECT 1 AS found FROM exams x JOIN study_groups g ON g.id = x.group_id
     WHERE x.id = ? AND g.teacher_id = ?`,
    [examId, me.teacherId],
  ));
}

/** A group without its monthly fee. */
function groupView(g: GroupView) {
  const { monthlyFeePiasters: _fee, ...rest } = g;
  return rest;
}

function redacted(me: SignedInTeacher, result: Result<SessionView>): Result<SessionView> {
  return result.status === 'ok' && !me.showStudentPhones
    ? Results.ok({
        ...result.value,
        students: result.value.students.map((s) => ({ ...s, studentPhone: null })),
      })
    : result;
}

/** Everyone ever enrolled in the group: members first, then those who left, by name. */
async function students(ctx: RequestContext, me: SignedInTeacher, groupId: number) {
  const today = ctx.clock.today();
  const rows = await ctx.db.all<{
    id: number;
    full_name: string;
    phone: string | null;
    is_member: number;
    present: number;
    absent: number;
    excused: number;
  }>(
    `SELECT s.id, s.full_name, s.phone,
       EXISTS (SELECT 1 FROM enrollments e WHERE e.group_id = ?1 AND e.student_id = s.id
         AND e.enrolled_on <= ?2 AND (e.left_on IS NULL OR e.left_on >= ?2)) AS is_member,
       (SELECT COUNT(*) FROM attendance_records r JOIN group_sessions gs ON gs.id = r.session_id
         WHERE gs.group_id = ?1 AND r.student_id = s.id AND r.status = 1) AS present,
       (SELECT COUNT(*) FROM attendance_records r JOIN group_sessions gs ON gs.id = r.session_id
         WHERE gs.group_id = ?1 AND r.student_id = s.id AND r.status = 2) AS absent,
       (SELECT COUNT(*) FROM attendance_records r JOIN group_sessions gs ON gs.id = r.session_id
         WHERE gs.group_id = ?1 AND r.student_id = s.id AND r.status = 3) AS excused
     FROM students s
     WHERE s.id IN (SELECT student_id FROM enrollments WHERE group_id = ?1)`,
    [groupId, today],
  );
  return rows
    .map((r) => ({
      studentId: r.id,
      fullName: r.full_name,
      phone: me.showStudentPhones ? r.phone : null,
      isMember: r.is_member === 1,
      present: r.present,
      absent: r.absent,
      excused: r.excused,
    }))
    .sort(
      (a, b) =>
        Number(b.isMember) - Number(a.isMember) ||
        (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0) ||
        a.studentId - b.studentId,
    );
}

/** A student's history in the group; not found unless the student was ever enrolled in it. */
async function student(
  ctx: RequestContext,
  me: SignedInTeacher,
  groupId: number,
  studentId: number,
): Promise<Result<unknown>> {
  if (
    !(await ownsGroup(ctx, me, groupId)) ||
    !(await ctx.db.get('SELECT 1 AS found FROM enrollments WHERE group_id = ? AND student_id = ?', [
      groupId,
      studentId,
    ]))
  ) {
    return Results.notFound();
  }
  const person = (await ctx.db.get<{ full_name: string; phone: string | null }>(
    'SELECT full_name, phone FROM students WHERE id = ?',
    [studentId],
  ))!;
  const groupName = (await ctx.db.get<{ name: string }>(
    'SELECT name FROM study_groups WHERE id = ?',
    [groupId],
  ))!.name;
  const visits = await ctx.db.all<{ session_id: number; date: string; status: number }>(
    `SELECT r.session_id, s.date, r.status FROM attendance_records r
     JOIN group_sessions s ON s.id = r.session_id
     WHERE r.student_id = ? AND s.group_id = ? ORDER BY s.date DESC LIMIT 200`,
    [studentId, groupId],
  );
  const marks = await ctx.db.all<{
    exam_id: number;
    title: string;
    held_on: string;
    max_score: number;
    score: number | null;
    is_absent: number;
  }>(
    `SELECT r.exam_id, x.title, x.held_on, x.max_score, r.score, r.is_absent
     FROM exam_results r JOIN exams x ON x.id = r.exam_id
     WHERE r.student_id = ? AND x.group_id = ? ORDER BY x.held_on DESC, r.exam_id DESC LIMIT ?`,
    [studentId, groupId, ExamLimits.listed],
  );
  return Results.ok({
    studentId,
    fullName: person.full_name,
    phone: me.showStudentPhones ? person.phone : null,
    groupId,
    groupName,
    attendance: visits.map((v) => ({
      sessionId: v.session_id,
      groupId,
      groupName,
      date: v.date,
      status: v.status,
    })),
    exams: marks.map((m) => ({
      examId: m.exam_id,
      groupId,
      groupName,
      title: m.title,
      heldOn: m.held_on,
      maxScore: m.max_score / 100,
      score: m.score === null ? null : m.score / 100,
      isAbsent: m.is_absent === 1,
    })),
  });
}

/** The teacher's own lines of the month's statement and what was paid to them for it. */
async function payroll(ctx: RequestContext, me: SignedInTeacher, month: string) {
  const all = await statement(ctx, month);
  const mine = all.teachers.find((t) => t.teacherId === me.teacherId);
  const payouts = await ctx.db.all<{ number: number; paid_on: string; amount_piasters: number }>(
    `SELECT number, paid_on, amount_piasters FROM teacher_payouts
     WHERE teacher_id = ? AND month = ? AND voided_at IS NULL ORDER BY paid_on, number`,
    [me.teacherId, month],
  );
  const paid = payouts.reduce((s, p) => s + p.amount_piasters, 0);
  const due = mine?.duePiasters ?? 0;
  return {
    month,
    lines: mine?.lines ?? [],
    duePiasters: due,
    paidPiasters: paid,
    remainingPiasters: Math.max(0, due - paid),
    payouts: payouts.map((p) => ({
      number: p.number,
      paidOn: p.paid_on,
      amountPiasters: p.amount_piasters,
    })),
  };
}

type TeacherHandler = (
  ctx: RequestContext,
  me: SignedInTeacher,
  params: RouteParams,
  req: ApiRequest,
) => Promise<ApiResponse>;

/** Answers `no_teacher` for an account turned off or a teacher archived. */
const asTeacher =
  (handler: TeacherHandler) =>
  async (ctx: RequestContext, params: RouteParams, req: ApiRequest): Promise<ApiResponse> => {
    const me = await currentTeacher(ctx);
    return me ? handler(ctx, me, params, req) : noTeacher();
  };

export function teacherPortalRoutes(router: Router): void {
  const teacher = { roles: Roles.teacher };
  const attendance = { ...teacher, features: [FeatureKeys.attendance] };
  const exams = { ...teacher, features: [FeatureKeys.exams] };

  router.get(
    '/api/teacher/groups',
    teacher,
    asTeacher(async (ctx, me) => ({
      status: 200,
      body: (await listGroups(ctx.db, { teacherId: me.teacherId })).map(groupView),
    })),
  );
  router.get(
    '/api/teacher/session-changes',
    teacher,
    asTeacher(async (ctx, me, _p, req) => {
      const period = readPeriod(req);
      return 'status' in period
        ? period
        : { status: 200, body: await listChanges(ctx, { ...period, teacherId: me.teacherId }) };
    }),
  );
  router.get(
    '/api/teacher/groups/:id',
    teacher,
    asTeacher(async (ctx, me, p) => {
      const id = idParam(p);
      const group = (await ownsGroup(ctx, me, id)) ? await getGroup(ctx.db, id) : null;
      return fromResult(group ? Results.ok(groupView(group)) : Results.notFound());
    }),
  );
  router.get(
    '/api/teacher/groups/:id/students',
    teacher,
    asTeacher(async (ctx, me, p) => {
      const id = idParam(p);
      return (await ownsGroup(ctx, me, id))
        ? { status: 200, body: await students(ctx, me, id) }
        : fromResult(Results.notFound());
    }),
  );
  router.get(
    '/api/teacher/groups/:id/students/:studentId',
    teacher,
    asTeacher(async (ctx, me, p) =>
      fromResult(await student(ctx, me, idParam(p), idParam(p, 'studentId'))),
    ),
  );
  router.get(
    '/api/teacher/groups/:id/sessions',
    attendance,
    asTeacher(async (ctx, me, p, req) => {
      const from = req.query.get('from');
      const to = req.query.get('to');
      if (from !== null && !isDate(from)) {
        return invalid('from', ErrorCodes.outOfRange);
      }
      if (to !== null && !isDate(to)) {
        return invalid('to', ErrorCodes.outOfRange);
      }
      const id = idParam(p);
      return fromResult(
        (await ownsGroup(ctx, me, id)) ? await listSessions(ctx, id, from, to) : Results.notFound(),
      );
    }),
  );
  router.get(
    '/api/teacher/groups/:id/sessions/:date',
    attendance,
    asTeacher(async (ctx, me, p) => {
      if (!isDate(p['date'])) {
        return invalid('date', ErrorCodes.outOfRange);
      }
      const id = idParam(p);
      return fromResult(
        (await ownsGroup(ctx, me, id))
          ? redacted(me, await getSession(ctx, id, p['date']))
          : Results.notFound(),
      );
    }),
  );
  router.put(
    '/api/teacher/groups/:id/sessions/:date',
    attendance,
    asTeacher(async (ctx, me, p, req) => {
      if (!isDate(p['date'])) {
        return invalid('date', ErrorCodes.outOfRange);
      }
      const id = idParam(p);
      return fromResult(
        (await ownsGroup(ctx, me, id))
          ? redacted(me, await saveSession(ctx, id, p['date'], req.body))
          : Results.notFound(),
      );
    }),
  );

  router.get(
    '/api/teacher/exams',
    exams,
    asTeacher(async (ctx, me, _p, req) => {
      const { page, pageSize } = examPage(req.query);
      const groupText = req.query.get('groupId');
      const groupId = groupText !== null && /^\d+$/.test(groupText) ? Number(groupText) : null;
      return {
        status: 200,
        body: await listExams(ctx.db, { groupId, teacherId: me.teacherId }, page, pageSize),
      };
    }),
  );
  router.get(
    '/api/teacher/exams/:id',
    exams,
    asTeacher(async (ctx, me, p) => {
      const id = idParam(p);
      const exam = (await ownsExam(ctx, me, id)) ? await getExam(ctx.db, id) : null;
      return fromResult(exam ? Results.ok(exam) : Results.notFound());
    }),
  );
  router.post(
    '/api/teacher/exams',
    exams,
    asTeacher(async (ctx, me, _p, req) => {
      const groupId = bodyOf(req.body)['groupId'];
      if (typeof groupId === 'number' && !(await ownsGroup(ctx, me, groupId))) {
        return fromResult(Results.invalid('groupId', ErrorCodes.notFound));
      }
      return fromResult(await createExam(ctx, req.body), true);
    }),
  );
  router.put(
    '/api/teacher/exams/:id',
    exams,
    asTeacher(async (ctx, me, p, req) => {
      const id = idParam(p);
      return fromResult(
        (await ownsExam(ctx, me, id)) ? await updateExam(ctx, id, req.body) : Results.notFound(),
      );
    }),
  );
  router.put(
    '/api/teacher/exams/:id/results',
    exams,
    asTeacher(async (ctx, me, p, req) => {
      const id = idParam(p);
      return fromResult(
        (await ownsExam(ctx, me, id)) ? await saveResults(ctx, id, req.body) : Results.notFound(),
      );
    }),
  );

  router.get(
    '/api/teacher/payroll',
    { ...teacher, features: [FeatureKeys.teacherPayroll] },
    asTeacher(async (ctx, me, _p, req) => {
      const text = req.query.get('month');
      const month = text === null ? monthStart(ctx.clock.today()) : parseMonth(text);
      if (!month || month < earliestMonth) {
        return invalid('month', ErrorCodes.outOfRange);
      }
      return { status: 200, body: await payroll(ctx, me, month) };
    }),
  );
}
