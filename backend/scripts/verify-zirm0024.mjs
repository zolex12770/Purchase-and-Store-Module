const fetch = globalThis.fetch || (await import('node-fetch')).default;

async function run() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const loginData = await loginRes.json();
  const token = loginData.data.accessToken;

  const reportRes = await fetch('http://localhost:4001/api/v1/admin/reconciliation/indent-po/report?indentNo=ZI/RM/0024', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const reportData = await reportRes.json();
  console.log('=== RECONCILIATION REPORT FOR ZI/RM/0024 ===');
  for (const l of reportData.data) {
    console.log(`Line ${l.lineNo} (${l.itemCode} - ${l.itemDescription}):`);
    console.log(`  indentQty: ${l.indentQty}, totalPoQty: ${l.totalPoQty}, pendingQty: ${l.pendingQty}`);
    console.log(`  status: ${l.lineStatus}, isEligibleForPo: ${l.isEligibleForPo}, discrepancy: ${l.discrepancyStatus}`);
    for (const po of l.linkedPOs) {
      console.log(`    -> PO: ${po.poNo} | Supplier: ${po.supplierName} | Consumed: ${po.consumedQty}`);
    }
  }

  const eligibleRes = await fetch('http://localhost:4001/api/v1/indents/eligible-lines?search=ZI/RM/0024', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const eligibleData = await eligibleRes.json();
  console.log('\n=== ELIGIBLE LINES FOR CREATE PO (SEARCH ZI/RM/0024) ===');
  console.log('Returned lines count:', eligibleData.data?.length || 0);
  console.log('Lines:', JSON.stringify(eligibleData.data || [], null, 2));
}

run().catch(console.error);
