import { chromium } from 'playwright';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\Saurabh.kumar\\.gemini\\antigravity\\brain\\8b7ef820-dc04-494c-9f4a-858cd63e1423';
const BASE_URL = 'http://localhost:8080';

async function main() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 960 }, deviceScaleFactor: 1 });
  const page = await context.newPage();

  // Login
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
  await page.locator('input[placeholder*="10221"], input[placeholder*="Employee ID"], input[type="text"]').first().fill('10488');
  await page.locator('input[type="password"]').fill('ZolexPatel#2026Gst');
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 15000 });
  await page.waitForTimeout(1000);

  // FG
  await page.goto(`${BASE_URL}/inventory?tab=fg`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'p0_15_inventory_fg_stock.png') });
  console.log('FG screenshot saved');

  // WIP
  await page.goto(`${BASE_URL}/inventory?tab=wip`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'p0_16_inventory_wip_stock.png') });
  console.log('WIP screenshot saved');

  // TRADING
  await page.goto(`${BASE_URL}/inventory?tab=trading`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'p0_17_inventory_trading_stock.png') });
  console.log('TRADING screenshot saved');

  // GENERAL
  await page.goto(`${BASE_URL}/inventory?tab=general`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'p0_18_inventory_general_stock.png') });
  console.log('GENERAL screenshot saved');

  await browser.close();
}
main();
