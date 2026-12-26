import type { SqlExecutor, SqlValue } from '../db/sql';
import { earliestMonth, isClosed, parseMonth } from './billing';
import type { RequestContext } from './context';
import { Csv, CsvSheet, csvDownload, maxExportRows, tooManyRows } from './csv';
import { FeatureKeys } from './features';
import { ApiResponse, invalid } from './http';
import { addMonths, bodyOf, dateOrNull, intOr, isDate, queryInt, requiredText } from './input';
import { StaffRights } from './permissions';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/**
 * Expenses and the month's profit, as the server's ExpenseService. Like payments, expenses are
 * never edited or deleted: a mistake is voided, stays in the history and stops counting.
 */

export const expenseCategoryNames: Record<number, string> = {
  1: 'إيجار',
  2: 'رواتب الموظفين',
  3: 'كهرباء ومياه وإنترنت',
  4: 'أدوات ومستلزمات',
  5: 'دعاية وإعلان',
  6: 'صيانة',
  99: 'أخرى',
};

export const ExpenseLimits = { description: 200, voidReason: 200, maxAmount: 100_000_000 };
const userNameMaxLength = 150;
const maxPage = 100_000;
const truncate = (name: string) => name.slice(0, userNameMaxLength);

interface ExpenseRow {
  id: number;
  number: number;
  category: number;
  amount_piasters: number;
  spent_on: string;
  description: string;
  recorded_by_name: string;
  created_at: string;
  voided_at: string | null;
  voided_by_name: string | null;
  void_reason: string | null;
}

function expenseView(e: ExpenseRow) {
  return {
    id: e.id,
    number: e.number,
    category: e.category,
    amountPiasters: e.amount_piasters,
    spentOn: e.spent_on,
    description: e.description,
    recordedByName: e.recorded_by_name,
    createdAtUtc: e.created_at,
    isVoided: e.voided_at !== null,
    voidedAtUtc: e.voided_at,
    voidedByName: e.voided_by_name,
    voidReason: e.void_reason,
  };
}

async function getExpense(db: SqlExecutor, id: number) {
  const row = await db.get<ExpenseRow>('SELECT * FROM expenses WHERE id = ?', [id]);
  return row ? expenseView(row) : null;
}

interface ExpenseQuery {
  from: string | null;
  to: string | null;
  category: number | null;
  includeVoided: boolean;
}

function readQuery(query: URLSearchParams): ExpenseQuery | ApiResponse {
  const from = query.get('from');
  const to = query.get('to');
  if (from !== null && !isDate(from)) {
    return invalid('from', ErrorCodes.outOfRange);
  }
  if (to !== null && !isDate(to)) {
    return invalid('to', ErrorCodes.outOfRange);
  }
  const text = query.get('category');
  const category = text === null ? null : queryInt(query, 'category');
  if (text !== null && (category === null || !(category in expenseCategoryNames))) {
    return invalid('category', ErrorCodes.outOfRange);
  }
  const voided = query.get('includeVoided');
  return {
    from,
    to,
    category,
    includeVoided: voided === null ? true : voided.toLowerCase() === 'true',
  };
}

