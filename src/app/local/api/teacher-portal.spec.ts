import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, addTeacher, enrollIn } from '../testing/fixtures';

type Api = Awaited<ReturnType<typeof backendHarness>>;

/** Sami teaches one group, Hoda another; Sami gets an account and signs in. */
async function portal(showStudentPhones = false) {
  const api = await backendHarness();
  await api.setUp();
  const managerId = api.session.read()!.userId;
  const sami = await addTeacher(api, 'أ. سامي');
  const hoda = await addTeacher(api, 'أ. هدى');
  const mine = await addGroup(api, { name: 'رياضيات أولى', teacherId: sami, fee: 25000 });
  const theirs = await addGroup(api, { name: 'علوم أولى', teacherId: hoda });
  const ali = await addStudent(api, 'علي', { phone: '01011111111' });
  const mona = await addStudent(api, 'منى', { phone: '01022222222' });
  await enrollIn(api, mine, ali, '2026-12-01');
  await enrollIn(api, mine, mona, '2026-12-01');
  await enrollIn(api, theirs, mona, '2026-12-01');
  await api.post(`/api/teachers/${sami}/account`, {
    email: 'sami@x.test',
    password: 'pass1234',
    showStudentPhones,
  });
  const asManager = async () => signIn(api, managerId);
  const teacherUser = (await api.db.get<{ id: number }>(
    'SELECT id FROM users WHERE teacher_id = ?',
    [sami],
  ))!.id;
  const asTeacher = async () => signIn(api, teacherUser);
  await asTeacher();
  return { api, sami, hoda, mine, theirs, ali, mona, asManager, asTeacher };
}

async function signIn(api: Api, userId: number): Promise<void> {
  const row = await api.db.get<{ security_stamp: string }>(
    'SELECT security_stamp FROM users WHERE id = ?',
    [userId],
  );
  api.session.write({ userId, stamp: row!.security_stamp });
}

