import type { SqlExecutor } from '../db/sql';
import type { Actor, RequestContext } from './context';
import { timeOrNull, timeView } from './groups';
import { ApiRequest, ApiResponse, invalid } from './http';
import {
  addDays,
  bodyOf,
  boolOf,
  dateOrNull,
  dayOfWeek,
  isDate,
  optionalText,
  queryInt,
  requiredText,
} from './input';
import { StaffRights } from './permissions';
import { whatsAppNumber } from './reports';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/**
 * Cancelled and make-up sessions, as the server's SessionChangeService. A day has one attendance
 * sheet, so a cancellation covers the group's whole day, and a make-up needs a day the group is
 * otherwise free.
 */

const SessionChangeKind = { cancelled: 1, makeUp: 2 } as const;

/** How far back a change can be recorded, and how far ahead planned. */
const daysBack = 90;
const daysAhead = 365;
const maxListed = 1000;
const reasonMaxLength = 200;
const dayNames = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

export interface SessionChangeView {
  id: number;
  groupId: number;
  groupName: string;
  date: string;
  kind: number;
  reason: string | null;
  startTime: string | null;
  endTime: string | null;
  replacesDate: string | null;
  createdByName: string;
}

interface ChangeRow {
  id: number;
  group_id: number;
  group_name: string;
  date: string;
  kind: number;
  reason: string | null;
  start_time: string | null;
  end_time: string | null;
  replaces_date: string | null;
  created_by_name: string;
}

const changeSelect = `SELECT c.id, c.group_id, g.name AS group_name, c.date, c.kind, c.reason,
    c.start_time, c.end_time, c.replaces_date, c.created_by_name
  FROM session_changes c JOIN study_groups g ON g.id = c.group_id`;

const viewOf = (c: ChangeRow): SessionChangeView => ({
  id: c.id,
  groupId: c.group_id,
  groupName: c.group_name,
  date: c.date,
  kind: c.kind,
  reason: c.reason,
  startTime: c.start_time && timeView(c.start_time),
  endTime: c.end_time && timeView(c.end_time),
  replacesDate: c.replaces_date,
  createdByName: c.created_by_name,
});

/** The changes between two dates (default: everything that can still be changed), by date. */
export async function listChanges(
  ctx: RequestContext,
  filter: {
    from: string | null;
    to: string | null;
    groupId?: number | null;
    teacherId?: number | null;
  },
): Promise<SessionChangeView[]> {
  const today = ctx.clock.today();
  const rows = await ctx.db.all<ChangeRow>(
    `${changeSelect}
     WHERE c.date >= ?1 AND c.date <= ?2
       AND (?3 IS NULL OR c.group_id = ?3) AND (?4 IS NULL OR g.teacher_id = ?4)
     ORDER BY c.date, c.kind, c.group_id LIMIT ?5`,
    [
      filter.from ?? addDays(today, -daysBack),
      filter.to ?? addDays(today, daysAhead),
      filter.groupId ?? null,
      filter.teacherId ?? null,
      maxListed,
    ],
  );
  return rows.map(viewOf);
}

/** The group's cancellation and make-up on a day, either or both null. */
export async function changesOnDay(
  db: SqlExecutor,
  groupId: number,
  date: string,
): Promise<{ cancellation: SessionChangeView | null; makeUp: SessionChangeView | null }> {
  const changes = (
    await db.all<ChangeRow>(`${changeSelect} WHERE c.group_id = ? AND c.date = ?`, [groupId, date])
  ).map(viewOf);
  return {
    cancellation: changes.find((c) => c.kind === SessionChangeKind.cancelled) ?? null,
    makeUp: changes.find((c) => c.kind === SessionChangeKind.makeUp) ?? null,
  };
}

interface GroupInfo {
  name: string;
  isActive: boolean;
  teacherId: number;
  days: number[];
}

async function groupInfo(ctx: RequestContext, groupId: number): Promise<GroupInfo | null> {
  const group = await ctx.db.get<{ name: string; is_active: number; teacher_id: number }>(
    'SELECT name, is_active, teacher_id FROM study_groups WHERE id = ?',
    [groupId],
  );
  return group
    ? {
        name: group.name,
        isActive: group.is_active === 1,
        teacherId: group.teacher_id,
        days: (
          await ctx.db.all<{ day: number }>('SELECT day FROM group_schedules WHERE group_id = ?', [
            groupId,
          ])
        ).map((s) => s.day),
      }
    : null;
}

function checkDate(
  ctx: RequestContext,
  value: unknown,
  group: GroupInfo,
  errors: ValidationErrors,
): string | null {
  if (!group.isActive) {
    errors.add('groupId', ErrorCodes.archived);
  }
  const date = dateOrNull(value);
  const today = ctx.clock.today();
  if (date === null) {
    errors.add('date', ErrorCodes.required);
  } else if (date < addDays(today, -daysBack) || date > addDays(today, daysAhead)) {
    errors.add('date', ErrorCodes.outOfRange);
  }
  return date;
}

