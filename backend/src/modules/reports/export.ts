/**
 * The Excel, PDF and CSV copies of a register: exactly the rows the screen shows for the same
 * filters (engine.runReportExport), in the same order, with the same totals and notes.
 *
 * The PDF is the register's HTML printed by Chromium (A4 landscape, header row repeated on
 * every page, "Page X of Y"), one at a time so two exports never hold two browsers in memory.
 */
import ExcelJS from 'exceljs';
import { withPdfPage } from '../../core/pdf.js';
import { escapeHtml as esc } from '../../core/html.js';
import { formatIndian } from '../../domain/money.js';
import type { CompanySettings } from '../../domain/company.js';
import { statusText } from './labels.js';
import type { ReportColumn, ReportDef } from './types.js';
import { safeSheetName, workbookToXlsxBuffer } from '../../core/xlsx.js';

/**
 * The workbook is built in the API process (PGlite and every user share it): 11,180 ledger rows
 * took 1.3 s on 29-Nov, so one Excel copy is held to 25,000 rows (a CSV, built as text, to more).
 */
export const XLSX_ROW_CAP = 25_000;
export const CSV_ROW_CAP = 200_000;
export const PDF_ROW_CAP = 2_000;

/** What a copy reads of its register; a list export's PDF (io/routes.ts) passes the same shape. */
export type ExportDef = Pick<ReportDef, 'title' | 'source' | 'columns' | 'emptyNote'>;

export interface ExportContext {
  def: ExportDef;
  rows: Record<string, unknown>[];
  total: number;
  totals: Record<string, string | number | null>;
  notes: string[];
  filters: string[];
  company: CompanySettings;
  generatedBy: string;
  now: Date;
}

const blank = (v: unknown): boolean => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const NUMERIC = new Set(['qty', 'money', 'rate', 'int', 'days', 'pct']);

const dmy = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** The instant in Indian time: "29/11/2026 10:35". */
export function istStamp(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60_000).toISOString();
  return `${dmy(ist.slice(0, 10))} ${ist.slice(11, 16)}`;
}

/** A cell as the screen shows it (dd/mm/yyyy dates, Indian digit grouping, words for codes). */
export function cellText(v: unknown, c: ReportColumn): string {
  if (blank(v)) return '—';
  switch (c.type) {
    case 'date': return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? dmy(String(v)) : String(v);
    case 'datetime': {
      const s = String(v);
      return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s) ? `${dmy(s.slice(0, 10))} ${s.slice(11)}` : s;
    }
    case 'money': return formatIndian(String(v), 2);
    case 'rate': return formatIndian(String(v), 2);
    case 'qty': return trimQty(String(v));
    case 'int': case 'days': return formatIndian(String(v), 0);
    case 'pct': return `${Number(v).toFixed(2)}%`;
    case 'flag': return v === true || v === 't' || v === 'true' ? 'Yes' : 'No';
    case 'status': return statusText(v);
    default: return String(v);
  }
}

function trimQty(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  const fixed = n.toFixed(3).replace(/\.?0+$/, '');
  const [int, frac] = fixed.split('.');
  return formatIndian(int!, 0) + (frac ? `.${frac}` : '');
}

/* ── Excel ─────────────────────────────────────────────────────────────────── */

const WIDTH: Record<string, number> = {
  text: 28, code: 16, date: 12, datetime: 17, qty: 13, money: 15, rate: 12, int: 9, days: 10, pct: 10, status: 18, uom: 8, flag: 9,
};

function excelValue(v: unknown, c: ReportColumn): string | number | Date | null {
  if (blank(v)) return NUMERIC.has(c.type) ? null : '—';
  if (NUMERIC.has(c.type)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : String(v);
  }
  if (c.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(String(v))) {
    const s = String(v);
    return new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)));
  }
  return cellText(v, c);
}

const NUM_FMT: Partial<Record<ReportColumn['type'], string>> = {
  qty: '#,##0.###', money: '#,##0.00', rate: '#,##0.00##', int: '#,##0', days: '0', pct: '0.00', date: 'dd/mm/yyyy',
};

