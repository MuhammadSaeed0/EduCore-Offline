import { appMarker } from './engine';
import type { Database } from './sql';

/**
 * The database schema, as numbered steps. `PRAGMA user_version` holds the last step applied, so
 * each start applies only the new ones, in one transaction each. Never edit a released step: add
 * a new one.
 *
 * Conventions: dates are 'YYYY-MM-DD' text, months the first day of the month, times 'HH:MM',
 * moments ISO 8601 UTC text ('2026-12-24T14:05:00.000Z'), money whole piasters, flags 0 or 1.
 * Exam scores are hundredths (a score of 18.5 is 1850) so sums stay exact.
 */
const steps: readonly string[] = [
  // 1: everything a centre needs.
  `
  CREATE TABLE app_meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );
  INSERT INTO app_meta (key, value) VALUES ('app', '${appMarker}');

  CREATE TABLE centre (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL,
    phone TEXT,
    address TEXT,
    currency TEXT NOT NULL DEFAULT 'EGP',
    reminder_template TEXT,
    reminder_template_reviewed_at TEXT,
    setup_checklist_hidden_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE teachers (
    id INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL,
    phone TEXT,
    notes TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );
  CREATE INDEX ix_teachers_name ON teachers (full_name);

  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL,
    email TEXT,
    normalized_email TEXT,
    phone TEXT,
    role TEXT NOT NULL CHECK (role IN ('Manager', 'Employee', 'Teacher')),
    password_hash TEXT NOT NULL,
    permissions INTEGER NOT NULL DEFAULT 0,
    teacher_id INTEGER REFERENCES teachers (id),
    show_student_phones INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    security_stamp TEXT NOT NULL,
    created_at TEXT NOT NULL,
    CHECK ((role = 'Teacher') = (teacher_id IS NOT NULL))
  );
  CREATE UNIQUE INDEX ux_users_email ON users (normalized_email) WHERE normalized_email IS NOT NULL;
  CREATE UNIQUE INDEX ux_users_phone ON users (phone) WHERE phone IS NOT NULL;
  CREATE UNIQUE INDEX ux_users_teacher ON users (teacher_id) WHERE teacher_id IS NOT NULL;

  CREATE TABLE centre_features (
    key TEXT PRIMARY KEY,
    is_enabled INTEGER NOT NULL,
    updated_by_user_id INTEGER,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE branding (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    primary_color TEXT,
    layout INTEGER NOT NULL DEFAULT 1,
    density INTEGER NOT NULL DEFAULT 1,
    login_style INTEGER NOT NULL DEFAULT 1,
    receipt_footer TEXT,
    logo_version INTEGER,
    login_image_version INTEGER,
    primary_hover_color TEXT,
    accent_color TEXT,
    text_color TEXT,
    muted_text_color TEXT,
    page_color TEXT,
    card_color TEXT,
    border_color TEXT,
    font INTEGER,
    font_size INTEGER,
    line_height INTEGER,
    radius INTEGER,
    shadow INTEGER,
    allowed_themes TEXT,
    default_theme TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE branding_images (
    kind INTEGER PRIMARY KEY CHECK (kind IN (1, 2)),
    content_type TEXT NOT NULL,
    data BLOB NOT NULL
  );

  CREATE TABLE grades (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX ux_grades_name ON grades (name);

  CREATE TABLE subjects (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX ux_subjects_name ON subjects (name);

  CREATE TABLE study_groups (
    id INTEGER PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    name TEXT NOT NULL,
    subject_id INTEGER NOT NULL REFERENCES subjects (id),
    grade_id INTEGER NOT NULL REFERENCES grades (id),
    teacher_id INTEGER NOT NULL REFERENCES teachers (id),
    monthly_fee_piasters INTEGER NOT NULL CHECK (monthly_fee_piasters >= 0),
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE group_schedules (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES study_groups (id) ON DELETE CASCADE,
    day INTEGER NOT NULL CHECK (day BETWEEN 0 AND 6),
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    CHECK (end_time > start_time)
  );
  CREATE INDEX ix_group_schedules_group ON group_schedules (group_id);

  CREATE TABLE students (
    id INTEGER PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    phone TEXT,
    grade_id INTEGER NOT NULL REFERENCES grades (id),
    guardian_name TEXT,
    guardian_phone TEXT,
    guardian_relation TEXT,
    school TEXT,
    notes TEXT,
    joined_on TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );
  CREATE INDEX ix_students_name ON students (full_name);

  CREATE TABLE enrollments (
    id INTEGER PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students (id),
    group_id INTEGER NOT NULL REFERENCES study_groups (id),
    enrolled_on TEXT NOT NULL,
    left_on TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX ix_enrollments_group ON enrollments (group_id);
  CREATE INDEX ix_enrollments_student ON enrollments (student_id);

  CREATE TABLE group_sessions (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES study_groups (id),
    date TEXT NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    UNIQUE (group_id, date)
  );

  CREATE TABLE attendance_records (
    id INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES group_sessions (id) ON DELETE CASCADE,
    student_id INTEGER NOT NULL REFERENCES students (id),
    status INTEGER NOT NULL CHECK (status IN (1, 2, 3)),
    UNIQUE (session_id, student_id)
  );
  CREATE INDEX ix_attendance_student ON attendance_records (student_id);

  CREATE TABLE monthly_charges (
    id INTEGER PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students (id),
    group_id INTEGER NOT NULL REFERENCES study_groups (id),
    month TEXT NOT NULL CHECK (substr(month, 9, 2) = '01'),
    amount_piasters INTEGER NOT NULL CHECK (amount_piasters >= 0),
    discount_piasters INTEGER NOT NULL DEFAULT 0,
    discount_reason TEXT,
    paid_piasters INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    UNIQUE (student_id, group_id, month),
    CHECK (discount_piasters >= 0 AND discount_piasters <= amount_piasters),
    CHECK (paid_piasters >= 0 AND paid_piasters <= amount_piasters - discount_piasters)
  );
  CREATE INDEX ix_charges_month_group ON monthly_charges (month, group_id);

  CREATE TABLE payments (
    id INTEGER PRIMARY KEY,
    receipt_number INTEGER NOT NULL UNIQUE CHECK (receipt_number > 0),
    student_id INTEGER NOT NULL REFERENCES students (id),
    amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
    paid_on TEXT NOT NULL,
    method INTEGER NOT NULL CHECK (method BETWEEN 1 AND 5),
    reference TEXT,
    notes TEXT,
    recorded_by_user_id INTEGER NOT NULL REFERENCES users (id),
    recorded_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    voided_at TEXT,
    voided_by_user_id INTEGER REFERENCES users (id),
    voided_by_name TEXT,
    void_reason TEXT
  );
  CREATE INDEX ix_payments_paid_on ON payments (paid_on);
  CREATE INDEX ix_payments_student ON payments (student_id);

  CREATE TABLE payment_allocations (
    id INTEGER PRIMARY KEY,
    payment_id INTEGER NOT NULL REFERENCES payments (id),
    charge_id INTEGER NOT NULL REFERENCES monthly_charges (id),
    amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
    UNIQUE (payment_id, charge_id)
  );
  CREATE INDEX ix_allocations_charge ON payment_allocations (charge_id);

  CREATE TABLE closed_months (
    id INTEGER PRIMARY KEY,
    month TEXT NOT NULL UNIQUE CHECK (substr(month, 9, 2) = '01'),
    closed_by_user_id INTEGER NOT NULL REFERENCES users (id),
    closed_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE exams (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES study_groups (id),
    title TEXT NOT NULL,
    held_on TEXT NOT NULL,
    max_score INTEGER NOT NULL CHECK (max_score > 0 AND max_score <= 100000),
    created_at TEXT NOT NULL,
    updated_at TEXT
  );
  CREATE INDEX ix_exams_group ON exams (group_id, held_on);
  CREATE INDEX ix_exams_held_on ON exams (held_on);

  CREATE TABLE exam_results (
    id INTEGER PRIMARY KEY,
    exam_id INTEGER NOT NULL REFERENCES exams (id) ON DELETE CASCADE,
    student_id INTEGER NOT NULL REFERENCES students (id),
    score INTEGER,
    is_absent INTEGER NOT NULL DEFAULT 0,
    UNIQUE (exam_id, student_id),
    CHECK (NOT (is_absent = 1 AND score IS NOT NULL))
  );
  CREATE INDEX ix_exam_results_student ON exam_results (student_id);

  CREATE TABLE expenses (
    id INTEGER PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    category INTEGER NOT NULL,
    amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0 AND amount_piasters <= 100000000),
    spent_on TEXT NOT NULL,
    description TEXT NOT NULL,
    recorded_by_user_id INTEGER NOT NULL REFERENCES users (id),
    recorded_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    voided_at TEXT,
    voided_by_user_id INTEGER REFERENCES users (id),
    voided_by_name TEXT,
    void_reason TEXT
  );
  CREATE INDEX ix_expenses_spent_on ON expenses (spent_on);

  CREATE TABLE group_pay_rules (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES study_groups (id),
    effective_from TEXT NOT NULL CHECK (substr(effective_from, 9, 2) = '01'),
    kind INTEGER CHECK (kind IN (1, 2, 3)),
    percent_basis_points INTEGER,
    amount_piasters INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    UNIQUE (group_id, effective_from)
  );

  CREATE TABLE teacher_payouts (
    id INTEGER PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    teacher_id INTEGER NOT NULL REFERENCES teachers (id),
    month TEXT NOT NULL CHECK (substr(month, 9, 2) = '01'),
    amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
    paid_on TEXT NOT NULL,
    notes TEXT,
    recorded_by_user_id INTEGER NOT NULL REFERENCES users (id),
    recorded_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    voided_at TEXT,
    voided_by_user_id INTEGER REFERENCES users (id),
    voided_by_name TEXT,
    void_reason TEXT
  );
  CREATE INDEX ix_payouts_month ON teacher_payouts (month);

  CREATE TABLE audit_entries (
    id INTEGER PRIMARY KEY,
    actor_user_id INTEGER,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_ref TEXT,
    details TEXT,
    created_at TEXT NOT NULL
  );
  `,
  // 2: the first manager owns the copy; master managers; job titles for employees.
  `
  CREATE TABLE staff_titles (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL UNIQUE,
    permissions INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  ALTER TABLE users ADD COLUMN manager_level INTEGER NOT NULL DEFAULT 0 CHECK (manager_level IN (0, 1, 2));
  ALTER TABLE users ADD COLUMN title_id INTEGER REFERENCES staff_titles (id);
  UPDATE users SET manager_level = 2 WHERE id = (
    SELECT id FROM users WHERE role = 'Manager' ORDER BY is_active DESC, created_at, id LIMIT 1
  );
  CREATE UNIQUE INDEX ux_users_owner ON users (manager_level) WHERE manager_level = 2;
  `,
  // 3: the month's reminders opened in WhatsApp. An undone reminder's id is never used again
  // (AUTOINCREMENT): a page left open names the last one it saw.
  `
  CREATE TABLE guardian_reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month TEXT NOT NULL CHECK (substr(month, 9, 2) = '01'),
    phone TEXT NOT NULL,
    amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
    recorded_by_user_id INTEGER NOT NULL REFERENCES users (id),
    recorded_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX ix_guardian_reminders_month ON guardian_reminders (month, phone);

  CREATE TABLE guardian_reminder_students (
    id INTEGER PRIMARY KEY,
    reminder_id INTEGER NOT NULL REFERENCES guardian_reminders (id) ON DELETE CASCADE,
    student_id INTEGER NOT NULL REFERENCES students (id),
    UNIQUE (reminder_id, student_id)
  );
  `,
  // 4: money given back out of a payment. The payment keeps its amount; the charge is unpaid by it.
  `
  CREATE TABLE refunds (
    id INTEGER PRIMARY KEY,
    payment_id INTEGER NOT NULL REFERENCES payments (id),
    charge_id INTEGER NOT NULL REFERENCES monthly_charges (id),
    amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
    refunded_on TEXT NOT NULL,
    method INTEGER NOT NULL CHECK (method BETWEEN 1 AND 5),
    reason TEXT NOT NULL,
    recorded_by_user_id INTEGER NOT NULL REFERENCES users (id),
    recorded_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX ix_refunds_payment ON refunds (payment_id);
  CREATE INDEX ix_refunds_charge ON refunds (charge_id);
  CREATE INDEX ix_refunds_refunded_on ON refunds (refunded_on);
  `,
  // 5: the siblings discount: the centre's rule (basis points or piasters), and students out of it.
  `
  ALTER TABLE centre ADD COLUMN sibling_discount_kind TEXT CHECK (sibling_discount_kind IN ('Percentage', 'Fixed'));
  ALTER TABLE centre ADD COLUMN sibling_discount_value INTEGER CHECK (sibling_discount_value > 0);
  ALTER TABLE centre ADD COLUMN sibling_discount_all INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE students ADD COLUMN sibling_discount_excluded INTEGER NOT NULL DEFAULT 0;
  `,
  // 6: one-off changes to a group's schedule: 1 a cancelled date, 2 a make-up session.
  `
  CREATE TABLE session_changes (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES study_groups (id),
    date TEXT NOT NULL,
    kind INTEGER NOT NULL CHECK (kind IN (1, 2)),
    reason TEXT,
    start_time TEXT,
    end_time TEXT,
    replaces_date TEXT,
    created_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (group_id, date, kind),
    CHECK (
      (kind = 1 AND start_time IS NULL AND end_time IS NULL AND replaces_date IS NULL AND reason IS NOT NULL)
      OR (kind = 2 AND start_time IS NOT NULL AND end_time IS NOT NULL AND end_time > start_time)
    )
  );
  CREATE INDEX ix_session_changes_date ON session_changes (date);
  `,
  // 7: the seats of a group, and who waits for one (in the order of id).
  `
  ALTER TABLE study_groups ADD COLUMN capacity INTEGER CHECK (capacity BETWEEN 1 AND 1000);
  CREATE TABLE waiting_entries (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES study_groups (id),
    student_id INTEGER NOT NULL REFERENCES students (id),
    note TEXT,
    created_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (group_id, student_id)
  );
  CREATE INDEX ix_waiting_entries_student ON waiting_entries (student_id);
  `,
  // 8: the bell: when it speaks up (null for the usual), and what each person has dismissed.
  `
  ALTER TABLE centre ADD COLUMN alert_absences_in_a_row INTEGER CHECK (alert_absences_in_a_row BETWEEN 2 AND 10);
  ALTER TABLE centre ADD COLUMN alert_due_after_day INTEGER CHECK (alert_due_after_day BETWEEN 1 AND 28);
  CREATE TABLE alert_dismissals (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    members TEXT NOT NULL,
    dismissed_at TEXT NOT NULL,
    UNIQUE (user_id, kind)
  );
  `,
];

/** The schema version this build of the app writes. */
export const schemaVersion = steps.length;

/**
 * Brings the database up to {@link schemaVersion}. Refuses a database written by a newer build
 * (`newer_schema`), which this build would not understand.
 */
export async function migrate(db: Database): Promise<void> {
  const row = await db.get<{ user_version: number }>('PRAGMA user_version');
  const current = row?.user_version ?? 0;
  if (current > steps.length) {
    throw Object.assign(new Error('The database was saved by a newer version of the app.'), {
      code: 'newer_schema',
    });
  }
  for (let step = current; step < steps.length; step++) {
    await db.transaction(async (tx) => {
      await tx.exec(steps[step]);
      await tx.exec(`PRAGMA user_version = ${step + 1}`);
    });
  }
}
