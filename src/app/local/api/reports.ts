import type { SqlExecutor } from '../db/sql';
import { absenceReport, AttendanceStatus, readMonth } from './attendance';
import { earliestMonth, methodNames, parseMonth } from './billing';
import type { RequestContext } from './context';
import { Csv, CsvSheet, csvDownload, maxExportRows, tooManyRows } from './csv';
import { FeatureKeys, isFeatureEnabled } from './features';
import { ApiResponse, invalid } from './http';
import { addMonths, bodyOf, isDate, monthEnd, monthStart, queryInt } from './input';
import { StaffRights } from './permissions';
import { ErrorCodes, Result, Results, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/**
 * The money reports (daily cash, overdue, aging, monthly), the WhatsApp reminders and the
 * student's monthly report, as the server's BillingReportService, ReminderService and
 * StudentReportService.
 */

const maxPage = 100_000;
const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const methods = Object.keys(methodNames).map(Number);

interface MethodLine {
  method: number;
  payments: number;
  amountPiasters: number;
  refundedPiasters: number;
}

/** Every method in order, with its count, amount and refunds (zero when unused). */
function byMethod(
  rows: readonly { method: number; count: number; amount: number }[],
  refunds: readonly { method: number; amount: number }[],
): MethodLine[] {
  return methods.map((method) => ({
    method,
    payments: rows.filter((r) => r.method === method).reduce((s, r) => s + r.count, 0),
    amountPiasters: rows.filter((r) => r.method === method).reduce((s, r) => s + r.amount, 0),
    refundedPiasters: refunds.filter((r) => r.method === method).reduce((s, r) => s + r.amount, 0),
  }));
}

// Daily cash.

async function daily(
  ctx: RequestContext,
  date: string,
  withExpenses: boolean,
  withPayouts: boolean,
): Promise<Result<unknown>> {
  if (date > ctx.clock.today()) {
    return Results.invalid('date', ErrorCodes.inFuture);
  }
  if (date < earliestMonth) {
    return Results.invalid('date', ErrorCodes.outOfRange);
  }
  const payments = await ctx.db.all<{
    id: number;
    receipt_number: number;
    student_id: number;
    student_name: string;
    amount_piasters: number;
    method: number;
    recorded_by_user_id: number;
    recorded_by_name: string;
    created_at: string;
    voided_at: string | null;
  }>(
    `SELECT p.id, p.receipt_number, p.student_id, s.full_name AS student_name, p.amount_piasters,
            p.method, p.recorded_by_user_id, p.recorded_by_name, p.created_at, p.voided_at
     FROM payments p JOIN students s ON s.id = p.student_id
     WHERE p.paid_on = ? ORDER BY p.receipt_number`,
    [date],
  );
  const counted = payments.filter((p) => p.voided_at === null);
  const byUser = new Map<number, typeof counted>();
  for (const p of counted) {
    byUser.set(p.recorded_by_user_id, [...(byUser.get(p.recorded_by_user_id) ?? []), p]);
  }
  const recorders = [...byUser]
    .map(([userId, list]) => ({
      userId,
      // The name on the latest one (a renamed account shows once).
      name: [...list].sort((a, b) => ordinal(b.created_at, a.created_at))[0].recorded_by_name,
      payments: list.length,
      amountPiasters: list.reduce((s, p) => s + p.amount_piasters, 0),
    }))
    .sort((a, b) => b.amountPiasters - a.amountPiasters || ordinal(a.name, b.name));
  const sum = async (sql: string): Promise<number> =>
    (await ctx.db.get<{ n: number | null }>(sql, [date]))?.n ?? 0;
  const expenses = withExpenses
    ? await sum(
        'SELECT SUM(amount_piasters) AS n FROM expenses WHERE spent_on = ? AND voided_at IS NULL',
      )
    : null;
  const payouts = withPayouts
    ? await sum(
        'SELECT SUM(amount_piasters) AS n FROM teacher_payouts WHERE paid_on = ? AND voided_at IS NULL',
      )
    : null;
  const refunds = await ctx.db.all<{
    id: number;
    payment_id: number;
    receipt_number: number;
    student_id: number;
    student_name: string;
    amount: number;
    method: number;
    reason: string;
    recorded_by_name: string;
    created_at: string;
  }>(
    `SELECT r.id, r.payment_id, p.receipt_number, p.student_id, s.full_name AS student_name,
            r.amount_piasters AS amount, r.method, r.reason, r.recorded_by_name, r.created_at
     FROM refunds r
     JOIN payments p ON p.id = r.payment_id
     JOIN students s ON s.id = p.student_id
     WHERE r.refunded_on = ? ORDER BY r.id`,
    [date],
  );
  const received = counted.reduce((s, p) => s + p.amount_piasters, 0);
  const refunded = refunds.reduce((s, r) => s + r.amount, 0);
  return Results.ok({
    date,
    receivedPiasters: received,
    payments: counted.length,
    voidedPayments: payments.length - counted.length,
    refundedPiasters: refunded,
    expensesPiasters: expenses,
    payoutsPiasters: payouts,
    netPiasters: received - refunded - (expenses ?? 0) - (payouts ?? 0),
    methods: byMethod(
      counted.map((p) => ({ method: p.method, count: 1, amount: p.amount_piasters })),
      refunds,
    ),
    recorders,
    receipts: payments.map((p) => ({
      id: p.id,
      receiptNumber: p.receipt_number,
      studentId: p.student_id,
      studentName: p.student_name,
      amountPiasters: p.amount_piasters,
      method: p.method,
      recordedByName: p.recorded_by_name,
      createdAtUtc: p.created_at,
      isVoided: p.voided_at !== null,
    })),
    refunds: refunds.map((r) => ({
      id: r.id,
      paymentId: r.payment_id,
      receiptNumber: r.receipt_number,
      studentId: r.student_id,
      studentName: r.student_name,
      amountPiasters: r.amount,
      method: r.method,
      reason: r.reason,
      recordedByName: r.recorded_by_name,
      createdAtUtc: r.created_at,
    })),
  });
}

// Overdue and aging.

/** Oldest age bucket: charges of three months ago or older. */
const oldestAge = 3;
export const remainingSql = 'c.amount_piasters - c.discount_piasters - c.paid_piasters';

export interface OverdueItem {
  studentId: number;
  studentName: string;
  phone: string | null;
  guardianPhone: string | null;
  gradeName: string;
  isActive: boolean;
  months: number;
  oldestMonth: string;
  remainingPiasters: number;
  thisMonthPiasters: number;
  oneMonthLatePiasters: number;
  twoMonthsLatePiasters: number;
  olderPiasters: number;
}

/**
 * Students who still owe for this month or earlier (charges made early for later months are
 * not due yet), by age. `minAge` keeps students owing a charge at least that many months old.
 */
async function overdue(
  ctx: RequestContext,
  page: number,
  pageSize: number,
  minAge: number,
): Promise<{ items: OverdueItem[]; total: number; page: number; pageSize: number }> {
  const current = monthStart(ctx.clock.today());
  const last = addMonths(current, -1);
  const twoAgo = addMonths(current, -2);
  const oldestAllowed = addMonths(current, -Math.min(oldestAge, Math.max(0, minAge)));
  const owing = `
    SELECT c.student_id,
      COUNT(DISTINCT c.month) AS months,
      MIN(c.month) AS oldest_month,
      SUM(${remainingSql}) AS remaining,
      SUM(CASE WHEN c.month = ? THEN ${remainingSql} ELSE 0 END) AS this_month,
      SUM(CASE WHEN c.month = ? THEN ${remainingSql} ELSE 0 END) AS one_month,
      SUM(CASE WHEN c.month = ? THEN ${remainingSql} ELSE 0 END) AS two_months,
      SUM(CASE WHEN c.month < ? THEN ${remainingSql} ELSE 0 END) AS older
    FROM monthly_charges c
    WHERE c.month <= ? AND ${remainingSql} > 0
    GROUP BY c.student_id
    HAVING MIN(c.month) <= ?`;
  const args = [current, last, twoAgo, twoAgo, current, oldestAllowed];
  const total =
    (await ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM (${owing})`, args))?.n ?? 0;
  const rows = await ctx.db.all<{
    student_id: number;
    full_name: string;
    phone: string | null;
    guardian_phone: string | null;
    grade_name: string;
    is_active: number;
    months: number;
    oldest_month: string;
    remaining: number;
    this_month: number;
    one_month: number;
    two_months: number;
    older: number;
  }>(
    `SELECT o.*, s.full_name, s.phone, s.guardian_phone, gr.name AS grade_name, s.is_active
     FROM (${owing}) o
     JOIN students s ON s.id = o.student_id
     JOIN grades gr ON gr.id = s.grade_id
     ORDER BY o.remaining DESC, s.full_name, s.id
     LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  return {
    items: rows.map((r) => ({
      studentId: r.student_id,
      studentName: r.full_name,
      phone: r.phone,
      guardianPhone: r.guardian_phone,
      gradeName: r.grade_name,
      isActive: r.is_active === 1,
      months: r.months,
      oldestMonth: r.oldest_month,
      remainingPiasters: r.remaining,
      thisMonthPiasters: r.this_month,
      oneMonthLatePiasters: r.one_month,
      twoMonthsLatePiasters: r.two_months,
      olderPiasters: r.older,
    })),
    total,
    page,
    pageSize,
  };
}

/** Totals of everything owed up to this month, by age (every age listed, empty ones as zero). */
async function aging(ctx: RequestContext) {
  const current = monthStart(ctx.clock.today());
  const last = addMonths(current, -1);
  const twoAgo = addMonths(current, -2);
  const rows = await ctx.db.all<{ age: number; students: number; amount: number }>(
    `SELECT CASE WHEN c.month = ? THEN 0 WHEN c.month = ? THEN 1 WHEN c.month = ? THEN 2 ELSE ${oldestAge} END AS age,
            COUNT(DISTINCT c.student_id) AS students, SUM(${remainingSql}) AS amount
     FROM monthly_charges c
     WHERE c.month <= ? AND ${remainingSql} > 0
     GROUP BY age`,
    [current, last, twoAgo, current],
  );
  const students =
    (
      await ctx.db.get<{ n: number }>(
        `SELECT COUNT(DISTINCT c.student_id) AS n FROM monthly_charges c
         WHERE c.month <= ? AND ${remainingSql} > 0`,
        [current],
      )
    )?.n ?? 0;
  const buckets = [0, 1, 2, oldestAge].map((age) => {
    const row = rows.find((r) => r.age === age);
    return { age, students: row?.students ?? 0, amountPiasters: row?.amount ?? 0 };
  });
  return {
    month: current,
    students,
    remainingPiasters: buckets.reduce((s, b) => s + b.amountPiasters, 0),
    buckets,
  };
}

async function exportOverdue(ctx: RequestContext, minAge: number): Promise<ApiResponse> {
  const list = await overdue(ctx, 1, maxExportRows, minAge);
  if (list.total > maxExportRows) {
    return tooManyRows();
  }
  const sheet = new CsvSheet(
    'الطالب',
    'الموبايل',
    'موبايل ولي الأمر',
    'الصف',
    'الحالة',
    'عدد الشهور',
    'أقدم شهر',
    'إجمالي المتأخر',
    'هذا الشهر',
    'متأخر شهر',
    'متأخر شهرين',
    'أقدم من شهرين',
  );
  for (const o of list.items) {
    sheet.add(
      Csv.text(o.studentName),
      Csv.phone(o.phone),
      Csv.phone(o.guardianPhone),
      Csv.text(o.gradeName),
      Csv.text(o.isActive ? 'نشط' : 'مؤرشف'),
      Csv.number(o.months),
      Csv.month(o.oldestMonth),
      Csv.money(o.remainingPiasters),
      Csv.money(o.thisMonthPiasters),
      Csv.money(o.oneMonthLatePiasters),
      Csv.money(o.twoMonthsLatePiasters),
      Csv.money(o.olderPiasters),
    );
  }
  return csvDownload(ctx, 'overdue', { minAge }, sheet);
}

// The monthly report.

/**
 * One month's figures. Charges, discounts, net, collected and remaining are about the month's
 * charges; cash received is the payments (not voided) dated in the month, whatever they paid for,
 * and refunded is what was given back in the month, whenever it had been paid.
 */
async function monthly(ctx: RequestContext, month: string): Promise<Result<unknown>> {
  if (month < earliestMonth) {
    return Results.invalid('month', ErrorCodes.outOfRange);
  }
  const groups = (
    await ctx.db.all<{
      group_id: number;
      group_name: string;
      teacher_id: number;
      teacher_name: string;
      charges: number;
      amount: number;
      discount: number;
      paid: number;
    }>(
      `SELECT c.group_id, g.name AS group_name, g.teacher_id, t.full_name AS teacher_name,
              COUNT(*) AS charges, SUM(c.amount_piasters) AS amount,
              SUM(c.discount_piasters) AS discount, SUM(c.paid_piasters) AS paid
       FROM monthly_charges c
       JOIN study_groups g ON g.id = c.group_id
       JOIN teachers t ON t.id = g.teacher_id
       WHERE c.month = ?
       GROUP BY c.group_id`,
      [month],
    )
  )
    .map((g) => ({
      groupId: g.group_id,
      groupName: g.group_name,
      teacherId: g.teacher_id,
      teacherName: g.teacher_name,
      charges: g.charges,
      amountPiasters: g.amount,
      discountPiasters: g.discount,
      netPiasters: g.amount - g.discount,
      collectedPiasters: g.paid,
      remainingPiasters: g.amount - g.discount - g.paid,
    }))
    .sort((a, b) => ordinal(a.groupName, b.groupName) || a.groupId - b.groupId);

  const byTeacher = new Map<number, typeof groups>();
  for (const g of groups) {
    byTeacher.set(g.teacherId, [...(byTeacher.get(g.teacherId) ?? []), g]);
  }
  const teachers = [...byTeacher]
    .map(([teacherId, list]) => ({
      teacherId,
      teacherName: list[0].teacherName,
      groups: list.length,
      netPiasters: list.reduce((s, g) => s + g.netPiasters, 0),
      collectedPiasters: list.reduce((s, g) => s + g.collectedPiasters, 0),
      remainingPiasters: list.reduce((s, g) => s + g.remainingPiasters, 0),
    }))
    .sort((a, b) => ordinal(a.teacherName, b.teacherName) || a.teacherId - b.teacherId);

  const cash = await ctx.db.all<{ voided: number; method: number; count: number; amount: number }>(
    `SELECT voided_at IS NOT NULL AS voided, method, COUNT(*) AS count, SUM(amount_piasters) AS amount
     FROM payments WHERE paid_on >= ? AND paid_on < ?
     GROUP BY voided_at IS NOT NULL, method`,
    [month, addMonths(month, 1)],
  );
  const counted = cash.filter((c) => c.voided === 0);
  const refunds = await ctx.db.all<{ method: number; amount: number }>(
    `SELECT method, SUM(amount_piasters) AS amount FROM refunds
     WHERE refunded_on >= ? AND refunded_on < ? GROUP BY method`,
    [month, addMonths(month, 1)],
  );
  const total = (key: 'charges' | 'amountPiasters' | 'discountPiasters' | 'netPiasters') =>
    groups.reduce((s, g) => s + g[key], 0);
  return Results.ok({
    month,
    charges: total('charges'),
    amountPiasters: total('amountPiasters'),
    discountPiasters: total('discountPiasters'),
    netPiasters: total('netPiasters'),
    collectedPiasters: groups.reduce((s, g) => s + g.collectedPiasters, 0),
    remainingPiasters: groups.reduce((s, g) => s + g.remainingPiasters, 0),
    cashReceivedPiasters: counted.reduce((s, c) => s + c.amount, 0),
    payments: counted.reduce((s, c) => s + c.count, 0),
    voidedPayments: cash.filter((c) => c.voided === 1).reduce((s, c) => s + c.count, 0),
    refundedPiasters: refunds.reduce((s, r) => s + r.amount, 0),
    methods: byMethod(counted, refunds),
    groups,
    teachers,
  });
}

// WhatsApp reminders.

export const Placeholders = {
  studentName: '{اسم_الطالب}',
  guardianName: '{ولي_الأمر}',
  amount: '{المبلغ}',
  monthsOwed: '{الشهور}',
  centreName: '{اسم_السنتر}',
  centrePhone: '{تليفون_السنتر}',
} as const;

const placeholderList = Object.values(Placeholders);
export const reminderTemplateMaxLength = 1000;

export const defaultReminderTemplate =
  `السلام عليكم ${Placeholders.guardianName}\n` +
  `نحب نفكّر حضرتك إن على ${Placeholders.studentName} مبلغ ${Placeholders.amount} عن ${Placeholders.monthsOwed}.\n` +
  'برجاء السداد في أقرب وقت، ولو حضرتك دفعت تجاهل الرسالة دي.\n' +
  `${Placeholders.centreName} - ${Placeholders.centrePhone}`;

/** Absence reminders have one fixed wording, filled from the month's attendance. */
const absenceTemplate =
  'السلام عليكم {ولي_الأمر}\n' +
  'نحب نبلغ حضرتك إن {اسم_الطالب} غاب {عدد_الحصص} بدون عذر في {الشهر}: {المجموعات}.\n' +
  'لو في سبب للغياب برجاء التواصل معانا.\n' +
  `${Placeholders.centreName} - ${Placeholders.centrePhone}`;

const monthNames = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
];

/** More months than this are written as a range ("from … to …"). */
const monthsListedOneByOne = 3;

/** "حصة واحدة", "حصتين", "3 حصص", "11 حصة". */
export function sessionsText(count: number): string {
  if (count === 1) {
    return 'حصة واحدة';
  }
  if (count === 2) {
    return 'حصتين';
  }
  return count >= 3 && count <= 10 ? `${count} حصص` : `${count} حصة`;
}

/**
 * A stored phone as WhatsApp wants it: an Egyptian mobile (01x…, 11 digits) becomes 201x…;
 * a number already in international form is kept; anything else (a landline) is null.
 */
export function whatsAppNumber(phone: string | null | undefined): string | null {
  if (!phone) {
    return null;
  }
  if (/^01[0125][0-9]{8}$/.test(phone)) {
    return `20${phone.slice(1)}`;
  }
  return phone.length >= 10 && phone.length <= 15 && phone[0] !== '0' && /^\d+$/.test(phone)
    ? phone
    : null;
}

/** Fills the placeholders; a line left ending in a separator (an empty value) is tidied. */
export function renderTemplate(template: string, values: Record<string, string>): string {
  let text = template;
  for (const [placeholder, value] of Object.entries(values)) {
    text = text.split(placeholder).join(value);
  }
  return text
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replace(/[-—،,:]+$/u, '')
        .trimEnd(),
    )
    .join('\n')
    .trim();
}

