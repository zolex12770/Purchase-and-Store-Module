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

const headers = { Authorization: 'Bearer ' + token };

async function check() {
  const eps = [
    { name: 'Conversion Outward', url: '/api/v1/job-work/conversion/outward?page=1&pageSize=1' },
    { name: 'Conversion Inward', url: '/api/v1/job-work/conversion/inward?page=1&pageSize=1' },
    { name: 'FMS Outward', url: '/api/v1/job-work/fms/outward?page=1&pageSize=1' },
    { name: 'FMS Inward', url: '/api/v1/job-work/fms/inward?page=1&pageSize=1' },
    { name: 'Gate Pass Outward', url: '/api/v1/job-work/gate-pass/outward?page=1&pageSize=1' },
    { name: 'Gate Pass Inward', url: '/api/v1/job-work/gate-pass/inward?page=1&pageSize=1' },
  ];

  for (const ep of eps) {
    const res = await fetch(`http://localhost:4001${ep.url}`, { headers });
    const json = await res.json();
    console.log(`${ep.name.padEnd(25)}: Total = ${json?.meta?.total}`);
  }
}

check();
