/**
 * Renders a DocModel (model.ts) three ways from the one model: the printable
 * HTML (preview + browser print), the PDF (that HTML through Chromium) and the
 * Excel workbook.
 *
 * A4 portrait. Every page carries the company, the document title, number and
 * date at the top and "Page X of Y" at the bottom: through CSS page margin boxes
 * when the browser prints, and through Chromium's header/footer templates in the
 * PDF (the margin boxes are left out there, so nothing is drawn twice). The
 * purchase order is the exception: its PDF is its print-view HTML exactly, laid
 * out by its own @page rules and margin boxes (one format for its preview, page,
 * print and PDF). Table headers repeat on every page and no line is split across
 * two pages.
 *
 * The URS (one item, migration 148) uses the common layout without a lines table,
 * with signature boxes that leave room to sign by hand; its extra rules are scoped
 * to body[data-doc-kind="urs"] so no other document changes.
 *
 * Every value is escaped (core/html.ts) and the document carries a policy that
 * lets it run and load nothing.
 */
import ExcelJS from 'exceljs';
import { withPdfPage } from '../../core/pdf.js';
import { escapeHtml as esc, PRINT_DOCUMENT_CSP_META } from '../../core/html.js';
import { formatIndian } from '../../domain/money.js';
import {
  DOC_KINDS, type Cell, type CellKind, type DocColumn, type DocModel, type DocSection, type DocTable, type Field, type PrintStatus,
} from './model.js';
import { poTermsGroups, renderPurchaseOrderHtml } from './po-layout.js';

export { poTermsGroups };

const IST = 'Asia/Kolkata';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ── Value formatting (shared by the HTML and the Excel copy) ─────────────── */

const blank = (v: unknown): boolean => v == null || (typeof v === 'string' && v.trim() === '');

/** The calendar date (YYYY-MM-DD) and the time of day of an instant, in Indian time. */
function istParts(d: Date): { date: string; time: string } {
  return {
    date: new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d),
    time: d.toLocaleTimeString('en-IN', { timeZone: IST, hour: '2-digit', minute: '2-digit', hour12: true }),
  };
}

const toDate = (v: unknown): Date | null => {
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

/** 2026-10-23 or a timestamp → "23 Oct 2026" (Indian time for timestamps). */
export function fmtDate(v: unknown): string {
  if (blank(v)) return '—';
  const ymd = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) ? v.trim() : null;
  const d = ymd ? null : toDate(v);
  const day = ymd ?? (d ? istParts(d).date : null);
  if (!day) return String(v);
  const [y, m, dd] = day.split('-');
  return `${dd} ${MONTHS[Number(m) - 1] ?? m} ${y}`;
}

/** A timestamp → "23 Oct 2026, 10:30 am" in Indian time. */
export function fmtDateTime(v: unknown): string {
  if (blank(v)) return '—';
  const d = toDate(v);
  if (!d) return String(v);
  const p = istParts(d);
  return `${fmtDate(p.date)}, ${p.time}`;
}

/** A quantity as the screens show it: Indian grouping, up to 3 decimals, no trailing zeros. */
export function fmtQty(v: unknown): string {
  if (blank(v) || Number.isNaN(Number(v))) return '—';
  return formatIndian(String(v), 3).replace(/\.?0+$/, '');
}

export function fmtMoney(v: unknown): string {
  if (blank(v) || Number.isNaN(Number(v))) return '—';
  return formatIndian(String(v), 2);
}

/** A rate as stored (up to 4 decimals): 1250.5 → "1,250.50", 12.3456 → "12.3456" (never rounded to paise). */
export function fmtRate(v: unknown): string {
  if (blank(v) || Number.isNaN(Number(v))) return '—';
  return formatIndian(String(v), 4).replace(/(\.\d\d)(\d*?)0+$/, '$1$2');
}

export function fmtPct(v: unknown): string {
  if (blank(v) || Number.isNaN(Number(v))) return '—';
  return `${Number(v)}%`;
}

export function formatCell(v: Cell, kind: CellKind = 'text'): string {
  switch (kind) {
    case 'qty': return fmtQty(v);
    case 'money': return fmtMoney(v);
    case 'rate': return fmtRate(v);
    case 'pct': return fmtPct(v);
    case 'date': return fmtDate(v);
    case 'datetime': return fmtDateTime(v);
    default: return blank(v) ? '—' : String(v);
  }
}

const show = (v: string | null | undefined): string => (blank(v) ? '—' : esc(v));

/** The reprint line, or null for a document never printed before. */
export function reprintNote(print: PrintStatus, now: Date): string | null {
  if (print.printCount < 1) return null;
  const first = `first printed ${fmtDateTime(print.firstPrintedAt)}${print.firstPrintedBy ? ` by ${print.firstPrintedBy}` : ''}`;
  return `REPRINT — copy ${print.printCount + 1} · printed ${fmtDateTime(now)} · ${first}`;
}

/** Escapes text for a CSS string ("…"): quotes, backslashes and markup characters. */
function cssString(s: string): string {
  return `"${s.replace(/[\\"<>\r\n]/g, (c) => (c === '\r' || c === '\n' ? ' ' : `\\${c.charCodeAt(0).toString(16)} `))}"`;
}

