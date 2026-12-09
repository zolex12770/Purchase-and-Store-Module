/**
 * Regression suite for:
 *   P0 — Supplier Master sync verification promotion, PO/GRN resolver (no fake VERIFIED SUP_*),
 *        and /suppliers/search?verifiedOnly=true filtering.
 *   P1 — Item Master live sync cache invalidation + /items/:id/profile & /lookups/indent-types/item-master.
 *   P2 — Separate, independently editable Item Name and Item Description on items CRUD & profile.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let engine: typeof import('../modules/google-sync/engine.js');
let adminToken = '';

const uid = () => Math.random().toString(36).slice(2, 8).toUpperCase();
const api = (p: string) => `/api/v1${p}`;
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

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
  query = db.query as Q;
  engine = await import('../modules/google-sync/engine.js');
  app = await createApp();

  const lr = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = lr.body.data.accessToken as string;
});

afterAll(async () => {
  if (closeDb) await closeDb();
});

describe('P0 — Permanent Supplier Master validation & sync resolution', () => {
  it('promotes SYNC_UNMATCHED holder to VERIFIED/MASTER and resolves open exceptions when added to Supplier Master sheet', async () => {
    const t = uid();
    const name = `Jalaram Regression ${t}`;
    const legacyCode = `SUP_${t.slice(0, 6)}`;
    const [unv] = await query<Json>(
      `INSERT INTO suppliers (supplier_code, supplier_name, origin, verification_status, is_active)
       VALUES ($1, $2, 'SYNC_UNMATCHED', 'UNVERIFIED', TRUE) RETURNING id`,
      [legacyCode, name],
    );
    const [po] = await query<Json>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status)
       VALUES ($1, CURRENT_DATE, $2, 'OPEN') RETURNING id`,
      [`Z/T/${t}`, unv.id],
    );
    await query(
      `INSERT INTO supplier_mapping_exceptions
         (document_type, po_id, document_no, original_supplier_id, original_supplier_code, original_supplier_name,
          reason, assessment, status, detected_by)
       VALUES ('PO', $1, $2, $3, $4, $5, 'NO_MASTER_MATCH', 'SUPPLIER_MAPPING_UNVERIFIED', 'OPEN', 'SYNC')`,
      [po.id, `Z/T/${t}`, unv.id, legacyCode, name],
    );

    // Search with verifiedOnly=true excludes unverified holder, while default search returns it.
    const hiddenRes = await request(app)
      .get(api(`/suppliers/search?q=${encodeURIComponent(name)}&verifiedOnly=true`))
      .set(auth());
    expect(hiddenRes.status).toBe(200);
    expect(hiddenRes.body.data.map((r: Json) => r.supplier_name)).not.toContain(name);

    // Run Supplier Master sheet sync with extra spaces & no code -> must match supplier_name_key,
    // promote to VERIFIED/MASTER, close open exception, and immediately appear in verifiedOnly=true search.
    const reader = async (sheet: string) => sheet === 'Supplier Master'
      ? [['Supplier Name', 'Address', 'GSTIN', 'City', 'State'], [`  Jalaram   Regression  ${t}  `, 'GIDC', '24ABCDE1234F1Z5', 'Ahmedabad', 'Gujarat']]
      : [];
    const syncRes = await engine.runSync({ trigger: 'MANUAL', sheets: ['Supplier Master'], reader });
    expect(syncRes.status).toBe('SUCCESS');

    const [supAfter] = await query<Json>('SELECT origin, verification_status, verified_at, city FROM suppliers WHERE id = $1', [unv.id]);
    expect(supAfter.origin).toBe('MASTER');
    expect(supAfter.verification_status).toBe('VERIFIED');
    expect(supAfter.verified_at).not.toBeNull();
    expect(supAfter.city).toBe('Ahmedabad');

    const [excAfter] = await query<Json>('SELECT status, resolved_supplier_id FROM supplier_mapping_exceptions WHERE po_id = $1', [po.id]);
    expect(excAfter.status).toBe('CONFIRMED_NEW');
    expect(Number(excAfter.resolved_supplier_id)).toBe(Number(unv.id));

    const visibleRes = await request(app)
      .get(api(`/suppliers/search?q=${encodeURIComponent(name)}&verifiedOnly=true`))
      .set(auth());
    expect(visibleRes.status).toBe(200);
    expect(visibleRes.body.data.some((r: Json) => Number(r.id) === Number(unv.id) && r.verification_status === 'VERIFIED')).toBe(true);
  });

  it('PO sheet sync creates an UNVERIFIED UNV- holder and open exception (never VERIFIED SUP_*) for unknown suppliers', async () => {
    const t = uid();
    const unknownSup = `Unlisted Vendor ${t}`;
    const poNo = `Z/RM/${t}`;
    const reader = async (sheet: string) => sheet === 'Purchase Order'
      ? [
          ['Po no', 'Date', 'Supplier', 'Item Code', 'Item Name', 'PO Qty', 'Final Rate/pc'],
          [poNo, '04/12/2026', unknownSup, `IT-${t}`, `Unlisted Item ${t}`, '5', '100'],
        ]
      : [];
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Order'], reader });

    const [sup] = await query<Json>(
      `SELECT id, supplier_code, origin, verification_status FROM suppliers WHERE lower(supplier_name) = lower($1)`,
      [unknownSup],
    );
    expect(sup).toBeDefined();
    expect(String(sup.supplier_code)).toMatch(/^UNV-\d{4,}$/);
    expect(sup.origin).toBe('SYNC_UNMATCHED');
    expect(sup.verification_status).toBe('UNVERIFIED');

    const [exc] = await query<Json>(
      `SELECT status, reason FROM supplier_mapping_exceptions WHERE document_no = $1`,
      [poNo],
    );
    expect(exc.status).toBe('OPEN');
    expect(exc.reason).toBe('NO_MASTER_MATCH');
  });
});

describe('P1 & P2 — Item Master live sync + separate Item Name & Item Description', () => {
  it('immediately reflects Item Master sheet item + Indent Type and saves Item Name & Item Description independently', async () => {
    const t = uid();
    const code = `PIA_${t}`;
    const typeName = `Other Material Purchase Indent ${t}`;

    // Prime caches first
    await request(app).get(api('/lookups/indent-types/item-master')).set(auth());
    await request(app).get(api(`/items/search?q=${encodeURIComponent(code)}`)).set(auth());

    const reader = async (sheet: string) => sheet === 'Item Master'
      ? [
          ['Item Code', 'Item Name', 'Item Description', 'Main Group', 'Unit', 'Indent Type', 'QC Required'],
          [code, 'SS UNION SHORT', 'SS UNION 1/2 INCH THREADED', 'Accessorise', 'NO', typeName, 'No'],
        ]
      : [];
    const syncRes = await engine.runSync({ trigger: 'MANUAL', sheets: ['Item Master'], reader });
    expect(syncRes.status).toBe('SUCCESS');

    // Cache must already be invalidated right after sync
    const typesRes = await request(app).get(api('/lookups/indent-types/item-master')).set(auth());
    expect(typesRes.status).toBe(200);
    expect(typesRes.body.data.some((x: Json) => x.name === typeName)).toBe(true);

    const searchRes = await request(app).get(api(`/items/search?q=${encodeURIComponent(code)}`)).set(auth());
    expect(searchRes.status).toBe(200);
    const hit = searchRes.body.data.find((x: Json) => x.item_code === code);
    expect(hit).toBeDefined();
    expect(hit.item_name).toBe('SS UNION SHORT');
    expect(hit.item_description).toBe('SS UNION 1/2 INCH THREADED');

    const profileRes = await request(app).get(api(`/items/${hit.id}/profile`)).set(auth());
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.data.itemName).toBe('SS UNION SHORT');
    expect(profileRes.body.data.itemDescription).toBe('SS UNION 1/2 INCH THREADED');
    expect(profileRes.body.data.indentTypeName).toBe(typeName);

    // Create & update via ERP CRUD with distinct Item Name and Item Description
    const newCode = `NEW_${t}`;
    const createRes = await request(app)
      .post(api('/items'))
      .set(auth())
      .send({ itemCode: newCode, itemName: 'Brass Valve', itemDescription: 'Forged Brass Ball Valve 25mm' });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.item_name).toBe('Brass Valve');
    expect(createRes.body.data.item_description).toBe('Forged Brass Ball Valve 25mm');

    const updateRes = await request(app)
      .put(api(`/items/${createRes.body.data.id}`))
      .set(auth())
      .send({ itemCode: newCode, itemName: 'Brass Ball Valve HD', itemDescription: 'Heavy Duty Forged Brass Ball Valve 25mm' });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.data.item_name).toBe('Brass Ball Valve HD');
    expect(updateRes.body.data.item_description).toBe('Heavy Duty Forged Brass Ball Valve 25mm');
  });
});