export async function registerXlsx(x: ExportContext): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = x.company.name;
  wb.created = x.now;
  const ws = wb.addWorksheet(safeSheetName(x.def.title));
  const cols = x.def.columns;

  const title = ws.addRow([x.company.name]);
  title.font = { bold: true, size: 13 };
  if (x.company.address) ws.addRow([x.company.address]);
  if (x.company.gstNo.trim()) ws.addRow([`GSTIN: ${x.company.gstNo.trim()}`]);
  const head = ws.addRow([x.def.title]);
  head.font = { bold: true, size: 12 };
  ws.addRow([x.filters.join(' · ')]);
  ws.addRow([`Generated ${istStamp(x.now)} IST by ${x.generatedBy} · ${x.total.toLocaleString('en-IN')} rows · Source: ${x.def.source}`]);
  ws.addRow([]);

  const header = ws.addRow(cols.map((c) => c.label));
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A3A6B' } }; });
  const headerRow = header.number;

  for (const r of x.rows) {
    const row = ws.addRow(cols.map((c) => excelValue(r[c.key], c)));
    cols.forEach((c, i) => {
      const fmt = NUM_FMT[c.type];
      if (fmt) row.getCell(i + 1).numFmt = fmt;
    });
  }
  const dataEnd = ws.lastRow?.number ?? headerRow;

  if (cols.some((c) => c.total)) {
    const t = ws.addRow(cols.map((c, i) => {
      if (i === 0) return `Total (${x.total.toLocaleString('en-IN')} rows)`;
      return c.total ? excelValue(x.totals[c.key], c) : null;
    }));
    t.font = { bold: true };
    cols.forEach((c, i) => { const fmt = NUM_FMT[c.type]; if (fmt && i > 0) t.getCell(i + 1).numFmt = fmt; });
  }
  if (x.rows.length === 0) ws.addRow([x.def.emptyNote ?? 'No records match these filters.']);
  if (x.notes.length) {
    ws.addRow([]);
    const nh = ws.addRow(['Notes']);
    nh.font = { bold: true };
    for (const n of x.notes) ws.addRow([n]);
  }

  ws.columns.forEach((col, i) => { col.width = WIDTH[cols[i]?.type ?? 'text'] ?? 16; });
  ws.views = [{ state: 'frozen', ySplit: headerRow }];
  if (x.rows.length > 0) ws.autoFilter = { from: { row: headerRow, column: 1 }, to: { row: dataEnd, column: cols.length } };
  return workbookToXlsxBuffer(wb);
}

/* ── CSV ───────────────────────────────────────────────────────────────────── */

