import type { RequestContext } from './context';
import { ApiResponse } from './http';
import { ErrorCodes, Result, Results, fromResult } from './result';
import { Roles, Router } from './router';

/**
 * Features the manager switches on or off. There is no plan on this device: every feature is in
 * it, and the manager decides. Students, groups, teachers, the grade and subject lists, accounts and
 * sign-in are core and never switched off.
 */
export const FeatureKeys = {
  attendance: 'attendance',
  billing: 'billing',
  monthlyReport: 'monthly_report',
  exams: 'exams',
  expenses: 'expenses',
  teacherPayroll: 'teacher_payroll',
  auditLog: 'audit_log',
  advancedBranding: 'advanced_branding',
  themeSwitcher: 'theme_switcher',
} as const;

/** 1 = basic (on unless switched off), 2 = full (as the server's tiers; shown only). */
type FeatureTier = 1 | 2;

interface FeatureDefinition {
  key: string;
  tier: FeatureTier;
  onByDefault: boolean;
}

export const featureDefinitions: readonly FeatureDefinition[] = [
  { key: FeatureKeys.attendance, tier: 1, onByDefault: true },
  { key: FeatureKeys.billing, tier: 1, onByDefault: true },
  { key: FeatureKeys.monthlyReport, tier: 1, onByDefault: true },
  { key: FeatureKeys.auditLog, tier: 1, onByDefault: true },
  { key: FeatureKeys.exams, tier: 2, onByDefault: true },
  { key: FeatureKeys.expenses, tier: 2, onByDefault: true },
  { key: FeatureKeys.teacherPayroll, tier: 2, onByDefault: true },
  { key: FeatureKeys.advancedBranding, tier: 2, onByDefault: true },
  { key: FeatureKeys.themeSwitcher, tier: 1, onByDefault: false },
];

export interface FeatureState {
  key: string;
  tier: FeatureTier;
  isAvailable: boolean;
  inPlan: boolean;
  isEnabled: boolean;
  platformOnly: boolean;
}

export interface CentreFeatures {
  planCode: string;
  planName: string;
  features: FeatureState[];
}

export const offlinePlan = { code: 'offline', name: 'النسخة المحلية' };

/** Every feature's state for this centre (read once per request). */
export function featureStates(ctx: RequestContext): Promise<FeatureState[]> {
  return ctx.once('features', async () => {
    const rows = await ctx.db.all<{ key: string; is_enabled: number }>(
      'SELECT key, is_enabled FROM centre_features',
    );
    const chosen = new Map(rows.map((r) => [r.key, r.is_enabled === 1]));
    return featureDefinitions.map((feature) => ({
      key: feature.key,
      tier: feature.tier,
      isAvailable: true,
      inPlan: true,
      isEnabled: chosen.get(feature.key) ?? feature.onByDefault,
      platformOnly: false,
    }));
  });
}

export async function isFeatureEnabled(ctx: RequestContext, key: string): Promise<boolean> {
  return (await featureStates(ctx)).some((f) => f.key === key && f.isEnabled);
}

export async function enabledFeatureKeys(ctx: RequestContext): Promise<string[]> {
  return (await featureStates(ctx)).filter((f) => f.isEnabled).map((f) => f.key);
}

async function setFeature(
  ctx: RequestContext,
  key: string,
  body: unknown,
): Promise<Result<FeatureState>> {
  const enabled = (body as { enabled?: unknown } | null)?.enabled;
  if (!featureDefinitions.some((f) => f.key === key)) {
    return Results.notFound();
  }
  if (typeof enabled !== 'boolean') {
    return Results.invalid('enabled', ErrorCodes.required);
  }
  await ctx.db.run(
    `INSERT INTO centre_features (key, is_enabled, updated_by_user_id, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET is_enabled = excluded.is_enabled,
       updated_by_user_id = excluded.updated_by_user_id, updated_at = excluded.updated_at`,
    [key, enabled ? 1 : 0, ctx.actor.userId, ctx.clock.now()],
  );
  await ctx.audit('settings.feature_set', 'feature', key, { enabled });
  ctx.forget('features');
  const state = (await featureStates(ctx)).find((f) => f.key === key)!;
  return Results.ok(state);
}

export function featureRoutes(router: Router): void {
  router.get(
    '/api/features',
    { roles: Roles.staffOrTeacher },
    async (ctx): Promise<ApiResponse> => {
      const features: CentreFeatures = {
        planCode: offlinePlan.code,
        planName: offlinePlan.name,
        features: await featureStates(ctx),
      };
      return { status: 200, body: features };
    },
  );
  router.put('/api/features/:key', { roles: Roles.manager }, async (ctx, params, request) =>
    fromResult(await setFeature(ctx, params['key'], request.body)),
  );
}
