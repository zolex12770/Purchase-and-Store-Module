import { google } from 'googleapis';
import jwt from 'jsonwebtoken';
import fs from 'node:fs';

const keyFile = 'C:\\secure\\google-service-account.json';
const auth = new google.auth.GoogleAuth({
  keyFile,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });

const AUTH_SECRET = '605385abb36b0a52e0fd58c2cda84adfdde009ad5762296534f6c6a2183d83ea9860b4e1a0eaa719e607d34c2a6da4d5';
const token = jwt.sign({ sub: 1, employeeId: 'ADM001', name: 'System Admin', roles: ['SUPER_ADMIN'], permissions: ['*'] }, AUTH_SECRET, { expiresIn: '1h', issuer: 'zolex-erp', audience: 'zolex-erp-client' });
const headers = { Authorization: 'Bearer ' + token };

async function fetchDbAll(url) {
  let page = 1;
  const rows = [];
  while (true) {
    const res = await fetch(`http://localhost:4001/api/v1/job-work${url}&page=${page}&pageSize=200`, { headers });
    if (!res.ok) break;
    const body = await res.json();
    rows.push(...(body.data || []));
    if (page >= (body.meta?.totalPages || 1)) break;
    page++;
  }
  return rows;
}

async function reconcile() {
  console.log('Fetching Google Sheets and ERP database records...');

  // 1. CONVERSION
  const cId = '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8';
  const cOutRes = await sheets.spreadsheets.values.get({ spreadsheetId: cId, range: "'JW-Outward'!A6:U2000" });
  const cOutSheet = (cOutRes.data.values || []).filter(r => r[2] && r[2].trim());
  const cInRes = await sheets.spreadsheets.values.get({ spreadsheetId: cId, range: "'Jw-Inward'!A3:Q2000" });
  const cInSheet = (cInRes.data.values || []).filter(r => r[2] && r[2].trim());

  const cOutDb = await fetchDbAll('/conversion/outward?');
  const cInDb = await fetchDbAll('/conversion/inward?');

  console.log('Conversion Outward: Sheet rows =', cOutSheet.length, 'DB rows =', cOutDb.length);
  console.log('Conversion Inward:  Sheet rows =', cInSheet.length, 'DB rows =', cInDb.length);

  // Check unique challans in sheet
  const cChallans = cOutSheet.map(r => r[2].trim());
  const uniqueCChallans = new Set(cChallans);
  console.log('Conversion Outward Unique Challan Count:', uniqueCChallans.size, 'Total Rows:', cChallans.length);
  if (uniqueCChallans.size !== cChallans.length) {
    console.log('WARNING: Duplicate Challan numbers found in JW-Outward!');
    const counts = {};
    cChallans.forEach(c => { counts[c] = (counts[c] || 0) + 1; });
    const dupes = Object.entries(counts).filter(([_, count]) => count > 1);
    console.log('Duplicate Challans in sheet:', dupes.slice(0, 10));
  }

  // 2. FMS
  const fId = '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4';
  const fOutRes = await sheets.spreadsheets.values.get({ spreadsheetId: fId, range: "'FMS'!A8:AK2000" });
  const fOutSheet = (fOutRes.data.values || []).filter(r => r[1] && r[1].trim());
  const fInRes = await sheets.spreadsheets.values.get({ spreadsheetId: fId, range: "'New DC-Inward'!A3:N2000" });
  const fInSheet = (fInRes.data.values || []).filter(r => r[0] && r[0].trim());

  const fOutDb = await fetchDbAll('/fms/outward?');
  const fInDb = await fetchDbAll('/fms/inward?');

  console.log('\nFMS Outward: Sheet rows =', fOutSheet.length, 'DB rows =', fOutDb.length);
  console.log('FMS Inward:  Sheet rows =', fInSheet.length, 'DB rows =', fInDb.length);

  const fUniqs = fOutSheet.map(r => r[1].trim());
  const uniqueFUniqs = new Set(fUniqs);
  console.log('FMS Outward Unique Code Count:', uniqueFUniqs.size, 'Total Rows:', fUniqs.length);

  // 3. GATE PASS
  const gId = '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs';
  const gOutRes = await sheets.spreadsheets.values.get({ spreadsheetId: gId, range: "'Returnable Gate Pass FMS'!A9:AF2000" });
  const gOutSheet = (gOutRes.data.values || []).filter(r => r[2] && r[2].trim());
  const gInRes = await sheets.spreadsheets.values.get({ spreadsheetId: gId, range: "'Receive Item Entries'!A2:I2000" });
  const gInSheet = (gInRes.data.values || []).filter(r => r[0] && r[0].trim());

  const gOutDb = await fetchDbAll('/gate-pass/outward?');
  const gInDb = await fetchDbAll('/gate-pass/inward?');

  console.log('\nGate Pass Outward: Sheet rows =', gOutSheet.length, 'DB rows =', gOutDb.length);
  console.log('Gate Pass Inward:  Sheet rows =', gInSheet.length, 'DB rows =', gInDb.length);

  const gUniqs = gOutSheet.map(r => r[2].trim());
  const uniqueGUniqs = new Set(gUniqs);
  console.log('Gate Pass Outward Unique Code Count:', uniqueGUniqs.size, 'Total Rows:', gUniqs.length);

  // Output sample discrepancy check
  const report = {
    conversion: {
      sheetOutward: cOutSheet.length,
      dbOutward: cOutDb.length,
      sheetInward: cInSheet.length,
      dbInward: cInDb.length,
      uniqueChallans: uniqueCChallans.size,
    },
    fms: {
      sheetOutward: fOutSheet.length,
      dbOutward: fOutDb.length,
      sheetInward: fInSheet.length,
      dbInward: fInDb.length,
      uniqueCodes: uniqueFUniqs.size,
    },
    gatePass: {
      sheetOutward: gOutSheet.length,
      dbOutward: gOutDb.length,
      sheetInward: gInSheet.length,
      dbInward: gInDb.length,
      uniqueCodes: uniqueGUniqs.size,
    }
  };

  fs.writeFileSync('C:/Users/Saurabh.kumar/.gemini/antigravity/brain/492b26c0-b8e1-4586-8272-ca3fb0946663/scratch/reconciliation-initial.json', JSON.stringify(report, null, 2));
  console.log('\nSaved initial reconciliation summary to scratch/reconciliation-initial.json');
}

reconcile().catch(err => console.error(err));
