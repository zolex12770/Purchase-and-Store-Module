import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';

async function main() {
  const auth = new GoogleAuth({
    keyFile: 'C:/secure/google-service-account.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheetId = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "'Requisition'!A1:R10",
  });
  console.log('Values count:', res.data.values?.length || 0);
  console.log('Row 1 (Header):', res.data.values?.[0]);
  console.log('Rows 2+:', res.data.values?.slice(1));
}

main().catch(console.error);
