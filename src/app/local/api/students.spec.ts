import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, enrollIn, firstGradeAndSubject } from '../testing/fixtures';

describe('local API: students, groups and enrollments', () => {
  it('adds a student, finds them by name or phone, and records what was edited', async () => {
    const api = await backendHarness();
    await api.setUp();
    const { gradeId } = await firstGradeAndSubject(api);

    const added = await api.post('/api/students', {
      fullName: 'منى  أحمد',
      phone: '٠١٠٠١٢٣٤٥٦٧',
      gradeId,
      guardianPhone: '01112223334',
    });
    expect(added.status).toBe(201);
    const student = added.body as { id: number; joinedOn: string; phone: string };
    expect(student).toMatchObject({
      fullName: 'منى أحمد',
      phone: '01001234567',
      joinedOn: '2026-12-24',
    });

    expect((await api.get('/api/students?search=منى')).body).toMatchObject({ total: 1, page: 1 });
    expect((await api.get('/api/students?search=2223')).body).toMatchObject({ total: 1 });
    expect((await api.get('/api/students?search=xyz')).body).toMatchObject({ total: 0 });

    const edited = await api.put(`/api/students/${student.id}`, {
      fullName: 'منى أحمد',
      phone: '01001234567',
      gradeId,
      guardianPhone: '01112223334',
      school: 'مدرسة النصر',
    });
    expect(edited.body).toMatchObject({ school: 'مدرسة النصر' });
    const entry = await api.db.get<{ details: string }>(
      "SELECT details FROM audit_entries WHERE action = 'students.student_updated'",
    );
    expect(JSON.parse(entry!.details)).toMatchObject({ changed: ['school'] });

    const bad = await api.post('/api/students', { fullName: '', gradeId: 999 });
    expect(bad.body).toMatchObject({ errors: { fullName: ['required'], gradeId: ['not_found'] } });
  });

  it('warns about a student with the same name spelled another way', async () => {
    const api = await backendHarness();
    await api.setUp();
    await addStudent(api, 'أسامة علي');

    const similar = (await api.get('/api/students/similar?fullName=اسامه%20علي')).body as {
      sameName: boolean;
    }[];
    expect(similar).toHaveLength(1);
    expect(similar[0].sameName).toBe(true);
  });

  it('makes a group with its schedule, enrolls a student and ends the enrollment', async () => {
    const api = await backendHarness();
    await api.setUp();
    const groupId = await addGroup(api, {
      schedules: [
        { day: 2, startTime: '16:00:00', endTime: '18:00:00' },
        { day: 0, startTime: '10:00', endTime: '11:30' },
      ],
    });
    const group = (await api.get(`/api/groups/${groupId}`)).body as {
      schedules: { day: number; startTime: string }[];
    };
    expect(group.schedules).toEqual([
      { day: 0, startTime: '10:00:00', endTime: '11:30:00' },
      { day: 2, startTime: '16:00:00', endTime: '18:00:00' },
    ]);

    const studentId = await addStudent(api);
    const enrollmentId = await enrollIn(api, groupId, studentId);
    expect((await api.post(`/api/groups/${groupId}/enrollments`, { studentId })).status).toBe(409);
    expect((await api.get(`/api/groups/${groupId}`)).body).toMatchObject({ activeStudents: 1 });
    expect((await api.get(`/api/students?groupId=${groupId}`)).body).toMatchObject({ total: 1 });

    const early = await api.post(`/api/groups/${groupId}/enrollments/${enrollmentId}/end`, {
      leftOn: '2026-01-01',
    });
    expect(early.body).toMatchObject({ errors: { leftOn: ['before_start'] } });
    const ended = await api.post(`/api/groups/${groupId}/enrollments/${enrollmentId}/end`, {});
    expect(ended.body).toMatchObject({ leftOn: '2026-12-24' });
    expect((await api.get(`/api/groups/${groupId}/enrollments`)).body).toEqual([]);
    expect(
      ((await api.get(`/api/groups/${groupId}/enrollments?includeEnded=true`)).body as unknown[])
        .length,
    ).toBe(1);
  });

  it('refuses bad group times and archives a student out of their groups', async () => {
    const api = await backendHarness();
    await api.setUp();
    const { gradeId, subjectId } = await firstGradeAndSubject(api);
    const bad = await api.post('/api/groups', {
      name: 'x',
      gradeId,
      subjectId,
      teacherId: 99,
      monthlyFeePiasters: -1,
      schedules: [{ day: 1, startTime: '18:00', endTime: '17:00' }],
    });
    expect(bad.body).toMatchObject({
      errors: {
        monthlyFee: ['out_of_range'],
        schedules: ['invalid_times'],
        teacherId: ['not_found'],
      },
    });

    const groupId = await addGroup(api);
    const studentId = await addStudent(api);
    await enrollIn(api, groupId, studentId);
    expect((await api.post(`/api/students/${studentId}/archive`)).body).toMatchObject({
      isActive: false,
      enrollments: [{ leftOn: '2026-12-24' }],
    });
  });

  it('exports the student list as a CSV file and records it', async () => {
    const api = await backendHarness();
    await api.setUp();
    await addStudent(api, 'طالب واحد', { phone: '01001234567' });

    const file = await api.post('/api/students/export');
    expect(file.status).toBe(200);
    const blob = file.body as Blob;
    expect([...new Uint8Array(await blob.arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = await blob.text();
    expect(text.startsWith('الاسم,')).toBe(true);
    expect(text).toContain('طالب واحد,"=""01001234567"""');
    expect(
      await api.db.get(
        "SELECT 1 AS found FROM audit_entries WHERE action = 'settings.list_exported'",
      ),
    ).toBeTruthy();
  });

  it('lets only an employee with the right add students', async () => {
    const api = await backendHarness();
    await api.setUp();
    await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at)
       VALUES ('موظف', 'e@x.test', 'E@X.TEST', 'Employee', 'x', 0, 's', '2026-12-24')`,
    );
    const id = (await api.db.get<{ id: number }>("SELECT id FROM users WHERE role = 'Employee'"))!
      .id;
    api.session.write({ userId: id, stamp: 's' });

    const refused = await api.post('/api/students', { fullName: 'x', gradeId: 1 });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'permission_denied', permission: 'students' });
    expect((await api.get('/api/students')).status).toBe(200);
  });
});