/** 2026-12-01 -> "01-Dec-26" matching the Requisition Slip Report sample. */
function fmtShortMonthDate(v: unknown): string {
  if (blank(v)) return '—';
  const ymd = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) ? v.trim() : null;
  const d = ymd ? null : toDate(v);
  const day = ymd ?? (d ? istParts(d).date : null);
  if (!day) return String(v);
  const [y, m, dd] = day.split('-');
  return `${dd}-${MONTHS[Number(m) - 1] ?? m}-${y.slice(-2)}`;
}

/* ── HTML ─────────────────────────────────────────────────────────────────── */

function logo(d: DocModel): string {
  if (d.company.logoDataUri && /^data:image\//i.test(d.company.logoDataUri)) {
    return `<img class="logo" src="${esc(d.company.logoDataUri)}" alt="${esc(d.company.brand || d.company.name)}" />`;
  }
  return '';
}

function fieldsHtml(fields: Field[]): string {
  return fields.map(([k, v]) => `<div class="kv"><span class="k">${esc(k)}</span><span class="v">${show(v)}</span></div>`).join('');
}

const NUMERIC_KINDS: readonly CellKind[] = ['qty', 'money', 'rate', 'pct'];

function columnAlign(c: DocColumn): string {
  if (c.align) return c.align;
  return c.kind && NUMERIC_KINDS.includes(c.kind) ? 'r' : 'l';
}

function tableHtml(t: DocTable, cls: string): string {
  if (t.rows.length === 0) return `<div class="empty">${esc(t.empty ?? 'Nothing recorded.')}</div>`;
  const head = t.columns.map((c) => `<th class="${columnAlign(c)}"${c.width ? ` style="width:${esc(c.width)}"` : ''}>${esc(c.header)}</th>`).join('');
  const body = t.rows.map((r) => `<tr>${t.columns.map((c) => {
    const sub = c.subKey && !blank(r[c.subKey]) ? `<div class="sub">${c.subHeader ? `${esc(c.subHeader)}: ` : ''}${esc(String(r[c.subKey]))}</div>` : '';
    return `<td class="${columnAlign(c)}${c.mono ? ' mono' : ''}">${esc(formatCell(r[c.key] ?? null, c.kind))}${sub}</td>`;
  }).join('')}</tr>`).join('');
  const totals = t.totals
    ? `<tr class="totals">${t.columns.map((c, i) => {
      const v = t.totals![c.key];
      const text = v == null ? (i === 0 ? 'Total' : '') : formatCell(v, c.kind);
      return `<td class="${columnAlign(c)}">${esc(text)}</td>`;
    }).join('')}</tr>`
    : '';
  return `<table class="${cls}"><thead><tr>${head}</tr></thead><tbody>${body}${totals}</tbody></table>`;
}

/** ☑ for a ticked option, ☐ for one that is not: every option is printed, as on the paper form. */
const tick = (checked: boolean): string => (checked ? '☑' : '☐');

function checksHtml(checks: { label: string; checked: boolean }[]): string {
  return `<div class="checks">${checks.map((c) =>
    `<span class="check${c.checked ? ' on' : ''}"><span class="tick">${tick(c.checked)}</span> ${esc(c.label)}</span>`).join('')}</div>`;
}

/** Each label beside its full text; the text keeps its line breaks (white-space: pre-wrap, so no stray spaces in the markup). */
function paragraphsHtml(paragraphs: Field[]): string {
  return paragraphs.map(([k, v]) => `<div class="para"><div class="k">${esc(k)}</div><div class="v">${show(v)}</div></div>`).join('');
}

function sectionHtml(s: DocSection): string {
  const parts = [
    s.fields && s.fields.length > 0 ? `<div class="grid">${fieldsHtml(s.fields)}</div>` : '',
    s.checks && s.checks.length > 0 ? checksHtml(s.checks) : '',
    s.paragraphs && s.paragraphs.length > 0 ? paragraphsHtml(s.paragraphs) : '',
    s.text && s.text.trim() ? `<div class="text">${esc(s.text)}</div>` : '',
    s.table ? tableHtml(s.table, 'sub-table') : '',
  ].join('');
  return `<section class="section"><h3>${esc(s.title)}</h3>${parts}</section>`;
}

/** The sections in print order; a section marked `beside` shares one row with the section before it. */
function sectionsHtml(sections: DocSection[]): string {
  const rows: DocSection[][] = [];
  for (const s of sections) {
    const last = rows[rows.length - 1];
    if (s.beside && last) last.push(s);
    else rows.push([s]);
  }
  return rows.map((r) => (r.length > 1 ? `<div class="section-row">${r.map(sectionHtml).join('')}</div>` : sectionHtml(r[0]!))).join('');
}

/**
 * The signature row of the URS, signed BY HAND on the printed copy (there is no electronic G.M / M.D
 * approval): every box leaves a large blank space for the pen signature above its Name and Date lines.
 * A name or date the record holds (the preparer) is filled in; a note (the HOD's approval in the ERP)
 * is printed under the box as information only.
 */
function handSignaturesHtml(d: DocModel): string {
  return `<div class="signatures">${d.signatures.map((s) => `<div class="sig"><div class="sig-box">` +
    `<div class="sig-title">${esc(s.label)}</div><div class="sig-space"></div>` +
    `<div class="sig-field"><span>Name:</span><span class="fill">${s.name ? esc(s.name) : ''}</span></div>` +
    `<div class="sig-field"><span>Date:</span><span class="fill">${s.at ? esc(fmtDate(s.at)) : ''}</span></div>` +
    `</div>${s.note ? `<div class="sig-note">${esc(s.note)}</div>` : ''}</div>`).join('')}</div>`;
}

