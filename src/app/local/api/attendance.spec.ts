import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, enrollIn } from '../testing/fixtures';

describe('local API: attendance, cards and absences', () => {
  async function groupWithStudents() {
    const api = await backendHarness();
    await api.setUp();
    const groupId = await addGroup(api);
    const ali = await addStudent(api, 'علي');
    const mona = await addStudent(api, 'منى');
    await enrollIn(api, groupId, ali, '2026-12-01');
    await enrollIn(api, groupId, mona, '2026-12-01');
    return { api, groupId, ali, mona };
  }

  it('saves a sheet, replaces it, and refuses a day in the future', async () => {
    const { api, groupId, ali, mona } = await groupWithStudents();

    const blank = await api.get(`/api/groups/${groupId}/sessions/2026-12-20`);
    expect(blank.body).toMatchObject({
      exists: false,
      students: [{ status: null }, { status: null }],
    });

    const saved = await api.put(`/api/groups/${groupId}/sessions/2026-12-20`, {
      notes: 'حصة مراجعة',
      records: [
        { studentId: ali, status: 1 },
        { studentId: mona, status: 2 },
      ],
    });
    expect(saved.body).toMatchObject({ exists: true, notes: 'حصة مراجعة' });

    const replaced = await api.put(`/api/groups/${groupId}/sessions/2026-12-20`, {
      records: [{ studentId: ali, status: 3 }],
    });
    const rows = (replaced.body as { students: { studentId: number; status: number | null }[] })
      .students;
    expect(rows.find((r) => r.studentId === ali)?.status).toBe(3);
    expect(rows.find((r) => r.studentId === mona)?.status).toBeNull();

    expect((await api.get(`/api/groups/${groupId}/sessions`)).body).toMatchObject([
      { date: '2026-12-20', present: 0, absent: 0, excused: 1 },
    ]);
    expect((await api.put(`/api/groups/${groupId}/sessions/2026-12-25`, {})).body).toMatchObject({
      errors: { date: ['in_future'] },
    });
    expect((await api.get(`/api/groups/${groupId}/sessions/2026-13-01`)).status).toBe(400);
    const stranger = await addStudent(api, 'غريب');
    expect(
      (
        await api.put(`/api/groups/${groupId}/sessions/2026-12-20`, {
          records: [{ studentId: stranger, status: 1 }],
        })
      ).body,
    ).toMatchObject({ errors: { records: ['not_enrolled'] } });
  });

  it('prints cards and marks a scanned card present once', async () => {
    const { api, groupId, ali } = await groupWithStudents();

    const cards = (await api.get(`/api/groups/${groupId}/cards`)).body as { code: string }[];
    expect(cards).toHaveLength(2);
    const aliCard = ((await api.get(`/api/students/${ali}/cards`)).body as { code: string }[])[0];

    const first = await api.post(`/api/groups/${groupId}/scan`, { code: aliCard.code });
    expect(first.body).toMatchObject({ outcome: 'Present', studentId: ali, presentCount: 1 });
    const again = await api.post(`/api/groups/${groupId}/scan`, { code: aliCard.code });
    expect(again.body).toMatchObject({ outcome: 'AlreadyPresent' });
    expect((await api.post(`/api/groups/${groupId}/scan`, { code: '99-99' })).body).toMatchObject({
      outcome: 'UnknownCard',
    });
    expect((await api.get(`/api/students/${ali}/attendance`)).body).toMatchObject([
      { date: '2026-12-24', status: 1 },
    ]);
  });

  it('reports students absent in a row and exports the report', async () => {
    const { api, groupId, ali, mona } = await groupWithStudents();
    for (const date of ['2026-12-05', '2026-12-12', '2026-12-19']) {
      await api.put(`/api/groups/${groupId}/sessions/${date}`, {
        records: [
          { studentId: ali, status: date === '2026-12-05' ? 1 : 2 },
          { studentId: mona, status: date === '2026-12-12' ? 2 : 1 },
        ],
      });
    }

    const report = (await api.get('/api/reports/absences?month=2026-12')).body as {
      items: { studentId: number; absent: number; consecutive: boolean; lastPresentOn: string }[];
    };
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({
      studentId: ali,
      absent: 2,
      consecutive: true,
      lastPresentOn: '2026-12-05',
    });
    expect(
      ((await api.get('/api/reports/absences?month=2026-12&minAbsences=1')).body as { items: [] })
        .items.length,
    ).toBe(2);
    expect((await api.get('/api/reports/absences?minAbsences=0')).status).toBe(400);

    const file = await api.post('/api/reports/absences/export?month=2026-12');
    expect(await (file.body as Blob).text()).toContain('علي');
  });

  it('is closed while attendance is switched off', async () => {
    const { api, groupId } = await groupWithStudents();
    await api.put('/api/features/attendance', { enabled: false });
    expect((await api.get(`/api/groups/${groupId}/sessions`)).body).toMatchObject({
      code: 'feature_disabled',
    });
  });
});