/**
 * False when a student is on the day's sheet. A sheet with nobody on it is dropped, or it would
 * still count as a session the teacher held.
 */
async function freeOfAttendance(
  ctx: RequestContext,
  groupId: number,
  date: string,
): Promise<boolean> {
  const session = await ctx.db.get<{ id: number }>(
    'SELECT id FROM group_sessions WHERE group_id = ? AND date = ?',
    [groupId, date],
  );
  if (!session) {
    return true;
  }
  if (
    await ctx.db.get('SELECT 1 AS found FROM attendance_records WHERE session_id = ?', [session.id])
  ) {
    return false;
  }
  await ctx.db.run('DELETE FROM group_sessions WHERE id = ?', [session.id]);
  return true;
}

const detailsOf = (c: SessionChangeView) => ({
  group: c.groupName,
  date: c.date,
  makeUp: c.kind === SessionChangeKind.makeUp,
  startTime: c.startTime,
  endTime: c.endTime,
  replacesDate: c.replacesDate,
  reason: c.reason,
});

async function saveChange(
  ctx: RequestContext,
  change: Omit<SessionChangeView, 'id' | 'createdByName'>,
  action: string,
  actor: Actor,
): Promise<SessionChangeView> {
  const { lastId } = await ctx.db.run(
    `INSERT INTO session_changes
       (group_id, date, kind, reason, start_time, end_time, replaces_date, created_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      change.groupId,
      change.date,
      change.kind,
      change.reason,
      timeOrNull(change.startTime),
      timeOrNull(change.endTime),
      change.replacesDate,
      actor.name,
      ctx.clock.now(),
    ],
  );
  const saved = { ...change, id: lastId, createdByName: actor.name };
  await ctx.audit(action, 'group', change.groupId, detailsOf(saved));
  return saved;
}

async function cancel(
  ctx: RequestContext,
  groupId: number,
  body: unknown,
): Promise<Result<SessionChangeView>> {
  const group = await groupInfo(ctx, groupId);
  if (!group) {
    return Results.notFound();
  }
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const reason = requiredText(input['reason'], reasonMaxLength, 'reason', errors);
  const date = checkDate(ctx, input['date'], group, errors);
  if (date !== null && !errors.any && !group.days.includes(dayOfWeek(date))) {
    errors.add('date', ErrorCodes.notScheduled);
  }
  if (errors.any || date === null) {
    return Results.invalidMany(errors);
  }
  if ((await changesOnDay(ctx.db, groupId, date)).cancellation) {
    return Results.conflict('date', ErrorCodes.duplicate);
  }
  if (!(await freeOfAttendance(ctx, groupId, date))) {
    return Results.conflict('date', ErrorCodes.hasAttendance);
  }
  return Results.ok(
    await saveChange(
      ctx,
      {
        groupId,
        groupName: group.name,
        date,
        kind: SessionChangeKind.cancelled,
        reason,
        startTime: null,
        endTime: null,
        replacesDate: null,
      },
      'students.session_cancelled',
      ctx.actor,
    ),
  );
}

/** Another session of the same teacher that overlaps the asked time. */
interface TeacherClash {
  groupId: number;
  groupName: string;
  startTime: string;
  endTime: string;
  makeUp: boolean;
}

/** The teacher's other sessions that day overlapping the time; touching ends do not count. */
async function clashesWith(
  ctx: RequestContext,
  teacherId: number,
  groupId: number,
  date: string,
  start: string,
  end: string,
): Promise<TeacherClash[]> {
  const rows = await ctx.db.all<{
    id: number;
    name: string;
    start_time: string;
    end_time: string;
    make_up: number;
  }>(
    `SELECT g.id, g.name, s.start_time, s.end_time, 0 AS make_up
     FROM group_schedules s JOIN study_groups g ON g.id = s.group_id
     WHERE s.day = ?1 AND g.id <> ?2 AND g.teacher_id = ?3 AND g.is_active = 1
       AND s.start_time < ?5 AND s.end_time > ?4
       AND NOT EXISTS (SELECT 1 FROM session_changes c
         WHERE c.group_id = g.id AND c.date = ?6 AND c.kind = 1)
     UNION ALL
     SELECT g.id, g.name, c.start_time, c.end_time, 1
     FROM session_changes c JOIN study_groups g ON g.id = c.group_id
     WHERE c.kind = 2 AND c.date = ?6 AND g.id <> ?2 AND g.teacher_id = ?3 AND g.is_active = 1
       AND c.start_time < ?5 AND c.end_time > ?4
     ORDER BY 3, 2`,
    [dayOfWeek(date), groupId, teacherId, start, end, date],
  );
  return rows.map((r) => ({
    groupId: r.id,
    groupName: r.name,
    startTime: timeView(r.start_time),
    endTime: timeView(r.end_time),
    makeUp: r.make_up === 1,
  }));
}

/** The make-up saved, or, when the teacher is busy then, nothing saved and why. */
async function makeUp(
  ctx: RequestContext,
  groupId: number,
  body: unknown,
): Promise<Result<{ change: SessionChangeView | null; clashes: TeacherClash[] }>> {
  const group = await groupInfo(ctx, groupId);
  if (!group) {
    return Results.notFound();
  }
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const note = optionalText(input['note'], reasonMaxLength, 'note', errors);
  const date = checkDate(ctx, input['date'], group, errors);
  const start = timeOrNull(input['startTime']);
  const end = timeOrNull(input['endTime']);
  const replaces = dateOrNull(input['replacesDate']);
  if (start === null) {
    errors.add('startTime', ErrorCodes.required);
  }
  if (end === null) {
    errors.add('endTime', ErrorCodes.required);
  } else if (start !== null && end <= start) {
    errors.add('endTime', ErrorCodes.invalidTimes);
  }
  if (errors.any || date === null || start === null || end === null) {
    return Results.invalidMany(errors);
  }

  const onDay = await changesOnDay(ctx.db, groupId, date);
  if (onDay.makeUp) {
    return Results.conflict('date', ErrorCodes.duplicate);
  }
  if (group.days.includes(dayOfWeek(date)) && !onDay.cancellation) {
    return Results.invalid('date', ErrorCodes.alreadyMeets);
  }
  if (replaces !== null) {
    if (!(await changesOnDay(ctx.db, groupId, replaces)).cancellation) {
      return Results.invalid('replacesDate', ErrorCodes.notFound);
    }
    if (
      await ctx.db.get(
        'SELECT 1 AS found FROM session_changes WHERE group_id = ? AND replaces_date = ?',
        [groupId, replaces],
      )
    ) {
      return Results.conflict('replacesDate', ErrorCodes.duplicate);
    }
  }
  if (!boolOf(input['allowClash'])) {
    const clashes = await clashesWith(ctx, group.teacherId, groupId, date, start, end);
    if (clashes.length > 0) {
      return Results.ok({ change: null, clashes });
    }
  }
  const change = await saveChange(
    ctx,
    {
      groupId,
      groupName: group.name,
      date,
      kind: SessionChangeKind.makeUp,
      reason: note,
      startTime: timeView(start),
      endTime: timeView(end),
      replacesDate: replaces,
    },
    'students.session_make_up_added',
    ctx.actor,
  );
  return Results.ok({ change, clashes: [] });
}

async function find(
  ctx: RequestContext,
  groupId: number,
  id: number,
): Promise<SessionChangeView | null> {
  const row = await ctx.db.get<ChangeRow>(`${changeSelect} WHERE c.id = ? AND c.group_id = ?`, [
    id,
    groupId,
  ]);
  return row ? viewOf(row) : null;
}

/**
 * Takes a change back, answering it as it was. A make-up attendance was taken at stays, and so
 * does the cancellation a make-up on the same day stands on.
 */
async function undo(
  ctx: RequestContext,
  groupId: number,
  id: number,
): Promise<Result<SessionChangeView>> {
  const change = await find(ctx, groupId, id);
  if (!change) {
    return Results.notFound();
  }
  if (change.kind === SessionChangeKind.cancelled) {
    if ((await changesOnDay(ctx.db, groupId, change.date)).makeUp) {
      return Results.conflict('id', ErrorCodes.hasMakeUp);
    }
  } else if (!(await freeOfAttendance(ctx, groupId, change.date))) {
    return Results.conflict('id', ErrorCodes.hasAttendance);
  }
  await ctx.db.run('DELETE FROM session_changes WHERE id = ?', [id]);
  await ctx.audit('students.session_change_undone', 'group', groupId, detailsOf(change));
  return Results.ok(change);
}

const dayText = (date: string): string =>
  `${dayNames[dayOfWeek(date)]} ${date.split('-').reverse().join('/')}`;

function timeText(time: string): string {
  const [hour, minute] = time.split(':');
  return `${Number(hour) % 12 || 12}:${minute} ${Number(hour) < 12 ? 'ص' : 'م'}`;
}

/** The WhatsApp message for one family (one number); `phone` is null when none can be reached. */
interface SessionChangeMessage {
  phone: string | null;
  guardianName: string | null;
  students: string[];
  text: string;
}

/**
 * The message about a change for each family of the group that day, by name. A cancellation and
 * the make-up standing in for it are told together, whichever of the two is asked about.
 */
async function messages(
  ctx: RequestContext,
  groupId: number,
  id: number,
): Promise<Result<SessionChangeMessage[]>> {
  const change = await find(ctx, groupId, id);
  if (!change) {
    return Results.notFound();
  }
  const isMakeUp = change.kind === SessionChangeKind.makeUp;
  const otherRow = await ctx.db.get<ChangeRow>(
    `${changeSelect} WHERE c.group_id = ? AND ${
      isMakeUp ? 'c.kind = 1 AND c.date = ?' : 'c.kind = 2 AND c.replaces_date = ?'
    }`,
    [groupId, isMakeUp ? change.replacesDate : change.date],
  );
  const other = otherRow ? viewOf(otherRow) : null;
  const [cancelled, added] = isMakeUp ? [other, change] : [change, other];

  const students = await ctx.db.all<{
    id: number;
    full_name: string;
    guardian_name: string | null;
    guardian_phone: string | null;
    phone: string | null;
  }>(
    `SELECT id, full_name, guardian_name, guardian_phone, phone FROM students
     WHERE is_active = 1 AND id IN (SELECT e.student_id FROM enrollments e
       WHERE e.group_id = ?1 AND e.enrolled_on <= ?2 AND (e.left_on IS NULL OR e.left_on >= ?2))
     ORDER BY full_name, id`,
    [groupId, change.date],
  );
  const centre = (await ctx.db.get<{ name: string; phone: string | null }>(
    'SELECT name, phone FROM centre',
  ))!;

  const body: string[] = [];
  if (cancelled) {
    body.push(`تم إلغاء حصة يوم ${dayText(cancelled.date)}.`, `السبب: ${cancelled.reason}`);
  }
  if (added) {
    body.push(
      `${cancelled ? 'الحصة التعويضية' : 'فيه حصة تعويضية'} يوم ${dayText(added.date)}، ` +
        `من ${timeText(added.startTime!)} إلى ${timeText(added.endTime!)}.`,
    );
  }

  // One message a number; a student nobody can be reached for is listed alone.
  const families = new Map<string, { phone: string | null; students: typeof students }>();
  for (const s of students) {
    const phone = whatsAppNumber(s.guardian_phone) ?? whatsAppNumber(s.phone);
    const key = phone ?? `#${s.id}`;
    const family = families.get(key) ?? { phone, students: [] };
    family.students.push(s);
    families.set(key, family);
  }
  return Results.ok(
    [...families.values()].map((family) => {
      const names = family.students.map((s) => s.full_name);
      const guardian = family.students.find((s) => s.guardian_name?.trim())?.guardian_name ?? null;
      return {
        phone: family.phone,
        guardianName: guardian,
        students: names,
        text: [
          guardian ? `السلام عليكم ${guardian}` : 'السلام عليكم',
          `بخصوص ${names.join(' و')} في مجموعة ${change.groupName}:`,
          ...body,
          centre.phone?.trim() ? `${centre.name} - ${centre.phone}` : centre.name,
        ].join('\n'),
      };
    }),
  );
}

