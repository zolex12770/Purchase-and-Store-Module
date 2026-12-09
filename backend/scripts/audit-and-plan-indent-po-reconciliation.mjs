async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const data = await loginRes.json();
  const token = data.data.accessToken;

  // Fetch all 263 over-ordered indent lines
  let page = 1;
  const overOrderedRows = [];
  while (true) {
    const res = await fetch(`http://localhost:4001/api/v1/admin/data-management/integrity/INDENT_LINE_OVER_ORDERED/rows?pageSize=100&page=${page}`, {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (!res.ok) break;
    const json = await res.json();
    if (!json.data || !json.data.length) break;
    overOrderedRows.push(...json.data);
    if (page >= json.meta.totalPages) break;
    page++;
  }

  console.log(`Auditing ${overOrderedRows.length} over-ordered indent line cases...`);

  // Group by indentId
  const indents = new Map();
  for (const r of overOrderedRows) {
    const [indentNo, itemCode] = r.docNo.split(' / ');
    const indentId = r.entityId;
    if (!indents.has(indentId)) {
      indents.set(indentId, { indentNo, items: new Set() });
    }
    indents.get(indentId).items.add(itemCode);
  }

  console.log(`Unique Indents affected: ${indents.size}`);

  let multiLineIndentsCount = 0;
  let singleLineIndentsCount = 0;
  let linesToReconcile = 0;

  for (const [indentId, info] of indents.entries()) {
    const indRes = await fetch(`http://localhost:4001/api/v1/indents/${indentId}`, {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (!indRes.ok) continue;
    const indJson = await indRes.json();
    const lines = indJson.data?.lines || [];

    for (const itemCode of info.items) {
      const itemLines = lines.filter(l => l.item_code === itemCode);
      if (itemLines.length > 1) {
        multiLineIndentsCount++;
        linesToReconcile += itemLines.length;
      } else {
        singleLineIndentsCount++;
      }
    }
  }

  console.log('\n=== AUDIT CLASSIFICATION RESULTS ===');
  console.log(`Multi-line item groups (like ZI/RM/0024): ${multiLineIndentsCount}`);
  console.log(`Single-line repeat orders: ${singleLineIndentsCount}`);
  console.log(`Total lines in multi-line groups that can be redistributed: ${linesToReconcile}`);
}

main().catch(console.error);