/** A page of expenses, with the total of the ones that count (not voided) over the whole filter. */
async function listExpenses(db: SqlExecutor, q: ExpenseQuery, page: number, pageSize: number) {
  const clauses = ['1 = 1'];
  const args: SqlValue[] = [];
  if (q.from !== null) {
    clauses.push('spent_on >= ?');
    args.push(q.from);
  }
  if (q.to !== null) {
    clauses.push('spent_on <= ?');
    args.push(q.to);
  }
  if (q.category !== null) {
    clauses.push('category = ?');
    args.push(q.category);
  }
  const amount =
    (
      await db.get<{ n: number | null }>(
        `SELECT SUM(amount_piasters) AS n FROM expenses WHERE ${clauses.join(' AND ')} AND voided_at IS NULL`,
        args,
      )
    )?.n ?? 0;
  if (!q.includeVoided) {
    clauses.push('voided_at IS NULL');
  }
  const where = clauses.join(' AND ');
  const total =
    (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM expenses WHERE ${where}`, args))?.n ??
    0;
  const rows = await db.all<ExpenseRow>(
    `SELECT * FROM expenses WHERE ${where} ORDER BY spent_on DESC, id DESC LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  return { items: rows.map(expenseView), total, page, pageSize, amountPiasters: amount };
}

async function createExpense(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const category = intOr(input['category']);
  if (!(category in expenseCategoryNames)) {
    errors.add('category', ErrorCodes.outOfRange);
  }
  const amount = intOr(input['amountPiasters']);
  if (amount <= 0 || amount > ExpenseLimits.maxAmount) {
    errors.add('amountPiasters', ErrorCodes.outOfRange);
  }
  const today = ctx.clock.today();
  const spentOn = dateOrNull(input['spentOn']) ?? today;
  if (spentOn > today) {
    errors.add('spentOn', ErrorCodes.inFuture);
  } else if (spentOn < earliestMonth) {
    errors.add('spentOn', ErrorCodes.outOfRange);
  } else if (await isClosed(ctx.db, spentOn)) {
    errors.add('spentOn', ErrorCodes.monthClosed);
  }
  const description = requiredText(
    input['description'],
    ExpenseLimits.description,
    'description',
    errors,
  );
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const number =
    ((await ctx.db.get<{ n: number | null }>('SELECT MAX(number) AS n FROM expenses'))?.n ?? 0) + 1;
  const actor = ctx.actor;
  const { lastId } = await ctx.db.run(
    `INSERT INTO expenses (number, category, amount_piasters, spent_on, description,
       recorded_by_user_id, recorded_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      number,
      category,
      amount,
      spentOn,
      description,
      actor.userId,
      truncate(actor.name),
      ctx.clock.now(),
    ],
  );
  await ctx.audit('expenses.created', 'expense', number, {
    category,
    amountPiasters: amount,
    spentOn,
    description,
  });
  return Results.ok(await getExpense(ctx.db, lastId));
}

async function voidExpense(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<unknown>> {
  const expense = await ctx.db.get<ExpenseRow>('SELECT * FROM expenses WHERE id = ?', [id]);
  if (!expense) {
    return Results.notFound();
  }
  const errors = new ValidationErrors();
  const reason = requiredText(bodyOf(body)['reason'], ExpenseLimits.voidReason, 'reason', errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  if (expense.voided_at !== null) {
    return Results.conflict('id', ErrorCodes.alreadyVoided);
  }
  if (await isClosed(ctx.db, expense.spent_on)) {
    return Results.conflict('id', ErrorCodes.monthClosed);
  }
  const actor = ctx.actor;
  await ctx.db.run(
    `UPDATE expenses SET voided_at = ?, voided_by_user_id = ?, voided_by_name = ?, void_reason = ?
     WHERE id = ?`,
    [ctx.clock.now(), actor.userId, truncate(actor.name), reason, id],
  );
  await ctx.audit('expenses.voided', 'expense', expense.number, {
    category: expense.category,
    amountPiasters: expense.amount_piasters,
    reason,
  });
  return Results.ok(await getExpense(ctx.db, id));
}

/**
 * Money in and out in one month, by date: payments (not voided) dated in the month, minus
 * refunds, expenses and teacher payouts (not voided) dated in the month.
 */
async function profit(ctx: RequestContext, month: string): Promise<Result<unknown>> {
  if (month < earliestMonth) {
    return Results.invalid('month', ErrorCodes.outOfRange);
  }
  const next = addMonths(month, 1);
  const sum = async (sql: string) =>
    (await ctx.db.get<{ n: number | null }>(sql, [month, next]))?.n ?? 0;
  const cash = await sum(
    'SELECT SUM(amount_piasters) AS n FROM payments WHERE paid_on >= ? AND paid_on < ? AND voided_at IS NULL',
  );
  const refunded = await sum(
    'SELECT SUM(amount_piasters) AS n FROM refunds WHERE refunded_on >= ? AND refunded_on < ?',
  );
  const payouts = await sum(
    'SELECT SUM(amount_piasters) AS n FROM teacher_payouts WHERE paid_on >= ? AND paid_on < ? AND voided_at IS NULL',
  );
  const categories = (
    await ctx.db.all<{ category: number; count: number; amount: number }>(
      `SELECT category, COUNT(*) AS count, SUM(amount_piasters) AS amount FROM expenses
       WHERE spent_on >= ? AND spent_on < ? AND voided_at IS NULL GROUP BY category`,
      [month, next],
    )
  )
    .map((c) => ({ category: c.category, count: c.count, amountPiasters: c.amount }))
    .sort((a, b) => b.amountPiasters - a.amountPiasters || a.category - b.category);
  const spent = categories.reduce((s, c) => s + c.amountPiasters, 0);
  return Results.ok({
    month,
    cashReceivedPiasters: cash,
    refundedPiasters: refunded,
    expensesPiasters: spent,
    teacherPayoutsPiasters: payouts,
    netPiasters: cash - refunded - spent - payouts,
    categories,
  });
}

async function exportExpenses(ctx: RequestContext, query: URLSearchParams): Promise<ApiResponse> {
  const q = readQuery(query);
  if ('status' in q && 'body' in q) {
    return q;
  }
  const read = q as ExpenseQuery;
  const list = await listExpenses(ctx.db, read, 1, maxExportRows);
  if (list.total > maxExportRows) {
    return tooManyRows();
  }
  const sheet = new CsvSheet(
    'الرقم',
    'التاريخ',
    'البند',
    'المبلغ',
    'الوصف',
    'سجله',
    'الحالة',
    'سبب الإلغاء',
  );
  for (const e of list.items) {
    sheet.add(
      Csv.number(e.number),
      Csv.date(e.spentOn),
      Csv.text(expenseCategoryNames[e.category] ?? 'أخرى'),
      Csv.money(e.amountPiasters),
      Csv.text(e.description),
      Csv.text(e.recordedByName),
      Csv.text(e.isVoided ? 'ملغى' : 'ساري'),
      Csv.text(e.voidReason),
    );
  }
  return csvDownload(
    ctx,
    'expenses',
    {
      from: read.from,
      to: read.to,
      category: read.category,
      includeVoided: read.includeVoided,
    },
    sheet,
  );
}

const isResponse = (value: unknown): value is ApiResponse =>
  typeof value === 'object' && value !== null && 'status' in value && 'body' in value;

export function expenseRoutes(router: Router): void {
  const expenses = {
    roles: Roles.staff,
    features: [FeatureKeys.expenses],
    permissions: [StaffRights.expenses],
  };

  router.get('/api/expenses', expenses, async (ctx, _p, req) => {
    const q = readQuery(req.query);
    if (isResponse(q)) {
      return q;
    }
    const page = Math.min(maxPage, Math.max(1, queryInt(req.query, 'page') ?? 1));
    const pageSize = Math.min(200, Math.max(1, queryInt(req.query, 'pageSize') ?? 50));
    return { status: 200, body: await listExpenses(ctx.db, q, page, pageSize) };
  });
  router.post('/api/expenses/export', expenses, (ctx, _p, req) => exportExpenses(ctx, req.query));
  router.get('/api/expenses/:id', expenses, async (ctx, p) => {
    const expense = await getExpense(ctx.db, idParam(p));
    return fromResult(expense ? Results.ok(expense) : Results.notFound());
  });
  router.post('/api/expenses', expenses, async (ctx, _p, req) =>
    fromResult(await createExpense(ctx, req.body), true),
  );
  router.post('/api/expenses/:id/void', expenses, async (ctx, p, req) =>
    fromResult(await voidExpense(ctx, idParam(p), req.body)),
  );
  router.get(
    '/api/reports/profit',
    { ...expenses, permissions: [StaffRights.financeReports] },
    async (ctx, _p, req) => {
      const month = parseMonth(req.query.get('month'));
      return month ? fromResult(await profit(ctx, month)) : invalid('month', ErrorCodes.outOfRange);
    },
  );
}
