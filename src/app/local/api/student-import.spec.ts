import { backendHarness } from '../testing/backend-harness';
import { addStudent } from '../testing/fixtures';
import { decodeCsv, parseCsv } from './student-import';

interface Preview {
  token: string;
  rows: {
    row: number;
    fullName: string;
    grade: string | null;
    gradeId: number | null;
    phone: string | null;
    errors: Record<string, string[]>;
    duplicate: { studentId: number | null; row: number | null; sameName: boolean } | null;
  }[];
  unknownGrades: string[];
  room: number | null;
}

function form(text: string, fields: Record<string, string> = {}): FormData {
  const data = new FormData();
  const bytes = new TextEncoder().encode('\uFEFF' + text);
  data.append('file', new File([bytes], 'طلاب.csv', { type: 'text/csv' }));
  for (const [key, value] of Object.entries(fields)) {
    data.append(key, value);
  }
  return data;
}

const sheet = [
  'الاسم,الصف,موبايل الطالب,ولي الأمر,موبايل ولي الأمر,ملاحظات',
  'علي حسن,الصف الأول الابتدائي,1012345678,حسن,="01099999999",',
  ',,,,,',
  'منى سعيد,الصف التاسع,0102,,,',
  'احمد محمد,الصف الاول الابتدائي,,,,جديد',
  'علي  حسن,الصف الأول الابتدائي,01011111111,,,',
].join('\r\n');

describe('local API: importing students from a CSV file', () => {
  it('previews every row with its errors and likely duplicates, then imports the chosen ones', async () => {
    const api = await backendHarness();
    await api.setUp();
    const ahmed = await addStudent(api, 'أحمد محمد');

    const response = await api.post('/api/students/import/preview', form(sheet));
    expect(response.status).toBe(200);
    const preview = response.body as Preview;
    expect(preview.room).toBeNull();
    expect(preview.unknownGrades).toEqual(['الصف التاسع']);
    expect(preview.rows.map((r) => r.row)).toEqual([2, 4, 5, 6]);
    expect(preview.rows[0]).toMatchObject({
      fullName: 'علي حسن',
      grade: 'الصف الأول الابتدائي',
      phone: '01012345678',
      errors: {},
      duplicate: null,
    });
    expect(preview.rows[1].errors).toEqual({ phone: ['invalid_phone'], grade: ['not_found'] });
    expect(preview.rows[1].phone).toBe('0102');
    // Spelled loosely, the name matches a student already in the centre…
    expect(preview.rows[2]).toMatchObject({
      grade: 'الصف الأول الابتدائي',
      duplicate: { studentId: ahmed, row: null, sameName: true },
    });
    // …or an earlier row of the file.
    expect(preview.rows[3].duplicate).toMatchObject({ studentId: null, row: 2, sameName: true });

    const take = (fields: Record<string, string>) =>
      api.post('/api/students/import', form(sheet, fields));
    expect((await take({ token: 'x', rows: '2' })).body).toMatchObject({
      errors: { file: ['changed'] },
    });
    expect((await take({ token: preview.token, rows: '' })).body).toMatchObject({
      errors: { rows: ['required'] },
    });
    expect((await take({ token: preview.token, rows: '2,a' })).body).toMatchObject({
      errors: { rows: ['out_of_range'] },
    });
    expect((await take({ token: preview.token, rows: '2,3' })).body).toMatchObject({
      errors: { rows: ['not_found'] },
    });
    expect((await take({ token: preview.token, rows: '2,4' })).body).toMatchObject({
      errors: { rows: ['has_errors'] },
    });
    const done = await take({ token: preview.token, rows: '2, 5' });
    expect(done.body).toEqual({ imported: 2 });

    const list = (await api.get('/api/students?search=علي')).body as {
      items: { fullName: string; phone: string | null }[];
    };
    expect(list.items).toEqual([
      expect.objectContaining({ fullName: 'علي حسن', phone: '01012345678' }),
    ]);
    const actions = await api.db.all<{ action: string; details: string }>(
      "SELECT action, details FROM audit_entries WHERE action LIKE 'students.%' ORDER BY id",
    );
    expect(actions.map((a) => a.action)).toEqual([
      'students.student_created',
      'students.student_created',
      'students.student_created',
      'students.students_imported',
    ]);
    expect(JSON.parse(actions[3].details)).toEqual({ count: 2, file: 'طلاب.csv' });
  });

  it('refuses files it cannot use, and serves the template', async () => {
    const api = await backendHarness();
    await api.setUp();
    const preview = (text: string) => api.post('/api/students/import/preview', form(text));

    expect((await api.post('/api/students/import/preview', new FormData())).body).toMatchObject({
      errors: { file: ['required'] },
    });
    expect((await preview('الاسم,الموبايل\r\nعلي,0101')).body).toMatchObject({
      errors: { grade: ['missing_column'] },
    });
    expect((await preview('الاسم,الصف\r\n,\r\n')).body).toMatchObject({
      errors: { file: ['empty'] },
    });

    const template = await api.get('/api/students/import/template');
    expect(template.headers?.['Cache-Control']).toBe('no-store');
    const bytes = new Uint8Array(await (template.body as Blob).arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(decodeCsv(bytes)).toBe(
      'الاسم,الصف,موبايل الطالب,اسم ولي الأمر,موبايل ولي الأمر,ملاحظات\r\n',
    );

    // An employee cannot import.
    const { lastId } = await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at)
       VALUES ('موظف','e@x.test','E@X.TEST','Employee','x',32,'s','2026-12-24')`,
    );
    api.session.write({ userId: lastId, stamp: 's' });
    expect((await preview('الاسم,الصف\r\nعلي,الصف الأول الابتدائي')).status).toBe(403);
  });

  it('reads the separators, quotes and encodings Excel writes', () => {
    expect(parseCsv('a;b;c\n1;"x;y";3\n')).toEqual([
      ['a', 'b', 'c'],
      ['1', 'x;y', '3'],
    ]);
    expect(parseCsv('a\tb\r\n"say ""hi""\nthere"\t2')).toEqual([
      ['a', 'b'],
      ['say "hi"\nthere', '2'],
    ]);
    const utf16 = new Uint8Array([
      0xff,
      0xfe,
      ...new Uint8Array(new Uint16Array([0x0639, 0x0644, 0x064a]).buffer),
    ]);
    expect(decodeCsv(utf16)).toBe('علي');
    // "علي" in Windows-1256.
    expect(decodeCsv(new Uint8Array([0xda, 0xe1, 0xed]))).toBe('علي');
  });
});
