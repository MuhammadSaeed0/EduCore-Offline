import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, addTeacher, enrollIn } from '../testing/fixtures';
import { ruleText } from './payroll';

describe('local API: teacher pay rules, statement and payouts', () => {
  /**
   * Sami's group collects 300 of its 400 pounds for December; Hoda's group holds two sessions;
   * Hoda's second group has charges but no rule.
   */
  async function centre() {
    const api = await backendHarness();
    await api.setUp();
    const sami = await addTeacher(api, 'أ. سامي');
    const hoda = await addTeacher(api, 'أ. هدى');
    const math = await addGroup(api, { name: 'رياضيات', teacherId: sami });
    const science = await addGroup(api, { name: 'علوم', teacherId: hoda });
    const arabic = await addGroup(api, { name: 'عربي', teacherId: hoda });
    const ali = await addStudent(api, 'علي');
    const mona = await addStudent(api, 'منى');
    for (const [group, student] of [
      [math, ali],
      [math, mona],
      [science, ali],
      [arabic, mona],
    ]) {
      await enrollIn(api, group, student, '2026-12-01');
    }
    await api.post('/api/charges/generate?month=2026-12');
    const charges = (
      (await api.get(`/api/charges?groupId=${math}`)).body as {
        items: { id: number; studentId: number }[];
      }
    ).items;
    for (const [student, amount] of [
      [ali, 20000],
      [mona, 10000],
    ]) {
      await api.post('/api/payments', {
        studentId: student,
        allocations: [
          { chargeId: charges.find((c) => c.studentId === student)!.id, amountPiasters: amount },
        ],
      });
    }
    for (const date of ['2026-12-05', '2026-12-12']) {
      await api.put(`/api/groups/${science}/sessions/${date}`, {
        records: [{ studentId: ali, status: 1 }],
      });
    }
    return { api, sami, hoda, math, science, arabic };
  }

  it('keeps each rule from its month on and cancels a change set ahead', async () => {
    const { api, math, science } = await centre();

    const set = await api.put(`/api/payroll/rules/${math}`, {
      kind: 1,
      percentBasisPoints: 7000,
    });
    expect(set.body).toMatchObject({
      groupId: math,
      rule: { kind: 1, percentBasisPoints: 7000, amountPiasters: null },
      from: '2026-12-01',
      nextChange: null,
    });
    const ahead = await api.put(`/api/payroll/rules/${math}`, {
      kind: 3,
      amountPiasters: 300000,
      from: '2027-01-01',
    });
    expect(ahead.body).toMatchObject({ rule: { kind: 3 }, from: '2027-01-01' });

    const now = (await api.get('/api/payroll/rules')).body as {
      groupId: number;
      rule: unknown;
      nextChange: string | null;
    }[];
    expect(now.find((g) => g.groupId === math)).toMatchObject({
      rule: { kind: 1 },
      nextChange: '2027-01-01',
    });
    expect(now.find((g) => g.groupId === science)).toMatchObject({ rule: null, from: null });
    expect(
      ((await api.get('/api/payroll/rules?month=2027-01')).body as { groupId: number }[]).find(
        (g) => g.groupId === math,
      ),
    ).toMatchObject({ rule: { kind: 3, amountPiasters: 300000 } });

    expect((await api.del(`/api/payroll/rules/${math}/2027-01`)).body).toMatchObject({
      rule: { kind: 1 },
      nextChange: null,
    });
    expect((await api.del(`/api/payroll/rules/${math}/2027-01`)).status).toBe(404);
    expect((await api.del(`/api/payroll/rules/${math}/2026-12`)).body).toMatchObject({
      errors: { from: ['out_of_range'] },
    });

    const errorsOf = async (body: unknown) =>
      (await api.put(`/api/payroll/rules/${math}`, body)).body;
    expect(await errorsOf({ kind: 1 })).toMatchObject({
      errors: { percentBasisPoints: ['required'] },
    });
    expect(await errorsOf({ kind: 2, amountPiasters: -1 })).toMatchObject({
      errors: { amountPiasters: ['out_of_range'] },
    });
    expect(await errorsOf({ kind: 4 })).toMatchObject({ errors: { kind: ['out_of_range'] } });
    expect(await errorsOf({ kind: 2, amountPiasters: 1, from: '2027-02-01' })).toMatchObject({
      errors: { from: ['out_of_range'] },
    });

    // No rule before and none now: nothing is stored.
    await api.put(`/api/payroll/rules/${science}`, { kind: null });
    expect(
      await api.db.get('SELECT COUNT(*) AS n FROM group_pay_rules WHERE group_id = ?', [science]),
    ).toEqual({ n: 0 });
  });

  it('computes the statement, takes payouts and exports the month', async () => {
    const { api, sami, hoda, math, science, arabic } = await centre();
    await api.put(`/api/payroll/rules/${math}`, { kind: 1, percentBasisPoints: 7000 });
    await api.put(`/api/payroll/rules/${science}`, { kind: 2, amountPiasters: 5000 });

    const payout = await api.post('/api/payroll/payouts', {
      teacherId: sami,
      month: '2026-12-01',
      amountPiasters: 10000,
      notes: 'دفعة أولى',
    });
    expect(payout.status).toBe(201);
    expect(payout.body).toMatchObject({ number: 1, teacherName: 'أ. سامي', paidOn: '2026-12-24' });

    const statement = await api.get('/api/payroll?month=2026-12');
    expect(statement.body).toEqual({
      month: '2026-12-01',
      teachers: [
        {
          teacherId: sami,
          teacherName: 'أ. سامي',
          lines: [
            {
              groupId: math,
              groupName: 'رياضيات',
              rule: { kind: 1, percentBasisPoints: 7000, amountPiasters: null },
              charges: 2,
              collectedPiasters: 30000,
              sessions: 0,
              duePiasters: 21000,
              cancelledSessions: 0,
              makeUpSessions: 0,
            },
          ],
          duePiasters: 21000,
          paidPiasters: 10000,
          remainingPiasters: 11000,
        },
        {
          teacherId: hoda,
          teacherName: 'أ. هدى',
          lines: [
            {
              groupId: science,
              groupName: 'علوم',
              rule: { kind: 2, percentBasisPoints: null, amountPiasters: 5000 },
              charges: 1,
              collectedPiasters: 0,
              sessions: 2,
              duePiasters: 10000,
              cancelledSessions: 0,
              makeUpSessions: 0,
            },
          ],
          duePiasters: 10000,
          paidPiasters: 0,
          remainingPiasters: 10000,
        },
      ],
      groupsWithoutRule: [
        { groupId: arabic, groupName: 'عربي', teacherId: hoda, teacherName: 'أ. هدى' },
      ],
      duePiasters: 31000,
      paidPiasters: 10000,
      remainingPiasters: 21000,
    });

    const csv = await api.post('/api/payroll/export?month=2026-12');
    const text = await (csv.body as Blob).text();
    expect(text).toContain('70% من المحصل');
    expect(text).toContain('الإجمالي');

    expect(
      (
        await api.post('/api/payroll/payouts', {
          teacherId: 999,
          month: '2026-12-15',
          amountPiasters: 0,
          paidOn: '2026-12-25',
        })
      ).body,
    ).toMatchObject({
      errors: {
        teacherId: ['not_found'],
        month: ['out_of_range'],
        amountPiasters: ['out_of_range'],
        paidOn: ['in_future'],
      },
    });

    const id = (payout.body as { id: number }).id;
    expect(
      (await api.post(`/api/payroll/payouts/${id}/void`, { reason: 'خطأ' })).body,
    ).toMatchObject({ isVoided: true });
    expect(
      (await api.post(`/api/payroll/payouts/${id}/void`, { reason: 'خطأ' })).body,
    ).toMatchObject({ errors: { id: ['already_voided'] } });
    expect((await api.get('/api/payroll/payouts?month=2026-12')).body).toMatchObject({
      total: 1,
      items: [{ isVoided: true }],
    });
    expect((await api.get('/api/payroll/payouts?includeVoided=false')).body).toMatchObject({
      total: 0,
    });
    expect((await api.get('/api/payroll?month=2026-12')).body).toMatchObject({
      paidPiasters: 0,
      remainingPiasters: 31000,
    });
  });

  it('words rules as the page does and stays with managers', async () => {
    expect(ruleText({ kind: 1, percentBasisPoints: 7050, amountPiasters: null })).toBe(
      '70.5% من المحصل',
    );
    expect(ruleText({ kind: 2, percentBasisPoints: null, amountPiasters: 5000 })).toBe(
      '50.00 ج.م عن كل حصة',
    );
    expect(ruleText(null)).toBe('بدون قاعدة');

    const api = await backendHarness();
    await api.setUp();
    await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at)
       VALUES ('موظف', 'e@x.test', 'E@X.TEST', 'Employee', 'x', 1023, 's', '2026-12-24')`,
    );
    const id = (await api.db.get<{ id: number }>("SELECT id FROM users WHERE role = 'Employee'"))!
      .id;
    api.session.write({ userId: id, stamp: 's' });
    expect((await api.get('/api/payroll/rules')).status).toBe(403);
  });
});
