import type { RequestContext } from './context';
import { FeatureKeys } from './features';
import { GroupLimits } from './groups';
import { bodyOf, intOrNull, monthEnd, monthStart } from './input';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router, idParam } from './router';

/**
 * The siblings discount, as the server's SiblingDiscountService. Siblings are active students with
 * the same guardian phone who are in an active group during the month; the one added first is the
 * first. It is applied when a month's charges are made and never touches a charge that exists.
 */

export interface SiblingDiscountRule {
  kind: 'Percentage' | 'Fixed' | null;
  percentBasisPoints: number | null;
  amountPiasters: number | null;
  allSiblings: boolean;
}

/** What the charge shows as the reason for its discount. */
export const siblingReason = 'خصم إخوة';

const maxBasisPoints = 10_000;

interface RuleRow {
  sibling_discount_kind: SiblingDiscountRule['kind'];
  sibling_discount_value: number | null;
  sibling_discount_all: number;
}

const ruleView = (
  kind: SiblingDiscountRule['kind'],
  value: number | null,
  all: boolean,
): SiblingDiscountRule => ({
  kind,
  percentBasisPoints: kind === 'Percentage' ? value : null,
  amountPiasters: kind === 'Fixed' ? value : null,
  allSiblings: all,
});

export async function siblingRule(ctx: RequestContext): Promise<SiblingDiscountRule> {
  const row = await ctx.db.get<RuleRow>(
    'SELECT sibling_discount_kind, sibling_discount_value, sibling_discount_all FROM centre',
  );
  return ruleView(
    row?.sibling_discount_kind ?? null,
    row?.sibling_discount_value ?? null,
    row?.sibling_discount_all === 1,
  );
}

/** What the rule takes off a fee: shares are rounded down, and never more than the fee. */
export function siblingDiscountOf(rule: SiblingDiscountRule, fee: number): number {
  switch (rule.kind) {
    case 'Percentage':
      return Math.floor((fee * (rule.percentBasisPoints ?? 0)) / maxBasisPoints);
    case 'Fixed':
      return Math.min(fee, rule.amountPiasters ?? 0);
    default:
      return 0;
  }
}

interface Member {
  id: number;
  full_name: string;
  guardian_phone: string;
}

/** The students the rule counts in the month, first to last. */
function members(ctx: RequestContext, month: string): Promise<Member[]> {
  return ctx.db.all<Member>(
    `SELECT s.id, s.full_name, s.guardian_phone FROM students s
     WHERE s.is_active = 1 AND s.sibling_discount_excluded = 0 AND s.guardian_phone IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM enrollments e JOIN study_groups g ON g.id = e.group_id
         WHERE e.student_id = s.id AND g.is_active = 1 AND e.enrolled_on <= ?
           AND (e.left_on IS NULL OR e.left_on >= ?))
     ORDER BY s.id`,
    [monthEnd(month), month],
  );
}

/** The students whose charges in the month get the discount (none without a rule). */
export async function discountedStudents(
  ctx: RequestContext,
  rule: SiblingDiscountRule,
  month: string,
): Promise<Set<number>> {
  const families = new Map<string, number[]>();
  if (rule.kind) {
    // The whole family is ranked, those already charged included, so making a month again never
    // turns the second sibling into the first.
    for (const m of await members(ctx, month)) {
      families.set(m.guardian_phone, [...(families.get(m.guardian_phone) ?? []), m.id]);
    }
  }
  return new Set(
    [...families.values()]
      .filter((ids) => ids.length > 1)
      .flatMap((ids) => ids.slice(rule.allSiblings ? 0 : 1)),
  );
}

