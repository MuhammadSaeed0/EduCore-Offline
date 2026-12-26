import { type BackendHarness, backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent } from '../testing/fixtures';

/** The harness's today is 2026-12-24, so the six months are July to December 2026. */
describe('local API: the last six months', () => {
  const nothing = {
    collectedPiasters: 0,
    expensesPiasters: 0,
    payoutsPiasters: 0,
    netPiasters: 0,
    present: 0,
    recorded: 0,
  };

  const months = async (api: BackendHarness) => {
    const response = await api.get('/api/reports/trend');
    expect(response.status).toBe(200);
    return (response.body as { months: ({ month: string } & typeof nothing)[] }).months;
  };

  async function seeded(): Promise<BackendHarness> {
    const api = await backendHarness();
    await api.setUp();
    const group = await addGroup(api);
    const students = [
      await addStudent(api, 'أحمد محمد'),
      await addStudent(api, 'سارة علي'),
      await addStudent(api, 'منى سعيد'),
    ];
    let number = 0;
    const payment = async (amount: number, on: string, voided = false) =>
      (
        await api.db.run(
          `INSERT INTO payments (receipt_number, student_id, amount_piasters, paid_on, method,
             recorded_by_user_id, recorded_by_name, created_at, voided_at)
           VALUES (?, ?, ?, ?, 1, 1, 'مدير', ?, ?)`,
          [++number, students[0], amount, on, on, voided ? on : null],
        )
      ).lastId;
    await payment(70000, '2026-06-30');
    await payment(1000, '2026-07-01');
    await payment(2000, '2026-07-31');
    const paid = await payment(9000, '2026-10-05');
    await payment(50000, '2026-10-06', true);

    const charge = (
      await api.db.run(
        `INSERT INTO monthly_charges (student_id, group_id, month, amount_piasters, created_at)
         VALUES (?, ?, '2026-10-01', 9000, '2026-10-01')`,
        [students[0], group],
      )
    ).lastId;
    await api.db.run(
      `INSERT INTO refunds (payment_id, charge_id, amount_piasters, refunded_on, method, reason,
         recorded_by_user_id, recorded_by_name, created_at)
       VALUES (?, ?, 4000, '2026-11-01', 1, 'ساب المجموعة', 1, 'مدير', '2026-11-01')`,
      [paid, charge],
    );

    const expense = (n: number, amount: number, on: string, voided = false) =>
      api.db.run(
        `INSERT INTO expenses (number, category, amount_piasters, spent_on, description,
           recorded_by_user_id, recorded_by_name, created_at, voided_at)
         VALUES (?, 1, ?, ?, 'إيجار', 1, 'مدير', ?, ?)`,
        [n, amount, on, on, voided ? on : null],
      );
    await expense(1, 2500, '2026-10-02');
    await expense(2, 80000, '2026-10-02', true);
    await expense(3, 600, '2026-06-30');

    const payout = (n: number, amount: number, voided = false) =>
      api.db.run(
        `INSERT INTO teacher_payouts (number, teacher_id, month, amount_piasters, paid_on,
           recorded_by_user_id, recorded_by_name, created_at, voided_at)
         SELECT ?, id, '2026-09-01', ?, '2026-10-10', 1, 'مدير', '2026-10-10', ? FROM teachers`,
        [n, amount, voided ? '2026-10-10' : null],
      );
    await payout(1, 1500);
    await payout(2, 90000, true);

    const session = async (date: string, statuses: number[]) => {
      const id = (
        await api.db.run(
          'INSERT INTO group_sessions (group_id, date, created_at) VALUES (?, ?, ?)',
          [group, date, date],
        )
      ).lastId;
      for (const [i, status] of statuses.entries()) {
        await api.db.run(
          'INSERT INTO attendance_records (session_id, student_id, status) VALUES (?, ?, ?)',
          [id, students[i], status],
        );
      }
    };
    await session('2026-10-03', [1, 2, 3]);
    await session('2026-06-30', [1]);
    return api;
  }

  it('counts money by its date and attendance by the session’s', async () => {
    const api = await seeded();
    expect(await months(api)).toEqual([
      { ...nothing, month: '2026-07-01', collectedPiasters: 3000, netPiasters: 3000 },
      { ...nothing, month: '2026-08-01' },
      { ...nothing, month: '2026-09-01' },
      {
        month: '2026-10-01',
        collectedPiasters: 9000,
        expensesPiasters: 2500,
        payoutsPiasters: 1500,
        netPiasters: 5000,
        present: 1,
        recorded: 3,
      },
      { ...nothing, month: '2026-11-01', collectedPiasters: -4000, netPiasters: -4000 },
      { ...nothing, month: '2026-12-01' },
    ]);
  });

  it('agrees with the profit report', async () => {
    const api = await seeded();
    for (const m of await months(api)) {
      const report = (await api.get(`/api/reports/profit?month=${m.month.slice(0, 7)}`)).body as {
        netPiasters: number;
      };
      expect(m.netPiasters).toBe(report.netPiasters);
    }
  });

  it('leaves out what is switched off', async () => {
    const api = await seeded();
    await api.put('/api/features/teacher_payroll', { enabled: false });
    await api.put('/api/features/attendance', { enabled: false });
    expect((await months(api))[3]).toEqual({
      month: '2026-10-01',
      collectedPiasters: 9000,
      expensesPiasters: 2500,
      payoutsPiasters: null,
      netPiasters: 6500,
      present: null,
      recorded: null,
    });
    await api.put('/api/features/billing', { enabled: false });
    expect((await months(api))[3]).toMatchObject({ collectedPiasters: null, netPiasters: null });
  });

  it('is for managers only', async () => {
    const api = await seeded();
    await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at)
       VALUES ('موظف', 'e@x.test', 'E@X.TEST', 'Employee', 'x', 1023, 's', '2026-12-24')`,
    );
    const employee = await api.db.get<{ id: number }>(
      "SELECT id FROM users WHERE role = 'Employee'",
    );
    api.session.write({ userId: employee!.id, stamp: 's' });
    expect((await api.get('/api/reports/trend')).status).toBe(403);
  });
});
