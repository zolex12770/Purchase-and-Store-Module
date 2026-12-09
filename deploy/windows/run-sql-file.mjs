// Runs ONE .sql file against the ERP's PGlite database, as written (a file that holds BEGIN ... COMMIT is one
// transaction). The backend MUST be stopped first (PGlite allows one process):
//   pm2 stop zolex-purchase-backend
//   node deploy\windows\run-sql-file.mjs C:\Users\Saurabh.kumar\ZolexERP\data deploy\windows\rollback-146.sql
// Prints the schema version before and after. Exit 1 on any error (nothing of a failed transaction is kept).
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const [dataDir, sqlFile] = process.argv.slice(2);
if (!dataDir || !sqlFile) { console.error('usage: node run-sql-file.mjs <PGlite data dir> <file.sql>'); process.exit(2); }
if (!existsSync(resolve(dataDir, 'PG_VERSION'))) { console.error(`not a PGlite data directory: ${dataDir}`); process.exit(2); }
const backend = resolve(dirname(fileURLToPath(import.meta.url)), '../../backend/package.json');
const { PGlite } = await import(pathToFileURL(createRequire(backend).resolve('@electric-sql/pglite')).href);
const db = new PGlite(resolve(dataDir));
const version = async () => (await db.query('SELECT max(version) AS v FROM schema_migrations')).rows[0]?.v;
try {
  console.log('schema before:', await version());
  await db.exec(readFileSync(sqlFile, 'utf8'));
  console.log('schema after: ', await version());
  console.log('OK');
} catch (e) {
  console.error('FAILED:', e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  await db.close();
}
