import type { RequestContext } from './context';
import { CsvSheet } from './csv';
import { file, type ApiResponse } from './http';
import { optionalPhone, optionalText, requiredText } from './input';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router } from './router';
import { insertStudent, nameKey, StudentLimits } from './students';

/**
 * Adding students from a CSV file saved from Excel, as the server's StudentImportService: the
 * template, a preview that checks every row with the same rules as adding one student and flags
 * likely duplicates, then the import of the rows the manager chose, all of them or none.
 */

export const maxImportBytes = 1024 * 1024;
export const maxImportRows = 2000;

/** The template's headers, in order. Each column also accepts the other names listed. */
const columns: readonly (readonly [string, readonly string[]])[] = [
  ['fullName', ['الاسم', 'اسم الطالب']],
  ['grade', ['الصف', 'الصف الدراسي']],
  ['phone', ['موبايل الطالب', 'الموبايل', 'رقم الطالب']],
  ['guardianName', ['اسم ولي الأمر', 'ولي الأمر']],
  ['guardianPhone', ['موبايل ولي الأمر', 'رقم ولي الأمر']],
  ['notes', ['ملاحظات', 'ملاحظة']],
];
const requiredColumns = ['fullName', 'grade'];

// Reading the file.

/** The file's text, by its byte order mark, else UTF-8 if it is valid UTF-8, else Windows-1256. */
export function decodeCsv(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1256').decode(bytes);
  }
}

/** The separator the first line uses most: comma, semicolon or tab (comma on a tie). */
function separatorOf(text: string): string {
  let commas = 0;
  let semicolons = 0;
  let tabs = 0;
  let quoted = false;
  for (const c of text) {
    if (c === '"') {
      quoted = !quoted;
    } else if (!quoted && (c === '\r' || c === '\n')) {
      break;
    } else if (!quoted) {
      if (c === ',') commas++;
      else if (c === ';') semicolons++;
      else if (c === '\t') tabs++;
    }
  }
  if (tabs > commas && tabs >= semicolons) {
    return '\t';
  }
  return semicolons > commas ? ';' : ',';
}

