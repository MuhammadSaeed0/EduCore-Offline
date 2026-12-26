import { backendHarness, type BackendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, addTeacher, enrollIn } from '../testing/fixtures';

/** Today is Thursday 2026-12-24; the group meets on Saturdays at 16:00. */
const saturday = '2026-12-19';

interface Change {
  id: number;
  date: string;
  kind: number;
  reason: string | null;
}

describe('local API: cancelled and make-up sessions', () => {
  async function group() {
    const api = await backendHarness();
    await api.setUp();
    const teacherId = await addTeacher(api);
    const groupId = await addGroup(api, { teacherId });
    const ali = await addStudent(api, 'علي', {
      guardianName: 'أ. حسن',
      guardianPhone: '01011112222',
    });
    await enrollIn(api, groupId, ali, '2026-11-01');
    return { api, teacherId, groupId, ali };
  }

  const cancel = (api: BackendHarness, groupId: number, date = saturday, reason = 'المدرس مسافر') =>
    api.post(`/api/groups/${groupId}/session-changes/cancel`, { date, reason });

  const makeUp = (api: BackendHarness, groupId: number, date: string, extra = {}) =>
    api.post(`/api/groups/${groupId}/session-changes/make-up`, {
      date,
      startTime: '17:00:00',
      endTime: '18:30:00',
      ...extra,
    });

  const save = (
    api: BackendHarness,
    groupId: number,
    date: string,
    studentId: number,
    status = 1,
  ) => api.put(`/api/groups/${groupId}/sessions/${date}`, { records: [{ studentId, status }] });

  it('takes no attendance on a cancelled day until the cancellation is undone', async () => {
    const { api, groupId, ali } = await group();

    const cancelled = await cancel(api, groupId, saturday, '  المدرس مسافر ');
    expect(cancelled.status).toBe(201);
    expect(cancelled.body).toMatchObject({
      groupId,
      groupName: 'رياضيات أولى',
      date: saturday,
      kind: 1,
      reason: 'المدرس مسافر',
      startTime: null,
      replacesDate: null,
      createdByName: 'مدير السنتر',
    });
    const id = (cancelled.body as Change).id;
    expect((await api.get(`/api/groups/${groupId}/sessions/${saturday}`)).body).toMatchObject({
      exists: false,
      cancellation: { id },
      makeUp: null,
    });
    expect((await save(api, groupId, saturday, ali)).body).toMatchObject({
      errors: { date: ['session_cancelled'] },
    });

    // A card at the door is refused on the day too.
    api.time.today = '2026-12-26';
    await cancel(api, groupId, '2026-12-26');
    const card = ((await api.get(`/api/students/${ali}/cards`)).body as { code: string }[])[0];
    expect((await api.post(`/api/groups/${groupId}/scan`, { code: card.code })).body).toMatchObject(
      { errors: { groupId: ['session_cancelled'] } },
    );

    expect((await api.del(`/api/groups/${groupId}/session-changes/${id}`)).status).toBe(200);
    expect((await save(api, groupId, saturday, ali)).status).toBe(200);
    expect(
      (await api.db.all<{ action: string }>('SELECT action FROM audit_entries ORDER BY id')).map(
        (a) => a.action,
      ),
    ).toEqual(
      expect.arrayContaining(['students.session_cancelled', 'students.session_change_undone']),
    );
  });

  it('cancels only a scheduled day nobody has attendance on', async () => {
    const { api, groupId, ali } = await group();

    expect((await cancel(api, groupId, '2026-12-20')).body).toMatchObject({
      errors: { date: ['not_scheduled'] },
    });
    expect((await cancel(api, groupId, saturday, ' ')).body).toMatchObject({
      errors: { reason: ['required'] },
    });
    for (const date of ['2026-09-19', '2027-12-25']) {
      expect((await cancel(api, groupId, date)).body).toMatchObject({
        errors: { date: ['out_of_range'] },
      });
    }

    await save(api, groupId, saturday, ali);
    const taken = await cancel(api, groupId);
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({ errors: { date: ['has_attendance'] } });

    // A sheet with nobody on it goes with the cancellation.
    await api.put(`/api/groups/${groupId}/sessions/2026-12-12`, { records: [] });
    expect((await cancel(api, groupId, '2026-12-12')).status).toBe(201);
    expect((await cancel(api, groupId, '2026-12-12')).body).toMatchObject({
      errors: { date: ['duplicate'] },
    });
    expect(await api.db.all('SELECT date FROM group_sessions')).toEqual([{ date: saturday }]);
  });

  it('adds a make-up on a free day, and moves a cancelled one within its day', async () => {
    const { api, groupId, ali } = await group();

    expect((await makeUp(api, groupId, saturday)).body).toMatchObject({
      errors: { date: ['already_meets'] },
    });
    expect((await makeUp(api, groupId, '2026-12-20', { endTime: '17:00' })).body).toMatchObject({
      errors: { endTime: ['invalid_times'] },
    });
    expect(
      (await makeUp(api, groupId, '2026-12-20', { replacesDate: saturday })).body,
    ).toMatchObject({ errors: { replacesDate: ['not_found'] } });

    const cancelled = (await cancel(api, groupId)).body as Change;
    const moved = await makeUp(api, groupId, saturday, {
      replacesDate: saturday,
      note: 'القاعة 2',
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({
      clashes: [],
      change: {
        kind: 2,
        startTime: '17:00:00',
        endTime: '18:30:00',
        replacesDate: saturday,
        reason: 'القاعة 2',
      },
    });
    expect((await makeUp(api, groupId, saturday)).body).toMatchObject({
      errors: { date: ['duplicate'] },
    });
    expect(
      (await makeUp(api, groupId, '2026-12-20', { replacesDate: saturday })).body,
    ).toMatchObject({ errors: { replacesDate: ['duplicate'] } });

    // Attendance is taken at the moved session, and neither row is pulled from under it.
    expect((await save(api, groupId, saturday, ali)).status).toBe(200);
    const id = (moved.body as { change: Change }).change.id;
    const url = `/api/groups/${groupId}/session-changes`;
    expect((await api.del(`${url}/${id}`)).body).toMatchObject({
      errors: { id: ['has_attendance'] },
    });
    expect((await api.del(`${url}/${cancelled.id}`)).body).toMatchObject({
      errors: { id: ['has_make_up'] },
    });
    expect((await api.get(`/api/session-changes?from=${saturday}&to=${saturday}`)).body).toEqual([
      expect.objectContaining({ kind: 1 }),
      expect.objectContaining({ kind: 2 }),
    ]);
    expect((await api.get('/api/session-changes?from=2026-12-20')).body).toEqual([]);
    expect((await api.get('/api/session-changes?from=x')).status).toBe(400);
  });

  it('warns about another session of the teacher, and saves when told to', async () => {
    const { api, groupId, teacherId } = await group();
    const other = await addGroup(api, {
      teacherId,
      name: 'هندسة',
      schedules: [{ day: 0, startTime: '18:00', endTime: '20:00' }],
    });
    await addGroup(api, {
      name: 'فيزياء',
      schedules: [{ day: 0, startTime: '18:00', endTime: '20:00' }],
    });

    const asked = await makeUp(api, groupId, '2026-12-27');
    expect(asked.body).toEqual({
      change: null,
      clashes: [
        {
          groupId: other,
          groupName: 'هندسة',
          startTime: '18:00:00',
          endTime: '20:00:00',
          makeUp: false,
        },
      ],
    });
    expect((await makeUp(api, groupId, '2026-12-27', { endTime: '18:00' })).body).toMatchObject({
      clashes: [],
    });

    // Cancelled that week, the other group is no clash; its own make-up then meets this one.
    await cancel(api, other, '2027-01-03');
    expect((await makeUp(api, groupId, '2027-01-03')).body).toMatchObject({ clashes: [] });
    expect((await makeUp(api, other, '2027-01-03')).body).toMatchObject({
      change: null,
      clashes: [{ groupId, makeUp: true }],
    });
    expect((await makeUp(api, other, '2027-01-03', { allowClash: true })).body).toMatchObject({
      clashes: [],
      change: { kind: 2 },
    });
  });

  it('pays per session without the cancelled ones and with make-ups once held', async () => {
    const { api, groupId, ali } = await group();
    await api.put(`/api/payroll/rules/${groupId}`, {
      kind: 2,
      amountPiasters: 10000,
      from: '2026-12-01',
    });
    await save(api, groupId, '2026-12-05', ali, 2);
    await cancel(api, groupId, '2026-12-12');
    await makeUp(api, groupId, '2026-12-13', { replacesDate: '2026-12-12' });
    const line = async () =>
      (
        (await api.get('/api/payroll?month=2026-12')).body as {
          teachers: { lines: Record<string, unknown>[] }[];
        }
      ).teachers[0].lines[0];

    expect(await line()).toMatchObject({
      sessions: 1,
      cancelledSessions: 1,
      makeUpSessions: 0,
      duePiasters: 10000,
    });
    await save(api, groupId, '2026-12-13', ali, 2);
    expect(await line()).toMatchObject({
      sessions: 2,
      cancelledSessions: 1,
      makeUpSessions: 1,
      duePiasters: 20000,
    });
    // The cancelled day between two absences does not break the run.
    expect((await api.get('/api/reports/absences?month=2026-12')).body).toMatchObject({
      items: [{ absent: 2, longestRun: 2 }],
    });
  });

  it('writes one message per family with the cancellation and the new time', async () => {
    const { api, groupId } = await group();
    const omar = await addStudent(api, 'عمر', {
      guardianName: 'أ. حسن',
      guardianPhone: '01011112222',
    });
    const alone = await addStudent(api, 'منى');
    const left = await addStudent(api, 'سعيد', { guardianPhone: '01099998888' });
    for (const id of [omar, alone, left]) {
      await enrollIn(api, groupId, id, '2026-12-01');
    }
    await api.db.run('UPDATE enrollments SET left_on = ? WHERE student_id = ?', [
      '2026-12-10',
      left,
    ]);

    const cancelled = (await cancel(api, groupId, '2026-12-26')).body as Change;
    const url = (id: number) => `/api/groups/${groupId}/session-changes/${id}/messages`;
    expect((await api.get(url(cancelled.id))).body).toEqual([
      {
        phone: '201011112222',
        guardianName: 'أ. حسن',
        students: ['علي', 'عمر'],
        text: [
          'السلام عليكم أ. حسن',
          'بخصوص علي وعمر في مجموعة رياضيات أولى:',
          'تم إلغاء حصة يوم السبت 26/12/2026.',
          'السبب: المدرس مسافر',
          'سنتر النور',
        ].join('\n'),
      },
      expect.objectContaining({ phone: null, students: ['منى'] }),
    ]);

    const added = await makeUp(api, groupId, '2026-12-27', { replacesDate: '2026-12-26' });
    for (const id of [cancelled.id, (added.body as { change: Change }).change.id]) {
      const [first] = (await api.get(url(id))).body as { text: string }[];
      expect(first.text).toContain('السبب: المدرس مسافر');
      expect(first.text).toContain('الحصة التعويضية يوم الأحد 27/12/2026، من 5:00 م إلى 6:30 م.');
    }
  });

  it('needs the groups permission to change, and shows a teacher only their own', async () => {
    const { api, groupId, teacherId } = await group();
    const change = (await cancel(api, groupId)).body as Change;
    const stranger = await addGroup(api, { name: 'فيزياء' });
    await cancel(api, stranger);

    const signInAs = async (role: string, teacher: number | null) => {
      const { lastId } = await api.db.run(
        `INSERT INTO users (full_name, phone, role, permissions, teacher_id, password_hash, security_stamp, created_at)
         VALUES (?, ?, ?, 0, ?, 'x', 's', ?)`,
        [role, role === 'Teacher' ? '01000000009' : '01000000008', role, teacher, api.time.now],
      );
      api.session.write({ userId: lastId, stamp: 's' });
    };
    await signInAs('Employee', null);
    expect((await api.get('/api/session-changes')).body).toHaveLength(2);
    for (const response of [
      await cancel(api, groupId, '2026-12-12'),
      await makeUp(api, groupId, '2026-12-20'),
      await api.del(`/api/groups/${groupId}/session-changes/${change.id}`),
      await api.get(`/api/groups/${groupId}/session-changes/${change.id}/messages`),
    ]) {
      expect(response.body).toMatchObject({ code: 'permission_denied' });
    }

    await signInAs('Teacher', teacherId);
    expect((await api.get('/api/teacher/session-changes')).body).toEqual([
      expect.objectContaining({ groupId }),
    ]);
    expect((await api.get('/api/session-changes')).status).toBe(403);
  });
});
