import { PGlite } from '@electric-sql/pglite';
import path from 'path';
import os from 'os';

const dataDir = process.env.ZOLEX_DATA_ROOT || path.join(os.homedir(), 'ZolexERP', 'data');

async function main() {
  console.log('Inspecting data dir:', dataDir);
  const db = new PGlite(dataDir);

  const tables = await db.query(`
    SELECT table_name 
    FROM information_schema.tables 
    WHERE table_schema = 'public' AND table_name LIKE '%requisition%'
    ORDER BY table_name;
  `);
  console.log('Requisition tables/views:', tables.rows);

  for (const row of tables.rows) {
    try {
      const count = await db.query(`SELECT count(*) as cnt FROM ${row.table_name}`);
      console.log(`Table/View ${row.table_name}: ${count.rows[0].cnt} rows`);
    } catch (e) {
      console.log(`Table/View ${row.table_name}: error querying count (${e.message})`);
    }
  }

  // Check foreign keys referencing requisition_headers
  const fks = await db.query(`
    SELECT
      tc.table_name, kcu.column_name,
      ccu.table_name AS foreign_table_name,
      ccu.column_name AS foreign_column_name 
    FROM 
      information_schema.table_constraints AS tc 
      JOIN information_schema.key_column_usage AS kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage AS ccu
        ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
    WHERE tc.constraint_type = 'FOREIGN KEY' AND (ccu.table_name LIKE '%requisition%' OR tc.table_name LIKE '%requisition%');
  `);
  console.log('Foreign Keys related to requisition:', fks.rows);

  // Check stock_ledger references
  const stockRef = await db.query(`
    SELECT txn_type, count(*) as cnt 
    FROM stock_ledger 
    WHERE txn_type LIKE '%REQ%' 
    GROUP BY txn_type;
  `);
  console.log('Stock ledger REQ txns:', stockRef.rows);

  // Check if stock_ledger has columns referencing requisition
  const stockCols = await db.query(`
    SELECT column_name 
    FROM information_schema.columns 
    WHERE table_name = 'stock_ledger' AND column_name LIKE '%req%';
  `);
  console.log('Stock ledger req columns:', stockCols.rows);

  await db.close();
}

main().catch(console.error);
