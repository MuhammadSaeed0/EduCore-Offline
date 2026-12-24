import { backendHarness } from '../testing/backend-harness';
import { addStudent } from '../testing/fixtures';
import { detailsText } from './audit';

describe('local API: the audit trail', () => {
  it('lists the trail newest first, filtered by area, and exports it', async () => {
    const api = await backendHarness();
    await api.setUp();
    await addStudent(api, 'علي');
    await api.post('/api/expenses', { category: 1, amountPiasters: 1000, description: 'إيجار' });

    const all = await api.get('/api/audit');
    const body = all.body as { items: { action: string; actorName: string }[]; total: number };
    expect(body).toMatchObject({ page: 1, pageSize: 50 });
    expect(body.items[0]).toMatchObject({ action: 'expenses.created', byPlatform: false });
    expect(body.items.map((i) => i.action)).toContain('students.student_created');

    expect((await api.get('/api/audit?area=expenses')).body).toMatchObject({
      total: 1,
      items: [{ action: 'expenses.created', entityRef: '1' }],
    });
    expect((await api.get('/api/audit?area=nope')).body).toMatchObject({
      errors: { area: ['out_of_range'] },
    });

    const exported = await api.post('/api/audit/export?area=expenses', null);
    expect(exported.status).toBe(200);
    const text = await (exported.body as Blob).text();
    expect(text).toContain('تسجيل مصروف');
    expect(text.split('\r\n')[0]).toBe(
      'التاريخ والوقت,بواسطة,من إدارة المنصة,العملية,الرقم,التفاصيل',
    );
    const last = (await api.get('/api/audit')).body as {
      items: { action: string; details: string }[];
    };
    expect(last.items[0].action).toBe('settings.list_exported');
    expect(JSON.parse(last.items[0].details)).toEqual({
      list: 'audit',
      filters: { area: 'expenses' },
      rows: 1,
    });
  });

  it('is shut without the permission or with the feature off', async () => {
    const api = await backendHarness();
    await api.setUp();
    const { lastId } = await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at)
       VALUES ('موظف','e@x.test','E@X.TEST','Employee','x',1,'s','2026-12-24')`,
    );
    const managerId = api.session.read()!.userId;
    const managerStamp = api.session.read()!.stamp;
    api.session.write({ userId: lastId, stamp: 's' });
    expect((await api.get('/api/audit')).body).toMatchObject({
      code: 'permission_denied',
      permission: 'audit_log',
    });
    api.session.write({ userId: managerId, stamp: managerStamp });
    await api.put('/api/features/audit_log', { enabled: false });
    expect((await api.get('/api/audit')).body).toMatchObject({ code: 'feature_disabled' });
  });

  it('words details as key: value pairs', () => {
    expect(detailsText(null)).toBe('');
    expect(detailsText('{"fullName":"علي","active":true,"tags":["a","b"],"skip":null}')).toBe(
      'fullName: علي، active: نعم، tags: a / b',
    );
    expect(detailsText('not json')).toBe('not json');
  });
});
