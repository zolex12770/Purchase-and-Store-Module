/**
 * Purchase Indent document — ONE HTML template consumed for in-app Preview,
 * Print, and server-rendered PDF (Playwright).
 */
import { formatIndian } from '../../domain/money.js';
import { amountInWords } from '../../domain/numberToWords.js';
import type { CompanySettings } from '../../domain/company.js';

export interface IndentDocumentLine {
  line_no: number;
  item_code: string;
  item_description: string;
  item_specification: string;
  hsn_code?: string | null;
  indent_qty: string;
  uom_code: string | null;
  estimated_rate: string | null;
  estimated_value: string;
  required_by_date: string | null;
  department_name: string | null;
  cost_centre_name: string | null;
  remarks?: string | null;
}

export interface IndentDocumentData {
  indent_no: string;
  indent_date: string;
  indent_time?: string | null;
  status: string;
  indent_type_name: string | null;
  department_name: string | null;
  cost_centre_name: string | null;
  suggested_supplier_name: string | null;
  requested_by_name: string | null;
  requested_by_code: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  required_by_date: string | null;
  remarks: string;
  total_qty: string;
  total_estimated_value: string;
  lines: IndentDocumentLine[];
  company: CompanySettings;
}

const esc = (s: string | null | undefined): string =>
  (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const fmtDate = (d: string | null): string => {
  if (!d) return '—';
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const money = (v: string | number | null): string => (v == null || Number(v) === 0 ? '—' : `Rs. ${formatIndian(v)}`);
const qty = (v: string | number | null): string => (v == null ? '—' : formatIndian(v, 2).replace(/\.00$/, ''));

const LOGO_SVG_FALLBACK = `
<svg width="44" height="44" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
  <path d="M8 8 L28 32 L8 56" fill="none" stroke="#6b7280" stroke-width="9" stroke-linecap="square"/>
  <path d="M56 8 L36 32 L56 56" fill="none" stroke="#7a1530" stroke-width="9" stroke-linecap="square"/>
</svg>`;

function logoMarkup(company: CompanySettings): string {
  return company.logoDataUri
    ? `<img src="${esc(company.logoDataUri)}" alt="${esc(company.brand) || 'Logo'}" style="height:44px; width:auto; display:block;" />`
    : LOGO_SVG_FALLBACK;
}

export function renderIndentDocumentHtml(d: IndentDocumentData): string {
  const rows = d.lines.map((l) => `
    <tr>
      <td class="c">${l.line_no}</td>
      <td class="l mono">${esc(l.item_code)}</td>
      <td class="l">
        <div class="item-desc">${esc(l.item_description)}</div>
        ${l.item_specification ? `<div class="item-spec">${esc(l.item_specification)}</div>` : ''}
        ${l.hsn_code ? `<div class="item-hsn">HSN/SAC: ${esc(l.hsn_code)}</div>` : ''}
        ${l.department_name ? `<div class="item-dept">Dept: ${esc(l.department_name)}${l.cost_centre_name ? ` · ${esc(l.cost_centre_name)}` : ''}</div>` : ''}
        ${l.remarks ? `<div class="item-remarks"><strong>Note:</strong> ${esc(l.remarks)}</div>` : ''}
      </td>
      <td class="c">${fmtDate(l.required_by_date)}</td>
      <td class="r strong">${qty(l.indent_qty)}</td>
      <td class="c">${esc(l.uom_code) || '—'}</td>
      <td class="r">${money(l.estimated_rate)}</td>
      <td class="r strong">${money(l.estimated_value)}</td>
    </tr>`).join('');

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${esc(d.indent_no)}</title>
<style>
  @page { size: A4; margin: 14mm 12mm; }
  * { box-sizing: border-box; }
  body {
    font-family: 'Segoe UI', Arial, sans-serif; color: #1a2233; font-size: 10.5px;
    margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2.5px solid #1a3a6b; padding-bottom: 10px; margin-bottom: 14px; }
  .brand-row { display: flex; gap: 11px; align-items: center; }
  .brand-name { font-size: 19px; font-weight: 800; color: #1a3a6b; letter-spacing: 0.3px; line-height: 1; }
  .brand-tagline { font-size: 8px; color: #7a1530; font-weight: 700; letter-spacing: 0.5px; text-transform: uppercase; margin-top: 2px; }
  .company-name { font-size: 11.5px; font-weight: 700; color: #1a3a6b; letter-spacing: 0.2px; }
  .company-meta { font-size: 9.5px; color: #4a5568; margin-top: 3px; line-height: 1.5; max-width: 320px; }
  .doc-title { text-align: right; }
  .doc-title h1 { font-size: 17px; margin: 0; color: #1a3a6b; letter-spacing: 1px; }
  .doc-title .doc-no { font-size: 12px; font-weight: 700; margin-top: 4px; }
  .doc-title .doc-date { font-size: 9.5px; color: #4a5568; margin-top: 2px; }
  .doc-title .doc-status { font-size: 10px; font-weight: 700; color: #7a1530; margin-top: 3px; letter-spacing: 0.3px; }

  .info-grid { display: flex; gap: 14px; margin-bottom: 14px; }
  .info-box { flex: 1; border: 1px solid #d5dbe5; border-radius: 4px; padding: 9px 11px; }
  .info-box h3 { font-size: 9px; text-transform: uppercase; letter-spacing: 0.6px; color: #6b7690; margin: 0 0 6px; border-bottom: 1px solid #eceff4; padding-bottom: 4px; }
  .info-row { display: flex; justify-content: space-between; font-size: 9.8px; padding: 1.5px 0; }
  .info-row .k { color: #6b7690; }
  .info-row .v { font-weight: 600; text-align: right; }

  table.items { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
  table.items thead { display: table-header-group; }
  table.items tr { page-break-inside: avoid; }
  table.items th {
    background: #1a3a6b; color: #fff; font-size: 8.6px; text-transform: uppercase; letter-spacing: 0.4px;
    padding: 6px 6px; text-align: left; border: 1px solid #1a3a6b;
  }
  table.items th.r, table.items td.r { text-align: right; }
  table.items th.c, table.items td.c { text-align: center; }
  table.items td { padding: 6px 6px; border: 1px solid #e1e5ee; vertical-align: top; font-size: 9.6px; page-break-inside: avoid; }
  table.items tr:nth-child(even) td { background: #f7f9fc; }
  .mono { font-family: 'Consolas', monospace; font-size: 9px; }
  .item-desc { font-weight: 600; }
  .item-spec, .item-dept, .item-hsn, .item-remarks { font-size: 8.4px; color: #6b7690; margin-top: 2px; }
  .item-remarks { color: #854d0e; }
  .strong { font-weight: 700; }

  .bottom { display: flex; justify-content: space-between; gap: 16px; margin-bottom: 14px; page-break-inside: avoid; }
  .words-box { flex: 1; border: 1px solid #d5dbe5; border-radius: 4px; padding: 9px 11px; font-size: 9.5px; align-self: flex-start; }
  .words-box h3 { font-size: 9px; text-transform: uppercase; letter-spacing: 0.6px; color: #6b7690; margin: 0 0 5px; }
  .totals { width: 260px; border: 1px solid #d5dbe5; border-radius: 4px; overflow: hidden; }
  .totals table { width: 100%; border-collapse: collapse; }
  .totals-label { padding: 5px 10px; font-size: 9.6px; color: #4a5568; }
  .totals-value { padding: 5px 10px; font-size: 9.6px; text-align: right; font-weight: 600; }
  .totals tr.grand td { background: #1a3a6b; color: #fff; font-size: 12.5px; font-weight: 700; padding: 8px 10px; }

  .footer { border-top: 1px solid #d5dbe5; padding-top: 10px; display: flex; justify-content: space-between; align-items: flex-end; page-break-inside: avoid; }
  .signature-box { display: flex; gap: 40px; }
  .signature { text-align: center; font-size: 9.5px; }
  .signature .name { font-weight: 600; min-height: 14px; }
  .signature .line { border-top: 1px solid #1a2233; width: 140px; margin-top: 28px; padding-top: 4px; }
</style>
</head>
<body>
  <div class="header">
    <div>
      <div class="brand-row">
        ${logoMarkup(d.company)}
        ${!d.company.logoDataUri ? `
        <div>
          <div class="brand-name">${esc(d.company.brand) || 'ZOLEX'}</div>
          ${d.company.tagline ? `<div class="brand-tagline">${esc(d.company.tagline)}</div>` : ''}
        </div>` : ''}
      </div>
      <div class="company-name" style="margin-top: 6px;">${esc(d.company.name)}</div>
      <div class="company-meta">
        ${d.company.address ? esc(d.company.address) + '<br/>' : ''}
        ${[d.company.phone ? `Phone: ${esc(d.company.phone)}` : '', d.company.fax ? `Fax: ${esc(d.company.fax)}` : ''].filter(Boolean).join(' &nbsp;|&nbsp; ')}
        ${d.company.gstNo ? `<br/>GSTIN: ${esc(d.company.gstNo)}` : ''}
      </div>
    </div>
    <div class="doc-title">
      <h1>PURCHASE INDENT</h1>
      <div class="doc-no">${esc(d.indent_no)}</div>
      <div class="doc-date">Dated ${fmtDate(d.indent_date)}</div>
      <div class="doc-status">${esc(d.status)}</div>
    </div>
  </div>

  <div class="info-grid">
    <div class="info-box">
      <h3>Origin & Department</h3>
      <div class="info-row"><span class="k">Indent Type</span><span class="v">${esc(d.indent_type_name) || '—'}</span></div>
      <div class="info-row"><span class="k">Department</span><span class="v">${esc(d.department_name) || '—'}</span></div>
      <div class="info-row"><span class="k">Cost Centre</span><span class="v">${esc(d.cost_centre_name) || '—'}</span></div>
      <div class="info-row"><span class="k">Suggested Supplier</span><span class="v">${esc(d.suggested_supplier_name) || '—'}</span></div>
    </div>
    <div class="info-box">
      <h3>Request Details</h3>
      <div class="info-row"><span class="k">Requested By</span><span class="v">${esc(d.requested_by_name) || '—'}${d.requested_by_code ? ` (${esc(d.requested_by_code)})` : ''}</span></div>
      <div class="info-row"><span class="k">Required By Date</span><span class="v">${fmtDate(d.required_by_date)}</span></div>
      <div class="info-row"><span class="k">Approved By</span><span class="v">${esc(d.approved_by_name) || '—'}${d.approved_at ? ` on ${fmtDate(d.approved_at)}` : ''}</span></div>
    </div>
  </div>

  <table class="items">
    <thead>
      <tr>
        <th style="width:26px;">Sr</th>
        <th style="width:100px;">Item Code</th>
        <th>Description</th>
        <th class="c" style="width:75px;">Req. By</th>
        <th class="r" style="width:60px;">Indent Qty</th>
        <th class="c" style="width:40px;">Unit</th>
        <th class="r" style="width:75px;">Est. Rate</th>
        <th class="r" style="width:85px;">Est. Value</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>

  <div class="bottom">
    <div class="words-box">
      <h3>Estimated Value in Words</h3>
      ${Number(d.total_estimated_value) > 0 ? esc(amountInWords(Number(d.total_estimated_value))) : '—'}
      ${d.remarks ? `<div class="item-remarks" style="margin-top:8px;"><strong>Remarks:</strong> ${esc(d.remarks)}</div>` : ''}
    </div>
    <div class="totals">
      <table>
        <tr><td class="totals-label">Total Items</td><td class="totals-value">${d.lines.length}</td></tr>
        <tr><td class="totals-label">Total Qty</td><td class="totals-value">${qty(d.total_qty)}</td></tr>
        <tr class="grand"><td>Estimated Total</td><td class="totals-value" style="color:#fff;">${money(d.total_estimated_value)}</td></tr>
      </table>
    </div>
  </div>

  <div class="footer">
    <div style="font-size: 8.4px; color: #6b7690;">
      This is a system-generated Purchase Indent.
    </div>
    <div class="signature-box">
      <div class="signature">
        <div class="name">${esc(d.requested_by_name) || ''}</div>
        <div class="line">Requested By</div>
      </div>
      <div class="signature">
        <div class="name">${esc(d.approved_by_name) || ''}</div>
        <div class="line">Approved By (HOD)</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}
