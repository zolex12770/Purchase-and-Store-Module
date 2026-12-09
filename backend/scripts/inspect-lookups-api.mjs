async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const login = await loginRes.json();
  const token = login.data.accessToken;
  const h = { 'Authorization': 'Bearer ' + token };

  const categories = [
    'DEPARTMENT', 'COST_CENTRE', 'ITEM_TYPE', 'MAIN_GROUP', 'SUB_MAIN_GROUP',
    'UOM', 'INDENT_TYPE', 'PO_TYPE', 'CURRENCY', 'PAYMENT_TERMS', 'STATE', 'CITY',
    'GRN_TYPE', 'PACKING_TYPE', 'LOCATION', 'MACHINE'
  ];

  for (const cat of categories) {
    const res = await fetch(`http://localhost:4001/api/v1/lookups/${cat}`, { headers: h });
    const json = await res.json();
    console.log(`Category ${cat}: count = ${json.data?.length}`);
    const matchesRaw = json.data?.filter(r => r.name.toLowerCase().includes('raw'));
    if (matchesRaw?.length) {
      console.log(`  -> Matches 'raw' in ${cat}:`, matchesRaw.map(r => ({ id: r.id, code: r.code, name: r.name, is_active: r.is_active })));
    }
  }

  // Also check /lookups/options
  const optRes = await fetch('http://localhost:4001/api/v1/lookups/options', { headers: h });
  const optJson = await optRes.json();
  console.log('Options keys:', Object.keys(optJson.data || {}));
  for (const k of Object.keys(optJson.data || {})) {
    console.log(`  Option ${k}: count = ${optJson.data[k]?.length}`);
  }
}

main().catch(console.error);
