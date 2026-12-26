import { backendHarness, type BackendHarness } from '../testing/backend-harness';
import {
  addGroup,
  addStudent,
  addTeacher,
  enrollIn,
  firstGradeAndSubject,
} from '../testing/fixtures';
import type { CentreAlert } from '../../core/api/alerts.api';

/** The harness's clock says 2026-12-24. */
describe('local API: alerts', () => {
  async function centre() {
    const api = await backendHarness();
    await api.setUp();
    return api;
  }

  const alerts = async (api: BackendHarness) =>
    (await api.get('/api/alerts')).body as CentreAlert[];
  const one = async (api: BackendHarness, kind: CentreAlert['kind']) =>
    (await alerts(api)).find((a) => a.kind === kind);
  const dismiss = async (api: BackendHarness, alert: CentreAlert) =>
    (await api.post(`/api/alerts/${alert.kind}/dismiss`, { version: alert.version }))
      .body as CentreAlert[];

  /** 2 absent, 1 present, 3 excused, one status for each day from 2026-12-07. */
  async function attend(api: BackendHarness, groupId: number, days: Record<number, number>[]) {
    for (const [index, statuses] of days.entries()) {
      const date = `2026-12-${String(7 + index).padStart(2, '0')}`;
      const saved = await api.put(`/api/groups/${groupId}/sessions/${date}`, {
        records: Object.entries(statuses).map(([id, status]) => ({ studentId: +id, status })),
      });
      expect(saved.status).toBe(200);
    }
  }

  async function studentsIn(api: BackendHarness, groupId: number, ...names: string[]) {
    const ids: number[] = [];
    for (const name of names) {
      ids.push(await addStudent(api, name));
      await enrollIn(api, groupId, ids.at(-1)!, '2026-12-01');
    }
    return ids;
  }

  /** A group with this many seats. */
  async function groupOf(api: BackendHarness, name: string, capacity: number) {
    const teacherId = await addTeacher(api, `أ. ${name}`);
    const id = await addGroup(api, { name, teacherId });
    const { gradeId, subjectId } = await firstGradeAndSubject(api);
    const body = { name, subjectId, gradeId, teacherId, monthlyFeePiasters: 20000, schedules: [] };
    expect((await api.put(`/api/groups/${id}`, { ...body, capacity })).status).toBe(200);
    return id;
  }

  async function signInAs(api: BackendHarness, role: 'Employee' | 'Teacher') {
    const teacherId = role === 'Teacher' ? await addTeacher(api, 'أ. حساب') : null;
    const { lastId } = await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at, teacher_id)
       VALUES ('هدى', 'h@x.com', 'H@X.COM', ?, 'x', 0, 's', '2026-12-01T00:00:00Z', ?)`,
      [role, teacherId],
    );
    api.session.write({ userId: lastId, stamp: 's' });
    return lastId;
  }

  it('says nothing when nothing needs attention', async () => {
    const api = await centre();
    await addGroup(api);
    expect(await alerts(api)).toEqual([]);
  });

  it('counts the students absent enough sessions in a row this month', async () => {
    const api = await centre();
    const group = await addGroup(api);
    const [ali, sara, mona] = await studentsIn(api, group, 'علي', 'سارة', 'منى');
    await attend(api, group, [
      { [ali]: 2, [sara]: 2, [mona]: 2 },
      { [ali]: 2, [sara]: 2, [mona]: 2 },
      { [ali]: 2, [sara]: 3, [mona]: 1 },
      { [ali]: 1, [sara]: 2, [mona]: 2 },
    ]);
    expect(await one(api, 'absences')).toMatchObject({ count: 1, names: ['علي'], inARow: 3 });

    await api.put('/api/alerts/settings', { absencesInARow: 2, dueAfterDay: 10 });
    expect(await one(api, 'absences')).toMatchObject({
      count: 3,
      names: ['علي', 'سارة', 'منى'],
      inARow: 2,
    });

    api.time.today = '2027-01-02';
    expect(await one(api, 'absences')).toBeUndefined();
  });

  it('adds up what is still due for this month, after the day', async () => {
    const api = await centre();
    const group = await addGroup(api);
    const [ali] = await studentsIn(api, group, 'علي', 'سارة');
    await api.post('/api/charges/generate?month=2026-12');
    await api.db.run('UPDATE monthly_charges SET paid_piasters = 5000 WHERE student_id = ?', [ali]);
    expect(await one(api, 'money_due')).toMatchObject({
      count: 2,
      month: '2026-12-01',
      totalPiasters: 35000,
    });

    await api.put('/api/alerts/settings', { absencesInARow: 3, dueAfterDay: 24 });
    expect(await one(api, 'money_due')).toBeUndefined();
    await api.put('/api/alerts/settings', { absencesInARow: 3, dueAfterDay: 23 });
    expect(await one(api, 'money_due')).toBeDefined();
    await api.db.run('UPDATE monthly_charges SET paid_piasters = amount_piasters');
    expect(await one(api, 'money_due')).toBeUndefined();
  });

  it('lists the groups full or within two seats, and never a limit of a plan', async () => {
    const api = await centre();
    const near = await groupOf(api, 'فيزياء', 3);
    await groupOf(api, 'كيمياء', 3);
    const full = await groupOf(api, 'أحياء', 1);
    const archived = await groupOf(api, 'قديمة', 1);
    await studentsIn(api, near, 'علي');
    await studentsIn(api, full, 'سارة');
    await api.post(`/api/groups/${archived}/archive`);

    expect(await alerts(api)).toEqual([
      {
        kind: 'groups',
        version: expect.any(String),
        count: 2,
        groups: [
          { id: full, name: 'أحياء', students: 1, capacity: 1 },
          { id: near, name: 'فيزياء', students: 1, capacity: 3 },
        ],
      },
    ]);
  });

  it('goes with its feature', async () => {
    const api = await centre();
    const group = await addGroup(api);
    const [ali] = await studentsIn(api, group, 'علي');
    await attend(api, group, [{ [ali]: 2 }, { [ali]: 2 }, { [ali]: 2 }]);
    await api.post('/api/charges/generate?month=2026-12');
    expect((await alerts(api)).map((a) => a.kind)).toEqual(['absences', 'money_due']);

    expect((await api.put('/api/features/billing', { enabled: false })).status).toBeLessThan(300);
    expect((await alerts(api)).map((a) => a.kind)).toEqual(['absences']);
  });

  it('hides a dismissed alert, for that person, until something new is in it', async () => {
    const api = await centre();
    const near = await groupOf(api, 'فيزياء', 3);
    const [ali] = await studentsIn(api, near, 'علي');
    const seen = (await one(api, 'groups'))!;
    expect(await dismiss(api, seen)).toEqual([]);
    expect(await alerts(api)).toEqual([]);

    // One more student, but still not full: the same news.
    await studentsIn(api, near, 'سارة');
    expect(await alerts(api)).toEqual([]);
    await studentsIn(api, near, 'منى');
    const filled = (await one(api, 'groups'))!;
    expect(filled.version).not.toBe(seen.version);

    // What was seen before it changed does not hide what it is now.
    expect(await dismiss(api, seen)).toHaveLength(1);
    expect(await dismiss(api, filled)).toEqual([]);

    // Gone and back: new again.
    const enrollments = (await api.get(`/api/groups/${near}/enrollments`)).body as {
      id: number;
      studentId: number;
    }[];
    const of = enrollments.find((e) => e.studentId === ali)!;
    await api.post(`/api/groups/${near}/enrollments/${of.id}/end`, {});
    expect(await one(api, 'groups')).toBeDefined();

    const again = (await one(api, 'groups'))!;
    await dismiss(api, again);
    await signInAs(api, 'Employee');
    expect(await one(api, 'groups')).toBeDefined();
  });

  it('is for staff, and its settings for managers', async () => {
    const api = await centre();
    expect((await api.get('/api/alerts/settings')).body).toEqual({
      absencesInARow: 3,
      dueAfterDay: 10,
    });
    await signInAs(api, 'Employee');
    expect((await api.get('/api/alerts')).status).toBe(200);
    expect((await api.get('/api/alerts/settings')).status).toBe(403);
    expect(
      (await api.put('/api/alerts/settings', { absencesInARow: 2, dueAfterDay: 1 })).status,
    ).toBe(403);
    api.session.write(null);
    expect((await api.get('/api/alerts')).status).toBe(401);
  });

  it('shows a teacher nothing', async () => {
    const api = await centre();
    await signInAs(api, 'Teacher');
    expect((await api.get('/api/alerts')).status).toBe(403);
  });

  it('takes sensible settings, and records a change once', async () => {
    const api = await centre();
    for (const [absencesInARow, dueAfterDay, field] of [
      [1, 10, 'absencesInARow'],
      [11, 10, 'absencesInARow'],
      [3, 0, 'dueAfterDay'],
      [3, 29, 'dueAfterDay'],
    ] as const) {
      const wrong = await api.put('/api/alerts/settings', { absencesInARow, dueAfterDay });
      expect(wrong.status).toBe(400);
      expect(wrong.body).toMatchObject({ errors: { [field]: ['out_of_range'] } });
    }
    const wanted = { absencesInARow: 4, dueAfterDay: 15 };
    expect((await api.put('/api/alerts/settings', wanted)).body).toEqual(wanted);
    await api.put('/api/alerts/settings', wanted);
    expect((await api.get('/api/alerts/settings')).body).toEqual(wanted);
    const entries = await api.db.all<{ details: string }>(
      "SELECT details FROM audit_entries WHERE action = 'alerts.settings_set'",
    );
    expect(entries.map((e) => JSON.parse(e.details))).toEqual([wanted]);
  });
});