/** What to show on the student's page; null when there is no rule. */
export async function siblingNotice(ctx: RequestContext, studentId: number) {
  const rule = await siblingRule(ctx);
  if (!rule.kind) {
    return null;
  }
  const student = await ctx.db.get<{
    guardian_phone: string | null;
    sibling_discount_excluded: number;
  }>('SELECT guardian_phone, sibling_discount_excluded FROM students WHERE id = ?', [studentId]);
  if (!student?.guardian_phone || student.sibling_discount_excluded === 1) {
    const excluded = student?.sibling_discount_excluded === 1;
    return { rule, applies: false, excluded, matched: [] };
  }
  const family = (await members(ctx, monthStart(ctx.clock.today()))).filter(
    (m) => m.guardian_phone === student.guardian_phone,
  );
  const position = family.findIndex((m) => m.id === studentId);
  return {
    rule,
    applies: family.length > 1 && position >= (rule.allSiblings ? 0 : 1),
    excluded: false,
    matched:
      position < 0
        ? []
        : family
            .filter((m) => m.id !== studentId)
            .map((m) => ({ studentId: m.id, fullName: m.full_name })),
  };
}

async function setRule(ctx: RequestContext, body: unknown): Promise<Result<SiblingDiscountRule>> {
  const input = bodyOf(body);
  const errors = new ValidationErrors();
  const check = (field: 'percentBasisPoints' | 'amountPiasters', max: number): number | null => {
    const value = intOrNull(input[field]);
    if (value === null) {
      errors.add(field, ErrorCodes.required);
    } else if (value < 1 || value > max) {
      errors.add(field, ErrorCodes.outOfRange);
    }
    return value;
  };
  const kind = input['kind'] ?? null;
  let value: number | null = null;
  if (kind === 'Percentage') {
    value = check('percentBasisPoints', maxBasisPoints);
  } else if (kind === 'Fixed') {
    value = check('amountPiasters', GroupLimits.maxMonthlyFeePiasters);
  } else if (kind !== null) {
    errors.add('kind', ErrorCodes.outOfRange);
  }
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const rule = ruleView(
    kind as SiblingDiscountRule['kind'],
    value,
    kind !== null && input['allSiblings'] === true,
  );
  if (JSON.stringify(await siblingRule(ctx)) !== JSON.stringify(rule)) {
    await ctx.db.run(
      `UPDATE centre SET sibling_discount_kind = ?, sibling_discount_value = ?,
         sibling_discount_all = ?, updated_at = ?`,
      [rule.kind, value, rule.allSiblings ? 1 : 0, ctx.clock.now()],
    );
    await ctx.audit('charges.sibling_discount_set', 'Centre', 1, { ...rule });
  }
  return Results.ok(rule);
}

/** Takes a student out of the rule, or back in. */
async function setStudent(
  ctx: RequestContext,
  id: number,
  body: unknown,
): Promise<Result<{ excluded: boolean }>> {
  const student = await ctx.db.get<{ full_name: string; sibling_discount_excluded: number }>(
    'SELECT full_name, sibling_discount_excluded FROM students WHERE id = ?',
    [id],
  );
  if (!student) {
    return Results.notFound();
  }
  const excluded = bodyOf(body)['excluded'] === true;
  if ((student.sibling_discount_excluded === 1) !== excluded) {
    await ctx.db.run(
      'UPDATE students SET sibling_discount_excluded = ?, updated_at = ? WHERE id = ?',
      [excluded ? 1 : 0, ctx.clock.now(), id],
    );
    await ctx.audit('charges.sibling_discount_student_set', 'student', id, {
      name: student.full_name,
      excluded,
    });
  }
  return Results.ok({ excluded });
}

/** Before the billing routes: "sibling-discount" would otherwise be read as a charge's id. */
export function siblingDiscountRoutes(router: Router): void {
  const manager = { roles: Roles.manager, features: [FeatureKeys.billing] };
  router.get('/api/charges/sibling-discount', manager, async (ctx) => ({
    status: 200,
    body: await siblingRule(ctx),
  }));
  router.put('/api/charges/sibling-discount', manager, async (ctx, _p, req) =>
    fromResult(await setRule(ctx, req.body)),
  );
  router.put('/api/students/:id/sibling-discount', manager, async (ctx, p, req) =>
    fromResult(await setStudent(ctx, idParam(p), req.body)),
  );
}