/** The rows of the text, each a list of cells. A trailing empty line is not a row. */
export function parseCsv(text: string): string[][] {
  const separator = separatorOf(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
          continue;
        }
        quoted = false;
      } else {
        cell += c;
      }
      continue;
    }
    if (c === '"' && cell.length === 0) {
      quoted = true;
    } else if (c === separator) {
      row.push(cell);
      cell = '';
    } else if (c === '\r' || c === '\n') {
      row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
      if (c === '\r' && text[i + 1] === '\n') {
        i++;
      }
    } else {
      cell += c;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Trims a cell and undoes the apostrophe our exports put before =, +, - or @. */
function clean(cell: string): string | null {
  let text = cell.trim();
  if (text.length > 1 && text[0] === "'" && '=+-@'.includes(text[1])) {
    text = text.slice(1);
  }
  return text.length === 0 ? null : text;
}

/**
 * A phone as adding a student reads it, after undoing what Excel does to numbers: the ="0100…"
 * formula our exports write, and a leading zero dropped from an 11-digit mobile number.
 */
function phoneOf(text: string | null, field: string, errors: ValidationErrors): string | null {
  if (text !== null && text.startsWith('="') && text.endsWith('"') && text.length >= 3) {
    text = text.slice(2, -1);
  }
  const phone = optionalPhone(text, field, errors);
  return phone !== null && phone.length === 10 && phone[0] === '1' ? '0' + phone : phone;
}

async function tokenOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface ImportDuplicate {
  studentId: number | null;
  row: number | null;
  fullName: string;
  isActive: boolean;
  sameName: boolean;
  samePhone: boolean;
}

interface ImportRow {
  row: number;
  fullName: string;
  grade: string | null;
  gradeId: number | null;
  phone: string | null;
  guardianName: string | null;
  guardianPhone: string | null;
  notes: string | null;
  errors: Record<string, string[]>;
  duplicate: ImportDuplicate | null;
}

interface Read {
  token: string;
  rows: ImportRow[];
  unknownGrades: string[];
}

async function read(ctx: RequestContext, bytes: Uint8Array | null): Promise<Result<Read>> {
  if (!bytes || bytes.length === 0) {
    return Results.invalid('file', ErrorCodes.required);
  }
  if (bytes.length > maxImportBytes) {
    return Results.invalid('file', ErrorCodes.tooLarge);
  }
  const lines = parseCsv(decodeCsv(bytes));
  const header = lines[0];
  if (!header) {
    return Results.invalid('file', ErrorCodes.empty);
  }

  // Each field's column by its header, compared as names are (spaces, hamza and the like ignored).
  const at = new Map<string, number>();
  header.forEach((title, i) => {
    const key = nameKey(title);
    for (const [field, headers] of columns) {
      if (!at.has(field) && headers.some((h) => nameKey(h) === key)) {
        at.set(field, i);
      }
    }
  });
  const missing = new ValidationErrors();
  for (const field of requiredColumns.filter((f) => !at.has(f))) {
    missing.add(field, ErrorCodes.missingColumn);
  }
  if (missing.any) {
    return Results.invalidMany(missing);
  }

  // Excel row numbers of the rows that hold anything (blank lines are skipped, not counted).
  const data = lines
    .map((cells, index) => ({ row: index + 1, cells }))
    .slice(1)
    .filter((l) => l.cells.some((c) => c.trim().length > 0));
  if (data.length === 0) {
    return Results.invalid('file', ErrorCodes.empty);
  }
  if (data.length > maxImportRows) {
    return Results.invalid('rows', ErrorCodes.tooMany);
  }

  const gradesByName = new Map<string, { id: number; name: string; active: boolean }>();
  for (const g of await ctx.db.all<{ id: number; name: string; is_active: number }>(
    'SELECT id, name, is_active FROM grades ORDER BY is_active DESC, id',
  )) {
    const key = nameKey(g.name);
    if (!gradesByName.has(key)) {
      gradesByName.set(key, { id: g.id, name: g.name, active: g.is_active === 1 });
    }
  }
  const existingByPhone = new Map<
    string,
    { id: number; name: string; active: boolean; key: string }
  >();
  const existingByName = new Map<
    string,
    { id: number; name: string; active: boolean; phone: string | null }
  >();
  for (const s of await ctx.db.all<{
    id: number;
    full_name: string;
    phone: string | null;
    is_active: number;
  }>('SELECT id, full_name, phone, is_active FROM students ORDER BY is_active DESC, id')) {
    const key = nameKey(s.full_name);
    if (s.phone !== null && !existingByPhone.has(s.phone)) {
      existingByPhone.set(s.phone, { id: s.id, name: s.full_name, active: s.is_active === 1, key });
    }
    if (!existingByName.has(key)) {
      existingByName.set(key, {
        id: s.id,
        name: s.full_name,
        active: s.is_active === 1,
        phone: s.phone,
      });
    }
  }

  const fileByPhone = new Map<string, { row: number; name: string; key: string }>();
  const fileByName = new Map<string, { row: number; name: string; phone: string | null }>();
  const unknown: string[] = [];
  const unknownKeys = new Set<string>();
  const rows: ImportRow[] = [];

  for (const { row, cells } of data) {
    const cell = (field: string): string | null => {
      const index = at.get(field);
      return index !== undefined && index < cells.length ? clean(cells[index]) : null;
    };
    const errors = new ValidationErrors();
    const fullName = requiredText(cell('fullName'), StudentLimits.fullName, 'fullName', errors);
    const phoneText = cell('phone');
    const phone = phoneOf(phoneText, 'phone', errors);
    const guardianName = optionalText(
      cell('guardianName'),
      StudentLimits.guardianName,
      'guardianName',
      errors,
    );
    const guardianPhoneText = cell('guardianPhone');
    const guardianPhone = phoneOf(guardianPhoneText, 'guardianPhone', errors);
    const notes = optionalText(cell('notes'), StudentLimits.notes, 'notes', errors);

    let gradeText = requiredText(cell('grade'), Number.MAX_SAFE_INTEGER, 'grade', errors);
    let gradeId: number | null = null;
    if (gradeText.length > 0) {
      const gradeKey = nameKey(gradeText);
      const grade = gradesByName.get(gradeKey);
      if (!grade) {
        errors.add('grade', ErrorCodes.notFound);
        if (!unknownKeys.has(gradeKey)) {
          unknownKeys.add(gradeKey);
          unknown.push(gradeText);
        }
      } else if (!grade.active) {
        errors.add('grade', ErrorCodes.archived);
      } else {
        gradeId = grade.id;
        gradeText = grade.name;
      }
    }

    // The same checks as the "similar students" warning: the same own phone or the same name as
    // spelled loosely. A guardian's phone is shared by brothers and sisters.
    let duplicate: ImportDuplicate | null = null;
    const key = nameKey(fullName);
    const byPhone = phone !== null ? existingByPhone.get(phone) : undefined;
    const byName = key.length > 0 ? existingByName.get(key) : undefined;
    const earlierPhone = phone !== null ? fileByPhone.get(phone) : undefined;
    const earlierName = key.length > 0 ? fileByName.get(key) : undefined;
    if (byPhone) {
      duplicate = {
        studentId: byPhone.id,
        row: null,
        fullName: byPhone.name,
        isActive: byPhone.active,
        sameName: key.length > 0 && byPhone.key === key,
        samePhone: true,
      };
    } else if (byName) {
      duplicate = {
        studentId: byName.id,
        row: null,
        fullName: byName.name,
        isActive: byName.active,
        sameName: true,
        samePhone: phone !== null && byName.phone === phone,
      };
    } else if (earlierPhone) {
      duplicate = {
        studentId: null,
        row: earlierPhone.row,
        fullName: earlierPhone.name,
        isActive: true,
        sameName: key.length > 0 && earlierPhone.key === key,
        samePhone: true,
      };
    } else if (earlierName) {
      duplicate = {
        studentId: null,
        row: earlierName.row,
        fullName: earlierName.name,
        isActive: true,
        sameName: true,
        samePhone: phone !== null && earlierName.phone === phone,
      };
    }
    if (phone !== null && !fileByPhone.has(phone)) {
      fileByPhone.set(phone, { row, name: fullName, key });
    }
    if (key.length > 0 && !fileByName.has(key)) {
      fileByName.set(key, { row, name: fullName, phone });
    }

    rows.push({
      row,
      fullName,
      grade: gradeText.length > 0 ? gradeText : null,
      gradeId,
      phone: phone ?? (phoneText || null),
      guardianName,
      guardianPhone: guardianPhone ?? (guardianPhoneText || null),
      notes,
      errors: errors.toRecord(),
      duplicate,
    });
  }
  return Results.ok({ token: await tokenOf(bytes), rows, unknownGrades: unknown });
}

// The request: a multipart form with the file, and for the import its token and chosen rows.

interface Upload {
  bytes: Uint8Array | null;
  fileName: string | null;
  fields: Map<string, string>;
}

async function uploadOf(body: unknown): Promise<Upload> {
  const fields = new Map<string, string>();
  let part: unknown = body;
  if (body instanceof FormData) {
    part = body.get('file');
    body.forEach((value, key) => {
      if (typeof value === 'string') {
        fields.set(key, value);
      }
    });
  }
  if (part instanceof Blob) {
    const bytes = new Uint8Array(await part.slice(0, maxImportBytes + 1).arrayBuffer());
    const fileName = part instanceof File ? part.name : null;
    return { bytes, fileName, fields };
  }
  if (part instanceof Uint8Array) {
    return { bytes: part, fileName: null, fields };
  }
  return { bytes: null, fileName: null, fields };
}

async function preview(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const result = await read(ctx, (await uploadOf(body)).bytes);
  return result.status === 'ok' ? Results.ok({ ...result.value, room: null }) : result;
}

async function importRows(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const upload = await uploadOf(body);
  const numbers: number[] = [];
  for (const part of (upload.fields.get('rows') ?? '').split(',')) {
    const text = part.trim();
    if (text.length === 0) {
      continue;
    }
    if (!/^\d+$/.test(text)) {
      return Results.invalid('rows', ErrorCodes.outOfRange);
    }
    numbers.push(Number(text));
  }
  const result = await read(ctx, upload.bytes);
  if (result.status !== 'ok') {
    return result;
  }
  if (upload.fields.get('token') !== result.value.token) {
    return Results.invalid('file', ErrorCodes.changed);
  }
  const chosen = new Set(numbers);
  if (chosen.size === 0) {
    return Results.invalid('rows', ErrorCodes.required);
  }
  const selected = result.value.rows.filter((r) => chosen.has(r.row));
  if (selected.length !== chosen.size) {
    return Results.invalid('rows', ErrorCodes.notFound);
  }
  if (selected.some((r) => Object.keys(r.errors).length > 0)) {
    return Results.invalid('rows', ErrorCodes.hasErrors);
  }

  const joinedOn = ctx.clock.today();
  for (const r of selected) {
    const id = await insertStudent(
      ctx,
      {
        fullName: r.fullName,
        phone: r.phone,
        gradeId: r.gradeId!,
        guardianName: r.guardianName,
        guardianPhone: r.guardianPhone,
        guardianRelation: null,
        school: null,
        notes: r.notes,
      },
      joinedOn,
    );
    // Each student is recorded as when added one at a time, and the import once with its size.
    await ctx.audit('students.student_created', 'student', id, {
      name: r.fullName,
      grade: r.grade,
      joinedOn,
    });
  }
  const name = upload.fileName ? upload.fileName.split(/[\\/]/).pop()! : null;
  await ctx.audit('students.students_imported', 'import', null, {
    count: selected.length,
    file: name,
  });
  return Results.ok({ imported: selected.length });
}

/** An empty sheet with the headers, UTF-8 with a BOM so Excel reads the Arabic. */
function template(): ApiResponse {
  const response = file(
    new CsvSheet(...columns.map(([, h]) => h[0])).toBlob(),
    'students-template.csv',
  );
  return { ...response, headers: { ...response.headers, 'Cache-Control': 'no-store' } };
}

export function studentImportRoutes(router: Router): void {
  const manager = { roles: Roles.manager };
  router.get('/api/students/import/template', manager, async () => template());
  router.post('/api/students/import/preview', manager, async (ctx, _p, req) =>
    fromResult(await preview(ctx, req.body)),
  );
  router.post('/api/students/import', manager, async (ctx, _p, req) =>
    fromResult(await importRows(ctx, req.body)),
  );
}
