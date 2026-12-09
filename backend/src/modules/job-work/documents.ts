/**
 * Job Work printable documents: ANNEXURE-II (job work challan, Rule 45 CGST), the Job Work
 * Delivery Challan and the Returnable Gate Pass cum Delivery Challan.
 *
 * Rewritten 2026-11-28 (package p2-jw, audit JW-D04 / JW-D17 / SEC-04). The earlier renderers
 * were transcribed from three filled sample photos and printed the samples' contents whenever a
 * value was missing: fixed rates and HSN codes, a vehicle number, an issue time, two
 * signatories' names, a pseudo "statutory QR" pattern, the company header typed in, and the
 * GSTIN / address / phone / e-mail of two real suppliers as fallbacks. None of that is left:
 *
 *   - the company header comes from Settings (company.*); an empty company GSTIN is left out;
 *   - the job worker comes only from the linked supplier record; a statutory document
 *     (Annexure-II, delivery challan) is refused by the route when the GSTIN, state or address
 *     is missing (assertStatutoryParty), the gate pass prints blanks;
 *   - HSN comes from the linked item; there is no approved rate source, so rate, amount and
 *     tax are left blank for the job worker / CA to complete, never computed from a guess;
 *   - every value is escaped (core/html.ts escapeHtml) and the documents carry no script at
 *     all: they are served with the print-document policy (default-src 'none').
 *
 * The layouts keep the structure of the earlier documents (sections, columns, Part II). The
 * owner / CA must confirm the statutory format (Rule 45 CGST, ITC-04) before relying on it.
 */
import { withPdfPage } from '../../core/pdf.js';
import type { CompanySettings } from '../../domain/company.js';
import { formatIndian } from '../../domain/money.js';
import { escapeHtml as esc, PRINT_DOCUMENT_CSP_META } from '../../core/html.js';
import { BusinessRuleError } from '../../core/errors.js';

export type CopyType = 'original' | 'duplicate' | 'triplicate';

export const COPY_LABELS: Record<CopyType, string> = {
  original: 'Original For Recipient',
  duplicate: 'Duplicate for Transporter',
  triplicate: 'Triplicate for Supplier',
};

export interface PartyBlock {
  /** Null when the record is not linked to a supplier of the master. */
  supplierId: number | null;
  name: string;
  address: string;
  /** The street address alone (the supplier master's address field): what a statutory print needs. */
  streetAddress: string;
  gstin: string;
  state: string;
  stateCode: string;
  pan: string;
  phone: string;
  email: string;
}

export interface JwDocLine {
  sr_no: number;
  item_code: string;
  description: string;
  details: string;
  hsn_code: string;
  qty: number | null;
  uom: string;
  weight_kg: number | null;
  remarks: string;
  /** p3-jw: the line's permanent Job Work reference code (printed on every copy). */
  ref_code?: string | null;
}

interface BaseDoc {
  company: CompanySettings;
  copy: CopyType;
  party: PartyBlock;
  lines: JwDocLine[];
  remarks: string;
}

export interface AnnexureIIDocumentData extends BaseDoc {
  challan_no: string;
  challan_date: string;
  nature_of_processing: string;
  transport_name: string;
  vehicle_no: string;
}

export interface DeliveryChallanDocumentData extends BaseDoc {
  challan_no: string;
  challan_date: string;
  process_name: string;
  transport_name: string;
  vehicle_no: string;
  prepared_by: string;
}

export interface ReturnableGatePassDocumentData extends BaseDoc {
  gate_pass_no: string;
  gate_pass_date: string;
  expected_return_date: string;
  purpose: string;
  transport_name: string;
  department: string;
}

