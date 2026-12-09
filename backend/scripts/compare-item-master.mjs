import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';
import fs from 'node:fs';

async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const loginJson = await loginRes.json();
  const token = loginJson.data.accessToken;

  // 1. Fetch all items from ERP API (or in chunks)
  console.log('Fetching ERP items...');
  const erpItems = new Map();
  let page = 1;
  const pageSize = 500;
  let total = 0;
  while (true) {
    const res = await fetch(`http://localhost:4001/api/v1/items?page=${page}&pageSize=${pageSize}&isActive=all`, {
      headers: { Authorization: 'Bearer ' + token }
    });
    const d = await res.json();
    total = d.meta?.total || 0;
    for (const item of (d.data || [])) {
      erpItems.set(item.item_code?.toUpperCase(), item);
    }
    if (!d.meta?.hasNext) break;
    page++;
  }
  console.log(`Fetched ${erpItems.size} items from ERP (Total in DB: ${total})`);

  // 2. Fetch all items from Google Sheet
  console.log('Fetching Google Sheet Item Master...');
  const auth = new GoogleAuth({
    keyFile: 'C:/secure/google-service-account.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheetId = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';

  const sheetRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "'Item Master'!A1:Z5000",
  });
  const rows = sheetRes.data.values || [];
  const header = rows[0];
  console.log('Sheet Header:', header);

  const sheetItems = new Map();
  const duplicatesInSheet = [];
  const missingCodeInSheet = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const code = (r[0] || '').trim();
    if (!code) {
      missingCodeInSheet.push({ row: i + 1, data: r.slice(0, 5) });
      continue;
    }
    const key = code.toUpperCase();
    if (sheetItems.has(key)) {
      duplicatesInSheet.push({ row: i + 1, code });
    } else {
      sheetItems.set(key, {
        rowNumber: i + 1,
        code,
        name: (r[1] || '').trim(),
        description: (r[2] || '').trim(),
        spec: (r[3] || '').trim(),
        category: (r[4] || '').trim(),
        subCategory: (r[5] || '').trim(),
        uom: (r[6] || '').trim(),
        rackId: (r[7] || '').trim(),
        hsn: (r[8] || '').trim(),
        indentType: (r[11] || '').trim(),
        qcRequired: (r[12] || '').trim(),
        leadTime: (r[19] || '').trim(),
      });
    }
  }

  console.log(`Google Sheet Item Master: Total rows = ${rows.length - 1}, Unique Codes = ${sheetItems.size}, Duplicates = ${duplicatesInSheet.length}, Empty Code = ${missingCodeInSheet.length}`);

  // 3. Compare Sheet vs ERP
  const missingInErp = [];
  const inactiveInErp = [];
  const qcMismatch = [];
  const leadTimeMismatch = [];
  const indentTypeMismatch = [];
  const uomMismatch = [];

  for (const [key, s] of sheetItems.entries()) {
    const erp = erpItems.get(key);
    if (!erp) {
      missingInErp.push({ code: s.code, row: s.rowNumber, name: s.name });
      continue;
    }
    if (!erp.is_active) {
      inactiveInErp.push({ code: s.code, row: s.rowNumber, name: s.name });
    }

    // Check QC
    const sheetQc = (s.qcRequired || '').toLowerCase() === 'yes';
    if (Boolean(erp.qc_required) !== sheetQc) {
      qcMismatch.push({ code: s.code, sheet: s.qcRequired, erp: erp.qc_required });
    }

    // Check Lead Time
    const sheetLead = parseInt(s.leadTime, 10);
    const erpLead = erp.lead_time_days;
    if (!isNaN(sheetLead) && erpLead !== sheetLead) {
      leadTimeMismatch.push({ code: s.code, sheet: sheetLead, erp: erpLead });
    }

    // Check Indent Type
    if (s.indentType && erp.indent_type_name && s.indentType.toUpperCase() !== erp.indent_type_name.toUpperCase()) {
      indentTypeMismatch.push({ code: s.code, sheet: s.indentType, erp: erp.indent_type_name });
    }

    // Check UOM
    if (s.uom && erp.uom_code && s.uom.toUpperCase() !== erp.uom_code.toUpperCase()) {
      uomMismatch.push({ code: s.code, sheet: s.uom, erp: erp.uom_code });
    }
  }

  const results = {
    sheetTotalRows: rows.length - 1,
    sheetUniqueCodes: sheetItems.size,
    duplicatesInSheet: duplicatesInSheet.length,
    missingCodeInSheet: missingCodeInSheet.length,
    erpTotalItems: erpItems.size,
    missingInErp: missingInErp.slice(0, 10),
    missingInErpCount: missingInErp.length,
    inactiveInErp: inactiveInErp.slice(0, 10),
    inactiveInErpCount: inactiveInErp.length,
    qcMismatchCount: qcMismatch.length,
    qcMismatchSample: qcMismatch.slice(0, 10),
    leadTimeMismatchCount: leadTimeMismatch.length,
    leadTimeMismatchSample: leadTimeMismatch.slice(0, 10),
    indentTypeMismatchCount: indentTypeMismatch.length,
    indentTypeMismatchSample: indentTypeMismatch.slice(0, 10),
    uomMismatchCount: uomMismatch.length,
    uomMismatchSample: uomMismatch.slice(0, 10),
  };

  console.log('=== COMPARISON RESULTS ===');
  console.log(JSON.stringify(results, null, 2));

  fs.writeFileSync('C:/Users/Saurabh.kumar/.gemini/antigravity/brain/93cd0415-23e2-432c-8ebb-dc73dfdcb456/scratch/item-master-diff.json', JSON.stringify({
    results,
    duplicatesInSheet,
    missingCodeInSheet,
    missingInErp,
    inactiveInErp,
    qcMismatch,
    leadTimeMismatch,
    indentTypeMismatch,
    uomMismatch,
  }, null, 2));
}

main().catch(console.error);
