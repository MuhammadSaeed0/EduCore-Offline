import { backendHarness, type BackendHarness } from '../testing/backend-harness';
import {
  addGroup,
  addStudent,
  addTeacher,
  enrollIn,
  firstGradeAndSubject,
} from '../testing/fixtures';

interface Entry {
  id: number;
  studentId: number;
  studentName: string;
  note: string | null;
  createdByName: string;
  phone: string | null;
  text: string;
}

describe('local API: group seats and waiting list', () => {
  /** A group with one student, and three more who want in. */
  async function group() {
    const api = await backendHarness();
    await api.setUp();
    const teacherId = await addTeacher(api);
    const groupId = await addGroup(api, { teacherId });
    const { gradeId, subjectId } = await firstGradeAndSubject(api);
    const inside = await addStudent(api, 'علي');
    const enrollmentId = await enrollIn(api, groupId, inside);
    const others = [
      await addStudent(api, 'سارة', { guardianName: 'أم سارة', guardianPhone: '01012345678' }),
      await addStudent(api, 'كريم'),
      await addStudent(api, 'منى'),
    ];
    const setCapacity = (capacity: unknown) =>
      api.put(`/api/groups/${groupId}`, {
        name: 'رياضيات أولى',
        subjectId,
        gradeId,
        teacherId,
        monthlyFeePiasters: 20000,
        schedules: [],
        capacity,
      });
    return { api, groupId, inside, enrollmentId, others, setCapacity };
  }

  const enrol = (api: BackendHarness, groupId: number, studentId: number) =>
    api.post(`/api/groups/${groupId}/enrollments`, { studentId });
  const wait = (api: BackendHarness, groupId: number, studentId: number, note?: string) =>
    api.post(`/api/groups/${groupId}/waiting`, { studentId, note });
  const waiting = async (api: BackendHarness, groupId: number) =>
    (await api.get(`/api/groups/${groupId}/waiting`)).body as Entry[];
  const errors = (response: { status: number; body: unknown }) => ({
    status: response.status,
    ...(response.body as { errors: Record<string, string[]> }).errors,
  });

  it('gives seats up to the limit, and refuses a limit that makes no sense', async () => {
    const { api, groupId, inside, others, setCapacity } = await group();
    for (const wrong of [0, -1, 1001]) {
      expect(errors(await setCapacity(wrong))).toEqual({ status: 400, capacity: ['out_of_range'] });
    }
    expect((await setCapacity(2)).body).toMatchObject({
      capacity: 2,
      activeStudents: 1,
      waiting: 0,
    });
    expect((await enrol(api, groupId, others[0])).status).toBe(201);
    expect(errors(await enrol(api, groupId, others[1]))).toEqual({
      status: 409,
      groupId: ['group_full'],
    });
    expect(errors(await enrol(api, groupId, inside))).toEqual({
      status: 409,
      studentId: ['already_enrolled'],
    });

    // Lowering the limit removes nobody; dropping it opens the group again.
    expect((await setCapacity(1)).body).toMatchObject({ capacity: 1, activeStudents: 2 });
    expect((await setCapacity(null)).body).toMatchObject({ capacity: null });
    expect((await enrol(api, groupId, others[1])).status).toBe(201);
  });

  it('keeps the order of the list, and takes a student off it when enrolled', async () => {
    const { api, groupId, enrollmentId, others, setCapacity } = await group();
    await setCapacity(1);
    const first = await wait(api, groupId, others[2], '  السبت ');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ note: 'السبت', createdByName: 'مدير السنتر', phone: null });
    await wait(api, groupId, others[0]);
    expect((await waiting(api, groupId)).map((e) => e.studentId)).toEqual([others[2], others[0]]);
    expect(((await api.get('/api/groups')).body as object[])[0]).toMatchObject({ waiting: 2 });

    await api.post(`/api/groups/${groupId}/enrollments/${enrollmentId}/end`, {});
    expect((await enrol(api, groupId, others[2])).status).toBe(201);
    const left = await waiting(api, groupId);
    expect(left.map((e) => e.studentId)).toEqual([others[0]]);
    expect(left[0].phone).toBe('201012345678');
    expect(left[0].text).toMatch(/^السلام عليكم أم سارة\nبخصوص سارة:\n.*رياضيات أولى/);
    const audit = await api.db.all<{ action: string; details: string }>(
      `SELECT action, details FROM audit_entries
       WHERE action LIKE 'students.waiting_%' OR action = 'students.enrolled' ORDER BY id`,
    );
    expect(audit.map((a) => a.action)).toEqual([
      'students.enrolled',
      'students.waiting_added',
      'students.waiting_added',
      'students.enrolled',
    ]);
    expect(JSON.parse(audit[3].details)).toMatchObject({ fromWaitingList: true });
  });

  it('checks who joins the list', async () => {
    const { api, groupId, inside, others, setCapacity } = await group();
    expect(errors(await wait(api, groupId, others[0]))).toEqual({
      status: 409,
      groupId: ['has_seats'],
    });
    await setCapacity(1);
    expect((await wait(api, groupId, others[0])).status).toBe(201);
    expect(errors(await wait(api, groupId, others[0]))).toEqual({
      status: 409,
      studentId: ['duplicate'],
    });
    expect(errors(await wait(api, groupId, inside))).toEqual({
      status: 409,
      studentId: ['already_enrolled'],
    });
    expect(errors(await wait(api, groupId, 999))).toEqual({
      status: 400,
      studentId: ['not_found'],
    });
    expect(errors(await wait(api, groupId, others[1], 'x'.repeat(201)))).toEqual({
      status: 400,
      note: ['too_long'],
    });
    expect((await wait(api, 999, others[1])).status).toBe(404);
    expect((await api.get('/api/groups/999/waiting')).status).toBe(404);

    // Behind somebody already waiting, even once a seat has opened.
    await setCapacity(2);
    expect((await wait(api, groupId, others[1])).status).toBe(201);
  });

  it('drops an archived student, and one taken off by hand', async () => {
    const { api, groupId, others, setCapacity } = await group();
    await setCapacity(1);
    await wait(api, groupId, others[0]);
    const second = (await wait(api, groupId, others[1])).body as Entry;
    await api.post(`/api/students/${others[0]}/archive`);
    expect((await waiting(api, groupId)).map((e) => e.studentId)).toEqual([others[1]]);

    expect((await api.del(`/api/groups/${groupId}/waiting/${second.id}`)).status).toBe(200);
    expect((await api.del(`/api/groups/${groupId}/waiting/${second.id}`)).status).toBe(404);
    expect(await waiting(api, groupId)).toEqual([]);
  });

  it('lets an employee without the students permission only read it', async () => {
    const { api, groupId, others, setCapacity } = await group();
    await setCapacity(1);
    const entry = (await wait(api, groupId, others[0])).body as Entry;
    const { lastId } = await api.db.run(
      `INSERT INTO users (full_name, phone, role, permissions, password_hash, security_stamp, created_at)
       VALUES ('موظف', '01000000008', 'Employee', 0, 'x', 's', ?)`,
      [api.time.now],
    );
    api.session.write({ userId: lastId, stamp: 's' });
    expect(await waiting(api, groupId)).toHaveLength(1);
    expect((await wait(api, groupId, others[1])).status).toBe(403);
    expect((await api.del(`/api/groups/${groupId}/waiting/${entry.id}`)).status).toBe(403);
  });
});
