async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const login = await loginRes.json();
  const token = login.data.accessToken;
  const h = { 'Authorization': 'Bearer ' + token };

  // 1. Items indent_type summary
  const itemsTypeMap = new Map();
  let naCount = 0;
  let totalItems = 0;
  let page = 1;
  while (true) {
    const r = await fetch(`http://localhost:4001/api/v1/items?page=${page}&pageSize=100`, { headers: h }).then(r => r.json());
    if (!r.data) break;
    for (const item of r.data) {
      totalItems++;
      const name = item.indent_type_name ?? '';
      if (name.includes('#N/A') || name.includes('Loading...')) {
        naCount++;
      } else {
        const k = `${item.indent_type_id ?? 'null'}:${name}`;
        itemsTypeMap.set(k, (itemsTypeMap.get(k) || 0) + 1);
      }
    }
    if (!r.meta?.hasNext || page >= 500) break;
    page++;
  }
  console.log('Total items scanned:', totalItems, 'N/A/Loading count:', naCount);
  console.log('Valid Item indent_types:', Object.fromEntries(itemsTypeMap));

  // 2. Indents total and indent_type distribution
  const indTypeMap = new Map();
  let totalIndents = 0;
  page = 1;
  while (true) {
    const r = await fetch(`http://localhost:4001/api/v1/indents?page=${page}&pageSize=100`, { headers: h }).then(r => r.json());
    if (!r.data) break;
    for (const row of r.data) {
      totalIndents++;
      const k = `${row.indent_type_id ?? 'null'}:${row.indent_type_name ?? ''}`;
      indTypeMap.set(k, (indTypeMap.get(k) || 0) + 1);
    }
    if (!r.meta?.hasNext || page >= 500) break;
    page++;
  }
  console.log('Total indents:', totalIndents, 'Indent types:', Object.fromEntries(indTypeMap));

  // 3. POs total and po_type distribution
  const poTypeMap = new Map();
  let totalPos = 0;
  page = 1;
  while (true) {
    const r = await fetch(`http://localhost:4001/api/v1/purchase-orders?page=${page}&pageSize=100`, { headers: h }).then(r => r.json());
    if (!r.data) break;
    for (const row of r.data) {
      totalPos++;
      const k = `${row.po_type_id ?? 'null'}:${row.po_type_name ?? ''}`;
      poTypeMap.set(k, (poTypeMap.get(k) || 0) + 1);
    }
    if (!r.meta?.hasNext || page >= 500) break;
    page++;
  }
  console.log('Total POs:', totalPos, 'PO types:', Object.fromEntries(poTypeMap));

  // 4. GRNs total and grn_type distribution
  const grnTypeMap = new Map();
  let totalGrns = 0;
  page = 1;
  while (true) {
    const r = await fetch(`http://localhost:4001/api/v1/grns?page=${page}&pageSize=100`, { headers: h }).then(r => r.json());
    if (!r.data) break;
    for (const row of r.data) {
      totalGrns++;
      const k = `${row.grn_type_id ?? 'null'}:${row.grn_type_name ?? ''}`;
      grnTypeMap.set(k, (grnTypeMap.get(k) || 0) + 1);
    }
    if (!r.meta?.hasNext || page >= 500) break;
    page++;
  }
  console.log('Total GRNs:', totalGrns, 'GRN types:', Object.fromEntries(grnTypeMap));
}

main().catch(console.error);
