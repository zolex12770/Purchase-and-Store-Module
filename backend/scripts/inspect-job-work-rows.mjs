import { google } from 'googleapis';
import dotenv from 'dotenv';
dotenv.config({ path: 'backend/.env' });

const keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || 'C:\\secure\\google-service-account.json';
const auth = new google.auth.GoogleAuth({
  keyFile,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });

const tabsToInspect = [
  { id: '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8', range: "'JW-Outward'!A1:Z10", title: 'JW-Outward (Sheet 1)' },
  { id: '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8', range: "'Jw-Inward'!A1:Z6", title: 'Jw-Inward (Sheet 1)' },
  { id: '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4', range: "'FMS'!A1:AK12", title: 'FMS (Sheet 2)' },
  { id: '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4', range: "'New DC-Inward'!A1:Z6", title: 'New DC-Inward (Sheet 2)' },
  { id: '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs', range: "'Returnable Gate Pass FMS'!A1:AI12", title: 'Returnable Gate Pass FMS (Sheet 3)' },
  { id: '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs', range: "'Receive Item Entries'!A1:Z6", title: 'Receive Item Entries (Sheet 3)' },
];

async function inspectTabs() {
  for (const t of tabsToInspect) {
    console.log(`\n================== ${t.title} ==================`);
    try {
      const res = await sheets.spreadsheets.values.get({ spreadsheetId: t.id, range: t.range });
      const rows = res.data.values || [];
      rows.forEach((r, idx) => {
        console.log(`Row ${idx + 1}:`, JSON.stringify(r));
      });
    } catch (err) {
      console.error(`Error reading ${t.title}:`, err.message);
    }
  }
}

inspectTabs();
