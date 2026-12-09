import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';

function parseCsvLine(line) {
  const result = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (c === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  result.push(cur.trim());
  return result;
}

async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const loginJson = await loginRes.json();
  const token = loginJson.data.accessToken;

  console.log('Fetching requisition lines from ERP dataset...');
  const res = await fetch('http://localhost:4001/api/v1/io/export/requisition-lines?format=csv', {
    headers: { Authorization: 'Bearer ' + token }
  });
  const csvText = await res.text();
  
  const rawLines = csvText.split('\n').map(l => l.trim()).filter(Boolean);
  // Line 4 is the header:
  // Item Code,Item Name,UOM,Main Group,User Name,Department,Machine No,Cost Centre,Requisition Qty,Requisition Date,Requisition No,HOD Name,HOD Approval Status,Issue Slip No,Issue Date,Issued Qty,Remarks
  const headers = parseCsvLine(rawLines[4]);
  console.log('Headers:', headers);

  const sheetRows = [];
  for (let i = 5; i < rawLines.length; i++) {
    const cols = parseCsvLine(rawLines[i]);
    if (cols.length < 5) continue;
    // Map to Google Sheet Requisition tab 18 columns:
    // 0: Sr. no
    // 1: Requisition Date (cols[9])
    // 2: Requisition No (cols[10])
    // 3: Item code (cols[0])
    // 4: Item Name (cols[1])
    // 5: Requisition Qty (cols[8])
    // 6: UOM (cols[2])
    // 7: Main Group (cols[3])
    // 8: User Name (cols[4])
    // 9: Department (cols[5])
    // 10: Machine No (cols[6])
    // 11: Cost Centre (cols[7])
    // 12: HOD Name (cols[11])
    // 13: HOD Approval Status (cols[12])
    // 14: Issue Slip No (cols[13])
    // 15: Issue Date (cols[14])
    // 16: Issued Qty (cols[15])
    // 17: Remarks (cols[16])
    sheetRows.push([
      String(sheetRows.length + 1),
      cols[9] || '',
      cols[10] || '',
      cols[0] || '',
      cols[1] || '',
      cols[8] || '',
      cols[2] || '',
      cols[3] || '',
      cols[4] || '',
      cols[5] || '',
      cols[6] || '',
      cols[7] || '',
      cols[11] || '',
      cols[12] || '',
      cols[13] || '',
      cols[14] || '',
      cols[15] || '',
      cols[16] || '',
    ]);
  }

  console.log(`Prepared ${sheetRows.length} rows to write to Google Sheet.`);
  console.log('Sample row 1:', sheetRows[0]);
  console.log('Sample row 2:', sheetRows[1]);

  // Write to Google Sheets
  const auth = new GoogleAuth({
    keyFile: 'C:/secure/google-service-account.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheetId = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';

  // Chunk write in batches of 2000 rows
  const chunkSize = 2000;
  for (let c = 0; c < sheetRows.length; c += chunkSize) {
    const chunk = sheetRows.slice(c, c + chunkSize);
    const startRow = c + 2; // header is row 1
    const endRow = startRow + chunk.length - 1;
    const range = `'Requisition'!A${startRow}:R${endRow}`;
    console.log(`Writing chunk ${Math.floor(c / chunkSize) + 1} (${chunk.length} rows to ${range})...`);
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: chunk },
    });
  }

  console.log('Successfully written all rows to Google Sheets Requisition tab!');

  // Verify
  const checkRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "'Requisition'!A1:R5",
  });
  console.log('Verification check (first 5 rows):', checkRes.data.values);
}

main().catch(console.error);
