import { formatIndian } from '../../domain/money.js';
import type { CompanySettings } from '../../domain/company.js';
import { escapeHtml as esc, PRINT_DOCUMENT_CSP_META } from '../../core/html.js';

export interface NrgpPrintLine {
  line_no: number;
  item_code: string;
  item_name: string;
  item_description: string;
  item_specification: string;
  uom_code: string | null;
  qty: string | number;
  remarks: string;
}

export interface NrgpPrintData {
  nrgp_no: string;
  financial_year: string;
  nrgp_date: string | Date;
  nrgp_time: string;
  status: string;
  party_name: string;
  party_address: string;
  party_contact: string;
  department_name: string;
  vehicle_no: string;
  reason: string;
  remarks: string;
  created_by_name: string | null;
  approved_by_name: string | null;
  issued_by_name: string | null;
  cancel_reason: string;
  lines: NrgpPrintLine[];
  company: CompanySettings;
}

const fmtDate = (d: string | Date | null): string => {
  if (!d) return '—';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

export function renderNrgpHtml(d: NrgpPrintData): string {
  const totalQty = d.lines.reduce((s, l) => s + Number(l.qty || 0), 0);
  const rows = d.lines
    .map(
      (l) => `
      <tr>
        <td class="c">${l.line_no}</td>
        <td class="code">${esc(l.item_code)}</td>
        <td>
          <strong>${esc(l.item_name || l.item_description)}</strong>
          ${l.item_description && l.item_description !== l.item_name ? `<div class="muted">${esc(l.item_description)}</div>` : ''}
          ${l.item_specification ? `<div class="spec">${esc(l.item_specification)}</div>` : ''}
        </td>
        <td class="c">${esc(l.uom_code) || '—'}</td>
        <td class="r strong">${formatIndian(l.qty, 3)}</td>
        <td>${esc(l.remarks)}</td>
      </tr>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  ${PRINT_DOCUMENT_CSP_META}
  <title>Non-Returnable Gate Pass - ${esc(d.nrgp_no)}</title>
  <style>
    body { font-family: "Segoe UI", Roboto, Arial, sans-serif; margin: 24px; color: #0f172a; font-size: 12px; }
    .hdr { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0b2a4a; padding-bottom: 10px; margin-bottom: 14px; }
    .brand { font-size: 18px; font-weight: 800; color: #0b2a4a; letter-spacing: 0.3px; }
    .doc-title { font-size: 15px; font-weight: 700; color: #1e5b8c; text-transform: uppercase; margin-top: 2px; }
    .meta { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    .meta td { padding: 5px 8px; border: 1px solid #cbd5e1; vertical-align: top; }
    .meta td.lbl { width: 16%; font-weight: 600; background: #f8fafc; color: #334155; }
    table.items { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    table.items th { background: #0b2a4a; color: #fff; padding: 7px 8px; border: 1px solid #0b2a4a; font-size: 11px; text-align: left; }
    table.items th.r, table.items td.r { text-align: right; }
    table.items th.c, table.items td.c { text-align: center; }
    table.items td { padding: 6px 8px; border: 1px solid #cbd5e1; vertical-align: top; }
    .code { font-family: monospace; font-weight: 600; }
    .strong { font-weight: 700; }
    .muted { color: #475569; font-size: 11px; margin-top: 2px; }
    .spec { color: #64748b; font-size: 10.5px; margin-top: 2px; white-space: pre-wrap; }
    .cancelled { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; padding: 8px 10px; border-radius: 4px; margin-bottom: 12px; font-weight: 600; }
    .sigs { display: flex; justify-content: space-between; margin-top: 34px; gap: 20px; }
    .sig-box { flex: 1; border-top: 1px solid #475569; padding-top: 6px; text-align: center; font-size: 11px; color: #334155; }
  </style>
</head>
<body>
  <div class="hdr">
    <div>
      <div class="brand">${esc(d.company.name)}</div>
      <div class="muted">${esc(d.company.address)}</div>
      <div class="doc-title">Non-Returnable Gate Pass (NRGP)</div>
    </div>
    <div style="text-align:right">
      <div style="font-size:15px;font-weight:800;font-family:monospace">${esc(d.nrgp_no)}</div>
      <div class="muted">Date: ${esc(fmtDate(d.nrgp_date))} ${esc(d.nrgp_time)}</div>
      <div class="muted">FY: ${esc(d.financial_year)} · Status: <strong>${esc(d.status)}</strong></div>
    </div>
  </div>
  ${d.status === 'CANCELLED' ? `<div class="cancelled">CANCELLED${d.cancel_reason ? ` — Reason: ${esc(d.cancel_reason)}` : ''}</div>` : ''}
  <table class="meta">
    <tr>
      <td class="lbl">Party / Recipient</td><td>${esc(d.party_name)}</td>
      <td class="lbl">Department</td><td>${esc(d.department_name) || '—'}</td>
    </tr>
    <tr>
      <td class="lbl">Contact / Phone</td><td>${esc(d.party_contact) || '—'}</td>
      <td class="lbl">Vehicle No.</td><td>${esc(d.vehicle_no) || '—'}</td>
    </tr>
    <tr>
      <td class="lbl">Address</td><td>${esc(d.party_address) || '—'}</td>
      <td class="lbl">Reason / Purpose</td><td>${esc(d.reason) || '—'}</td>
    </tr>
    ${d.remarks ? `<tr><td class="lbl">Remarks</td><td colspan="3">${esc(d.remarks)}</td></tr>` : ''}
  </table>
  <table class="items">
    <thead>
      <tr>
        <th class="c" style="width:40px">#</th>
        <th style="width:120px">Item Code</th>
        <th>Item Name & Specification</th>
        <th class="c" style="width:65px">UOM</th>
        <th class="r" style="width:95px">Qty</th>
        <th style="width:160px">Remarks</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
    <tfoot>
      <tr>
        <td colspan="4" class="r strong">Total Quantity (${d.lines.length} item(s))</td>
        <td class="r strong">${formatIndian(totalQty, 3)}</td>
        <td />
      </tr>
    </tfoot>
  </table>
  <div class="sigs">
    <div class="sig-box">Prepared By<br/>${esc(d.created_by_name) || '—'}</div>
    <div class="sig-box">Approved By<br/>${esc(d.approved_by_name) || '—'}</div>
    <div class="sig-box">Store / Gate Issue<br/>${esc(d.issued_by_name) || '—'}</div>
    <div class="sig-box">Receiver's Signature</div>
  </div>
</body>
</html>`;
}
