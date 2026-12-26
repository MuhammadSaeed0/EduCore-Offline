import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, addTeacher, enrollIn } from '../testing/fixtures';

describe('local API: expenses and the profit report', () => {
  it('records and voids expenses, with totals that skip voided ones', async () => {
    const api = await backendHarness();
    await api.setUp();

    const rent = await api.post('/api/expenses', {
      category: 1,
      amountPiasters: 300000,
      description: 'إيجار ديسمبر',
    });
    expect(rent.status).toBe(201);
    expect(rent.body).toMatchObject({
      number: 1,
      category: 1,
      amountPiasters: 300000,
      spentOn: '2026-12-24',
      isVoided: false,
    });
    const pens = await api.post('/api/expenses', {
      category: 4,
      amountPiasters: 5000,
      spentOn: '2026-12-10',
      description: 'أقلام',
    });
    expect(pens.body).toMatchObject({ number: 2 });

    expect(
      (await api.post('/api/expenses', { category: 7, amountPiasters: 0, description: ' ' })).body,
    ).toMatchObject({
      errors: {
        category: ['out_of_range'],
        amountPiasters: ['out_of_range'],
        description: ['required'],
      },
    });
    expect(
      (
        await api.post('/api/expenses', {
          category: 99,
          amountPiasters: 100,
          spentOn: '2026-12-25',
          description: 'غدًا',
        })
      ).body,
    ).toMatchObject({ errors: { spentOn: ['in_future'] } });

    const pensId = (pens.body as { id: number }).id;
    expect((await api.post(`/api/expenses/${pensId}/void`, {})).body).toMatchObject({
      errors: { reason: ['required'] },
    });
    expect((await api.post(`/api/expenses/${pensId}/void`, { reason: 'مكرر' })).body).toMatchObject(
      { isVoided: true, voidReason: 'مكرر' },
    );
    expect((await api.post(`/api/expenses/${pensId}/void`, { reason: 'مكرر' })).body).toMatchObject(
      { errors: { id: ['already_voided'] } },
    );

    expect((await api.get('/api/expenses')).body).toMatchObject({
      total: 2,
      amountPiasters: 300000,
      items: [{ number: 1 }, { number: 2, isVoided: true }],
    });
    expect((await api.get('/api/expenses?includeVoided=false')).body).toMatchObject({ total: 1 });
    expect((await api.get('/api/expenses?category=4')).body).toMatchObject({
      total: 1,
      amountPiasters: 0,
    });
    expect((await api.get('/api/expenses?category=8')).status).toBe(400);
    expect((await api.get('/api/expenses?from=2026-12-11')).body).toMatchObject({ total: 1 });

    const csv = await api.post('/api/expenses/export');
    const text = await (csv.body as Blob).text();
    expect(text).toContain('إيجار ديسمبر');
    expect(text).toContain('ملغى');

    const audit = await api.db.all<{ action: string }>(
      "SELECT action FROM audit_entries WHERE action LIKE 'expenses.%' ORDER BY id",
    );
    expect(audit.map((a) => a.action)).toEqual([
      'expenses.created',
      'expenses.created',
      'expenses.voided',
    ]);
  });

  it('nets the month: payments in, expenses and teacher payouts out', async () => {
    const api = await backendHarness();
    await api.setUp();
    const teacherId = await addTeacher(api);
    const groupId = await addGroup(api, { teacherId });
    const ali = await addStudent(api, 'علي');
    await enrollIn(api, groupId, ali, '2026-12-01');
    await api.post('/api/charges/generate?month=2026-12');
    const charge = ((await api.get('/api/charges')).body as { items: { id: number }[] }).items[0];
    await api.post('/api/payments', {
      studentId: ali,
      allocations: [{ chargeId: charge.id, amountPiasters: 20000 }],
    });
    await api.post('/api/expenses', { category: 1, amountPiasters: 8000, description: 'إيجار' });
    await api.post('/api/expenses', { category: 3, amountPiasters: 1500, description: 'كهرباء' });
    await api.post('/api/payroll/payouts', {
      teacherId,
      month: '2026-12-01',
      amountPiasters: 6000,
    });

    expect((await api.get('/api/reports/profit?month=2026-12')).body).toEqual({
      month: '2026-12-01',
      cashReceivedPiasters: 20000,
      refundedPiasters: 0,
      expensesPiasters: 9500,
      teacherPayoutsPiasters: 6000,
      netPiasters: 4500,
      categories: [
        { category: 1, count: 1, amountPiasters: 8000 },
        { category: 3, count: 1, amountPiasters: 1500 },
      ],
    });
    expect((await api.get('/api/reports/profit')).status).toBe(400);

    await api.put('/api/features/expenses', { enabled: false });
    expect((await api.get('/api/expenses')).body).toMatchObject({ code: 'feature_disabled' });
  });
});