describe('local API: the teacher portal', () => {
  it("shows only the teacher's own groups, without fees, and keeps staff pages shut", async () => {
    const { api, sami, mine, theirs, ali, mona } = await portal();

    const groups = await api.get('/api/teacher/groups');
    expect(groups.body).toEqual([
      expect.objectContaining({ id: mine, teacherId: sami, activeStudents: 2 }),
    ]);
    expect((groups.body as object[])[0]).not.toHaveProperty('monthlyFeePiasters');
    expect((await api.get(`/api/teacher/groups/${theirs}`)).status).toBe(404);
    expect((await api.get(`/api/teacher/groups/${mine}`)).body).toMatchObject({ id: mine });

    expect((await api.get(`/api/teacher/groups/${mine}/students`)).body).toEqual([
      {
        studentId: ali,
        fullName: 'علي',
        phone: null,
        isMember: true,
        present: 0,
        absent: 0,
        excused: 0,
      },
      {
        studentId: mona,
        fullName: 'منى',
        phone: null,
        isMember: true,
        present: 0,
        absent: 0,
        excused: 0,
      },
    ]);
    expect((await api.get(`/api/teacher/groups/${theirs}/students`)).status).toBe(404);

    expect((await api.get('/api/groups')).status).toBe(403);
    expect((await api.get('/api/students')).status).toBe(403);
    expect((await api.get('/api/exams')).status).toBe(403);
  });

  it("takes attendance in the teacher's groups, hiding phones unless allowed", async () => {
    const { api, mine, theirs, ali, mona, sami, asManager, asTeacher } = await portal();

    const sheet = await api.get(`/api/teacher/groups/${mine}/sessions/2026-12-20`);
    expect(sheet.body).toMatchObject({
      exists: false,
      students: [
        { studentId: ali, studentPhone: null },
        { studentId: mona, studentPhone: null },
      ],
    });
    expect((await api.get(`/api/teacher/groups/${mine}/sessions/20-12-2026`)).body).toMatchObject({
      errors: { date: ['out_of_range'] },
    });
    const saved = await api.put(`/api/teacher/groups/${mine}/sessions/2026-12-20`, {
      records: [
        { studentId: ali, status: 1 },
        { studentId: mona, status: 2 },
      ],
    });
    expect(saved.body).toMatchObject({ exists: true, students: [{ status: 1 }, { status: 2 }] });
    expect(
      (await api.put(`/api/teacher/groups/${theirs}/sessions/2026-12-20`, { records: [] })).status,
    ).toBe(404);
    expect((await api.get(`/api/teacher/groups/${mine}/sessions`)).body).toEqual([
      expect.objectContaining({ date: '2026-12-20' }),
    ]);
    expect((await api.get(`/api/teacher/groups/${mine}/students`)).body).toEqual([
      expect.objectContaining({ studentId: ali, present: 1 }),
      expect.objectContaining({ studentId: mona, absent: 1 }),
    ]);

    const history = await api.get(`/api/teacher/groups/${mine}/students/${mona}`);
    expect(history.body).toMatchObject({
      studentId: mona,
      phone: null,
      groupId: mine,
      attendance: [{ date: '2026-12-20', status: 2 }],
      exams: [],
    });
    expect((await api.get(`/api/teacher/groups/${theirs}/students/${mona}`)).status).toBe(404);

    await asManager();
    await api.put(`/api/teachers/${sami}/account/phones`, { showStudentPhones: true });
    await asTeacher();
    expect((await api.get(`/api/teacher/groups/${mine}/sessions/2026-12-20`)).body).toMatchObject({
      students: [{ studentPhone: '01011111111' }, { studentPhone: '01022222222' }],
    });

    await asManager();
    await api.put('/api/features/attendance', { enabled: false });
    await asTeacher();
    expect((await api.get(`/api/teacher/groups/${mine}/sessions`)).body).toMatchObject({
      code: 'feature_disabled',
    });
  });

  it("sets exams and marks for the teacher's groups only", async () => {
    const { api, mine, theirs, ali, mona } = await portal();

    expect(
      (
        await api.post('/api/teacher/exams', {
          groupId: theirs,
          title: 'شهر ديسمبر',
          heldOn: '2026-12-15',
          maxScore: 20,
        })
      ).body,
    ).toMatchObject({ errors: { groupId: ['not_found'] } });
    const created = await api.post('/api/teacher/exams', {
      groupId: mine,
      title: 'شهر ديسمبر',
      heldOn: '2026-12-15',
      maxScore: 20,
    });
    expect(created.status).toBe(201);
    const examId = (created.body as { id: number }).id;
    expect(
      (
        await api.put(`/api/teacher/exams/${examId}/results`, {
          results: [
            { studentId: ali, score: 18, isAbsent: false },
            { studentId: mona, score: 12.5, isAbsent: false },
          ],
        })
      ).status,
    ).toBe(200);
    expect((await api.get('/api/teacher/exams')).body).toMatchObject({
      total: 1,
      items: [{ id: examId }],
    });
    expect((await api.get(`/api/teacher/groups/${mine}/students/${mona}`)).body).toMatchObject({
      exams: [{ examId, score: 12.5, maxScore: 20 }],
    });
  });

  it('shows the teacher their own pay, and refuses an account turned off', async () => {
    const { api, mine, sami, hoda, asManager, asTeacher } = await portal();

    await asManager();
    // A group earns its fixed pay in a month it held a session.
    await api.put(`/api/groups/${mine}/sessions/2026-12-20`, { records: [] });
    await api.put(`/api/payroll/rules/${mine}`, { kind: 3, amountPiasters: 150000 });
    await api.post('/api/payroll/payouts', {
      teacherId: sami,
      month: '2026-12-01',
      amountPiasters: 50000,
    });
    await api.post('/api/payroll/payouts', {
      teacherId: hoda,
      month: '2026-12-01',
      amountPiasters: 1000,
    });
    await asTeacher();
    expect((await api.get('/api/teacher/payroll')).body).toMatchObject({
      month: '2026-12-01',
      lines: [{ groupId: mine, duePiasters: 150000 }],
      duePiasters: 150000,
      paidPiasters: 50000,
      remainingPiasters: 100000,
      payouts: [{ number: 1, amountPiasters: 50000 }],
    });
    expect((await api.get('/api/teacher/payroll?month=2019-12')).body).toMatchObject({
      errors: { month: ['out_of_range'] },
    });

    // The teacher archived: the account stays signed in but reaches nothing.
    await api.db.run('UPDATE teachers SET is_active = 0 WHERE id = ?', [sami]);
    expect((await api.get('/api/teacher/groups')).body).toMatchObject({ code: 'no_teacher' });
  });
});
