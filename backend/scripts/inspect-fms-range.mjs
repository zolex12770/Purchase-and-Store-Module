import { google } from 'googleapis';

const keyFile = 'C:\\secure\\google-service-account.json';
const auth = new google.auth.GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
const sheets = google.sheets({ version: 'v4', auth });

async function check() {
  const gId = '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs';
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: gId, range: "'Returnable Gate Pass FMS'!A850:Z875" });
  console.log('Gate Pass rows 850-875:');
  res.data.values?.forEach((r, idx) => {
    console.log(`Row ${idx + 850}:`, r.slice(0, 8));
  });
}
check();
