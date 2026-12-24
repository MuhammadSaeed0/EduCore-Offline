import { brandingResponse } from './branding-view';
import type { RequestContext } from './context';
import { FeatureKeys, enabledFeatureKeys, isFeatureEnabled } from './features';
import { ApiResponse, ok, problem } from './http';
import { ErrorCodes, Results, fromResult } from './result';
import { Roles, Router } from './router';

export interface CentreRow {
  name: string;
  phone: string | null;
  address: string | null;
  currency: string;
  reminder_template: string | null;
  reminder_template_reviewed_at: string | null;
  setup_checklist_hidden_at: string | null;
}

export function centreRow(ctx: RequestContext): Promise<CentreRow | undefined> {
  return ctx.db.get<CentreRow>(
    `SELECT name, phone, address, currency, reminder_template, reminder_template_reviewed_at,
            setup_checklist_hidden_at FROM centre WHERE id = 1`,
  );
}

/** The centre's name and look, for every page (signed out too). 404 `not_set_up` before the first run. */
async function centreInfo(ctx: RequestContext): Promise<ApiResponse> {
  const centre = await centreRow(ctx);
  if (!centre) {
    return problem(404, 'This device has no centre yet.', { code: 'not_set_up' });
  }
  return ok({
    slug: 'local',
    name: centre.name,
    currency: centre.currency,
    primaryHostName: null,
    phone: centre.phone,
    address: centre.address,
    features: await enabledFeatureKeys(ctx),
    branding: await brandingResponse(ctx),
  });
}

/** The setup checklist steps, in the order a new centre does them. */
const neededToHide = ['grades', 'subjects', 'teacher', 'group'];

/** Whether the reminder wording was looked at (saved once, even unchanged). */
export function isReminderReviewed(template: string | null, reviewedAt: string | null): boolean {
  return template !== null || reviewedAt !== null;
}

async function setupState(ctx: RequestContext) {
  const centre = (await centreRow(ctx))!;
  const any = async (sql: string) => !!(await ctx.db.get(sql));
  const steps = [
    { key: 'grades', done: await any('SELECT 1 FROM grades WHERE is_active = 1') },
    { key: 'subjects', done: await any('SELECT 1 FROM subjects WHERE is_active = 1') },
    { key: 'teacher', done: await any('SELECT 1 FROM teachers WHERE is_active = 1') },
    {
      key: 'group',
      done: await any(
        'SELECT 1 FROM study_groups g WHERE g.is_active = 1 AND EXISTS (SELECT 1 FROM group_schedules s WHERE s.group_id = g.id)',
      ),
    },
    {
      key: 'enrollment',
      done: await any(
        `SELECT 1 FROM enrollments e JOIN students s ON s.id = e.student_id JOIN study_groups g ON g.id = e.group_id
         WHERE e.left_on IS NULL AND s.is_active = 1 AND g.is_active = 1`,
      ),
    },
    {
      key: 'branding',
      done: await any(
        'SELECT 1 FROM branding WHERE logo_version IS NOT NULL OR primary_color IS NOT NULL',
      ),
    },
  ];
  if (await isFeatureEnabled(ctx, FeatureKeys.billing)) {
    steps.push({
      key: 'reminder',
      done: isReminderReviewed(centre.reminder_template, centre.reminder_template_reviewed_at),
    });
  }
  const canHide = steps.filter((s) => neededToHide.includes(s.key)).every((s) => s.done);
  return {
    steps,
    canHide,
    hidden: centre.setup_checklist_hidden_at !== null,
    complete: steps.every((s) => s.done),
  };
}

export function centreRoutes(router: Router): void {
  router.get('/api/centre', { anonymous: true }, centreInfo);
  router.get('/api/setup', { roles: Roles.manager }, async (ctx) => ok(await setupState(ctx)));
  router.post('/api/setup/hide', { roles: Roles.manager }, async (ctx) => {
    const state = await setupState(ctx);
    if (!state.canHide) {
      return fromResult(Results.invalid('steps', ErrorCodes.notReady));
    }
    if (!state.hidden) {
      await ctx.db.run('UPDATE centre SET setup_checklist_hidden_at = ? WHERE id = 1', [
        ctx.clock.now(),
      ]);
    }
    return ok({ ...state, hidden: true });
  });
  // No limits on this device: the centre's own data only.
  router.get('/api/limits', { roles: Roles.manager }, async () => ok([]));
}
