import type { SqlExecutor } from '../db/sql';
import type { RequestContext } from './context';
import { Csv, CsvSheet, csvDownload, maxExportRows, tooManyRows } from './csv';
import { FeatureKeys } from './features';
import { ApiResponse, invalid } from './http';
import {
  addDays,
  addMonths,
  bodyOf,
  inList,
  intOr,
  isDate,
  monthStart,
  optionalText,
  queryFlag,
  queryInt,
} from './input';
import { StaffRights } from './permissions';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';
import { SessionChangeView, changesOnDay } from './session-changes';

/** Attendance sheets, cards and the absence report, as the server's attendance services. */

export const AttendanceStatus = { present: 1, absent: 2, excused: 3 } as const;

export interface AttendanceRow {
  studentId: number;
  studentName: string;
  studentPhone: string | null;
  status: number | null;
}

export interface SessionView {
  groupId: number;
  groupName: string;
  date: string;
  exists: boolean;
  notes: string | null;
  students: AttendanceRow[];
  cancellation: SessionChangeView | null;
  makeUp: SessionChangeView | null;
}

const maxListed = 200;
const notesMaxLength = 500;

/** SQL for "the enrollment `e` covers the day `?`". */
export const onDay = 'e.enrolled_on <= ? AND (e.left_on IS NULL OR e.left_on >= ?)';

export async function getSession(
  ctx: RequestContext,
  groupId: number,
  date: string,
): Promise<Result<SessionView>> {
  const group = await ctx.db.get<{ name: string }>('SELECT name FROM study_groups WHERE id = ?', [
    groupId,
  ]);
  if (!group) {
    return Results.notFound();
  }
  if (date > ctx.clock.today()) {
    return Results.invalid('date', ErrorCodes.inFuture);
  }
  const session = await ctx.db.get<{ id: number; notes: string | null }>(
    'SELECT id, notes FROM group_sessions WHERE group_id = ? AND date = ?',
    [groupId, date],
  );
  const recorded = new Map<number, number>();
  if (session) {
    for (const r of await ctx.db.all<{ student_id: number; status: number }>(
      'SELECT student_id, status FROM attendance_records WHERE session_id = ?',
      [session.id],
    )) {
      recorded.set(r.student_id, r.status);
    }
  }
  // Members on that day, plus anyone already recorded (e.g. an enrollment changed afterwards).
  const members = await ctx.db.all<{ student_id: number }>(
    `SELECT DISTINCT e.student_id FROM enrollments e WHERE e.group_id = ? AND ${onDay}`,
    [groupId, date, date],
  );
  const ids = [...new Set([...members.map((m) => m.student_id), ...recorded.keys()])];
  const students =
    ids.length === 0
      ? []
      : await ctx.db.all<{ id: number; full_name: string; phone: string | null }>(
          `SELECT id, full_name, phone FROM students WHERE id IN ${inList(ids)} ORDER BY full_name, id`,
          ids,
        );
  return Results.ok({
    groupId,
    groupName: group.name,
    date,
    exists: !!session,
    notes: session?.notes ?? null,
    students: students.map((s) => ({
      studentId: s.id,
      studentName: s.full_name,
      studentPhone: s.phone,
      status: recorded.get(s.id) ?? null,
    })),
    ...(await changesOnDay(ctx.db, groupId, date)),
  });
}

/** Whether the group does not meet that day: cancelled, and not moved to another time of the day. */
async function isCancelled(ctx: RequestContext, groupId: number, date: string): Promise<boolean> {
  const { cancellation, makeUp } = await changesOnDay(ctx.db, groupId, date);
  return cancellation !== null && makeUp === null;
}

