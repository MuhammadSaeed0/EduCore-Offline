import type { AlertSettings, CentreAlert } from '../../core/api/alerts.api';
import { AbsenceDefaults, absenceReport } from './attendance';
import type { RequestContext } from './context';
import { FeatureKeys, isFeatureEnabled } from './features';
import { bodyOf, intOr, monthStart } from './input';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router } from './router';

/**
 * What needs attention in the centre now, as the server's AlertService: worked out when asked.
 * This copy has no plan limits, so there is no alert about them.
 */

const defaults: AlertSettings = { absencesInARow: 3, dueAfterDay: 10 };
const minAbsencesInARow = 2;
/** Every month has it. */
const maxDueAfterDay = 28;
/** A group with this many seats left, or fewer, is nearly full. */
const seatsLeft = 2;
/** The panel names this many and counts the rest. */
const named = 3;

/** An alert and what is in it, one word each: a dismissal covers these and nothing newer. */
interface Worked {
  members: string[];
  alert: CentreAlert;
}

const versionOf = (members: readonly string[]): string => [...members].sort().join(' ');
const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

async function readSettings(ctx: RequestContext): Promise<AlertSettings> {
  const row = await ctx.db.get<{
    alert_absences_in_a_row: number | null;
    alert_due_after_day: number | null;
  }>('SELECT alert_absences_in_a_row, alert_due_after_day FROM centre');
  return {
    absencesInARow: row?.alert_absences_in_a_row ?? defaults.absencesInARow,
    dueAfterDay: row?.alert_due_after_day ?? defaults.dueAfterDay,
  };
}

