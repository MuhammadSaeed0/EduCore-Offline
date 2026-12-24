import { backendHarness } from '../testing/backend-harness';
import { addTeacher } from '../testing/fixtures';

type Api = Awaited<ReturnType<typeof backendHarness>>;

async function signInAs(api: Api, userId: number): Promise<void> {
  const row = await api.db.get<{ security_stamp: string }>(
    'SELECT security_stamp FROM users WHERE id = ?',
    [userId],
  );
  api.session.write({ userId, stamp: row!.security_stamp });
}

const idOf = (response: { body: unknown }) => (response.body as { id: number }).id;

describe('local API: staff accounts, managers and job titles', () => {
  it('lets the owner add managers and employees, and an ordinary manager only employees', async () => {
    const api = await backendHarness();
    await api.setUp();
    const ownerId = api.session.read()!.userId;

    const list = await api.get('/api/users');
    expect(list.body).toEqual([
      expect.objectContaining({ id: ownerId, role: 'Manager', level: 'owner', titleId: null }),
    ]);

    expect((await api.post('/api/users', { fullName: ' ', role: 'Boss' })).body).toMatchObject({
      errors: { fullName: ['required'], role: ['out_of_range'], password: ['required'] },
    });
    expect(
      (
        await api.post('/api/users', {
          fullName: 'سارة',
          role: 'Employee',
          password: 'short',
        })
      ).body,
    ).toMatchObject({ errors: { email: ['required'], password: ['weak_password'] } });

    const employee = await api.post('/api/users', {
      fullName: 'سارة',
      email: 'sara@x.test',
      role: 'Employee',
      password: 'pass1234',
    });
    expect(employee.status).toBe(201);
    expect(employee.body).toMatchObject({
      role: 'Employee',
      level: null,
      permissions: ['payments', 'attendance', 'exams', 'students'],
    });
    expect(
      (
        await api.post('/api/users', {
          fullName: 'سارة 2',
          email: 'SARA@x.test',
          role: 'Employee',
          password: 'pass1234',
        })
      ).body,
    ).toMatchObject({ errors: { email: ['duplicate'] } });

    const manager = await api.post('/api/users', {
      fullName: 'محمود',
      phone: '01012345678',
      role: 'Manager',
      password: 'pass1234',
    });
    expect(manager.body).toMatchObject({ role: 'Manager', level: 'manager' });
    const managerId = idOf(manager);

    // An ordinary manager runs the employees but not the managers.
    await signInAs(api, managerId);
    expect(
      (
        await api.post('/api/users', {
          fullName: 'مدير آخر',
          email: 'm2@x.test',
          role: 'Manager',
          password: 'pass1234',
        })
      ).body,
    ).toMatchObject({ errors: { role: ['not_master'] } });
    expect((await api.put(`/api/users/${ownerId}/active`, { active: false })).body).toMatchObject({
      errors: { id: ['is_owner'] },
    });
    expect((await api.put(`/api/users/${managerId}/active`, { active: false })).body).toMatchObject(
      { errors: { id: ['self'] } },
    );
    expect(
      (await api.put(`/api/users/${idOf(employee)}/permissions`, { permissions: ['payments'] }))
        .body,
    ).toMatchObject({ permissions: ['payments'] });

    // Only the owner makes a master; a master then runs other managers but not the owner.
    expect((await api.put(`/api/users/${ownerId}/master`, { master: true })).body).toMatchObject({
      errors: { id: ['is_owner'] },
    });
    await signInAs(api, ownerId);
    expect(
      (await api.put(`/api/users/${idOf(employee)}/master`, { master: true })).body,
    ).toMatchObject({ errors: { id: ['is_employee'] } });
    expect((await api.put(`/api/users/${managerId}/master`, { master: true })).body).toMatchObject({
      level: 'master',
    });
    await signInAs(api, managerId);
    const second = await api.post('/api/users', {
      fullName: 'مدير ثان',
      email: 'm2@x.test',
      role: 'Manager',
      password: 'pass1234',
    });
    expect(second.body).toMatchObject({ level: 'manager' });
    expect(
      (await api.put(`/api/users/${idOf(second)}/role`, { role: 'Employee' })).body,
    ).toMatchObject({ role: 'Employee', level: null, titleId: null });
    expect((await api.put(`/api/users/${ownerId}/master`, { master: false })).body).toMatchObject({
      errors: { id: ['is_owner'] },
    });
    expect(
      (await api.put(`/api/users/${idOf(second)}/master`, { master: true })).body,
    ).toMatchObject({ errors: { id: ['not_owner'] } });

    // Another master cannot change a master; only the owner can.
    await signInAs(api, ownerId);
    const third = await api.post('/api/users', {
      fullName: 'مدير ثالث',
      email: 'm3@x.test',
      role: 'Manager',
      password: 'pass1234',
    });
    await api.put(`/api/users/${idOf(third)}/master`, { master: true });
    await signInAs(api, managerId);
    expect(
      (await api.put(`/api/users/${idOf(third)}/active`, { active: false })).body,
    ).toMatchObject({ errors: { id: ['not_owner'] } });

    // Employees cannot reach the staff pages at all.
    await signInAs(api, idOf(employee));
    expect((await api.get('/api/users')).status).toBe(403);
  });

  it('changes and removes accounts, keeping those that money rows name', async () => {
    const api = await backendHarness();
    await api.setUp();
    const ownerId = api.session.read()!.userId;
    const employee = await api.post('/api/users', {
      fullName: 'سارة',
      email: 'sara@x.test',
      role: 'Employee',
      password: 'pass1234',
    });
    const id = idOf(employee);

    expect(
      (await api.put(`/api/users/${id}`, { fullName: 'سارة علي', email: 'sara@x.test' })).body,
    ).toMatchObject({ fullName: 'سارة علي' });
    const stampBefore = (await api.db.get<{ s: string }>(
      'SELECT security_stamp AS s FROM users WHERE id = ?',
      [id],
    ))!.s;
    expect((await api.put(`/api/users/${id}/active`, {})).body).toMatchObject({
      errors: { active: ['required'] },
    });
    expect((await api.put(`/api/users/${id}/active`, { active: false })).body).toMatchObject({
      isActive: false,
    });
    expect((await api.put(`/api/users/${id}/password`, { password: 'abc' })).body).toMatchObject({
      errors: { password: ['weak_password'] },
    });
    expect((await api.put(`/api/users/${id}/password`, { password: 'newpass99' })).status).toBe(
      200,
    );
    const stampAfter = (await api.db.get<{ s: string }>(
      'SELECT security_stamp AS s FROM users WHERE id = ?',
      [id],
    ))!.s;
    expect(stampAfter).not.toBe(stampBefore);
    expect(
      (await api.put(`/api/users/${id}/permissions`, { permissions: ['nope'] })).body,
    ).toMatchObject({ errors: { permissions: ['out_of_range'] } });
    expect((await api.put(`/api/users/${ownerId}/role`, { role: 'Employee' })).body).toMatchObject({
      errors: { id: ['self'] },
    });

    await api.db.run(
      `INSERT INTO expenses (number, category, amount_piasters, spent_on, description,
         recorded_by_user_id, recorded_by_name, created_at)
       VALUES (1, 1, 100, '2026-12-01', 'x', ?, 'سارة', '2026-12-01')`,
      [id],
    );
    expect((await api.del(`/api/users/${id}`)).body).toMatchObject({
      errors: { id: ['has_records'] },
    });
    await api.db.run('DELETE FROM expenses');
    expect((await api.del(`/api/users/${id}`)).body).toMatchObject({ id, fullName: 'سارة علي' });
    expect((await api.del(`/api/users/${id}`)).status).toBe(404);

    const actions = await api.db.all<{ action: string }>(
      "SELECT action FROM audit_entries WHERE action LIKE 'settings.staff_%' ORDER BY id",
    );
    expect(actions.map((a) => a.action)).toEqual([
      'settings.staff_added',
      'settings.staff_updated',
      'settings.staff_deactivated',
      'settings.staff_password_set',
      'settings.staff_removed',
    ]);
  });

  it('runs job titles and carries their permissions to members', async () => {
    const api = await backendHarness();
    await api.setUp();

    expect((await api.post('/api/staff-titles', { name: ' ' })).body).toMatchObject({
      errors: { name: ['required'], permissions: ['required'] },
    });
    const cashier = await api.post('/api/staff-titles', {
      name: 'محاسب',
      permissions: ['payments', 'void_receipts'],
    });
    expect(cashier.status).toBe(201);
    const titleId = idOf(cashier);
    expect(
      (await api.post('/api/staff-titles', { name: 'محاسب', permissions: [] })).body,
    ).toMatchObject({ errors: { name: ['duplicate'] } });
    expect(
      (
        await api.post('/api/users', {
          fullName: 'سارة',
          email: 'sara@x.test',
          role: 'Employee',
          password: 'pass1234',
          titleId: 999,
        })
      ).body,
    ).toMatchObject({ errors: { titleId: ['not_found'] } });
    const member = await api.post('/api/users', {
      fullName: 'سارة',
      email: 'sara@x.test',
      role: 'Employee',
      password: 'pass1234',
      titleId,
    });
    expect(member.body).toMatchObject({
      titleId,
      titleName: 'محاسب',
      permissions: ['payments', 'void_receipts'],
    });
    const other = await api.post('/api/users', {
      fullName: 'علي',
      email: 'ali@x.test',
      role: 'Employee',
      password: 'pass1234',
    });
    expect((await api.put(`/api/users/${idOf(other)}/title`, { titleId })).body).toMatchObject({
      titleName: 'محاسب',
      permissions: ['payments', 'void_receipts'],
    });

    expect(
      (
        await api.put(`/api/staff-titles/${titleId}`, {
          name: 'محاسب',
          permissions: ['payments', 'finance_reports'],
        })
      ).body,
    ).toMatchObject({ members: 2, permissions: ['payments', 'finance_reports'] });
    expect((await api.get(`/api/users`)).body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: idOf(member), permissions: ['payments', 'finance_reports'] }),
      ]),
    );

    // Own permissions take the title off.
    expect(
      (await api.put(`/api/users/${idOf(other)}/permissions`, { permissions: ['students'] })).body,
    ).toMatchObject({ titleId: null, permissions: ['students'] });
    expect((await api.get('/api/staff-titles')).body).toEqual([
      { id: titleId, name: 'محاسب', permissions: ['payments', 'finance_reports'], members: 1 },
    ]);

    // Deleting the title keeps its permissions on its members.
    expect((await api.del(`/api/staff-titles/${titleId}`)).status).toBe(200);
    expect((await api.get('/api/users')).body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: idOf(member),
          titleId: null,
          permissions: ['payments', 'finance_reports'],
        }),
      ]),
    );
    expect((await api.del(`/api/staff-titles/${titleId}`)).status).toBe(404);
  });

  it('gives a teacher their own account', async () => {
    const api = await backendHarness();
    await api.setUp();
    const teacherId = await addTeacher(api);

    expect((await api.get(`/api/teachers/${teacherId}/account`)).body).toEqual({
      teacherId,
      exists: false,
      email: null,
      phone: null,
      isActive: false,
      showStudentPhones: false,
    });
    expect(
      (await api.put(`/api/teachers/${teacherId}/account/password`, { password: 'pass1234' }))
        .status,
    ).toBe(404);
    expect((await api.post(`/api/teachers/${teacherId}/account`, {})).body).toMatchObject({
      errors: { password: ['required'] },
    });
    const created = await api.post(`/api/teachers/${teacherId}/account`, {
      email: 'sami@x.test',
      password: 'pass1234',
      showStudentPhones: true,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      exists: true,
      email: 'sami@x.test',
      isActive: true,
      showStudentPhones: true,
    });
    expect(
      (
        await api.post(`/api/teachers/${teacherId}/account`, {
          email: 'b@x.test',
          password: 'pass1234',
        })
      ).body,
    ).toMatchObject({ errors: { id: ['duplicate'] } });

    // Teachers' accounts stay out of the staff list.
    expect((await api.get('/api/users')).body).toHaveLength(1);

    expect(
      (await api.put(`/api/teachers/${teacherId}/account/phones`, { showStudentPhones: false }))
        .body,
    ).toMatchObject({ showStudentPhones: false });
    expect(
      (await api.put(`/api/teachers/${teacherId}/account/active`, { active: false })).body,
    ).toMatchObject({ isActive: false });
    await api.db.run('UPDATE teachers SET is_active = 0 WHERE id = ?', [teacherId]);
    expect(
      (await api.put(`/api/teachers/${teacherId}/account/active`, { active: true })).body,
    ).toMatchObject({ errors: { id: ['archived'] } });

    expect((await api.del(`/api/teachers/${teacherId}/account`)).body).toMatchObject({
      exists: false,
    });
    expect((await api.del(`/api/teachers/${teacherId}/account`)).status).toBe(404);
  });
});
