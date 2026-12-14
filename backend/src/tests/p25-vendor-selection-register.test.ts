/**
 * P25 — Item-Wise Vendor Selection Register:
 *   - Historical backfill from URS (`urs_forms` + `audit_logs`) & ERP PO lines (`created_by IS NOT NULL`)
 *   - Strict exclusion of external sheet-imported PO lines (`created_by IS NULL`) and empty URS rows
 *   - Item-wise & request-wise row separation (never merges separate indents sharing an item code)
 *   - URS <-> linked PO line consolidation (never creates duplicate rows for URS-backed PO lines)
 *   - Dynamic expansion beyond Vendor 5 (`Vendor 6`+) without corrupting existing columns
 *   - Reliable read-back verification + failure backoff retry without duplicates
 *   - Live HTTP create/edit hooks on Indent/URS & Direct PO routes
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';
import {
  VENDOR_SELECTION_TAB,
  buildRegisterHeaders,
  planVendorSelectionSync,
  type SheetCell,
} from '../modules/vendor-selection-writeback/plan.js';
import {
  backfillVendorSelectionRegister,
  getVendorSelectionReconciliation,
} from '../modules/vendor-selection-writeback/service.js';
import {
  resetVendorSelectionWorkerStateForTests,
  runVendorSelectionPass,
  setVendorSelectionClientForTests,
  type VendorSelectionSheetsClient,
} from '../modules/vendor-selection-writeback/worker.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let q: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let adminToken = '';
let adminUserId = 0;
let deptId = 0;
let costCentreId = 0;
let indentTypeId = 0;
let poTypeId = 0;
let uomId = 0;
let itemAId = 0;
let itemBId = 0;
let supIds: number[] = [];

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

function parseA1Col(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

class InMemoryRegisterSheets implements VendorSelectionSheetsClient {
  public tabs = new Map<string, string[][]>();
  public failNextBatchUpdate = false;
  public batchUpdateCount = 0;

  async ensureTab(_spreadsheetId: string, tabTitle: string, minRows: number, _minCols: number) {
    if (!this.tabs.has(tabTitle)) {
      this.tabs.set(tabTitle, []);
      return { created: true, rowCount: Math.max(1000, minRows) };
    }
    return { created: false, rowCount: Math.max(1000, this.tabs.get(tabTitle)!.length, minRows) };
  }

  async getRange(_spreadsheetId: string, range: string): Promise<SheetCell[][]> {
    const bang = range.indexOf('!');
    const tabRaw = bang >= 0 ? range.slice(0, bang) : range;
    const tab = tabRaw.replace(/^'|'$/g, '').replace(/''/g, "'");
    const grid = this.tabs.get(tab) ?? [];
    const sub = bang >= 0 ? range.slice(bang + 1) : 'A1:ZZ';
    const m = /^([A-Z]+)(\d+):([A-Z]+)(\d*)$/.exec(sub);
    if (!m) return grid.map((r) => [...r]);
    const c1 = parseA1Col(m[1]!) - 1;
    const r1 = Number(m[2]!) - 1;
    const c2 = parseA1Col(m[3]!) - 1;
    const r2 = m[4] ? Number(m[4]!) - 1 : grid.length - 1;
    const out: SheetCell[][] = [];
    for (let r = r1; r <= r2 && r < grid.length; r += 1) {
      const src = grid[r] ?? [];
      out.push(src.slice(c1, c2 + 1));
    }
    return out;
  }

  async batchUpdate(_spreadsheetId: string, data: Array<{ range: string; values: string[][] }>) {
    this.batchUpdateCount += 1;
    if (this.failNextBatchUpdate) {
      this.failNextBatchUpdate = false;
      throw new Error('Simulated Google Sheets 503 transient failure');
    }
    for (const d of data) {
      const bang = d.range.indexOf('!');
      const tab = d.range.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'");
      const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(d.range.slice(bang + 1));
      if (!m) throw new Error(`Bad test range ${d.range}`);
      const c1 = parseA1Col(m[1]!) - 1;
      const r1 = Number(m[2]!) - 1;
      const grid = this.tabs.get(tab) ?? [];
      for (let i = 0; i < d.values.length; i += 1) {
        const rr = r1 + i;
        while (grid.length <= rr) grid.push([]);
        const row = grid[rr]!;
        const vals = d.values[i]!;
        for (let j = 0; j < vals.length; j += 1) {
          while (row.length <= c1 + j) row.push('');
          row[c1 + j] = vals[j]!;
        }
      }
      this.tabs.set(tab, grid);
    }
  }
}

const mockSheets = new InMemoryRegisterSheets();

async function signInAndRotate(employeeId: string, initial: string, next: string): Promise<string> {
  let token = '';
  for (const pw of [initial, next]) {
    const r = await request(app).post('/api/v1/auth/login').send({ employeeId, password: pw });
    if (r.status === 200) { token = r.body.data.accessToken; break; }
  }
  const me = await request(app).get('/api/v1/auth/me').set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(token))
      .send({ currentPassword: initial, newPassword: next });
    const r2 = await request(app).post('/api/v1/auth/login').send({ employeeId, password: next });
    token = r2.body.data.accessToken;
  }
  return token;
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  const db = await import('../db/index.js');
  q = db.query as typeof q;

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();

  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');
  const me = await request(app).get('/api/v1/auth/me').set(auth(adminToken));
  adminUserId = Number(me.body.data.id);

  const lookups = await request(app).get('/api/v1/lookups/options').set(auth(adminToken));
  uomId = Number(lookups.body.data.UOM[0].id);
  indentTypeId = await typeLookup('INDENT_TYPE', 'VSRT', 'VSR Test Indent');
  poTypeId = await typeLookup('PO_TYPE', 'VSRP', 'VSR Test PO');

  const mkLookup = async (cat: string, code: string, name: string) => {
    const r = await request(app).post(`/api/v1/lookups/${cat}`).set(auth(adminToken)).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return Number(r.body.data.id);
  };
  deptId = await mkLookup('DEPARTMENT', 'VSRM', 'VSR Maint');
  costCentreId = await mkLookup('COST_CENTRE', 'VSRCC', 'VSR CC');

  const mkItem = async (code: string, desc: string, spec: string, ursRequire: boolean) => {
    const r = await request(app).post('/api/v1/items').set(auth(adminToken))
      .send({ itemCode: code, itemDescription: desc, itemSpecification: spec, uomId, standardRate: '100', ursRequire });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return Number(r.body.data.id);
  };
  itemAId = await mkItem('VSR-ITEM-A', 'Hydraulic Bearing 6205', 'SKF Deep Groove 25x52x15mm', true);
  itemBId = await mkItem('VSR-ITEM-B', 'Control Cable 4 Core', 'Armoured Cu 1.5 sqmm', false);

  for (let i = 1; i <= 7; i += 1) {
    const r = await request(app).post('/api/v1/suppliers').set(auth(adminToken))
      .send({ supplierName: `Vendor Org ${i}`, city: 'Surat', state: 'Gujarat', paymentTerms: 'NET30' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    supIds.push(Number(r.body.data.id));
  }

  setVendorSelectionClientForTests(mockSheets);
});

beforeEach(() => {
  resetVendorSelectionWorkerStateForTests();
  mockSheets.failNextBatchUpdate = false;
});

afterAll(async () => {
  setVendorSelectionClientForTests(null);
  if (closeDb) await closeDb();
});

describe('P25: Item-Wise Vendor Selection Register', () => {
  it('plans Vendor 1..5 cleanly and dynamically expands to Vendor 6+ without shifting data loss', () => {
    const row1 = {
      id: 1,
      erpRefId: 'URS:10',
      selectionDate: '2026-11-10',
      itemCode: 'CODE-1',
      itemName: 'Item One',
      itemSpecification: 'Spec 1',
      uomCode: 'NOS',
      requestRef: 'IND-1 (URS/00010)',
      vendors: [
        { supplierId: 1, supplierName: 'Alpha Traders' },
        { supplierId: 2, supplierName: 'Beta Corp' },
      ],
      selectedByName: 'Purchase A',
      selectionStatus: 'Multiple Vendors Shortlisted',
      lastUpdatedLabel: '2026-12-14 10:00:00',
    };
    const p1 = planVendorSelectionSync([], [row1]);
    expect(p1.headers).toEqual(buildRegisterHeaders(5));
    expect(p1.headers).toHaveLength(16);

    const existingGrid: SheetCell[][] = [
      p1.headers,
      p1.writes[1]!.values[0]!,
    ];

    const row2 = {
      id: 2,
      erpRefId: 'URS:11',
      selectionDate: '2026-11-12',
      itemCode: 'CODE-2',
      itemName: 'Item Two',
      itemSpecification: 'Spec 2',
      uomCode: 'KG',
      requestRef: 'IND-2 (URS/00011)',
      vendors: [1, 2, 3, 4, 5, 6].map((n) => ({ supplierId: n, supplierName: `Vendor ${n} Ltd` })),
      selectedByName: 'Purchase B',
      selectionStatus: 'Final Vendor Selected',
      lastUpdatedLabel: '2026-12-14 10:05:00',
    };
    const p2 = planVendorSelectionSync(existingGrid, [row2], new Map([[row1.erpRefId, row1], [row2.erpRefId, row2]]));
    expect(p2.vendorSlots).toBe(6);
    expect(p2.headers).toHaveLength(17);
    expect(p2.headers[12]).toBe('Vendor 6');
    expect(p2.headers[15]).toBe('ERP Reference ID');
    // Existing row 2 must also be rewritten/shifted to keep columns aligned under Vendor 6
    const shiftedRow1 = p2.writes.find((w) => w.range.includes('A2:'))?.values[0];
    expect(shiftedRow1).toBeTruthy();
    expect(shiftedRow1![7]).toBe('Alpha Traders');
    expect(shiftedRow1![8]).toBe('Beta Corp');
    expect(shiftedRow1![12]).toBe(''); // empty Vendor 6
    expect(shiftedRow1![15]).toBe('URS:10'); // ERP Reference ID aligned in new col P
  });

  it('backfills historical URS + audit history + ERP PO lines, excludes external/empty rows, and preserves separate requests', async () => {
    // 1) Historical external sheet-imported PO line (created_by IS NULL) WITH vendors -> MUST BE EXCLUDED
    const extPo = await q<{ id: number }>(
      `INSERT INTO purchase_order_headers (po_no, po_date, po_type_id, supplier_id, status, source_mode, created_by)
       VALUES ('EXT/PO/0001', '2026-08-01', $1, $2, 'OPEN', 'DIRECT', NULL)
       RETURNING id`,
      [poTypeId, supIds[0]],
    );
    await q(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate, vendor1_supplier_id, final_vendor_supplier_id)
       VALUES ($1, 1, $2, 'VSR-ITEM-B', 'Control Cable 4 Core', 10, $3, 50, $4, $5)`,
      [extPo[0]!.id, itemBId, uomId, supIds[0], supIds[1]],
    );

    // 2) Two historical indents for the SAME itemAId -> must stay TWO SEPARATE rows
    const ind1 = await q<{ id: number }>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, indent_type_id, department_id, cost_centre_id, status, created_by)
       VALUES ('ZI/HIS/0001', '2026-09-01', $1, $2, $3, 'APPROVED', $4) RETURNING id`,
      [indentTypeId, deptId, costCentreId, adminUserId],
    );
    const il1 = await q<{ id: number }>(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
       VALUES ($1, 1, $2, 'VSR-ITEM-A', 'Hydraulic Bearing 6205', 5, $3) RETURNING id`,
      [ind1[0]!.id, itemAId, uomId],
    );
    const ind2 = await q<{ id: number }>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, indent_type_id, department_id, cost_centre_id, status, created_by)
       VALUES ('ZI/HIS/0002', '2026-09-05', $1, $2, $3, 'APPROVED', $4) RETURNING id`,
      [indentTypeId, deptId, costCentreId, adminUserId],
    );
    const il2 = await q<{ id: number }>(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
       VALUES ($1, 1, $2, 'VSR-ITEM-A', 'Hydraulic Bearing 6205', 8, $3) RETURNING id`,
      [ind2[0]!.id, itemAId, uomId],
    );

    // Historical URS 1 with audit log history (supplier 0 changed later -> preserves 0, plus current 1 & 2!)
    const u1 = await q<{ id: number }>(
      `INSERT INTO urs_forms (indent_id, indent_line_id, item_id, item_code, item_description,
                              supplier1_id, supplier2_id, final_supplier_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'VSR-ITEM-A', 'Hydraulic Bearing 6205', $4, $5, $5, $6, $6) RETURNING id`,
      [ind1[0]!.id, il1[0]!.id, itemAId, supIds[1], supIds[2], adminUserId],
    );
    await q(
      `INSERT INTO audit_logs (actor_user_id, actor_name, action, entity, entity_id, before_data, after_data)
       VALUES ($1, 'Historical Buyer', 'UPDATE', 'urs_form', $2, $3::jsonb, $4::jsonb)`,
      [
        adminUserId,
        String(u1[0]!.id),
        JSON.stringify({ supplier1Id: supIds[0] }),
        JSON.stringify({ supplier1Id: supIds[1], supplier2Id: supIds[2] }),
      ],
    );

    // Historical URS 2 with ZERO vendors selected yet -> MUST BE EXCLUDED
    await q(
      `INSERT INTO urs_forms (indent_id, indent_line_id, item_id, item_code, item_description, created_by)
       VALUES ($1, $2, $3, 'VSR-ITEM-A', 'Hydraulic Bearing 6205', $4)`,
      [ind2[0]!.id, il2[0]!.id, itemAId, adminUserId],
    );

    // Also link URS 1 to an ERP-created PO line (with additional Vendor 4) -> merges onto URS 1 without creating duplicate row!
    const erpPo = await q<{ id: number }>(
      `INSERT INTO purchase_order_headers (po_no, po_date, po_type_id, supplier_id, status, source_mode, created_by, updated_by)
       VALUES ('Z/HIS/0001', '2026-09-02', $1, $2, 'OPEN', 'INDENT', $3, $3) RETURNING id`,
      [poTypeId, supIds[2], adminUserId],
    );
    const polLinked = await q<{ id: number }>(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate,
                                          vendor1_supplier_id, vendor2_supplier_id, final_vendor_supplier_id)
       VALUES ($1, 1, $2, 'VSR-ITEM-A', 'Hydraulic Bearing 6205', 5, $3, 95, $4, $5, $6) RETURNING id`,
      [erpPo[0]!.id, itemAId, uomId, supIds[1], supIds[3], supIds[2]],
    );
    await q(
      `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 5)`,
      [polLinked[0]!.id, il1[0]!.id, ind1[0]!.id],
    );

    // Run backfill & sync pass
    const pass1 = await runVendorSelectionPass({ ensureBackfill: true });
    expect(pass1.tabCreated).toBe(true);
    expect(pass1.backfill?.excludedExternalPoLines).toBeGreaterThanOrEqual(1);
    expect(pass1.backfill?.excludedEmptyUrs).toBe(1);
    expect(pass1.syncedCount).toBe(1);
    expect(pass1.verifiedCount).toBe(1);
    expect(pass1.failedIds).toHaveLength(0);

    const grid = mockSheets.tabs.get(VENDOR_SELECTION_TAB)!;
    expect(grid.length).toBe(2); // header + 1 eligible row
    const row = grid[1]!;
    expect(row[2]).toBe('VSR-ITEM-A');
    expect(row[6]).toContain('ZI/HIS/0001');
    expect(row[6]).toContain('Z/HIS/0001');
    // Chronological merged vendors: supIds[0] (from audit before_data), supIds[1], supIds[2], supIds[3] (from linked PO)!
    expect(row[7]).toBe('Vendor Org 1');
    expect(row[8]).toBe('Vendor Org 2');
    expect(row[9]).toBe('Vendor Org 3');
    expect(row[10]).toBe('Vendor Org 4');
    expect(row[11]).toBe('');
    expect(row[14]).toBe(`URS:${u1[0]!.id}`);

    // Re-running backfill + worker pass produces ZERO duplicates and ZERO redundant batchUpdates
    const updatesBefore = mockSheets.batchUpdateCount;
    const stats2 = await backfillVendorSelectionRegister();
    expect(stats2.changedRows).toBe(0);
    const pass2 = await runVendorSelectionPass();
    expect(pass2.syncedCount).toBe(0);
    expect(mockSheets.batchUpdateCount).toBe(updatesBefore);
    expect(mockSheets.tabs.get(VENDOR_SELECTION_TAB)!.length).toBe(2);

    // Now test LIVE HTTP flow:
    // A) Create second Indent on SAME itemAId via API with Urs vendors supIds[4], supIds[5]
    const indRes = await request(app).post('/api/v1/indents').set(auth(adminToken)).send({
      indentTypeId,
      requiredByDate: '2027-02-01',
      departmentId: deptId,
      costCentreId,
      lines: [
        {
          itemId: itemAId,
          indentQty: '3',
          urs: {
            supplier1Id: supIds[4],
            supplier1Rate: '110',
            supplier2Id: supIds[5],
            supplier2Rate: '115',
            technicalSpecification: 'Live Indent Spec',
            priorities: { breakdown: true, pm: false, stock: false, improvement: false, redTag: false, project: false },
            purchaseType: 'NEW_PURCHASE',
          },
        },
      ],
    });
    expect(indRes.status, JSON.stringify(indRes.body)).toBe(201);

    // Simulate transient Sheet write failure first -> must mark FAILED cleanly, then succeed on retry without duplicate
    mockSheets.failNextBatchUpdate = true;
    const failPass = await runVendorSelectionPass();
    expect(failPass.failedIds.length).toBe(1);
    expect(mockSheets.tabs.get(VENDOR_SELECTION_TAB)!.length).toBe(2); // still 1 data row before recovery

    // Make retry immediately due & retry
    await q(`UPDATE vendor_selection_register SET next_attempt_at = now() - interval '1 second' WHERE sync_status = 'FAILED'`);
    const recoverPass = await runVendorSelectionPass();
    expect(recoverPass.syncedCount).toBe(1);
    expect(recoverPass.failedIds).toHaveLength(0);
    expect(mockSheets.tabs.get(VENDOR_SELECTION_TAB)!.length).toBe(3); // Two separate requests for SAME item_code!

    // B) Direct PO HTTP creation with Vendor 1..3 comparison -> creates PO_LINE entry automatically
    const poRes = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken)).send({
      poTypeId,
      supplierId: supIds[6],
      deliveryDate: '2027-02-15',
      lines: [
        {
          itemId: itemBId,
          poQty: '12',
          rate: '45',
          discountPct: '0',
          sources: [],
          vendor1SupplierId: supIds[0],
          vendor2SupplierId: supIds[4],
          finalVendorSupplierId: supIds[6],
        },
      ],
    });
    expect(poRes.status, JSON.stringify(poRes.body)).toBe(201);

    const poPass = await runVendorSelectionPass();
    expect(poPass.syncedCount).toBe(1);
    expect(mockSheets.tabs.get(VENDOR_SELECTION_TAB)!.length).toBe(4); // Header + 3 distinct records

    const recon = await getVendorSelectionReconciliation();
    expect(recon.totalRecords).toBe(3);
    expect(recon.syncedRecords).toBe(3);
    expect(recon.pendingRecords).toBe(0);
    expect(recon.failedRecords).toBe(0);
    expect(recon.uniqueItems).toBe(2);
  });
});
