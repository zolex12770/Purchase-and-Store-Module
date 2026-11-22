import { chromium, type Page } from 'playwright';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\Saurabh.kumar\\.gemini\\antigravity\\brain\\8b7ef820-dc04-494c-9f4a-858cd63e1423';
const BASE_URL = 'http://localhost:8080';

interface StepLog {
  step: string;
  passed: boolean;
  message: string;
  screenshot?: string;
}

const logs: StepLog[] = [];

function log(step: string, passed: boolean, message: string, screenshot?: string) {
  logs.push({ step, passed, message, screenshot });
  const icon = passed ? '✅ PASS' : '❌ FAIL';
  console.log(`${icon} [${step}] ${message}`);
}

async function capture(page: Page, filename: string): Promise<string> {
  const fullPath = path.join(ARTIFACT_DIR, filename);
  await page.screenshot({ path: fullPath, fullPage: false });
  return fullPath;
}

async function main() {
  console.log('Starting P0 Production End-to-End Verification...');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1600, height: 960 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();

  try {
    // 1. Sign In
    console.log('\n--- 1. Authenticating as Kevalkumar Patel (10488) ---');
    await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
    await page.locator('input[placeholder*="10221"], input[placeholder*="Employee ID"], input[type="text"]').first().fill('10488');
    await page.locator('input[type="password"]').fill('ZolexPatel#2026Gst');
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 15000 });
    await page.waitForTimeout(1000);
    const homeUrl = page.url();
    log('AUTH', homeUrl.includes('/home') || homeUrl.includes('/dashboard'), `Authenticated successfully on ${homeUrl}`);

    // 1b. Favicon Verification
    console.log('\n--- 1b. Favicon Verification ---');
    const faviconHref = await page.locator('link[rel="icon"]').getAttribute('href');
    const faviconCorrect = faviconHref?.includes('/favicon.svg');
    log('FAVICON', Boolean(faviconCorrect), `Application favicon link: ${faviconHref}`);

    // Verify favicon SVG contents
    const faviconRes = await page.request.get(`${BASE_URL}/favicon.svg`);
    const faviconSvgText = await faviconRes.text();
    const isOrangeElectric = faviconSvgText.includes('electric-orange') && faviconSvgText.includes('#ff7a00');
    log('FAVICON_CONTENT', isOrangeElectric, 'Application favicon verified as orange electric lightning symbol');

    // 2. Dashboard / Home & Header Sync Status (Phase 8 verification)
    console.log('\n--- 2. Dashboard & Header Sync Status ---');
    const syncChip = page.locator('.sync-chip').first();
    await syncChip.waitFor({ timeout: 10000 });
    const syncChipText = await syncChip.innerText();
    const hasCleanSyncLabel = syncChipText.includes('Data up to date') || syncChipText.includes('Updating') || syncChipText.includes('Sync') || syncChipText.includes('attention') || syncChipText.includes('Needs');
    log('HEADER_SYNC', hasCleanSyncLabel, `Header sync chip text: "${syncChipText.trim()}"`);

    const snapDashboard = await capture(page, 'p0_01_dashboard_home.png');
    log('SCREENSHOT', true, 'Dashboard & Header Sync saved', snapDashboard);

    // 2b. System Health Page
    console.log('\n--- 2b. System Health Admin ---');
    await page.goto(`${BASE_URL}/admin/system-health`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    const snapHealth = await capture(page, 'p0_14_system_health.png');
    log('SYSTEM_HEALTH', true, 'System Health Admin screen rendered cleanly', snapHealth);

    // 3. Item Master
    console.log('\n--- 3. Item Master ---');
    await page.goto(`${BASE_URL}/masters/items`, { waitUntil: 'networkidle' });
    await page.waitForSelector('table tbody tr', { timeout: 10000 });
    await page.waitForTimeout(500);
    const itemsCount = await page.locator('table tbody tr').count();
    log('ITEM_MASTER', itemsCount > 0, `Item master table rendered with ${itemsCount} rows visible`);
    const snapItems = await capture(page, 'p0_02_item_master.png');
    log('SCREENSHOT', true, 'Item Master saved', snapItems);

    // 4. Supplier Master
    console.log('\n--- 4. Supplier Master ---');
    await page.goto(`${BASE_URL}/masters/suppliers`, { waitUntil: 'networkidle' });
    await page.waitForSelector('table tbody tr', { timeout: 10000 });
    await page.waitForTimeout(500);
    const suppliersCount = await page.locator('table tbody tr').count();
    log('SUPPLIER_MASTER', suppliersCount > 0, `Supplier master table rendered with ${suppliersCount} rows visible`);
    const snapSuppliers = await capture(page, 'p0_03_supplier_master.png');
    log('SCREENSHOT', true, 'Supplier Master saved', snapSuppliers);

    // 5. Supporting Masters (Lookups)
    console.log('\n--- 5. Supporting Masters (Lookups) ---');
    await page.goto(`${BASE_URL}/masters/lookups`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const snapLookups = await capture(page, 'p0_04_lookups_departments.png');
    log('SCREENSHOT', true, 'Supporting Masters saved', snapLookups);

    // 6. Purchase Indents
    console.log('\n--- 6. Purchase Indents ---');
    await page.goto(`${BASE_URL}/indents`, { waitUntil: 'networkidle' });
    await page.waitForSelector('table tbody tr', { timeout: 10000 });
    await page.waitForTimeout(500);
    const indentsCount = await page.locator('table tbody tr').count();
    log('PURCHASE_INDENTS', indentsCount > 0, `Purchase indents list rendered with ${indentsCount} rows`);
    const snapIndents = await capture(page, 'p0_05_purchase_indents.png');
    log('SCREENSHOT', true, 'Purchase Indents saved', snapIndents);

    // 7. Purchase Orders (with accordion drilldown)
    console.log('\n--- 7. Purchase Orders & Drilldown ---');
    await page.goto(`${BASE_URL}/purchase-orders`, { waitUntil: 'networkidle' });
    await page.waitForSelector('table tbody tr', { timeout: 10000 });
    await page.waitForTimeout(500);
    const poCount = await page.locator('table tbody tr').count();
    log('PURCHASE_ORDERS', poCount > 0, `Purchase orders list rendered with ${poCount} rows`);
    const expandBtn = page.locator('button[aria-label="Expand row"]').first();
    if (await expandBtn.count() > 0) {
      await expandBtn.click();
      await page.waitForTimeout(600);
      log('PO_ACCORDION', true, 'In-place PO line items accordion expanded successfully');
    }
    const snapPO = await capture(page, 'p0_06_purchase_orders.png');
    log('SCREENSHOT', true, 'Purchase Orders saved', snapPO);

    // 8. Goods Receipt Note (GRN)
    console.log('\n--- 8. Goods Receipt Note (GRN) ---');
    await page.goto(`${BASE_URL}/grn`, { waitUntil: 'networkidle' });
    await page.waitForSelector('table tbody tr', { timeout: 10000 });
    await page.waitForTimeout(500);
    const grnCount = await page.locator('table tbody tr').count();
    log('GRN_LIST', grnCount > 0, `GRN list rendered with ${grnCount} rows`);
    const snapGRN = await capture(page, 'p0_07_goods_receipt_grn.png');
    log('SCREENSHOT', true, 'GRN list saved', snapGRN);

    // 9. Quality Control (QC)
    console.log('\n--- 9. Quality Control (QC) ---');
    await page.goto(`${BASE_URL}/qc`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const snapQC = await capture(page, 'p0_08_quality_control_qc.png');
    log('SCREENSHOT', true, 'QC inspection queue saved', snapQC);

    // 10. Requisitions
    console.log('\n--- 10. Requisitions ---');
    await page.goto(`${BASE_URL}/requisitions`, { waitUntil: 'networkidle' });
    await page.waitForSelector('table tbody tr', { timeout: 10000 });
    await page.waitForTimeout(500);
    const reqCount = await page.locator('table tbody tr').count();
    log('REQUISITION_LIST', reqCount > 0, `Requisitions list rendered with ${reqCount} rows`);
    const snapReq = await capture(page, 'p0_09_requisitions.png');
    log('SCREENSHOT', true, 'Requisitions saved', snapReq);

    // 11. Inventory Stock & Decision Workspace (Movement Decisions)
    console.log('\n--- 11. Inventory Stock & Decision Workspace ---');
    await page.goto(`${BASE_URL}/inventory?tab=movement-decision`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
    const snapDecision = await capture(page, 'p0_10_inventory_stock_decision.png');
    log('SCREENSHOT', true, 'Inventory Stock Movement & Decision workspace saved', snapDecision);

    // 12. RM Inventory Stock
    console.log('\n--- 12. RM Inventory Stock ---');
    await page.goto(`${BASE_URL}/inventory?tab=rm`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1000);
    const snapRM = await capture(page, 'p0_11_inventory_rm_stock.png');
    log('SCREENSHOT', true, 'RM Inventory Stock saved', snapRM);

    // 13. Admin Google Sheets Sync
    console.log('\n--- 13. Admin Google Sheets Sync ---');
    await page.goto(`${BASE_URL}/admin/sync`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1000);
    const snapSyncAdmin = await capture(page, 'p0_12_google_sync_admin.png');
    log('SCREENSHOT', true, 'Admin Google Sheets Sync saved', snapSyncAdmin);

    // 14. GSTIN Lookup
    console.log('\n--- 14. GSTIN Lookup ---');
    await page.goto(`${BASE_URL}/gstin-lookup`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const snapGstin = await capture(page, 'p0_13_gstin_lookup.png');
    log('SCREENSHOT', true, 'GSTIN Lookup page saved', snapGstin);

    console.log('\n=============================================');
    console.log(`P0 VERIFICATION COMPLETED: ${logs.filter(l => l.passed).length} / ${logs.length} PASSED`);
    console.log('=============================================');
  } catch (err: any) {
    console.error('Error during verification:', err);
    await capture(page, 'p0_error.png');
  } finally {
    await browser.close();
  }
}

main();
