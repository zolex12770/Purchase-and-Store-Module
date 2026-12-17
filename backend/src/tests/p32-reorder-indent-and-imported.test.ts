/**
 * Priority 1 & Priority 2 Verification Suite:
 *  - Automatic Reorder Level Indent Generation + Indent Type-wise Merging
 *  - Manual vs Auto Reorder source tracking, pipeline subtraction, NEEDS_CONFIG flagging
 *  - Concurrent trigger serialization & idempotency
 *  - Imported Items DB, API, Ambiguity Classification (VERIFICATION_REQUIRED), and sparse Col X Google Sheet write
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let buyerToken = '';
let uomId = 0;
let deptId = 0;
let ccId = 0;
let rmTypeId = 0;
let consTypeId = 0;
let domesticSupplierId = 0;
let foreignSupplierId = 0;

const PASSWORD = 'Reorder@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const get = (path: string, token = adminToken) => request(app).get(api(path)).set(auth(token));
const post = (path: string, body: object = {}, token = adminToken) => request(app).post(api(path)).set(auth(token)).send(body);
const put = (path: string, body: object = {}, token = adminToken) => request(app).put(api(path)).set(auth(token)).send(body);

async function mkItem(code: string, extra: Record<string, unknown> = {}): Promise<number> {
  const r = await post('/items', {
    itemCode: code,
    itemDescription: `Reorder test item ${code}`,
    uomId,
    departmentId: deptId,
    costCentreId: ccId,
    standardRate: '25',
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return Number(r.body.data.id);
}

async function receiveDirect(itemId: number, qty: string, supId = domesticSupplierId): Promise<void> {
  const r = await post('/grn', {
    mode: 'DIRECT',
    supplierId: supId,
    post: true,
    lines: [{ itemId, grnQty: qty, rate: '25' }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  app = createApp();

  const login = async (id: string, pw: string) =>
    (await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw })).body.data.accessToken as string;

  adminToken = await login('10221', 'Admin@12345');

  const roles = (await get('/roles')).body.data as { id: number; code: string }[];
  const lookup = async (category: string, code: string, name: string) => {
    const r = await post(`/lookups/${category}`, { code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return Number(r.body.data.id);
  };
  deptId = await lookup('DEPARTMENT', 'TRL-D', 'Reorder Test Dept');
  ccId = await lookup('COST_CENTRE', 'TRL-CC', 'Reorder Test CC');
  const ensureIndentType = async (code: string, name: string) => {
    const existing = await query<{ id: number }>(
      `SELECT id FROM lookups WHERE category = 'INDENT_TYPE' AND upper(code) = upper($1) LIMIT 1`,
      [code],
    );
    if (existing[0]) {
      await query(`UPDATE lookups SET is_active = TRUE WHERE id = $1`, [existing[0].id]);
      return Number(existing[0].id);
    }
    const inserted = await query<{ id: number }>(
      `INSERT INTO lookups (category, code, name, sort_order, is_active)
       VALUES ('INDENT_TYPE', $1, $2, 10, TRUE)
       RETURNING id`,
      [code, name],
    );
    return Number(inserted[0]!.id);
  };
  rmTypeId = await ensureIndentType('RM-TYPE', 'Raw Material');
  consTypeId = await ensureIndentType('CONS-TYPE', 'Consumable');
  uomId = (await get('/lookups/options')).body.data.UOM[0].id;

  const domSup = await post('/suppliers', {
    supplierName: 'Domestic Vendor Pvt Ltd',
    city: 'Mumbai',
    state: 'Maharashtra',
    country: 'India',
    paymentTerms: 'NET30',
  });
  expect(domSup.status).toBe(201);
  domesticSupplierId = Number(domSup.body.data.id);

  const forSup = await post('/suppliers', {
    supplierName: 'Shenzhen Precision Co Ltd',
    city: 'Shenzhen',
    state: 'Guangdong',
    country: 'China',
    currencyCode: 'USD',
    paymentTerms: 'NET30',
  });
  expect(forSup.status).toBe(201);
  foreignSupplierId = Number(forSup.body.data.id);

  const uRes = await post('/users', {
    employeeId: 'T-RL-BUYER',
    employeeName: 'Reorder Buyer',
    designation: 'Buyer',
    departmentId: deptId,
    password: PASSWORD,
    mustChangePassword: false,
    roleIds: [roles.find((x) => x.code === 'PURCHASE_USER')!.id],
  });
  expect(uRes.status).toBe(201);
  buyerToken = await login('T-RL-BUYER', PASSWORD);
});

afterAll(async () => {
  await closeDb?.();
});

describe('Priority 1 & 2 — Auto Reorder Level Indent Generation + Imported Items', () => {
  it('evaluates stock thresholds (>, ==, <, 0, inactive), merges same Indent Type into one Indent, separates different types, and flags unconfigured items', async () => {
    const { runReorderIndentCheck } = await import('../domain/reorder-indent.js');

    // A: Live stock 100 > reorder 50 -> NO indent
    const idA = await mkItem('RL-A-SAFE', { indentTypeId: rmTypeId, reorderLevel: '50', maxStock: '120' });
    await receiveDirect(idA, '100');

    // B: Live stock 50 == reorder 50 (max 120) -> Indent qty 70 (RM)
    const idB = await mkItem('RL-B-EQ', { indentTypeId: rmTypeId, reorderLevel: '50', maxStock: '120' });
    await receiveDirect(idB, '50');

    // C: Live stock 30 < reorder 50 (max 100) -> Indent qty 70 (RM) -> merges with B into ONE RM indent!
    const idC = await mkItem('RL-C-LOW', { indentTypeId: rmTypeId, reorderLevel: '50', maxStock: '100' });
    await receiveDirect(idC, '30');

    // D: Live stock 2 < reorder 10 (max 40) -> Indent qty 38 (Consumable) -> SEPARATE Consumable indent!
    const idD = await mkItem('RL-D-CONS', { indentTypeId: consTypeId, reorderLevel: '10', maxStock: '40' });
    await receiveDirect(idD, '2');

    // Z: reorder_level = 0 -> excluded
    await mkItem('RL-Z-ZERO', { indentTypeId: rmTypeId, reorderLevel: '0', maxStock: '50' });

    // INACT: inactive item with reorder_level = 10 -> excluded
    await mkItem('RL-INACT', { indentTypeId: rmTypeId, reorderLevel: '10', maxStock: '50', isActive: false });

    // NOCFG: missing maxStock, reorderQty, minStock -> flagged NEEDS_CONFIG, NO arbitrary indent
    const idNoCfg = await mkItem('RL-NOCFG', { indentTypeId: rmTypeId, reorderLevel: '20' });

    // NOTYPE: missing indentTypeId -> flagged NEEDS_CONFIG, NO untyped indent
    const idNoType = await mkItem('RL-NOTYPE', { reorderLevel: '20', maxStock: '50' });

    const res = await runReorderIndentCheck({ triggerEvent: 'MANUAL_SCAN' });
    expect(res.eligibleCount).toBe(3); // B, C, D
    expect(res.flaggedCount).toBe(2); // NOCFG, NOTYPE
    expect(res.createdIndents).toHaveLength(2); // 1 RM merged, 1 Consumable

    // Verify B and C share ONE Raw Material AUTO_REORDER indent
    const autoHeaders = await query<{
      id: number; indent_no: string; status: string; indent_type_id: number; indent_source: string;
    }>(
      `SELECT id, indent_no, status, indent_type_id, indent_source
         FROM purchase_indent_headers
        WHERE indent_source = 'AUTO_REORDER'
        ORDER BY id`,
    );
    expect(autoHeaders).toHaveLength(2);
    for (const h of autoHeaders) {
      expect(h.status).toBe('PENDING_APPROVAL'); // NEVER auto-approved or converted to PO
      expect(h.indent_source).toBe('AUTO_REORDER');
    }

    const rmHeader = autoHeaders.find((h) => Number(h.indent_type_id) === rmTypeId)!;
    const consHeader = autoHeaders.find((h) => Number(h.indent_type_id) === consTypeId)!;
    expect(rmHeader).toBeDefined();
    expect(consHeader).toBeDefined();

    const rmLines = await query<{ item_code: string; indent_qty: string; line_source: string; trigger_reorder_level: string }>(
      `SELECT item_code, indent_qty, line_source, trigger_reorder_level
         FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no`,
      [rmHeader.id],
    );
    expect(rmLines.map((l) => l.item_code)).toEqual(['RL-B-EQ', 'RL-C-LOW']);
    expect(Number(rmLines[0]!.indent_qty)).toBe(70); // 120 - 50
    expect(Number(rmLines[1]!.indent_qty)).toBe(70); // 100 - 30
    expect(rmLines[0]!.line_source).toBe('AUTO_REORDER');
    expect(Number(rmLines[0]!.trigger_reorder_level)).toBe(50);

    const consLines = await query<{ item_code: string; indent_qty: string }>(
      `SELECT item_code, indent_qty FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no`,
      [consHeader.id],
    );
    expect(consLines.map((l) => l.item_code)).toEqual(['RL-D-CONS']);
    expect(Number(consLines[0]!.indent_qty)).toBe(38); // 40 - 2

    // Verify flagged NEEDS_CONFIG entries, and no indent lines for Z, INACT, NOCFG, NOTYPE
    const noCfgFlags = await query<{ status: string; reason: string }>(
      `SELECT status, reason FROM auto_indents WHERE item_id IN ($1, $2)`,
      [idNoCfg, idNoType],
    );
    expect(noCfgFlags).toHaveLength(2);
    expect(noCfgFlags.every((f) => f.status === 'NEEDS_CONFIG')).toBe(true);

    const unwantedLines = await query<{ item_code: string }>(
      `SELECT item_code FROM purchase_indent_lines WHERE item_code IN ('RL-A-SAFE', 'RL-Z-ZERO', 'RL-INACT', 'RL-NOCFG', 'RL-NOTYPE')`,
    );
    expect(unwantedLines).toHaveLength(0);

    // Verify Indent Register filtering & detail API exposure
    const listAuto = await get('/indents?indentSource=AUTO_REORDER');
    expect(listAuto.status).toBe(200);
    expect(listAuto.body.data.length).toBeGreaterThanOrEqual(2);
    expect(listAuto.body.data.every((r: { indent_source: string }) => r.indent_source === 'AUTO_REORDER')).toBe(true);

    const detRm = await get(`/indents/${rmHeader.id}`);
    expect(detRm.status).toBe(200);
    expect(detRm.body.data.indent_source).toBe('AUTO_REORDER');
    expect(detRm.body.data.lines[0].line_source).toBe('AUTO_REORDER');
  });

  it('prevents duplicate auto-indents under concurrent checks, updates existing modifiable auto-indent on stock drop, and respects open MANUAL indents', async () => {
    const { runReorderIndentCheck } = await import('../domain/reorder-indent.js');

    const idConc = await mkItem('RL-CONC', { indentTypeId: consTypeId, reorderLevel: '20', maxStock: '60' });
    await receiveDirect(idConc, '15');

    // Run 3 simultaneous triggers concurrently
    await Promise.all([
      runReorderIndentCheck({ triggerEvent: 'MATERIAL_ISSUE', itemIds: [idConc] }),
      runReorderIndentCheck({ triggerEvent: 'MATERIAL_ISSUE', itemIds: [idConc] }),
      runReorderIndentCheck({ triggerEvent: 'SCHEDULED_RECON', itemIds: [idConc] }),
    ]);

    const linesAfterConc = await query<{ indent_id: number; indent_qty: string }>(
      `SELECT indent_id, indent_qty FROM purchase_indent_lines WHERE item_id = $1`,
      [idConc],
    );
    expect(linesAfterConc).toHaveLength(1);
    expect(Number(linesAfterConc[0]!.indent_qty)).toBe(45); // 60 - 15

    // Drop stock further by 5 (via negative stock adjustment) -> existing open AUTO_REORDER line updates to 50
    const adj = await post('/inventory/adjustments', {
      itemId: idConc,
      actualStockQty: 10,
      expectedSystemQty: 15,
      reason: 'Consumed',
    });
    expect(adj.status).toBe(201);

    await runReorderIndentCheck({ triggerEvent: 'STOCK_ADJUSTMENT', itemIds: [idConc] });
    const linesAfterDrop = await query<{ indent_qty: string }>(
      `SELECT indent_qty FROM purchase_indent_lines WHERE item_id = $1`,
      [idConc],
    );
    expect(linesAfterDrop).toHaveLength(1);
    expect(Number(linesAfterDrop[0]!.indent_qty)).toBe(50); // 60 - 10

    // Manual indent protection: manual indent covers threshold, NEVER overwritten, no auto-indent added
    const idMan = await mkItem('RL-MANUAL', { indentTypeId: rmTypeId, reorderLevel: '20', maxStock: '60' });
    await query(`UPDATE items SET indent_type_source = 'SHEET' WHERE indent_type_id = $1`, [rmTypeId]);
    const manIndent = await post('/indents', {
      departmentId: deptId,
      costCentreId: ccId,
      indentTypeId: rmTypeId,
      requiredByDate: '2026-12-30',
      submit: true,
      lines: [{ itemId: idMan, indentQty: '45' }],
    }, buyerToken);
    expect(manIndent.status, JSON.stringify(manIndent.body)).toBe(201);

    await runReorderIndentCheck({ triggerEvent: 'MANUAL_SCAN', itemIds: [idMan] });
    const manLines = await query<{ indent_qty: string; line_source: string }>(
      `SELECT indent_qty, line_source FROM purchase_indent_lines WHERE item_id = $1`,
      [idMan],
    );
    expect(manLines).toHaveLength(1);
    expect(manLines[0]!.line_source).toBe('MANUAL');
    expect(Number(manLines[0]!.indent_qty)).toBe(45);

    const listManual = await get('/indents?indentSource=MANUAL');
    expect(listManual.status).toBe(200);
    expect(listManual.body.data.some((r: { id: number }) => Number(r.id) === Number(manIndent.body.data.id))).toBe(true);
  });

  it('supports POST /inventory/reorder-indents/run endpoint and Imported Items CRUD, classification ambiguity handling, and sparse Col X writeback', async () => {
    const runRes = await post('/inventory/reorder-indents/run', {});
    expect(runRes.status).toBe(200);
    expect(runRes.body.data.evaluatedCount).toBeGreaterThan(0);

    // 1. Item Master UI/API checkbox creation + profile + filter
    const impManualId = await mkItem('IMP-MANUAL-01', { isImported: true });
    const impProfile = await get(`/items/${impManualId}/profile`);
    expect(impProfile.status).toBe(200);
    expect(impProfile.body.data.isImported).toBe(true);
    expect(impProfile.body.data.importedStatus).toBe('YES');

    const domItemId = await mkItem('IMP-DOM-01', { isImported: false });
    const usdPoItemId = await mkItem('IMP-USD-PO-01');
    const ambItemId = await mkItem('IMP-AMB-INR-01');
    const sheetImpId = await mkItem('IMP-SHEET-01');

    // Allow direct PO creation for currency-based Imported Items classification verification
    await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
    const usdRateRes = await request(app).put(api('/admin/currency-rates/USD')).set(auth(adminToken)).send({ rateToInr: '85' });
    expect(usdRateRes.status, JSON.stringify(usdRateRes.body)).toBe(200);

    // Foreign-currency PO (USD to China) -> confirms IMP-USD-PO-01 as YES
    const usdPo = await post('/purchase-orders', {
      supplierId: foreignSupplierId,
      poTypeId: rmTypeId,
      deliveryDate: '2026-12-30',
      currencyCode: 'USD',
      exchangeRate: 85,
      lines: [{ itemId: usdPoItemId, poQty: '10', rate: '12', discountPct: '0', gstRate: '0' }],
    });
    expect(usdPo.status, JSON.stringify(usdPo.body)).toBe(201);

    // Ambiguous INR PO to foreign-country supplier -> must flag VERIFICATION_REQUIRED (NEVER guess YES/NO)
    const ambPo = await post('/purchase-orders', {
      supplierId: foreignSupplierId,
      poTypeId: rmTypeId,
      deliveryDate: '2026-12-30',
      currencyCode: 'INR',
      exchangeRate: 1,
      lines: [{ itemId: ambItemId, poQty: '5', rate: '500', discountPct: '0', gstRate: '18' }],
    });
    expect(ambPo.status, JSON.stringify(ambPo.body)).toBe(201);

    const {
      classifyAndUpdateImportedItems,
      syncImportedItemsColXToSheet,
      setImportedItemsColXClientForTests,
    } = await import('../domain/imported-items-classifier.js');

    const mockImportedMaster = new Map<string, { itemName: string; country?: string }>([
      ['IMP-SHEET-01', { itemName: 'Sheet Imported Item', country: 'Germany' }],
    ]);
    const cls = await classifyAndUpdateImportedItems({ importedCodesMap: mockImportedMaster, applyToDb: true });
    expect(cls.ambiguousItems.some((x) => x.itemCode === 'IMP-AMB-INR-01')).toBe(true);

    // Check DB statuses
    const rows = await query<{ item_code: string; is_imported: boolean; imported_status: string }>(
      `SELECT item_code, is_imported, imported_status
         FROM items
        WHERE id = ANY($1::bigint[])
        ORDER BY item_code`,
      [[impManualId, domItemId, usdPoItemId, ambItemId, sheetImpId]],
    );
    const byCode = Object.fromEntries(rows.map((r) => [r.item_code, r]));
    expect(byCode['IMP-MANUAL-01']!.is_imported).toBe(true);
    expect(byCode['IMP-SHEET-01']!.imported_status).toBe('YES');
    expect(byCode['IMP-USD-PO-01']!.imported_status).toBe('YES');
    expect(byCode['IMP-DOM-01']!.imported_status).toBe('NO');
    expect(byCode['IMP-AMB-INR-01']!.imported_status).toBe('VERIFICATION_REQUIRED');
    expect(byCode['IMP-AMB-INR-01']!.is_imported).toBe(false);

    // Check GET /items?importedStatus=...
    const yesFilter = await get('/items?importedStatus=YES&itemCode=IMP-');
    expect(yesFilter.status).toBe(200);
    expect(yesFilter.body.data.map((r: { item_code: string }) => r.item_code).sort()).toEqual([
      'IMP-MANUAL-01', 'IMP-SHEET-01', 'IMP-USD-PO-01',
    ]);

    const verifyFilter = await get('/items?importedStatus=VERIFICATION_REQUIRED');
    expect(verifyFilter.status).toBe(200);
    expect(verifyFilter.body.data.some((r: { item_code: string }) => r.item_code === 'IMP-AMB-INR-01')).toBe(true);

    // Edit manual toggle to NO and ensure imported_source becomes MANUAL
    const upd = await put(`/items/${sheetImpId}`, {
      itemCode: 'IMP-SHEET-01',
      itemDescription: 'Reorder test item IMP-SHEET-01',
      uomId,
      isImported: false,
    });
    expect(upd.status).toBe(200);
    expect(upd.body.data.is_imported).toBe(false);
    expect(upd.body.data.imported_status).toBe('NO');

    // Sparse Column X write test: guarantees ONLY Col X range is written, Col W is never modified
    const mockBatches: Array<{ range: string; values: string[][] }> = [];
    const headerRow: string[] = Array.from({ length: 24 }, (_, idx) => {
      if (idx === 0) return 'Item Code';
      if (idx === 22) return 'Reorder Level';
      if (idx === 23) return 'Imported Items';
      return `Col${idx + 1}`;
    });
    const mkRow = (code: string, colW: string, colX = '') => {
      const arr = Array.from({ length: 24 }, () => '');
      arr[0] = code;
      arr[22] = colW;
      arr[23] = colX;
      return arr;
    };
    setImportedItemsColXClientForTests({
      async getRange() {
        return [
          headerRow,
          mkRow('IMP-USD-PO-01', '50', ''),
          mkRow('IMP-DOM-01', '20', ''),
          mkRow('IMP-AMB-INR-01', '15', ''),
        ];
      },
      async batchUpdate(_sid, data) {
        mockBatches.push(...data);
      },
    });
    try {
      const syncRes = await syncImportedItemsColXToSheet({ spreadsheetId: 'mock-sheet' });
      expect(syncRes.colWUntouched).toBe(true);
      expect(syncRes.cellsUpdated).toBe(3);
      expect(syncRes.yesWritten).toBe(1);
      expect(syncRes.noWritten).toBe(1);
      expect(syncRes.verifyWritten).toBe(1);
      expect(mockBatches).toEqual([
        { range: "'Item Master'!X2", values: [['YES']] },
        { range: "'Item Master'!X3", values: [['NO']] },
        { range: "'Item Master'!X4", values: [['VERIFY']] },
      ]);
    } finally {
      setImportedItemsColXClientForTests(null);
    }
  });
});
