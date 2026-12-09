import dotenv from 'dotenv';
dotenv.config({ path: 'backend/.env' });
import { ingestAllJobWorkSheets, syncToReplicaSheet } from '../dist/modules/job-work/sync-engine.js';
import { closeDatabase } from '../dist/db/index.js';

async function main() {
  console.log('=== Ingesting all Job Work Sheets into ERP ===');
  try {
    const ingestRes = await ingestAllJobWorkSheets();
    console.log('Ingest Result:', JSON.stringify(ingestRes, null, 2));

    console.log('\n=== Mirroring to Replica Database Sheet ===');
    const replicaRes = await syncToReplicaSheet();
    console.log('Replica Result:', JSON.stringify(replicaRes, null, 2));
  } catch (err) {
    console.error('Error during Job Work sync:', err);
  } finally {
    await closeDatabase();
    process.exit(0);
  }
}

main();
