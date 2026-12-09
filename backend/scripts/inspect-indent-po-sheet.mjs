import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';

async function check() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const data = await loginRes.json();
  const token = data.data.accessToken;

  // 1. All lines of Indent ZI/RM/0024
  const indRes = await fetch('http://localhost:4001/api/v1/indents/3601', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const indDetail = await indRes.json();
  console.log('=== ALL LINES OF INDENT ZI/RM/0024 ===');
  for (const l of indDetail.data.lines) {
    console.log(`Line ${l.line_no}: ID ${l.indent_line_id || l.id}, Item: ${l.item_code} (${l.item_description}), Indent Qty: ${l.indent_qty}, Ordered Qty: ${l.ordered_qty}, Pending Qty: ${l.pending_qty}, Status: ${l.line_status}`);
  }

  // 2. Read Google Sheets Purchase Indent and Purchase Order tabs
  const auth = new GoogleAuth({
    keyFile: 'C:/secure/google-service-account.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });

  const spreadsheetId = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';
  console.log('\n=== READING GOOGLE SHEET ===', spreadsheetId);

  // Read Indent sheet
  const indSheetRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "'Purchase Indent'!A1:Q500",
  });
  const indRows = indSheetRes.data.values || [];
  console.log('\n=== GOOGLE SHEET ROWS FOR ZI/RM/0024 ===');
  const matchedIndRows = indRows.filter(r => r.some(cell => String(cell).includes('ZI/RM/0024')));
  console.log('Headers:', JSON.stringify(indRows[0]));
  for (const r of matchedIndRows) {
    console.log(JSON.stringify(r));
  }

  // Read PO sheet
  const poSheetRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: "'Purchase Order'!A1:U500",
  });
  const poRows = poSheetRes.data.values || [];
  console.log('\n=== GOOGLE SHEET ROWS FOR Z/RM/00023 and Z/RM/00024 ===');
  const matchedPoRows = poRows.filter(r => r.some(cell => String(cell).includes('Z/RM/00023') || String(cell).includes('Z/RM/00024') || String(cell).includes('ZI/RM/0024')));
  console.log('Headers:', JSON.stringify(poRows[0]));
  for (const r of matchedPoRows) {
    console.log(JSON.stringify(r));
  }
}

check().catch(console.error);
