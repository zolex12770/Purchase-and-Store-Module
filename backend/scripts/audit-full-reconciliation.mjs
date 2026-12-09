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

  console.log('=== AUDIT 1: INDENT TO PO RECONCILIATION ===');
  // Check v_indent_line_balance anomalies
  // Let's create an admin inspection endpoint or use node to query via an endpoint.
  // Wait, let's see what admin endpoints exist or what data we can query.
}

main().catch(console.error);
