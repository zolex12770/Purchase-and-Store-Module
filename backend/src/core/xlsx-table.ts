/**
 * One sheet of rows as an Excel workbook: a title, the filters it was taken with, a
 * generated-at line, a frozen header row and typed cells. Used by the register exports
 * that must "respect the active filters" (inventory movements, Document History).
 *
 * Built in the API process (PGlite shares it), so callers cap the rows: XLSX_TABLE_CAP.
 */
import ExcelJS from 'exceljs';

export const XLSX_TABLE_CAP = 25_000;

export interface XlsxColumn {
  key: string;
  label: string;
  width?: number;
  type?: 'text' | 'qty' | 'money' | 'date' | 'datetime';
}

const IST = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

function cell(v: unknown, c: XlsxColumn): string | number | null {
  if (v === null || v === undefined || v === '') return null;
  if (c.type === 'qty' || c.type === 'money') {
    const n = Number(v);
    return Number.isFinite(n) ? n : String(v);
  }
  if (c.type === 'date') {
    const s = v instanceof Date ? v.toISOString() : String(v);
    return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
  }
  if (c.type === 'datetime') return IST.format(new Date(v as string)).replace(',', '');
  const s = String(v);
  // A text cell a spreadsheet would read as a formula stays text.
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}

export async function tableXlsx(opts: {
  title: string;
  sheet?: string;
  filters: string[];
  generatedBy: string;
  columns: XlsxColumn[];
  rows: Record<string, unknown>[];
  /** Rows matching the filters (may exceed rows.length when capped). */
  total: number;
  totals?: Record<string, number>;
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const ws = wb.addWorksheet((opts.sheet ?? opts.title).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
  ws.addRow([opts.title]).font = { bold: true, size: 13 };
  ws.addRow([opts.filters.length ? opts.filters.join(' · ') : 'No filters']);
  const capped = opts.total > opts.rows.length;
  ws.addRow([
    `Generated ${IST.format(new Date()).replace(',', '')} IST by ${opts.generatedBy} · ${opts.rows.length.toLocaleString('en-IN')} rows` +
    (capped ? ` of ${opts.total.toLocaleString('en-IN')} (first ${opts.rows.length.toLocaleString('en-IN')} only: narrow the filters for the rest)` : ''),
  ]);
  ws.addRow([]);
  const head = ws.addRow(opts.columns.map((c) => c.label));
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A3A6B' } }; });
  const headRow = head.number;
  for (const r of opts.rows) {
    const row = ws.addRow(opts.columns.map((c) => cell(r[c.key], c)));
    opts.columns.forEach((c, i) => {
      if (c.type === 'qty') row.getCell(i + 1).numFmt = '#,##0.####';
      if (c.type === 'money') row.getCell(i + 1).numFmt = '#,##0.00';
    });
  }
  if (opts.totals) {
    const t = ws.addRow(opts.columns.map((c, i) => (i === 0 ? `Total (${opts.total.toLocaleString('en-IN')} rows)` : opts.totals![c.key] ?? null)));
    t.font = { bold: true };
  }
  if (opts.rows.length === 0) ws.addRow(['No records match these filters.']);
  ws.columns.forEach((col, i) => { col.width = opts.columns[i]?.width ?? 16; });
  ws.views = [{ state: 'frozen', ySplit: headRow }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}
