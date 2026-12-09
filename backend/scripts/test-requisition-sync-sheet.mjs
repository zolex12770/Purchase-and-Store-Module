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

  // Let's call /api/v1/io/datasets/requisition-lines/export or query the database directly
  // Wait, let's see how datasets export works!
  console.log('Testing dataset export via API...');
  const res = await fetch('http://localhost:4001/api/v1/io/export/requisition-lines?format=json', {
    headers: { Authorization: 'Bearer ' + token }
  });
  console.log('Status:', res.status, 'Content-Type:', res.headers.get('content-type'));
}

main().catch(console.error);