const CSS = `
  * { box-sizing: border-box; }
  html, body { background: #fff; margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #0f172a; font-size: 10px; line-height: 1.42; margin: 0;
         -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .reprint { border: 1.5px solid #b91c1c; background: #fef2f2; color: #991b1b; font-weight: 700; padding: 6px 10px; margin-bottom: 10px;
             border-radius: 3px; letter-spacing: 0.35px; font-size: 9.8px; }
  .doc-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px;
              background: linear-gradient(180deg, #f8fafc 0%, #eef4fb 100%);
              border: 1.2px solid #cbd5e1; border-bottom: 3px solid #163663; border-radius: 4px;
              padding: 10px 12px; margin-bottom: 11px; }
  .company { display: flex; gap: 12px; align-items: flex-start; }
  .logo { height: 50px; width: auto; display: block; flex: none; }
  .company-name { font-size: 14px; font-weight: 800; color: #b91c1c; letter-spacing: 0.25px; text-transform: uppercase; }
  .company-meta { font-size: 9.2px; color: #334155; margin-top: 2px; line-height: 1.45; max-width: 360px; }
  .title-block { text-align: right; min-width: 205px; }
  .title-block h1 { font-size: 16px; font-weight: 800; margin: 0; color: #163663; letter-spacing: 0.7px; text-transform: uppercase; }
  .title-block .no { font-size: 13px; font-weight: 800; color: #0f172a; margin-top: 4px; }
  .title-block .meta { font-size: 9.5px; font-weight: 600; color: #334155; margin-top: 2px; }
  .boxes { display: flex; gap: 10px; margin-bottom: 11px; }
  .box { flex: 1; border: 1px solid #cbd5e1; border-top: 2.5px solid #163663; border-radius: 4px; padding: 7px 10px;
         background: #fff; break-inside: avoid; page-break-inside: avoid; }
  .box h3, .section h3 { font-size: 8.8px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.65px; color: #163663;
                         margin: 0 0 6px; background: #eef4fb; border-bottom: 1px solid #cbd5e1; padding: 3px 6px; border-radius: 2px; }
  .kv { display: flex; justify-content: space-between; gap: 10px; padding: 2px 0; font-size: 9.6px; }
  .kv .k { color: #475569; font-weight: 600; white-space: nowrap; }
  .kv .v { font-weight: 700; color: #0f172a; text-align: right; }
  table { width: 100%; border-collapse: collapse; }
  table thead { display: table-header-group; }
  table tr { break-inside: avoid; page-break-inside: avoid; }
  table.lines { margin-bottom: 11px; border: 1.2px solid #94a3b8; }
  table.lines th, table.sub-table th { background: #163663; color: #fff; font-size: 8.6px; font-weight: 700; text-transform: uppercase;
    letter-spacing: 0.35px; padding: 6px 6px; border: 1px solid #1e4278; text-align: left; }
  table.sub-table th { background: #dce8f5; color: #163663; border-color: #cbd5e1; }
  table.lines td, table.sub-table td { padding: 5.5px 6px; border: 1px solid #cbd5e1; vertical-align: top; font-size: 9.4px; color: #0f172a; }
  table.lines tbody tr:nth-child(even) td { background: #f8fafc; }
  table.lines tr.totals td { background: #e8f0fa; color: #0f172a; font-weight: 800; font-size: 9.8px; border-top: 2px solid #163663; }
  th.r, td.r { text-align: right; } th.c, td.c { text-align: center; }
  td.mono { font-family: Consolas, monospace; font-size: 9px; font-weight: 600; }
  .sub { font-size: 8.4px; color: #475569; margin-top: 2px; line-height: 1.35; }
  .summary { display: flex; gap: 10px; margin-bottom: 11px; break-inside: avoid; page-break-inside: avoid; }
  .words { flex: 1; border: 1px solid #cbd5e1; border-radius: 4px; padding: 7px 10px; background: #f8fafc; align-self: flex-start; font-size: 9.6px; }
  .words h3 { font-size: 8.6px; font-weight: 700; text-transform: uppercase; color: #163663; margin: 0 0 4px; }
  .amounts { width: 270px; border: 1px solid #cbd5e1; border-radius: 4px; padding: 6px 10px; background: #fff; }
  .amounts .grand { border-top: 2px solid #163663; background: #eef4fb; margin: 4px -10px -6px; padding: 5px 10px; font-size: 11px; font-weight: 800; color: #163663; }
  .section { border: 1px solid #cbd5e1; border-radius: 4px; padding: 7px 10px; margin-bottom: 9px;
             background: #fff; break-inside: avoid; page-break-inside: avoid; }
  .section .grid { display: grid; grid-template-columns: 1fr 1fr; column-gap: 18px; }
  .section .text { white-space: pre-wrap; line-height: 1.5; font-size: 9.6px; }
  .section-row { display: flex; gap: 9px; align-items: stretch; break-inside: avoid; page-break-inside: avoid; }
  .section-row > .section { flex: 1 1 auto; min-width: 0; margin-bottom: 9px; }
  .section .checks { display: flex; flex-wrap: wrap; gap: 4px 22px; padding: 1px 0; font-size: 9.8px; color: #334155; }
  .section .check { white-space: nowrap; }
  .section .check.on { font-weight: 700; color: #0f172a; }
  .section .check .tick { font-size: 12.5px; line-height: 1; vertical-align: -1px; }
  .section .para { display: grid; grid-template-columns: 150px 1fr; column-gap: 10px; break-inside: avoid; page-break-inside: avoid; }
  .section .para + .para { border-top: 1px solid #e2e8f0; margin-top: 3px; padding-top: 3px; }
  .section .grid + .para { margin-top: 5px; }
  .section .para .k { font-size: 8.8px; font-weight: 700; color: #475569; line-height: 1.5; }
  .section .para .v { white-space: pre-wrap; font-size: 9.6px; line-height: 1.45; color: #0f172a; }
  .empty { color: #64748b; font-style: italic; padding: 5px 0; font-size: 9.4px; }
  .signatures { display: flex; gap: 16px; justify-content: space-between; margin-top: 20px; padding-top: 6px;
                break-inside: avoid; page-break-inside: avoid; }
  .sig { flex: 1; text-align: center; font-size: 9.4px; }
  .sig .name { font-weight: 700; color: #0f172a; min-height: 14px; }
  .sig .line { border-top: 1.4px solid #163663; margin-top: 30px; padding-top: 4px; font-weight: 700; color: #163663; }
  .sig .at { color: #475569; font-size: 8.4px; min-height: 11px; }
  .doc-foot { margin-top: 10px; font-size: 8.2px; color: #475569; border-top: 1px solid #cbd5e1; padding-top: 5px; }

  /* URS (migration 148): a one-item form whose approvals are signed by hand on the printed copy.
     Spacing is a little tighter than the other documents so that a usual URS fits one A4 page. */
  body[data-doc-kind="urs"] .doc-head { padding: 8px 12px; margin-bottom: 9px; }
  body[data-doc-kind="urs"] .company-meta { max-width: 400px; }
  body[data-doc-kind="urs"] .title-block { min-width: 0; max-width: 215px; }
  body[data-doc-kind="urs"] .title-block h1 { font-size: 13px; line-height: 1.3; }
  body[data-doc-kind="urs"] .boxes { margin-bottom: 9px; }
  body[data-doc-kind="urs"] .section { padding: 6px 10px; margin-bottom: 7px; }
  body[data-doc-kind="urs"] table.sub-table td { white-space: pre-wrap; padding: 4px 6px; }
  body[data-doc-kind="urs"] table.sub-table th { padding: 4px 6px; }
  body[data-doc-kind="urs"] .signatures { gap: 9px; margin-top: 10px; padding-top: 0; align-items: flex-start; }
  body[data-doc-kind="urs"] .sig { text-align: left; }
  body[data-doc-kind="urs"] .sig-box { border: 1px solid #94a3b8; border-top: 2.5px solid #163663; border-radius: 4px; padding: 5px 8px 7px; }
  body[data-doc-kind="urs"] .sig-title { font-size: 8.8px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #163663; }
  body[data-doc-kind="urs"] .sig-space { height: 16mm; } /* room for the pen signature */
  body[data-doc-kind="urs"] .sig-field { display: flex; align-items: flex-end; gap: 4px; margin-top: 5px; font-size: 9px;
                                         font-weight: 600; color: #475569; }
  body[data-doc-kind="urs"] .sig-field .fill { flex: 1; min-height: 13px; border-bottom: 1px solid #64748b; padding-left: 2px;
                                               font-weight: 700; color: #0f172a; }
  body[data-doc-kind="urs"] .sig-note { margin-top: 3px; font-size: 8px; font-style: italic; line-height: 1.35; color: #475569; }
`;