/** Creates or replaces the day's sheet: students left out lose their record. */
export async function saveSession(
  ctx: RequestContext,
  groupId: number,
  date: string,
  body: unknown,
): Promise<Result<SessionView>> {
  const group = await ctx.db.get<{ name: string; is_active: number }>(
    'SELECT name, is_active FROM study_groups WHERE id = ?',
    [groupId],
  );
  if (!group) {
    return Results.notFound();
  }
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  if (date > ctx.clock.today()) {
    errors.add('date', ErrorCodes.inFuture);
  } else if (await isCancelled(ctx, groupId, date)) {
    errors.add('date', ErrorCodes.sessionCancelled);
  }
  const notes = optionalText(input['notes'], notesMaxLength, 'notes', errors);
  const records = (Array.isArray(input['records']) ? (input['records'] as unknown[]) : []).map(
    (r) => ({ studentId: intOr(bodyOf(r)['studentId']), status: intOr(bodyOf(r)['status']) }),
  );
  if (records.some((r) => r.status < 1 || r.status > 3)) {
    errors.add('records', ErrorCodes.outOfRange);
  }
  if (new Set(records.map((r) => r.studentId)).size !== records.length) {
    errors.add('records', ErrorCodes.duplicated);
  }
  const session = await ctx.db.get<{ id: number }>(
    'SELECT id FROM group_sessions WHERE group_id = ? AND date = ?',
    [groupId, date],
  );
  if (!session && group.is_active === 0) {
    errors.add('groupId', ErrorCodes.archived);
  }
  const requested = [...new Set(records.map((r) => r.studentId))];
  if (requested.length > 0) {
    const members = await ctx.db.all<{ student_id: number }>(
      `SELECT DISTINCT e.student_id FROM enrollments e
       WHERE e.group_id = ? AND e.student_id IN ${inList(requested)} AND ${onDay}`,
      [groupId, ...requested, date, date],
    );
    if (members.length !== requested.length) {
      errors.add('records', ErrorCodes.notEnrolled);
    }
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }

  const now = ctx.clock.now();
  let sessionId = session?.id;
  if (sessionId === undefined) {
    sessionId = (
      await ctx.db.run(
        'INSERT INTO group_sessions (group_id, date, notes, created_at) VALUES (?, ?, ?, ?)',
        [groupId, date, notes, now],
      )
    ).lastId;
  } else {
    await ctx.db.run('UPDATE group_sessions SET notes = ?, updated_at = ? WHERE id = ?', [
      notes,
      now,
      sessionId,
    ]);
    await ctx.db.run(
      `DELETE FROM attendance_records WHERE session_id = ?${
        requested.length > 0 ? ` AND student_id NOT IN ${inList(requested)}` : ''
      }`,
      [sessionId, ...requested],
    );
  }
  for (const r of records) {
    await ctx.db.run(
      `INSERT INTO attendance_records (session_id, student_id, status) VALUES (?, ?, ?)
       ON CONFLICT (session_id, student_id) DO UPDATE SET status = excluded.status`,
      [sessionId, r.studentId, r.status],
    );
  }
  await ctx.audit('students.attendance_saved', 'group', groupId, {
    group: group.name,
    date,
    present: records.filter((r) => r.status === AttendanceStatus.present).length,
    absent: records.filter((r) => r.status === AttendanceStatus.absent).length,
    excused: records.filter((r) => r.status === AttendanceStatus.excused).length,
  });
  return getSession(ctx, groupId, date);
}

/** Reads a card code "15-3" (Arabic digits allowed, spaces ignored); null when it is not one. */
export function readCardCode(text: unknown): { student: number; group: number } | null {
  if (typeof text !== 'string' || !text.trim()) {
    return null;
  }
  let normalised = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch >= '0' && ch <= '9') {
      normalised += ch;
    } else if (code >= 0x0660 && code <= 0x0669) {
      normalised += String(code - 0x0660);
    } else if (code >= 0x06f0 && code <= 0x06f9) {
      normalised += String(code - 0x06f0);
    } else if (ch === '-') {
      normalised += '-';
    } else if (!/\s/.test(ch)) {
      return null;
    }
  }
  const parts = normalised.split('-');
  if (parts.length !== 2 || !parts.every((p) => p.length >= 1 && p.length <= 9)) {
    return null;
  }
  const [student, group] = parts.map(Number);
  return student > 0 && group > 0 ? { student, group } : null;
}

type ScanOutcome =
  'Present' | 'AlreadyPresent' | 'UnknownCard' | 'StudentArchived' | 'WrongGroup' | 'NotEnrolled';

interface ScanResult {
  outcome: ScanOutcome;
  studentId: number | null;
  studentName: string | null;
  presentCount: number;
  cardGroupName: string | null;
}

