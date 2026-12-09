import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
dotenv.config({ path: 'backend/.env' });

const AUTH_SECRET = process.env.AUTH_SECRET || 'zolex-erp-development-secret-change-in-production-min-32-chars';

const adminPayload = {
  sub: 1,
  employeeId: 'ADM001',
  name: 'System Admin',
  roles: ['SUPER_ADMIN'],
  permissions: ['*'],
  mustChangePassword: false,
};

const token = jwt.sign(adminPayload, AUTH_SECRET, {
  expiresIn: '1h',
  issuer: 'zolex-erp',
  audience: 'zolex-erp-client',
});

async function run() {
  console.log('=== Calling Ingest API: /api/v1/job-work/sync/ingest ===');
  try {
    const res = await fetch('http://localhost:4001/api/v1/job-work/sync/ingest', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    const data = await res.json();
    console.log('Ingest Response:', JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Ingest failed:', err);
  }

  console.log('\n=== Calling Replica Sync API: /api/v1/job-work/sync/replica ===');
  try {
    const res = await fetch('http://localhost:4001/api/v1/job-work/sync/replica', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    const data = await res.json();
    console.log('Replica Response:', JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Replica sync failed:', err);
  }

  console.log('\n=== Checking Dashboard KPIs ===');
  try {
    const res = await fetch('http://localhost:4001/api/v1/job-work/dashboard/kpis', {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    const data = await res.json();
    console.log('KPIs:', JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('KPIs failed:', err);
  }
}

run();
