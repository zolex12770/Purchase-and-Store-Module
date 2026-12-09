import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';

async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const data = await loginRes.json();
  const token = data.data.accessToken;

  // 1. Fetch all 231 eligible lines
  let page = 1;
  const eligibleLines = [];
  while (true) {
    const res = await fetch(`http://localhost:4001/api/v1/indents/eligible-lines?pageSize=100&page=${page}`, {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (!res.ok) break;
    const json = await res.json();
    if (!json.data || !json.data.length) break;
    eligibleLines.push(...json.data);
    if (page >= json.meta.totalPages) break;
    page++;
  }
  console.log(`Fetched ${eligibleLines.length} eligible lines.`);

  // 2. Fetch Google Sheets Purchase Order tab
  const auth = new GoogleAuth({
    keyFile: 'C:/secure/google-service-account.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheetId = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';

  const poSheetRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "'Purchase Order'!A1:U20000",
  });
  const poRows = poSheetRes.data.values || [];
  console.log(`Fetched ${poRows.length} rows from Google Sheet 'Purchase Order'.`);

  // Map sheet POs by indentNo + itemCode
  // Header: Indent No., Indent Type, Date, Time, PO No, PO Type, Item Code, Item Description, Item Specification, Indent Qty, PO Qty, UOM, Rate/pc, Discount %, Final Rate/pc, Amount, Supplier Name
  const sheetPoMap = new Map();
  for (let i = 1; i < poRows.length; i++) {
    const r = poRows[i];
    const indNo = (r[0] || '').trim();
    const poNo = (r[4] || '').trim();
    const itemCode = (r[6] || '').trim();
    const poQtyStr = (r[10] || '').replace(/,/g, '').trim();
    const poQty = parseFloat(poQtyStr) || 0;
    const supplier = (r[16] || '').trim();

    if (!indNo || !itemCode) continue;
    const key = `${indNo.toUpperCase()}||${itemCode.toUpperCase()}`;
    if (!sheetPoMap.has(key)) {
      sheetPoMap.set(key, []);
    }
    sheetPoMap.get(key).push({ poNo, poQty, supplier, rowIndex: i + 1 });
  }

  console.log(`Distinct (Indent, Item) pairs in Google Sheet PO tab: ${sheetPoMap.size}`);

  // 3. Compare eligible lines against Sheet PO Map
  let alreadyOrderedCount = 0;
  let genuinePendingCount = 0;
  const discrepancies = [];

  for (const el of eligibleLines) {
    const key = `${el.indent_no.toUpperCase()}||${el.item_code.toUpperCase()}`;
    const matchedSheetPOs = sheetPoMap.get(key);

    if (matchedSheetPOs && matchedSheetPOs.length > 0) {
      const totalSheetPoQty = matchedSheetPOs.reduce((sum, p) => sum + p.poQty, 0);
      alreadyOrderedCount++;
      discrepancies.push({
        indentNo: el.indent_no,
        indentLineId: el.indent_line_id,
        lineNo: el.line_no,
        itemCode: el.item_code,
        itemDescription: el.item_description,
        indentQty: Number(el.indent_qty),
        pendingQty: Number(el.pending_qty),
        orderedQtyInDb: Number(el.ordered_qty),
        sheetPOs: matchedSheetPOs.map(p => `${p.poNo} (${p.poQty} ${el.uom_code} - ${p.supplier})`).join('; '),
        totalSheetPoQty,
      });
    } else {
      genuinePendingCount++;
    }
  }

  console.log('\n=== ELIGIBLE LINES ANALYSIS ===');
  console.log(`Eligible lines that ALREADY have POs in the Sheet: ${alreadyOrderedCount}`);
  console.log(`Eligible lines that are GENUINE pending (no PO in Sheet): ${genuinePendingCount}`);

  console.log('\n=== SAMPLE DISCREPANCIES (First 15) ===');
  for (const d of discrepancies.slice(0, 15)) {
    console.log(`- Indent ${d.indentNo} Line ${d.lineNo} (${d.itemCode}): Indent Qty ${d.indentQty}, Pending Qty ${d.pendingQty}, DB Ordered Qty ${d.orderedQtyInDb}`);
    console.log(`  -> Sheet POs: ${d.sheetPOs} (Total Sheet Qty: ${d.totalSheetPoQty})`);
  }
}

main().catch(console.error);
