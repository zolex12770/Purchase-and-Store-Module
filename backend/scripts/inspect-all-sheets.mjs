import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';
import fs from 'node:fs';

async function main() {
  const auth = new GoogleAuth({
    keyFile: 'C:/secure/google-service-account.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheetId = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';

  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  console.log('Title:', meta.data.properties.title);
  
  const report = [];

  for (const s of meta.data.sheets) {
    const title = s.properties.title;
    const gid = s.properties.sheetId;
    const rowCount = s.properties.gridProperties?.rowCount || 0;
    const colCount = s.properties.gridProperties?.columnCount || 0;
    
    let headers = [];
    let sampleRow = [];
    let nonEmptyRows = 0;
    try {
      const resp = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `'${title}'!A1:AZ5`,
      });
      headers = resp.data.values?.[0] || [];
      sampleRow = resp.data.values?.[1] || [];

      // Also get non-empty row count estimation using A column
      const colA = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `'${title}'!A:A`,
      });
      nonEmptyRows = colA.data.values ? colA.data.values.length : 0;
    } catch (e) {
      headers = ['Error: ' + e.message];
    }

    report.push({
      title,
      gid,
      gridRowCount: rowCount,
      nonEmptyRowCount: nonEmptyRows,
      gridColCount: colCount,
      headers,
      sampleRow,
    });
  }

  console.log(JSON.stringify(report, null, 2));
}

main().catch(console.error);
