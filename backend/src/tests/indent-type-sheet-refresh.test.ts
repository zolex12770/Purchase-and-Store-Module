/**
 * p10 (owner, 2026-12-04: "Indent Type is not being fetched"): a sheet-owned indent takes the Indent Type its
 * sheet rows state on every sync run, not only when first imported; mixed types change nothing and warn;
 * an ERP-made indent is never touched.
 * p12 (owner, 2026-12-05): only an Indent Type CATEGORY counts (an active INDENT_TYPE entry, Item Master column L);
 * the Purchase FMS's own words (Consumable, Non Consumable, New Requirement) never replace one.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let query: Q;
let closeDb: () => Promise<void>;
let engine: typeof import('../modules/google-sync/engine.js');

const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;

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
});

afterAll(async () => { await closeDb?.(); });

// Two Indent Type categories of this run (active INDENT_TYPE entries, as column L makes them).
const CAT1 = `P12 Trading ${T} Purchase Indent`;
const CAT2 = `P12 Stores ${T} Purchase Indent`;
// An FMS word as production holds them (an INACTIVE INDENT_TYPE entry such as "Consumable"; the shared test
// database may hold an active "Consumable" made by other test files), and a word no entry has.
const FMS_WORD = `P12 FMS word ${T}`;
const UNKNOWN_WORD = `P12 Unknown word ${T}`;
beforeAll(async () => {
  for (const [code, name, active] of [[`P12T${T}`, CAT1, true], [`P12S${T}`, CAT2, true], [`P12F${T}`, FMS_WORD, false]] as const) {
    await query("INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', $1, $2, $3)", [code, name, active]);
  }
});

const typeOf = async (no: string) =>
  (await query<{ name: string | null }>(
    'SELECT l.name FROM purchase_indent_headers h LEFT JOIN lookups l ON l.id = h.indent_type_id WHERE h.indent_no = $1', [no]))[0]?.name ?? null;

describe('Indent Type follows the sheet on every run (p10)', () => {
  const A = `ZI/${T}A/0001`; // blank at first, filled later
  const B = `ZI/${T}B/0001`; // first row blank, second row states the type
  const C = `ZI/${T}C/0001`; // mixed types
  const E = `ZI/${T}E/0001`; // a category; the sheet later says an FMS word
  const HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM'];
  const row = (no: string, type: string, code: string, qty = '3') => [no, '20/11/2026', type, `${code}-${T}`, `Item ${code} ${T}`, qty, 'NOS'];
  let tab: string[][] = [
    HEAD,
    row(A, '', 'IA1'), row(A, '', 'IA2'),
    row(B, '', 'IB1'), row(B, CAT1, 'IB2'),
    row(C, CAT1, 'IC1'), row(C, CAT2, 'IC2'),
    row(E, CAT1, 'IE1'),
  ];
  const reader = async (sheet: string) => (sheet === 'Purchase Indent' ? tab : []);

  it('a new indent takes the one type its rows state, even when its first row is blank', async () => {
    const res = await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    expect(await typeOf(A)).toBeNull(); // p11: all blank -> no type (no invented "Consumable")
    expect(await typeOf(B)).toBe(CAT1);
    expect(await typeOf(E)).toBe(CAT1);
    const mixed = await query<{ business_key: string }>(
      "SELECT business_key FROM google_sync_errors WHERE job_id = $1 AND error_code = 'INDENT_TYPE_MIXED'", [res.jobId]);
    expect(mixed.map((m) => m.business_key)).toEqual([C]);
  });

  it('a type filled in the sheet later reaches the existing indent, audited with the old value', async () => {
    tab = tab.map((r) => (r[0] === A ? [...r.slice(0, 2), CAT2, ...r.slice(3)] : r));
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    expect(await typeOf(A)).toBe(CAT2);
    const audit = await query<{ before_data: { indentType: string }; after_data: { indentType: string }; source: string }>(
      "SELECT before_data, after_data, source FROM audit_logs WHERE entity = 'purchase_indent' AND entity_label = $1 ORDER BY id DESC LIMIT 1", [A]);
    expect(audit[0]).toMatchObject({ source: 'GOOGLE_SYNC', before_data: { indentType: null }, after_data: { indentType: CAT2 } });
    // Mixed C keeps the type it was created with; a further run changes nothing.
    const before = await typeOf(C);
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    expect(await typeOf(C)).toBe(before);
    expect(await typeOf(A)).toBe(CAT2);
  });

  it('p12: an FMS word in the sheet never replaces a category', async () => {
    tab = tab.map((r) => (r[0] === E ? [...r.slice(0, 2), FMS_WORD, ...r.slice(3)]
      : r[0] === B ? [...r.slice(0, 2), r[2] ? UNKNOWN_WORD : '', ...r.slice(3)] : r));
    const res = await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    expect(await typeOf(E)).toBe(CAT1);
    expect(await typeOf(B)).toBe(CAT1);
    const touched = await query<{ n: string }>(
      "SELECT count(*)::text AS n FROM audit_logs WHERE entity = 'purchase_indent' AND entity_label IN ($1, $2) AND created_at >= (SELECT started_at FROM google_sync_jobs WHERE id = $3)",
      [E, B, res.jobId]);
    expect(touched[0]!.n).toBe('0');
  });

  it('never touches an ERP-made indent', async () => {
    const D = `ZI/${T}D/0001`;
    const [t] = await query<{ id: string }>("SELECT id FROM lookups WHERE category = 'INDENT_TYPE' AND name = $1 LIMIT 1", [CAT2]);
    const [u] = await query<{ id: string }>('SELECT id FROM users ORDER BY id LIMIT 1');
    await query(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, indent_type_id, created_by, financial_year)
       VALUES ($1, '2026-11-20', 'DRAFT', $2, $3, '2026-27')`, [D, t!.id, u!.id]);
    tab = [...tab, row(D, CAT1, 'ID1')];
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    expect(await typeOf(D)).toBe(CAT2);
  });
});
