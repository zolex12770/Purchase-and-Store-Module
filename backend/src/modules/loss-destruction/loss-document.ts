import { formatIndian } from '../../domain/money.js';
import type { CompanySettings } from '../../domain/company.js';
import { escapeHtml as esc, PRINT_DOCUMENT_CSP_META } from '../../core/html.js';

export interface LossPrintLine {
  line_no: number;
  item_code: string;
  item_name: string;
  item_description: string;
  item_specification: string;
  uom_code: string | null;
  qty: string | number;
  estimated_value: string | number;
  reason: string;
  rack_code?: string | null;
}

export interface LossPrintData {
  loss_no: string;
  financial_year: string;
  entry_date: string | Date;
  entry_time: string;
  loss_type: string;
  status: string;
  stock_deducted: boolean;
  department_name: string;
  responsible_person: string;
  reason: string;
  remarks: string;
  created_by_name: string | null;
  approved_by_name: string | null;
  rejected_by_name: string | null;
  rejection_reason: string;
  lines: LossPrintLine[];
  company: CompanySettings;
}

const fmtDate = (d: string | Date | null): string => {
  if (!d) return '—';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

export function renderLossDestructionHtml(d: LossPrintData): string {
  const totalQty = d.lines.reduce((s, l) => s + Number(l.qty || 0), 0);
  const totalVal = d.lines.reduce((s, l) => s + Number(l.estimated_value || 0), 0);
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
        <td class="c">${esc(l.rack_code) || '—'}</td>
        <td class="c">${esc(l.uom_code) || '—'}</td>
        <td class="r strong">${formatIndian(l.qty, 3)}</td>
        <td class="r">${formatIndian(l.estimated_value, 2)}</td>
        <td>${esc(l.reason)}</td>
      </tr>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  ${PRINT_DOCUMENT_CSP_META}
  <title>Stock Loss & Destruction - ${esc(d.loss_no)}</title>
  <style>
    body { font-family: "Segoe UI", Roboto, Arial, sans-serif; margin: 24px; color: #0f172a; font-size: 12px; }
    .hdr { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #7f1d1d; padding-bottom: 10px; margin-bottom: 14px; }
    .brand { font-size: 18px; font-weight: 800; color: #0b2a4a; }
    .doc-title { font-size: 15px; font-weight: 700; color: #991b1b; text-transform: uppercase; margin-top: 2px; }
    .meta { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    .meta td { padding: 5px 8px; border: 1px solid #cbd5e1; vertical-align: top; }
    .meta td.lbl { width: 17%; font-weight: 600; background: #f8fafc; color: #334155; }
    table.items { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    table.items th { background: #7f1d1d; color: #fff; padding: 7px 8px; border: 1px solid #7f1d1d; font-size: 11px; text-align: left; }
    table.items th.r, table.items td.r { text-align: right; }
    table.items th.c, table.items td.c { text-align: center; }
    table.items td { padding: 6px 8px; border: 1px solid #cbd5e1; vertical-align: top; }
    .code { font-family: monospace; font-weight: 600; }
    .strong { font-weight: 700; }
    .muted { color: #475569; font-size: 11px; margin-top: 2px; }
    .spec { color: #64748b; font-size: 10.5px; margin-top: 2px; white-space: pre-wrap; }
    .note { background: #fffbeb; border: 1px solid #fde68a; padding: 8px 10px; border-radius: 4px; margin-bottom: 12px; }
    .sigs { display: flex; justify-content: space-between; margin-top: 34px; gap: 20px; }
    .sig-box { flex: 1; border-top: 1px solid #475569; padding-top: 6px; text-align: center; font-size: 11px; color: #334155; }
  </style>
</head>
<body>
  <div class="hdr">
    <div>
      <div class="brand">${esc(d.company.name)}</div>
      <div class="muted">${esc(d.company.address)}</div>
      <div class="doc-title">Loss & Destruction Report</div>
    </div>
    <div style="text-align:right">
      <div style="font-size:15px;font-weight:800;font-family:monospace">${esc(d.loss_no)}</div>
      <div class="muted">Date: ${esc(fmtDate(d.entry_date))} ${esc(d.entry_time)}</div>
      <div class="muted">Type: <strong>${esc(d.loss_type)}</strong> · Status: <strong>${esc(d.status)}</strong></div>
    </div>
  </div>
  ${!d.stock_deducted ? `<div class="note"><strong>Stock Notice:</strong> Inventory is adjusted strictly after formal approval. Stock has ${d.status === 'REJECTED' ? 'NOT' : 'not yet'} been deducted for this entry.</div>` : ''}
  <table class="meta">
    <tr>
      <td class="lbl">Department</td><td>${esc(d.department_name) || '—'}</td>
      <td class="lbl">Responsible Person</td><td>${esc(d.responsible_person) || '—'}</td>
    </tr>
    <tr>
      <td class="lbl">Primary Reason</td><td colspan="3">${esc(d.reason) || '—'}</td>
    </tr>
    ${d.remarks ? `<tr><td class="lbl">Remarks</td><td colspan="3">${esc(d.remarks)}</td></tr>` : ''}
    ${d.rejection_reason ? `<tr><td class="lbl">Rejection Reason</td><td colspan="3">${esc(d.rejection_reason)}</td></tr>` : ''}
  </table>
  <table class="items">
    <thead>
      <tr>
        <th class="c" style="width:36px">#</th>
        <th style="width:110px">Item Code</th>
        <th>Item Name & Specification</th>
        <th class="c" style="width:80px">Rack</th>
        <th class="c" style="width:60px">UOM</th>
        <th class="r" style="width:85px">Qty</th>
        <th class="r" style="width:95px">Est. Value</th>
        <th style="width:140px">Line Reason</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
    <tfoot>
      <tr>
        <td colspan="5" class="r strong">Total (${d.lines.length} item(s))</td>
        <td class="r strong">${formatIndian(totalQty, 3)}</td>
        <td class="r strong">${formatIndian(totalVal, 2)}</td>
        <td />
      </tr>
    </tfoot>
  </table>
  <div class="sigs">
    <div class="sig-box">Recorded By<br/>${esc(d.created_by_name) || '—'}</div>
    <div class="sig-box">${d.status === 'REJECTED' ? 'Rejected By' : 'Approved By'}<br/>${esc(d.status === 'REJECTED' ? d.rejected_by_name : d.approved_by_name) || 'Pending'}</div>
    <div class="sig-box">Store / Accounts Sign-off</div>
  </div>
</body>
</html>`;
}
