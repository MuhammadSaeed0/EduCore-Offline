import { backendHarness } from '../testing/backend-harness';

describe('local API: grades, subjects and teachers', () => {
  it('gives a new centre the default grades and subjects', async () => {
    const api = await backendHarness();
    await api.setUp();

    const grades = (await api.get('/api/grades')).body as { name: string; sortOrder: number }[];
    expect(grades).toHaveLength(12);
    expect(grades[0]).toMatchObject({ name: 'الصف الأول الابتدائي', sortOrder: 10 });
    expect(((await api.get('/api/subjects')).body as unknown[]).length).toBe(13);
  });

  it('adds, renames, archives and restores a grade; refuses a duplicate name', async () => {
    const api = await backendHarness();
    await api.setUp();

    const added = await api.post('/api/grades', { name: '  KG   1 ', sortOrder: 1 });
    expect(added.status).toBe(201);
    const grade = added.body as { id: number; name: string };
    expect(grade.name).toBe('KG 1');

    const duplicate = await api.post('/api/grades', { name: 'kg 1', sortOrder: 2 });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({ errors: { name: ['duplicate'] } });

    const bad = await api.put(`/api/grades/${grade.id}`, { name: '', sortOrder: -1 });
    expect(bad.body).toMatchObject({ errors: { name: ['required'], sortOrder: ['out_of_range'] } });

    expect(
      (await api.put(`/api/grades/${grade.id}`, { name: 'KG 2', sortOrder: 1 })).body,
    ).toMatchObject({
      name: 'KG 2',
    });
    expect((await api.post(`/api/grades/${grade.id}/archive`)).body).toMatchObject({
      isActive: false,
    });
    expect(((await api.get('/api/grades')).body as unknown[]).length).toBe(12);
    expect(((await api.get('/api/grades?includeArchived=true')).body as unknown[]).length).toBe(13);
    expect((await api.post(`/api/grades/${grade.id}/restore`)).body).toMatchObject({
      isActive: true,
    });
    expect((await api.post('/api/grades/999/archive')).status).toBe(404);
  });

  it('keeps subjects unique by name', async () => {
    const api = await backendHarness();
    await api.setUp();

    const added = await api.post('/api/subjects', { name: 'البرمجة' });
    expect(added.status).toBe(201);
    expect((await api.post('/api/subjects', { name: 'البرمجة' })).status).toBe(409);
  });

  it('adds a teacher with a tidy phone and archives them', async () => {
    const api = await backendHarness();
    await api.setUp();

    const added = await api.post('/api/teachers', {
      fullName: 'أ. محمد علي',
      phone: '+20 100 123 4567',
      notes: '',
    });
    expect(added.status).toBe(201);
    const teacher = added.body as { id: number };
    expect(added.body).toMatchObject({ phone: '01001234567', notes: null, isActive: true });

    const bad = await api.post('/api/teachers', { fullName: ' ', phone: '12' });
    expect(bad.body).toMatchObject({
      errors: { fullName: ['required'], phone: ['invalid_phone'] },
    });

    expect((await api.get(`/api/teachers/${teacher.id}`)).body).toMatchObject({
      fullName: 'أ. محمد علي',
    });
    expect((await api.post(`/api/teachers/${teacher.id}/archive`)).body).toMatchObject({
      isActive: false,
    });
    expect((await api.get('/api/teachers')).body).toEqual([]);
    expect(((await api.get('/api/teachers?includeArchived=true')).body as unknown[]).length).toBe(
      1,
    );
  });
});
