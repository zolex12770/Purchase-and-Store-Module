const fetch = globalThis.fetch || (await import('node-fetch')).default;

async function run() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const loginData = await loginRes.json();
  const token = loginData.data.accessToken;

  console.log('Starting full historical waterfall reallocation & repair...');
  const repairRes = await fetch('http://localhost:4001/api/v1/admin/reconciliation/indent-po/repair', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token
    },
    body: JSON.stringify({ dryRun: false })
  });
  const repairData = await repairRes.json();
  console.log('\n=== REPAIR EXECUTION RESULT ===');
  console.log(JSON.stringify(repairData, null, 2));

  // Check eligible lines total count now
  const eligibleRes = await fetch('http://localhost:4001/api/v1/indents/eligible-lines?pageSize=1', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const eligibleData = await eligibleRes.json();
  console.log('\n=== NEW TOTAL ELIGIBLE LINES IN CREATE PO ===');
  console.log('Total eligible lines:', eligibleData.meta?.total ?? eligibleData.data?.length);
}

run().catch(console.error);
