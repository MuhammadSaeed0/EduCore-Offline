import type { SqlExecutor, SqlValue } from '../db/sql';
import { onDay } from './attendance';
import { earliestMonth } from './billing';
import type { RequestContext } from './context';
import { FeatureKeys } from './features';
import { noContent } from './http';
import { bodyOf, dateOrNull, inList, intOrNull, queryInt, requiredText } from './input';
import { StaffRights } from './permissions';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/**
 * Exams per group and their results, as the server's ExamService. Students who were in the
 * group on the exam day can have a result, and only once the day has come. Marks are stored
 * in hundredths and shown as numbers with up to two decimals.
 */

export const ExamLimits = { title: 100, maxScore: 1000, listed: 200 };
const maxPage = 100_000;

/** A mark as hundredths; null when it is not a number with at most two decimals. */
function hundredths(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const scaled = Math.round(value * 100);
  return Math.abs(value * 100 - scaled) < 1e-6 ? scaled : null;
}

const points = (stored: number): number => stored / 100;

/** An average of hundredths as points, rounded to two decimals. */
const average = (stored: number | null): number | null =>
  stored === null ? null : Math.round(stored) / 100;

function oneYearAfter(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10);
}

export interface ExamSummary {
  id: number;
  groupId: number;
  groupName: string;
  title: string;
  heldOn: string;
  maxScore: number;
  sat: number;
  absent: number;
  average: number | null;
}