async function scan(
  ctx: RequestContext,
  groupId: number,
  code: unknown,
): Promise<Result<ScanResult>> {
  const group = await ctx.db.get<{ name: string; is_active: number }>(
    'SELECT name, is_active FROM study_groups WHERE id = ?',
    [groupId],
  );
  if (!group) {
    return Results.notFound();
  }
  const today = ctx.clock.today();
  let session = await ctx.db.get<{ id: number }>(
    'SELECT id FROM group_sessions WHERE group_id = ? AND date = ?',
    [groupId, today],
  );
  const present = async (): Promise<number> =>
    session
      ? ((
          await ctx.db.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM attendance_records WHERE session_id = ? AND status = 1',
            [session.id],
          )
        )?.n ?? 0)
      : 0;
  if (!session && group.is_active === 0) {
    return Results.invalid('groupId', ErrorCodes.archived);
  }
  if (await isCancelled(ctx, groupId, today)) {
    return Results.invalid('groupId', ErrorCodes.sessionCancelled);
  }
  const read = readCardCode(code);
  const student = read
    ? await ctx.db.get<{ id: number; full_name: string; is_active: number }>(
        'SELECT id, full_name, is_active FROM students WHERE number = ?',
        [read.student],
      )
    : undefined;
  const cardGroup =
    student && read
      ? await ctx.db.get<{ id: number; name: string }>(
          'SELECT id, name FROM study_groups WHERE number = ?',
          [read.group],
        )
      : undefined;
  if (!student || !cardGroup) {
    return Results.ok({
      outcome: 'UnknownCard',
      studentId: null,
      studentName: null,
      presentCount: await present(),
      cardGroupName: null,
    });
  }
  const outcome = async (value: ScanOutcome, cardGroupName: string | null = null) =>
    Results.ok<ScanResult>({
      outcome: value,
      studentId: student.id,
      studentName: student.full_name,
      presentCount: await present(),
      cardGroupName,
    });
  if (student.is_active === 0) {
    return outcome('StudentArchived');
  }
  if (cardGroup.id !== groupId) {
    return outcome('WrongGroup', cardGroup.name);
  }
  const member = await ctx.db.get(
    `SELECT 1 AS found FROM enrollments e WHERE e.group_id = ? AND e.student_id = ? AND ${onDay}`,
    [groupId, student.id, today, today],
  );
  if (!member) {
    return outcome('NotEnrolled');
  }
  const record = session
    ? await ctx.db.get<{ status: number }>(
        'SELECT status FROM attendance_records WHERE session_id = ? AND student_id = ?',
        [session.id, student.id],
      )
    : undefined;
  if (record?.status === AttendanceStatus.present) {
    return outcome('AlreadyPresent');
  }
  if (!session) {
    const id = (
      await ctx.db.run('INSERT INTO group_sessions (group_id, date, created_at) VALUES (?, ?, ?)', [
        groupId,
        today,
        ctx.clock.now(),
      ])
    ).lastId;
    session = { id };
  }
  // Marked absent or excused earlier, but the card was scanned at the door: they came.
  await ctx.db.run(
    `INSERT INTO attendance_records (session_id, student_id, status) VALUES (?, ?, 1)
     ON CONFLICT (session_id, student_id) DO UPDATE SET status = 1`,
    [session.id, student.id],
  );
  await ctx.audit('students.attendance_scanned', 'student', student.id, {
    fullName: student.full_name,
    group: group.name,
    date: today,
  });
  return outcome('Present');
}

export async function listSessions(
  ctx: RequestContext,
  groupId: number,
  from: string | null,
  to: string | null,
): Promise<Result<unknown[]>> {
  if (!(await ctx.db.get('SELECT 1 AS found FROM study_groups WHERE id = ?', [groupId]))) {
    return Results.notFound();
  }
  const end = to ?? ctx.clock.today();
  const start = from ?? addDays(end, -90);
  const rows = await ctx.db.all<{
    id: number;
    date: string;
    present: number;
    absent: number;
    excused: number;
    notes: string | null;
  }>(
    `SELECT s.id, s.date, s.notes,
       (SELECT COUNT(*) FROM attendance_records r WHERE r.session_id = s.id AND r.status = 1) AS present,
       (SELECT COUNT(*) FROM attendance_records r WHERE r.session_id = s.id AND r.status = 2) AS absent,
       (SELECT COUNT(*) FROM attendance_records r WHERE r.session_id = s.id AND r.status = 3) AS excused
     FROM group_sessions s
     WHERE s.group_id = ? AND s.date >= ? AND s.date <= ?
     ORDER BY s.date DESC LIMIT ?`,
    [groupId, start, end, maxListed],
  );
  return Results.ok(
    rows.map((r) => ({
      id: r.id,
      date: r.date,
      present: r.present,
      absent: r.absent,
      excused: r.excused,
      notes: r.notes,
    })),
  );
}

