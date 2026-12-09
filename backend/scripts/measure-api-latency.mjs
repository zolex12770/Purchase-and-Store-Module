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

const endpoints = [
  { name: 'JW Dashboard KPIs', path: '/api/v1/job-work/dashboard/kpis' },
  { name: 'JW Conversion Outward', path: '/api/v1/job-work/conversion/outward?page=1&pageSize=50' },
  { name: 'JW Conversion Inward', path: '/api/v1/job-work/conversion/inward?page=1&pageSize=50' },
  { name: 'JW FMS Outward', path: '/api/v1/job-work/fms/outward?page=1&pageSize=50' },
  { name: 'JW FMS Inward', path: '/api/v1/job-work/fms/inward?page=1&pageSize=50' },
  { name: 'JW Gate Pass Outward', path: '/api/v1/job-work/gate-pass/outward?page=1&pageSize=50' },
  { name: 'JW Gate Pass Inward', path: '/api/v1/job-work/gate-pass/inward?page=1&pageSize=50' },
  { name: 'Item Master List (50)', path: '/api/v1/items?page=1&pageSize=50' },
  { name: 'Suppliers List (50)', path: '/api/v1/suppliers?page=1&pageSize=50' },
  { name: 'Indent List (50)', path: '/api/v1/indents?page=1&pageSize=50' },
  { name: 'Purchase Orders (50)', path: '/api/v1/purchase-orders?page=1&pageSize=50' },
  { name: 'GRN List (50)', path: '/api/v1/grns?page=1&pageSize=50' },
  { name: 'Requisitions List (50)', path: '/api/v1/requisitions?page=1&pageSize=50' },
];

async function measure() {
  console.log('================================================================');
  console.log('   PERFORMANCE BENCHMARK: MEASURING REAL API RESPONSE TIMES');
  console.log('================================================================');
  const results = [];

  for (const ep of endpoints) {
    const times = [];
    let status = 0;
    // Run 3 times to get p50, min, max
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const res = await fetch(`http://localhost:4001${ep.path}`, { headers });
      const t1 = performance.now();
      status = res.status;
      await res.text(); // consume body
      times.push(Math.round(t1 - t0));
    }
    times.sort((a, b) => a - b);
    const p50 = times[1];
    const min = times[0];
    const max = times[2];
    console.log(`${ep.name.padEnd(28)} | Status: ${status} | p50: ${String(p50).padStart(4)}ms | range: ${min}-${max}ms`);
    results.push({ name: ep.name, path: ep.path, p50, min, max });
  }

  return results;
}

measure().catch(console.error);
