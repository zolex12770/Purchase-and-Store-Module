import fs from 'node:fs';
import { google } from 'googleapis';

async function main() {
  const backupPath = process.env.USERPROFILE + '\\ZolexERP\\backups\\zolex-backup-2026-12-01T12-03-05-440Z.json';
  const b = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  const d = b.data;

  const auth = new google.auth.GoogleAuth({
    keyFile: 'C:\\secure\\google-service-account.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheetId = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';

  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges: ['Purchase Indent!A1:S10000', 'Purchase Order!A1:X10000', 'GRN!A1:Z15000'],
  });

  const [indVR, poVR, grnVR] = res.data.valueRanges;
  const indRows = indVR.values || [];
  const poRows = poVR.values || [];
  const grnRows = grnVR.values || [];

  console.log('Sheet row counts (incl header):', {
    PurchaseIndent: indRows.length,
    PurchaseOrder: poRows.length,
    GRN: grnRows.length,
  });

  // Check Purchase Indent
  const indHdr = indRows[0];
  console.log('Indent headers:', indHdr);
  const erpIndNos = new Set(d.purchase_indent_headers.filter(h => !h.deleted_at).map(h => h.indent_no.trim().toUpperCase()));
  const erpIndByNo = new Map(d.purchase_indent_headers.filter(h => !h.deleted_at).map(h => [h.indent_no.trim().toUpperCase(), h]));
  let missingIndInErp = new Set();
  const sheetIndNos = new Set();
  const sheetIndTypes = new Map();
  for (let i = 1; i < indRows.length; i++) {
    const r = indRows[i];
    const no = (r[0] || '').trim().toUpperCase();
    const itype = (r[3] || '').trim();
    if (no) {
      sheetIndNos.add(no);
      if (!erpIndNos.has(no)) missingIndInErp.add(no);
    }
    sheetIndTypes.set(itype, (sheetIndTypes.get(itype) || 0) + 1);
  }
  console.log('Sheet Indent distinct nos:', sheetIndNos.size, 'ERP Indent distinct nos:', erpIndNos.size, 'Missing in ERP:', [...missingIndInErp].slice(0, 20), 'total missing:', missingIndInErp.size);
  console.log('Sheet Indent Type values:', Object.fromEntries(sheetIndTypes));
  // Sample last 5 rows of Purchase Indent sheet
  console.log('Last 5 rows of Purchase Indent sheet:', indRows.slice(-5));

  // Check Purchase Order
  const poHdr = poRows[0];
  console.log('PO headers:', poHdr);
  const erpPoNos = new Set(d.purchase_order_headers.filter(h => !h.deleted_at).map(h => h.po_no.trim().toUpperCase()));
  let missingPoInErp = new Set();
  const sheetPoNos = new Set();
  const sheetPoTypes = new Map();
  for (let i = 1; i < poRows.length; i++) {
    const r = poRows[i];
    const no = (r[4] || '').trim().toUpperCase();
    const ptype = (r[5] || '').trim();
    if (no) {
      sheetPoNos.add(no);
      if (!erpPoNos.has(no)) missingPoInErp.add(no);
    }
    sheetPoTypes.set(ptype, (sheetPoTypes.get(ptype) || 0) + 1);
  }
  console.log('Sheet PO distinct nos:', sheetPoNos.size, 'ERP PO distinct nos:', erpPoNos.size, 'Missing in ERP:', [...missingPoInErp].slice(0, 20), 'total missing:', missingPoInErp.size);
  console.log('Sheet PO Type values:', Object.fromEntries(sheetPoTypes));
  console.log('Last 5 rows of Purchase Order sheet:', poRows.slice(-5));

  // Check GRN
  const grnHdr = grnRows[0];
  console.log('GRN headers:', grnHdr);
  const erpGrnNos = new Set(d.grn_headers.filter(h => !h.deleted_at).map(h => h.grn_no.trim().toUpperCase()));
  let missingGrnInErp = new Set();
  const sheetGrnNos = new Set();
  for (let i = 1; i < grnRows.length; i++) {
    const r = grnRows[i];
    const no = (r[0] || '').trim().toUpperCase();
    if (no) {
      sheetGrnNos.add(no);
      if (!erpGrnNos.has(no)) missingGrnInErp.add(no);
    }
  }
  console.log('Sheet GRN distinct nos:', sheetGrnNos.size, 'ERP GRN distinct nos:', erpGrnNos.size, 'Missing in ERP:', [...missingGrnInErp].slice(0, 20), 'total missing:', missingGrnInErp.size);
  console.log('Last 5 rows of GRN sheet:', grnRows.slice(-5));
}

main().catch(console.error);
