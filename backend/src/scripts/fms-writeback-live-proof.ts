/**
 * Live proof of the Purchase FMS / Store GRN writer (migration 105) on the TEST COPIES only.
 *
 *   ZOLEX_DATA_ROOT=<scratch>/testroots/<name> NODE_ENV=test npx tsx src/scripts/fms-writeback-live-proof.ts <reportDir> [--keep]
 *
 * - Refuses every spreadsheet but the two hard-coded test copies, and a data root that is not a scratch
 *   "testroots" folder; builds a FRESH database there (the schema is dropped first).
 * - No HTTP server and no scheduler: the routes run in-process through supertest, the writer is called directly.
 * - The service-account key is handed only to the writer's client (GOOGLE_SERVICE_ACCOUNT_KEY_FILE stays empty).
 * - Synthetic documents (item codes FMSWB-T*, so no key can match a real row): an indent with two lines, a PO
 *   from it, a GRN against it; then an edit, a re-run, a cancellation. Each step is read back from the copies.
 * - At the end clears ONLY the cells the writer wrote (unless --keep) and checks the rows' formulas are still there.
 */
import fs from 'node:fs';
import path from 'node:path';

const FMS_COPY = '1V0NiclLqkdFCoNaLDyrrja5cWbaFdfSX3Nm_jGFjeQY';
const GRN_COPY = '1zZgy3uTTeCGS8oaVcRS_3Qvtud_1LW2euwBQlkt73V8';
const ALLOWED = new Set([FMS_COPY, GRN_COPY]);
const KEY_FILE = 'C:/secure/google-service-account.json';

const root = process.env.ZOLEX_DATA_ROOT ?? '';
if (!/[\\/]testroots[\\/]/i.test(root) || /ZolexERP/i.test(root)) throw new Error(`refused: ZOLEX_DATA_ROOT must be a scratch testroots folder (got "${root}")`);
if (process.env.NODE_ENV !== 'test') throw new Error('refused: run with NODE_ENV=test (fresh <root>/data-test database)');
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'warn';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';
process.env.GOOGLE_SHEETS_SYNC_ENABLED = 'false';
process.env.GOOGLE_INV_DB_SYNC_ENABLED = 'false';
process.env.FMS_WRITEBACK_ALLOWED_IDS = [...ALLOWED].join(',');

