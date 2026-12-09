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
  const headers = { 'Authorization': `Bearer ${token}` };

  // 1. Get outward list
  const cRes = await fetch('http://localhost:4001/api/v1/job-work/conversion/outward?pageSize=1', { headers });
  const cData = await cRes.json();
  const cRow = cData.data?.[0];
  console.log('Conversion sample row:', cRow?.id, cRow?.challan_no);

  const fRes = await fetch('http://localhost:4001/api/v1/job-work/fms/outward?pageSize=1', { headers });
  const fData = await fRes.json();
  const fRow = fData.data?.[0];
  console.log('FMS sample row:', fRow?.id, fRow?.dc_no);

  const gRes = await fetch('http://localhost:4001/api/v1/job-work/gate-pass/outward?pageSize=1', { headers });
  const gData = await gRes.json();
  const gRow = gData.data?.[0];
  console.log('Gate Pass sample row:', gRow?.id, gRow?.gate_pass_no);

  if (cRow) {
    const docRes1 = await fetch(`http://localhost:4001/api/v1/job-work/documents/annexure-ii/conversion/${cRow.id}`, { headers });
    const html1 = await docRes1.text();
    console.log(`Annexure-II HTML length: ${html1.length}, status: ${docRes1.status}`);

    const docRes2 = await fetch(`http://localhost:4001/api/v1/job-work/documents/challan/conversion/${cRow.id}`, { headers });
    const html2 = await docRes2.text();
    console.log(`Delivery Challan HTML length: ${html2.length}, status: ${docRes2.status}`);
  }

  if (gRow) {
    const docRes3 = await fetch(`http://localhost:4001/api/v1/job-work/documents/gate-pass/${gRow.id}`, { headers });
    const html3 = await docRes3.text();
    console.log(`Returnable Gate Pass HTML length: ${html3.length}, status: ${docRes3.status}`);
  }
}

run();