/** The `from` and `to` of a request, or the refusal when one is not a date. */
export function readPeriod(
  req: ApiRequest,
): { from: string | null; to: string | null } | ApiResponse {
  const from = req.query.get('from');
  const to = req.query.get('to');
  if (from !== null && !isDate(from)) {
    return invalid('from', ErrorCodes.outOfRange);
  }
  if (to !== null && !isDate(to)) {
    return invalid('to', ErrorCodes.outOfRange);
  }
  return { from, to };
}

export function sessionChangeRoutes(router: Router): void {
  const read = { roles: Roles.staff };
  const write = { ...read, permissions: [StaffRights.groups] };

  router.get('/api/session-changes', read, async (ctx, _p, req) => {
    const period = readPeriod(req);
    return 'status' in period
      ? period
      : {
          status: 200,
          body: await listChanges(ctx, { ...period, groupId: queryInt(req.query, 'groupId') }),
        };
  });
  router.post('/api/groups/:id/session-changes/cancel', write, async (ctx, p, req) =>
    fromResult(await cancel(ctx, idParam(p), req.body), true),
  );
  router.post('/api/groups/:id/session-changes/make-up', write, async (ctx, p, req) =>
    fromResult(await makeUp(ctx, idParam(p), req.body)),
  );
  router.delete('/api/groups/:id/session-changes/:changeId', write, async (ctx, p) =>
    fromResult(await undo(ctx, idParam(p), idParam(p, 'changeId'))),
  );
  router.get('/api/groups/:id/session-changes/:changeId/messages', write, async (ctx, p) =>
    fromResult(await messages(ctx, idParam(p), idParam(p, 'changeId'))),
  );
}