const reportDir = process.argv[2];
const keep = process.argv.includes('--keep');
const cleanupOnly = process.argv.includes('--cleanup-only');
if (!reportDir) throw new Error('usage: fms-writeback-live-proof.ts <reportDir> [--keep]');
fs.mkdirSync(reportDir, { recursive: true });

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const report: Json = { startedAt: new Date().toISOString(), steps: [] as Json[], checks: [] as Json[] };
const check = (name: string, ok: boolean, detail?: unknown) => {
  report.checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` ${JSON.stringify(detail).slice(0, 300)}` : ''}`);
};
const save = () => fs.writeFileSync(path.join(reportDir, 'report.json'), JSON.stringify(report, null, 2));

async function main() {
  const { default: request } = await import('supertest');
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  const clientMod = await import('../modules/fms-writeback/client.js');
  const worker = await import('../modules/fms-writeback/worker.js');
  const query = db.query;

  // the writer's client: Google, key file passed here only, every request checked against the allowlist
  // long timeout: the first computed read of the Store GRN copy after a write took 113 s (recalculation)
  const google = clientMod.createGoogleFmsClient({ keyFile: KEY_FILE, timeoutMs: 400_000 });
  let requests = 0;
  const guarded: import('../modules/fms-writeback/client.js').FmsSheetsClient = {
    reserve: (n) => google.reserve!(n),
    batchGet: (id, ranges, render) => { if (!ALLOWED.has(id)) throw new Error(`refused spreadsheet ${id}`); requests += 1; return google.batchGet(id, ranges, render); },
    batchUpdate: (id, data) => { if (!ALLOWED.has(id)) throw new Error(`refused spreadsheet ${id}`); requests += 1; return google.batchUpdate(id, data); },
  };
  clientMod.setFmsClient(guarded);

  /**
   * Clears every row of the copies that carries a synthetic key of this script (FMS F / Store GRN J
   * 'FMSWB-T*', PO DATA F 'FMSWB TEST ITEM*'): its input and status cells only, never a formula.
   */
  const cleanupSynthetic = async (label: string) => {
    requests += 2;
    const [fmsIn, podIn] = await google.batchGet(FMS_COPY, ["'Purchase FMS'!D7:J", "'PO DATA'!B2:L"], 'FORMULA');
    const [grnIn] = await google.batchGet(GRN_COPY, ["'GRN'!E7:S"], 'FORMULA');
    const fmsRows = fmsIn!.map((r, i) => (String(r[2] ?? '').startsWith('FMSWB-T') ? i + 7 : 0)).filter(Boolean);
    const podRows = podIn!.map((r, i) => (String(r[4] ?? '').startsWith('FMSWB TEST ITEM') ? i + 2 : 0)).filter(Boolean);
    const grnRows = grnIn!.map((r, i) => (String(r[5] ?? '').startsWith('FMSWB-T') ? i + 7 : 0)).filter(Boolean);
    const cells = (tab: string, rows: number[], cols: string[]) => rows.flatMap((row) => cols.map((c) => ({ range: `'${tab}'!${c}${row}`, values: [['']] })));
    const L = (a: string, b: string) => { const o: string[] = []; for (let c = a.charCodeAt(0); c <= b.charCodeAt(0); c += 1) o.push(String.fromCharCode(c)); return o; };
    const fmsData = [...cells('Purchase FMS', fmsRows, [...L('D', 'J'), 'BE']), ...cells('PO DATA', podRows, L('B', 'L'))];
    const grnData = cells('GRN', grnRows, [...L('E', 'S'), 'AE']);
    if (fmsData.length) { requests += 1; await google.batchUpdate(FMS_COPY, fmsData); }
    if (grnData.length) { requests += 1; await google.batchUpdate(GRN_COPY, grnData); }
    const found = { fms: fmsRows, poData: podRows, storeGrn: grnRows };
    (report.cleanups ??= []).push({ label, ...found });
    console.log(`cleanup (${label}): cleared synthetic rows`, JSON.stringify(found));
    return found;
  };
  await cleanupSynthetic('before');
  if (cleanupOnly) { save(); return; }

  ensureStorageDirs();
  const conn = await getDatabase();
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  const app = createApp();
  const token = (await request(app).post('/api/v1/auth/login').send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken as string;
  const auth = { Authorization: `Bearer ${token}` };
  const ok = (r: { status: number; body: Json }, want: number, what: string) => {
    if (r.status !== want) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
    return r.body.data;
  };

  // masters
  const uom = (await request(app).get('/api/v1/lookups/options').set(auth)).body.data.UOM.find((u: Json) => /^NOS$/i.test(u.code)) ??
    (await request(app).get('/api/v1/lookups/options').set(auth)).body.data.UOM[0];
  const lk = async (category: string, code: string, name: string) => ok(await request(app).post(`/api/v1/lookups/${category}`).set(auth).send({ code, name }), 201, `lookup ${category}`).id;
  const [it] = await query<{ id: string }>(
    `INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', 'FMSWB-IT', 'FMSWB Test Indent Type', TRUE) RETURNING id`,
  );
  const dept = await lk('DEPARTMENT', 'FMSWB-D', 'FMSWB Test Dept');
  const cc = await lk('COST_CENTRE', 'FMSWB-CC', 'FMSWB Test Cost Centre');
  const grp = await lk('MAIN_GROUP', 'FMSWB-G', 'FMSWB Test Group');
  const sup = ok(await request(app).post('/api/v1/suppliers').set(auth).send({ supplierName: 'FMSWB TEST SUPPLIER (ERP dual-write proof)', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' }), 201, 'supplier').id;
  const items: number[] = [];
  for (const k of [1, 2]) {
    items.push(ok(await request(app).post('/api/v1/items').set(auth).send({
      itemCode: `FMSWB-T${k}`, itemDescription: `FMSWB TEST ITEM ${k} (ERP dual-write proof)`, uomId: uom.id, mainGroupId: grp, standardRate: '10',
    }), 201, `item ${k}`).id);
  }

  // Numbers far beyond the copies' real data (the copies hold real ZI/SS/0001, ZG/SS/0001 ... from April,
  // and the writer refuses a document whose number a row typed in the sheet already carries)
  for (const [t, prefix, width] of [['INDENT', 'ZI/SS/', 4], ['PO', 'Z/SS/', 5], ['GRN', 'ZG/SS/', 4]] as const) {
    await query(
      `INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value) VALUES ($1, $2, $2, $3, 8991)
       ON CONFLICT (doc_type, period_key) DO UPDATE SET next_value = 8991`, [t, prefix, width],
    );
  }

  // documents
  const indent = ok(await request(app).post('/api/v1/indents').set(auth).send({
    indentTypeId: Number(it!.id), departmentId: dept, costCentreId: cc, requiredByDate: '2027-01-31', submit: true,
    requesterName: 'FMSWB Proof Requester',
    lines: [{ itemId: items[0], indentQty: '10', estimatedRate: '10' }, { itemId: items[1], indentQty: '6', estimatedRate: '10' }],
  }), 201, 'indent');
  ok(await request(app).post(`/api/v1/indents/${indent.id}/approve`).set(auth).send({}), 200, 'approve');
  const ind = ok(await request(app).get(`/api/v1/indents/${indent.id}`).set(auth), 200, 'indent detail');
  const lineOf = (itemId: number) => ind.lines.find((l: Json) => Number(l.item_id) === itemId);
  const po = ok(await request(app).post('/api/v1/purchase-orders').set(auth).send({
    deliveryDate: '2099-12-31', supplierId: sup, issue: true, lines: [
      { itemId: items[0], poQty: '10', rate: '12.5', sources: [{ indentLineId: lineOf(items[0]).indent_line_id, consumedQty: '10' }] },
      { itemId: items[1], poQty: '6', rate: '40', sources: [{ indentLineId: lineOf(items[1]).indent_line_id, consumedQty: '6' }] },
    ],
  }), 201, 'po');
  const poD = ok(await request(app).get(`/api/v1/purchase-orders/${po.id}`).set(auth), 200, 'po detail');
  const poLine1 = poD.lines.find((l: Json) => Number(l.item_id) === items[0]);
  const grn = ok(await request(app).post('/api/v1/grn').set(auth).send({
    mode: 'PO', supplierId: sup, post: true, invoiceNo: 'FMSWB-INV-1', invoiceDate: '2026-12-03',
    lines: [{ poLineId: poLine1.po_line_id ?? poLine1.id, grnQty: '4' }],
  }), 201, 'grn');
  const grnD = ok(await request(app).get(`/api/v1/grn/${grn.id}`).set(auth), 200, 'grn detail');
  report.documents = { indent: ind.indent_no, po: poD.po_no, grn: grnD.grn_no };
  console.log('documents', report.documents);

  // writer targets = the copies, switched on
  await query(
    `UPDATE app_settings SET value = value || jsonb_build_object('fmsSpreadsheetId', $1::text, 'storeGrnSpreadsheetId', $2::text) WHERE key = 'fms_writeback.config'`,
    [FMS_COPY, GRN_COPY],
  );
  await query("UPDATE app_settings SET value = 'true'::jsonb WHERE key = 'fms_writeback.enabled'");
  const runPass = async (label: string) => {
    const before = requests;
    const r = await worker.runFmsWritebackPass({ client: guarded });
    const step = { label, result: r, googleRequests: requests - before };
    report.steps.push(step);
    console.log(label, JSON.stringify(step).slice(0, 400));
    save();
    return r;
  };
  const ledger = async () => query<Json>('SELECT doc_type, tab, row_key, sheet_row, state, cells FROM fms_writeback_rows ORDER BY id');
  const rowsOf = async (tab: string) => (await ledger()).filter((l) => l.tab === tab && l.sheet_row != null).map((l) => Number(l.sheet_row));

  const readRows = async (id: string, tab: string, rows: number[], from: string, to: string, render: 'FORMULA' | 'UNFORMATTED_VALUE') => {
    if (rows.length === 0) return [];
    requests += 1;
    const v = await google.batchGet(id, rows.map((r) => `'${tab}'!${from}${r}:${to}${r}`), render);
    return v.map((x) => x[0] ?? []);
  };

  // 1. first write
  let r = await runPass('first write');
  check('first pass: 3 documents written, none failed', r.done === 3 && r.failed === 0, { done: r.done, failed: r.failed, errors: r.errors });
  const fmsRows = await rowsOf('FMS'); const podRows = await rowsOf('PO_DATA'); const grnRows = await rowsOf('STORE_GRN');
  report.rows = { fms: fmsRows, poData: podRows, storeGrn: grnRows };
  const fmsVals = await readRows(FMS_COPY, 'Purchase FMS', fmsRows, 'A', 'AA', 'UNFORMATTED_VALUE');
  const fmsForm = await readRows(FMS_COPY, 'Purchase FMS', fmsRows, 'A', 'AA', 'FORMULA');
  report.fmsRead = { values: fmsVals, formulas: fmsForm };
  fmsRows.forEach((row, i) => {
    const v = fmsVals[i]!; const f = fmsForm[i]!;
    check(`FMS row ${row}: D..J hold the indent line`, v[3] === ind.indent_no && String(v[5]).startsWith('FMSWB-T'), v.slice(3, 10));
    check(`FMS row ${row}: per-row formulas still there (C, K, Y, Z, AA)`, [2, 10, 24, 25, 26].every((c) => String(f[c] ?? '').startsWith('=')), [2, 10, 24, 25, 26].map((c) => String(f[c] ?? '').slice(0, 40)));
    check(`FMS row ${row}: Z (PO No.) shows the PO via PO DATA`, v[25] === poD.po_no, { Y: v[24], Z: v[25], AA: v[26] });
    check(`FMS row ${row}: AA (PO Qty) computes`, typeof v[26] === 'number', v[26]);
  });
  const podVals = await readRows(FMS_COPY, 'PO DATA', podRows, 'A', 'L', 'UNFORMATTED_VALUE');
  report.poDataRead = podVals;
  podRows.forEach((row, i) => check(`PO DATA row ${row}: B..L written, A computes B&F`, podVals[i]![3] === poD.po_no && podVals[i]![0] === `${podVals[i]![1]}${podVals[i]![5]}`, podVals[i]));
  const grnVals = await readRows(GRN_COPY, 'GRN', grnRows, 'A', 'AE', 'UNFORMATTED_VALUE');
  const grnForm = await readRows(GRN_COPY, 'GRN', grnRows, 'A', 'AE', 'FORMULA');
  report.storeGrnRead = { values: grnVals, formulas: grnForm };
  grnRows.forEach((row, i) => {
    const v = grnVals[i]!; const f = grnForm[i]!;
    check(`Store GRN row ${row}: E..S written`, v[4] === grnD.grn_no && v[9] === 'FMSWB-T1' && v[11] === poD.po_no && v[18] === 4, v.slice(4, 19));
    check(`Store GRN row ${row}: AB = R*S computes`, typeof v[27] === 'number' && Math.abs(Number(v[27]) - Number(v[17]) * Number(v[18])) < 1e-6, { R: v[17], S: v[18], AB: v[27] });
    check(`Store GRN row ${row}: B, T, Y, AB still formulas`, [1, 19, 24, 27].every((c) => String(f[c] ?? '').startsWith('=')));
  });

  // 2. re-run = no-op
  await worker.backfill(false);
  r = await runPass('re-run (all documents queued again)');
  check('re-run writes nothing', r.cellsWritten === 0 && r.newRows === 0 && r.done === 3, { cellsWritten: r.cellsWritten, newRows: r.newRows, done: r.done });

  // 3. edit: the indent's second line quantity 6 -> 8 (same row, one cell)
  await query('UPDATE purchase_indent_lines SET indent_qty = 8 WHERE indent_id = $1 AND item_id = $2', [indent.id, items[1]]);
  r = await runPass('edit indent line 2 qty 6 -> 8');
  const fmsRowsAfter = await rowsOf('FMS');
  check('edit: one cell rewritten in the same rows', r.cellsWritten === 1 && r.newRows === 0 && JSON.stringify(fmsRowsAfter) === JSON.stringify(fmsRows), { cellsWritten: r.cellsWritten, rows: fmsRowsAfter });

  // 4. cancel GRN, PO, indent
  ok(await request(app).post(`/api/v1/grn/${grn.id}/cancel`).set(auth).send({ reason: 'FMSWB proof: cancel' }), 200, 'grn cancel');
  ok(await request(app).post(`/api/v1/purchase-orders/${po.id}/cancel`).set(auth).send({ reason: 'FMSWB proof: cancel' }), 200, 'po cancel');
  ok(await request(app).post(`/api/v1/indents/${indent.id}/cancel`).set(auth).send({ reason: 'FMSWB proof: cancel' }), 200, 'indent cancel');
  r = await runPass('cancel GRN, PO, indent');
  check('cancel pass: 3 documents, none failed', r.done === 3 && r.failed === 0, r);
  const fmsStatus = await readRows(FMS_COPY, 'Purchase FMS', fmsRows, 'BE', 'BE', 'UNFORMATTED_VALUE');
  check('FMS rows marked CANCELLED IN ERP in BE', fmsStatus.every((v) => v[0] === 'CANCELLED IN ERP'), fmsStatus);
  const podAfter = await readRows(FMS_COPY, 'PO DATA', podRows, 'B', 'L', 'UNFORMATTED_VALUE');
  check('PO DATA rows of the cancelled PO cleared', podAfter.every((v) => v.every((c) => c === '' || c == null)), podAfter);
  const fmsZ = await readRows(FMS_COPY, 'Purchase FMS', fmsRows, 'Z', 'Z', 'UNFORMATTED_VALUE');
  check('FMS no longer shows the cancelled PO (Z)', fmsZ.every((v) => v[0] !== poD.po_no), fmsZ);
  const grnStatus = await readRows(GRN_COPY, 'GRN', grnRows, 'AE', 'AE', 'UNFORMATTED_VALUE');
  check('Store GRN row marked CANCELLED IN ERP in AE', grnStatus.every((v) => v[0] === 'CANCELLED IN ERP'), grnStatus);

  // 5. no duplicates: the synthetic keys over the whole tabs (the copy's real data also holds ZI/SS/0001 and
  //    ZG/SS/0001 from April, with other items: a key is document number + item code)
  requests += 2;
  const [fmsDF] = await google.batchGet(FMS_COPY, ["'Purchase FMS'!D7:F"], 'FORMULA');
  const [grnEJ] = await google.batchGet(GRN_COPY, ["'GRN'!E7:J"], 'FORMULA');
  const fmsKeys = fmsDF!.filter((x) => x[0] === ind.indent_no && String(x[2] ?? '').startsWith('FMSWB-T')).map((x) => String(x[2]));
  const grnKeys = grnEJ!.filter((x) => x[0] === grnD.grn_no && String(x[5] ?? '').startsWith('FMSWB-T')).map((x) => String(x[5]));
  check('no duplicate rows: indent + item keys on the FMS tab', JSON.stringify(fmsKeys.sort()) === JSON.stringify(['FMSWB-T1', 'FMSWB-T2']), fmsKeys);
  check('no duplicate rows: GRN + item keys on the Store GRN tab', JSON.stringify(grnKeys) === JSON.stringify(['FMSWB-T1']), grnKeys);
  report.ledger = await ledger();

  // 6. clean up: only the input/status cells of the synthetic rows; their formulas must still be there
  if (!keep) {
    const found = await cleanupSynthetic('after');
    check('cleanup found exactly the rows the writer used', JSON.stringify(found.fms) === JSON.stringify(fmsRows) && JSON.stringify(found.storeGrn) === JSON.stringify(grnRows), found);
    const fmsClean = await readRows(FMS_COPY, 'Purchase FMS', fmsRows, 'A', 'BE', 'FORMULA');
    check('cleanup: FMS rows empty in D..J and BE, formulas kept', fmsClean.every((v) => [3, 4, 5, 6, 7, 8, 9, 56].every((c) => (v[c] ?? '') === '') && String(v[2] ?? '').startsWith('=') && String(v[10] ?? '').startsWith('=')), fmsClean.map((v) => v.slice(2, 11)));
    const grnClean = await readRows(GRN_COPY, 'GRN', grnRows, 'A', 'AE', 'FORMULA');
    check('cleanup: Store GRN rows empty in E..S and AE, formulas kept', grnClean.every((v) => [4, 5, 6, 9, 18, 30].every((c) => (v[c] ?? '') === '') && String(v[1] ?? '').startsWith('=') && String(v[27] ?? '').startsWith('=')), grnClean.map((v) => v.slice(0, 6)));
  }
  report.googleRequests = requests;
  report.finishedAt = new Date().toISOString();
  report.allPassed = report.checks.every((c: Json) => c.ok);
  save();
  clientMod.setFmsClient(null);
  await closeDatabase();
  console.log(`done: ${report.checks.filter((c: Json) => c.ok).length}/${report.checks.length} checks passed, ${requests} Google requests`);
}

main().catch((err) => {
  report.error = String(err?.stack ?? err);
  save();
  console.error(err);
  process.exit(1);
});
