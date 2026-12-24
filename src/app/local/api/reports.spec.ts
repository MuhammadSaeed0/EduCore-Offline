import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, enrollIn } from '../testing/fixtures';
import { formatMoney, formatMonths, renderTemplate, sessionsText, whatsAppNumber } from './reports';

describe('local API: money reports, reminders and the monthly report', () => {
  /**
   * Ali (guardian mobile) and Mona (no phone) in one 200-pound group since October; Ali paid
   * December today by wallet, so he owes October and November and Mona owes all three.
   */
  async function centre() {
    const api = await backendHarness();
    await api.setUp();
    const groupId = await addGroup(api, { fee: 20000 });
    const ali = await addStudent(api, 'علي', {
      guardianName: 'أبو علي',
      guardianPhone: '01012345678',
    });
    const mona = await addStudent(api, 'منى');
    await enrollIn(api, groupId, ali, '2026-10-01');
    await enrollIn(api, groupId, mona, '2026-10-01');
    for (const month of ['2026-10', '2026-11', '2026-12']) {
      await api.post(`/api/charges/generate?month=${month}`);
    }
    const december = (
      (await api.get(`/api/charges?studentId=${ali}&month=2026-12`)).body as {
        items: { id: number }[];
      }
    ).items[0];
    await api.post('/api/payments', {
      studentId: ali,
      method: 2,
      allocations: [{ chargeId: december.id, amountPiasters: 20000 }],
    });
    return { api, groupId, ali, mona };
  }

  it('lists who owes by age, with the aging totals and an export', async () => {
    const { api, ali, mona } = await centre();

    const list = await api.get('/api/reports/overdue');
    expect(list.body).toMatchObject({
      total: 2,
      page: 1,
      pageSize: 50,
      items: [
        {
          studentId: mona,
          months: 3,
          oldestMonth: '2026-10-01',
          remainingPiasters: 60000,
          thisMonthPiasters: 20000,
          oneMonthLatePiasters: 20000,
          twoMonthsLatePiasters: 20000,
          olderPiasters: 0,
        },
        { studentId: ali, months: 2, remainingPiasters: 40000, thisMonthPiasters: 0 },
      ],
    });
    expect((await api.get('/api/reports/overdue?minAge=2')).body).toMatchObject({ total: 2 });
    expect((await api.get('/api/reports/overdue?minAge=3')).body).toMatchObject({ total: 0 });
    expect((await api.get('/api/reports/overdue?pageSize=1&page=2')).body).toMatchObject({
      total: 2,
      items: [{ studentId: ali }],
    });

    expect((await api.get('/api/reports/overdue/aging')).body).toEqual({
      month: '2026-12-01',
      students: 2,
      remainingPiasters: 100000,
      buckets: [
        { age: 0, students: 1, amountPiasters: 20000 },
        { age: 1, students: 2, amountPiasters: 40000 },
        { age: 2, students: 2, amountPiasters: 40000 },
        { age: 3, students: 0, amountPiasters: 0 },
      ],
    });

    const csv = await api.post('/api/reports/overdue/export');
    const text = await (csv.body as Blob).text();
    expect(text.split('\r\n')[0]).toContain('إجمالي المتأخر');
    expect(text).toContain('منى');
    expect(text).toContain('600.00');
  });

  it("closes the day's cash and the month's figures", async () => {
    const { api } = await centre();

    const day = await api.get('/api/reports/daily');
    expect(day.body).toMatchObject({
      date: '2026-12-24',
      receivedPiasters: 20000,
      payments: 1,
      voidedPayments: 0,
      expensesPiasters: 0,
      payoutsPiasters: 0,
      netPiasters: 20000,
      receipts: [{ receiptNumber: 1, studentName: 'علي', method: 2, isVoided: false }],
    });
    const methods = (day.body as { methods: { method: number; amountPiasters: number }[] }).methods;
    expect(methods.map((m) => m.method)).toEqual([1, 2, 3, 4, 5]);
    expect(methods[1].amountPiasters).toBe(20000);
    expect((await api.get('/api/reports/daily?date=2026-12-25')).body).toMatchObject({
      errors: { date: ['in_future'] },
    });
    expect((await api.get('/api/reports/daily?date=24-12-2026')).status).toBe(400);
    expect((await api.get('/api/reports/daily?date=2026-12-23')).body).toMatchObject({
      receivedPiasters: 0,
      receipts: [],
    });

    const month = await api.get('/api/reports/monthly?month=2026-12');
    expect(month.body).toMatchObject({
      month: '2026-12-01',
      charges: 2,
      amountPiasters: 40000,
      netPiasters: 40000,
      collectedPiasters: 20000,
      remainingPiasters: 20000,
      cashReceivedPiasters: 20000,
      payments: 1,
      groups: [{ charges: 2, collectedPiasters: 20000 }],
      teachers: [{ groups: 1, netPiasters: 40000 }],
    });
    expect((await api.get('/api/reports/monthly')).status).toBe(400);
    await api.put('/api/features/monthly_report', { enabled: false });
    expect((await api.get('/api/reports/monthly?month=2026-12')).body).toMatchObject({
      code: 'feature_disabled',
      feature: 'monthly_report',
    });
  });

  it('prepares payment reminders from the wording the manager chooses', async () => {
    const { api, ali, mona } = await centre();
    const paidUp = await addStudent(api, 'سارة', { guardianPhone: '01112345678' });

    expect((await api.get('/api/reminders/template')).body).toMatchObject({
      isDefault: true,
      reviewed: false,
      placeholders: [
        '{اسم_الطالب}',
        '{ولي_الأمر}',
        '{المبلغ}',
        '{الشهور}',
        '{اسم_السنتر}',
        '{تليفون_السنتر}',
      ],
    });

    const reminder = await api.post(`/api/students/${ali}/payment-reminder`);
    expect(reminder.body).toMatchObject({ phone: '201012345678', remainingPiasters: 40000 });
    const text = (reminder.body as { text: string }).text;
    expect(text).toContain('السلام عليكم أبو علي');
    expect(text).toContain('مبلغ 400 ج.م عن أكتوبر ونوفمبر 2026');
    expect(text.split('\n').pop()).toBe('سنتر النور');

    expect((await api.post(`/api/students/${mona}/payment-reminder`)).body).toMatchObject({
      errors: { phone: ['no_mobile'] },
    });
    const nothing = await api.post(`/api/students/${paidUp}/payment-reminder`);
    expect(nothing.status).toBe(409);
    expect(nothing.body).toMatchObject({ errors: { student: ['nothing_owed'] } });

    const own = await api.put('/api/reminders/template', {
      template: 'ادفع {المبلغ} يا {ولي_الأمر}  \r\n',
    });
    expect(own.body).toMatchObject({ template: 'ادفع {المبلغ} يا {ولي_الأمر}', isDefault: false });
    expect(
      ((await api.post(`/api/students/${ali}/payment-reminder`)).body as { text: string }).text,
    ).toBe('ادفع 400 ج.م يا أبو علي');
    expect(
      (await api.put('/api/reminders/template', { template: 'x'.repeat(1001) })).body,
    ).toMatchObject({ errors: { template: ['too_long'] } });
    expect((await api.put('/api/reminders/template', { template: '' })).body).toMatchObject({
      isDefault: true,
      reviewed: true,
    });

    const audit = await api.db.all<{ action: string }>(
      "SELECT action FROM audit_entries WHERE action IN ('payments.reminder_sent', 'settings.reminder_template_set')",
    );
    expect(audit.map((a) => a.action)).toEqual([
      'payments.reminder_sent',
      'settings.reminder_template_set',
      'payments.reminder_sent',
      'settings.reminder_template_set',
    ]);
  });

  it('prepares an absence reminder and prints the monthly report', async () => {
    const { api, groupId, ali, mona } = await centre();
    for (const date of ['2026-12-05', '2026-12-12']) {
      await api.put(`/api/groups/${groupId}/sessions/${date}`, {
        records: [
          { studentId: ali, status: 2 },
          { studentId: mona, status: 1 },
        ],
      });
    }

    const reminder = await api.post(`/api/students/${ali}/absence-reminder?month=2026-12`);
    expect(reminder.body).toMatchObject({ phone: '201012345678', absent: 2 });
    expect((reminder.body as { text: string }).text).toContain(
      'علي غاب حصتين بدون عذر في ديسمبر 2026: رياضيات أولى حصتين.',
    );
    expect((await api.post(`/api/students/${mona}/absence-reminder`)).body).toMatchObject({
      errors: { student: ['no_absences'] },
    });

    const report = await api.get(`/api/students/${ali}/monthly-report?month=2026-12`);
    expect(report.body).toMatchObject({
      fullName: 'علي',
      guardianName: 'أبو علي',
      month: '2026-12-01',
      attendance: [{ groupId, present: 0, absent: 2, excused: 0 }],
      exams: [],
      money: {
        lines: [{ netPiasters: 20000, paidPiasters: 20000, remainingPiasters: 0 }],
        duePiasters: 20000,
        arrearsPiasters: 40000,
      },
    });
    expect((await api.get(`/api/students/${ali}/monthly-report?month=2027-01`)).status).toBe(400);

    await api.put('/api/features/billing', { enabled: false });
    expect((await api.get(`/api/students/${ali}/monthly-report?month=2026-11`)).body).toMatchObject(
      { money: null, attendance: [{ present: 0, absent: 0 }] },
    );
  });

  it('writes money, months and numbers as the messages need', () => {
    expect(formatMoney(125000)).toBe('1,250 ج.م');
    expect(formatMoney(27550)).toBe('275.50 ج.م');
    expect(formatMonths(['2025-12-01', '2026-01-01'])).toBe('ديسمبر 2025 ويناير 2026');
    expect(formatMonths(['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01'])).toBe(
      'الشهور من يناير 2026 إلى أبريل 2026',
    );
    expect([1, 2, 3, 11].map(sessionsText)).toEqual(['حصة واحدة', 'حصتين', '3 حصص', '11 حصة']);
    expect(whatsAppNumber('0225551234')).toBeNull();
    expect(whatsAppNumber('966501234567')).toBe('966501234567');
    expect(renderTemplate('مرحبا {س}\nالسنتر - {ت}', { '{س}': 'علي', '{ت}': '' })).toBe(
      'مرحبا علي\nالسنتر',
    );
  });
});
