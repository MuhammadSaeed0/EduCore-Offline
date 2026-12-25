import { BackendHarness, backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent } from '../testing/fixtures';

interface Row {
  whatsAppNumber: string | null;
  phone: string | null;
  guardianName: string | null;
  students: {
    id: number;
    fullName: string;
    isActive: boolean;
    remainingPiasters: number;
    reminded: boolean;
  }[];
  remainingPiasters: number;
  last: {
    id: number;
    createdAtUtc: string;
    byName: string;
    amountPiasters: number;
    undoSeconds: number;
  } | null;
}

describe('local API: the monthly reminders', () => {
  const december = '/api/reminders?month=2026-12';

  async function centre() {
    const api = await backendHarness();
    await api.setUp();
    return { api, group: await addGroup(api) };
  }

  /** A charge written directly, so no other month is generated. */
  const charge = (
    api: BackendHarness,
    student: number,
    group: number,
    month: string,
    amount: number,
    discount = 0,
    paid = 0,
  ) =>
    api.db.run(
      `INSERT INTO monthly_charges (student_id, group_id, month, amount_piasters, discount_piasters, paid_piasters, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')`,
      [student, group, `${month}-01`, amount, discount, paid],
    );

  async function rows(api: BackendHarness, url = december): Promise<Row[]> {
    const response = await api.get(url);
    expect(response.status).toBe(200);
    return (response.body as { rows: Row[] }).rows;
  }

  const open = (api: BackendHarness, studentId: number, seenReminderId: number | null = null) =>
    api.post(december, { studentId, seenReminderId });

  /** Adds an employee; the answer signs in as them, or back as the manager. */
  async function employee(api: BackendHarness) {
    const manager = api.session.read()!;
    const added = await api.post('/api/users', {
      fullName: 'سارة الموظفة',
      email: 'sara@x.test',
      role: 'Employee',
      password: 'pass1234',
    });
    const id = (added.body as { id: number }).id;
    const { security_stamp: stamp } = (await api.db.get<{ security_stamp: string }>(
      'SELECT security_stamp FROM users WHERE id = ?',
      [id],
    ))!;
    return {
      id,
      asEmployee: () => api.session.write({ userId: id, stamp }),
      asManager: () => api.session.write(manager),
    };
  }

  it('lists the families who owe up to the month, siblings together, largest first', async () => {
    const { api, group } = await centre();
    const guardian = { guardianName: 'أبو أحمد', guardianPhone: '01012345678' };
    const first = await addStudent(api, 'أحمد', guardian);
    const second = await addStudent(api, 'سارة', guardian);
    const landline = await addStudent(api, 'منى', { guardianPhone: '0223456789' });
    const own = await addStudent(api, 'ياسر', { phone: '01112345678' });
    const paid = await addStudent(api, 'علي', { guardianPhone: '01212345678' });
    await charge(api, first, group, '2026-11', 50000);
    await charge(api, first, group, '2026-12', 60000, 5000, 10000);
    await charge(api, first, group, '2027-01', 60000);
    await charge(api, second, group, '2026-12', 30000);
    await charge(api, landline, group, '2026-12', 40000);
    await charge(api, own, group, '2026-12', 20000);
    await charge(api, paid, group, '2026-12', 20000, 0, 20000);
    await api.post(`/api/students/${second}/archive`);

    expect(await rows(api)).toEqual([
      {
        whatsAppNumber: '201012345678',
        phone: '01012345678',
        guardianName: 'أبو أحمد',
        students: [
          {
            id: first,
            fullName: 'أحمد',
            isActive: true,
            remainingPiasters: 95000,
            reminded: false,
          },
          {
            id: second,
            fullName: 'سارة',
            isActive: false,
            remainingPiasters: 30000,
            reminded: false,
          },
        ],
        remainingPiasters: 125000,
        last: null,
      },
      expect.objectContaining({ whatsAppNumber: null, phone: '0223456789' }),
      expect.objectContaining({ whatsAppNumber: '201112345678', phone: '01112345678' }),
    ]);
    expect((await api.get(december)).body).toMatchObject({ month: '2026-12-01' });

    const november = await rows(api, '/api/reminders?month=2026-11');
    expect(november).toMatchObject([{ students: [{ id: first }], remainingPiasters: 50000 }]);

    for (const month of ['2027-01', '2019-12', '2026-13', '']) {
      const refused = await api.get(`/api/reminders?month=${month}`);
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ errors: { month: ['out_of_range'] } });
    }
  });

  it('writes one message for the family, records it, and takes it back within a minute', async () => {
    const { api, group } = await centre();
    const first = await addStudent(api, 'أحمد', { guardianPhone: '01012345678' });
    const second = await addStudent(api, 'سارة', {
      guardianName: 'أبو أحمد',
      guardianPhone: '01012345678',
    });
    await charge(api, first, group, '2026-12', 40000);
    await charge(api, second, group, '2026-11', 30000);
    await charge(api, second, group, '2026-12', 30000);

    const opened = await open(api, second);
    expect(opened.status).toBe(200);
    const body = opened.body as { phone: string; text: string; row: Row };
    expect(body.phone).toBe('201012345678');
    expect(body.text).toContain('السلام عليكم أبو أحمد');
    expect(body.text).toContain('أحمد وسارة مبلغ 1,000 ج.م عن نوفمبر وديسمبر 2026');
    expect(body.row.last).toMatchObject({
      byName: 'مدير السنتر',
      amountPiasters: 100000,
      undoSeconds: 60,
      createdAtUtc: '2026-12-24T10:00:00.000Z',
    });
    expect(body.row.students.every((s) => s.reminded)).toBe(true);
    expect(await rows(api)).toEqual([body.row]);
    expect((await rows(api, '/api/reminders?month=2026-11'))[0].last).toBeNull();
    // The log is the record: nothing is added to the audit trail.
    expect(
      await api.db.all("SELECT id FROM audit_entries WHERE action = 'payments.reminder_sent'"),
    ).toEqual([]);

    const id = body.row.last!.id;
    api.time.now = '2026-12-24T10:00:45.000Z';
    expect((await rows(api))[0].last?.undoSeconds).toBe(15);
    expect((await api.del(`/api/reminders/${id}`)).status).toBe(204);
    expect((await rows(api))[0].last).toBeNull();
    expect((await api.del(`/api/reminders/${id}`)).status).toBe(404);

    // Its number is not given to the next one, which a page left open would take for the old one.
    const again = (await open(api, first, id)).body as { row: Row };
    expect(again.row.last!.id).toBeGreaterThan(id);
    api.time.now = '2026-12-24T10:02:00.000Z';
    const late = await api.del(`/api/reminders/${again.row.last!.id}`);
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ errors: { reminder: ['undo_closed'] } });
    expect((await rows(api))[0].last?.undoSeconds).toBe(0);
  });

  it('refuses who cannot be reached, who owes nothing and who is not there', async () => {
    const { api, group } = await centre();
    const landline = await addStudent(api, 'منى', { guardianPhone: '0223456789' });
    const paid = await addStudent(api, 'علي', { guardianPhone: '01212345678' });
    await charge(api, landline, group, '2026-12', 40000);
    expect((await open(api, landline)).body).toMatchObject({ errors: { phone: ['no_mobile'] } });
    expect((await open(api, paid)).body).toMatchObject({ errors: { student: ['nothing_owed'] } });
    expect((await open(api, 9999)).status).toBe(404);

    // The student the page knew has paid meanwhile, but a sibling still owes.
    const sibling = await addStudent(api, 'نور', { guardianPhone: '01212345678' });
    await charge(api, sibling, group, '2026-12', 25000);
    expect((await open(api, paid)).body).toMatchObject({ row: { students: [{ id: sibling }] } });
  });

  it("counts a reminder from the student's page for that student only", async () => {
    const { api, group } = await centre();
    const first = await addStudent(api, 'أحمد', { guardianPhone: '01012345678' });
    const second = await addStudent(api, 'سارة', { guardianPhone: '01012345678' });
    await charge(api, first, group, '2026-12', 40000);
    await charge(api, second, group, '2026-12', 15000);

    expect((await api.post(`/api/students/${first}/payment-reminder`)).status).toBe(200);
    const reminded = async () => (await rows(api))[0].students.map((s) => s.reminded);
    expect((await rows(api))[0]).toMatchObject({
      remainingPiasters: 55000,
      last: { amountPiasters: 40000 },
    });
    expect(await reminded()).toEqual([true, false]);
    await api.post(`/api/students/${second}/payment-reminder`);
    expect(await reminded()).toEqual([true, true]);
  });

  it('does not remind a family twice for two people, and keeps who reminded', async () => {
    const { api, group } = await centre();
    const student = await addStudent(api, 'أحمد', { guardianPhone: '01012345678' });
    await charge(api, student, group, '2026-12', 40000);
    const { id, asEmployee, asManager } = await employee(api);

    asEmployee();
    const first = (await open(api, student)).body as { row: Row };
    asManager();
    const refused = await open(api, student);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ errors: { reminder: ['already_reminded'] } });
    const last = (await rows(api))[0].last!;
    expect(last).toMatchObject({ byName: 'سارة الموظفة', undoSeconds: 0 });
    expect((await api.del(`/api/reminders/${last.id}`)).body).toMatchObject({
      errors: { reminder: ['undo_closed'] },
    });
    // Having seen that reminder, reminding again is a choice.
    expect((await open(api, student, first.row.last!.id)).status).toBe(200);

    expect((await api.del(`/api/users/${id}`)).body).toMatchObject({
      errors: { id: ['has_records'] },
    });
  });

  it('is closed when billing is off', async () => {
    const { api } = await centre();
    await api.put('/api/features/billing', { enabled: false });
    expect((await api.get(december)).body).toMatchObject({ code: 'feature_disabled' });
    expect((await open(api, 1)).body).toMatchObject({ code: 'feature_disabled' });
  });
});