async function forStudent(ctx: RequestContext, studentId: number): Promise<Result<unknown[]>> {
  if (!(await ctx.db.get('SELECT 1 AS found FROM students WHERE id = ?', [studentId]))) {
    return Results.notFound();
  }
  const rows = await ctx.db.all<{
    session_id: number;
    group_id: number;
    group_name: string;
    date: string;
    status: number;
  }>(
    `SELECT r.session_id, s.group_id, g.name AS group_name, s.date, r.status
     FROM attendance_records r
     JOIN group_sessions s ON s.id = r.session_id
     JOIN study_groups g ON g.id = s.group_id
     WHERE r.student_id = ?
     ORDER BY s.date DESC, g.name LIMIT ?`,
    [studentId, maxListed],
  );
  return Results.ok(
    rows.map((r) => ({
      sessionId: r.session_id,
      groupId: r.group_id,
      groupName: r.group_name,
      date: r.date,
      status: r.status,
    })),
  );
}

// Cards.

async function cards(ctx: RequestContext, where: string, id: number): Promise<unknown[]> {
  const today = ctx.clock.today();
  const rows = await ctx.db.all<{
    student_id: number;
    full_name: string;
    student_number: number;
    grade_name: string;
    group_id: number;
    group_name: string;
    group_number: number;
    subject_name: string;
  }>(
    `SELECT e.student_id, s.full_name, s.number AS student_number, gr.name AS grade_name,
       e.group_id, g.name AS group_name, g.number AS group_number, sb.name AS subject_name
     FROM enrollments e
     JOIN students s ON s.id = e.student_id
     JOIN grades gr ON gr.id = s.grade_id
     JOIN study_groups g ON g.id = e.group_id
     JOIN subjects sb ON sb.id = g.subject_id
     WHERE ${where} = ? AND s.is_active = 1 AND ${onDay}`,
    [id, today, today],
  );
  return rows
    .sort(
      (a, b) =>
        a.full_name.localeCompare(b.full_name, 'ar') ||
        a.student_id - b.student_id ||
        a.group_name.localeCompare(b.group_name, 'ar'),
    )
    .map((r) => ({
      studentId: r.student_id,
      fullName: r.full_name,
      gradeName: r.grade_name,
      groupId: r.group_id,
      groupName: r.group_name,
      subjectName: r.subject_name,
      code: `${r.student_number}-${r.group_number}`,
    }));
}

// The absence report.

export interface AbsenceGroup {
  groupId: number;
  groupName: string;
  absent: number;
  excused: number;
  longestRun: number;
}

export interface AbsenceRow {
  studentId: number;
  fullName: string;
  gradeName: string;
  guardianName: string | null;
  guardianPhone: string | null;
  phone: string | null;
  absent: number;
  excused: number;
  longestRun: number;
  consecutive: boolean;
  lastPresentOn: string | null;
  groups: AbsenceGroup[];
}

export interface AbsenceQuery {
  month: string;
  groupId: number | null;
  minAbsences: number;
  consecutive: number;
  consecutiveOnly: boolean;
  studentId?: number | null;
}

export const AbsenceDefaults = {
  minAbsences: 2,
  consecutive: 2,
  maxMinAbsences: 31,
  maxConsecutive: 10,
};

