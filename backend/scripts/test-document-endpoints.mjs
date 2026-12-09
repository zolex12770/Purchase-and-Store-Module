import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import path from 'node:path';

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

async function testDocs() {
  console.log('Testing Job Work Document & PDF Generation Endpoints...');
  
  // 1. Get sample IDs
  const convListRes = await fetch('http://localhost:4001/api/v1/job-work/conversion/outward?page=1&pageSize=1', { headers });
  const convItem = (await convListRes.json()).data[0];
  
  const fmsListRes = await fetch('http://localhost:4001/api/v1/job-work/fms/outward?page=1&pageSize=1', { headers });
  const fmsItem = (await fmsListRes.json()).data[0];

  const gpListRes = await fetch('http://localhost:4001/api/v1/job-work/gate-pass/outward?page=1&pageSize=1', { headers });
  const gpItem = (await gpListRes.json()).data[0];

  console.log(`Sample IDs: Conversion=${convItem.id} (${convItem.challan_no}), FMS=${fmsItem.id} (${fmsItem.dc_no}), GatePass=${gpItem.id} (${gpItem.gate_pass_no})`);

  const tests = [
    { name: 'Annexure-II HTML (Conversion)', url: `/api/v1/job-work/documents/annexure-ii/conversion/${convItem.id}`, isPdf: false },
    { name: 'Annexure-II PDF (Conversion)', url: `/api/v1/job-work/documents/pdf/annexure-ii/conversion/${convItem.id}`, isPdf: true },
    { name: 'Delivery Challan HTML (FMS)', url: `/api/v1/job-work/documents/challan/fms/${fmsItem.id}`, isPdf: false },
    { name: 'Delivery Challan PDF (FMS)', url: `/api/v1/job-work/documents/pdf/challan/fms/${fmsItem.id}`, isPdf: true },
    { name: 'Gate Pass HTML', url: `/api/v1/job-work/documents/gate-pass/${gpItem.id}`, isPdf: false },
    { name: 'Gate Pass PDF', url: `/api/v1/job-work/documents/pdf/gate-pass/${gpItem.id}`, isPdf: true },
  ];

  for (const t of tests) {
    const t0 = performance.now();
    const res = await fetch(`http://localhost:4001${t.url}`, { headers });
    const t1 = performance.now();
    const status = res.status;
    const contentType = res.headers.get('content-type') || '';
    const buf = Buffer.from(await res.arrayBuffer());
    console.log(`${t.name.padEnd(35)} | Status: ${status} | Time: ${Math.round(t1 - t0)}ms | Type: ${contentType.split(';')[0]} | Size: ${buf.length} bytes`);
    if (t.isPdf && buf.length > 1000) {
      // Check PDF header
      const isRealPdf = buf.subarray(0, 4).toString() === '%PDF';
      console.log(`   -> Verified binary PDF magic bytes (%PDF): ${isRealPdf}`);
    }
  }
}

testDocs().catch(console.error);