export interface RenderOptions {
  /**
   * For the PDF: Chromium draws the page header/footer, so the CSS margin boxes are left out. Not
   * used by the purchase order, whose PDF is its print-view HTML exactly.
   */
  forPdf?: boolean;
  /** When the copy is produced (defaults to now): printed in the footer and the reprint line. */
  now?: Date;
}

function pageHeading(d: DocModel): { left: string; right: string } {
  return {
    left: `${d.company.name} — ${d.title}`,
    right: `${d.docNo} · Dated ${fmtDate(d.docDate)}`,
  };
}

/* Purchase Order A4 rendering lives in ./po-layout.ts. */

const REQ_CSS = `
  * { box-sizing: border-box; }
  html, body { background: #fff; margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #0f172a; font-size: 9.8px; margin: 0;
         -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .reprint { border: 1.5px solid #b91c1c; background: #fef2f2; color: #991b1b; font-weight: 700; padding: 5px 8px; margin-bottom: 6px;
             letter-spacing: 0.35px; font-size: 9.2px; }
  .req-sheet { border: 1.4px solid #163663; display: flex; flex-direction: column; min-height: 266mm; background: #fff; }
  .req-head { display: flex; justify-content: space-between; align-items: center; gap: 14px; padding: 8px 11px;
              border-bottom: 1.2px solid #163663; background: #fff; }
  .logo { height: 52px; width: auto; display: block; flex: none; }
  .req-addr { flex: 1; font-size: 9px; color: #1e293b; line-height: 1.44; max-width: 455px; }
  .req-title { text-align: center; font-size: 15px; font-weight: 800; padding: 5px 8px;
               background: #eef4fb; border-bottom: 1.2px solid #163663; color: #163663; letter-spacing: 0.4px; }
  .req-docstrip { display: flex; justify-content: space-between; align-items: center; padding: 3px 10px;
                  border-bottom: 1.2px solid #163663; font-size: 9px; min-height: 22px; background: #fafcff; }
  .req-status { font-weight: 700; color: #991b1b; }
  .req-docno { font-weight: 700; color: #1e293b; text-align: right; margin-left: auto; }
  table.req-meta { width: 100%; border-collapse: collapse; font-size: 9.4px; border-bottom: 1.4px solid #163663; }
  table.req-meta td { border-right: 1px solid #94a3b8; border-bottom: 1px solid #94a3b8; padding: 5.5px 8px; vertical-align: middle; }
  table.req-meta tr:last-child td { border-bottom: none; }
  table.req-meta td:last-child { border-right: none; }
  table.req-meta td.k { font-weight: 700; width: 17%; text-align: center; white-space: nowrap; color: #1e293b; background: #f8fafc; }
  table.req-meta td.k-hl { background: #dce8f5; color: #163663; }
  table.req-meta td.v { width: 33%; text-align: center; color: #0f172a; }
  table.req-meta td.v-bold { font-weight: 800; }
  .req-lines-wrap { flex: 1; display: flex; flex-direction: column; }
  table.req-lines { width: 100%; border-collapse: collapse; margin: 0; }
  table thead { display: table-header-group; }
  table tr { break-inside: avoid; page-break-inside: avoid; }
  table.req-lines th { background: #163663; color: #fff; font-size: 9.2px; font-weight: 700; padding: 6px 6px;
                       border-bottom: 1.2px solid #163663; border-right: 1px solid #2b4d82; text-align: center; }
  table.req-lines th:last-child { border-right: none; }
  table.req-lines td { padding: 5.5px 7px; border-bottom: 1px solid #cbd5e1; border-right: 1px solid #94a3b8;
                       font-size: 9.3px; color: #0f172a; vertical-align: top; }
  table.req-lines td:last-child { border-right: none; }
  table.req-lines tr.filler td { height: 18px; border-bottom: 1px solid #e2e8f0; }
  table.req-lines tr.totals td { border-top: 1.4px solid #163663; border-bottom: 1.4px solid #163663; font-weight: 800; font-size: 9.6px; background: #e8f0fa; color: #0f172a; }
  th.r, td.r { text-align: right; } th.c, td.c { text-align: center; }
  td.mono { font-family: Consolas, monospace; font-size: 8.9px; font-weight: 600; }
  .sub { font-size: 8.1px; color: #334155; margin-top: 2px; line-height: 1.34; }
  .req-slips { padding: 5px 9px; border-top: 1px solid #cbd5e1; font-size: 8.5px; color: #1e293b; background: #eef4fb; }
  .req-bottom { margin-top: auto; border-top: 1.4px solid #163663; }
  .req-sigs { display: flex; justify-content: space-between; align-items: flex-end; gap: 22px; padding: 15px 20px 12px; }
  .req-sig { flex: 1; text-align: center; font-size: 9.2px; }
  .req-sig-name { font-weight: 700; min-height: 15px; margin-bottom: 4px; color: #0f172a; }
  .req-sig-line { border-top: 1.4px solid #163663; padding-top: 4px; font-weight: 700; color: #163663; line-height: 1.38; }
  .doc-foot { margin-top: 5px; font-size: 8px; color: #475569; display: flex; justify-content: space-between; }
`;

