import type { ApiResponse } from '../api/http';
import type { BackendHarness } from './backend-harness';

function created(response: ApiResponse): void {
  if (response.status !== 201) {
    throw new Error(`Expected 201, got ${response.status}: ${JSON.stringify(response.body)}`);
  }
}

/** Quick records for backend specs, made through the API as the pages make them. */
export async function firstGradeAndSubject(
  api: BackendHarness,
): Promise<{ gradeId: number; subjectId: number }> {
  const grades = (await api.get('/api/grades')).body as { id: number }[];
  const subjects = (await api.get('/api/subjects')).body as { id: number }[];
  return { gradeId: grades[0].id, subjectId: subjects[0].id };
}

export async function addTeacher(api: BackendHarness, fullName = 'أ. سامي'): Promise<number> {
  const response = await api.post('/api/teachers', { fullName });
  created(response);
  return (response.body as { id: number }).id;
}

export async function addGroup(
  api: BackendHarness,
  options: { name?: string; fee?: number; teacherId?: number; schedules?: unknown[] } = {},
): Promise<number> {
  const { gradeId, subjectId } = await firstGradeAndSubject(api);
  const teacherId = options.teacherId ?? (await addTeacher(api));
  const response = await api.post('/api/groups', {
    name: options.name ?? 'رياضيات أولى',
    subjectId,
    gradeId,
    teacherId,
    monthlyFeePiasters: options.fee ?? 20000,
    schedules: options.schedules ?? [{ day: 6, startTime: '16:00', endTime: '18:00' }],
  });
  created(response);
  return (response.body as { id: number }).id;
}

export async function addStudent(
  api: BackendHarness,
  fullName = 'أحمد محمد',
  extra: Record<string, unknown> = {},
): Promise<number> {
  const { gradeId } = await firstGradeAndSubject(api);
  const response = await api.post('/api/students', { fullName, gradeId, ...extra });
  created(response);
  return (response.body as { id: number }).id;
}

export async function enrollIn(
  api: BackendHarness,
  groupId: number,
  studentId: number,
  enrolledOn: string | null = null,
): Promise<number> {
  const response = await api.post(`/api/groups/${groupId}/enrollments`, { studentId, enrolledOn });
  created(response);
  return (response.body as { id: number }).id;
}
