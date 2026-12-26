import { ApiResponse, created as createdResponse, ok, problem, validationProblem } from './http';

/** Codes for fields, as the server's ErrorCodes. */
export const ErrorCodes = {
  required: 'required',
  limitReached: 'limit_reached',
  notManager: 'not_manager',
  isManager: 'is_manager',
  notMaster: 'not_master',
  notOwner: 'not_owner',
  isOwner: 'is_owner',
  isEmployee: 'is_employee',
  permissionDenied: 'permission_denied',
  tooLong: 'too_long',
  outOfRange: 'out_of_range',
  invalidPhone: 'invalid_phone',
  notFound: 'not_found',
  archived: 'archived',
  duplicate: 'duplicate',
  alreadyEnrolled: 'already_enrolled',
  alreadyEnded: 'already_ended',
  groupFull: 'group_full',
  hasSeats: 'has_seats',
  invalidTimes: 'invalid_times',
  tooMany: 'too_many',
  notReady: 'not_ready',
  beforeStart: 'before_start',
  inFuture: 'in_future',
  notEnrolled: 'not_enrolled',
  duplicated: 'duplicated',
  wrongStudent: 'wrong_student',
  exceedsRemaining: 'exceeds_remaining',
  belowPaid: 'below_paid',
  alreadyVoided: 'already_voided',
  /** More than what is left of the payment on that charge. */
  exceedsPaid: 'exceeds_paid',
  /** A refund cannot be dated before the payment it gives back. */
  beforePayment: 'before_payment',
  /** Part of the payment was given back, so it cannot be voided. */
  hasRefunds: 'has_refunds',
  belowScores: 'below_scores',
  busy: 'busy',
  /** The group's schedule has no session on that day. */
  notScheduled: 'not_scheduled',
  /** The group already has a session on that day. */
  alreadyMeets: 'already_meets',
  sessionCancelled: 'session_cancelled',
  /** Students' attendance is recorded for that day. */
  hasAttendance: 'has_attendance',
  hasMakeUp: 'has_make_up',
  notInPlan: 'not_in_plan',
  overlaps: 'overlaps',
  invalidEmail: 'invalid_email',
  weakPassword: 'weak_password',
  self: 'self',
  hasRecords: 'has_records',
  invalidColor: 'invalid_color',
  lowContrast: 'low_contrast',
  missingImage: 'missing_image',
  invalidImage: 'invalid_image',
  tooLarge: 'too_large',
  platformOnly: 'platform_only',
  /** A choice not open to the centre (a design outside the allowed list). */
  notAllowed: 'not_allowed',
  tooBright: 'too_bright',
  monthClosed: 'month_closed',
  alreadyClosed: 'already_closed',
  notNext: 'not_next',
  notLast: 'not_last',
  nothingOwed: 'nothing_owed',
  /** The family was reminded this month after the page that asks to remind it was read. */
  alreadyReminded: 'already_reminded',
  /** An opened reminder is undone within a minute, by the person who opened it. */
  undoClosed: 'undo_closed',
  noAbsences: 'no_absences',
  noMobile: 'no_mobile',
  empty: 'empty',
  missingColumn: 'missing_column',
  changed: 'changed',
  hasErrors: 'has_errors',
} as const;

export type Result<T> =
  | { status: 'ok'; value: T }
  | { status: 'not_found' }
  | { status: 'invalid' | 'conflict'; errors: Record<string, string[]>; message?: string };

/** Collects field errors: `field → [codes]`. */
export class ValidationErrors {
  private readonly errors: Record<string, string[]> = {};

  get any(): boolean {
    return Object.keys(this.errors).length > 0;
  }

  add(field: string, code: string): this {
    (this.errors[field] ??= []).push(code);
    return this;
  }

  has(field: string): boolean {
    return field in this.errors;
  }

  toRecord(): Record<string, string[]> {
    return { ...this.errors };
  }
}

export const Results = {
  ok: <T>(value: T): Result<T> => ({ status: 'ok', value }),
  notFound: <T>(): Result<T> => ({ status: 'not_found' }),
  invalid: <T>(field: string, code: string): Result<T> => ({
    status: 'invalid',
    errors: { [field]: [code] },
  }),
  invalidMany: <T>(errors: ValidationErrors): Result<T> => ({
    status: 'invalid',
    errors: errors.toRecord(),
  }),
  conflict: <T>(field: string, code: string): Result<T> => ({
    status: 'conflict',
    errors: { [field]: [code] },
  }),
  /** The same failure for another value type. */
  as: <T>(result: Exclude<Result<unknown>, { status: 'ok' }>): Result<T> => result,
};

/** The HTTP answer for a result, as the server's FromResult. */
export function fromResult<T>(result: Result<T>, created = false): ApiResponse {
  switch (result.status) {
    case 'ok':
      return created ? createdResponse(result.value) : ok(result.value);
    case 'not_found':
      return problem(404, 'Not found.', { code: ErrorCodes.notFound });
    case 'conflict':
      return validationProblem(result.errors, 409);
    case 'invalid':
      return validationProblem(result.errors, 400);
  }
}
