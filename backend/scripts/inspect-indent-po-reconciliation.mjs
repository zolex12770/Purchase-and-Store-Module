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

  // 1. Fetch over-ordered indent lines from the integrity check endpoint
  const res = await fetch('http://localhost:4001/api/v1/admin/data-management/integrity/INDENT_LINE_OVER_ORDERED/rows?pageSize=500', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const data = await res.json();
  console.log('Over-ordered indent lines count:', data.data?.length, 'Total:', data.meta?.total);
  const sample = (data.data || []).slice(0, 10);
  console.log('Sample over-ordered rows:', JSON.stringify(sample, null, 2));

  // 2. Fetch duplicate indent lines
  const dupRes = await fetch('http://localhost:4001/api/v1/admin/data-management/integrity/INDENT_DUPLICATE_LINES/rows?pageSize=500', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const dupData = await dupRes.json();
  console.log('Duplicate indent lines count:', dupData.data?.length, 'Total:', dupData.meta?.total);
  console.log('Sample duplicate lines:', JSON.stringify((dupData.data || []).slice(0, 10), null, 2));
}

main().catch(console.error);