async function saveSettings(ctx: RequestContext, body: unknown): Promise<Result<AlertSettings>> {
  const input = bodyOf(body);
  const settings: AlertSettings = {
    absencesInARow: intOr(input['absencesInARow']),
    dueAfterDay: intOr(input['dueAfterDay']),
  };
  const errors = new ValidationErrors();
  if (
    settings.absencesInARow < minAbsencesInARow ||
    settings.absencesInARow > AbsenceDefaults.maxConsecutive
  ) {
    errors.add('absencesInARow', ErrorCodes.outOfRange);
  }
  if (settings.dueAfterDay < 1 || settings.dueAfterDay > maxDueAfterDay) {
    errors.add('dueAfterDay', ErrorCodes.outOfRange);
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const current = await readSettings(ctx);
  if (
    current.absencesInARow !== settings.absencesInARow ||
    current.dueAfterDay !== settings.dueAfterDay
  ) {
    await ctx.db.run(
      'UPDATE centre SET alert_absences_in_a_row = ?, alert_due_after_day = ?, updated_at = ?',
      [settings.absencesInARow, settings.dueAfterDay, ctx.clock.now()],
    );
    await ctx.audit('alerts.settings_set', 'Centre', 1, settings);
  }
  return Results.ok(settings);
}

/** This month's absence report, only those absent that many sessions in a row. */
async function absences(ctx: RequestContext, inARow: number, month: string): Promise<Worked> {
  const report = await absenceReport(ctx.db, {
    month,
    groupId: null,
    minAbsences: inARow,
    consecutive: inARow,
    consecutiveOnly: true,
  });
  const rows = [...report.items].sort(
    (a, b) => b.longestRun - a.longestRun || ordinal(a.fullName, b.fullName),
  );
  const members = rows.map((r) => `${month.slice(0, 7)}/${r.studentId}/${r.longestRun}`);
  return {
    members,
    alert: {
      kind: 'absences',
      version: versionOf(members),
      count: rows.length,
      names: rows.slice(0, named).map((r) => r.fullName),
      inARow,
    },
  };
}

/** What is left of this month's charges. Dismissing it is for the whole month. */
async function moneyDue(ctx: RequestContext, month: string): Promise<Worked> {
  const due = await ctx.db.get<{ students: number; total: number | null }>(
    `SELECT COUNT(DISTINCT student_id) AS students,
       SUM(amount_piasters - discount_piasters - paid_piasters) AS total
     FROM monthly_charges
     WHERE month = ? AND amount_piasters - discount_piasters - paid_piasters > 0`,
    [month],
  );
  const members = due?.students ? [month.slice(0, 7)] : [];
  return {
    members,
    alert: {
      kind: 'money_due',
      version: versionOf(members),
      count: due?.students ?? 0,
      month,
      totalPiasters: due?.total ?? 0,
    },
  };
}

async function groups(ctx: RequestContext): Promise<Worked> {
  const rows = await ctx.db.all<{ id: number; name: string; students: number; capacity: number }>(
    `SELECT * FROM (
       SELECT g.id, g.name, g.capacity,
         (SELECT COUNT(*) FROM enrollments e WHERE e.group_id = g.id AND e.left_on IS NULL) AS students
       FROM study_groups g WHERE g.is_active = 1 AND g.capacity IS NOT NULL)
     WHERE capacity - students <= ?`,
    [seatsLeft],
  );
  rows.sort(
    (a, b) => a.capacity - a.students - (b.capacity - b.students) || ordinal(a.name, b.name),
  );
  const members = rows.map((g) => `${g.id}/${g.students >= g.capacity ? 'full' : 'near'}`);
  return {
    members,
    alert: {
      kind: 'groups',
      version: versionOf(members),
      count: rows.length,
      groups: rows
        .slice(0, named)
        .map(({ id, name, students, capacity }) => ({ id, name, students, capacity })),
    },
  };
}

async function workOut(ctx: RequestContext): Promise<Worked[]> {
  const settings = await readSettings(ctx);
  const today = ctx.clock.today();
  const month = monthStart(today);
  const all = [await absences(ctx, settings.absencesInARow, month)];
  if (Number(today.slice(8)) > settings.dueAfterDay) {
    all.push(await moneyDue(ctx, month));
  }
  all.push(await groups(ctx));
  return all.filter((a) => a.members.length > 0);
}

/** The alerts this person has not dismissed as they are now, those of a switched-off feature aside. */
async function list(ctx: RequestContext): Promise<CentreAlert[]> {
  const all = await workOut(ctx);
  const hidden = new Set<string>();
  const dismissals = await ctx.db.all<{ id: number; kind: string; members: string }>(
    'SELECT id, kind, members FROM alert_dismissals WHERE user_id = ?',
    [ctx.actor.userId],
  );
  for (const dismissal of dismissals) {
    const current = all.find((a) => a.alert.kind === dismissal.kind)?.members ?? [];
    const dismissed = dismissal.members.split(' ');
    const still = dismissed.filter((m) => current.includes(m));
    if (current.length > 0 && still.length === current.length) {
      hidden.add(dismissal.kind);
    }
    // What went away is forgotten, so it counts as new if it comes back.
    if (still.length === 0) {
      await ctx.db.run('DELETE FROM alert_dismissals WHERE id = ?', [dismissal.id]);
    } else if (still.length < dismissed.length) {
      await ctx.db.run('UPDATE alert_dismissals SET members = ? WHERE id = ?', [
        still.join(' '),
        dismissal.id,
      ]);
    }
  }
  const off = new Set<string>();
  if (!(await isFeatureEnabled(ctx, FeatureKeys.attendance))) {
    off.add('absences');
  }
  if (!(await isFeatureEnabled(ctx, FeatureKeys.billing))) {
    off.add('money_due');
  }
  return all.map((a) => a.alert).filter((a) => !hidden.has(a.kind) && !off.has(a.kind));
}

/** Hides the alert for this person if it is still what they saw, and answers what is left. */
async function dismiss(ctx: RequestContext, kind: string, body: unknown): Promise<CentreAlert[]> {
  const version = bodyOf(body)['version'];
  const seen = (await workOut(ctx)).find(
    (a) => a.alert.kind === kind && a.alert.version === version,
  );
  if (seen) {
    await ctx.db.run(
      `INSERT INTO alert_dismissals (user_id, kind, members, dismissed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, kind) DO UPDATE SET members = excluded.members, dismissed_at = excluded.dismissed_at`,
      [ctx.actor.userId, kind, seen.members.join(' '), ctx.clock.now()],
    );
  }
  return list(ctx);
}

export function alertRoutes(router: Router): void {
  router.get('/api/alerts', { roles: Roles.staff }, async (ctx) => ({
    status: 200,
    body: await list(ctx),
  }));
  router.post('/api/alerts/:kind/dismiss', { roles: Roles.staff }, async (ctx, params, req) => ({
    status: 200,
    body: await dismiss(ctx, params['kind'], req.body),
  }));
  router.get('/api/alerts/settings', { roles: Roles.manager }, async (ctx) => ({
    status: 200,
    body: await readSettings(ctx),
  }));
  router.put('/api/alerts/settings', { roles: Roles.manager }, async (ctx, _p, req) =>
    fromResult(await saveSettings(ctx, req.body)),
  );
}
