async function check() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const data = await loginRes.json();
  const token = data.data.accessToken;

  // Fetch Indent 5095 detail
  const indRes = await fetch('http://localhost:4001/api/v1/indents/5095', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const indDetail = await indRes.json();
  console.log('=== INDENT 5095 (ZI/PM/0272) ===');
  console.log('Header:', indDetail.data?.indent_no, indDetail.data?.status);
  for (const l of indDetail.data.lines) {
    console.log(`Line ${l.line_no}: ID ${l.indent_line_id}, Item: ${l.item_code}, Indent Qty: ${l.indent_qty}, Ordered: ${l.ordered_qty}, Pending: ${l.pending_qty}`);
  }

  // Let's check PO sources linked to this indent
  // We can fetch POs searching for ZI/PM/0272
  const poRes = await fetch('http://localhost:4001/api/v1/purchase-orders?search=ZI/PM/0272', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const poData = await poRes.json();
  console.log('\n=== POs LINKED TO ZI/PM/0272 (Count: ' + poData.data?.length + ') ===');
  for (const po of poData.data || []) {
    console.log(`PO: ${po.po_no}, Date: ${po.po_date}, Supplier: ${po.supplier_name}, Status: ${po.status}, Total Qty: ${po.total_po_qty}`);
    const pod = await (await fetch('http://localhost:4001/api/v1/purchase-orders/' + po.id, {
      headers: { 'Authorization': 'Bearer ' + token }
    })).json();
    for (const pol of pod.data?.lines || []) {
      for (const s of pol.sources || []) {
        console.log(`  -> Source: PO Line ${pol.line_no} (${pol.item_code}, Qty: ${pol.po_qty}) -> Indent Line ${s.indent_line_no} (${s.item_code}), Consumed: ${s.consumed_qty}`);
      }
    }
  }
}
check().catch(console.error);
