import { auditActionName } from '../../shared/audit';
import type { RequestContext } from './context';
import { Csv, CsvSheet, csvDownload, maxExportRows, tooManyRows } from './csv';
import { FeatureKeys } from './features';
import { ApiResponse, invalid } from './http';
import { queryInt } from './input';
import { StaffRights } from './permissions';
import { ErrorCodes } from './result';
import { Roles, Router } from './router';

/**
 * The centre's audit trail, as the server's AuditController and AuditLog: newest first, filtered
 * by area (the part of the action before the dot). Turning the audit_log feature off hides the
 * trail; entries are still recorded.
 */

export const auditAreas: ReadonlySet<string> = new Set([
  'payments',
  'charges',
  'books',
  'expenses',
  'payroll',
  'exams',
  'students',
  'settings',
  'platform',
]);

const pageSize = 50;

interface AuditRow {
  id: number;
  created_at: string;
  actor_name: string;
  action: string;
  entity_type: string;
  entity_ref: string | null;
  details: string | null;
}

function itemView(e: AuditRow) {
  return {
    id: e.id,
    createdAtUtc: e.created_at,
    actorName: e.actor_name,
    byPlatform: false,
    action: e.action,
    entityType: e.entity_type,
    entityRef: e.entity_ref,
    details: e.details,
  };
}

async function list(ctx: RequestContext, area: string | null, page: number, size: number) {
  page = Math.min(10_000, Math.max(1, page));
  const where = area === null ? '1 = 1' : 'action LIKE ?';
  const args = area === null ? [] : [`${area}.%`];
  const total = (await ctx.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM audit_entries WHERE ${where}`,
    args,
  ))!.n;
  const rows = await ctx.db.all<AuditRow>(
    `SELECT id, created_at, actor_name, action, entity_type, entity_ref, details
     FROM audit_entries WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...args, size, (page - 1) * size],
  );
  return { items: rows.map(itemView), total, page, pageSize: size };
}

function value(v: unknown): string {
  if (v === null || v === undefined) {
    return '';
  }
  if (Array.isArray(v)) {
    return v.map(value).join(' / ');
  }
  if (typeof v === 'object') {
    return '[' + pairs(v as Record<string, unknown>) + ']';
  }
  if (typeof v === 'boolean') {
    return v ? 'نعم' : 'لا';
  }
  return String(v);
}

function pairs(o: Record<string, unknown>): string {
  return Object.entries(o)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}: ${value(v)}`)
    .join('، ');
}

/** An entry's details (JSON) as "key: value" pairs, for reading in a spreadsheet. */
export function detailsText(json: string | null): string {
  if (!json || !json.trim()) {
    return '';
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? pairs(parsed as Record<string, unknown>)
      : value(parsed);
  } catch {
    return json;
  }
}

function readArea(query: URLSearchParams): string | null | ApiResponse {
  const area = query.get('area');
  if (area === null) {
    return null;
  }
  return auditAreas.has(area) ? area : invalid('area', ErrorCodes.outOfRange);
}

export function auditRoutes(router: Router): void {
  const gate = {
    roles: Roles.staff,
    features: [FeatureKeys.auditLog],
    permissions: [StaffRights.auditLog],
  };
  router.get('/api/audit', gate, async (ctx, _p, req) => {
    const area = readArea(req.query);
    if (area !== null && typeof area === 'object') {
      return area;
    }
    return { status: 200, body: await list(ctx, area, queryInt(req.query, 'page') ?? 1, pageSize) };
  });
  router.post('/api/audit/export', gate, async (ctx, _p, req) => {
    const area = readArea(req.query);
    if (area !== null && typeof area === 'object') {
      return area;
    }
    const all = await list(ctx, area, 1, maxExportRows);
    if (all.total > maxExportRows) {
      return tooManyRows();
    }
    const sheet = new CsvSheet(
      'التاريخ والوقت',
      'بواسطة',
      'من إدارة المنصة',
      'العملية',
      'الرقم',
      'التفاصيل',
    );
    for (const e of all.items) {
      sheet.add(
        Csv.dateTime(e.createdAtUtc),
        Csv.text(e.actorName),
        Csv.yesNo(e.byPlatform),
        Csv.text(auditActionName(e.action)),
        Csv.text(e.entityRef),
        Csv.text(detailsText(e.details)),
      );
    }
    return csvDownload(ctx, 'audit', { area }, sheet);
  });
}
