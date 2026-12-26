import type { SqlExecutor, SqlValue } from '../db/sql';
import type { RequestContext } from './context';
import { Csv, CsvSheet, csvDownload, maxExportRows, tooManyRows } from './csv';
import { FeatureKeys } from './features';
import { ApiResponse, invalid } from './http';
import {
  addMonths,
  bodyOf,
  dateOrNull,
  inList,
  intOr,
  intOrNull,
  isDate,
  likeText,
  monthEnd,
  monthStart,
  optionalText,
  queryInt,
  requiredText,
} from './input';
import { StaffRights } from './permissions';
import { phoneSearchDigits } from './phones';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';
import {
  discountedStudents,
  siblingDiscountOf,
  siblingNotice,
  siblingReason,
  siblingRule,
} from './sibling-discount';

/** Monthly charges, payments and closed months, as the server's ChargeService, PaymentService and BooksService. */

export const earliestMonth = '2020-01-01';
const maxPage = 100_000;
const maxSearchLength = 100;
const userNameMaxLength = 150;

export const methodNames: Record<number, string> = {
  1: 'نقدي',
  2: 'محفظة إلكترونية',
  3: 'إنستاباي',
  4: 'تحويل بنكي',
  5: 'أخرى',
};

const truncate = (name: string): string => name.slice(0, userNameMaxLength);

/** "2026-12" as a month's first day, or null (as the server's TryParseMonth). */
export function parseMonth(text: string | null | undefined): string | null {
  return typeof text === 'string' && /^\d{4}-\d{2}$/.test(text) && isDate(`${text}-01`)
    ? `${text}-01`
    : null;
}

/** Whether the day falls in a closed month (the latest closed month or before it). */
export async function isClosed(db: SqlExecutor, day: string): Promise<boolean> {
  return !!(await db.get('SELECT 1 AS found FROM closed_months WHERE month >= ?', [
    monthStart(day),
  ]));
}

// Charges.

export interface ChargeView {
  id: number;
  studentId: number;
  studentName: string;
  groupId: number;
  groupName: string;
  month: string;
  amountPiasters: number;
  discountPiasters: number;
  discountReason: string | null;
  netPiasters: number;
  paidPiasters: number;
  remainingPiasters: number;
}

interface ChargeRow {
  id: number;
  student_id: number;
  student_name: string;
  group_id: number;
  group_name: string;
  month: string;
  amount_piasters: number;
  discount_piasters: number;
  discount_reason: string | null;
  paid_piasters: number;
}

export const chargeSelect = `SELECT c.id, c.student_id, s.full_name AS student_name, c.group_id,
    g.name AS group_name, c.month, c.amount_piasters, c.discount_piasters, c.discount_reason,
    c.paid_piasters
  FROM monthly_charges c
  JOIN students s ON s.id = c.student_id
  JOIN study_groups g ON g.id = c.group_id`;

export const chargeView = (c: ChargeRow): ChargeView => ({
  id: c.id,
  studentId: c.student_id,
  studentName: c.student_name,
  groupId: c.group_id,
  groupName: c.group_name,
  month: c.month,
  amountPiasters: c.amount_piasters,
  discountPiasters: c.discount_piasters,
  discountReason: c.discount_reason,
  netPiasters: c.amount_piasters - c.discount_piasters,
  paidPiasters: c.paid_piasters,
  remainingPiasters: c.amount_piasters - c.discount_piasters - c.paid_piasters,
});

