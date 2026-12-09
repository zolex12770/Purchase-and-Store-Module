import dotenv from 'dotenv';
dotenv.config({ path: 'backend/.env' });
import { google } from 'googleapis';
import { parseJobWorkDate } from '../dist/modules/job-work/sync-engine.js';

async function checkSheet(title, id, range) {
  const auth = new google.auth.GoogleAuth({
    keyFile: 'C:\\secure\\google-service-account.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: id, range });
  const rows = res.data.values || [];
  rows.forEach((r, idx) => {
    r.forEach((cell, col) => {
      if (cell) {
        const p = parseJobWorkDate(cell);
        if (p) {
          const parts = p.split('-');
          if (parts.length === 3 && (Number(parts[1]) > 12 || Number(parts[2]) > 31)) {
            console.log(`[${title}] Row ${idx + 1} Col ${col}: raw='${cell}' parsed='${p}'`);
          }
        }
      }
    });
  });
}

async function main() {
  await checkSheet('Conversion-Outward', '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8', "'JW-Outward'!A6:Z200");
  await checkSheet('Conversion-Inward', '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8', "'Jw-Inward'!A3:Z500");
  await checkSheet('FMS-Outward', '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4', "'FMS'!A8:AK200");
  await checkSheet('FMS-Inward', '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4', "'New DC-Inward'!A3:Z200");
  await checkSheet('GatePass-Outward', '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs', "'Returnable Gate Pass FMS'!A9:AF200");
  await checkSheet('GatePass-Inward', '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs', "'Receive Item Entries'!A2:Z200");
  console.log('Done scanning all sheets.');
}

main();
