import type { RequestContext } from './context';
import { ApiResponse, file, invalid } from './http';

/**
 * One list as a CSV file Excel opens as it is, as the server's CsvSheet: UTF-8 with a BOM, commas
 * between cells, CRLF between rows. The cell helpers return text already escaped; text Excel would
 * run as a formula is defused.
 */
export class CsvSheet {
  private readonly lines: string[] = [];
  rows = 0;

  constructor(...headers: string[]) {
    this.lines.push(headers.map(Csv.text).join(','));
  }

  add(...cells: string[]): void {
    this.lines.push(cells.join(','));
    this.rows++;
  }

  toBlob(): Blob {
    return new Blob(['\uFEFF' + this.lines.map((line) => line + '\r\n').join('')], {
      type: 'text/csv; charset=utf-8',
    });
  }
}

/** The most rows one export holds (the server's ExportLimits.MaxRows). */
export const maxExportRows = 50_000;

function defuse(text: string): string {
  return text.length > 0 && '=+-@\t\r'.includes(text[0]) ? "'" + text : text;
}

function field(text: string): string {
  return /[,"\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const Csv = {
  text: (value: string | null | undefined): string =>
    value === null || value === undefined ? '' : field(defuse(value)),
  /** Digits kept as text by Excel, leading zero included: written as ="0100…". */
  phone: (value: string | null | undefined): string => {
    if (!value) {
      return '';
    }
    const digits = value.startsWith('+') ? value.slice(1) : value;
    return digits.length > 0 && /^\d+$/.test(digits) ? field(`="${value}"`) : Csv.text(value);
  },
  /** Piasters as pounds with two decimals: 35050 → 350.50. */
  money: (piasters: number | null | undefined): string =>
    piasters === null || piasters === undefined ? '' : (piasters / 100).toFixed(2),
  /** dd/MM/yyyy from 'YYYY-MM-DD'. */
  date: (date: string | null | undefined): string =>
    date ? `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}` : '',
  /** MM/yyyy from a month's first day. */
  month: (month: string): string => `${month.slice(5, 7)}/${month.slice(0, 4)}`,
  /** A stored moment as the device's local dd/MM/yyyy HH:mm. */
  dateTime: (iso: string): string => {
    const d = new Date(iso);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  },
  number: (value: number): string => String(value),
  yesNo: (value: boolean): string => (value ? 'نعم' : 'لا'),
};

/** 400 `rows: [too_many]`, when a list is larger than one file may hold. */
export const tooManyRows = (): ApiResponse => invalid('rows', 'too_many');

/** Records the export in the audit trail, then answers with the sheet as a download. */
export async function csvDownload(
  ctx: RequestContext,
  list: string,
  filters: unknown,
  sheet: CsvSheet,
): Promise<ApiResponse> {
  await ctx.audit('settings.list_exported', 'list', list, { list, filters, rows: sheet.rows });
  return file(sheet.toBlob(), `${list}-${ctx.clock.today()}.csv`);
}
