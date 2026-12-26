import type { SqlExecutor, SqlValue } from '../db/sql';
import { earliestMonth, isClosed, parseMonth } from './billing';
import type { RequestContext } from './context';
import { Csv, CsvSheet, csvDownload, maxExportRows, tooManyRows } from './csv';
import { FeatureKeys } from './features';
import { ApiResponse, invalid } from './http';
import {
  addMonths,
  bodyOf,
  dateOrNull,
  intOr,
  intOrNull,
  monthStart,
  optionalText,
  queryInt,
  requiredText,
} from './input';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/**
 * Teacher pay, as the server's PayrollService: a rule per group from a month on, the monthly
 * statement computed from those rules, and payouts. The group's current teacher earns its
 * lines; a payout keeps the teacher it was paid to.
 */

export const PayKind = { percentage: 1, perSession: 2, fixedMonthly: 3 } as const;
export const PayrollLimits = {
  maxPercentBasisPoints: 10_000,
  maxAmount: 100_000_000,
  notes: 500,
  voidReason: 200,
};
const userNameMaxLength = 150;
const maxPage = 100_000;
const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const truncate = (name: string) => name.slice(0, userNameMaxLength);

interface RuleRow {
  group_id: number;
  effective_from: string;
  kind: number | null;
  percent_basis_points: number | null;
  amount_piasters: number | null;
}

interface RuleView {
  kind: number;
  percentBasisPoints: number | null;
  amountPiasters: number | null;
}

async function ruleRows(db: SqlExecutor, groupId: number | null): Promise<Map<number, RuleRow[]>> {
  const rows = await db.all<RuleRow>(
    `SELECT group_id, effective_from, kind, percent_basis_points, amount_piasters FROM group_pay_rules
     ${groupId === null ? '' : 'WHERE group_id = ?'}`,
    groupId === null ? [] : [groupId],
  );
  const byGroup = new Map<number, RuleRow[]>();
  for (const r of rows) {
    byGroup.set(r.group_id, [...(byGroup.get(r.group_id) ?? []), r]);
  }
  return byGroup;
}

/** The row in effect in the month: the latest one starting in it or before. */
function at(rows: readonly RuleRow[], month: string): RuleRow | null {
  return (
    rows
      .filter((r) => r.effective_from <= month)
      .sort((a, b) => ordinal(b.effective_from, a.effective_from))[0] ?? null
  );
}

function ruleView(row: RuleRow | null): RuleView | null {
  return row && row.kind !== null
    ? {
        kind: row.kind,
        percentBasisPoints: row.percent_basis_points,
        amountPiasters: row.amount_piasters,
      }
    : null;
}

interface GroupRef {
  id: number;
  name: string;
  teacher_id: number;
  teacher_name: string;
  is_active: number;
}

function item(group: GroupRef, rows: readonly RuleRow[], month: string) {
  const current = at(rows, month);
  const rule = ruleView(current);
  const later = rows
    .filter((r) => r.effective_from > month)
    .map((r) => r.effective_from)
    .sort();
  return {
    groupId: group.id,
    groupName: group.name,
    teacherId: group.teacher_id,
    teacherName: group.teacher_name,
    isActive: group.is_active === 1,
    rule,
    from: rule === null ? null : current!.effective_from,
    nextChange: later[0] ?? null,
  };
}

const groupSelect = `SELECT g.id, g.name, g.teacher_id, t.full_name AS teacher_name, g.is_active
  FROM study_groups g JOIN teachers t ON t.id = g.teacher_id`;

/** What a rule earns; shares are rounded down to the piaster. */
export function due(rule: RuleView, collected: number, sessions: number): number {
  switch (rule.kind) {
    case PayKind.percentage:
      return Math.floor(
        (collected * (rule.percentBasisPoints ?? 0)) / PayrollLimits.maxPercentBasisPoints,
      );
    case PayKind.perSession:
      return sessions * (rule.amountPiasters ?? 0);
    case PayKind.fixedMonthly:
      return rule.amountPiasters ?? 0;
    default:
      return 0;
  }
}

