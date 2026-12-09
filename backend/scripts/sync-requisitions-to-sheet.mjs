import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';

async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const loginJson = await loginRes.json();
  const token = loginJson.data.accessToken;

  // 1. Fetch all requisition lines using dataset export
  console.log('Fetching requisition lines from ERP dataset...');
  const res = await fetch('http://localhost:4001/api/v1/io/export/requisition-lines?format=csv', {
    headers: { Authorization: 'Bearer ' + token }
  });
  const csvText = await res.text();
  const rawLines = csvText.split('\n').map(l => l.trim()).filter(Boolean);

  console.log(`Received ${rawLines.length} CSV lines.`);
  // Note that io/export writes:
  // Line 0: title (ZOLEX — Zeeta...)
  // Line 1: dataset title (Requisition Lines)
  // Line 2: filters applied (No filters applied...)
  // Line 3: blank or metadata
  // Line 4: Header line
  // Let's inspect the headers and sample row from CSV
  console.log('CSV Line 4 (Header):', rawLines[4]);
  console.log('CSV Line 5 (First Row):', rawLines[5]);
}

main().catch(console.error);