/** Most unexcused absences in a row; an excused absence or attending ends a run. */
export function longestRun(statuses: readonly number[]): number {
  let longest = 0;
  let current = 0;
  for (const status of statuses) {
    current = status === AttendanceStatus.absent ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export async function absenceReport(
  db: SqlExecutor,
  query: AbsenceQuery,
): Promise<{ month: string; minAbsences: number; consecutive: number; items: AbsenceRow[] }> {
  const start = monthStart(query.month);
  const end = addMonths(start, 1);
  const records = await db.all<{
    student_id: number;
    full_name: string;
    grade_name: string;
    guardian_name: string | null;
    guardian_phone: string | null;
    phone: string | null;
    group_id: number;
    group_name: string;
    date: string;
    status: number;
  }>(
    `SELECT r.student_id, st.full_name, gr.name AS grade_name, st.guardian_name, st.guardian_phone,
       st.phone, s.group_id, g.name AS group_name, s.date, r.status
     FROM attendance_records r
     JOIN group_sessions s ON s.id = r.session_id
     JOIN students st ON st.id = r.student_id
     JOIN grades gr ON gr.id = st.grade_id
     JOIN study_groups g ON g.id = s.group_id
     WHERE s.date >= ? AND s.date < ?
       AND (? IS NULL OR s.group_id = ?)
       AND (? IS NULL OR r.student_id = ?)
       AND st.is_active = 1 AND g.is_active = 1
       AND EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id = r.student_id
         AND e.group_id = s.group_id AND e.left_on IS NULL AND e.enrolled_on <= s.date)
     ORDER BY s.date`,
    [start, end, query.groupId, query.groupId, query.studentId ?? null, query.studentId ?? null],
  );
  const byStudent = new Map<number, typeof records>();
  for (const r of records) {
    (byStudent.get(r.student_id) ?? byStudent.set(r.student_id, []).get(r.student_id)!).push(r);
  }
  let rows: AbsenceRow[] = [];
  for (const [studentId, list] of byStudent) {
    const byGroup = new Map<number, typeof records>();
    for (const r of list) {
      (byGroup.get(r.group_id) ?? byGroup.set(r.group_id, []).get(r.group_id)!).push(r);
    }
    const groups: AbsenceGroup[] = [...byGroup.values()]
      .map((g) => {
        const statuses = g.map((r) => r.status);
        return {
          groupId: g[0].group_id,
          groupName: g[0].group_name,
          absent: statuses.filter((s) => s === AttendanceStatus.absent).length,
          excused: statuses.filter((s) => s === AttendanceStatus.excused).length,
          longestRun: longestRun(statuses),
        };
      })
      .filter((g) => g.absent + g.excused > 0)
      .sort(
        (a, b) =>
          b.absent + b.excused - (a.absent + a.excused) || ordinal(a.groupName, b.groupName),
      );
    const first = list[0];
    const longest = groups.reduce((max, g) => Math.max(max, g.longestRun), 0);
    rows.push({
      studentId,
      fullName: first.full_name,
      gradeName: first.grade_name,
      guardianName: first.guardian_name,
      guardianPhone: first.guardian_phone,
      phone: first.phone,
      absent: groups.reduce((sum, g) => sum + g.absent, 0),
      excused: groups.reduce((sum, g) => sum + g.excused, 0),
      longestRun: longest,
      consecutive: longest >= query.consecutive,
      lastPresentOn: null,
      groups,
    });
  }
  rows = rows.filter(
    (r) => r.absent + r.excused >= query.minAbsences && (!query.consecutiveOnly || r.consecutive),
  );
  if (rows.length > 0) {
    const ids = rows.map((r) => r.studentId);
    const last = await db.all<{ student_id: number; last: string }>(
      `SELECT r.student_id, MAX(s.date) AS last FROM attendance_records r
       JOIN group_sessions s ON s.id = r.session_id
       WHERE r.student_id IN ${inList(ids)} AND r.status = 1 AND s.date < ?
       GROUP BY r.student_id`,
      [...ids, end],
    );
    const lastBy = new Map(last.map((l) => [l.student_id, l.last]));
    rows = rows.map((r) => ({ ...r, lastPresentOn: lastBy.get(r.studentId) ?? null }));
  }
  rows.sort(
    (a, b) =>
      b.absent + b.excused - (a.absent + a.excused) ||
      b.absent - a.absent ||
      ordinal(a.fullName, b.fullName),
  );
  return {
    month: start,
    minAbsences: query.minAbsences,
    consecutive: query.consecutive,
    items: rows,
  };
}

/** The month query (default this month): 'YYYY-MM', or null when it does not parse. */
export function readMonth(ctx: RequestContext, text: string | null): string | null {
  if (text === null) {
    return monthStart(ctx.clock.today());
  }
  return /^\d{4}-\d{2}$/.test(text) && isDate(`${text}-01`) ? `${text}-01` : null;
}

function readAbsenceQuery(ctx: RequestContext, query: URLSearchParams): AbsenceQuery | ApiResponse {
  const month = readMonth(ctx, query.get('month'));
  if (!month) {
    return invalid('month', ErrorCodes.outOfRange);
  }
  const minAbsences = queryInt(query, 'minAbsences') ?? AbsenceDefaults.minAbsences;
  if (minAbsences < 1 || minAbsences > AbsenceDefaults.maxMinAbsences) {
    return invalid('minAbsences', ErrorCodes.outOfRange);
  }
  const consecutive = queryInt(query, 'consecutive') ?? AbsenceDefaults.consecutive;
  if (consecutive < 2 || consecutive > AbsenceDefaults.maxConsecutive) {
    return invalid('consecutive', ErrorCodes.outOfRange);
  }
  return {
    month,
    groupId: queryInt(query, 'groupId'),
    minAbsences,
    consecutive,
    consecutiveOnly: queryFlag(query, 'consecutiveOnly'),
  };
}

const isResponse = (value: unknown): value is ApiResponse =>
  typeof value === 'object' && value !== null && 'status' in value && 'body' in value;

async function exportAbsences(ctx: RequestContext, query: URLSearchParams): Promise<ApiResponse> {
  const read = readAbsenceQuery(ctx, query);
  if (isResponse(read)) {
    return read;
  }
  const report = await absenceReport(ctx.db, read);
  if (report.items.length > maxExportRows) {
    return tooManyRows();
  }
  const sheet = new CsvSheet(
    'الطالب',
    'الصف',
    'ولي الأمر',
    'موبايل ولي الأمر',
    'الموبايل',
    'غياب بدون عذر',
    'غياب بعذر',
    'أطول غياب متتالي',
    'غياب متتالي',
    'آخر حضور',
    'المجموعات',
  );
  for (const r of report.items) {
    sheet.add(
      Csv.text(r.fullName),
      Csv.text(r.gradeName),
      Csv.text(r.guardianName),
      Csv.phone(r.guardianPhone),
      Csv.phone(r.phone),
      Csv.number(r.absent),
      Csv.number(r.excused),
      Csv.number(r.longestRun),
      Csv.yesNo(r.consecutive),
      Csv.date(r.lastPresentOn),
      Csv.text(r.groups.map((g) => g.groupName).join('، ')),
    );
  }
  return csvDownload(
    ctx,
    'absences',
    {
      month: read.month.slice(0, 7),
      groupId: read.groupId,
      minAbsences: read.minAbsences,
      consecutive: read.consecutive,
      consecutiveOnly: read.consecutiveOnly,
    },
    sheet,
  );
}

export function attendanceRoutes(router: Router): void {
  const read = { roles: Roles.staff, features: [FeatureKeys.attendance] };
  const write = { ...read, permissions: [StaffRights.attendance] };

  router.get('/api/groups/:id/sessions', read, async (ctx, p, req) => {
    const from = req.query.get('from');
    const to = req.query.get('to');
    if (from !== null && !isDate(from)) {
      return invalid('from', ErrorCodes.outOfRange);
    }
    if (to !== null && !isDate(to)) {
      return invalid('to', ErrorCodes.outOfRange);
    }
    return fromResult(await listSessions(ctx, idParam(p), from, to));
  });
  router.get('/api/groups/:id/sessions/:date', read, async (ctx, p) =>
    isDate(p['date'])
      ? fromResult(await getSession(ctx, idParam(p), p['date']))
      : invalid('date', ErrorCodes.outOfRange),
  );
  router.put('/api/groups/:id/sessions/:date', write, async (ctx, p, req) =>
    isDate(p['date'])
      ? fromResult(await saveSession(ctx, idParam(p), p['date'], req.body))
      : invalid('date', ErrorCodes.outOfRange),
  );
  router.post('/api/groups/:id/scan', write, async (ctx, p, req) =>
    fromResult(await scan(ctx, idParam(p), bodyOf(req.body)['code'])),
  );
  router.get('/api/students/:id/cards', read, async (ctx, p) => {
    const id = idParam(p);
    if (!(await ctx.db.get('SELECT 1 AS found FROM students WHERE id = ?', [id]))) {
      return fromResult(Results.notFound());
    }
    return { status: 200, body: await cards(ctx, 'e.student_id', id) };
  });
  router.get('/api/groups/:id/cards', read, async (ctx, p) => {
    const id = idParam(p);
    if (!(await ctx.db.get('SELECT 1 AS found FROM study_groups WHERE id = ?', [id]))) {
      return fromResult(Results.notFound());
    }
    return { status: 200, body: await cards(ctx, 'e.group_id', id) };
  });
  router.get('/api/students/:id/attendance', read, async (ctx, p) =>
    fromResult(await forStudent(ctx, idParam(p))),
  );
  router.get('/api/reports/absences', read, async (ctx, _p, req) => {
    const query = readAbsenceQuery(ctx, req.query);
    return isResponse(query) ? query : { status: 200, body: await absenceReport(ctx.db, query) };
  });
  router.post('/api/reports/absences/export', read, (ctx, _p, req) =>
    exportAbsences(ctx, req.query),
  );
}