async function generate(ctx: RequestContext, month: string): Promise<Result<unknown>> {
  const latest = addMonths(ctx.clock.today(), 1);
  if (month < earliestMonth || month > latest) {
    return Results.invalid('month', ErrorCodes.outOfRange);
  }
  if (await isClosed(ctx.db, month)) {
    return Results.conflict('month', ErrorCodes.monthClosed);
  }
  const lastDay = monthEnd(month);
  const due = await ctx.db.all<{ student_id: number; group_id: number; fee: number }>(
    `SELECT DISTINCT e.student_id, e.group_id, g.monthly_fee_piasters AS fee
     FROM enrollments e JOIN study_groups g ON g.id = e.group_id
     WHERE e.enrolled_on <= ? AND (e.left_on IS NULL OR e.left_on >= ?) AND g.monthly_fee_piasters > 0`,
    [lastDay, month],
  );
  const existing = new Set(
    (
      await ctx.db.all<{ student_id: number; group_id: number }>(
        'SELECT student_id, group_id FROM monthly_charges WHERE month = ?',
        [month],
      )
    ).map((c) => `${c.student_id}:${c.group_id}`),
  );
  const missing = due.filter((d) => !existing.has(`${d.student_id}:${d.group_id}`));
  const now = ctx.clock.now();
  const rule = await siblingRule(ctx);
  const discounted = await discountedStudents(ctx, rule, month);
  for (const d of missing) {
    const discount = discounted.has(d.student_id) ? siblingDiscountOf(rule, d.fee) : 0;
    await ctx.db.run(
      `INSERT INTO monthly_charges
         (student_id, group_id, month, amount_piasters, discount_piasters, discount_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [d.student_id, d.group_id, month, d.fee, discount, discount > 0 ? siblingReason : null, now],
    );
  }
  if (missing.length > 0) {
    await ctx.audit('charges.generated', 'month', month.slice(0, 7), {
      created: missing.length,
      existing: due.length - missing.length,
    });
  }
  return Results.ok({
    month,
    created: missing.length,
    alreadyExisting: due.length - missing.length,
  });
}

interface ChargeQuery {
  month: string | null;
  groupId: number | null;
  studentId: number | null;
  status: number;
  search: string | null;
}

function chargeStatus(text: string | null): number | null {
  if (text === null || text === '') {
    return 0;
  }
  const names: Record<string, number> = { all: 0, unpaid: 1, paid: 2 };
  const value = names[text.toLowerCase()] ?? intOrNull(text);
  return value !== null && value >= 0 && value <= 2 ? value : null;
}

function readChargeQuery(query: URLSearchParams): ChargeQuery | ApiResponse {
  const monthText = query.get('month');
  const month = monthText === null ? null : parseMonth(monthText);
  if (monthText !== null && !month) {
    return invalid('month', ErrorCodes.outOfRange);
  }
  const status = chargeStatus(query.get('status'));
  if (status === null) {
    return invalid('status', ErrorCodes.outOfRange);
  }
  return {
    month,
    groupId: queryInt(query, 'groupId'),
    studentId: queryInt(query, 'studentId'),
    status,
    search: query.get('search'),
  };
}

/** WHERE for a search box on a student: digits search the phones, anything else the name. */
export function studentSearch(
  search: string | null,
  alias = 's',
): { sql: string; args: SqlValue[] } | null {
  let text = search?.trim() ?? '';
  if (!text) {
    return null;
  }
  text = text.slice(0, maxSearchLength);
  const phone = phoneSearchDigits(text);
  if (phone !== null) {
    return {
      sql: `(${alias}.phone LIKE ? OR ${alias}.guardian_phone LIKE ?)`,
      args: [`%${phone}%`, `%${phone}%`],
    };
  }
  return { sql: `${alias}.full_name LIKE ? ESCAPE '\\'`, args: [`%${likeText(text)}%`] };
}

async function listCharges(db: SqlExecutor, query: ChargeQuery, page: number, pageSize: number) {
  const clauses: string[] = ['1 = 1'];
  const args: SqlValue[] = [];
  if (query.month) {
    clauses.push('c.month = ?');
    args.push(query.month);
  }
  if (query.groupId !== null) {
    clauses.push('c.group_id = ?');
    args.push(query.groupId);
  }
  if (query.studentId !== null) {
    clauses.push('c.student_id = ?');
    args.push(query.studentId);
  }
  const search = studentSearch(query.search);
  if (search) {
    clauses.push(search.sql);
    args.push(...search.args);
  }
  if (query.status === 1) {
    clauses.push('c.amount_piasters - c.discount_piasters - c.paid_piasters > 0');
  } else if (query.status === 2) {
    clauses.push('c.amount_piasters - c.discount_piasters - c.paid_piasters = 0');
  }
  const where = clauses.join(' AND ');
  const sums = await db.get<{
    n: number;
    amount: number | null;
    discount: number | null;
    paid: number | null;
  }>(
    `SELECT COUNT(*) AS n, SUM(c.amount_piasters) AS amount, SUM(c.discount_piasters) AS discount,
       SUM(c.paid_piasters) AS paid
     FROM monthly_charges c JOIN students s ON s.id = c.student_id WHERE ${where}`,
    args,
  );
  const amount = sums?.amount ?? 0;
  const discount = sums?.discount ?? 0;
  const paid = sums?.paid ?? 0;
  const rows = await db.all<ChargeRow>(
    `${chargeSelect} WHERE ${where}
     ORDER BY c.month DESC, s.full_name, g.name, c.id LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  const total = sums?.n ?? 0;
  return {
    items: rows.map(chargeView),
    total,
    page,
    pageSize,
    summary: {
      charges: total,
      amountPiasters: amount,
      discountPiasters: discount,
      netPiasters: amount - discount,
      paidPiasters: paid,
      remainingPiasters: amount - discount - paid,
    },
  };
}

export async function getCharge(db: SqlExecutor, id: number): Promise<ChargeView | null> {
  const row = await db.get<ChargeRow>(`${chargeSelect} WHERE c.id = ?`, [id]);
  return row ? chargeView(row) : null;
}

async function setDiscount(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<ChargeView>> {
  const charge = await ctx.db.get<{
    student_id: number;
    group_id: number;
    month: string;
    amount_piasters: number;
    paid_piasters: number;
  }>(
    'SELECT student_id, group_id, month, amount_piasters, paid_piasters FROM monthly_charges WHERE id = ?',
    [id],
  );
  if (!charge) {
    return Results.notFound();
  }
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const reason = optionalText(input['reason'], 200, 'reason', errors);
  const discount = intOr(input['discountPiasters']);
  if (discount < 0 || discount > charge.amount_piasters) {
    errors.add('discountPiasters', ErrorCodes.outOfRange);
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  if (await isClosed(ctx.db, charge.month)) {
    return Results.conflict('discountPiasters', ErrorCodes.monthClosed);
  }
  if (charge.amount_piasters - discount < charge.paid_piasters) {
    return Results.conflict('discountPiasters', ErrorCodes.belowPaid);
  }
  const keptReason = discount === 0 ? null : reason;
  await ctx.db.run(
    'UPDATE monthly_charges SET discount_piasters = ?, discount_reason = ?, updated_at = ? WHERE id = ?',
    [discount, keptReason, ctx.clock.now(), id],
  );
  await ctx.audit('charges.discount_set', 'charge', id, {
    studentId: charge.student_id,
    groupId: charge.group_id,
    month: charge.month.slice(0, 7),
    discountPiasters: discount,
    reason: keptReason,
  });
  return Results.ok((await getCharge(ctx.db, id))!);
}

async function exportCharges(ctx: RequestContext, query: URLSearchParams): Promise<ApiResponse> {
  const read = readChargeQuery(query);
  if ('status' in read && 'body' in read) {
    return read;
  }
  const q = read as ChargeQuery;
  const list = await listCharges(ctx.db, q, 1, maxExportRows);
  if (list.total > maxExportRows) {
    return tooManyRows();
  }
  const sheet = new CsvSheet(
    'الطالب',
    'المجموعة',
    'الشهر',
    'الاشتراك',
    'الخصم',
    'سبب الخصم',
    'الصافي',
    'المدفوع',
    'الباقي',
  );
  for (const c of list.items) {
    sheet.add(
      Csv.text(c.studentName),
      Csv.text(c.groupName),
      Csv.month(c.month),
      Csv.money(c.amountPiasters),
      Csv.money(c.discountPiasters),
      Csv.text(c.discountReason),
      Csv.money(c.netPiasters),
      Csv.money(c.paidPiasters),
      Csv.money(c.remainingPiasters),
    );
  }
  return csvDownload(
    ctx,
    'charges',
    {
      month: query.get('month'),
      groupId: q.groupId,
      studentId: q.studentId,
      status: q.status,
      search: q.search,
    },
    sheet,
  );
}

// Payments.

export interface PaymentListItem {
  id: number;
  receiptNumber: number;
  studentId: number;
  studentName: string;
  amountPiasters: number;
  paidOn: string;
  method: number;
  recordedByName: string;
  isVoided: boolean;
  refundedPiasters: number;
}

/** What was given back out of a payment `p`. */
const refundedSql =
  'COALESCE((SELECT SUM(r.amount_piasters) FROM refunds r WHERE r.payment_id = p.id), 0)';

interface PaymentRow {
  id: number;
  receipt_number: number;
  student_id: number;
  student_name: string;
  amount_piasters: number;
  paid_on: string;
  method: number;
  recorded_by_name: string;
  voided_at: string | null;
  refunded: number;
}

const paymentItem = (p: PaymentRow): PaymentListItem => ({
  id: p.id,
  receiptNumber: p.receipt_number,
  studentId: p.student_id,
  studentName: p.student_name,
  amountPiasters: p.amount_piasters,
  paidOn: p.paid_on,
  method: p.method,
  recordedByName: p.recorded_by_name,
  isVoided: p.voided_at !== null,
  refundedPiasters: p.refunded,
});

export async function getPayment(db: SqlExecutor, id: number): Promise<unknown | null> {
  const p = await db.get<{
    id: number;
    receipt_number: number;
    student_id: number;
    student_name: string;
    amount_piasters: number;
    paid_on: string;
    method: number;
    reference: string | null;
    notes: string | null;
    recorded_by_name: string;
    created_at: string;
    voided_at: string | null;
    voided_by_name: string | null;
    void_reason: string | null;
  }>(
    `SELECT p.*, s.full_name AS student_name FROM payments p JOIN students s ON s.id = p.student_id
     WHERE p.id = ?`,
    [id],
  );
  if (!p) {
    return null;
  }
  const allocations = await db.all<{
    charge_id: number;
    group_id: number;
    group_name: string;
    month: string;
    amount_piasters: number;
    remaining: number;
  }>(
    `SELECT a.charge_id, c.group_id, g.name AS group_name, c.month, a.amount_piasters,
       c.amount_piasters - c.discount_piasters - c.paid_piasters AS remaining
     FROM payment_allocations a
     JOIN monthly_charges c ON c.id = a.charge_id
     JOIN study_groups g ON g.id = c.group_id
     WHERE a.payment_id = ? ORDER BY c.month, g.name`,
    [id],
  );
  const refunds = await db.all<{
    id: number;
    charge_id: number;
    group_name: string;
    month: string;
    amount_piasters: number;
    refunded_on: string;
    method: number;
    reason: string;
    recorded_by_name: string;
    created_at: string;
  }>(
    `SELECT r.id, r.charge_id, g.name AS group_name, c.month, r.amount_piasters, r.refunded_on,
       r.method, r.reason, r.recorded_by_name, r.created_at
     FROM refunds r
     JOIN monthly_charges c ON c.id = r.charge_id
     JOIN study_groups g ON g.id = c.group_id
     WHERE r.payment_id = ? ORDER BY r.refunded_on, r.id`,
    [id],
  );
  const refunded = (rows: typeof refunds) => rows.reduce((sum, r) => sum + r.amount_piasters, 0);
  return {
    id: p.id,
    receiptNumber: p.receipt_number,
    studentId: p.student_id,
    studentName: p.student_name,
    amountPiasters: p.amount_piasters,
    paidOn: p.paid_on,
    method: p.method,
    reference: p.reference,
    notes: p.notes,
    recordedByName: p.recorded_by_name,
    createdAtUtc: p.created_at,
    isVoided: p.voided_at !== null,
    voidedAtUtc: p.voided_at,
    voidedByName: p.voided_by_name,
    voidReason: p.void_reason,
    allocations: allocations.map((a) => ({
      chargeId: a.charge_id,
      groupId: a.group_id,
      groupName: a.group_name,
      month: a.month,
      amountPiasters: a.amount_piasters,
      refundedPiasters: refunded(refunds.filter((r) => r.charge_id === a.charge_id)),
      chargeRemainingPiasters: a.remaining,
    })),
    refundedPiasters: refunded(refunds),
    refunds: refunds.map((r) => ({
      id: r.id,
      chargeId: r.charge_id,
      groupName: r.group_name,
      month: r.month,
      amountPiasters: r.amount_piasters,
      refundedOn: r.refunded_on,
      method: r.method,
      reason: r.reason,
      recordedByName: r.recorded_by_name,
      createdAtUtc: r.created_at,
    })),
  };
}

async function createPayment(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const input = bodyOf(body);
  const studentId = intOr(input['studentId']);
  if (!(await ctx.db.get('SELECT 1 AS found FROM students WHERE id = ?', [studentId]))) {
    return Results.invalid('studentId', ErrorCodes.notFound);
  }
  const errors = new ValidationErrors();
  const notes = optionalText(input['notes'], 500, 'notes', errors);
  const method =
    input['method'] === null || input['method'] === undefined ? 1 : intOr(input['method'], -1);
  if (method < 1 || method > 5) {
    errors.add('method', ErrorCodes.outOfRange);
  }
  // Cash has no reference; one typed before switching back to cash is dropped.
  const reference =
    method === 1 ? null : optionalText(input['reference'], 100, 'reference', errors);
  const today = ctx.clock.today();
  const paidOn = dateOrNull(input['paidOn']) ?? today;
  if (paidOn > today) {
    errors.add('paidOn', ErrorCodes.inFuture);
  } else if (paidOn < earliestMonth) {
    errors.add('paidOn', ErrorCodes.outOfRange);
  } else if (await isClosed(ctx.db, paidOn)) {
    errors.add('paidOn', ErrorCodes.monthClosed);
  }
  const allocations = (
    Array.isArray(input['allocations']) ? (input['allocations'] as unknown[]) : []
  ).map((a) => ({
    chargeId: intOr(bodyOf(a)['chargeId']),
    amount: intOr(bodyOf(a)['amountPiasters']),
  }));
  if (allocations.length === 0) {
    errors.add('allocations', ErrorCodes.required);
  } else if (allocations.length > 50) {
    errors.add('allocations', ErrorCodes.tooMany);
  } else if (new Set(allocations.map((a) => a.chargeId)).size !== allocations.length) {
    errors.add('allocations', ErrorCodes.duplicated);
  } else if (allocations.some((a) => a.amount <= 0)) {
    errors.add('allocations', ErrorCodes.outOfRange);
  } else {
    const ids = allocations.map((a) => a.chargeId);
    const charges = new Map(
      (
        await ctx.db.all<{ id: number; student_id: number; remaining: number }>(
          `SELECT id, student_id, amount_piasters - discount_piasters - paid_piasters AS remaining
           FROM monthly_charges WHERE id IN ${inList(ids)}`,
          ids,
        )
      ).map((c) => [c.id, c]),
    );
    for (const a of allocations) {
      const charge = charges.get(a.chargeId);
      if (!charge) {
        errors.add('allocations', ErrorCodes.notFound);
      } else if (charge.student_id !== studentId) {
        errors.add('allocations', ErrorCodes.wrongStudent);
      } else if (a.amount > charge.remaining) {
        errors.add('allocations', ErrorCodes.exceedsRemaining);
      }
    }
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const last =
    (await ctx.db.get<{ n: number | null }>('SELECT MAX(receipt_number) AS n FROM payments'))?.n ??
    0;
  const amount = allocations.reduce((sum, a) => sum + a.amount, 0);
  const actor = ctx.actor;
  const id = (
    await ctx.db.run(
      `INSERT INTO payments (receipt_number, student_id, amount_piasters, paid_on, method, reference, notes,
         recorded_by_user_id, recorded_by_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        last + 1,
        studentId,
        amount,
        paidOn,
        method,
        reference,
        notes,
        actor.userId,
        truncate(actor.name),
        ctx.clock.now(),
      ],
    )
  ).lastId;
  for (const a of allocations) {
    await ctx.db.run(
      'INSERT INTO payment_allocations (payment_id, charge_id, amount_piasters) VALUES (?, ?, ?)',
      [id, a.chargeId, a.amount],
    );
    await ctx.db.run(
      'UPDATE monthly_charges SET paid_piasters = paid_piasters + ?, updated_at = ? WHERE id = ?',
      [a.amount, ctx.clock.now(), a.chargeId],
    );
  }
  await ctx.audit('payments.created', 'payment', last + 1, {
    studentId,
    amountPiasters: amount,
    paidOn,
    method,
    reference,
  });
  return Results.ok(await getPayment(ctx.db, id));
}

async function voidPayment(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<unknown>> {
  const payment = await ctx.db.get<{
    receipt_number: number;
    student_id: number;
    amount_piasters: number;
    method: number;
    paid_on: string;
    voided_at: string | null;
  }>(
    'SELECT receipt_number, student_id, amount_piasters, method, paid_on, voided_at FROM payments WHERE id = ?',
    [id],
  );
  if (!payment) {
    return Results.notFound();
  }
  const errors = new ValidationErrors();
  const reason = requiredText(bodyOf(body)['reason'], 200, 'reason', errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  if (payment.voided_at !== null) {
    return Results.conflict('id', ErrorCodes.alreadyVoided);
  }
  if (await ctx.db.get('SELECT 1 AS found FROM refunds WHERE payment_id = ?', [id])) {
    return Results.conflict('id', ErrorCodes.hasRefunds);
  }
  if (await isClosed(ctx.db, payment.paid_on)) {
    return Results.conflict('id', ErrorCodes.monthClosed);
  }
  const actor = ctx.actor;
  const now = ctx.clock.now();
  await ctx.db.run(
    'UPDATE payments SET voided_at = ?, voided_by_user_id = ?, voided_by_name = ?, void_reason = ? WHERE id = ?',
    [now, actor.userId, truncate(actor.name), reason, id],
  );
  for (const a of await ctx.db.all<{ charge_id: number; amount_piasters: number }>(
    'SELECT charge_id, amount_piasters FROM payment_allocations WHERE payment_id = ?',
    [id],
  )) {
    await ctx.db.run(
      'UPDATE monthly_charges SET paid_piasters = paid_piasters - ?, updated_at = ? WHERE id = ?',
      [a.amount_piasters, now, a.charge_id],
    );
  }
  await ctx.audit('payments.voided', 'payment', payment.receipt_number, {
    studentId: payment.student_id,
    amountPiasters: payment.amount_piasters,
    method: payment.method,
    reason,
  });
  return Results.ok(await getPayment(ctx.db, id));
}

/**
 * Gives back part (or all) of what a payment put on one of its charges (managers). The payment
 * keeps its amount; the money goes out on the refund's own date, and the charge is unpaid by that
 * much again unless what is left of it is written off as a discount.
 */
async function refundPayment(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<unknown>> {
  const payment = await ctx.db.get<{
    receipt_number: number;
    student_id: number;
    paid_on: string;
    voided_at: string | null;
  }>('SELECT receipt_number, student_id, paid_on, voided_at FROM payments WHERE id = ?', [id]);
  if (!payment) {
    return Results.notFound();
  }
  if (payment.voided_at !== null) {
    return Results.conflict('id', ErrorCodes.alreadyVoided);
  }
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const reason = requiredText(input['reason'], 200, 'reason', errors);
  const method =
    input['method'] === null || input['method'] === undefined ? 1 : intOr(input['method'], -1);
  if (method < 1 || method > 5) {
    errors.add('method', ErrorCodes.outOfRange);
  }
  const today = ctx.clock.today();
  const refundedOn = dateOrNull(input['refundedOn']) ?? today;
  if (refundedOn > today) {
    errors.add('refundedOn', ErrorCodes.inFuture);
  } else if (refundedOn < payment.paid_on) {
    errors.add('refundedOn', ErrorCodes.beforePayment);
  } else if (await isClosed(ctx.db, refundedOn)) {
    errors.add('refundedOn', ErrorCodes.monthClosed);
  }
  const amount = intOr(input['amountPiasters']);
  const charge = await ctx.db.get<{
    id: number;
    student_id: number;
    group_id: number;
    month: string;
    left_piasters: number;
  }>(
    `SELECT c.id, c.student_id, c.group_id, c.month,
       a.amount_piasters - COALESCE((SELECT SUM(r.amount_piasters) FROM refunds r
         WHERE r.payment_id = a.payment_id AND r.charge_id = a.charge_id), 0) AS left_piasters
     FROM payment_allocations a JOIN monthly_charges c ON c.id = a.charge_id
     WHERE a.payment_id = ? AND a.charge_id = ?`,
    [id, intOr(input['chargeId'])],
  );
  if (!charge) {
    errors.add('chargeId', ErrorCodes.notFound);
  } else if (amount <= 0) {
    errors.add('amountPiasters', ErrorCodes.outOfRange);
  } else if (amount > charge.left_piasters) {
    errors.add('amountPiasters', ErrorCodes.exceedsPaid);
  }
  // The same rule as any discount: a closed month's charges keep theirs.
  const discountRemainder = input['discountRemainder'] === true;
  if (discountRemainder && charge && (await isClosed(ctx.db, charge.month))) {
    errors.add('discountRemainder', ErrorCodes.monthClosed);
  }
  if (errors.any || !charge) {
    return Results.invalidMany(errors);
  }
  const actor = ctx.actor;
  const now = ctx.clock.now();
  await ctx.db.run(
    'UPDATE monthly_charges SET paid_piasters = paid_piasters - ?, updated_at = ? WHERE id = ?',
    [amount, now, charge.id],
  );
  await ctx.db.run(
    `INSERT INTO refunds (payment_id, charge_id, amount_piasters, refunded_on, method, reason,
       recorded_by_user_id, recorded_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, charge.id, amount, refundedOn, method, reason, actor.userId, truncate(actor.name), now],
  );
  const month = charge.month.slice(0, 7);
  await ctx.audit('payments.refunded', 'payment', payment.receipt_number, {
    studentId: payment.student_id,
    amountPiasters: amount,
    refundedOn,
    method,
    month,
    reason,
  });
  if (discountRemainder) {
    await ctx.db.run(
      `UPDATE monthly_charges SET discount_piasters = amount_piasters - paid_piasters,
         discount_reason = COALESCE(discount_reason, ?), updated_at = ? WHERE id = ?`,
      [reason, now, charge.id],
    );
    const set = (await ctx.db.get<{ discount_piasters: number; discount_reason: string | null }>(
      'SELECT discount_piasters, discount_reason FROM monthly_charges WHERE id = ?',
      [charge.id],
    ))!;
    await ctx.audit('charges.discount_set', 'charge', charge.id, {
      studentId: charge.student_id,
      groupId: charge.group_id,
      month,
      discountPiasters: set.discount_piasters,
      reason: set.discount_reason,
    });
  }
  return Results.ok(await getPayment(ctx.db, id));
}

interface PaymentQuery {
  studentId: number | null;
  from: string | null;
  to: string | null;
  includeVoided: boolean;
  search: string | null;
  recordedBy: number | null;
  method: number | null;
}

function readPaymentQuery(query: URLSearchParams): PaymentQuery | ApiResponse {
  const method = queryInt(query, 'method');
  if (method !== null && (method < 1 || method > 5)) {
    return invalid('method', ErrorCodes.outOfRange);
  }
  const from = query.get('from');
  const to = query.get('to');
  if (from !== null && !isDate(from)) {
    return invalid('from', ErrorCodes.outOfRange);
  }
  if (to !== null && !isDate(to)) {
    return invalid('to', ErrorCodes.outOfRange);
  }
  const voided = query.get('includeVoided');
  return {
    studentId: queryInt(query, 'studentId'),
    from,
    to,
    includeVoided: voided === null ? true : voided.toLowerCase() === 'true',
    search: query.get('search'),
    recordedBy: queryInt(query, 'recordedBy'),
    method,
  };
}

export async function listPayments(
  db: SqlExecutor,
  query: PaymentQuery,
  page: number,
  pageSize: number,
) {
  const clauses: string[] = ['1 = 1'];
  const args: SqlValue[] = [];
  const add = (sql: string, ...values: SqlValue[]) => {
    clauses.push(sql);
    args.push(...values);
  };
  if (query.studentId !== null) add('p.student_id = ?', query.studentId);
  if (query.from) add('p.paid_on >= ?', query.from);
  if (query.to) add('p.paid_on <= ?', query.to);
  // The newest name each person received under (a renamed account shows once).
  const byUser = new Map<number, string>();
  for (const r of await db.all<{ user_id: number; name: string }>(
    `SELECT p.recorded_by_user_id AS user_id, p.recorded_by_name AS name FROM payments p
     WHERE ${clauses.join(' AND ')} ORDER BY p.id DESC`,
    args,
  )) {
    if (!byUser.has(r.user_id)) {
      byUser.set(r.user_id, r.name);
    }
  }
  const recorders = [...byUser].map(([user_id, name]) => ({ user_id, name }));
  if (query.recordedBy !== null) add('p.recorded_by_user_id = ?', query.recordedBy);
  if (query.method !== null) add('p.method = ?', query.method);

  let text = query.search?.trim() ?? '';
  if (text) {
    text = text.slice(0, maxSearchLength);
    const phone = phoneSearchDigits(text);
    if (phone === null) {
      add("s.full_name LIKE ? ESCAPE '\\'", `%${likeText(text)}%`);
    } else {
      let byReceipt = false;
      if (/^\d+$/.test(text) && Number(phone) > 0 && Number(phone) <= 2_147_483_647) {
        const found = await db.get(
          `SELECT 1 AS found FROM payments p JOIN students s ON s.id = p.student_id
           WHERE ${clauses.join(' AND ')} AND p.receipt_number = ?`,
          [...args, Number(phone)],
        );
        if (found) {
          add('p.receipt_number = ?', Number(phone));
          byReceipt = true;
        }
      }
      if (!byReceipt) {
        add('(s.phone LIKE ? OR s.guardian_phone LIKE ?)', `%${phone}%`, `%${phone}%`);
      }
    }
  }
  const from = 'FROM payments p JOIN students s ON s.id = p.student_id';
  const amount =
    (
      await db.get<{ n: number | null }>(
        `SELECT SUM(p.amount_piasters) AS n ${from} WHERE ${clauses.join(' AND ')} AND p.voided_at IS NULL`,
        args,
      )
    )?.n ?? 0;
  // A refunded payment is never voided, so every refund of the matching payments counts.
  const refunded =
    (
      await db.get<{ n: number | null }>(
        `SELECT SUM(${refundedSql}) AS n ${from} WHERE ${clauses.join(' AND ')}`,
        args,
      )
    )?.n ?? 0;
  if (!query.includeVoided) add('p.voided_at IS NULL');
  const where = clauses.join(' AND ');
  const total =
    (await db.get<{ n: number }>(`SELECT COUNT(*) AS n ${from} WHERE ${where}`, args))?.n ?? 0;
  const rows = await db.all<PaymentRow>(
    `SELECT p.id, p.receipt_number, p.student_id, s.full_name AS student_name, p.amount_piasters,
       p.paid_on, p.method, p.recorded_by_name, p.voided_at, ${refundedSql} AS refunded
     ${from} WHERE ${where} ORDER BY p.receipt_number DESC LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  return {
    items: rows.map(paymentItem),
    total,
    page,
    pageSize,
    amountPiasters: amount,
    recorders: recorders
      .map((r) => ({ userId: r.user_id, name: r.name }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    refundedPiasters: refunded,
  };
}

async function exportPayments(ctx: RequestContext, query: URLSearchParams): Promise<ApiResponse> {
  const read = readPaymentQuery(query);
  if ('status' in read && 'body' in read) {
    return read;
  }
  const q = read as PaymentQuery;
  const list = await listPayments(ctx.db, q, 1, maxExportRows);
  if (list.total > maxExportRows) {
    return tooManyRows();
  }
  const sheet = new CsvSheet(
    'رقم الإيصال',
    'التاريخ',
    'الطالب',
    'المبلغ',
    'طريقة الدفع',
    'استلمها',
    'الحالة',
    'المردود منها',
  );
  for (const p of list.items) {
    sheet.add(
      Csv.number(p.receiptNumber),
      Csv.date(p.paidOn),
      Csv.text(p.studentName),
      Csv.money(p.amountPiasters),
      Csv.text(methodNames[p.method] ?? ''),
      Csv.text(p.recordedByName),
      Csv.text(p.isVoided ? 'ملغاة' : 'سارية'),
      Csv.money(p.refundedPiasters),
    );
  }
  return csvDownload(ctx, 'payments', q, sheet);
}

// A student's account and the family statement.

const maxSiblings = 10;

async function siblings(db: SqlExecutor, studentId: number, guardianPhone: string) {
  return db.all<{ id: number; full_name: string; is_active: number }>(
    `SELECT id, full_name, is_active FROM students WHERE guardian_phone = ? AND id <> ?
     ORDER BY is_active DESC, full_name, id LIMIT ?`,
    [guardianPhone, studentId, maxSiblings + 1],
  );
}

export async function balance(ctx: RequestContext, studentId: number): Promise<Result<unknown>> {
  const student = await ctx.db.get<{
    id: number;
    full_name: string;
    guardian_phone: string | null;
  }>('SELECT id, full_name, guardian_phone FROM students WHERE id = ?', [studentId]);
  if (!student) {
    return Results.notFound();
  }
  const charges = (
    await ctx.db.all<ChargeRow>(
      `${chargeSelect} WHERE c.student_id = ? ORDER BY c.month DESC, g.name`,
      [studentId],
    )
  ).map(chargeView);
  const payments = (
    await listPayments(
      ctx.db,
      {
        studentId,
        from: null,
        to: null,
        includeVoided: true,
        search: null,
        recordedBy: null,
        method: null,
      },
      1,
      20,
    )
  ).items;
  const currentMonth = monthStart(ctx.clock.today());
  let family: { studentId: number; fullName: string; isActive: boolean; duePiasters: number }[] =
    [];
  if (student.guardian_phone) {
    for (const s of await siblings(ctx.db, studentId, student.guardian_phone)) {
      const due = await ctx.db.get<{ n: number | null }>(
        `SELECT SUM(amount_piasters - discount_piasters - paid_piasters) AS n FROM monthly_charges
         WHERE student_id = ? AND month <= ?`,
        [s.id, currentMonth],
      );
      family.push({
        studentId: s.id,
        fullName: s.full_name,
        isActive: s.is_active === 1,
        duePiasters: due?.n ?? 0,
      });
    }
  }
  const more = family.length > maxSiblings;
  family = family.slice(0, maxSiblings);
  const due = charges
    .filter((c) => c.month <= currentMonth)
    .reduce((sum, c) => sum + c.remainingPiasters, 0);
  return Results.ok({
    studentId: student.id,
    studentName: student.full_name,
    netPiasters: charges.reduce((sum, c) => sum + c.netPiasters, 0),
    paidPiasters: charges.reduce((sum, c) => sum + c.paidPiasters, 0),
    duePiasters: due,
    upcomingPiasters: charges
      .filter((c) => c.month > currentMonth)
      .reduce((sum, c) => sum + c.remainingPiasters, 0),
    charges,
    recentPayments: payments,
    siblings: family,
    moreSiblings: more,
    familyDuePiasters: due + family.reduce((sum, s) => sum + s.duePiasters, 0),
    siblingDiscount: await siblingNotice(ctx, studentId),
  });
}

async function familyStatement(ctx: RequestContext, studentId: number): Promise<Result<unknown>> {
  const student = await ctx.db.get<{
    id: number;
    full_name: string;
    is_active: number;
    guardian_name: string | null;
    guardian_phone: string | null;
  }>('SELECT id, full_name, is_active, guardian_name, guardian_phone FROM students WHERE id = ?', [
    studentId,
  ]);
  if (!student) {
    return Results.notFound();
  }
  const members = [
    { id: student.id, fullName: student.full_name, isActive: student.is_active === 1 },
  ];
  let more = false;
  if (student.guardian_phone) {
    const found = await siblings(ctx.db, studentId, student.guardian_phone);
    more = found.length > maxSiblings;
    members.push(
      ...found
        .slice(0, maxSiblings)
        .map((s) => ({ id: s.id, fullName: s.full_name, isActive: s.is_active === 1 })),
    );
  }
  const currentMonth = monthStart(ctx.clock.today());
  const ids = members.map((m) => m.id);
  const lines = await ctx.db.all<ChargeRow>(
    `${chargeSelect} WHERE c.student_id IN ${inList(ids)} AND c.month <= ?
       AND c.amount_piasters - c.discount_piasters - c.paid_piasters > 0
     ORDER BY c.month, g.name, c.id`,
    [...ids, currentMonth],
  );
  const family = members.map((m) => {
    const own = lines
      .filter((l) => l.student_id === m.id)
      .map((l) => {
        const v = chargeView(l);
        return {
          chargeId: v.id,
          groupName: v.groupName,
          month: v.month,
          netPiasters: v.netPiasters,
          paidPiasters: v.paidPiasters,
          remainingPiasters: v.remainingPiasters,
        };
      });
    return {
      studentId: m.id,
      fullName: m.fullName,
      isActive: m.isActive,
      lines: own,
      duePiasters: own.reduce((sum, l) => sum + l.remainingPiasters, 0),
    };
  });
  return Results.ok({
    date: ctx.clock.today(),
    month: currentMonth,
    guardianName: student.guardian_name,
    guardianPhone: student.guardian_phone,
    members: family,
    moreSiblings: more,
    duePiasters: family.reduce((sum, m) => sum + m.duePiasters, 0),
  });
}

// Closed months.

async function books(ctx: RequestContext) {
  const closed = await ctx.db.all<{ month: string; created_at: string; closed_by_name: string }>(
    'SELECT month, created_at, closed_by_name FROM closed_months ORDER BY month DESC LIMIT 24',
  );
  const latestClosable = addMonths(ctx.clock.today(), -1);
  const through = closed[0]?.month ?? null;
  const next = through && addMonths(through, 1) <= latestClosable ? addMonths(through, 1) : null;
  return {
    closedThrough: through,
    nextToClose: next,
    latestClosable,
    closed: closed.map((m) => ({
      month: m.month,
      closedAtUtc: m.created_at,
      closedByName: m.closed_by_name,
    })),
  };
}

async function closeMonth(ctx: RequestContext, month: string): Promise<Result<unknown>> {
  if (month < earliestMonth || month > addMonths(ctx.clock.today(), -1)) {
    return Results.invalid('month', ErrorCodes.outOfRange);
  }
  const last =
    (await ctx.db.get<{ m: string | null }>('SELECT MAX(month) AS m FROM closed_months'))?.m ??
    null;
  if (last) {
    if (month <= last) {
      return Results.conflict('month', ErrorCodes.alreadyClosed);
    }
    if (month !== addMonths(last, 1)) {
      return Results.conflict('month', ErrorCodes.notNext);
    }
  }
  const actor = ctx.actor;
  await ctx.db.run(
    'INSERT INTO closed_months (month, closed_by_user_id, closed_by_name, created_at) VALUES (?, ?, ?, ?)',
    [month, actor.userId, truncate(actor.name), ctx.clock.now()],
  );
  await ctx.audit('books.month_closed', 'month', month.slice(0, 7));
  return Results.ok(await books(ctx));
}

async function reopenMonth(
  ctx: RequestContext,
  month: string,
  body: unknown,
): Promise<Result<unknown>> {
  if (!(await ctx.db.get('SELECT 1 AS found FROM closed_months WHERE month = ?', [month]))) {
    return Results.notFound();
  }
  const errors = new ValidationErrors();
  const reason = requiredText(bodyOf(body)['reason'], 200, 'reason', errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  if (await ctx.db.get('SELECT 1 AS found FROM closed_months WHERE month > ?', [month])) {
    return Results.conflict('month', ErrorCodes.notLast);
  }
  await ctx.db.run('DELETE FROM closed_months WHERE month = ?', [month]);
  await ctx.audit('books.month_reopened', 'month', month.slice(0, 7), { reason });
  return Results.ok(await books(ctx));
}

const isResponse = (value: unknown): value is ApiResponse =>
  typeof value === 'object' && value !== null && 'status' in value && 'body' in value;

function pageOf(query: URLSearchParams, defaultSize: number, maxSize: number) {
  const page = Math.min(maxPage, Math.max(1, queryInt(query, 'page') ?? 1));
  const pageSize = Math.min(maxSize, Math.max(1, queryInt(query, 'pageSize') ?? defaultSize));
  return { page, pageSize };
}

export function billingRoutes(router: Router): void {
  const staff = { roles: Roles.staff, features: [FeatureKeys.billing] };
  const finance = { ...staff, permissions: [StaffRights.financeReports] };
  const manager = { roles: Roles.manager, features: [FeatureKeys.billing] };

  router.get('/api/charges', staff, async (ctx, _p, req) => {
    const query = readChargeQuery(req.query);
    if (isResponse(query)) {
      return query;
    }
    const { page, pageSize } = pageOf(req.query, 100, 200);
    return { status: 200, body: await listCharges(ctx.db, query, page, pageSize) };
  });
  router.post('/api/charges/export', finance, (ctx, _p, req) => exportCharges(ctx, req.query));
  router.post('/api/charges/generate', manager, async (ctx, _p, req) => {
    const month = parseMonth(req.query.get('month'));
    return month ? fromResult(await generate(ctx, month)) : invalid('month', ErrorCodes.outOfRange);
  });
  router.get('/api/charges/:id', staff, async (ctx, p) => {
    const charge = await getCharge(ctx.db, idParam(p));
    return fromResult(charge ? Results.ok(charge) : Results.notFound());
  });
  router.put(
    '/api/charges/:id/discount',
    { ...staff, permissions: [StaffRights.discounts] },
    async (ctx, p, req) => fromResult(await setDiscount(ctx, idParam(p), req.body)),
  );

  router.get('/api/payments', staff, async (ctx, _p, req) => {
    const query = readPaymentQuery(req.query);
    if (isResponse(query)) {
      return query;
    }
    const { page, pageSize } = pageOf(req.query, 50, 200);
    return { status: 200, body: await listPayments(ctx.db, query, page, pageSize) };
  });
  router.post('/api/payments/export', finance, (ctx, _p, req) => exportPayments(ctx, req.query));
  router.get('/api/payments/:id', staff, async (ctx, p) => {
    const payment = await getPayment(ctx.db, idParam(p));
    return fromResult(payment ? Results.ok(payment) : Results.notFound());
  });
  router.post(
    '/api/payments',
    { ...staff, permissions: [StaffRights.recordPayments] },
    async (ctx, _p, req) => fromResult(await createPayment(ctx, req.body), true),
  );
  router.post(
    '/api/payments/:id/void',
    { ...staff, permissions: [StaffRights.voidReceipts] },
    async (ctx, p, req) => fromResult(await voidPayment(ctx, idParam(p), req.body)),
  );
  // Managers only: money going out is not one of the employee permissions.
  router.post('/api/payments/:id/refunds', manager, async (ctx, p, req) =>
    fromResult(await refundPayment(ctx, idParam(p), req.body)),
  );
  router.get('/api/students/:id/balance', staff, async (ctx, p) =>
    fromResult(await balance(ctx, idParam(p))),
  );
  router.get('/api/students/:id/family-statement', staff, async (ctx, p) =>
    fromResult(await familyStatement(ctx, idParam(p))),
  );

  router.get('/api/books', manager, async (ctx) => ({ status: 200, body: await books(ctx) }));
  router.post('/api/books/:month/close', manager, async (ctx, p) => {
    const month = parseMonth(p['month']);
    return month
      ? fromResult(await closeMonth(ctx, month))
      : invalid('month', ErrorCodes.outOfRange);
  });
  router.post('/api/books/:month/reopen', manager, async (ctx, p, req) => {
    const month = parseMonth(p['month']);
    return month
      ? fromResult(await reopenMonth(ctx, month, req.body))
      : invalid('month', ErrorCodes.outOfRange);
  });
}
