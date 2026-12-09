import { google } from 'googleapis';
import path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ path: 'backend/.env' });

const keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || 'C:\\secure\\google-service-account.json';

const auth = new google.auth.GoogleAuth({
  keyFile,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

const sheets = google.sheets({ version: 'v4', auth });

const targets = [
  { name: 'Conversion & Moulding', id: '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8' },
  { name: 'Outsourced FMS', id: '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4' },
  { name: 'Returnable Gate Pass', id: '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs' },
  { name: 'Separate Database Sheet', id: '1LVJFBFlFLoJl4s0TOvrr5hPX522ZImiAGOAGAP2OiHw' },
];

async function inspect() {
  for (const t of targets) {
    console.log(`\n=== Checking: ${t.name} (${t.id}) ===`);
    try {
      const meta = await sheets.spreadsheets.get({ spreadsheetId: t.id });
      console.log('Title:', meta.data.properties?.title);
      console.log('Tabs:', meta.data.sheets?.map(s => `${s.properties?.title} (gid: ${s.properties?.sheetId})`));
    } catch (err) {
      console.error(`Error reading ${t.name}:`, err.message);
    }
  }
}

inspect();
