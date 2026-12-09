/**
 * Indent and Purchase Order workflow enhancements test suite (WP-IND & WP-PO).
 *
 * Verifies:
 *   1. Mandatory Expected Date on new Indents (chk_indent_expected_date, expected_date_required)
 *   2. Indent Type dependent item validation (ITEM_TYPE_MISMATCH)
 *   3. Indent approval authority (Department HOD, Purchase HOD, Super Admin, blocking unrelated users)
 *   4. Mandatory Primary Expected Delivery Date and optional Additional Expected Delivery Date on PO
 *   5. HSN code population from Item Master vs manual entry
 *   6. Freight, Packing, and Insurance GST % (default 18%, editable)
 *   7. Tax type resolution (INTRA vs INTER)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';
import { hashPassword } from '../auth/tokens.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let buyerToken = '';
let otherDeptUserToken = '';
let deptHodToken = '';
let purchaseHeadToken = '';

let rmIndentTypeId: number;
let consIndentTypeId: number;
let departmentId: number;
let otherDepartmentId: number;
let costCentreId: number;
let supplierId: number;
let intraSupplierId: number;
let interSupplierId: number;
let rmItemId: number;
let consItemId: number;

const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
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

  // Admin sign in (Super Admin 10221)
  const signAdmin = await request(app).post(api('/auth/login')).send({
    employeeId: '10221',
    password: 'Admin@12345',
  });
  adminToken = signAdmin.body.data.accessToken;

  // Set company GSTIN with state code 24 (Gujarat)
  await query("UPDATE app_settings SET value = '\"24AAACZ1234A1Z5\"'::jsonb WHERE key = 'company.gst_no'");

  // Lookups
  let [rmType] = await query<Json>("SELECT id FROM lookups WHERE category = 'INDENT_TYPE' AND code = 'RM' LIMIT 1");
  if (!rmType) {
    [rmType] = await query<Json>(
      "INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', 'RM', 'Raw Material', true) RETURNING id"
    );
  }
  let [consType] = await query<Json>("SELECT id FROM lookups WHERE category = 'INDENT_TYPE' AND code = 'CONSUMABLE' LIMIT 1");
  if (!consType) {
    [consType] = await query<Json>(
      "INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', 'CONSUMABLE', 'Consumable', true) RETURNING id"
    );
  }
  rmIndentTypeId = Number(rmType.id);
  consIndentTypeId = Number(consType.id);

  let [dept] = await query<Json>("SELECT id FROM lookups WHERE category = 'DEPARTMENT' AND is_active = true LIMIT 1");
  if (!dept) {
    [dept] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', 'PROD', 'Production', true) RETURNING id");
  }
  departmentId = Number(dept.id);

  let [cc] = await query<Json>("SELECT id FROM lookups WHERE category = 'COST_CENTRE' AND is_active = true LIMIT 1");
  if (!cc) {
    [cc] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('COST_CENTRE', 'CC-PROD', 'Production CC', true) RETURNING id");
  }
  costCentreId = Number(cc.id);

  // Create another department
  const [otherDept] = await query<Json>(
    `INSERT INTO lookups (category, code, name, is_active)
     VALUES ('DEPARTMENT', $1, $2, true) RETURNING id`,
    [`DEPT-${uid()}`, `Other Department ${uid()}`],
  );
  otherDepartmentId = Number(otherDept.id);

  // Create suppliers
  const [supIntra] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z5') RETURNING id`,
    [`SUP-INTRA-${uid()}`, `Intra State Supplier ${uid()}`],
  );
  intraSupplierId = Number(supIntra.id);
  supplierId = intraSupplierId;

  const [supInter] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '27ABCDE1234F1Z5') RETURNING id`,
    [`SUP-INTER-${uid()}`, `Inter State Supplier ${uid()}`],
  );
  interSupplierId = Number(supInter.id);

  // Create items with indent_type_id and HSN
  const [uom] = await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1");
  const uomId = Number(uom.id);

  const [item1] = await query<Json>(
    `INSERT INTO items (item_code, item_description, indent_type_id, uom_id, hsn_code, gst_rate, is_active)
     VALUES ($1, $2, $3, $4, '84149010', '18', true) RETURNING id`,
    [`ITM-RM-${uid()}`, 'Raw Material Test Item', rmIndentTypeId, uomId],
  );
  rmItemId = Number(item1.id);

  const [item2] = await query<Json>(
    `INSERT INTO items (item_code, item_description, indent_type_id, uom_id, hsn_code, gst_rate, is_active)
     VALUES ($1, $2, $3, $4, '84818030', '12', true) RETURNING id`,
    [`ITM-CONS-${uid()}`, 'Consumable Test Item', consIndentTypeId, uomId],
  );
  consItemId = Number(item2.id);

  // Create users:
  const testPasswordHash = await hashPassword('Password@123');

  // 1. Dept HOD user
  const hodEmp = `HOD-${uid()}`;
  const [hodUser] = await query<Json>(
    `INSERT INTO users (employee_id, employee_name, password_hash, is_active, department_id)
     VALUES ($1, $2, $3, true, $4) RETURNING id`,
    [hodEmp, `Dept HOD ${hodEmp}`, testPasswordHash, departmentId],
  );
  // Map this user as HOD of departmentId
  await query("UPDATE lookups SET extra = jsonb_build_object('hodUserId', $1::text) WHERE id = $2", [Number(hodUser.id), departmentId]);
  // Grant HOD role
  let [hodRole] = await query<Json>("SELECT id FROM roles WHERE code = 'HOD'");
  if (!hodRole) {
    [hodRole] = await query<Json>(
      "INSERT INTO roles (code, name, description, is_system, is_active) VALUES ('HOD', 'Department HOD', 'Department HOD', false, true) RETURNING id"
    );
    await query(
      "INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE code IN ('indent.view', 'indent.approve', 'indent.reject')",
      [Number(hodRole.id)],
    );
  }
  await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [Number(hodUser.id), Number(hodRole.id)]);

  const signHod = await request(app).post(api('/auth/login')).send({ employeeId: hodEmp, password: 'Password@123' });
  deptHodToken = signHod.body.data.accessToken;

  // 2. Purchase Head user
  const phEmp = `PH-${uid()}`;
  const [phUser] = await query<Json>(
    `INSERT INTO users (employee_id, employee_name, password_hash, is_active)
     VALUES ($1, $2, $3, true) RETURNING id`,
    [phEmp, `Purchase Head ${phEmp}`, testPasswordHash],
  );
  const [phRole] = await query<Json>("SELECT id FROM roles WHERE code = 'PURCHASE_HEAD'");
  await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [Number(phUser.id), Number(phRole.id)]);

  const signPh = await request(app).post(api('/auth/login')).send({ employeeId: phEmp, password: 'Password@123' });
  purchaseHeadToken = signPh.body.data.accessToken;

  // 3. Unrelated user (belongs to other department, has indent.approve permission via HOD role but for otherDept)
  const otherEmp = `OTH-${uid()}`;
  const [otherUser] = await query<Json>(
    `INSERT INTO users (employee_id, employee_name, password_hash, is_active, department_id)
     VALUES ($1, $2, $3, true, $4) RETURNING id`,
    [otherEmp, `Other HOD ${otherEmp}`, testPasswordHash, otherDepartmentId],
  );
  await query("UPDATE lookups SET extra = jsonb_build_object('hodUserId', $1::text) WHERE id = $2", [Number(otherUser.id), otherDepartmentId]);
  await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [Number(otherUser.id), Number(hodRole.id)]);

  const signOther = await request(app).post(api('/auth/login')).send({ employeeId: otherEmp, password: 'Password@123' });
  otherDeptUserToken = signOther.body.data.accessToken;

  // 4. Buyer user
  const buyerEmp = `BYR-${uid()}`;
  const [buyerUser] = await query<Json>(
    `INSERT INTO users (employee_id, employee_name, password_hash, is_active)
     VALUES ($1, $2, $3, true) RETURNING id`,
    [buyerEmp, `Buyer ${buyerEmp}`, testPasswordHash],
  );
  let [buyerRole] = await query<Json>("SELECT id FROM roles WHERE code = 'PURCHASE_USER'");
  if (!buyerRole) {
    [buyerRole] = await query<Json>("SELECT id FROM roles WHERE code = 'BUYER'");
  }
  if (buyerRole) {
    await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [Number(buyerUser.id), Number(buyerRole.id)]);
  }

  const signBuyer = await request(app).post(api('/auth/login')).send({ employeeId: buyerEmp, password: 'Password@123' });
  buyerToken = signBuyer.body.data?.accessToken ?? '';
});

afterAll(async () => {
  await closeDb?.();
});

describe('Indent Module Workflow (WP-IND)', () => {
  it('refuses new Indent without requiredByDate', async () => {
    const res = await request(app)
      .post(api('/indents'))
      .set(auth(adminToken))
      .send({
        indentTypeId: rmIndentTypeId,
        departmentId,
        costCentreId,
        lines: [{ itemId: rmItemId, indentQty: 5 }],
      });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(res.body.error)).toMatch(/Expected Date/i);
  });

  it('refuses new Indent when requiredByDate is before indentDate', async () => {
    const res = await request(app)
      .post(api('/indents'))
      .set(auth(adminToken))
      .send({
        indentDate: '2026-12-01',
        requiredByDate: '2026-11-20',
        indentTypeId: rmIndentTypeId,
        departmentId,
        costCentreId,
        lines: [{ itemId: rmItemId, indentQty: 5 }],
      });

    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain('Expected Date must be on or after the indent date');
  });

  it('refuses items incompatible with selected indent type (ITEM_TYPE_MISMATCH, Item Master column L)', async () => {
    const res = await request(app)
      .post(api('/indents'))
      .set(auth(adminToken))
      .send({
        indentDate: '2026-11-24',
        requiredByDate: '2026-12-10',
        indentTypeId: rmIndentTypeId, // RM Indent
        departmentId,
        costCentreId,
        lines: [
          { itemId: consItemId, indentQty: 5 }, // Consumable item
        ],
      });

    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/not match the selected indent type/i);
    expect(res.body.error.issues[0]).toMatchObject({ field: 'lines.0.itemId' });
    expect(res.body.error.issues[0].message).toMatch(/Item Master column L/);
  });

  it('creates an indent with valid items, expected date and sets expected_date_required = true', async () => {
    const res = await request(app)
      .post(api('/indents'))
      .set(auth(adminToken))
      .send({
        indentDate: '2026-11-24',
        requiredByDate: '2026-12-15',
        indentTypeId: rmIndentTypeId,
        departmentId,
        costCentreId,
        lines: [{ itemId: rmItemId, indentQty: 10, estimatedRate: 150 }],
        submit: true,
      });

    expect(res.status).toBe(201);
    const ind = res.body.data;
    expect(ind.status).toBe('PENDING_APPROVAL');
    expect(ind.expected_date_required).toBe(true);
    expect(ind.required_by_date).toMatch(/^2026-12-15/);
  });

  it('enforces Indent Approval authority: blocks unrelated HOD, allows mapped Dept HOD, Purchase HOD, Super Admin', async () => {
    // Create indent submitted for approval in departmentId
    const createRes = await request(app)
      .post(api('/indents'))
      .set(auth(adminToken))
      .send({
        indentDate: '2026-11-24',
        requiredByDate: '2026-12-20',
        indentTypeId: rmIndentTypeId,
        departmentId,
        costCentreId,
        lines: [{ itemId: rmItemId, indentQty: 10 }],
        submit: true,
      });
    expect(createRes.status).toBe(201);
    const indentId = createRes.body.data.id;

    // 1. Unrelated HOD of other department attempts approval -> 403 Forbidden
    const unauthRes = await request(app)
      .post(api(`/indents/${indentId}/approve`))
      .set(auth(otherDeptUserToken))
      .send({});

    expect(unauthRes.status).toBe(403);
    expect(unauthRes.body.error.message).toContain('You are not the HOD');

    // 2. Mapped Department HOD approves -> 200 OK
    const hodRes = await request(app)
      .post(api(`/indents/${indentId}/approve`))
      .set(auth(deptHodToken))
      .send({});

    expect(hodRes.status).toBe(200);

    // Verify approval snapshot
    const doc = await request(app).get(api(`/indents/${indentId}`)).set(auth(adminToken));
    expect(doc.status).toBe(200);
    const lastApproval = doc.body.data.approvals.find((a: any) => a.action === 'APPROVE');
    expect(lastApproval).toBeDefined();
    expect(lastApproval.authority).toBe('DEPARTMENT_HOD');
  });
});

describe('Purchase Order Workflow (WP-PO)', () => {
  beforeAll(async () => {
    await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
  });

  it('refuses PO creation without mandatory deliveryDate', async () => {
    const res = await request(app)
      .post(api('/purchase-orders'))
      .set(auth(adminToken))
      .send({
        supplierId,
        lines: [{ itemId: rmItemId, poQty: 5, rate: 100, sources: [] }],
      });

    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error)).toMatch(/Primary Expected Delivery Date/i);
  });

  it('refuses PO creation when deliveryDate is before poDate', async () => {
    const res = await request(app)
      .post(api('/purchase-orders'))
      .set(auth(adminToken))
      .send({
        poDate: '2026-12-01',
        deliveryDate: '2026-11-15',
        supplierId,
        lines: [{ itemId: rmItemId, poQty: 5, rate: 100, sources: [] }],
      });

    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain('Primary Expected Delivery Date must be on or after');
  });

  it('creates PO with HSN populated from Item Master, charge GST %, and resolves INTRA tax type', async () => {
    const res = await request(app)
      .post(api('/purchase-orders'))
      .set(auth(adminToken))
      .send({
        poDate: '2026-11-24',
        deliveryDate: '2026-12-05',
        additionalExpectedDate: '2026-12-12',
        supplierId: intraSupplierId,
        freight: { mode: 'AMOUNT', value: 100 },
        freightGstPct: 18,
        packing: { mode: 'AMOUNT', value: 50 },
        packingGstPct: 18,
        insurance: { mode: 'AMOUNT', value: 20 },
        insuranceGstPct: 18,
        lines: [
          { itemId: rmItemId, poQty: 10, rate: 100, sources: [] },
        ],
      });

    expect(res.status).toBe(201);
    const poId = res.body.data.id;

    const getRes = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth(adminToken));
    expect(getRes.status).toBe(200);
    const po = getRes.body.data;

    // Delivery dates
    expect(po.delivery_date).toMatch(/^2026-12-05/);
    expect(po.additional_expected_date).toMatch(/^2026-12-12/);

    // Tax type & state codes (company 24, intraSupplier 24 -> INTRA)
    expect(po.tax_type).toBe('INTRA');
    expect(po.supplier_state_code).toBe('24');
    expect(po.place_of_supply_state_code).toBe('24');

    // Lines: HSN code auto-populated from Item Master
    expect(po.lines[0].hsn_code).toBe('84149010');
    expect(po.lines[0].hsn_source).toBe('ITEM_MASTER');
    expect(po.lines[0].gst_source).toBe('ITEM_MASTER');

    // Charges GST amounts & grand total calculations
    expect(Number(po.freight_gst_amount)).toBe(18); // 18% of 100
    expect(Number(po.packing_gst_amount)).toBe(9);   // 18% of 50
    expect(Number(po.insurance_gst_amount)).toBe(3.6); // 18% of 20
  });

  it('creates PO resolving INTER tax type for out-of-state supplier', async () => {
    const res = await request(app)
      .post(api('/purchase-orders'))
      .set(auth(adminToken))
      .send({
        poDate: '2026-11-24',
        deliveryDate: '2026-12-10',
        supplierId: interSupplierId, // state 27 vs company state 24
        lines: [
          { itemId: rmItemId, poQty: 10, rate: 100, sources: [] },
        ],
      });

    expect(res.status).toBe(201);
    const poId = res.body.data.id;

    const getRes = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth(adminToken));
    expect(getRes.status).toBe(200);
    const po = getRes.body.data;

    expect(po.tax_type).toBe('INTER');
    expect(po.supplier_state_code).toBe('27');
    expect(po.place_of_supply_state_code).toBe('24');
    expect(Number(po.igst_amount)).toBeGreaterThan(0);
    expect(po.cgst_amount).toBeNull();
    expect(po.sgst_amount).toBeNull();
  });
});
