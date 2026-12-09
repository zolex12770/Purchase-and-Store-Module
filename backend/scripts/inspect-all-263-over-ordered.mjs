import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';

async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const data = await loginRes.json();
  const token = data.data.accessToken;

  // Fetch all 263 over-ordered indent lines with pagination (pageSize <= 200)
  let page = 1;
  const rows = [];
  while (true) {
    const res = await fetch(`http://localhost:4001/api/v1/admin/data-management/integrity/INDENT_LINE_OVER_ORDERED/rows?pageSize=100&page=${page}`, {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (!res.ok) break;
    const json = await res.json();
    if (!json.data || !json.data.length) break;
    rows.push(...json.data);
    if (page >= json.meta.totalPages) break;
    page++;
  }
  console.log(`Total over-ordered rows fetched: ${rows.length}`);

  // Group by indent
  const indentMap = new Map();
  for (const r of rows) {
    const [indentNo, itemCode] = r.docNo.split(' / ');
    if (!indentMap.has(indentNo)) {
      indentMap.set(indentNo, []);
    }
    indentMap.get(indentNo).push({ itemCode, detail: r.detail, entityId: r.entityId });
  }

  console.log(`Unique Indents with over-ordered lines: ${indentMap.size}`);

  // Let's inspect the first 20 indents
  let sampleCount = 0;
  for (const [indentNo, items] of indentMap.entries()) {
    sampleCount++;
    if (sampleCount > 15) break;
    console.log(`\nIndent: ${indentNo} (ID: ${items[0].entityId})`);
    for (const item of items) {
      console.log(`  Item: ${item.itemCode} -> ${item.detail}`);
    }

    // Fetch this indent's lines from ERP
    const indRes = await fetch(`http://localhost:4001/api/v1/indents/${items[0].entityId}`, {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (indRes.ok) {
      const indJson = await indRes.ok ? await indRes.json() : null;
      const lines = indJson?.data?.lines || [];
      console.log(`  Total lines in indent: ${lines.length}`);
      for (const it of items) {
        const matchingLines = lines.filter(l => l.item_code === it.itemCode);
        console.log(`  Lines in Indent matching item ${it.itemCode}: ${matchingLines.length}`);
        for (const ml of matchingLines) {
          console.log(`    Line ${ml.line_no}: ID ${ml.indent_line_id}, Qty ${ml.indent_qty}, Ordered ${ml.ordered_qty}, Pending ${ml.pending_qty}`);
        }
      }
    }
  }
}

main().catch(console.error);
