import { google } from 'googleapis';

const keyFile = 'C:\\secure\\google-service-account.json';
const auth = new google.auth.GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
const sheets = google.sheets({ version: 'v4', auth });

async function findLimits() {
  console.log('--- Checking Returnable Gate Pass FMS Limits ---');
  const gId = '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs';
  const gRes = await sheets.spreadsheets.values.get({ spreadsheetId: gId, range: "'Returnable Gate Pass FMS'!A9:E1500" });
  const gRows = gRes.data.values || [];
  let lastRealGpRow = -1;
  let realCount = 0;
  gRows.forEach((r, idx) => {
    const gpNo = r[0] ? r[0].trim() : '';
    const itemDesc = r[4] ? r[4].trim() : '';
    if (gpNo && gpNo !== '-' && itemDesc) {
      lastRealGpRow = idx + 9;
      realCount++;
    }
  });
  console.log('Gate Pass: Real rows count:', realCount, 'Last Real Row Index:', lastRealGpRow);
  if (lastRealGpRow > 0) {
    const lastRowData = gRows[lastRealGpRow - 9];
    console.log('Last Real GP Row Data:', lastRowData);
  }

  console.log('\n--- Checking FMS Limits ---');
  const fId = '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4';
  const fRes = await sheets.spreadsheets.values.get({ spreadsheetId: fId, range: "'FMS'!A8:I1000" });
  const fRows = fRes.data.values || [];
  let lastRealFmsRow = -1;
  let realFmsCount = 0;
  fRows.forEach((r, idx) => {
    const dcNo = r[0] ? r[0].trim() : '';
    const itemName = r[8] ? r[8].trim() : '';
    if (dcNo && dcNo !== '-' && itemName) {
      lastRealFmsRow = idx + 8;
      realFmsCount++;
    }
  });
  console.log('FMS: Real rows count:', realFmsCount, 'Last Real Row Index:', lastRealFmsRow);
  if (lastRealFmsRow > 0) {
    const lastFmsData = fRows[lastRealFmsRow - 8];
    console.log('Last Real FMS Row Data:', lastFmsData);
  }

  console.log('\n--- Checking JW-Outward Limits ---');
  const cId = '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8';
  const cRes = await sheets.spreadsheets.values.get({ spreadsheetId: cId, range: "'JW-Outward'!A6:I500" });
  const cRows = cRes.data.values || [];
  let lastRealConvRow = -1;
  let realConvCount = 0;
  cRows.forEach((r, idx) => {
    const challanNo = r[2] ? r[2].trim() : '';
    const itemName = r[7] ? r[7].trim() : '';
    if (challanNo && challanNo !== '-' && itemName) {
      lastRealConvRow = idx + 6;
      realConvCount++;
    }
  });
  console.log('JW-Outward: Real rows count:', realConvCount, 'Last Real Row Index:', lastRealConvRow);
}

findLimits().catch(console.error);
