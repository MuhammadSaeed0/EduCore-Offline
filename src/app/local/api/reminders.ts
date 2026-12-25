import { earliestMonth, parseMonth } from './billing';
import type { RequestContext } from './context';
import { FeatureKeys } from './features';
import { ApiRequest, ApiResponse, invalid, noContent } from './http';
import { bodyOf, intOr, intOrNull, monthStart } from './input';
import { logReminder, paymentText, remainingSql, whatsAppNumber } from './reports';
import { ErrorCodes, Result, Results, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/**
 * The month's reminders, one guardian after the other, as the server's ReminderQueueService: who
 * owes money up to the month, and who was already reminded in it. A family is everyone reached by
 * the same WhatsApp number, so siblings get one message with the total. Students who left are
 * included, as on the overdue page.
 */

/** How long the page offers the undo. */
const undoWindow = 60_000;
/** An undo pressed in the last second still counts. */
const undoGrace = 10_000;

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** How a student's guardian is reached; students with the same key are one family. */
interface Contact {
  key: string;
  whatsAppNumber: string | null;
  phone: string | null;
}

interface FamilyStudent {
  id: number;
  fullName: string;
  isActive: boolean;
  remainingPiasters: number;
}

interface Family {
  contact: Contact;
  guardianName: string | null;
  students: FamilyStudent[];
  months: string[];
  remainingPiasters: number;
}

interface Opened {
  id: number;
  phone: string;
  amount_piasters: number;
  recorded_by_user_id: number;
  recorded_by_name: string;
  created_at: string;
  studentIds: number[];
}

function contactOf(studentId: number, phone: string | null, guardianPhone: string | null): Contact {
  for (const stored of [guardianPhone, phone]) {
    const number = whatsAppNumber(stored);
    if (number) {
      return { key: `whatsapp/${number}`, whatsAppNumber: number, phone: stored };
    }
  }
  return guardianPhone
    ? { key: `phone/${guardianPhone}`, whatsAppNumber: null, phone: guardianPhone }
    : { key: `student/${studentId}`, whatsAppNumber: null, phone: phone || null };
}

async function familiesOf(ctx: RequestContext, month: string): Promise<Family[]> {
  const owed = await ctx.db.all<{
    id: number;
    full_name: string;
    guardian_name: string | null;
    phone: string | null;
    guardian_phone: string | null;
    is_active: number;
    month: string;
    remaining: number;
  }>(
    `SELECT s.id, s.full_name, s.guardian_name, s.phone, s.guardian_phone, s.is_active, c.month,
            SUM(${remainingSql}) AS remaining
     FROM monthly_charges c JOIN students s ON s.id = c.student_id
     WHERE c.month <= ? AND ${remainingSql} > 0
     GROUP BY s.id, c.month
     ORDER BY s.full_name, s.id, c.month`,
    [month],
  );
  const families = new Map<string, Family>();
  for (const o of owed) {
    const contact = contactOf(o.id, o.phone, o.guardian_phone);
    let family = families.get(contact.key);
    if (!family) {
      family = { contact, guardianName: null, students: [], months: [], remainingPiasters: 0 };
      families.set(contact.key, family);
    }
    family.guardianName ??= o.guardian_name?.trim() ? o.guardian_name : null;
    const student = family.students.find((s) => s.id === o.id);
    if (student) {
      student.remainingPiasters += o.remaining;
    } else {
      family.students.push({
        id: o.id,
        fullName: o.full_name,
        isActive: o.is_active === 1,
        remainingPiasters: o.remaining,
      });
    }
    if (!family.months.includes(o.month)) {
      family.months.push(o.month);
    }
    family.remainingPiasters += o.remaining;
  }
  for (const family of families.values()) {
    family.months.sort(ordinal);
  }
  return [...families.values()];
}

/** The month's reminders, oldest first, for one number or all of them. */
async function openedIn(
  ctx: RequestContext,
  month: string,
  phone: string | null = null,
): Promise<Opened[]> {
  const reminders = await ctx.db.all<Omit<Opened, 'studentIds'>>(
    `SELECT id, phone, amount_piasters, recorded_by_user_id, recorded_by_name, created_at
     FROM guardian_reminders WHERE month = ?1 AND (?2 IS NULL OR phone = ?2) ORDER BY id`,
    [month, phone],
  );
  const named = await ctx.db.all<{ reminder_id: number; student_id: number }>(
    `SELECT rs.reminder_id, rs.student_id
     FROM guardian_reminder_students rs JOIN guardian_reminders r ON r.id = rs.reminder_id
     WHERE r.month = ?1 AND (?2 IS NULL OR r.phone = ?2)`,
    [month, phone],
  );
  const students = new Map<number, number[]>();
  for (const n of named) {
    students.set(n.reminder_id, [...(students.get(n.reminder_id) ?? []), n.student_id]);
  }
  return reminders.map((r) => ({ ...r, studentIds: students.get(r.id) ?? [] }));
}

const ageOf = (ctx: RequestContext, reminder: { created_at: string }): number =>
  Date.parse(ctx.clock.now()) - Date.parse(reminder.created_at);

/** The family's row; `opened` holds the month's reminders to its number, oldest first. */
function rowOf(ctx: RequestContext, family: Family, opened: readonly Opened[]) {
  const last = opened.at(-1);
  const named = new Set(opened.flatMap((r) => r.studentIds));
  const undo =
    last?.recorded_by_user_id === ctx.actor.userId
      ? Math.ceil(Math.min(undoWindow, Math.max(0, undoWindow - ageOf(ctx, last))) / 1000)
      : 0;
  return {
    whatsAppNumber: family.contact.whatsAppNumber,
    phone: family.contact.phone,
    guardianName: family.guardianName,
    students: family.students.map((s) => ({ ...s, reminded: named.has(s.id) })),
    remainingPiasters: family.remainingPiasters,
    last: last
      ? {
          id: last.id,
          createdAtUtc: last.created_at,
          byName: last.recorded_by_name,
          amountPiasters: last.amount_piasters,
          undoSeconds: undo,
        }
      : null,
  };
}

/** Everyone who owes money up to the month, largest amount first. */
async function list(ctx: RequestContext, month: string) {
  const opened = new Map<string, Opened[]>();
  for (const r of await openedIn(ctx, month)) {
    opened.set(r.phone, [...(opened.get(r.phone) ?? []), r]);
  }
  const rows = (await familiesOf(ctx, month))
    .map((f) => rowOf(ctx, f, opened.get(f.contact.whatsAppNumber ?? '') ?? []))
    .sort(
      (a, b) =>
        b.remainingPiasters - a.remainingPiasters ||
        ordinal(a.students[0].fullName, b.students[0].fullName) ||
        a.students[0].id - b.students[0].id,
    );
  return { month, rows };
}

/**
 * The message for a student's family, with what it owes at this moment, recorded as opened. It is
 * refused when the family was reminded after the page was read.
 */
async function open(ctx: RequestContext, month: string, body: unknown): Promise<Result<unknown>> {
  const input = bodyOf(body);
  const student = await ctx.db.get<{
    id: number;
    phone: string | null;
    guardian_phone: string | null;
  }>('SELECT id, phone, guardian_phone FROM students WHERE id = ?', [intOr(input['studentId'])]);
  if (!student) {
    return Results.notFound();
  }
  // The student asked for may have paid meanwhile while a sibling still owes.
  const { key, whatsAppNumber: number } = contactOf(
    student.id,
    student.phone,
    student.guardian_phone,
  );
  const family = (await familiesOf(ctx, month)).find((f) => f.contact.key === key);
  if (!family) {
    return Results.conflict('student', ErrorCodes.nothingOwed);
  }
  if (!number) {
    return Results.conflict('phone', ErrorCodes.noMobile);
  }
  const latest = (await openedIn(ctx, month, number)).at(-1);
  if (latest && latest.id > (intOrNull(input['seenReminderId']) ?? 0)) {
    return Results.conflict('reminder', ErrorCodes.alreadyReminded);
  }
  const text = await paymentText(
    ctx.db,
    family.students.map((s) => s.fullName),
    family.guardianName,
    family.remainingPiasters,
    family.months,
  );
  await logReminder(
    ctx,
    month,
    number,
    family.remainingPiasters,
    family.students.map((s) => s.id),
  );
  return Results.ok({
    phone: number,
    text,
    row: rowOf(ctx, family, await openedIn(ctx, month, number)),
  });
}

/** Takes back a reminder opened by mistake: within a minute, by the person who opened it. */
async function undo(ctx: RequestContext, id: number): Promise<ApiResponse> {
  const reminder = await ctx.db.get<{ recorded_by_user_id: number; created_at: string }>(
    'SELECT recorded_by_user_id, created_at FROM guardian_reminders WHERE id = ?',
    [id],
  );
  if (!reminder) {
    return fromResult(Results.notFound());
  }
  if (
    reminder.recorded_by_user_id !== ctx.actor.userId ||
    ageOf(ctx, reminder) > undoWindow + undoGrace
  ) {
    return fromResult(Results.conflict('reminder', ErrorCodes.undoClosed));
  }
  await ctx.db.run('DELETE FROM guardian_reminders WHERE id = ?', [id]);
  return noContent();
}

/** The month asked for, or null: charges made early for later months are not due yet. */
function dueMonth(ctx: RequestContext, request: ApiRequest): string | null {
  const month = parseMonth(request.query.get('month'));
  return month && month >= earliestMonth && month <= monthStart(ctx.clock.today()) ? month : null;
}

export function reminderRoutes(router: Router): void {
  const gate = { roles: Roles.staff, features: [FeatureKeys.billing] };
  router.get('/api/reminders', gate, async (ctx, _p, req) => {
    const month = dueMonth(ctx, req);
    return month
      ? { status: 200, body: await list(ctx, month) }
      : invalid('month', ErrorCodes.outOfRange);
  });
  router.post('/api/reminders', gate, async (ctx, _p, req) => {
    const month = dueMonth(ctx, req);
    return month
      ? fromResult(await open(ctx, month, req.body))
      : invalid('month', ErrorCodes.outOfRange);
  });
  router.delete('/api/reminders/:id', gate, (ctx, p) => undo(ctx, idParam(p)));
}
