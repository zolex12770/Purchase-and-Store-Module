import { query } from '../dist/db/index.js';

async function main() {
  const all = await query('SELECT id, category, code, name, is_active, is_system, extra, created_at FROM lookups WHERE category = \'INDENT_TYPE\' ORDER BY id');
  console.log('Total INDENT_TYPE in lookups:', all.length);

  const naRows = all.filter(r => r.name.includes('#N/A') || r.code.includes('_N_A'));
  console.log('Rows containing #N/A:', naRows.length);

  const validRows = all.filter(r => !r.name.includes('#N/A') && !r.code.includes('_N_A'));
  console.log('Valid/Non-N/A rows count:', validRows.length);
  console.log('Valid rows:', validRows);

  // Check references in purchase_indent_headers, purchase_orders, items
  const indentRefs = await query('SELECT indent_type_id, COUNT(*) AS count FROM purchase_indent_headers GROUP BY indent_type_id');
  console.log('purchase_indent_headers refs:', indentRefs);

  const poRefs = await query('SELECT po_type_id, COUNT(*) AS count FROM purchase_orders GROUP BY po_type_id');
  console.log('purchase_orders po_type_id refs:', poRefs);

  const itemRefs = await query('SELECT indent_type_id, COUNT(*) AS count FROM items WHERE indent_type_id IS NOT NULL GROUP BY indent_type_id');
  console.log('items indent_type_id refs:', itemRefs);

  // Check if any invalid/N/A rows are referenced anywhere
  const naIds = naRows.map(r => r.id);
  const indentsUsingNa = indentRefs.filter(r => naIds.includes(Number(r.indent_type_id)));
  console.log('Indents using NA rows:', indentsUsingNa);

  const posUsingNa = poRefs.filter(r => naIds.includes(Number(r.po_type_id)));
  console.log('POs using NA rows:', posUsingNa);

  const itemsUsingNa = itemRefs.filter(r => naIds.includes(Number(r.indent_type_id)));
  console.log('Items using NA rows:', itemsUsingNa);

  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
