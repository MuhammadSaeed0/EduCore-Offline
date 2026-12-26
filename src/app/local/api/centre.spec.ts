import { migrate } from '../db/schema';
import { backendHarness } from '../testing/backend-harness';

describe('local API: features, setup checklist and backups', () => {
  it('lists every feature as in the plan and lets the manager switch one off', async () => {
    const api = await backendHarness();
    await api.setUp();

    const list = await api.get('/api/features');
    expect(list.body).toMatchObject({ planCode: 'offline' });
    const features = (
      list.body as { features: { key: string; inPlan: boolean; isEnabled: boolean }[] }
    ).features;
    expect(features.every((f) => f.inPlan)).toBe(true);
    expect(features.find((f) => f.key === 'theme_switcher')?.isEnabled).toBe(false);

    const off = await api.put('/api/features/billing', { enabled: false });
    expect(off.body).toMatchObject({ key: 'billing', isEnabled: false });
    expect((await api.get('/api/centre')).body).toMatchObject({
      features: expect.not.arrayContaining(['billing']),
    });
    expect((await api.put('/api/features/nothing', { enabled: true })).status).toBe(404);
  });

  it('shows the setup checklist and hides it only once the needed steps are done', async () => {
    const api = await backendHarness();
    await api.setUp();

    const state = await api.get('/api/setup');
    expect(state.body).toMatchObject({ canHide: false, hidden: false });
    expect((state.body as { steps: { key: string }[] }).steps.map((s) => s.key)).toEqual([
      'grades',
      'subjects',
      'teacher',
      'group',
      'enrollment',
      'branding',
      'reminder',
    ]);
    const refused = await api.post('/api/setup/hide');
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ errors: { steps: ['not_ready'] } });
  });

  it('downloads the database, notes the backup, and restores it', async () => {
    const api = await backendHarness();
    await api.setUp('سنتر النسخة');
    expect((await api.get('/api/local/backup')).body).toMatchObject({
      lastBackupAtUtc: null,
      overdue: true,
    });

    const backup = await api.post('/api/export');
    expect(backup.status).toBe(200);
    expect(backup.headers?.['Content-Disposition']).toContain('educore-backup-2026-12-24.sqlite3');
    const bytes = new Uint8Array(await (backup.body as Blob).arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(0, 15))).toBe('SQLite format 3');
    expect((await api.get('/api/local/backup')).body).toMatchObject({
      lastBackupAtUtc: '2026-12-24T10:00:00.000Z',
      lastBackupBy: 'مدير السنتر',
      overdue: false,
    });

    await api.db.run("UPDATE centre SET name = 'اسم جديد'");
    const restored = await api.post('/api/local/restore', new Blob([bytes as BlobPart]));

    expect(restored.status).toBe(204);
    expect((await api.get('/api/centre')).body).toMatchObject({ name: 'سنتر النسخة' });
    // The accounts are the backup's now: sign in again.
    expect((await api.get('/api/auth/session')).body).toMatchObject({ authenticated: false });
  });

  it('refuses a file that is not a backup of this app, and keeps the data', async () => {
    const api = await backendHarness();
    await api.setUp('سنتر باق');

    const text = await api.post('/api/local/restore', new Blob(['not a database']));
    expect(text.status).toBe(400);
    expect(text.body).toMatchObject({ errors: { file: ['not_a_backup'] } });

    const other = await backendHarness();
    await other.db.exec("DELETE FROM app_meta WHERE key = 'app'");
    const foreign = new Uint8Array(await other.db.exportBytes());
    const refused = await api.post('/api/local/restore', foreign);
    expect(refused.body).toMatchObject({ errors: { file: ['not_a_backup'] } });

    expect((await api.get('/api/centre')).body).toMatchObject({ name: 'سنتر باق' });
  });

  it('updates a database and restores a backup saved before the reminders list', async () => {
    const old = await backendHarness();
    await old.setUp('سنتر من نسخة سابقة');
    await old.db.exec(`
      ALTER TABLE centre DROP COLUMN sibling_discount_kind;
      ALTER TABLE centre DROP COLUMN sibling_discount_value;
      ALTER TABLE centre DROP COLUMN sibling_discount_all;
      ALTER TABLE students DROP COLUMN sibling_discount_excluded;
      ALTER TABLE centre DROP COLUMN alert_absences_in_a_row;
      ALTER TABLE centre DROP COLUMN alert_due_after_day;
      DROP TABLE alert_dismissals;
      DROP TABLE waiting_entries;
      ALTER TABLE study_groups DROP COLUMN capacity;
      DROP TABLE session_changes;
      DROP TABLE refunds;
      DROP TABLE guardian_reminder_students;
      DROP TABLE guardian_reminders;
      PRAGMA user_version = 2;
    `);
    const bytes = await old.db.exportBytes();

    // Opening the app updates it in place, and once.
    await migrate(old.db);
    await migrate(old.db);
    expect((await old.get('/api/centre')).body).toMatchObject({ name: 'سنتر من نسخة سابقة' });
    expect((await old.get('/api/reminders?month=2026-12')).body).toMatchObject({ rows: [] });

    const fresh = await backendHarness();
    expect((await fresh.post('/api/local/restore', bytes)).status).toBe(204);
    await fresh.post('/api/auth/login', {
      login: fresh.manager.email,
      password: fresh.manager.password,
    });
    expect((await fresh.get('/api/reminders?month=2026-12')).body).toMatchObject({ rows: [] });
  });

  it('lets anyone restore before the first run, but only a manager afterwards', async () => {
    const source = await backendHarness();
    await source.setUp('سنتر قديم');
    const bytes = await source.db.exportBytes();

    const fresh = await backendHarness();
    expect((await fresh.post('/api/local/restore', bytes)).status).toBe(204);
    expect((await fresh.get('/api/centre')).body).toMatchObject({ name: 'سنتر قديم' });

    await fresh.post('/api/auth/logout');
    expect((await fresh.post('/api/local/restore', bytes)).status).toBe(401);
  });
});
