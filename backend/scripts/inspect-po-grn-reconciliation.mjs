async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const data = await loginRes.json();
  const token = data.data.accessToken;

  // 1. Inspect PO_LINE_OVER_RECEIVED
  const overRes = await fetch('http://localhost:4001/api/v1/admin/data-management/integrity/PO_LINE_OVER_RECEIVED/rows?pageSize=10', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const overJson = await overRes.json();
  console.log('=== SAMPLES OF PO_LINE_OVER_RECEIVED ===');
  for (const r of overJson.data || []) {
    console.log(`Doc: ${r.docNo} -> ${r.detail}`);
  }

  // 2. Inspect GRN_LINE_NOT_LINKED_TO_PO
  const unlinkedRes = await fetch('http://localhost:4001/api/v1/admin/data-management/integrity/GRN_LINE_NOT_LINKED_TO_PO/rows?pageSize=10', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const unlinkedJson = await unlinkedRes.json();
  console.log('\n=== SAMPLES OF GRN_LINE_NOT_LINKED_TO_PO ===');
  for (const r of unlinkedJson.data || []) {
    console.log(`Doc: ${r.docNo} -> ${r.detail}`);
  }
}

main().catch(console.error);
