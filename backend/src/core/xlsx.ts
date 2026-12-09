/**
 * Shared Excel (.xlsx) workbook sanitization and HTTP response helpers.
 *
 * Prevents OOXML corruption caused by:
 * - XML 1.0 illegal control characters in user-entered descriptions/remarks;
 * - non-finite numbers (`NaN`, `Infinity`) serialized into numeric cells;
 * - ExcelJS default `4294967295` DPI pageSetup attributes;
 * - unbuffered chunked `wb.xlsx.write(res)` streaming without `Content-Length`.
 */
import type { Response } from 'express';
import type ExcelJS from 'exceljs';

// eslint-disable-next-line no-control-regex
const XML_ILLEGAL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const INVALID_SHEET_CHARS = /[\\/?*[\]:]/g;

/** Strip characters illegal in OOXML 1.0 text nodes (`worksheet XML` / `sharedStrings`). */
export function sanitizeXlsxText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(XML_ILLEGAL_CHARS, '');
}

/** Valid Excel worksheet name (<= 31 chars, no `[\\/?*[\]:]`, no XML control chars). */
export function safeSheetName(name: string, fallback = 'Sheet1'): string {
  const cleaned = sanitizeXlsxText(name).replace(INVALID_SHEET_CHARS, ' ').trim().slice(0, 31).trim();
  return cleaned || fallback;
}

/** 1-based column index to Excel column letter (`1 -> A`, `27 -> AA`). */
export function excelColLetter(col1Based: number): string {
  let n = col1Based;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

/** Convert `'YYYY-MM-DD'` or `Date` into a UTC midnight `Date` for native Excel date cells. */
export function toExcelDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  }
  const s = sanitizeXlsxText(value).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Convert unknown input to a finite JS number, or `null` when blank/non-numeric. */
export function toExcelNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const n = Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

/** Walk every worksheet in `wb` to sanitize string values and fix ExcelJS `pageSetup` DPI. */
export function normalizeWorkbookForExcel(wb: ExcelJS.Workbook): void {
  wb.eachSheet((ws) => {
    const cleanTitle = safeSheetName(ws.name);
    if (cleanTitle !== ws.name) ws.name = cleanTitle;

    // ExcelJS defaults horizontalDpi/verticalDpi to 4294967295 (0xFFFFFFFF), which
    // strict OOXML validators and some Excel builds treat as invalid XML.
    ws.pageSetup = {
      ...ws.pageSetup,
      paperSize: ws.pageSetup?.paperSize ?? 9,
      orientation: ws.pageSetup?.orientation ?? 'landscape',
      horizontalDpi: 300,
      verticalDpi: 300,
    };

    ws.eachRow((row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const v = cell.value;
        if (typeof v === 'string') {
          const clean = sanitizeXlsxText(v);
          if (clean !== v) cell.value = clean;
        } else if (typeof v === 'number' && !Number.isFinite(v)) {
          cell.value = null;
        }
        if (typeof cell.note === 'string') {
          cell.note = sanitizeXlsxText(cell.note);
        }
      });
    });
  });
}

/** Normalize and serialize an ExcelJS workbook into a complete valid XLSX Buffer. */
export async function workbookToXlsxBuffer(wb: ExcelJS.Workbook): Promise<Buffer> {
  normalizeWorkbookForExcel(wb);
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out);
}

/** Send a complete buffered `.xlsx` response with proper MIME type and Content-Length. */
export async function sendXlsxBuffer(res: Response, wb: ExcelJS.Workbook, filename: string): Promise<void> {
  const buf = await workbookToXlsxBuffer(wb);
  const safeName = sanitizeXlsxText(filename).replace(/["\r\n]/g, '');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.setHeader('Content-Length', String(buf.length));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(buf);
}
