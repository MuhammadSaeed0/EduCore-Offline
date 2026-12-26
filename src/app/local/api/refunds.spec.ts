import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, enrollIn } from '../testing/fixtures';

describe('local API: refunds', () => {
  /** Ali owes 250 for December and paid 100 of it (receipt 1) today, 24 December. */
  async function paid() {
    const api = await backendHarness();
    await api.setUp();
    const groupId = await addGroup(api, { fee: 25000 });
    const ali = await addStudent(api, 'علي');
    await enrollIn(api, groupId, ali, '2026-11-01');
    await api.post('/api/charges/generate?month=2026-11');
    await api.post('/api/charges/generate?month=2026-12');
    const items = (
      (await api.get(`/api/charges?studentId=${ali}`)).body as {
        items: { id: number; month: string }[];
      }
    ).items;
    const november = items.find((c) => c.month === '2026-11-01')!.id;
    const december = items.find((c) => c.month === '2026-12-01')!.id;
    const pay = async (paidOn: string, ...parts: [number, number][]) =>
      (
        (
          await api.post('/api/payments', {
            studentId: ali,
            paidOn,
            allocations: parts.map(([chargeId, amountPiasters]) => ({ chargeId, amountPiasters })),
          })
        ).body as { id: number }
      ).id;
    const payment = await pay('2026-12-03', [december, 10000]);
    const refund = (id: number, chargeId: number, amountPiasters: number, extra: object = {}) =>
      api.post(`/api/payments/${id}/refunds`, {
        chargeId,
        amountPiasters,
        refundedOn: '2026-12-20',
        reason: 'ساب المجموعة',
        ...extra,
      });
    const charge = async (id: number) => (await api.get(`/api/charges/${id}`)).body;
    return { api, ali, november, december, payment, pay, refund, charge };
  }

  it('makes the charge unpaid by that much and stays on the payment', async () => {
    const { api, ali, december, payment, refund, charge } = await paid();

    const view = await refund(payment, december, 4000, { reason: '  غاب أسبوعين  ' });
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({
      amountPiasters: 10000,
      refundedPiasters: 4000,
      isVoided: false,
      allocations: [
        { amountPiasters: 10000, refundedPiasters: 4000, chargeRemainingPiasters: 19000 },
      ],
      refunds: [
        {
          chargeId: december,
          month: '2026-12-01',
          amountPiasters: 4000,
          refundedOn: '2026-12-20',
          method: 1,
          reason: 'غاب أسبوعين',
          recordedByName: 'مدير السنتر',
        },
      ],
    });
    expect(await charge(december)).toMatchObject({ paidPiasters: 6000, remainingPiasters: 19000 });
    expect((await api.get(`/api/payments?studentId=${ali}`)).body).toMatchObject({
      amountPiasters: 10000,
      refundedPiasters: 4000,
      items: [{ refundedPiasters: 4000 }],
    });
    expect((await api.get(`/api/students/${ali}/balance`)).body).toMatchObject({
      recentPayments: [{ refundedPiasters: 4000 }],
    });
    const csv = (await api.post('/api/payments/export')).body as Blob;
    const lines = (await csv.text()).split('\r\n');
    expect(lines[0]).toMatch(/المردود منها$/);
    expect(lines[1]).toMatch(/40\.00$/);
    const audit = await api.db.get<{ entity_ref: string; details: string }>(
      "SELECT entity_ref, details FROM audit_entries WHERE action = 'payments.refunded'",
    );
    expect(audit?.entity_ref).toBe('1');
    expect(JSON.parse(audit!.details)).toEqual({
      studentId: ali,
      amountPiasters: 4000,
      refundedOn: '2026-12-20',
      method: 1,
      month: '2026-12',
      reason: 'غاب أسبوعين',
    });
  });

  it('never gives back more than the payment put on that charge', async () => {
    const { november, december, payment, pay, refund, charge } = await paid();
    const tooMuch = { errors: { amountPiasters: ['exceeds_paid'] } };

    await pay('2026-12-10', [december, 5000]);
    expect((await refund(payment, december, 10001)).body).toMatchObject(tooMuch);
    await refund(payment, december, 6000);
    expect((await refund(payment, december, 4001)).body).toMatchObject(tooMuch);
    expect((await refund(payment, december, 4000)).body).toMatchObject({ refundedPiasters: 10000 });
    expect((await refund(payment, december, 1)).body).toMatchObject(tooMuch);
    expect(await charge(december)).toMatchObject({ paidPiasters: 5000 });

    const both = await pay('2026-12-11', [december, 20000], [november, 25000]);
    expect((await refund(both, november, 12000)).body).toMatchObject({
      allocations: [
        { chargeId: november, refundedPiasters: 12000 },
        { chargeId: december, refundedPiasters: 0 },
      ],
    });
    expect(await charge(november)).toMatchObject({ paidPiasters: 13000 });
    expect((await refund(payment, november, 100)).body).toMatchObject({
      errors: { chargeId: ['not_found'] },
    });
  });

  it('can write off what is left, keeping the reason of an earlier discount', async () => {
    const { api, december, payment, refund, charge } = await paid();

    await refund(payment, december, 4000, { reason: 'قفل بدري', discountRemainder: true });
    expect(await charge(december)).toMatchObject({
      paidPiasters: 6000,
      discountPiasters: 19000,
      remainingPiasters: 0,
      discountReason: 'قفل بدري',
    });
    await refund(payment, december, 1000, { reason: 'تاني', discountRemainder: true });
    expect(await charge(december)).toMatchObject({
      paidPiasters: 5000,
      discountPiasters: 20000,
      remainingPiasters: 0,
      discountReason: 'قفل بدري',
    });
    const set = await api.db.all(
      "SELECT id FROM audit_entries WHERE action = 'charges.discount_set'",
    );
    expect(set).toHaveLength(2);
  });

  it('refuses wrong input and changes nothing', async () => {
    const { api, december, payment, refund, charge } = await paid();
    const errors = async (amount: number, extra: object) =>
      ((await refund(payment, december, amount, extra)).body as { errors: object }).errors;

    expect(await errors(100, { reason: '  ' })).toEqual({ reason: ['required'] });
    expect(await errors(100, { reason: 'x'.repeat(201) })).toEqual({ reason: ['too_long'] });
    expect(await errors(0, {})).toEqual({ amountPiasters: ['out_of_range'] });
    expect(await errors(100, { method: 9 })).toEqual({ method: ['out_of_range'] });
    expect(await errors(100, { refundedOn: '2026-12-25' })).toEqual({ refundedOn: ['in_future'] });
    expect(await errors(100, { refundedOn: '2026-12-02' })).toEqual({
      refundedOn: ['before_payment'],
    });
    expect((await refund(999, december, 100)).status).toBe(404);
    expect(await api.db.get('SELECT 1 FROM refunds')).toBeUndefined();
    expect(await charge(december)).toMatchObject({ paidPiasters: 10000 });
  });

  it('does not refund a voided receipt or void a refunded one', async () => {
    const { api, december, payment, pay, refund } = await paid();
    const voided = await pay('2026-12-10', [december, 5000]);
    await api.post(`/api/payments/${voided}/void`, { reason: 'اتكتب مرتين' });
    const refused = await refund(voided, december, 100);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ errors: { id: ['already_voided'] } });

    await refund(payment, december, 100);
    const kept = await api.post(`/api/payments/${payment}/void`, { reason: 'غلط' });
    expect(kept.status).toBe(409);
    expect(kept.body).toMatchObject({ errors: { id: ['has_refunds'] } });
  });

  it("keeps a closed month's cash and discounts", async () => {
    const { api, november, pay, refund, charge } = await paid();
    const payment = await pay('2026-11-10', [november, 10000]);
    await api.post('/api/books/2026-11/close');

    expect((await refund(payment, november, 100, { refundedOn: '2026-11-20' })).body).toMatchObject(
      { errors: { refundedOn: ['month_closed'] } },
    );
    expect((await refund(payment, november, 100, { discountRemainder: true })).body).toMatchObject({
      errors: { discountRemainder: ['month_closed'] },
    });
    expect((await refund(payment, november, 100)).status).toBe(200);
    expect(await charge(november)).toMatchObject({ paidPiasters: 9900 });
  });

  it("comes out of its own day's cash and its month's profit", async () => {
    const { api, november, december, payment, pay, refund } = await paid();
    const old = await pay('2026-11-10', [november, 10000]);
    await refund(payment, december, 3000, { refundedOn: '2026-12-03', method: 2 });
    await refund(old, november, 2000, { refundedOn: '2026-12-04' });

    const day = (await api.get('/api/reports/daily?date=2026-12-03')).body as {
      methods: { method: number }[];
    };
    expect(day).toMatchObject({
      receivedPiasters: 10000,
      refundedPiasters: 3000,
      netPiasters: 7000,
      refunds: [{ paymentId: payment, receiptNumber: 1, studentName: 'علي', amountPiasters: 3000 }],
    });
    expect(day.methods.slice(0, 2)).toEqual([
      { method: 1, payments: 1, amountPiasters: 10000, refundedPiasters: 0 },
      { method: 2, payments: 0, amountPiasters: 0, refundedPiasters: 3000 },
    ]);
    expect((await api.get('/api/reports/daily?date=2026-12-04')).body).toMatchObject({
      receivedPiasters: 0,
      netPiasters: -2000,
    });
    expect((await api.get('/api/reports/monthly?month=2026-12')).body).toMatchObject({
      cashReceivedPiasters: 10000,
      refundedPiasters: 5000,
      collectedPiasters: 7000,
    });
    expect((await api.get('/api/reports/profit?month=2026-12')).body).toMatchObject({
      cashReceivedPiasters: 10000,
      refundedPiasters: 5000,
      netPiasters: 5000,
    });
  });

  it('is for managers only, whatever an employee may do', async () => {
    const { api, december, payment, refund, charge } = await paid();
    const { lastId } = await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at)
       VALUES ('موظف', 'e@x.test', 'E@X.TEST', 'Employee', 'x', 1023, 's', '2026-12-24')`,
    );
    const manager = api.session.read();
    api.session.write({ userId: lastId, stamp: 's' });
    expect((await refund(payment, december, 100)).status).toBe(403);
    api.session.write(manager!);
    expect(await charge(december)).toMatchObject({ paidPiasters: 10000 });
  });
});
