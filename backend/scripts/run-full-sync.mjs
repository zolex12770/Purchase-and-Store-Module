import jwt from 'jsonwebtoken';

const AUTH_SECRET = '605385abb36b0a52e0fd58c2cda84adfdde009ad5762296534f6c6a2183d83ea9860b4e1a0eaa719e607d34c2a6da4d5';
const token = jwt.sign({
  sub: 1,
  employeeId: 'ADM001',
  name: 'System Admin',
  roles: ['SUPER_ADMIN'],
  permissions: ['*'],
  mustChangePassword: false,
}, AUTH_SECRET, {
  expiresIn: '1h',
  issuer: 'zolex-erp',
  audience: 'zolex-erp-client',
});

async function run() {
  console.log('Triggering full Job Work ingest from Google Sheets...');
  const t0 = performance.now();
  const res = await fetch('http://localhost:4001/api/v1/job-work/sync/ingest', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
  });
  const t1 = performance.now();
  const json = await res.json();
  console.log(`Sync status: ${res.status} in ${Math.round(t1 - t0)}ms`);
  console.log('Result:', JSON.stringify(json, null, 2));
}

run();