/** Like the screens: "1,250 ج.م", "275.50 ج.م". */
export function formatMoney(piasters: number): string {
  const pounds = Math.trunc(piasters / 100).toLocaleString('en-US');
  const rest = piasters % 100;
  return rest === 0 ? `${pounds} ج.م` : `${pounds}.${String(rest).padStart(2, '0')} ج.م`;
}

/** "ديسمبر 2026", "نوفمبر وديسمبر 2026", "ديسمبر 2025 ويناير 2026", or a range for many months. */
export function formatMonths(months: readonly string[]): string {
  if (months.length === 0) {
    return '';
  }
  const name = (m: string) => monthNames[Number(m.slice(5, 7)) - 1];
  const full = (m: string) => `${name(m)} ${m.slice(0, 4)}`;
  if (months.length > monthsListedOneByOne) {
    return `الشهور من ${full(months[0])} إلى ${full(months[months.length - 1])}`;
  }
  const year = months[0].slice(0, 4);
  return months.every((m) => m.slice(0, 4) === year)
    ? `${months.map(name).join(' و')} ${year}`
    : months.map(full).join(' و');
}

/** Line ends as "\n", without spaces at the ends of lines or of the whole text. */
function normalizeTemplate(text: unknown): string {
  return (typeof text === 'string' ? text : '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();
}

function templateView(own: string | null, reviewed: boolean) {
  return {
    template: own ?? defaultReminderTemplate,
    isDefault: own === null,
    defaultTemplate: defaultReminderTemplate,
    placeholders: placeholderList,
    reviewed,
  };
}

async function centreForReminder(db: SqlExecutor) {
  return (await db.get<{
    name: string;
    phone: string | null;
    reminder_template: string | null;
    reminder_template_reviewed_at: string | null;
  }>(
    'SELECT name, phone, reminder_template, reminder_template_reviewed_at FROM centre WHERE id = 1',
  ))!;
}

async function getTemplate(ctx: RequestContext) {
  const centre = await centreForReminder(ctx.db);
  return templateView(
    centre.reminder_template,
    centre.reminder_template !== null || centre.reminder_template_reviewed_at !== null,
  );
}

/**
 * Saves the centre's wording; blank, or the default itself, goes back to the default. Saving,
 * even unchanged, marks the wording as reviewed for the setup checklist.
 */
async function setTemplate(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const text = normalizeTemplate(bodyOf(body)['template']);
  if (text.length > reminderTemplateMaxLength) {
    return Results.invalid('template', ErrorCodes.tooLong);
  }
  const own = text.length === 0 || text === defaultReminderTemplate ? null : text;
  const centre = await centreForReminder(ctx.db);
  const now = ctx.clock.now();
  if (centre.reminder_template !== own) {
    await ctx.db.run('UPDATE centre SET reminder_template = ?, updated_at = ? WHERE id = 1', [
      own,
      now,
    ]);
    await ctx.audit('settings.reminder_template_set', 'centre', 1, { isDefault: own === null });
  }
  if (centre.reminder_template_reviewed_at === null) {
    await ctx.db.run('UPDATE centre SET reminder_template_reviewed_at = ? WHERE id = 1', [now]);
  }
  return Results.ok(templateView(own, true));
}

async function reminderStudent(db: SqlExecutor, id: number) {
  return db.get<{
    id: number;
    full_name: string;
    guardian_name: string | null;
    phone: string | null;
    guardian_phone: string | null;
  }>('SELECT id, full_name, guardian_name, phone, guardian_phone FROM students WHERE id = ?', [id]);
}

/** The payment reminder in the centre's wording: siblings' names are joined ("سارة وأحمد"). */
export async function paymentText(
  db: SqlExecutor,
  students: readonly string[],
  guardianName: string | null,
  remaining: number,
  months: readonly string[],
): Promise<string> {
  const centre = await centreForReminder(db);
  return renderTemplate(centre.reminder_template ?? defaultReminderTemplate, {
    [Placeholders.studentName]: students.join(' و'),
    [Placeholders.guardianName]: guardianName ?? '',
    [Placeholders.amount]: formatMoney(remaining),
    [Placeholders.monthsOwed]: formatMonths(months),
    [Placeholders.centreName]: centre.name,
    [Placeholders.centrePhone]: centre.phone ?? '',
  });
}

/** Records a reminder opened in WhatsApp, for the month's list; returns its id. */
export async function logReminder(
  ctx: RequestContext,
  month: string,
  phone: string,
  amount: number,
  studentIds: readonly number[],
): Promise<number> {
  const { lastId } = await ctx.db.run(
    `INSERT INTO guardian_reminders (month, phone, amount_piasters, recorded_by_user_id, recorded_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [month, phone, amount, ctx.actor.userId, ctx.actor.name, ctx.clock.now()],
  );
  for (const id of studentIds) {
    await ctx.db.run(
      'INSERT INTO guardian_reminder_students (reminder_id, student_id) VALUES (?, ?)',
      [lastId, id],
    );
  }
  return lastId;
}

/**
 * The reminder for what a student owes up to this month, to the guardian's mobile or else the
 * student's. Nothing is sent from here: the staff member sends it from WhatsApp. It counts in the
 * month's list for this student only.
 */
async function paymentReminder(ctx: RequestContext, studentId: number): Promise<Result<unknown>> {
  const student = await reminderStudent(ctx.db, studentId);
  if (!student) {
    return Results.notFound();
  }
  const current = monthStart(ctx.clock.today());
  const owed = await ctx.db.all<{ month: string; remaining: number }>(
    `SELECT c.month, SUM(${remainingSql}) AS remaining FROM monthly_charges c
     WHERE c.student_id = ? AND c.month <= ? AND ${remainingSql} > 0
     GROUP BY c.month ORDER BY c.month`,
    [studentId, current],
  );
  if (owed.length === 0) {
    return Results.conflict('student', ErrorCodes.nothingOwed);
  }
  const phone = whatsAppNumber(student.guardian_phone) ?? whatsAppNumber(student.phone);
  if (!phone) {
    return Results.conflict('phone', ErrorCodes.noMobile);
  }
  const remaining = owed.reduce((s, m) => s + m.remaining, 0);
  const months = owed.map((m) => m.month);
  const text = await paymentText(
    ctx.db,
    [student.full_name],
    student.guardian_name,
    remaining,
    months,
  );
  await logReminder(ctx, current, phone, remaining, [student.id]);
  await ctx.audit('payments.reminder_sent', 'student', student.id, {
    fullName: student.full_name,
    remainingPiasters: remaining,
    months: months.map((m) => m.slice(0, 7)),
  });
  return Results.ok({ phone, text, remainingPiasters: remaining });
}

/**
 * The reminder about a student's unexcused absences in a month, counted like the absence
 * report: only groups the student is still in.
 */
async function absenceReminder(
  ctx: RequestContext,
  studentId: number,
  month: string,
): Promise<Result<unknown>> {
  const student = await reminderStudent(ctx.db, studentId);
  if (!student) {
    return Results.notFound();
  }
  const report = await absenceReport(ctx.db, {
    month,
    groupId: null,
    minAbsences: 1,
    consecutive: 2,
    consecutiveOnly: false,
    studentId,
  });
  const row = report.items[0];
  if (!row || row.absent === 0) {
    return Results.conflict('student', ErrorCodes.noAbsences);
  }
  const phone = whatsAppNumber(student.guardian_phone) ?? whatsAppNumber(student.phone);
  if (!phone) {
    return Results.conflict('phone', ErrorCodes.noMobile);
  }
  const centre = await centreForReminder(ctx.db);
  const groups = row.groups
    .filter((g) => g.absent > 0)
    .map((g) => `${g.groupName} ${sessionsText(g.absent)}`);
  const text = renderTemplate(absenceTemplate, {
    '{ولي_الأمر}': student.guardian_name ?? '',
    '{اسم_الطالب}': student.full_name,
    '{عدد_الحصص}': sessionsText(row.absent),
    '{الشهر}': formatMonths([report.month]),
    '{المجموعات}': groups.join('، '),
    [Placeholders.centreName]: centre.name,
    [Placeholders.centrePhone]: centre.phone ?? '',
  });
  await ctx.audit('students.absence_reminder_sent', 'student', student.id, {
    fullName: student.full_name,
    month: report.month.slice(0, 7),
    absent: row.absent,
  });
  return Results.ok({ phone, text, absent: row.absent });
}

// The student's monthly report.

/**
 * One student's month for the guardian: attendance per group, the month's exams and the money
 * side. A section is null when its feature is off, so the page leaves it out.
 */
async function studentMonthlyReport(
  ctx: RequestContext,
  studentId: number,
  month: string,
): Promise<Result<unknown>> {
  const student = await ctx.db.get<{
    id: number;
    full_name: string;
    grade_name: string;
    guardian_name: string | null;
  }>(
    `SELECT s.id, s.full_name, gr.name AS grade_name, s.guardian_name
     FROM students s JOIN grades gr ON gr.id = s.grade_id WHERE s.id = ?`,
    [studentId],
  );
  if (!student) {
    return Results.notFound();
  }
  const next = addMonths(month, 1);
  const attendance = (await isFeatureEnabled(ctx, FeatureKeys.attendance))
    ? await reportAttendance(ctx.db, studentId, month, next)
    : null;
  const exams = (await isFeatureEnabled(ctx, FeatureKeys.exams))
    ? await reportExams(ctx.db, studentId, month, next)
    : null;
  const money = (await isFeatureEnabled(ctx, FeatureKeys.billing))
    ? await reportMoney(ctx.db, studentId, month)
    : null;
  return Results.ok({
    studentId: student.id,
    fullName: student.full_name,
    gradeName: student.grade_name,
    guardianName: student.guardian_name,
    month,
    attendance,
    exams,
    money,
  });
}

/**
 * Every group the student was marked in during the month, plus active groups the student
 * belonged to then without a session yet (all zeros), by group name.
 */
async function reportAttendance(db: SqlExecutor, studentId: number, first: string, next: string) {
  const marked = await db.all<{
    group_id: number;
    group_name: string;
    present: number;
    absent: number;
    excused: number;
  }>(
    `SELECT gs.group_id, g.name AS group_name,
            SUM(r.status = ${AttendanceStatus.present}) AS present,
            SUM(r.status = ${AttendanceStatus.absent}) AS absent,
            SUM(r.status = ${AttendanceStatus.excused}) AS excused
     FROM attendance_records r
     JOIN group_sessions gs ON gs.id = r.session_id
     JOIN study_groups g ON g.id = gs.group_id
     WHERE r.student_id = ? AND gs.date >= ? AND gs.date < ?
     GROUP BY gs.group_id`,
    [studentId, first, next],
  );
  const enrolled = await db.all<{ group_id: number; group_name: string }>(
    `SELECT DISTINCT e.group_id, g.name AS group_name
     FROM enrollments e JOIN study_groups g ON g.id = e.group_id
     WHERE e.student_id = ? AND g.is_active = 1
       AND e.enrolled_on <= ? AND (e.left_on IS NULL OR e.left_on >= ?)`,
    [studentId, monthEnd(first), first],
  );
  const seen = new Set(marked.map((m) => m.group_id));
  return [
    ...marked.map((m) => ({
      groupId: m.group_id,
      groupName: m.group_name,
      present: m.present,
      absent: m.absent,
      excused: m.excused,
    })),
    ...enrolled
      .filter((e) => !seen.has(e.group_id))
      .map((e) => ({
        groupId: e.group_id,
        groupName: e.group_name,
        present: 0,
        absent: 0,
        excused: 0,
      })),
  ].sort((a, b) => a.groupName.localeCompare(b.groupName, 'ar') || a.groupId - b.groupId);
}

async function reportExams(db: SqlExecutor, studentId: number, first: string, next: string) {
  const rows = await db.all<{
    exam_id: number;
    group_name: string;
    title: string;
    held_on: string;
    max_score: number;
    score: number | null;
    is_absent: number;
    average: number | null;
  }>(
    `SELECT r.exam_id, g.name AS group_name, x.title, x.held_on, x.max_score, r.score, r.is_absent,
            (SELECT AVG(o.score) FROM exam_results o WHERE o.exam_id = x.id AND o.is_absent = 0) AS average
     FROM exam_results r
     JOIN exams x ON x.id = r.exam_id
     JOIN study_groups g ON g.id = x.group_id
     WHERE r.student_id = ? AND x.held_on >= ? AND x.held_on < ?
     ORDER BY x.held_on, g.name, r.exam_id`,
    [studentId, first, next],
  );
  return rows.map((r) => ({
    examId: r.exam_id,
    groupName: r.group_name,
    title: r.title,
    heldOn: r.held_on,
    maxScore: r.max_score / 100,
    score: r.score === null ? null : r.score / 100,
    isAbsent: r.is_absent === 1,
    average: r.average === null ? null : Math.round(r.average) / 100,
  }));
}

async function reportMoney(db: SqlExecutor, studentId: number, first: string) {
  const lines = (
    await db.all<{ id: number; group_name: string; net: number; paid: number }>(
      `SELECT c.id, g.name AS group_name, c.amount_piasters - c.discount_piasters AS net,
              c.paid_piasters AS paid
       FROM monthly_charges c JOIN study_groups g ON g.id = c.group_id
       WHERE c.student_id = ? AND c.month = ? ORDER BY g.name, c.id`,
      [studentId, first],
    )
  ).map((c) => ({
    chargeId: c.id,
    groupName: c.group_name,
    netPiasters: c.net,
    paidPiasters: c.paid,
    remainingPiasters: c.net - c.paid,
  }));
  const arrears =
    (
      await db.get<{ n: number | null }>(
        `SELECT SUM(${remainingSql}) AS n FROM monthly_charges c WHERE c.student_id = ? AND c.month < ?`,
        [studentId, first],
      )
    )?.n ?? 0;
  return {
    lines,
    duePiasters: lines.reduce((s, l) => s + l.netPiasters, 0),
    paidPiasters: lines.reduce((s, l) => s + l.paidPiasters, 0),
    remainingPiasters: lines.reduce((s, l) => s + l.remainingPiasters, 0),
    arrearsPiasters: arrears,
  };
}

// Routes.

function clampPage(query: URLSearchParams) {
  return {
    page: Math.min(maxPage, Math.max(1, queryInt(query, 'page') ?? 1)),
    pageSize: Math.min(200, Math.max(1, queryInt(query, 'pageSize') ?? 50)),
    minAge: queryInt(query, 'minAge') ?? 0,
  };
}

export function reportRoutes(router: Router): void {
  const billing = { roles: Roles.staff, features: [FeatureKeys.billing] };
  const finance = { ...billing, permissions: [StaffRights.financeReports] };

  router.get('/api/reports/daily', billing, async (ctx, _p, req) => {
    const text = req.query.get('date');
    if (text !== null && !isDate(text)) {
      return invalid('date', ErrorCodes.outOfRange);
    }
    const user = ctx.user!;
    const finance =
      user.role === 'Manager' ||
      (user.permissions & StaffRights.financeReports) === StaffRights.financeReports;
    const withExpenses = finance && (await isFeatureEnabled(ctx, FeatureKeys.expenses));
    const withPayouts = finance && (await isFeatureEnabled(ctx, FeatureKeys.teacherPayroll));
    return fromResult(await daily(ctx, text ?? ctx.clock.today(), withExpenses, withPayouts));
  });
  router.get('/api/reports/overdue', billing, async (ctx, _p, req) => {
    const { page, pageSize, minAge } = clampPage(req.query);
    return { status: 200, body: await overdue(ctx, page, pageSize, minAge) };
  });
  router.post('/api/reports/overdue/export', finance, (ctx, _p, req) =>
    exportOverdue(ctx, clampPage(req.query).minAge),
  );
  router.get('/api/reports/overdue/aging', billing, async (ctx) => ({
    status: 200,
    body: await aging(ctx),
  }));
  router.get(
    '/api/reports/monthly',
    { ...finance, features: [FeatureKeys.billing, FeatureKeys.monthlyReport] },
    async (ctx, _p, req) => {
      const month = parseMonth(req.query.get('month'));
      return month
        ? fromResult(await monthly(ctx, month))
        : invalid('month', ErrorCodes.outOfRange);
    },
  );

  router.post('/api/students/:id/payment-reminder', billing, async (ctx, p) =>
    fromResult(await paymentReminder(ctx, idParam(p))),
  );
  router.get(
    '/api/reminders/template',
    { roles: Roles.manager, features: [FeatureKeys.billing] },
    async (ctx) => ({ status: 200, body: await getTemplate(ctx) }),
  );
  router.put(
    '/api/reminders/template',
    { roles: Roles.manager, features: [FeatureKeys.billing] },
    async (ctx, _p, req) => fromResult(await setTemplate(ctx, req.body)),
  );
  router.post(
    '/api/students/:id/absence-reminder',
    { roles: Roles.staff, features: [FeatureKeys.attendance] },
    async (ctx, p, req) => {
      const month = readMonth(ctx, req.query.get('month'));
      return month
        ? fromResult(await absenceReminder(ctx, idParam(p), month))
        : invalid('month', ErrorCodes.outOfRange);
    },
  );

  router.get('/api/students/:id/monthly-report', { roles: Roles.staff }, async (ctx, p, req) => {
    const current = monthStart(ctx.clock.today());
    const text = req.query.get('month');
    const month = text === null ? current : parseMonth(text);
    if (!month || month < earliestMonth || month > current) {
      return invalid('month', ErrorCodes.outOfRange);
    }
    return fromResult(await studentMonthlyReport(ctx, idParam(p), month));
  });
}
