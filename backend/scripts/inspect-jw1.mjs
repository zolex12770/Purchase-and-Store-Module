import { google } from 'googleapis';
import dotenv from 'dotenv';
dotenv.config({ path: 'backend/.env' });
const keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || 'C:\\secure\\google-service-account.json';
const auth = new google.auth.GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
const sheets = google.sheets({ version: 'v4', auth });

async function check() {
  const r1 = await sheets.spreadsheets.values.get({
    spreadsheetId: '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8',
    range: 'JW-Outward!A1:Z8',
  });
  console.log('=== JW-Outward ===');
  r1.data.values?.forEach((r, i) => console.log(`Row ${i + 1}:`, JSON.stringify(r)));

  const r2 = await sheets.spreadsheets.values.get({
    spreadsheetId: '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8',
    range: 'Jw-Inward!A1:Z6',
  });
  console.log('=== Jw-Inward ===');
  r2.data.values?.forEach((r, i) => console.log(`Row ${i + 1}:`, JSON.stringify(r)));
}
check();
