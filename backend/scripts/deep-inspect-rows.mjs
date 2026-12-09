import { google } from 'googleapis';
import fs from 'node:fs';

const keyFile = 'C:\\secure\\google-service-account.json';
const auth = new google.auth.GoogleAuth({
  keyFile,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });

async function deepInspect() {
  console.log('--- Deep Inspecting FMS Rows ---');
  const fId = '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4';
  const fOutRes = await sheets.spreadsheets.values.get({ spreadsheetId: fId, range: "'FMS'!A8:AK2500" });
  const fRows = fOutRes.data.values || [];
  console.log('Total FMS raw rows fetched:', fRows.length);

  // Group by how rows look
  let emptyCount = 0;
  let validUnique = 0;
  let emptyUnique = 0;
  const uniqueCodeCounts = {};
  const emptyUniqueSamples = [];

  fRows.forEach((r, idx) => {
    const dcNo = r[0] ? r[0].trim() : '';
    const uCode = r[1] ? r[1].trim() : '';
    const itemName = r[8] ? r[8].trim() : '';
    const hasAny = r.some(c => c && c.trim());
    if (!hasAny) {
      emptyCount++;
      return;
    }
    if (!uCode) {
      emptyUnique++;
      if (emptyUniqueSamples.length < 5) emptyUniqueSamples.push({ rowIndex: idx + 8, dcNo, itemName, r0_5: r.slice(0, 6) });
    } else {
      validUnique++;
      uniqueCodeCounts[uCode] = (uniqueCodeCounts[uCode] || 0) + 1;
    }
  });

  const dupes = Object.entries(uniqueCodeCounts).filter(([_, count]) => count > 1);
  console.log('FMS Empty rows:', emptyCount);
  console.log('FMS Rows with valid Unique Code:', validUnique);
  console.log('FMS Rows with missing Unique Code:', emptyUnique, 'Samples:', emptyUniqueSamples);
  console.log('FMS Unique codes with duplicates in sheet:', dupes.length, dupes.slice(0, 10));

  console.log('\n--- Deep Inspecting Gate Pass Rows ---');
  const gId = '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs';
  const gOutRes = await sheets.spreadsheets.values.get({ spreadsheetId: gId, range: "'Returnable Gate Pass FMS'!A9:AF2500" });
  const gRows = gOutRes.data.values || [];
  console.log('Total Gate Pass raw rows fetched:', gRows.length);

  let gEmptyCount = 0;
  let gValidUnique = 0;
  let gEmptyUnique = 0;
  const gUniqueCodeCounts = {};
  const gEmptySamples = [];

  gRows.forEach((r, idx) => {
    const gpNo = r[0] ? r[0].trim() : '';
    const uCode = r[2] ? r[2].trim() : '';
    const itemDesc = r[4] ? r[4].trim() : '';
    const hasAny = r.some(c => c && c.trim());
    if (!hasAny) {
      gEmptyCount++;
      return;
    }
    if (!uCode) {
      gEmptyUnique++;
      if (gEmptySamples.length < 5) gEmptySamples.push({ rowIndex: idx + 9, gpNo, itemDesc, r0_5: r.slice(0, 6) });
    } else {
      gValidUnique++;
      gUniqueCodeCounts[uCode] = (gUniqueCodeCounts[uCode] || 0) + 1;
    }
  });

  const gDupes = Object.entries(gUniqueCodeCounts).filter(([_, count]) => count > 1);
  console.log('Gate Pass Empty rows:', gEmptyCount);
  console.log('Gate Pass Rows with valid Unique Code:', gValidUnique);
  console.log('Gate Pass Rows with missing Unique Code:', gEmptyUnique, 'Samples:', gEmptySamples);
  console.log('Gate Pass Unique codes with duplicates in sheet:', gDupes.length);

  console.log('\n--- Deep Inspecting Conversion Inward Rows ---');
  const cId = '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8';
  const cInRes = await sheets.spreadsheets.values.get({ spreadsheetId: cId, range: "'Jw-Inward'!A3:Q1000" });
  const cInRows = cInRes.data.values || [];
  const validInward = cInRows.filter(r => r[2] && r[2].trim());
  console.log('Conversion Inward valid rows in sheet:', validInward.length);
  const receiptNoCounts = {};
  validInward.forEach(r => {
    const rNo = r[2].trim();
    receiptNoCounts[rNo] = (receiptNoCounts[rNo] || 0) + 1;
  });
  const cInDupes = Object.entries(receiptNoCounts).filter(([_, c]) => c > 1);
  console.log('Conversion Inward duplicate Receipt Nos in sheet:', cInDupes);
}

deepInspect().catch(err => console.error(err));