/** Exams newest first; `teacherId` keeps a teacher's own groups. */
export async function listExams(
  db: SqlExecutor,
  query: { groupId: number | null; teacherId?: number | null },
  page: number,
  pageSize: number,
): Promise<{ items: ExamSummary[]; total: number; page: number; pageSize: number }> {
  const clauses: string[] = ['1 = 1'];
  const args: SqlValue[] = [];
  if (query.groupId !== null) {
    clauses.push('x.group_id = ?');
    args.push(query.groupId);
  }
  if (query.teacherId !== null && query.teacherId !== undefined) {
    clauses.push('g.teacher_id = ?');
    args.push(query.teacherId);
  }
  const from = `FROM exams x JOIN study_groups g ON g.id = x.group_id WHERE ${clauses.join(' AND ')}`;
  const total = (await db.get<{ n: number }>(`SELECT COUNT(*) AS n ${from}`, args))?.n ?? 0;
  const rows = await db.all<{
    id: number;
    group_id: number;
    group_name: string;
    title: string;
    held_on: string;
    max_score: number;
    sat: number;
    absent: number;
    average: number | null;
  }>(
    `SELECT x.id, x.group_id, g.name AS group_name, x.title, x.held_on, x.max_score,
            (SELECT COUNT(*) FROM exam_results r WHERE r.exam_id = x.id AND r.is_absent = 0) AS sat,
            (SELECT COUNT(*) FROM exam_results r WHERE r.exam_id = x.id AND r.is_absent = 1) AS absent,
            (SELECT AVG(r.score) FROM exam_results r WHERE r.exam_id = x.id AND r.is_absent = 0) AS average
     ${from}
     ORDER BY x.held_on DESC, x.id DESC LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      groupId: r.group_id,
      groupName: r.group_name,
      title: r.title,
      heldOn: r.held_on,
      maxScore: points(r.max_score),
      sat: r.sat,
      absent: r.absent,
      average: average(r.average),
    })),
    total,
    page,
    pageSize,
  };
}

/** The exam and one row per student who can have a result (members on the day, plus anyone marked). */
export async function getExam(db: SqlExecutor, id: number): Promise<unknown | null> {
  const exam = await db.get<{
    id: number;
    group_id: number;
    group_name: string;
    title: string;
    held_on: string;
    max_score: number;
  }>(
    `SELECT x.id, x.group_id, g.name AS group_name, x.title, x.held_on, x.max_score
     FROM exams x JOIN study_groups g ON g.id = x.group_id WHERE x.id = ?`,
    [id],
  );
  if (!exam) {
    return null;
  }
  const rows = await db.all<{
    id: number;
    full_name: string;
    score: number | null;
    is_absent: number | null;
  }>(
    `SELECT s.id, s.full_name, r.score, r.is_absent
     FROM students s
     LEFT JOIN exam_results r ON r.exam_id = ? AND r.student_id = s.id
     WHERE s.id IN (
       SELECT e.student_id FROM enrollments e WHERE e.group_id = ? AND ${onDay}
       UNION SELECT student_id FROM exam_results WHERE exam_id = ?)
     ORDER BY s.full_name, s.id`,
    [exam.id, exam.group_id, exam.held_on, exam.held_on, exam.id],
  );
  return {
    id: exam.id,
    groupId: exam.group_id,
    groupName: exam.group_name,
    title: exam.title,
    heldOn: exam.held_on,
    maxScore: points(exam.max_score),
    students: rows.map((r) => ({
      studentId: r.id,
      studentName: r.full_name,
      score: r.score === null ? null : points(r.score),
      isAbsent: r.is_absent === 1,
    })),
  };
}

function readExam(ctx: RequestContext, input: Record<string, unknown>, errors: ValidationErrors) {
  const title = requiredText(input['title'], ExamLimits.title, 'title', errors);
  const heldOn = dateOrNull(input['heldOn']);
  if (heldOn === null) {
    errors.add('heldOn', ErrorCodes.required);
  } else if (heldOn < earliestMonth || heldOn > oneYearAfter(ctx.clock.today())) {
    // Exams can be set up ahead, but not more than a year ahead.
    errors.add('heldOn', ErrorCodes.outOfRange);
  }
  let maxScore: number | null = null;
  if (input['maxScore'] === null || input['maxScore'] === undefined) {
    errors.add('maxScore', ErrorCodes.required);
  } else {
    maxScore = hundredths(input['maxScore']);
    if (maxScore === null || maxScore <= 0 || maxScore > ExamLimits.maxScore * 100) {
      errors.add('maxScore', ErrorCodes.outOfRange);
      maxScore = null;
    }
  }
  return { title, heldOn: heldOn ?? '', maxScore: maxScore ?? 0 };
}

export async function createExam(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const exam = readExam(ctx, input, errors);
  const groupId = intOrNull(input['groupId']);
  const group =
    groupId === null
      ? undefined
      : await ctx.db.get<{ id: number; name: string; is_active: number }>(
          'SELECT id, name, is_active FROM study_groups WHERE id = ?',
          [groupId],
        );
  if (groupId === null) {
    errors.add('groupId', ErrorCodes.required);
  } else if (!group) {
    errors.add('groupId', ErrorCodes.notFound);
  } else if (group.is_active !== 1) {
    errors.add('groupId', ErrorCodes.archived);
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const { lastId } = await ctx.db.run(
    'INSERT INTO exams (group_id, title, held_on, max_score, created_at) VALUES (?, ?, ?, ?, ?)',
    [group!.id, exam.title, exam.heldOn, exam.maxScore, ctx.clock.now()],
  );
  await ctx.audit('exams.created', 'exam', lastId, {
    group: group!.name,
    title: exam.title,
    heldOn: exam.heldOn,
    maxScore: points(exam.maxScore),
  });
  return Results.ok(await getExam(ctx.db, lastId));
}

/** Changes the title, day or full mark; the group stays. */
export async function updateExam(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<unknown>> {
  const current = await ctx.db.get<{ group_id: number; group_name: string }>(
    `SELECT x.group_id, g.name AS group_name FROM exams x JOIN study_groups g ON g.id = x.group_id
     WHERE x.id = ?`,
    [id],
  );
  if (!current) {
    return Results.notFound();
  }
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const exam = readExam(ctx, input, errors);
  const groupId = intOrNull(input['groupId']);
  if (groupId !== null && groupId !== current.group_id) {
    errors.add('groupId', ErrorCodes.outOfRange);
  }
  if (
    exam.maxScore > 0 &&
    (await ctx.db.get('SELECT 1 AS found FROM exam_results WHERE exam_id = ? AND score > ?', [
      id,
      exam.maxScore,
    ]))
  ) {
    errors.add('maxScore', ErrorCodes.belowScores);
  }
  if (
    exam.heldOn > ctx.clock.today() &&
    (await ctx.db.get('SELECT 1 AS found FROM exam_results WHERE exam_id = ?', [id]))
  ) {
    errors.add('heldOn', ErrorCodes.inFuture);
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  await ctx.db.run(
    'UPDATE exams SET title = ?, held_on = ?, max_score = ?, updated_at = ? WHERE id = ?',
    [exam.title, exam.heldOn, exam.maxScore, ctx.clock.now(), id],
  );
  await ctx.audit('exams.updated', 'exam', id, {
    group: current.group_name,
    title: exam.title,
    heldOn: exam.heldOn,
    maxScore: points(exam.maxScore),
  });
  return Results.ok(await getExam(ctx.db, id));
}

/** Deletes the exam with its results. */
async function deleteExam(ctx: RequestContext, id: number): Promise<Result<true>> {
  const exam = await ctx.db.get<{ title: string; held_on: string; group_name: string }>(
    `SELECT x.title, x.held_on, g.name AS group_name FROM exams x
     JOIN study_groups g ON g.id = x.group_id WHERE x.id = ?`,
    [id],
  );
  if (!exam) {
    return Results.notFound();
  }
  const results =
    (
      await ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM exam_results WHERE exam_id = ?', [
        id,
      ])
    )?.n ?? 0;
  await ctx.audit('exams.deleted', 'exam', id, {
    group: exam.group_name,
    title: exam.title,
    heldOn: exam.held_on,
    results,
  });
  await ctx.db.run('DELETE FROM exam_results WHERE exam_id = ?', [id]);
  await ctx.db.run('DELETE FROM exams WHERE id = ?', [id]);
  return Results.ok(true);
}

/** Replaces the exam's results: students left out lose theirs. */
export async function saveResults(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<unknown>> {
  const exam = await ctx.db.get<{
    group_id: number;
    group_name: string;
    title: string;
    held_on: string;
    max_score: number;
  }>(
    `SELECT x.group_id, g.name AS group_name, x.title, x.held_on, x.max_score
     FROM exams x JOIN study_groups g ON g.id = x.group_id WHERE x.id = ?`,
    [id],
  );
  if (!exam) {
    return Results.notFound();
  }
  const errors = new ValidationErrors();
  if (exam.held_on > ctx.clock.today()) {
    errors.add('heldOn', ErrorCodes.inFuture);
  }
  const input = bodyOf(body)['results'];
  const results = (Array.isArray(input) ? input : []).map((r) => {
    const row = bodyOf(r);
    const isAbsent = row['isAbsent'] === true;
    const raw = row['score'];
    return {
      studentId: intOrNull(row['studentId']) ?? 0,
      isAbsent,
      hasScore: raw !== null && raw !== undefined,
      score: hundredths(raw),
    };
  });
  if (new Set(results.map((r) => r.studentId)).size !== results.length) {
    errors.add('results', ErrorCodes.duplicated);
  }
  if (
    results.some((r) =>
      r.isAbsent ? r.hasScore : r.score === null || r.score < 0 || r.score > exam.max_score,
    )
  ) {
    errors.add('results', ErrorCodes.outOfRange);
  }
  const requested = [...new Set(results.map((r) => r.studentId))];
  if (requested.length > 0) {
    const allowed = new Set(
      (
        await ctx.db.all<{ student_id: number }>(
          `SELECT e.student_id FROM enrollments e
           WHERE e.group_id = ? AND e.student_id IN ${inList(requested)} AND ${onDay}
           UNION SELECT student_id FROM exam_results WHERE exam_id = ?`,
          [exam.group_id, ...requested, exam.held_on, exam.held_on, id],
        )
      ).map((r) => r.student_id),
    );
    if (requested.some((s) => !allowed.has(s))) {
      errors.add('results', ErrorCodes.notEnrolled);
    }
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  await ctx.db.run('DELETE FROM exam_results WHERE exam_id = ?', [id]);
  for (const r of results) {
    await ctx.db.run(
      'INSERT INTO exam_results (exam_id, student_id, score, is_absent) VALUES (?, ?, ?, ?)',
      [id, r.studentId, r.isAbsent ? null : r.score, r.isAbsent ? 1 : 0],
    );
  }
  await ctx.audit('exams.results_saved', 'exam', id, {
    group: exam.group_name,
    title: exam.title,
    sat: results.filter((r) => !r.isAbsent).length,
    absent: results.filter((r) => r.isAbsent).length,
  });
  return Results.ok(await getExam(ctx.db, id));
}

/** A student's results, newest first (at most 200). */
async function studentExams(db: SqlExecutor, studentId: number): Promise<Result<unknown>> {
  if (!(await db.get('SELECT 1 AS found FROM students WHERE id = ?', [studentId]))) {
    return Results.notFound();
  }
  const rows = await db.all<{
    exam_id: number;
    group_id: number;
    group_name: string;
    title: string;
    held_on: string;
    max_score: number;
    score: number | null;
    is_absent: number;
  }>(
    `SELECT r.exam_id, x.group_id, g.name AS group_name, x.title, x.held_on, x.max_score, r.score, r.is_absent
     FROM exam_results r JOIN exams x ON x.id = r.exam_id JOIN study_groups g ON g.id = x.group_id
     WHERE r.student_id = ? ORDER BY x.held_on DESC, r.exam_id DESC LIMIT ?`,
    [studentId, ExamLimits.listed],
  );
  return Results.ok(
    rows.map((r) => ({
      examId: r.exam_id,
      groupId: r.group_id,
      groupName: r.group_name,
      title: r.title,
      heldOn: r.held_on,
      maxScore: points(r.max_score),
      score: r.score === null ? null : points(r.score),
      isAbsent: r.is_absent === 1,
    })),
  );
}

export function examPage(query: URLSearchParams) {
  return {
    page: Math.min(maxPage, Math.max(1, queryInt(query, 'page') ?? 1)),
    pageSize: Math.min(200, Math.max(1, queryInt(query, 'pageSize') ?? 50)),
  };
}

export function examRoutes(router: Router): void {
  const staff = { roles: Roles.staff, features: [FeatureKeys.exams] };
  const marks = { ...staff, permissions: [StaffRights.exams] };

  router.get('/api/exams', staff, async (ctx, _p, req) => {
    const { page, pageSize } = examPage(req.query);
    return {
      status: 200,
      body: await listExams(ctx.db, { groupId: queryInt(req.query, 'groupId') }, page, pageSize),
    };
  });
  router.get('/api/exams/:id', staff, async (ctx, p) => {
    const exam = await getExam(ctx.db, idParam(p));
    return fromResult(exam ? Results.ok(exam) : Results.notFound());
  });
  router.post('/api/exams', marks, async (ctx, _p, req) =>
    fromResult(await createExam(ctx, req.body), true),
  );
  router.put('/api/exams/:id', marks, async (ctx, p, req) =>
    fromResult(await updateExam(ctx, idParam(p), req.body)),
  );
  router.delete(
    '/api/exams/:id',
    { roles: Roles.manager, features: [FeatureKeys.exams] },
    async (ctx, p) => {
      const result = await deleteExam(ctx, idParam(p));
      return result.status === 'ok' ? noContent() : fromResult(result);
    },
  );
  router.put('/api/exams/:id/results', marks, async (ctx, p, req) =>
    fromResult(await saveResults(ctx, idParam(p), req.body)),
  );
  router.get('/api/students/:id/exams', staff, async (ctx, p) =>
    fromResult(await studentExams(ctx.db, idParam(p))),
  );
}
