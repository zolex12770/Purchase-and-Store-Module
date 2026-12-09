/**
 * Tests all 6 PO Google Sheets import & reconcile accuracy fixes:
 *  1. Repeated-item links (multi-indent PO + healing missing/excess links)
 *  2. Repeated PO totals (lowering over-imported open lines & rebalancing sources)
 *  3. Rate accuracy (Final Rate/pc fallback, Discount % updates, blank continuation rate)
 *  4. UOM accuracy (KG/MTR/SET persisted instead of NOS, both sync & reconcile)
 *  5. GST accuracy (GST / CGST+SGST slabs, 0% explicit, group inheritance, header INTRA/INTER tax_type)
 *  6. Indent Type accuracy: a PO WITHOUT an Indent Type category takes its indents' one type (the logged fill,
 *     migration 146); p12 (5-Dec review): a PO that already holds a category keeps it (no silent re-typing).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let query: Q;
let closeDb: () => Promise<void>;
let engine: typeof import('../modules/google-sync/engine.js');
let reconcile: typeof import('../modules/google-sync/sheet-po-indent-reconcile.js');

const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;
const IP = `ZI/${T}A/`;
const PP = `Z/${T}A/`;
const code = (s: string) => `P8A${T}-${s}`;

const INDENT_HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Department', 'Indent Approval', 'Approved Date'];
const PO_HEAD = [
  'Indent No.', 'Indent Type', 'Date', 'PO No', 'PO Type', 'Item Code', 'Item Description',
  'Indent Qty ', 'PO Qty', 'UOM', 'Rate/pc', 'Discount %', 'Final Rate/pc', 'Supplier Name',
  'CGST', 'SGST', 'GST',
];

function runner(tabs: { indent?: string[][]; po?: string[][] }) {
  const reader = async (sheet: string) =>
    sheet === 'Purchase Indent' ? tabs.indent ?? [INDENT_HEAD]
      : sheet === 'Purchase Order' ? tabs.po ?? [PO_HEAD]
        : [];
  return {
    sync: (sheets = ['Purchase Indent', 'Purchase Order']) => engine.runSync({ trigger: 'MANUAL', sheets, reader }),
    reconcile: () => reconcile.reconcileSheetPosAndIndents(undefined, reader),
  };
}

let supplierIntraId = 0;
const SUP_INTRA = `P8A Intra Supplier ${T}`;
const SUP_INTER = `P8A Inter Supplier ${T}`;
let rmTypeId = 0;
let pmTypeId = 0;

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  engine = await import('../modules/google-sync/engine.js');
  reconcile = await import('../modules/google-sync/sheet-po-indent-reconcile.js');

  await query(`UPDATE app_settings SET value = to_jsonb('24AAACZ1234A1Z5'::text) WHERE key = 'company.gst_no'`);
  await query(
    `INSERT INTO suppliers (supplier_code, supplier_name, gst_no) VALUES ($1, $2, '24ABCDE1234F1Z2')`,
    [`SUP-INTRA-${T}`, SUP_INTRA],
  );
  await query(
    `INSERT INTO suppliers (supplier_code, supplier_name, gst_no) VALUES ($1, $2, '27ABCDE1234F1Z9')`,
    [`SUP-INTER-${T}`, SUP_INTER],
  );
  supplierIntraId = Number((await query<{ id: string }>('SELECT id FROM suppliers WHERE supplier_name = $1', [SUP_INTRA]))[0]!.id);

  await query(
    `INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', $1, $2, TRUE) ON CONFLICT DO NOTHING`,
    [`RM_${T}`, `Raw Material ${T}`],
  );
  await query(
    `INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', $1, $2, TRUE) ON CONFLICT DO NOTHING`,
    [`PM_${T}`, `Packing Material ${T}`],
  );
  rmTypeId = Number((await query<{ id: string }>(`SELECT id FROM lookups WHERE category = 'INDENT_TYPE' AND name = $1`, [`Raw Material ${T}`]))[0]!.id);
  pmTypeId = Number((await query<{ id: string }>(`SELECT id FROM lookups WHERE category = 'INDENT_TYPE' AND name = $1`, [`Packing Material ${T}`]))[0]!.id);
});

afterAll(async () => {
  await closeDb?.();
});

describe('6 PO Google Sheets import & reconcile accuracy fixes', () => {
  it('pure helpers resolve Final Rate fallback, GST/CGST+SGST slabs, and explicit 0%', () => {
    expect(engine.resolveSheetRate('', '90', '10')).toEqual({ rate: 100, discountPct: 10 });
    expect(engine.resolveSheetRate('120', '90', '10')).toEqual({ rate: 120, discountPct: 10 });
    expect(engine.resolveSheetGstPct('18.00%', '', '')).toBe(18);
    expect(engine.resolveSheetGstPct('0.00%', '', '')).toBe(0);
    expect(engine.resolveSheetGstPct('', '9.00%', '9.00%')).toBe(18);
    expect(engine.resolveSheetGstPct('', '0.025', '0.025')).toBe(5);
    expect(engine.resolveSheetGstPct('', '', '')).toBeNull();
  });

  it('imports UOM (KG), GST % (group-inherited + explicit 0% + CGST/SGST), tax_type, Final Rate/pc, and Indent Type', async () => {
    const rm = code('RM');
    const pm = code('PM');
    const c = code('CG');
    const r = runner({
      indent: [
        INDENT_HEAD,
        [`${IP}0001`, '10-Nov-2026', `Raw Material ${T}`, rm, `Item ${rm}`, '100', 'KG', 'Production', '', ''],
        [`${IP}0002`, '11-Nov-2026', `Raw Material ${T}`, rm, `Item ${rm}`, '50', 'KG', 'Production', '', ''],
        [`${IP}0003`, '11-Nov-2026', `Packing Material ${T}`, pm, `Item ${pm}`, '20', 'MTR', 'Stores', '', ''],
      ],
      po: [
        PO_HEAD,
        // Row 1 & 2: repeated (PO, item), Rate blank on Row 1 (Final Rate 1000 @ 0%), GST blank on Row 1, 18.00% on Row 2, UOM KG
        [`${IP}0001`, `Raw Material ${T}`, '12-Nov-2026', `${PP}0001`, `Raw Material ${T}`, rm, `Item ${rm}`, '100', '100', 'KG', '', '', '1000', SUP_INTRA, '9.00%', '9.00%', ''],
        [`${IP}0002`, `Raw Material ${T}`, '12-Nov-2026', `${PP}0001`, `Raw Material ${T}`, rm, `Item ${rm}`, '50', '50', 'KG', '', '', '', SUP_INTRA, '', '', '18.00%'],
        // Inter-state PO with explicit 0.00% GST & CGST/SGST empty, Final Rate 450 with 10% disc -> rate 500, UOM MTR
        [`${IP}0003`, `Packing Material ${T}`, '12-Nov-2026', `${PP}0002`, `Packing Material ${T}`, pm, `Item ${pm}`, '20', '20', 'MTR', '', '10', '450', SUP_INTER, '', '', '0.00%'],
        // Single-row PO using CGST + SGST columns cleanly
        ['', '', '12-Nov-2026', `${PP}0003`, `Raw Material ${T}`, c, `Item ${c}`, '', '10', 'SET', '250', '0', '250', SUP_INTRA, '6.00%', '6.00%', ''],
      ],
    });

    const res = await r.sync();
    expect(res.status).not.toBe('FAILED');

    const lines1 = await query<{
      po_qty: string; rate: string; gst_pct: string; gst_amount: string; uom: string; tax_type: string; indent_type_id: number | null; sources: string;
    }>(
      `SELECT l.po_qty::text, l.rate::text, l.gst_pct::text, l.gst_amount::text, u.code AS uom,
              h.tax_type, h.indent_type_id,
              (SELECT string_agg(ih.indent_no || ':' || pis.consumed_qty::text, ',' ORDER BY ih.indent_no)
                 FROM po_indent_sources pis JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
                WHERE pis.po_line_id = l.id) AS sources
         FROM purchase_order_lines l
         JOIN purchase_order_headers h ON h.id = l.po_id
         LEFT JOIN lookups u ON u.id = l.uom_id
        WHERE h.po_no = $1`,
      [`${PP}0001`],
    );
    expect(lines1).toEqual([{
      po_qty: '150.0000',
      rate: '1000.0000',
      gst_pct: '18.00',
      gst_amount: '27000.00',
      uom: 'KG',
      tax_type: 'INTRA',
      indent_type_id: rmTypeId,
      sources: `${IP}0001:100.0000,${IP}0002:50.0000`,
    }]);

    const lines2 = await query<{ rate: string; discount_pct: string; gst_pct: string; uom: string; tax_type: string; indent_type_id: number | null }>(
      `SELECT l.rate::text, l.discount_pct::text, l.gst_pct::text, u.code AS uom, h.tax_type, h.indent_type_id
         FROM purchase_order_lines l
         JOIN purchase_order_headers h ON h.id = l.po_id
         LEFT JOIN lookups u ON u.id = l.uom_id
        WHERE h.po_no = $1`,
      [`${PP}0002`],
    );
    expect(lines2).toEqual([{
      rate: '500.0000',
      discount_pct: '10.0000',
      gst_pct: '0.00',
      uom: 'MTR',
      tax_type: 'INTER',
      indent_type_id: pmTypeId,
    }]);

    const lines3 = await query<{ gst_pct: string; uom: string; tax_type: string }>(
      `SELECT l.gst_pct::text, u.code AS uom, h.tax_type
         FROM purchase_order_lines l
         JOIN purchase_order_headers h ON h.id = l.po_id
         LEFT JOIN lookups u ON u.id = l.uom_id
        WHERE h.po_no = $1`,
      [`${PP}0003`],
    );
    expect(lines3).toEqual([{ gst_pct: '12.00', uom: 'SET', tax_type: 'INTRA' }]);
  });

  it('heals missing repeated links, Discount % updates, over-imported totals, UOM/GST across sync + reconcile; types an untyped PO from its indents', async () => {
    const itm = code('HEAL');
    const indA = `${IP}0010`;
    const indB = `${IP}0011`;
    const poNo = `${PP}0010`;
    const poOver = `${PP}0011`;
    const r = runner({
      indent: [
        INDENT_HEAD,
        [indA, '15-Nov-2026', `Raw Material ${T}`, itm, `Item ${itm}`, '60', 'KG', 'Production', '', ''],
        [indB, '15-Nov-2026', `Raw Material ${T}`, itm, `Item ${itm}`, '40', 'KG', 'Production', '', ''],
      ],
      po: [
        PO_HEAD,
        [indA, `Raw Material ${T}`, '16-Nov-2026', poNo, `Raw Material ${T}`, itm, `Item ${itm}`, '60', '80', 'KG', '100', '5', '', SUP_INTRA, '', '', '18.00%'],
        [indB, `Raw Material ${T}`, '16-Nov-2026', poOver, `Raw Material ${T}`, itm, `Item ${itm}`, '40', '20', 'KG', '100', '0', '', SUP_INTRA, '', '', '18.00%'],
        [indA, `Raw Material ${T}`, '16-Nov-2026', poOver, `Raw Material ${T}`, itm, `Item ${itm}`, '60', '20', 'KG', '', '0', '', SUP_INTRA, '', '', '18.00%'],
      ],
    });
    await r.sync(['Purchase Indent']);

    // Simulate pre-existing stale ERP state:
    //  - poNo has right qty 80 @ 100 (excess over 60) but wrong UOM ('NOS'), gst_pct=0, discount=0, wrong indent_type_id=pmTypeId, and NO po_indent_sources
    //  - poOver has over-imported qty 90 (sheet total is 20+20 = 40) with stale 90 source link on indA
    const nosUomId = Number((await query<{ id: string }>(`SELECT id FROM lookups WHERE category = 'UOM' AND upper(code) = 'NOS' LIMIT 1`))[0]!.id);
    const itId = Number((await query<{ id: string }>('SELECT id FROM items WHERE upper(item_code) = upper($1)', [itm]))[0]!.id);
    const h1 = Number((await query<{ id: string }>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, indent_type_id)
       VALUES ($1, '2026-11-16', $2, 'OPEN', $3) RETURNING id`,
      [poNo, supplierIntraId, pmTypeId],
    ))[0]!.id);
    await query(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate, discount_pct, gst_pct)
       VALUES ($1, 1, $2, $3, $4, 80, $5, 100, 0, 0)`,
      [h1, itId, itm, `Item ${itm}`, nosUomId],
    );

    const h2 = Number((await query<{ id: string }>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status)
       VALUES ($1, '2026-11-16', $2, 'OPEN') RETURNING id`,
      [poOver, supplierIntraId],
    ))[0]!.id);
    const l2 = Number((await query<{ id: string }>(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate, gst_pct)
       VALUES ($1, 1, $2, $3, $4, 90, $5, 100, 0) RETURNING id`,
      [h2, itId, itm, `Item ${itm}`, nosUomId],
    ))[0]!.id);
    const indLineA = await query<{ id: string; indent_id: string }>(
      `SELECT l.id, l.indent_id FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no = $1`,
      [indA],
    );
    await query(
      'INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 90)',
      [l2, indLineA[0]!.id, indLineA[0]!.indent_id],
    );

    const res = await r.sync(['Purchase Order']);
    expect(res.status).not.toBe('FAILED');

    const fixedPo1 = await query<{
      po_qty: string; discount_pct: string; gst_pct: string; uom: string; indent_type_id: number | null; linked_qty: string;
    }>(
      `SELECT l.po_qty::text, l.discount_pct::text, l.gst_pct::text, u.code AS uom, h.indent_type_id,
              COALESCE((SELECT SUM(pis.consumed_qty) FROM po_indent_sources pis WHERE pis.po_line_id = l.id), 0)::text AS linked_qty
         FROM purchase_order_lines l
         JOIN purchase_order_headers h ON h.id = l.po_id
         LEFT JOIN lookups u ON u.id = l.uom_id
        WHERE h.id = $1`,
      [h1],
    );
    expect(fixedPo1).toEqual([{
      po_qty: '80.0000',
      discount_pct: '5.0000',
      gst_pct: '18.00',
      uom: 'KG',
      // p12: Packing Material is an Indent Type category, so it is kept (only a PO without one is filled).
      indent_type_id: pmTypeId,
      linked_qty: '80.0000',
    }]);

    // poOver dropped 90 -> 40 (20 + 20) and linked both indA (20) & indB (20)
    const fixedPo2 = await query<{ po_qty: string; gst_pct: string; uom: string; indent_type_id: number | null; sources: string }>(
      `SELECT l.po_qty::text, l.gst_pct::text, u.code AS uom, h.indent_type_id,
              (SELECT string_agg(ih.indent_no || ':' || pis.consumed_qty::text, ',' ORDER BY ih.indent_no)
                 FROM po_indent_sources pis JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
                WHERE pis.po_line_id = l.id) AS sources
         FROM purchase_order_lines l
         JOIN purchase_order_headers h ON h.id = l.po_id
         LEFT JOIN lookups u ON u.id = l.uom_id
        WHERE h.id = $1`,
      [h2],
    );
    expect(fixedPo2).toEqual([{
      po_qty: '40.0000',
      gst_pct: '18.00',
      uom: 'KG',
      indent_type_id: rmTypeId,
      sources: `${indA}:20.0000,${indB}:20.0000`,
    }]);

    // Also test reconcileSheetPosAndIndents lowering & fixing another over-imported open line
    await query('UPDATE purchase_order_lines SET po_qty = 120, gst_pct = 0, uom_id = $2 WHERE id = $1', [l2, nosUomId]);
    const recReport = await r.reconcile();
    expect(recReport.poLinesUpdated).toBeGreaterThanOrEqual(1);
    const afterRec = await query<{ po_qty: string; gst_pct: string; uom: string }>(
      `SELECT l.po_qty::text, l.gst_pct::text, u.code AS uom
         FROM purchase_order_lines l LEFT JOIN lookups u ON u.id = l.uom_id WHERE l.id = $1`,
      [l2],
    );
    expect(afterRec).toEqual([{ po_qty: '40.0000', gst_pct: '18.00', uom: 'KG' }]);
  });
});
