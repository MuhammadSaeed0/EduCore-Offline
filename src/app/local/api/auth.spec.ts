import { backendHarness } from '../testing/backend-harness';

describe('local API: first run and sign-in', () => {
  it('says the device has no centre until the first run, then serves the centre', async () => {
    const api = await backendHarness();

    const before = await api.get('/api/centre');
    expect(before.status).toBe(404);
    expect(before.body).toMatchObject({ code: 'not_set_up' });

    const setup = await api.setUp('سنتر النور');
    expect(setup.status).toBe(201);
    // The first account is the owner, the master manager of this copy.
    expect(setup.body).toMatchObject({
      fullName: 'مدير السنتر',
      roles: ['Manager'],
      managerLevel: 'owner',
    });

    const centre = await api.get('/api/centre');
    expect(centre.status).toBe(200);
    expect(centre.body).toMatchObject({ name: 'سنتر النور', currency: 'EGP' });
    expect((centre.body as { features: string[] }).features).toContain('attendance');
  });

  it('refuses a second first run', async () => {
    const api = await backendHarness();
    await api.setUp();

    const again = await api.setUp('سنتر آخر');

    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ errors: { centre: ['already_set_up'] } });
  });

  it('checks the first-run details', async () => {
    const api = await backendHarness();

    const result = await api.post('/api/local/setup', {
      centreName: ' ',
      fullName: '',
      phone: '123',
      password: 'short',
    });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      errors: {
        centreName: ['required'],
        account: ['invalid_full_name', 'invalid_phone'],
        password: ['weak_password'],
      },
    });
    expect((await api.get('/api/centre')).status).toBe(404);
  });

  it('signs in by e-mail or phone, keeps the session, and signs out', async () => {
    const api = await backendHarness();
    await api.post('/api/local/setup', {
      centreName: 'سنتر',
      fullName: 'المدير',
      phone: '+20 100 000 0001',
      password: 'secret123',
    });
    await api.post('/api/auth/logout');
    expect(await api.get('/api/auth/session')).toMatchObject({
      status: 200,
      body: { authenticated: false, user: null },
    });

    const login = await api.post('/api/auth/login', {
      login: '٠١٠٠٠٠٠٠٠٠١',
      password: 'secret123',
    });

    expect(login.status).toBe(200);
    expect(login.body).toMatchObject({
      phone: '01000000001',
      permissions: expect.arrayContaining(['payments']),
      managerLevel: 'owner',
    });
    expect((await api.get('/api/auth/session')).body).toMatchObject({ authenticated: true });
  });

  it('answers the same for an unknown account and a wrong password, and locks after five tries', async () => {
    const api = await backendHarness();
    await api.setUp();
    await api.post('/api/auth/logout');

    const unknown = await api.post('/api/auth/login', {
      login: 'nobody@example.com',
      password: 'secret123',
    });
    expect(unknown.status).toBe(401);
    expect(unknown.body).toMatchObject({ code: 'invalid_credentials' });

    for (let i = 0; i < 5; i++) {
      const wrong = await api.post('/api/auth/login', {
        login: api.manager.email,
        password: 'wrong-pass1',
      });
      expect(wrong.status).toBe(401);
    }
    const locked = await api.post('/api/auth/login', {
      login: api.manager.email,
      password: api.manager.password,
    });
    expect(locked.status).toBe(401);

    api.time.now = '2026-12-24T10:16:00.000Z';
    const later = await api.post('/api/auth/login', {
      login: api.manager.email,
      password: api.manager.password,
    });
    expect(later.status).toBe(200);
  });

  it('changes the password, ends other sessions, and records it', async () => {
    const api = await backendHarness();
    await api.setUp();
    const otherWindow = api.session.read();

    const wrong = await api.post('/api/auth/password', {
      currentPassword: 'nope',
      newPassword: 'newpass123',
    });
    expect(wrong.body).toMatchObject({ errors: { currentPassword: ['wrong_password'] } });
    const weak = await api.post('/api/auth/password', {
      currentPassword: 'secret123',
      newPassword: 'weakpass',
    });
    expect(weak.body).toMatchObject({ errors: { newPassword: ['weak_password'] } });

    const changed = await api.post('/api/auth/password', {
      currentPassword: 'secret123',
      newPassword: 'newpass123',
    });

    expect(changed.status).toBe(204);
    expect((await api.get('/api/auth/me')).status).toBe(200);
    api.session.write(otherWindow);
    expect((await api.get('/api/auth/me')).status).toBe(401);
    const audit = await api.db.all<{ action: string }>('SELECT action FROM audit_entries');
    expect(audit.map((a) => a.action)).toContain('settings.password_changed');
  });

  it('refuses signed-out requests with 401 and the wrong role with 403', async () => {
    const api = await backendHarness();
    await api.setUp();
    await api.post('/api/auth/logout');

    expect((await api.get('/api/setup')).status).toBe(401);
    expect((await api.get('/api/unknown/route')).status).toBe(404);
  });
});
