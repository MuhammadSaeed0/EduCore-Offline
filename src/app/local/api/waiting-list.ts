import type { RequestContext } from './context';
import { isFull } from './groups';
import { bodyOf, intOr, optionalText } from './input';
import { StaffRights } from './permissions';
import { whatsAppNumber } from './reports';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/** Students waiting for a seat in a full group, as the server's WaitingListService. */

const noteMaxLength = 200;

export interface WaitingEntryView {
  id: number;
  studentId: number;
  studentName: string;
  note: string | null;
  createdAtUtc: string;
  createdByName: string;
  /** The WhatsApp number of the family, null when there is none. */
  phone: string | null;
  /** The message telling the family that a seat is free. */
  text: string;
}

/** The group's list, or one entry of it, first come first. */
async function entries(
  ctx: RequestContext,
  groupId: number,
  id: number | null = null,
): Promise<WaitingEntryView[]> {
  const rows = await ctx.db.all<{
    id: number;
    student_id: number;
    full_name: string;
    guardian_name: string | null;
    guardian_phone: string | null;
    phone: string | null;
    group_name: string;
    note: string | null;
    created_at: string;
    created_by_name: string;
  }>(
    `SELECT w.id, w.student_id, s.full_name, s.guardian_name, s.guardian_phone, s.phone,
       g.name AS group_name, w.note, w.created_at, w.created_by_name
     FROM waiting_entries w
     JOIN students s ON s.id = w.student_id
     JOIN study_groups g ON g.id = w.group_id
     WHERE w.group_id = ?1 AND (?2 IS NULL OR w.id = ?2)
     ORDER BY w.id`,
    [groupId, id],
  );
  const centre = (await ctx.db.get<{ name: string; phone: string | null }>(
    'SELECT name, phone FROM centre',
  ))!;
  return rows.map((w) => ({
    id: w.id,
    studentId: w.student_id,
    studentName: w.full_name,
    note: w.note,
    createdAtUtc: w.created_at,
    createdByName: w.created_by_name,
    phone: whatsAppNumber(w.guardian_phone) ?? whatsAppNumber(w.phone),
    text: [
      w.guardian_name?.trim() ? `السلام عليكم ${w.guardian_name}` : 'السلام عليكم',
      `بخصوص ${w.full_name}:`,
      `فيه مكان متاح دلوقتي في مجموعة ${w.group_name}.`,
      'برجاء الرد لتأكيد التسجيل.',
      centre.phone?.trim() ? `${centre.name} - ${centre.phone}` : centre.name,
    ].join('\n'),
  }));
}

const groupOf = (ctx: RequestContext, id: number) =>
  ctx.db.get<{ name: string; is_active: number }>(
    'SELECT name, is_active FROM study_groups WHERE id = ?',
    [id],
  );

async function add(
  ctx: RequestContext,
  groupId: number,
  body: unknown,
): Promise<Result<WaitingEntryView>> {
  const group = await groupOf(ctx, groupId);
  if (!group) {
    return Results.notFound();
  }
  const input = bodyOf(body);
  const studentId = intOr(input['studentId']);
  const errors = new ValidationErrors();
  if (group.is_active === 0) {
    errors.add('groupId', ErrorCodes.archived);
  }
  const note = optionalText(input['note'], noteMaxLength, 'note', errors);
  const student = await ctx.db.get<{ full_name: string; is_active: number }>(
    'SELECT full_name, is_active FROM students WHERE id = ?',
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
  const waiting = await ctx.db.all<{ student_id: number }>(
    'SELECT student_id FROM waiting_entries WHERE group_id = ?',
    [groupId],
  );
  if (waiting.some((w) => w.student_id === studentId)) {
    return Results.conflict('studentId', ErrorCodes.duplicate);
  }
  // With a seat free the student is simply enrolled, unless others were waiting for it first.
  if (waiting.length === 0 && !(await isFull(ctx.db, groupId))) {
    return Results.conflict('groupId', ErrorCodes.hasSeats);
  }
  const { lastId } = await ctx.db.run(
    `INSERT INTO waiting_entries (group_id, student_id, note, created_by_name, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [groupId, studentId, note, ctx.actor.name, ctx.clock.now()],
  );
  await ctx.audit('students.waiting_added', 'group', groupId, {
    studentName: student.full_name,
    group: group.name,
    note,
  });
  return Results.ok((await entries(ctx, groupId, lastId))[0]);
}

async function remove(
  ctx: RequestContext,
  groupId: number,
  id: number,
): Promise<Result<WaitingEntryView>> {
  const entry = (await entries(ctx, groupId, id)).at(0);
  if (!entry) {
    return Results.notFound();
  }
  await ctx.db.run('DELETE FROM waiting_entries WHERE id = ?', [id]);
  await ctx.audit('students.waiting_removed', 'group', groupId, {
    studentName: entry.studentName,
    group: (await groupOf(ctx, groupId))!.name,
    note: entry.note,
  });
  return Results.ok(entry);
}

export function waitingListRoutes(router: Router): void {
  const write = { roles: Roles.staff, permissions: [StaffRights.students] };

  router.get('/api/groups/:id/waiting', { roles: Roles.staff }, async (ctx, p) => {
    const id = idParam(p);
    return fromResult(
      (await groupOf(ctx, id)) ? Results.ok(await entries(ctx, id)) : Results.notFound(),
    );
  });
  router.post('/api/groups/:id/waiting', write, async (ctx, p, req) =>
    fromResult(await add(ctx, idParam(p), req.body), true),
  );
  router.delete('/api/groups/:id/waiting/:entryId', write, async (ctx, p) =>
    fromResult(await remove(ctx, idParam(p), idParam(p, 'entryId'))),
  );
}