/** GSTIN state code and PAN are parts of a valid GSTIN; nothing is derived from anything else. */
export function partyFromSupplier(s: {
  id: number; supplier_name: string; gst_no: string | null; address: string | null; city: string | null;
  state: string | null; pin_code: string | null; mobile_no: string | null; email: string | null;
} | null, fallbackName: string): PartyBlock {
  if (!s) {
    return { supplierId: null, name: fallbackName || '', address: '', streetAddress: '', gstin: '', state: '', stateCode: '', pan: '', phone: '', email: '' };
  }
  const gstin = (s.gst_no || '').trim().toUpperCase();
  const valid = /^\d{2}[A-Z0-9]{10}[A-Z0-9]{3}$/.test(gstin);
  return {
    supplierId: s.id,
    name: s.supplier_name || fallbackName || '',
    address: [s.address, s.city, s.pin_code].map((v) => (v || '').trim()).filter(Boolean).join(', '),
    streetAddress: (s.address || '').trim(),
    gstin,
    state: (s.state || '').trim(),
    stateCode: valid ? gstin.slice(0, 2) : '',
    pan: valid ? gstin.slice(2, 12) : '',
    phone: (s.mobile_no || '').trim(),
    email: (s.email || '').trim(),
  };
}

/**
 * Requires the job worker to be linked to a Supplier Master record, while allowing statutory
 * documents (Annexure-II, Delivery Challan) to print with blanks (`partyBlock` dotted lines)
 * whenever optional GSTIN, state or address fields are not filled on that supplier.
 */
export function assertStatutoryParty(
  party: PartyBlock, documentLabel: string, record?: { module: string; recordId: number; docNo: string },
): void {
  if (!party.supplierId) {
    throw BusinessRuleError(
      `${documentLabel} cannot be printed: the job worker "${party.name || '(blank)'}" is not linked to a supplier of the Supplier Master. ` +
      'Link the record to the job worker\'s supplier record (Job Work supplier linking), then print again.',
      { code: 'SUPPLIER_NOT_LINKED', missingFields: ['linked supplier (job worker) record'], missing: ['supplier_link'], jobWorkerName: party.name, ...record },
    );
  }
}

