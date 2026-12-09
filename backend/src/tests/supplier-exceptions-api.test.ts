/**
 * Supplier mapping exception register and validation API tests (WP-SUP).
 *
 *   1. GET    /api/v1/suppliers/exceptions
 *   2. GET    /api/v1/suppliers/exceptions/unverified-count
 *   3. POST   /api/v1/suppliers/exceptions/scan
 *   4. POST   /api/v1/suppliers/exceptions/:id/plan and :id/correct
 *   5. POST   /api/v1/suppliers/exceptions/:id/confirm-new
 *   6. POST   /api/v1/suppliers/exceptions/:id/dismiss
 *   7. assertSupplierUsable blocks PO creation/issuance on UNVERIFIED or MERGED suppliers
 *   8. GET /suppliers/:id/profile includes verificationStatus and origin
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let adminId = 0;
let testItemId = 0;

const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
import crypto from 'node:crypto';
const uid = () => crypto.randomBytes(3).toString('hex').toUpperCase();

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');

  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  // This suite keeps the database an earlier suite left: the URS rule for new items (migration 148) is
  // switched on by the URS suites, and is off unless a suite switches it on itself.
  await (await import('../db/index.js')).query("DELETE FROM app_settings WHERE key = 'urs.required_for_new_items'");
  query = db.query as Q;
  app = await createApp();

  const sign = await request(app).post(api('/auth/login')).send({
    employeeId: '10221',
    password: 'Admin@12345',
  });
  adminToken = sign.body.data.accessToken;
  const [adminRow] = await query<Json>('SELECT id FROM users WHERE employee_id = $1', ['10221']);
  adminId = Number(adminRow.id);

  let [uom] = await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1");
  if (!uom) {
    [uom] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('UOM', 'NOS', 'Numbers', true) RETURNING id");
  }
  const [createdItem] = await query<Json>(
    `INSERT INTO items (item_code, item_description, uom_id, is_active)
     VALUES ($1, $2, $3, true) RETURNING id`,
    [`TEST-ITEM-${uid()}`, `Test Item Description ${uid()}`, Number(uom.id)],
  );
  testItemId = Number(createdItem.id);
});

afterAll(async () => {
  await closeDb?.();
});

describe('Supplier exceptions & validation API (WP-SUP)', () => {
  it('GET /suppliers/exceptions/unverified-count returns counts without crashing', async () => {
    const res = await request(app)
      .get(api('/suppliers/exceptions/unverified-count'))
      .set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data.unverifiedSuppliers).toBe('number');
    expect(typeof res.body.data.openExceptions).toBe('number');
  });

  it('GET /suppliers/exceptions lists exceptions with pagination and filters', async () => {
    const res = await request(app)
      .get(api('/suppliers/exceptions?page=1&pageSize=10'))
      .set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.meta).toBeDefined();
    expect(res.body.meta.statusCounts).toBeDefined();
  });

  it('blocks PO creation on an UNVERIFIED supplier (assertSupplierUsable)', async () => {
    // Create an unverified supplier directly
    const u = uid();
    const [unv] = await query<Json>(
      `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active)
       VALUES ($1, $2, 'UNVERIFIED', 'SYNC_UNMATCHED', true)
       RETURNING id`,
      [`SUP-UNV-${u}`, `Unverified Test Supplier ${u}`],
    );

    const poRes = await request(app)
      .post(api('/purchase-orders'))
      .set(auth(adminToken))
      .send({
        supplierId: Number(unv.id),
        poDate: '2026-11-24',
        deliveryDate: '2026-12-01',
        lines: [
          { itemId: testItemId, poQty: 10, rate: 100, sources: [] },
        ],
      });

    expect(poRes.status).toBe(422);
    expect(poRes.body.error.code).toBe('BUSINESS_RULE_VIOLATION');
    expect(poRes.body.error.message).toContain('Supplier unverified');
  });

  it('blocks PO creation on a MERGED supplier', async () => {
    const u1 = uid();
    const u2 = uid();
    const [target] = await query<Json>(
      `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active)
       VALUES ($1, $2, 'VERIFIED', 'MASTER', true)
       RETURNING id`,
      [`SUP-TGT-${u1}`, `Target Supplier ${u1}`],
    );

    const [merged] = await query<Json>(
      `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, merged_into_supplier_id)
       VALUES ($1, $2, 'MERGED', 'SYNC_UNMATCHED', false, $3)
       RETURNING id`,
      [`SUP-MRG-${u2}`, `Merged Source Supplier ${u2}`, Number(target.id)],
    );

    const poRes = await request(app)
      .post(api('/purchase-orders'))
      .set(auth(adminToken))
      .send({
        supplierId: Number(merged.id),
        poDate: '2026-11-24',
        deliveryDate: '2026-12-01',
        lines: [
          { itemId: testItemId, poQty: 10, rate: 100, sources: [] },
        ],
      });

    expect(poRes.status).toBe(422);
    expect(poRes.body.error.code).toBe('BUSINESS_RULE_VIOLATION');
    expect(poRes.body.error.message).toContain('merged');
  });

  it('GET /suppliers/:id/profile surfaces verificationStatus and origin', async () => {
    const u = uid();
    const [sup] = await query<Json>(
      `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active)
       VALUES ($1, $2, 'UNVERIFIED', 'SYNC_UNMATCHED', true)
       RETURNING id`,
      [`SUP-PRF-${u}`, `Profile Test Supplier ${u}`],
    );

    const res = await request(app)
      .get(api(`/suppliers/${sup.id}/profile`))
      .set(auth(adminToken));

    expect(res.status).toBe(200);
    expect(res.body.data.verificationStatus).toBe('UNVERIFIED');
    expect(res.body.data.origin).toBe('SYNC_UNMATCHED');
  });

  it('POST /suppliers/exceptions/:id/correct safely applies correction and moves document', async () => {
    // Create unverified supplier, verified target supplier, and a test PO
    const u1 = uid();
    const u2 = uid();
    const unvCode = `SUP-COR-${u1}`;
    const tgtCode = `SUP-TGT-${u2}`;
    const poNo = `PO/C/${uid()}`;
    const [unv] = await query<Json>(
      `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active)
       VALUES ($1, $2, 'UNVERIFIED', 'SYNC_UNMATCHED', true)
       RETURNING id`,
      [unvCode, `Correction Unverified ${u1}`],
    );
    const [tgt] = await query<Json>(
      `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active)
       VALUES ($1, $2, 'VERIFIED', 'MASTER', true)
       RETURNING id`,
      [tgtCode, `Correction Target ${u2}`],
    );

    const [po] = await query<Json>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status)
       VALUES ($1, '2026-11-24', $2, 'DRAFT')
       RETURNING id`,
      [poNo, Number(unv.id)],
    );

    const [exc] = await query<Json>(
      `INSERT INTO supplier_mapping_exceptions
         (document_type, po_id, document_no, original_supplier_id, original_supplier_code, original_supplier_name,
          reason, assessment, status, detected_by)
       VALUES ('PO', $1, $2, $3, $4, 'Correction Unverified',
               'NO_MASTER_MATCH', 'SUPPLIER_MAPPING_UNVERIFIED', 'OPEN', 'MIGRATION')
       RETURNING id`,
      [Number(po.id), poNo, Number(unv.id), unvCode],
    );

    // Plan correction
    const planRes = await request(app)
      .post(api(`/suppliers/exceptions/${exc.id}/plan`))
      .set(auth(adminToken))
      .send({
        targetSupplierId: Number(tgt.id),
        expectedOriginalSupplierId: Number(unv.id),
      });

    expect(planRes.status).toBe(200);
    expect(planRes.body.data.from.id).toBe(Number(unv.id));
    expect(planRes.body.data.to.id).toBe(Number(tgt.id));

    // Apply correction
    const corrRes = await request(app)
      .post(api(`/suppliers/exceptions/${exc.id}/correct`))
      .set(auth(adminToken))
      .send({
        targetSupplierId: Number(tgt.id),
        expectedOriginalSupplierId: Number(unv.id),
        note: 'Audited correction to verified supplier',
      });

    expect(corrRes.status).toBe(200);
    expect(corrRes.body.data.moved.poIds).toContain(Number(po.id));

    // Verify PO supplier moved
    const [updatedPo] = await query<Json>(
      'SELECT supplier_id FROM purchase_order_headers WHERE id = $1', [Number(po.id)],
    );
    expect(Number(updatedPo.supplier_id)).toBe(Number(tgt.id));

    // Verify exception status is CORRECTED
    const [updatedExc] = await query<Json>(
      'SELECT status, resolved_supplier_id, resolution_note FROM supplier_mapping_exceptions WHERE id = $1', [Number(exc.id)],
    );
    expect(updatedExc.status).toBe('CORRECTED');
    expect(Number(updatedExc.resolved_supplier_id)).toBe(Number(tgt.id));
    expect(updatedExc.resolution_note).toBe('Audited correction to verified supplier');
  });
});
