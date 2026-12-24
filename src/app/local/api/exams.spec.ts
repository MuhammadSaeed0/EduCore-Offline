import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, enrollIn } from '../testing/fixtures';

interface Sheet {
  id: number;
  maxScore: number;
  students: { studentId: number; studentName: string; score: number | null; isAbsent: boolean }[];
}

describe('local API: exams and results', () => {
  async function groupWithStudents() {
    const api = await backendHarness();
    await api.setUp();
    const groupId = await addGroup(api);
    const ali = await addStudent(api, 'علي');
    const mona = await addStudent(api, 'منى');
    const late = await addStudent(api, 'يوسف');
    await enrollIn(api, groupId, ali, '2026-12-01');
    await enrollIn(api, groupId, mona, '2026-12-01');
    await enrollIn(api, groupId, late, '2026-12-20');
    const exam = async (body: Record<string, unknown> = {}) =>
      api.post('/api/exams', {
        groupId,
        title: 'شهر ديسمبر',
        heldOn: '2026-12-15',
        maxScore: 20,
        ...body,
      });
    return { api, groupId, ali, mona, late, exam };
  }

  it('sets an exam for the students in the group that day and saves marks', async () => {
    const { api, groupId, ali, mona, late, exam } = await groupWithStudents();

    const created = await exam();
    expect(created.status).toBe(201);
    const sheet = created.body as Sheet;
    expect(sheet).toMatchObject({ groupId, title: 'شهر ديسمبر', maxScore: 20 });
    expect(sheet.students.map((s) => s.studentId)).toEqual([ali, mona]);

    const saved = await api.put(`/api/exams/${sheet.id}/results`, {
      results: [
        { studentId: ali, score: 17.5, isAbsent: false },
        { studentId: mona, score: null, isAbsent: true },
      ],
    });
    expect((saved.body as Sheet).students).toEqual([
      { studentId: ali, studentName: 'علي', score: 17.5, isAbsent: false },
      { studentId: mona, studentName: 'منى', score: null, isAbsent: true },
    ]);

    const errorsOf = async (results: unknown[]) =>
      (await api.put(`/api/exams/${sheet.id}/results`, { results })).body;
    expect(await errorsOf([{ studentId: ali, score: 21, isAbsent: false }])).toMatchObject({
      errors: { results: ['out_of_range'] },
    });
    expect(await errorsOf([{ studentId: ali, score: 10.555, isAbsent: false }])).toMatchObject({
      errors: { results: ['out_of_range'] },
    });
    expect(await errorsOf([{ studentId: ali, score: 5, isAbsent: true }])).toMatchObject({
      errors: { results: ['out_of_range'] },
    });
    expect(await errorsOf([{ studentId: late, score: 5, isAbsent: false }])).toMatchObject({
      errors: { results: ['not_enrolled'] },
    });
    expect(
      await errorsOf([
        { studentId: ali, score: 5, isAbsent: false },
        { studentId: ali, score: 6, isAbsent: false },
      ]),
    ).toMatchObject({ errors: { results: ['duplicated'] } });

    expect((await api.get(`/api/exams?groupId=${groupId}`)).body).toMatchObject({
      total: 1,
      items: [{ id: sheet.id, sat: 1, absent: 1, average: 17.5, maxScore: 20 }],
    });
    expect((await api.get(`/api/students/${ali}/exams`)).body).toEqual([
      {
        examId: sheet.id,
        groupId,
        groupName: 'رياضيات أولى',
        title: 'شهر ديسمبر',
        heldOn: '2026-12-15',
        maxScore: 20,
        score: 17.5,
        isAbsent: false,
      },
    ]);
    expect(
      (
        (await api.get(`/api/students/${ali}/monthly-report?month=2026-12`)).body as {
          exams: unknown[];
        }
      ).exams,
    ).toMatchObject([{ title: 'شهر ديسمبر', score: 17.5, average: 17.5 }]);
  });

  it('checks the exam itself and refuses marks before the day', async () => {
    const { api, ali, exam } = await groupWithStudents();

    expect((await exam({ title: ' ', maxScore: 0, heldOn: null })).body).toMatchObject({
      errors: { title: ['required'], maxScore: ['out_of_range'], heldOn: ['required'] },
    });
    expect((await exam({ heldOn: '2028-01-01', groupId: 999 })).body).toMatchObject({
      errors: { heldOn: ['out_of_range'], groupId: ['not_found'] },
    });

    const ahead = (await exam({ heldOn: '2026-12-30' })).body as Sheet;
    expect(
      (
        await api.put(`/api/exams/${ahead.id}/results`, {
          results: [{ studentId: ali, score: 10, isAbsent: false }],
        })
      ).body,
    ).toMatchObject({ errors: { heldOn: ['in_future'] } });

    const held = (await exam()).body as Sheet;
    await api.put(`/api/exams/${held.id}/results`, {
      results: [{ studentId: ali, score: 18, isAbsent: false }],
    });
    const lower = await api.put(`/api/exams/${held.id}`, {
      title: 'شهر ديسمبر',
      heldOn: '2026-12-15',
      maxScore: 15,
    });
    expect(lower.body).toMatchObject({ errors: { maxScore: ['below_scores'] } });
    expect(
      (await api.put(`/api/exams/${held.id}`, { title: 'x', heldOn: '2026-12-26', maxScore: 20 }))
        .body,
    ).toMatchObject({ errors: { heldOn: ['in_future'] } });
    expect(
      (
        await api.put(`/api/exams/${held.id}`, {
          title: 'نهائي',
          heldOn: '2026-12-16',
          maxScore: 25,
        })
      ).body,
    ).toMatchObject({ title: 'نهائي', heldOn: '2026-12-16', maxScore: 25 });

    expect((await api.del(`/api/exams/${held.id}`)).status).toBe(204);
    expect((await api.get(`/api/exams/${held.id}`)).status).toBe(404);
    expect(await api.db.get('SELECT COUNT(*) AS n FROM exam_results')).toEqual({ n: 0 });

    const audit = await api.db.all<{ action: string }>(
      "SELECT action FROM audit_entries WHERE action LIKE 'exams.%' ORDER BY id",
    );
    expect(audit.map((a) => a.action)).toEqual([
      'exams.created',
      'exams.created',
      'exams.results_saved',
      'exams.updated',
      'exams.deleted',
    ]);
  });

  it('is closed while exams are switched off', async () => {
    const { api } = await groupWithStudents();
    await api.put('/api/features/exams', { enabled: false });
    expect((await api.get('/api/exams')).body).toMatchObject({ code: 'feature_disabled' });
  });
});
