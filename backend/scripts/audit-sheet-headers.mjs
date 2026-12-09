import { google } from 'googleapis';
import fs from 'node:fs';

const keyFile = 'C:\\secure\\google-service-account.json';
const auth = new google.auth.GoogleAuth({
  keyFile,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });

async function inspect() {
  const result = {};

  console.log('=== 1. CONVERSION SHEET ===');
  const cId = '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8';
  const cMeta = await sheets.spreadsheets.get({ spreadsheetId: cId });
  result.conversionTabs = cMeta.data.sheets.map(s => s.properties.title);
  
  const cOutHeader = await sheets.spreadsheets.values.get({ spreadsheetId: cId, range: "'JW-Outward'!A4:Z7" });
  result.jwOutwardHeaders = cOutHeader.data.values;

  const cInHeader = await sheets.spreadsheets.values.get({ spreadsheetId: cId, range: "'Jw-Inward'!A1:Z3" });
  result.jwInwardHeaders = cInHeader.data.values;

  console.log('\n=== 2. FMS SHEET ===');
  const fId = '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4';
  const fMeta = await sheets.spreadsheets.get({ spreadsheetId: fId });
  result.fmsTabs = fMeta.data.sheets.map(s => s.properties.title);

  const fOutHeader = await sheets.spreadsheets.values.get({ spreadsheetId: fId, range: "'FMS'!A6:AJ9" });
  result.fmsOutwardHeaders = fOutHeader.data.values;

  const fInHeader = await sheets.spreadsheets.values.get({ spreadsheetId: fId, range: "'New DC-Inward'!A1:Z3" });
  result.newDcInwardHeaders = fInHeader.data.values;

  console.log('\n=== 3. GATE PASS SHEET ===');
  const gId = '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs';
  const gMeta = await sheets.spreadsheets.get({ spreadsheetId: gId });
  result.gatePassTabs = gMeta.data.sheets.map(s => s.properties.title);

  const gOutHeader = await sheets.spreadsheets.values.get({ spreadsheetId: gId, range: "'Returnable Gate Pass FMS'!A7:AJ10" });
  result.gatePassOutwardHeaders = gOutHeader.data.values;

  const gInHeader = await sheets.spreadsheets.values.get({ spreadsheetId: gId, range: "'Receive Item Entries'!A1:Z3" });
  result.receiveItemHeaders = gInHeader.data.values;

  fs.writeFileSync('C:/Users/Saurabh.kumar/.gemini/antigravity/brain/492b26c0-b8e1-4586-8272-ca3fb0946663/scratch/sheet-headers-audit.json', JSON.stringify(result, null, 2));
  console.log('Saved sheet headers audit to scratch/sheet-headers-audit.json');
}

inspect().catch(err => console.error(err));
