import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, enrollIn } from '../testing/fixtures';

interface Charge {
  id: number;
  studentId: number;
  month: string;
  netPiasters: number;
  paidPiasters: number;
  remainingPiasters: number;
}

describe('local API: charges, payments, receipts and closed months', () => {
  /** Two siblings (same guardian phone) in one 200-pound group since November. */
  async function family() {
    const api = await backendHarness();
    await api.setUp();
    const groupId = await addGroup(api, { fee: 20000 });
    const ali = await addStudent(api, 'علي', { guardianPhone: '01012345678' });
    const mona = await addStudent(api, 'منى', { guardianPhone: '01012345678' });
    await enrollIn(api, groupId, ali, '2026-11-01');
    await enrollIn(api, groupId, mona, '2026-11-01');
    const charges = async (query = '') =>
      ((await api.get(`/api/charges${query}`)).body as { items: Charge[] }).items;
    return { api, groupId, ali, mona, charges };
  }

  it('generates each month once and lists it with totals', async () => {
    const { api, charges } = await family();

    expect((await api.post('/api/charges/generate?month=2026-12')).body).toEqual({
      month: '2026-12-01',
      created: 2,
      alreadyExisting: 0,
    });
    expect((await api.post('/api/charges/generate?month=2026-12')).body).toMatchObject({
      created: 0,
      alreadyExisting: 2,
    });
    expect((await api.post('/api/charges/generate?month=2027-03')).status).toBe(400);

    const december = await api.get('/api/charges?month=2026-12');
    expect(december.body).toMatchObject({
      total: 2,
      summary: { charges: 2, amountPiasters: 40000, paidPiasters: 0, remainingPiasters: 40000 },
    });
    expect(await charges('?month=2026-12&search=منى')).toHaveLength(1);
  });

  it('records payments against charges with running receipt numbers', async () => {
    const { api, ali, mona, charges } = await family();
    await api.post('/api/charges/generate?month=2026-12');
    const aliCharge = (await charges(`?studentId=${ali}`))[0];
    const monaCharge = (await charges(`?studentId=${mona}`))[0];

    const first = await api.post('/api/payments', {
      studentId: ali,
      allocations: [{ chargeId: aliCharge.id, amountPiasters: 15000 }],
    });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      receiptNumber: 1,
      amountPiasters: 15000,
      method: 1,
      paidOn: '2026-12-24',
      isVoided: false,
      allocations: [{ chargeId: aliCharge.id, amountPiasters: 15000 }],
    });
    const second = await api.post('/api/payments', {
      studentId: ali,
      method: 3,
      reference: 'IP-77',
      allocations: [{ chargeId: aliCharge.id, amountPiasters: 2000 }],
    });
    expect(second.body).toMatchObject({ receiptNumber: 2, method: 3, reference: 'IP-77' });
    expect((await api.get(`/api/charges/${aliCharge.id}`)).body).toMatchObject({
      paidPiasters: 17000,
      remainingPiasters: 3000,
    });

    const tooMuch = await api.post('/api/payments', {
      studentId: ali,
      allocations: [{ chargeId: aliCharge.id, amountPiasters: 5000 }],
    });
    expect(tooMuch.body).toMatchObject({ errors: { allocations: ['exceeds_remaining'] } });
    const wrong = await api.post('/api/payments', {
      studentId: ali,
      allocations: [{ chargeId: monaCharge.id, amountPiasters: 1000 }],
    });
    expect(wrong.body).toMatchObject({ errors: { allocations: ['wrong_student'] } });
    const future = await api.post('/api/payments', {
      studentId: ali,
      paidOn: '2026-12-25',
      allocations: [{ chargeId: monaCharge.id, amountPiasters: 1000 }],
    });
    expect(future.body).toMatchObject({ errors: { paidOn: ['in_future'] } });

    const list = await api.get(`/api/payments?studentId=${ali}`);
    expect(list.body).toMatchObject({
      total: 2,
      amountPiasters: 17000,
      items: [{ receiptNumber: 2 }, { receiptNumber: 1 }],
    });
    expect((await api.get('/api/payments?search=1')).body).toMatchObject({
      total: 1,
      items: [{ receiptNumber: 1 }],
    });
  });

  it('keeps a discount above what was paid and gives a voided receipt back', async () => {
    const { api, ali, charges } = await family();
    await api.post('/api/charges/generate?month=2026-12');
    const charge = (await charges(`?studentId=${ali}`))[0];
    const paid = await api.post('/api/payments', {
      studentId: ali,
      allocations: [{ chargeId: charge.id, amountPiasters: 15000 }],
    });
    const paymentId = (paid.body as { id: number }).id;

    const below = await api.put(`/api/charges/${charge.id}/discount`, {
      discountPiasters: 6000,
      reason: 'أخوات',
    });
    expect(below.status).toBe(409);
    expect(below.body).toMatchObject({ errors: { discountPiasters: ['below_paid'] } });
    expect(
      (await api.put(`/api/charges/${charge.id}/discount`, { discountPiasters: 30000 })).body,
    ).toMatchObject({ errors: { discountPiasters: ['out_of_range'] } });
    expect(
      (
        await api.put(`/api/charges/${charge.id}/discount`, {
          discountPiasters: 5000,
          reason: 'أخوات',
        })
      ).body,
    ).toMatchObject({ discountPiasters: 5000, netPiasters: 15000, remainingPiasters: 0 });

    expect((await api.post(`/api/payments/${paymentId}/void`, {})).body).toMatchObject({
      errors: { reason: ['required'] },
    });
    const voided = await api.post(`/api/payments/${paymentId}/void`, { reason: 'خطأ في المبلغ' });
    expect(voided.body).toMatchObject({ isVoided: true, voidReason: 'خطأ في المبلغ' });
    expect((await api.get(`/api/charges/${charge.id}`)).body).toMatchObject({
      paidPiasters: 0,
      remainingPiasters: 15000,
    });
    const again = await api.post(`/api/payments/${paymentId}/void`, { reason: 'مرة تانية' });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ errors: { id: ['already_voided'] } });
    expect((await api.get(`/api/payments?studentId=${ali}`)).body).toMatchObject({
      total: 1,
      amountPiasters: 0,
    });

    const audit = await api.db.all<{ action: string }>(
      "SELECT action FROM audit_entries WHERE action LIKE 'payments.%' OR action LIKE 'charges.%' ORDER BY id",
    );
    expect(audit.map((a) => a.action)).toEqual([
      'charges.generated',
      'payments.created',
      'charges.discount_set',
      'payments.voided',
    ]);
  });

  it('shows a balance with siblings and a family statement', async () => {
    const { api, ali, mona, charges } = await family();
    await api.post('/api/charges/generate?month=2026-11');
    await api.post('/api/charges/generate?month=2026-12');
    const aliNovember = (await charges(`?studentId=${ali}&month=2026-11`))[0];
    await api.post('/api/payments', {
      studentId: ali,
      allocations: [{ chargeId: aliNovember.id, amountPiasters: 20000 }],
    });

    const balance = await api.get(`/api/students/${ali}/balance`);
    expect(balance.body).toMatchObject({
      studentName: 'علي',
      duePiasters: 20000,
      upcomingPiasters: 0,
      siblings: [{ studentId: mona, fullName: 'منى', duePiasters: 40000 }],
      moreSiblings: false,
      familyDuePiasters: 60000,
      recentPayments: [{ receiptNumber: 1 }],
    });

    const statement = await api.get(`/api/students/${ali}/family-statement`);
    expect(statement.body).toMatchObject({
      guardianPhone: '01012345678',
      duePiasters: 60000,
    });
    const members = (statement.body as { members: { fullName: string; duePiasters: number }[] })
      .members;
    expect(members.map((m) => [m.fullName, m.duePiasters]).sort()).toEqual([
      ['علي', 20000],
      ['منى', 40000],
    ]);
    expect((await api.get('/api/students/999/balance')).status).toBe(404);
  });

  it('closes months in order and refuses changes inside a closed month', async () => {
    const { api, ali, charges } = await family();
    await api.post('/api/charges/generate?month=2026-11');
    const november = (await charges(`?studentId=${ali}&month=2026-11`))[0];

    expect((await api.post('/api/books/2026-12/close')).body).toMatchObject({
      errors: { month: ['out_of_range'] },
    });
    expect((await api.post('/api/books/2026-09/close')).status).toBe(200);
    expect((await api.post('/api/books/2026-11/close')).body).toMatchObject({
      errors: { month: ['not_next'] },
    });
    expect((await api.post('/api/books/2026-09/close')).body).toMatchObject({
      errors: { month: ['already_closed'] },
    });
    await api.post('/api/books/2026-10/close');
    const closed = await api.post('/api/books/2026-11/close');
    expect(closed.body).toMatchObject({
      closedThrough: '2026-11-01',
      nextToClose: null,
      latestClosable: '2026-11-01',
      closed: [{ month: '2026-11-01' }, { month: '2026-10-01' }, { month: '2026-09-01' }],
    });

    expect(
      (await api.put(`/api/charges/${november.id}/discount`, { discountPiasters: 1000 })).body,
    ).toMatchObject({ errors: { discountPiasters: ['month_closed'] } });
    expect(
      (
        await api.post('/api/payments', {
          studentId: ali,
          paidOn: '2026-11-15',
          allocations: [{ chargeId: november.id, amountPiasters: 1000 }],
        })
      ).body,
    ).toMatchObject({ errors: { paidOn: ['month_closed'] } });
    expect((await api.post('/api/charges/generate?month=2026-11')).body).toMatchObject({
      errors: { month: ['month_closed'] },
    });

    expect((await api.post('/api/books/2026-10/reopen', { reason: 'تصحيح' })).body).toMatchObject({
      errors: { month: ['not_last'] },
    });
    expect((await api.post('/api/books/2026-11/reopen', {})).body).toMatchObject({
      errors: { reason: ['required'] },
    });
    expect((await api.post('/api/books/2026-11/reopen', { reason: 'تصحيح' })).body).toMatchObject({
      closedThrough: '2026-10-01',
    });
    expect((await api.post('/api/books/2026-11/reopen', { reason: 'تصحيح' })).status).toBe(404);
  });

  it('exports for finance reports only and closes with billing switched off', async () => {
    const { api } = await family();
    await api.post('/api/charges/generate?month=2026-12');

    const csv = await api.post('/api/charges/export?month=2026-12');
    expect(csv.status).toBe(200);
    expect(await (csv.body as Blob).text()).toContain('علي');
    expect((await api.post('/api/payments/export')).status).toBe(200);

    await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at)
       VALUES ('موظف', 'e@x.test', 'E@X.TEST', 'Employee', 'x', 1, 's', '2026-12-24')`,
    );
    const manager = api.session.read();
    const employee = (await api.db.get<{ id: number }>(
      "SELECT id FROM users WHERE role = 'Employee'",
    ))!.id;
    api.session.write({ userId: employee, stamp: 's' });
    expect((await api.get('/api/charges?month=2026-12')).status).toBe(200);
    expect((await api.post('/api/charges/export?month=2026-12')).body).toMatchObject({
      code: 'permission_denied',
      permission: 'finance_reports',
    });
    expect((await api.post('/api/charges/generate?month=2026-12')).status).toBe(403);
    expect((await api.get('/api/books')).status).toBe(403);

    api.session.write(manager!);
    await api.put('/api/features/billing', { enabled: false });
    expect((await api.get('/api/charges')).body).toMatchObject({ code: 'feature_disabled' });
  });
});
