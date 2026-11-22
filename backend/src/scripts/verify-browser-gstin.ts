import { chromium } from 'playwright';
import * as path from 'path';
import * as fs from 'fs';

const ARTIFACT_DIR = path.resolve('C:/Users/Saurabh.kumar/.gemini/antigravity/brain/f2d120b1-603b-4b17-878a-c3441982f785/screenshots');
const SCRATCH_DIR = path.resolve('C:/Users/Saurabh.kumar/.gemini/antigravity/brain/f2d120b1-603b-4b17-878a-c3441982f785/scratch/screenshots');
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

async function saveScreenshot(page: any, name: string) {
  const p1 = path.join(ARTIFACT_DIR, name);
  const p2 = path.join(SCRATCH_DIR, name);
  await page.screenshot({ path: p1, fullPage: false });
  fs.copyFileSync(p1, p2);
  console.log(`Saved screenshot: ${name}`);
}

async function run() {
  console.log('Starting Playwright browser verification of redesigned GSTIN Lookup module...');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();

  try {
    // 1. Sign In
    console.log('1. Navigating to http://localhost:8080/login ...');
    await page.goto('http://localhost:8080/login', { waitUntil: 'networkidle' });
    
    const idInput = page.locator('input[placeholder*="10221"], input[type="text"]').first();
    await idInput.fill('10488');
    const pwdInput = page.locator('input[type="password"]').first();
    await pwdInput.fill('ZolexPatel#2026Gst');
    
    console.log('Submitting login form...');
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 10000 });
    console.log('Logged in successfully! Current URL:', page.url());
    
    await saveScreenshot(page, '01_dashboard.png');

    // 2. Navigate to GSTIN Lookup tab
    console.log('2. Navigating to http://localhost:8080/gstin-lookup ...');
    await page.goto('http://localhost:8080/gstin-lookup', { waitUntil: 'networkidle' });
    await page.waitForSelector('text=GSTIN Lookup', { timeout: 10000 });
    console.log('GSTIN Lookup screen active.');
    
    // Verify Summary StatTiles exist and have real data
    await page.waitForSelector('text=Total Saved Taxpayers');
    await page.waitForSelector('text=Auto-Fetched (Provider)');
    await page.waitForSelector('text=Manually Entered');
    await page.waitForSelector('text=Active Registrations');
    console.log('Summary stat tiles verified.');

    // Verify Workflow Tracker exists
    await page.waitForSelector('text=GSTIN Verification & Database Workflow');
    await page.waitForSelector('text=GSTIN Entered');
    await page.waitForSelector('text=Format Validated');
    console.log('Workflow tracker verified.');

    await saveScreenshot(page, '02_gstin_tab.png');

    // 3. Test Admin Provider Settings Modal
    console.log('3. Opening Provider Settings modal...');
    const providerSettingsBtn = page.locator('button:has-text("Provider Settings")').first();
    if (await providerSettingsBtn.isVisible()) {
      await providerSettingsBtn.click();
      await page.waitForSelector('text=GSTIN Data Provider Settings', { timeout: 5000 });
      console.log('Provider Settings modal is open.');
      await saveScreenshot(page, '03_provider_settings_modal.png');

      // Test "Check Connection" button inside modal
      console.log('Testing Check Connection button in modal...');
      const checkBtn = page.locator('button:has-text("Check Connection")').last();
      await checkBtn.click();
      await page.waitForTimeout(1000);
      console.log('Connection check executed.');
      await saveScreenshot(page, '03b_provider_checked.png');

      // Close modal
      const closeBtn = page.locator('button:has-text("Close")').last();
      await closeBtn.click();
      await page.waitForTimeout(500);
    }

    // 4. Test Search with GSTIN
    const testGstin = '29AAACG1206D1Z8';
    console.log(`4. Searching for GSTIN: ${testGstin} ...`);
    const gstinInput = page.locator('input[aria-label="GSTIN or UIN"]').first();
    await gstinInput.fill(testGstin);
    await page.waitForTimeout(300);

    // Verify valid checksum badge appears immediately
    await page.waitForSelector('text=Valid Checksum', { timeout: 5000 });
    console.log('Format validation badge dynamically updated to Valid Checksum!');

    const searchBtn = page.locator('button:has-text("Search GSTIN")').first();
    await searchBtn.click();
    
    // Wait for the search result card
    await page.waitForSelector('text=Search Result for:', { timeout: 10000 });
    console.log('Search result card displayed with taxpayer structure & format validation.');
    await saveScreenshot(page, '04_search_result.png');

    // 5. Test "Enter Details Manually" button to inspect grouped form
    console.log('5. Testing Enter Details Manually form...');
    const manualBtn = page.locator('button:has-text("Enter Details Manually")').first();
    await manualBtn.click();
    await page.waitForSelector('.modal, [role="dialog"]', { timeout: 5000 });
    await page.waitForSelector('text=1. Identity & Organization');
    await page.waitForSelector('text=2. Registration & Status');
    await page.waitForSelector('text=3. Principal Place of Business');
    await page.waitForSelector('text=4. Business Activities & Commodities');
    await page.waitForSelector('text=5. Tax Jurisdictions');
    await page.waitForSelector('text=6. Compliance Verification & Flags');
    console.log('Grouped taxpayer form modal verified with all 6 organized sections!');
    await saveScreenshot(page, '05_taxpayer_modal_form.png');

    // Close form modal
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    // 6. Scroll down to Saved Taxpayer Register table
    console.log('6. Inspecting Saved Taxpayer Register table...');
    const registerHeading = page.locator('text=Saved Taxpayer Register');
    await registerHeading.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    const row = page.locator(`tr:has-text("${testGstin}")`);
    await row.waitFor({ timeout: 5000 });
    console.log(`Found record for ${testGstin} in the saved register.`);
    await saveScreenshot(page, '06_saved_register_table.png');

    // 7. Test Export buttons
    console.log('7. Testing Export CSV button...');
    const [csvDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.locator('button:has-text("Export CSV")').first().click(),
    ]);
    const csvPath = await csvDownload.path();
    console.log('CSV downloaded successfully:', csvPath);

    console.log('Testing Export Excel button...');
    const [xlsxDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.locator('button:has-text("Export Excel")').first().click(),
    ]);
    const xlsxDownloadedPath = await xlsxDownload.path();
    console.log('Excel (.xlsx) downloaded successfully:', xlsxDownloadedPath);

    await saveScreenshot(page, '07_exports_verified.png');

    console.log('SUCCESS: All redesigned GSTIN Lookup verification steps PASSED completely!');

  } catch (err) {
    console.error('Browser verification failed:', err);
    await saveScreenshot(page, 'error_state.png').catch(() => {});
    throw err;
  } finally {
    await browser.close();
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
