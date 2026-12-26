import { RequestContext } from './context';
import { FeatureKeys, isFeatureEnabled } from './features';
import { addMonths, monthStart } from './input';
import { Roles, Router } from './router';

const monthCount = 6;

/**
 * The managers' home page: the last six months, oldest first, as the server's TrendService. Money
 * has the profit report's definitions (by the date it moved, voided rows left out, refunds taken
 * off what was collected). A figure is null when its feature is off.
 */
async function trend(ctx: RequestContext) {
  const current = monthStart(ctx.clock.today());
  const from = addMonths(current, 1 - monthCount);
  const to = addMonths(current, 1);

  const billing = await isFeatureEnabled(ctx, FeatureKeys.billing);
  const withExpenses = billing && (await isFeatureEnabled(ctx, FeatureKeys.expenses));
  const withPayouts = billing && (await isFeatureEnabled(ctx, FeatureKeys.teacherPayroll));
  const withAttendance = await isFeatureEnabled(ctx, FeatureKeys.attendance);

  /** Totals by month ('YYYY-MM'); null for a series the centre does not have. */
  const sums = async (wanted: boolean, table: string, date: string, voidable = true) => {
    if (!wanted) {
      return null;
    }
    const rows = await ctx.db.all<{ month: string; amount: number }>(
      `SELECT substr(${date}, 1, 7) AS month, SUM(amount_piasters) AS amount FROM ${table}
       WHERE ${date} >= ? AND ${date} < ?${voidable ? ' AND voided_at IS NULL' : ''}
       GROUP BY substr(${date}, 1, 7)`,
      [from, to],
    );
    return new Map(rows.map((r) => [r.month, r.amount]));
  };
  const cash = await sums(billing, 'payments', 'paid_on');
  const refunds = await sums(billing, 'refunds', 'refunded_on', false);
  const expenses = await sums(withExpenses, 'expenses', 'spent_on');
  const payouts = await sums(withPayouts, 'teacher_payouts', 'paid_on');
  const attendance = withAttendance
    ? new Map(
        (
          await ctx.db.all<{ month: string; present: number; recorded: number }>(
            `SELECT substr(s.date, 1, 7) AS month, SUM(r.status = 1) AS present, COUNT(*) AS recorded
             FROM attendance_records r JOIN group_sessions s ON s.id = r.session_id
             WHERE s.date >= ? AND s.date < ? GROUP BY substr(s.date, 1, 7)`,
            [from, to],
          )
        ).map((r) => [r.month, r]),
      )
    : null;

  return {
    months: Array.from({ length: monthCount }, (_, i) => {
      const month = addMonths(from, i);
      const key = month.slice(0, 7);
      const of = (series: Map<string, number> | null) => (series ? (series.get(key) ?? 0) : null);
      const collected = cash ? of(cash)! - of(refunds)! : null;
      const spent = of(expenses);
      const paidOut = of(payouts);
      return {
        month,
        collectedPiasters: collected,
        expensesPiasters: spent,
        payoutsPiasters: paidOut,
        netPiasters: collected === null ? null : collected - (spent ?? 0) - (paidOut ?? 0),
        present: attendance ? (attendance.get(key)?.present ?? 0) : null,
        recorded: attendance ? (attendance.get(key)?.recorded ?? 0) : null,
      };
    }),
  };
}

export function trendRoutes(router: Router): void {
  router.get('/api/reports/trend', { roles: Roles.manager }, async (ctx) => ({
    status: 200,
    body: await trend(ctx),
  }));
}