function renderRequisitionHtml(d: DocModel, opts: RenderOptions = {}): string {
  const now = opts.now ?? new Date();
  const reprint = reprintNote(d.print, now);
  const footLeft = `${reprint ? 'REPRINT · ' : ''}${d.docNo} · printed ${fmtDateTime(now)}`;
  const marginBoxes = opts.forPdf ? '' : `
    @bottom-left { content: ${cssString(footLeft)}; font-size: 7.5px; color: #4a5568; font-family: Arial, sans-serif; }
    @bottom-right { content: "Page " counter(page) " of " counter(pages); font-size: 7.5px; color: #4a5568; font-family: Arial, sans-serif; }`;

  const c = d.company;
  const m = d.reqMeta!;
  const contactLine = [c.phone ? `Phone : ${esc(c.phone)}` : '', c.fax ? `Fax : ${esc(c.fax)}` : ''].filter(Boolean).join(' &nbsp; ');

  const rowsHtml = d.lines.rows.map((r) => {
    const specSub = !blank(r.spec) ? `<div class="sub">${esc(String(r.spec))}</div>` : '';
    const qtySub = !blank(r.qty_detail) ? `<div class="sub">${esc(String(r.qty_detail))}</div>` : '';
    const mlnSub = !blank(r.mln) ? `<div class="sub">${esc(String(r.mln))}</div>` : '';
    const remTxt = blank(r.remarks) ? '' : esc(String(r.remarks));
    return `<tr>
      <td class="c">${esc(String(r.sr ?? ''))}</td>
      <td class="c mono">${esc(blank(r.item_code) ? '—' : String(r.item_code))}</td>
      <td>${esc(blank(r.description) ? '—' : String(r.description))}${specSub}</td>
      <td class="c">${esc(fmtQty(r.requested))}${qtySub}</td>
      <td class="c">${esc(blank(r.uom) ? '—' : String(r.uom))}</td>
      <td>${remTxt || (mlnSub ? '' : '—')}${mlnSub}</td>
    </tr>`;
  }).join('');

  const fillerCount = d.lines.rows.length > 0 && d.lines.rows.length < 16 ? Math.max(4, 16 - d.lines.rows.length) : 0;
  const fillerRows = fillerCount > 0
    ? `<tr class="filler">${Array.from({ length: 6 }, () => '<td>&nbsp;</td>').join('')}</tr>`.repeat(fillerCount)
    : '';

  const totQty = d.lines.totals?.requested != null ? fmtQty(d.lines.totals.requested) : '';
  const totSub = !blank(d.lines.totals?.qty_detail) ? `<div class="sub">${esc(String(d.lines.totals!.qty_detail))}</div>` : '';
  const slipsSection = d.sections.find((s) => s.title === 'Issue Slips')?.table;
  const slipsText = slipsSection && slipsSection.rows.length > 0
    ? slipsSection.rows.map((x) => `${String(x.slip ?? '')} (${fmtDate(x.date)} · ${String(x.status ?? '')}${x.by ? ` · ${String(x.by)}` : ''})`).join('; ')
    : '';

  const showStatusFlag = d.status && !String(d.status).toUpperCase().startsWith('APPROVED') && !String(d.status).toUpperCase().includes('ISSUED');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
${PRINT_DOCUMENT_CSP_META}
<title>${esc(d.docNo)}</title>
<style>
  @page { size: A4 portrait; margin: 10mm 9mm 12mm 9mm;${marginBoxes}
  }
${REQ_CSS}
</style>
</head>
<body data-doc-kind="${esc(d.kind)}">
  ${reprint ? `<div class="reprint">${esc(reprint)}</div>` : ''}
  <div class="req-sheet">
    <div class="req-head">
      ${logo(d)}
      <div class="req-addr">
        ${c.address ? `<div>${esc(c.address)}</div>` : ''}
        ${contactLine ? `<div>${contactLine}</div>` : ''}
      </div>
    </div>

    <div class="req-title">${esc(d.title)}</div>

    <div class="req-docstrip">
      <div class="req-status">${showStatusFlag ? `[${esc(d.status!)}]` : ''}</div>
      <div class="req-docno">Doc No. : ${c.reqDocNo ? esc(c.reqDocNo) : ''}</div>
    </div>

    <table class="req-meta">
      <tr>
        <td class="k k-hl">Requisition No. :</td>
        <td class="v v-bold">${esc(d.docNo)}</td>
        <td class="k">Department :</td>
        <td class="v v-bold">${show(m.department)}</td>
      </tr>
      <tr>
        <td class="k">Requisition Date :</td>
        <td class="v v-bold">${esc(fmtShortMonthDate(d.docDate))}</td>
        <td class="k">Cost Center :</td>
        <td class="v v-bold">${show(m.costCentre)}</td>
      </tr>
      <tr>
        <td class="k">Special Instruction :</td>
        <td class="v">${m.specialInstruction ? esc(m.specialInstruction) : ''}</td>
        <td class="k">Prepared By :</td>
        <td class="v v-bold">${show(m.preparedBy)}</td>
      </tr>
    </table>

    <div class="req-lines-wrap">
      ${d.lines.rows.length === 0
        ? `<div class="empty" style="padding:14px 10px;">${esc(d.lines.empty ?? 'This requisition has no lines.')}</div>`
        : `<table class="req-lines lines">
            <thead>
              <tr>
                <th style="width:46px;">Sr. No</th>
                <th style="width:94px;">Item Code</th>
                <th>Item</th>
                <th style="width:92px;">Quantity</th>
                <th style="width:54px;">Unit</th>
                <th style="width:150px;">Remarks</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
              ${fillerRows}
              <tr class="totals">
                <td></td>
                <td></td>
                <td class="r">Total</td>
                <td class="c">${esc(totQty)}${totSub}</td>
                <td></td>
                <td></td>
              </tr>
            </tbody>
          </table>`}
    </div>

    ${slipsText ? `<div class="req-slips"><strong>Issue Slips:</strong> ${esc(slipsText)}</div>` : ''}

    <div class="req-bottom">
      <div class="req-sigs">
        <div class="req-sig">
          <div class="req-sig-name">${m.preparedBy ? esc(m.preparedBy) : ''}</div>
          <div class="req-sig-line">Prepared by<br/>(Name &amp; Sign)</div>
        </div>
        <div class="req-sig">
          <div class="req-sig-name">${m.issuedBy ? esc(m.issuedBy) : ''}</div>
          <div class="req-sig-line">Issued By<br/>(Name &amp; Sign)</div>
        </div>
        <div class="req-sig">
          <div class="req-sig-name">${m.approvedByHod ? esc(m.approvedByHod) : ''}</div>
          <div class="req-sig-line">Approved by HOD<br/>(Name &amp; Sign)</div>
        </div>
      </div>
    </div>
  </div>
  <div class="doc-foot">
    <span>${esc(d.docNo)}${d.status ? ` · ${esc(d.status)}` : ''} · printed ${esc(fmtDateTime(now))}</span>
  </div>
</body>
</html>`;
}

export function renderDocumentHtml(d: DocModel, opts: RenderOptions = {}): string {
  if (d.kind === 'po' && d.poMeta) {
    return renderPurchaseOrderHtml(d);
  }
  if (d.kind === 'requisition' && d.reqMeta) {
    return renderRequisitionHtml(d, opts);
  }
  const now = opts.now ?? new Date();
  const reprint = reprintNote(d.print, now);
  const heading = pageHeading(d);
  const footLeft = `${reprint ? 'REPRINT · ' : ''}${d.docNo} · printed ${fmtDateTime(now)}`;
  const marginBoxes = opts.forPdf ? '' : `
    @top-left { content: ${cssString(heading.left)}; font-size: 7.5px; color: #4a5568; font-family: Arial, sans-serif; }
    @top-right { content: ${cssString(heading.right)}; font-size: 7.5px; color: #4a5568; font-family: Arial, sans-serif; }
    @bottom-left { content: ${cssString(footLeft)}; font-size: 7.5px; color: #4a5568; font-family: Arial, sans-serif; }
    @bottom-right { content: "Page " counter(page) " of " counter(pages); font-size: 7.5px; color: #4a5568; font-family: Arial, sans-serif; }`;
  const c = d.company;
  const contact = [c.phone ? `Phone: ${esc(c.phone)}` : '', c.fax ? `Fax: ${esc(c.fax)}` : ''].filter(Boolean).join(' &nbsp;|&nbsp; ');
  const summary = d.summary
    ? `<div class="summary">
        <div class="words"><h3>Amount in Words</h3>${show(d.summary.words)}</div>
        <div class="amounts">${fieldsHtml(d.summary.fields)}<div class="grand">${fieldsHtml([d.summary.grand])}</div></div>
      </div>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
${PRINT_DOCUMENT_CSP_META}
<title>${esc(d.docNo)}</title>
<style>
  @page { size: A4 portrait; margin: 16mm 11mm 16mm 11mm;${marginBoxes}
  }
${CSS}
</style>
</head>
<body data-doc-kind="${esc(d.kind)}">
  ${reprint ? `<div class="reprint">${esc(reprint)}</div>` : ''}
  <header class="doc-head">
    <div class="company">
      ${logo(d)}
      <div>
        <div class="company-name">${esc(c.name)}</div>
        ${c.tagline ? `<div class="company-meta">${esc(c.tagline)}</div>` : ''}
        <div class="company-meta">${c.address ? esc(c.address) : ''}${contact ? `<br/>${contact}` : ''}${c.gstNo.trim() ? `<br/>GSTIN: ${esc(c.gstNo)}` : ''}</div>
      </div>
    </div>
    <div class="title-block">
      <h1>${esc(d.title)}</h1>
      <div class="no">${esc(d.docNo)}</div>
      <div class="meta">Dated ${esc(fmtDate(d.docDate))}</div>
      ${d.status ? `<div class="meta">Status: ${esc(d.status)}</div>` : ''}
    </div>
  </header>
  <div class="boxes">
    ${d.boxes.map((b) => `<div class="box"><h3>${esc(b.title)}</h3>${fieldsHtml(b.fields)}</div>`).join('')}
  </div>
  ${d.lines.columns.length > 0 ? tableHtml(d.lines, 'lines') : ''}
  ${summary}
  ${sectionsHtml(d.sections)}
  ${d.kind === 'urs' ? handSignaturesHtml(d) : `<div class="signatures">
    ${d.signatures.map((s) => `<div class="sig"><div class="name">${s.name ? esc(s.name) : ''}</div><div class="line">${esc(s.label)}</div><div class="at">${s.at ? esc(fmtDateTime(s.at)) : ''}</div></div>`).join('')}
  </div>`}
  <div class="doc-foot">System-generated ${esc(DOC_KINDS[d.kind].label)} ${esc(d.docNo)} · printed ${esc(fmtDateTime(now))}</div>
</body>
</html>`;
}

/* ── PDF ──────────────────────────────────────────────────────────────────── */

/** A print-ready HTML document as a PDF, laid out by its own @page rules (size, margins, margin boxes). */
export async function printHtmlToPdf(html: string): Promise<Buffer> {
  return withPdfPage(async (page) => {
    await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
    await page.emulateMedia({ media: 'print' });
    return Buffer.from(await page.pdf({ preferCSSPageSize: true, printBackground: true, displayHeaderFooter: false }));
  });
}

export async function renderDocumentPdf(d: DocModel, opts: { now?: Date } = {}): Promise<Buffer> {
  const now = opts.now ?? new Date();
  // The purchase order is printed exactly as previewed and as the browser prints it: the same HTML,
  // with its own CSS page size, margins and "Page N of M" margin boxes (renderPurchaseOrderHtml).
  if (d.kind === 'po' && d.poMeta) return printHtmlToPdf(renderDocumentHtml(d, { now }));
  const html = renderDocumentHtml(d, { forPdf: true, now });
  const heading = pageHeading(d);
  const reprint = d.print.printCount > 0;
  const fullBoxForm = d.kind === 'requisition' && d.reqMeta;
  const bar = 'width:100%;font-size:7.5px;color:#4a5568;font-family:Arial,sans-serif;padding:0 10mm;display:flex;justify-content:space-between;';
  return withPdfPage(async (page) => {
    await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
    await page.emulateMedia({ media: 'print' });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: fullBoxForm
        ? { top: '8mm', bottom: '12mm', left: '9mm', right: '9mm' }
        : { top: '16mm', bottom: '16mm', left: '11mm', right: '11mm' },
      displayHeaderFooter: true,
      headerTemplate: fullBoxForm ? '<div></div>' : `<div style="${bar}"><span>${esc(heading.left)}</span><span>${esc(heading.right)}</span></div>`,
      footerTemplate:
        `<div style="${bar}"><span>${reprint ? 'REPRINT · ' : ''}${esc(d.docNo)} · printed ${esc(fmtDateTime(now))}</span>` +
        '<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>',
    });
    return Buffer.from(pdf);
  });
}

/* ── Excel ────────────────────────────────────────────────────────────────── */

/** The Excel columns of a table: each column, then its sub-value as a column of its own. */
function excelColumns(t: DocTable): { key: string; header: string; kind: CellKind }[] {
  return t.columns.flatMap((c) => [
    { key: c.key, header: c.header, kind: c.kind ?? 'text' },
    ...(c.subKey ? [{ key: c.subKey, header: c.subHeader ?? `${c.header} (detail)`, kind: 'text' as CellKind }] : []),
  ]);
}

function excelValue(v: Cell, kind: CellKind): string | number | null {
  if (blank(v)) return null;
  if (NUMERIC_KINDS.includes(kind) && !Number.isNaN(Number(v))) return Number(v);
  if (kind === 'date' || kind === 'datetime') return formatCell(v, kind);
  return String(v);
}

function writeTable(ws: ExcelJS.Worksheet, t: DocTable): void {
  const cols = excelColumns(t);
  if (t.rows.length === 0) {
    ws.addRow([t.empty ?? 'Nothing recorded.']);
    return;
  }
  const head = ws.addRow(cols.map((c) => c.header));
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A3A6B' } }; });
  for (const r of t.rows) {
    const row = ws.addRow(cols.map((c) => excelValue(r[c.key] ?? null, c.kind)));
    cols.forEach((c, i) => {
      if (c.kind === 'qty') row.getCell(i + 1).numFmt = '#,##0.###';
      if (c.kind === 'money') row.getCell(i + 1).numFmt = '#,##0.00';
      if (c.kind === 'rate') row.getCell(i + 1).numFmt = '#,##0.00##';
    });
  }
  if (t.totals) {
    const totals = t.totals;
    const row = ws.addRow(cols.map((c, i) => (totals[c.key] == null ? (i === 0 ? 'Total' : null) : excelValue(totals[c.key]!, c.kind))));
    row.font = { bold: true };
  }
}

export async function renderDocumentXlsx(d: DocModel, opts: { now?: Date } = {}): Promise<Buffer> {
  const now = opts.now ?? new Date();
  const wb = new ExcelJS.Workbook();
  wb.creator = d.company.name;
  wb.created = now;
  // Excel allows 31 characters; "User Requirement Specification (URS)" cut there ends in a space.
  const ws = wb.addWorksheet(d.title.slice(0, 31).trim());
  const bold = (r: ExcelJS.Row, size?: number) => { r.font = { bold: true, ...(size ? { size } : {}) }; };

  bold(ws.addRow([d.company.name]), 14);
  if (d.company.address) ws.addRow([d.company.address]);
  const contact = [d.company.phone ? `Phone: ${d.company.phone}` : '', d.company.fax ? `Fax: ${d.company.fax}` : ''].filter(Boolean).join(' | ');
  if (contact) ws.addRow([contact]);
  if (d.company.gstNo.trim()) ws.addRow(['GSTIN', d.company.gstNo]);
  ws.addRow([]);
  bold(ws.addRow([d.title, d.docNo]), 12);
  ws.addRow(['Date', fmtDate(d.docDate)]);
  if (d.status) ws.addRow(['Status', d.status]);
  const reprint = reprintNote(d.print, now);
  ws.addRow(['Copy', reprint ?? 'Original (never printed before)']);
  ws.addRow(['Generated', fmtDateTime(now)]);

  for (const b of d.boxes) {
    ws.addRow([]);
    bold(ws.addRow([b.title]));
    for (const [k, v] of b.fields) ws.addRow([k, blank(v) ? '—' : v]);
  }

  if (d.lines.columns.length > 0) {
    ws.addRow([]);
    bold(ws.addRow(['Lines']));
    writeTable(ws, d.lines);
  }

  if (d.summary) {
    ws.addRow([]);
    for (const [k, v] of [...d.summary.fields, d.summary.grand]) ws.addRow([k, blank(v) ? '—' : v]);
    if (d.summary.words) ws.addRow(['Amount in words', d.summary.words]);
  }

  for (const s of d.sections) {
    ws.addRow([]);
    bold(ws.addRow([s.title]));
    for (const [k, v] of s.fields ?? []) ws.addRow([k, blank(v) ? '—' : v]);
    for (const c of s.checks ?? []) ws.addRow([c.label, `${tick(c.checked)} ${c.checked ? 'Yes' : 'No'}`]);
    for (const [k, v] of s.paragraphs ?? []) ws.addRow([k, blank(v) ? '—' : v]);
    if (s.text && s.text.trim()) ws.addRow([s.text]);
    if (s.table) writeTable(ws, s.table);
  }

  ws.addRow([]);
  bold(ws.addRow(['Signatures']));
  // A note column only when a box carries one (the URS HOD box: its approval in the ERP).
  const notes = d.signatures.some((s) => s.note);
  bold(ws.addRow(['Role', 'Name', 'Date', ...(notes ? ['Note'] : [])]));
  for (const s of d.signatures) ws.addRow([s.label, s.name ?? '', s.at ? fmtDateTime(s.at) : '', ...(notes ? [s.note ?? ''] : [])]);

  ws.columns.forEach((col, i) => { col.width = i === 0 ? 24 : i === 2 ? 38 : 16; });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
