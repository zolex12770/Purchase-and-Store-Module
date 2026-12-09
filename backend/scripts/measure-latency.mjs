import jwt from 'jsonwebtoken';
import { performance } from 'node:perf_hooks';
import dotenv from 'dotenv';
dotenv.config({ path: 'backend/.env' });

const AUTH_SECRET = process.env.AUTH_SECRET || 'zolex-erp-development-secret-change-in-production-min-32-chars';

const adminPayload = {
  sub: 1,
  employeeId: 'ADM001',
  name: 'System Admin',
  roles: ['ADMIN'],
  permissions: ['*'],
  mustChangePassword: false,
};

const token = jwt.sign(adminPayload, AUTH_SECRET, {
  expiresIn: '1h',
  issuer: 'zolex-erp',
  audience: 'zolex-erp-client',
});

const endpoints = [
  '/api/v1/health',
  '/api/v1/lookups/options',
  '/api/v1/lookups/users',
  '/api/v1/items/search?limit=50',
  '/api/v1/suppliers/search?limit=50',
  '/api/v1/items?pageSize=50',
  '/api/v1/indents?pageSize=50',
  '/api/v1/purchase-orders?pageSize=50',
  '/api/v1/grn?pageSize=50',
  '/api/v1/requisitions?pageSize=50',
  '/api/v1/suppliers?pageSize=50',
  '/api/v1/indents/eligible-items?pageSize=100',
  '/api/v1/qc/inspections?pageSize=50',
  '/api/v1/users?pageSize=50',
  '/api/v1/settings/cache/stats',
];

async function measure() {
  console.log('--- Initial Endpoint Latency Measurements ---');
  for (const ep of endpoints) {
    const latencies = [];
    let status = 0;
    let dataLen = 0;

    // Run 3 iterations for p50
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      try {
        const res = await fetch(`http://localhost:4001${ep}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const json = await res.json();
        const duration = performance.now() - start;
        latencies.push(duration);
        status = res.status;
        if (json.data && Array.isArray(json.data)) {
          dataLen = json.data.length;
        } else if (json.data && json.data.rows && Array.isArray(json.data.rows)) {
          dataLen = json.data.rows.length;
        }
      } catch (err) {
        console.error(`Error fetching ${ep}:`, err.message);
        break;
      }
    }

    if (latencies.length > 0) {
      latencies.sort((a, b) => a - b);
      const p50 = latencies[Math.floor(latencies.length / 2)].toFixed(1);
      const min = latencies[0].toFixed(1);
      const max = latencies[latencies.length - 1].toFixed(1);
      console.log(`${ep.padEnd(46)} | HTTP ${status} | count: ${dataLen.toString().padStart(3)} | p50: ${p50.padStart(6)} ms (min: ${min} ms, max: ${max} ms)`);
    }
  }
}

measure();