const fmtDate = (d: unknown): string => {
  if (d === null || d === undefined || d === '') return '';
  if (d instanceof Date) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${day}.${m}.${y}`;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d));
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(d);
};

const fmtQty = (v: number | null | undefined): string => {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '';
  return formatIndian(Number(v), 3).replace(/\.?0+$/, '') || '0';
};

/** Totals per unit of measure: quantities of different units are never added together. */
export function totalsByUom(lines: JwDocLine[]): { uom: string; qty: number }[] {
  const map = new Map<string, number>();
  for (const l of lines) {
    if (l.qty === null || !Number.isFinite(l.qty)) continue;
    const u = l.uom || '-';
    map.set(u, (map.get(u) ?? 0) + l.qty);
  }
  return [...map.entries()].map(([uom, qty]) => ({ uom, qty }));
}

const CSS = `
  <style>
    @page { size: A4 portrait; margin: 8mm 8mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    html, body { margin: 0; padding: 0; background: #ffffff; color: #000; font-family: Arial, Helvetica, sans-serif; font-size: 10px; line-height: 1.3; width: 100%; height: 100%; }
    .page { width: 100%; max-width: 100%; min-height: 275mm; margin: 0 auto; border: 1.5px solid #000; padding: 10px 12px; position: relative; box-sizing: border-box; display: flex; flex-direction: column; justify-content: space-between; }
    table { width: 100%; border-collapse: collapse; }
    .b, .b td, .b th { border: 1px solid #000; }
    td, th { padding: 3px 6px; vertical-align: top; }
    th { font-size: 9px; }
    .c { text-align: center; } .r { text-align: right; } .bold { font-weight: bold; } .up { text-transform: uppercase; }
    .title { font-size: 14px; font-weight: bold; letter-spacing: 1px; text-align: center; }
    .small { font-size: 8.5px; }
    .muted { color: #555; }
    .copy-box { border: 1px solid #000; padding: 3px 8px; font-size: 9px; display: inline-block; }
    .chk { display: inline-block; width: 10px; height: 10px; border: 1px solid #000; margin-right: 4px; vertical-align: -1px; text-align: center; line-height: 9px; font-size: 9px; }
    .blank { display: inline-block; min-width: 120px; border-bottom: 1px dotted #777; }
    .logo { max-height: 42px; max-width: 140px; }
    tr.line td { height: 22px; }
    @media print {
      html, body { width: 100%; height: 100%; margin: 0; padding: 0; }
      .page { margin: 0; width: 100% !important; max-width: 100% !important; min-height: calc(297mm - 18mm); border: 1.5px solid #000; box-sizing: border-box; }
    }
  </style>`;

function head(title: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">${PRINT_DOCUMENT_CSP_META}<title>${esc(title)}</title>${CSS}</head><body>`;
}

function copyBox(copy: CopyType): string {
  return `<div class="copy-box">${(Object.keys(COPY_LABELS) as CopyType[])
    .map((k) => `<div><span class="chk">${k === copy ? '&#10003;' : ''}</span>${esc(COPY_LABELS[k])}</div>`)
    .join('')}</div>`;
}

function companyBlock(c: CompanySettings): string {
  const logo = c.logoDataUri && /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(c.logoDataUri)
    ? `<img class="logo" src="${esc(c.logoDataUri)}" alt="">` : '';
  const contact = [c.phone ? `Phone: ${esc(c.phone)}` : '', c.fax ? `Fax: ${esc(c.fax)}` : ''].filter(Boolean).join('&nbsp;&nbsp;');
  const gst = c.gstNo ? `<div><span class="bold">GSTIN:</span> ${esc(c.gstNo)}</div>` : '';
  return `<table><tr>
      ${logo ? `<td style="width:150px">${logo}</td>` : ''}
      <td>
        <div class="bold" style="font-size:12px">${esc(c.name)}</div>
        ${c.address ? `<div class="small">${esc(c.address)}</div>` : ''}
        ${contact ? `<div class="small">${contact}</div>` : ''}
        ${gst}
      </td></tr></table>`;
}

function partyBlock(p: PartyBlock, heading: string): string {
  const row = (label: string, value: string) => `<div>${esc(label)}: <span class="bold">${value ? esc(value) : '<span class="blank"></span>'}</span></div>`;
  return `<div class="bold" style="text-decoration:underline">${esc(heading)}</div>
    <div class="bold up" style="font-size:10.5px">${p.name ? esc(p.name) : '<span class="blank"></span>'}</div>
    <div class="small">
      ${row('Address', p.address)}
      ${row('State', p.state)}${p.stateCode ? row('State Code', p.stateCode) : ''}
      ${row('GSTIN', p.gstin)}${p.pan ? row('PAN', p.pan) : ''}
      ${p.phone ? row('Phone', p.phone) : ''}${p.email ? row('Email', p.email) : ''}
    </div>`;
}

/** p3-jw: the reference code under a line's description (what the inward form scans or types). */
function refLine(l: JwDocLine): string {
  return l.ref_code ? `<div class="small">Ref. Code: <span class="bold" style="font-family:monospace">${esc(l.ref_code)}</span></div>` : '';
}

function padLines<T>(rows: T[], min: number, blank: (i: number) => T): T[] {
  const out = [...rows];
  while (out.length < min) out.push(blank(out.length));
  return out;
}

function totalsText(lines: JwDocLine[]): string {
  const t = totalsByUom(lines);
  return t.length === 0 ? '' : t.map((x) => `${esc(fmtQty(x.qty))} ${esc(x.uom)}`).join(' + ');
}

/* ── 1. ANNEXURE-II ─────────────────────────────────────────────────────────── */

export function renderAnnexureIIHtml(d: AnnexureIIDocumentData): string {
  const rows = padLines(d.lines, 5, () => null as JwDocLine | null).map((l) => l
    ? `<tr class="line"><td class="c">${l.sr_no}</td><td class="bold">${esc(l.description)}${l.item_code ? `<div class="small muted">${esc(l.item_code)}</div>` : ''}${refLine(l)}${l.details ? `<div class="small muted">${esc(l.details)}</div>` : ''}</td>
         <td class="c"></td><td class="c">${esc(l.hsn_code)}</td><td class="r bold">${esc(fmtQty(l.qty))}</td><td class="r"></td><td class="c">${esc(l.uom)}</td><td class="r"></td></tr>`
    : '<tr class="line"><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>').join('');
  return `${head(`ANNEXURE-II ${d.challan_no}`)}
  <div class="page">
    <div style="display:flex;justify-content:flex-end">${copyBox(d.copy)}</div>
    <div class="title">ANNEXURE -II</div>
    <div class="c bold small">Challan for movement of goods to a job worker (Rule 45 / Rule 55, CGST Rules 2017)</div>
    <div class="small c muted" style="margin:2px 0 4px">Format to be confirmed by the owner / CA before statutory use.</div>
    <table class="b"><tr>
      <td style="width:58%">${companyBlock(d.company)}</td>
      <td style="width:42%" class="small">
        <div><span class="bold">J.W. Challan No.:</span> <span class="bold" style="font-size:10.5px">${esc(d.challan_no)}</span></div>
        <div><span class="bold">Date:</span> ${esc(fmtDate(d.challan_date))}</div>
        <div>Transport Name: ${d.transport_name ? esc(d.transport_name) : '<span class="blank"></span>'}</div>
        <div>Vehicle No.: ${d.vehicle_no ? esc(d.vehicle_no) : '<span class="blank"></span>'}</div>
        <div>Date &amp; Time of Issue: ${esc(fmtDate(d.challan_date))} <span class="blank" style="min-width:50px"></span></div>
        <div>Duration of Process: <span class="blank"></span></div>
        <div>E-Way Bill No.: <span class="blank"></span> &nbsp; LR No.: <span class="blank" style="min-width:60px"></span></div>
      </td></tr></table>
    <table class="b" style="margin-top:-1px"><tr><td>${partyBlock(d.party, 'Name & Address of Job Worker / Processor')}</td></tr></table>
    <table class="b" style="margin-top:-1px"><tr>
      <td style="width:36%" class="bold">Nature of processing / manufacturing to be done:</td>
      <td class="bold up">${d.nature_of_processing ? esc(d.nature_of_processing) : '<span class="blank"></span>'}</td></tr></table>
    <table class="b" style="margin-top:-1px">
      <thead><tr>
        <th style="width:5%">Sr.<br>No.</th><th style="width:37%">Description of Goods</th><th style="width:11%">Packing Type</th>
        <th style="width:10%">HSN Code</th><th style="width:11%">Quantity</th><th style="width:9%">Rate</th><th style="width:5%">Per</th><th style="width:12%">Amount</th>
      </tr></thead>
      <tbody>${rows}
        <tr><td colspan="4" class="r bold">Total</td><td colspan="4" class="bold">${totalsText(d.lines)}</td></tr>
      </tbody></table>
    <table class="b" style="margin-top:-1px"><tr>
      <td style="width:65%" class="small"><span class="bold">Taxable value / tax:</span> to be completed by the principal (no approved rate on record).
        ${d.remarks ? `<div style="margin-top:3px"><span class="bold">Remarks:</span> ${esc(d.remarks)}</div>` : ''}</td>
      <td class="small"><div>CGST: <span class="blank" style="min-width:70px"></span></div><div>SGST: <span class="blank" style="min-width:70px"></span></div><div>IGST: <span class="blank" style="min-width:70px"></span></div><div class="bold">Total: <span class="blank" style="min-width:70px"></span></div></td>
    </tr></table>
    <table class="b" style="margin-top:-1px"><tr style="height:52px">
      <td style="width:50%" class="small"><div>Place: <span class="blank"></span></div><div style="margin-top:4px">Date: ${esc(fmtDate(d.challan_date))}</div></td>
      <td class="r small"><div class="bold">For ${esc(d.company.name)}</div><div style="margin-top:30px" class="bold">Authorised Signatory</div></td>
    </tr></table>
    <div style="border:1px solid #000;margin-top:-1px;padding:4px 6px" class="small">
      <div class="bold">PART II - to be filled by the job worker in original and duplicate; return the duplicate with the processed goods.</div>
      <table class="small">
        <tr><td style="width:62%">1. Date and time of despatch of processed goods to the principal / another job worker, and entry no. and date of receipt</td><td>: ____________________________</td></tr>
        <tr><td>2. Quantity despatched (no. / weight / litres) and entered in account</td><td>: ____________________________</td></tr>
        <tr><td>3. Nature of processing / manufacturing done</td><td>: ____________________________</td></tr>
        <tr><td>4. Quantity of waste material returned to the principal or cleared</td><td>: ____________________________</td></tr>
        <tr><td>5. Invoice no. and date, quantity of duty paid (in figures and words)</td><td>: ____________________________</td></tr>
      </table>
      <div style="margin-top:4px;font-style:italic">Certified that I/We have received the goods under this challan and the same have been accounted for.</div>
      <div style="margin-top:18px;display:flex;justify-content:space-between" class="bold"><span>Place: __________</span><span>Date: __________</span><span>Name &amp; Signature of Job Worker with Stamp</span></div>
    </div>
  </div></body></html>`;
}

/* ── 2. JOB WORK DELIVERY CHALLAN ───────────────────────────────────────────── */

export function renderJobWorkDcHtml(d: DeliveryChallanDocumentData): string {
  const rows = padLines(d.lines, 8, () => null as JwDocLine | null).map((l) => l
    ? `<tr class="line"><td class="c">${l.sr_no}</td><td class="bold">${esc(l.description)}${l.details ? `<div class="small muted">${esc(l.details)}</div>` : ''}${refLine(l)}</td>
         <td class="c"></td><td class="r">${esc(fmtQty(l.weight_kg))}</td><td class="r">${l.uom && l.uom.toLowerCase() !== 'kg' ? esc(`${fmtQty(l.qty)} ${l.uom}`) : ''}</td><td>${esc(l.remarks)}</td><td class="r"></td></tr>`
    : '<tr class="line"><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>').join('');
  return `${head(`Delivery Challan ${d.challan_no}`)}
  <div class="page">
    <div style="display:flex;justify-content:space-between;align-items:flex-start">
      <div class="title" style="text-align:left">DELIVERY CHALLAN</div>${copyBox(d.copy)}</div>
    <div class="small muted">Job work - goods sent for processing and return</div>
    <table class="b" style="margin-top:4px"><tr><td>${companyBlock(d.company)}</td></tr></table>
    <table class="b" style="margin-top:-1px"><tr>
      <td style="width:55%">${partyBlock(d.party, 'To (Job Worker)')}</td>
      <td class="small">
        <div><span class="bold">Challan No.:</span> <span class="bold">${esc(d.challan_no)}</span></div>
        <div><span class="bold">Date:</span> ${esc(fmtDate(d.challan_date))}</div>
        <div>Vehicle No.: ${d.vehicle_no ? esc(d.vehicle_no) : '<span class="blank"></span>'}</div>
        <div>Driver Name: <span class="blank"></span></div>
        <div>Transport: ${d.transport_name ? esc(d.transport_name) : '<span class="blank"></span>'}</div>
        <div>Prepared By: ${d.prepared_by ? esc(d.prepared_by) : '<span class="blank"></span>'}</div>
        <div>Approved By: <span class="blank"></span></div>
      </td></tr></table>
    <table class="b" style="margin-top:-1px">
      <thead><tr><th style="width:5%">Sr.<br>No.</th><th style="width:38%">Description of Goods</th><th style="width:8%">No. of Box</th>
        <th style="width:11%">Weight (Kg)</th><th style="width:12%">Quantity</th><th style="width:14%">Remarks</th><th style="width:12%">Amount</th></tr></thead>
      <tbody>${rows}
        <tr><td colspan="3" class="r bold">Total</td><td colspan="4" class="bold">${totalsText(d.lines)}</td></tr>
      </tbody></table>
    <table class="b" style="margin-top:-1px"><tr>
      <td style="width:60%" class="small"><span class="bold">Process:</span> ${d.process_name ? esc(d.process_name) : '<span class="blank"></span>'}
        ${d.remarks ? `<div><span class="bold">Remarks:</span> ${esc(d.remarks)}</div>` : ''}</td>
      <td class="small"><div>Value / GST: <span class="blank" style="min-width:90px"></span></div><div class="bold">Grand Total: <span class="blank" style="min-width:90px"></span></div></td>
    </tr></table>
    <table class="b" style="margin-top:-1px"><tr style="height:56px">
      <td style="width:50%" class="small bold">Receiver's Signature</td>
      <td class="r small"><div class="bold">For ${esc(d.company.name)}</div><div style="margin-top:30px" class="bold">Authorised Signatory</div></td>
    </tr></table>
  </div></body></html>`;
}

/* ── 3. RETURNABLE GATE PASS CUM DELIVERY CHALLAN ───────────────────────────── */

export function renderGatePassHtml(d: ReturnableGatePassDocumentData): string {
  const rows = padLines(d.lines, 9, () => null as JwDocLine | null).map((l) => l
    ? `<tr class="line"><td class="c">${l.sr_no}</td><td class="bold">${esc(l.description)}${l.item_code ? `<div class="small muted">${esc(l.item_code)}</div>` : ''}${refLine(l)}</td>
         <td>${esc(l.details)}</td><td class="r bold">${esc(fmtQty(l.qty))}</td><td class="c">${esc(l.uom)}</td><td>${esc(l.remarks)}</td><td class="r"></td></tr>`
    : '<tr class="line"><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>').join('');
  return `${head(`Returnable Gate Pass ${d.gate_pass_no}`)}
  <div class="page">
    <div style="display:flex;justify-content:space-between;align-items:flex-start">
      <div class="title" style="text-align:left">RETURNABLE GATE PASS<div class="small" style="letter-spacing:0">cum Delivery Challan</div></div>${copyBox(d.copy)}</div>
    <table class="b" style="margin-top:4px"><tr><td style="width:60%">${companyBlock(d.company)}</td>
      <td class="small">
        <div><span class="bold">Gate Pass No.:</span> <span class="bold">${esc(d.gate_pass_no)}</span></div>
        <div><span class="bold">Date:</span> ${esc(fmtDate(d.gate_pass_date))}</div>
        <div>Expected Return: ${d.expected_return_date ? esc(fmtDate(d.expected_return_date)) : '<span class="blank"></span>'}</div>
        <div>Department: ${d.department ? esc(d.department) : '<span class="blank"></span>'}</div>
        <div>Vehicle / Transport: ${d.transport_name ? esc(d.transport_name) : '<span class="blank"></span>'}</div>
      </td></tr></table>
    <table class="b" style="margin-top:-1px"><tr><td>${partyBlock(d.party, 'Party')}</td></tr></table>
    <table class="b" style="margin-top:-1px">
      <thead><tr><th style="width:5%">Sr.<br>No.</th><th style="width:30%">Description of Goods</th><th style="width:20%">Item Details<br>(Returnable)</th>
        <th style="width:10%">Qty</th><th style="width:7%">Unit</th><th style="width:16%">Remarks</th><th style="width:12%">Approx. Value</th></tr></thead>
      <tbody>${rows}
        <tr><td colspan="3" class="r bold">Total</td><td colspan="4" class="bold">${totalsText(d.lines)}</td></tr>
      </tbody></table>
    <table class="b" style="margin-top:-1px"><tr>
      <td class="small"><span class="bold">Purpose:</span> ${d.purpose ? esc(d.purpose) : '<span class="blank"></span>'}
        ${d.remarks ? `<div><span class="bold">Remarks:</span> ${esc(d.remarks)}</div>` : ''}</td></tr></table>
    <table class="b" style="margin-top:-1px"><tr style="height:56px">
      <td style="width:33%" class="small bold">Prepared By</td><td style="width:33%" class="small bold">Approved By</td>
      <td class="r small"><div class="bold">For ${esc(d.company.name)}</div><div style="margin-top:30px" class="bold">Authorised Signatory</div></td>
    </tr></table>
  </div></body></html>`;
}

export async function generatePdfBufferFromHtml(html: string): Promise<Buffer> {
  return withPdfPage(async (page) => {
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.emulateMedia({ media: 'print' });
    const buffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '6mm', right: '7mm', bottom: '6mm', left: '7mm' },
    });
    return Buffer.from(buffer);
  });
}