function csvCell(v: unknown, c: ReportColumn): string {
  let s = blank(v) ? '' : NUMERIC.has(c.type) ? String(v) : cellText(v, c);
  // A text cell that a spreadsheet would read as a formula is kept as text.
  if (!NUMERIC.has(c.type) && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function registerCsv(x: ExportContext): string {
  const cols = x.def.columns;
  const lines = [
    cols.map((c) => csvCell(c.label, { ...c, type: 'text' })).join(','),
    ...x.rows.map((r) => cols.map((c) => csvCell(r[c.key], c)).join(',')),
  ];
  return `﻿${lines.join('\r\n')}\r\n`;
}

/* ── HTML / PDF ────────────────────────────────────────────────────────────── */

export function registerHtml(x: ExportContext): string {
  const cols = x.def.columns;
  const align = (c: ReportColumn) => (NUMERIC.has(c.type) ? ' class="num"' : '');
  const head = cols.map((c) => `<th${align(c)}>${esc(c.label)}</th>`).join('');
  const body = x.rows.length
    ? x.rows.map((r) => `<tr>${cols.map((c) => `<td${align(c)}>${esc(cellText(r[c.key], c))}</td>`).join('')}</tr>`).join('\n')
    : `<tr><td colspan="${cols.length}" class="empty">${esc(x.def.emptyNote ?? 'No records match these filters.')}</td></tr>`;
  const foot = cols.some((c) => c.total) && x.rows.length
    ? `<tfoot><tr>${cols.map((c, i) => (i === 0
      ? `<td>Total (${esc(x.total.toLocaleString('en-IN'))} rows)</td>`
      : `<td${align(c)}>${c.total ? esc(blank(x.totals[c.key]) ? '—' : cellText(x.totals[c.key], c)) : ''}</td>`)).join('')}</tr></tfoot>`
    : '';
  const notes = x.notes.length ? `<div class="notes"><b>Notes</b><ul>${x.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(x.def.title)}</title>
<style>
  @page { size: A4 landscape; margin: 14mm 8mm 12mm 8mm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 7.4pt; color: #111; margin: 0; }
  .co { font-size: 11pt; font-weight: bold; }
  .addr { font-size: 7pt; color: #333; }
  h1 { font-size: 11.5pt; margin: 4px 0 2px; }
  .meta { font-size: 7pt; color: #333; margin-bottom: 5px; }
  table { width: 100%; border-collapse: collapse; }
  thead { display: table-header-group; }
  tfoot { display: table-row-group; }
  tr { page-break-inside: avoid; }
  th, td { border: 0.6px solid #9aa4b2; padding: 2px 3px; vertical-align: top; text-align: left; }
  th { background: #1a3a6b; color: #fff; font-weight: bold; }
  td.num, th.num { text-align: right; white-space: nowrap; }
  tfoot td { font-weight: bold; background: #e8edf5; }
  td.empty { text-align: center; color: #555; padding: 10px; }
  .notes { margin-top: 6px; font-size: 7pt; }
  .notes ul { margin: 2px 0 0 14px; padding: 0; }
</style></head>
<body>
  <div class="co">${esc(x.company.name)}</div>
  ${x.company.address ? `<div class="addr">${esc(x.company.address)}</div>` : ''}
  ${x.company.gstNo.trim() ? `<div class="addr">GSTIN: ${esc(x.company.gstNo.trim())}</div>` : ''}
  <h1>${esc(x.def.title)}</h1>
  <div class="meta">${esc(x.filters.join(' · '))}<br>Generated ${esc(istStamp(x.now))} IST by ${esc(x.generatedBy)} · ${esc(x.total.toLocaleString('en-IN'))} rows · Source: ${esc(x.def.source)}</div>
  <table><thead><tr>${head}</tr></thead><tbody>
${body}
  </tbody>${foot}</table>
  ${notes}
</body></html>`;
}

let pdfQueue: Promise<unknown> = Promise.resolve();

/** Prints the register's HTML to PDF through the shared headless Chromium pool. */
export function registerPdf(x: ExportContext): Promise<Buffer> {
  const run = (): Promise<Buffer> => withPdfPage(async (page) => {
    const html = registerHtml(x);
    const bar = 'width:100%;font-size:7px;color:#4a5568;font-family:Arial,sans-serif;padding:0 8mm;display:flex;justify-content:space-between;';
    await page.setContent(html, { waitUntil: 'load', timeout: 120_000 });
    await page.emulateMedia({ media: 'print' });
    const pdf = await page.pdf({
      format: 'A4',
      landscape: true,
      printBackground: true,
      margin: { top: '14mm', bottom: '12mm', left: '8mm', right: '8mm' },
      displayHeaderFooter: true,
      headerTemplate: `<div style="${bar}"><span>${esc(x.company.name)}</span><span>${esc(x.def.title)}</span></div>`,
      footerTemplate: `<div style="${bar}"><span>${esc(x.filters.join(' · '))} · generated ${esc(istStamp(x.now))} IST</span>`
        + '<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>',
    });
    return Buffer.from(pdf);
  });
  const job = pdfQueue.then(run, run);
  pdfQueue = job.catch(() => undefined);
  return job;
}