/** Every active group (and archived ones with a rule) with its rule as of the month. */
async function rules(ctx: RequestContext, month: string) {
  const groups = await ctx.db.all<GroupRef>(groupSelect);
  const rows = await ruleRows(ctx.db, null);
  return groups
    .map((g) => item(g, rows.get(g.id) ?? [], month))
    .filter((g) => g.isActive || g.rule !== null)
    .sort(
      (a, b) =>
        ordinal(a.teacherName, b.teacherName) ||
        ordinal(a.groupName, b.groupName) ||
        a.groupId - b.groupId,
    );
}

async function setRule(
  ctx: RequestContext,
  groupId: number,
  body: unknown,
): Promise<Result<unknown>> {
  const group = await ctx.db.get<GroupRef>(`${groupSelect} WHERE g.id = ?`, [groupId]);
  if (!group) {
    return Results.notFound();
  }
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const kindRaw = input['kind'];
  const kind = kindRaw === null || kindRaw === undefined ? null : intOrNull(kindRaw);
  let percent: number | null = null;
  let amount: number | null = null;
  if (kind === PayKind.percentage) {
    percent = intOrNull(input['percentBasisPoints']);
    if (percent === null) {
      errors.add('percentBasisPoints', ErrorCodes.required);
    } else if (percent < 0 || percent > PayrollLimits.maxPercentBasisPoints) {
      errors.add('percentBasisPoints', ErrorCodes.outOfRange);
    }
  } else if (kind === PayKind.perSession || kind === PayKind.fixedMonthly) {
    amount = intOrNull(input['amountPiasters']);
    if (amount === null) {
      errors.add('amountPiasters', ErrorCodes.required);
    } else if (amount < 0 || amount > PayrollLimits.maxAmount) {
      errors.add('amountPiasters', ErrorCodes.outOfRange);
    }
  } else if (kindRaw !== null && kindRaw !== undefined) {
    errors.add('kind', ErrorCodes.outOfRange);
  }
  const thisMonth = monthStart(ctx.clock.today());
  const fromRaw = input['from'];
  const from = fromRaw === null || fromRaw === undefined ? thisMonth : dateOrNull(fromRaw);
  if (
    from === null ||
    from.slice(8) !== '01' ||
    from < earliestMonth ||
    from > addMonths(thisMonth, 1)
  ) {
    errors.add('from', ErrorCodes.outOfRange);
  } else if (await isClosed(ctx.db, from)) {
    errors.add('from', ErrorCodes.monthClosed);
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const start = from!;
  const rows = (await ruleRows(ctx.db, groupId)).get(groupId) ?? [];
  const existing = rows.find((r) => r.effective_from === start);
  const before = at(
    rows.filter((r) => r.effective_from < start),
    start,
  );
  const now = ctx.clock.now();
  if (kind === null && (before === null || before.kind === null)) {
    // No rule before either: nothing to store, only an earlier change at this month to drop.
    if (existing) {
      await ctx.db.run('DELETE FROM group_pay_rules WHERE group_id = ? AND effective_from = ?', [
        groupId,
        start,
      ]);
    }
  } else if (existing) {
    await ctx.db.run(
      `UPDATE group_pay_rules SET kind = ?, percent_basis_points = ?, amount_piasters = ?, updated_at = ?
       WHERE group_id = ? AND effective_from = ?`,
      [kind, percent, amount, now, groupId, start],
    );
  } else {
    await ctx.db.run(
      `INSERT INTO group_pay_rules (group_id, effective_from, kind, percent_basis_points, amount_piasters, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [groupId, start, kind, percent, amount, now],
    );
  }
  await ctx.audit('payroll.rule_set', 'group', groupId, {
    group: group.name,
    kind,
    percentBasisPoints: percent,
    amountPiasters: amount,
    from: start.slice(0, 7),
  });
  const saved = (await ruleRows(ctx.db, groupId)).get(groupId) ?? [];
  return Results.ok(item(group, saved, start));
}

/**
 * Cancels a change set ahead: the group's row starting at `from`, a month after the current
 * one, is removed, so the rule before it carries on.
 */
async function cancelChange(
  ctx: RequestContext,
  groupId: number,
  from: string,
): Promise<Result<unknown>> {
  const group = await ctx.db.get<GroupRef>(`${groupSelect} WHERE g.id = ?`, [groupId]);
  if (!group) {
    return Results.notFound();
  }
  const thisMonth = monthStart(ctx.clock.today());
  if (from <= thisMonth) {
    return Results.invalid('from', ErrorCodes.outOfRange);
  }
  const removed = await ctx.db.run(
    'DELETE FROM group_pay_rules WHERE group_id = ? AND effective_from = ?',
    [groupId, from],
  );
  if (removed.changes === 0) {
    return Results.notFound();
  }
  await ctx.audit('payroll.rule_change_cancelled', 'group', groupId, {
    group: group.name,
    from: from.slice(0, 7),
  });
  const saved = (await ruleRows(ctx.db, groupId)).get(groupId) ?? [];
  return Results.ok(item(group, saved, thisMonth));
}

interface PayLine {
  groupId: number;
  groupName: string;
  rule: RuleView;
  charges: number;
  collectedPiasters: number;
  sessions: number;
  duePiasters: number;
  cancelledSessions: number;
  makeUpSessions: number;
}

interface TeacherStatement {
  teacherId: number;
  teacherName: string;
  lines: PayLine[];
  duePiasters: number;
  paidPiasters: number;
  remainingPiasters: number;
}

/**
 * What each teacher earned in a month by their groups' rules, what was paid for that month and
 * what is left. Groups with sessions or charges in the month but no rule are listed apart.
 */
export async function statement(ctx: RequestContext, month: string) {
  const next = addMonths(month, 1);
  const charges = new Map(
    (
      await ctx.db.all<{ group_id: number; count: number; collected: number }>(
        `SELECT group_id, COUNT(*) AS count, SUM(paid_piasters) AS collected FROM monthly_charges
         WHERE month = ? GROUP BY group_id`,
        [month],
      )
    ).map((c) => [c.group_id, c]),
  );
  const sessions = new Map(
    (
      await ctx.db.all<{ group_id: number; count: number }>(
        `SELECT group_id, COUNT(*) AS count FROM group_sessions WHERE date >= ? AND date < ?
         GROUP BY group_id`,
        [month, next],
      )
    ).map((s) => [s.group_id, s.count]),
  );
  // Shown beside the sessions held: a cancelled one is not among them, a make-up is once attendance is saved.
  const changes = new Map(
    (
      await ctx.db.all<{ group_id: number; cancelled: number; make_ups: number }>(
        `SELECT c.group_id, SUM(c.kind = 1) AS cancelled,
           SUM(c.kind = 2 AND EXISTS (SELECT 1 FROM group_sessions s
             WHERE s.group_id = c.group_id AND s.date = c.date)) AS make_ups
         FROM session_changes c WHERE c.date >= ? AND c.date < ? GROUP BY c.group_id`,
        [month, next],
      )
    ).map((c) => [c.group_id, c]),
  );
  const allRules = await ruleRows(ctx.db, null);
  const groups = await ctx.db.all<GroupRef>(groupSelect);
  const paid = await ctx.db.all<{ teacher_id: number; teacher_name: string; amount: number }>(
    `SELECT p.teacher_id, t.full_name AS teacher_name, SUM(p.amount_piasters) AS amount
     FROM teacher_payouts p JOIN teachers t ON t.id = p.teacher_id
     WHERE p.month = ? AND p.voided_at IS NULL GROUP BY p.teacher_id`,
    [month],
  );

  const lines: { teacherId: number; teacherName: string; line: PayLine }[] = [];
  const unruled: { groupId: number; groupName: string; teacherId: number; teacherName: string }[] =
    [];
  for (const g of groups) {
    const charge = charges.get(g.id);
    const held = sessions.get(g.id) ?? 0;
    if (held === 0 && !charge) {
      continue;
    }
    const rule = ruleView(at(allRules.get(g.id) ?? [], month));
    if (!rule) {
      unruled.push({
        groupId: g.id,
        groupName: g.name,
        teacherId: g.teacher_id,
        teacherName: g.teacher_name,
      });
      continue;
    }
    const collected = charge?.collected ?? 0;
    lines.push({
      teacherId: g.teacher_id,
      teacherName: g.teacher_name,
      line: {
        groupId: g.id,
        groupName: g.name,
        rule,
        charges: charge?.count ?? 0,
        collectedPiasters: collected,
        sessions: held,
        duePiasters: due(rule, collected, held),
        cancelledSessions: changes.get(g.id)?.cancelled ?? 0,
        makeUpSessions: changes.get(g.id)?.make_ups ?? 0,
      },
    });
  }

  const names = new Map<number, string>();
  for (const l of lines) {
    names.set(l.teacherId, l.teacherName);
  }
  for (const p of paid) {
    if (!names.has(p.teacher_id)) {
      names.set(p.teacher_id, p.teacher_name);
    }
  }
  const teachers: TeacherStatement[] = [...names]
    .map(([teacherId, teacherName]) => {
      const own = lines
        .filter((l) => l.teacherId === teacherId)
        .map((l) => l.line)
        .sort((a, b) => ordinal(a.groupName, b.groupName) || a.groupId - b.groupId);
      const owed = own.reduce((s, l) => s + l.duePiasters, 0);
      const paidAmount = paid.find((p) => p.teacher_id === teacherId)?.amount ?? 0;
      return {
        teacherId,
        teacherName,
        lines: own,
        duePiasters: owed,
        paidPiasters: paidAmount,
        remainingPiasters: owed - paidAmount,
      };
    })
    .sort((a, b) => ordinal(a.teacherName, b.teacherName) || a.teacherId - b.teacherId);
  unruled.sort((a, b) => ordinal(a.groupName, b.groupName) || a.groupId - b.groupId);
  const totalDue = teachers.reduce((s, t) => s + t.duePiasters, 0);
  const totalPaid = teachers.reduce((s, t) => s + t.paidPiasters, 0);
  return {
    month,
    teachers,
    groupsWithoutRule: unruled,
    duePiasters: totalDue,
    paidPiasters: totalPaid,
    remainingPiasters: totalDue - totalPaid,
  };
}

/** A pay rule as the payroll page words it, e.g. "70% من المحصل". */
export function ruleText(rule: RuleView | null): string {
  if (!rule) {
    return 'بدون قاعدة';
  }
  if (rule.kind === PayKind.percentage) {
    const percent = Math.round(rule.percentBasisPoints ?? 0) / 100;
    return `${percent}% من المحصل`;
  }
  const money = Csv.money(rule.amountPiasters ?? 0);
  return rule.kind === PayKind.perSession ? `${money} ج.م عن كل حصة` : `${money} ج.م شهريًا`;
}

async function exportStatement(
  ctx: RequestContext,
  month: string,
  text: string,
): Promise<ApiResponse> {
  const report = await statement(ctx, month);
  if (report.teachers.reduce((s, t) => s + t.lines.length + 1, 0) > maxExportRows) {
    return tooManyRows();
  }
  const sheet = new CsvSheet(
    'المدرس',
    'المجموعة',
    'الشهر',
    'طريقة الحساب',
    'عدد الاشتراكات',
    'المحصل',
    'عدد الحصص',
    'المستحق',
    'المصروف',
    'الباقي',
  );
  for (const t of report.teachers) {
    for (const line of t.lines) {
      sheet.add(
        Csv.text(t.teacherName),
        Csv.text(line.groupName),
        Csv.month(month),
        Csv.text(ruleText(line.rule)),
        Csv.number(line.charges),
        Csv.money(line.collectedPiasters),
        Csv.number(line.sessions),
        Csv.money(line.duePiasters),
        '',
        '',
      );
    }
    sheet.add(
      Csv.text(t.teacherName),
      Csv.text('الإجمالي'),
      Csv.month(month),
      '',
      '',
      '',
      '',
      Csv.money(t.duePiasters),
      Csv.money(t.paidPiasters),
      Csv.money(t.remainingPiasters),
    );
  }
  return csvDownload(ctx, 'payroll', { month: text }, sheet);
}

// Payouts.

interface PayoutRow {
  id: number;
  number: number;
  teacher_id: number;
  teacher_name: string;
  month: string;
  amount_piasters: number;
  paid_on: string;
  notes: string | null;
  recorded_by_name: string;
  created_at: string;
  voided_at: string | null;
  voided_by_name: string | null;
  void_reason: string | null;
}

const payoutSelect = `SELECT p.*, t.full_name AS teacher_name FROM teacher_payouts p
  JOIN teachers t ON t.id = p.teacher_id`;

function payoutView(p: PayoutRow) {
  return {
    id: p.id,
    number: p.number,
    teacherId: p.teacher_id,
    teacherName: p.teacher_name,
    month: p.month,
    amountPiasters: p.amount_piasters,
    paidOn: p.paid_on,
    notes: p.notes,
    recordedByName: p.recorded_by_name,
    createdAtUtc: p.created_at,
    isVoided: p.voided_at !== null,
    voidedAtUtc: p.voided_at,
    voidedByName: p.voided_by_name,
    voidReason: p.void_reason,
  };
}

async function getPayout(db: SqlExecutor, id: number) {
  const row = await db.get<PayoutRow>(`${payoutSelect} WHERE p.id = ?`, [id]);
  return row ? payoutView(row) : null;
}

async function listPayouts(
  db: SqlExecutor,
  q: { month: string | null; teacherId: number | null; includeVoided: boolean },
  page: number,
  pageSize: number,
) {
  const clauses = ['1 = 1'];
  const args: SqlValue[] = [];
  if (q.month !== null) {
    clauses.push('p.month = ?');
    args.push(q.month);
  }
  if (q.teacherId !== null) {
    clauses.push('p.teacher_id = ?');
    args.push(q.teacherId);
  }
  if (!q.includeVoided) {
    clauses.push('p.voided_at IS NULL');
  }
  const where = clauses.join(' AND ');
  const total =
    (
      await db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM teacher_payouts p WHERE ${where}`,
        args,
      )
    )?.n ?? 0;
  const rows = await db.all<PayoutRow>(
    `${payoutSelect} WHERE ${where} ORDER BY p.paid_on DESC, p.id DESC LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  return { items: rows.map(payoutView), total, page, pageSize };
}

async function pay(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const teacher = await ctx.db.get<{ id: number; full_name: string }>(
    'SELECT id, full_name FROM teachers WHERE id = ?',
    [intOr(input['teacherId'])],
  );
  if (!teacher) {
    errors.add('teacherId', ErrorCodes.notFound);
  }
  const thisMonth = monthStart(ctx.clock.today());
  const month = dateOrNull(input['month']);
  if (
    month === null ||
    month.slice(8) !== '01' ||
    month < earliestMonth ||
    month > addMonths(thisMonth, 1)
  ) {
    errors.add('month', ErrorCodes.outOfRange);
  }
  const amount = intOr(input['amountPiasters']);
  if (amount <= 0 || amount > PayrollLimits.maxAmount) {
    errors.add('amountPiasters', ErrorCodes.outOfRange);
  }
  const today = ctx.clock.today();
  const paidOn = dateOrNull(input['paidOn']) ?? today;
  if (paidOn > today) {
    errors.add('paidOn', ErrorCodes.inFuture);
  } else if (paidOn < earliestMonth) {
    errors.add('paidOn', ErrorCodes.outOfRange);
  } else if (await isClosed(ctx.db, paidOn)) {
    errors.add('paidOn', ErrorCodes.monthClosed);
  }
  const notes = optionalText(input['notes'], PayrollLimits.notes, 'notes', errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const number =
    ((await ctx.db.get<{ n: number | null }>('SELECT MAX(number) AS n FROM teacher_payouts'))?.n ??
      0) + 1;
  const actor = ctx.actor;
  const { lastId } = await ctx.db.run(
    `INSERT INTO teacher_payouts (number, teacher_id, month, amount_piasters, paid_on, notes,
       recorded_by_user_id, recorded_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      number,
      teacher!.id,
      month,
      amount,
      paidOn,
      notes,
      actor.userId,
      truncate(actor.name),
      ctx.clock.now(),
    ],
  );
  await ctx.audit('payroll.payout_created', 'payout', number, {
    teacherId: teacher!.id,
    teacher: teacher!.full_name,
    month: month!.slice(0, 7),
    amountPiasters: amount,
    paidOn,
  });
  return Results.ok(await getPayout(ctx.db, lastId));
}

async function voidPayout(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<unknown>> {
  const payout = await ctx.db.get<PayoutRow>(`${payoutSelect} WHERE p.id = ?`, [id]);
  if (!payout) {
    return Results.notFound();
  }
  const errors = new ValidationErrors();
  const reason = requiredText(bodyOf(body)['reason'], PayrollLimits.voidReason, 'reason', errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  if (payout.voided_at !== null) {
    return Results.conflict('id', ErrorCodes.alreadyVoided);
  }
  if (await isClosed(ctx.db, payout.paid_on)) {
    return Results.conflict('id', ErrorCodes.monthClosed);
  }
  const actor = ctx.actor;
  await ctx.db.run(
    `UPDATE teacher_payouts SET voided_at = ?, voided_by_user_id = ?, voided_by_name = ?, void_reason = ?
     WHERE id = ?`,
    [ctx.clock.now(), actor.userId, truncate(actor.name), reason, id],
  );
  await ctx.audit('payroll.payout_voided', 'payout', payout.number, {
    teacherId: payout.teacher_id,
    teacher: payout.teacher_name,
    month: payout.month.slice(0, 7),
    amountPiasters: payout.amount_piasters,
    reason,
  });
  return Results.ok(await getPayout(ctx.db, id));
}

export function payrollRoutes(router: Router): void {
  const gate = { roles: Roles.manager, features: [FeatureKeys.teacherPayroll] };

  router.get('/api/payroll/rules', gate, async (ctx, _p, req) => {
    const text = req.query.get('month');
    const month = text === null ? monthStart(ctx.clock.today()) : parseMonth(text);
    return month
      ? { status: 200, body: await rules(ctx, month) }
      : invalid('month', ErrorCodes.outOfRange);
  });
  router.put('/api/payroll/rules/:groupId', gate, async (ctx, p, req) =>
    fromResult(await setRule(ctx, idParam(p, 'groupId'), req.body)),
  );
  router.delete('/api/payroll/rules/:groupId/:month', gate, async (ctx, p) => {
    const month = parseMonth(p['month']);
    return month
      ? fromResult(await cancelChange(ctx, idParam(p, 'groupId'), month))
      : invalid('from', ErrorCodes.outOfRange);
  });
  router.get('/api/payroll', gate, async (ctx, _p, req) => {
    const month = parseMonth(req.query.get('month'));
    if (!month || month < earliestMonth) {
      return invalid('month', ErrorCodes.outOfRange);
    }
    return { status: 200, body: await statement(ctx, month) };
  });
  router.post('/api/payroll/export', gate, async (ctx, _p, req) => {
    const text = req.query.get('month');
    const month = parseMonth(text);
    if (!month || month < earliestMonth) {
      return invalid('month', ErrorCodes.outOfRange);
    }
    return exportStatement(ctx, month, text!);
  });
  router.get('/api/payroll/payouts', gate, async (ctx, _p, req) => {
    const text = req.query.get('month');
    const month = text === null ? null : parseMonth(text);
    if (text !== null && !month) {
      return invalid('month', ErrorCodes.outOfRange);
    }
    const voided = req.query.get('includeVoided');
    const page = Math.min(maxPage, Math.max(1, queryInt(req.query, 'page') ?? 1));
    const pageSize = Math.min(200, Math.max(1, queryInt(req.query, 'pageSize') ?? 50));
    return {
      status: 200,
      body: await listPayouts(
        ctx.db,
        {
          month,
          teacherId: queryInt(req.query, 'teacherId'),
          includeVoided: voided === null ? true : voided.toLowerCase() === 'true',
        },
        page,
        pageSize,
      ),
    };
  });
  router.get('/api/payroll/payouts/:id', gate, async (ctx, p) => {
    const payout = await getPayout(ctx.db, idParam(p));
    return fromResult(payout ? Results.ok(payout) : Results.notFound());
  });
  router.post('/api/payroll/payouts', gate, async (ctx, _p, req) =>
    fromResult(await pay(ctx, req.body), true),
  );
  router.post('/api/payroll/payouts/:id/void', gate, async (ctx, p, req) =>
    fromResult(await voidPayout(ctx, idParam(p), req.body)),
  );
}
