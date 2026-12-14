/**
 * Issue 2 regression tests — Job Work -> 'Job Work' tab ("Final Supplier Sheet 26-27")
 * automatic entry: pure planner (normalized key dedupe, preserving pre-filled formulas,
 * blank Final Supplier auto-fill without overwriting manual values) + live worker pass
 * with read-back verification against a real DB + mocked Google Sheets client.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { planJobWorkTab, type Cell, type ErpJobWorkRow } from '../modules/job-work-writeback/plan.js';
import { runJobWorkFinalSupplierPass, setJobWorkWritebackClient } from '../modules/job-work-writeback/worker.js';
import type { FmsSheetsClient } from '../modules/fms-writeback/client.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

const HEAD: Cell[] = [
  'Supplier Name', 'Invoice Date', 'Invoice ', 'Material', 'Qty', 'UOM', 'Rate',
  'Bill Amt.', 'GST', 'Total', 'Credit Terms', 'Due Date', 'payment date',
  'Days Early / Delay', 'Group', 'Department', 'Returnable Gate pass', 'L.R No.',
];
const S = (iso: string) => (Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.UTC(1899, 11, 30)) / 86400000;

function makeSheet(dataRows: Cell[][], prefillFormulaRows = 3): Cell[][] {
  const rows: Cell[][] = [HEAD.slice(), ...dataRows.map((r) => [...r])];
  for (let i = 0; i < prefillFormulaRows; i += 1) {
    const rNum = rows.length + 1;
    const blankFormulaRow: Cell[] = new Array(HEAD.length).fill('');
    blankFormulaRow[7] = `=G${rNum}*E${rNum}`;
    blankFormulaRow[9] = `=H${rNum}+H${rNum}*I${rNum}`;
    blankFormulaRow[10] = `=VLOOKUP($A${rNum},'Vendore Credit Term'!$B$1:$E,4,0)`;
    blankFormulaRow[11] = `=B${rNum}+K${rNum}`;
    rows.push(blankFormulaRow);
  }
  return rows;
}

describe('Job Work Final Supplier planner', () => {
  it('matches normalized refs (JW-043/26-27 == JW-0043), fills blank Supplier Name only, and preserves pre-filled formulas on append', () => {
    const rowMatchedNoSup: Cell[] = [
      '', S('2026-12-09'), 'LJ148/26-27', 'Copper Mother Tube', 886.9, 'KG', 46,
      '=G2*E2', 0.18, '=H2+H2*I2', "=VLOOKUP($A2,'Vendore Credit Term'!$B$1:$E,4,0)", '=B2+K2', '', '', 'CONVERSION', 'COPPER', 'JW-0043', '',
    ];
    const rowManualSup: Cell[] = [
      'MANUAL CONFIRMED SUPPLIER', S('2026-12-11'), '231/26-27', 'Engraving Cutter', 10, 'NOS', 100,
      '=G3*E3', 0.18, '=H3+H3*I3', "=VLOOKUP($A3,'Vendore Credit Term'!$B$1:$E,4,0)", '=B3+K3', '', '', 'TOOLS', 'JOB WORK', 'DC-280', '',
    ];
    const sheet = makeSheet([rowMatchedNoSup, rowManualSup], 5);

    const erp: ErpJobWorkRow[] = [
      {
        sourceModule: 'CONVERSION', recordId: 101, receiptNo: 'MGPI01', gatePassRef: 'JW-043/26-27',
        supplierName: 'RATNACHINTAMANI METALLOYS PVT. LTD', invoiceDate: '2026-12-09',
        invoiceNo: 'LJ148/26-27', material: 'Copper Mother Tube', qty: 886.9, uom: 'Kg',
        groupName: 'CONVERSION', departmentName: 'COPPER', source: 'ERP',
      },
      {
        sourceModule: 'FMS', recordId: 102, receiptNo: 'JW-320', gatePassRef: 'DC-280',
        supplierName: 'GLOBAL TOOLS', invoiceDate: '2026-12-11',
        invoiceNo: '231/26-27', material: 'Engraving Cutter', qty: 10, uom: 'Nos',
        groupName: 'TOOLS', departmentName: 'JOB WORK', source: 'ERP',
      },
      {
        sourceModule: 'GATE_PASS', recordId: 103, receiptNo: 'RGI-999', gatePassRef: 'RGO-999',
        supplierName: 'APEX COATING PVT LTD', invoiceDate: '2026-12-14',
        invoiceNo: 'AC/999', material: 'Insulation V-Block', qty: 12, uom: 'NOS',
        groupName: 'TINNING', departmentName: 'JOB WORK', source: 'ERP',
      },
    ];

    const plan = planJobWorkTab(sheet, sheet, erp);
    expect(plan.headerProblems).toEqual([]);
    expect(plan.lastRow).toBe(3); // pre-filled formula rows 4..8 are ignored
    expect(plan.appendAt).toBe(4);
    expect(plan.matched).toBe(2);
    // Fills blank Final Supplier on row 2 without touching row 3 manual supplier
    expect(plan.updates).toEqual([{ row: 2, col: 0, value: 'RATNACHINTAMANI METALLOYS PVT. LTD', header: 'Supplier Name' }]);
    // Appends only the new RGO-999 row at row 4, leaving pre-filled formula cols H(7),J(9),K(10),L(11) untouched
    expect(plan.appendedCount).toBe(1);
    expect(plan.appendUpdates.some((u) => [7, 9, 10, 11].includes(u.col))).toBe(false);
    expect(plan.appendUpdates).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 4, col: 0, value: 'APEX COATING PVT LTD' }),
      expect.objectContaining({ row: 4, col: 2, value: 'AC/999' }),
      expect.objectContaining({ row: 4, col: 4, value: 12 }),
      expect.objectContaining({ row: 4, col: 16, value: 'RGO-999' }),
    ]));
  });
});

let app: Express;
let closeDb: () => Promise<void>;
let query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let token = '';
const auth = () => ({ Authorization: `Bearer ${token}` });
const api = (p: string) => `/api/v1${p}`;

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
  query = db.query;
  app = createApp();

  const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  token = login.body.data.accessToken;
}, 120_000);

afterAll(async () => {
  setJobWorkWritebackClient(null);
  await closeDb?.();
});

describe('Job Work Final Supplier end-to-end ERP -> Sheet sync', () => {
  it('writes ERP Job Work inward receipt + Final Supplier to Job Work tab cleanly and verifies idempotently', async () => {
    const sup = await request(app).post(api('/suppliers')).set(auth()).send({
      supplierName: 'JW Auto Final Supplier Co', city: 'Vadodara', state: 'Gujarat', gstNo: '24AAAAA0000A1Z5',
    });
    expect(sup.status).toBe(201);
    const supId = Number(sup.body.data.id);

    // Create an ERP gate pass outward then receive it in ERP
    const gpOut = await request(app).post(api('/job-work/gate-pass/outward')).set(auth()).send({
      item_entry_date: '2026-12-14',
      supplier_id: supId,
      department_name: 'Maintenance',
      purpose_remarks: 'Motor Rewinding',
      dc_type: 'RETURNABLE_GATE_PASS',
      lines: [{ item_description: '10HP Induction Motor', issue_qty: 2, uom: 'Nos', remarks: 'Repair' }],
    });
    expect(gpOut.status, JSON.stringify(gpOut.body)).toBe(201);
    const gpNo = gpOut.body.data.gate_pass_no as string;
    const uniqueCode = gpOut.body.data.lines[0].unique_code as string;

    const gpIn = await request(app).post(api('/job-work/gate-pass/inward')).set(auth()).send({
      unique_code: uniqueCode,
      receive_date: '2026-12-14',
      invoice_no: 'JWF-2026-01',
      receive_qty: 2,
      uom: 'Nos',
      remarks: 'Returned repaired',
    });
    expect(gpIn.status, JSON.stringify(gpIn.body)).toBe(201);

    // Mock Google Sheets client storing the sheet state in memory
    const sheetState = makeSheet([], 4);
    const fakeClient: FmsSheetsClient = {
      async batchGet(_id, ranges) {
        const range = ranges[0] ?? '';
        const maxM = /:AC(\d+)$/.exec(range);
        const slice = maxM ? sheetState.slice(0, Number(maxM[1])) : sheetState;
        return [slice.map((r) => [...r])];
      },
      async batchUpdate(_id, data) {
        for (const d of data) {
          const m = /!([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(d.range);
          if (!m) continue;
          const colIdx = (letters: string) => {
            let n = 0;
            for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
            return n - 1;
          };
          const c0 = colIdx(m[1]!);
          const r0 = Number(m[2]!);
          d.values.forEach((rowVals, ri) => {
            const targetRow = (sheetState[r0 - 1 + ri] ??= []);
            rowVals.forEach((v, ci) => {
              const s = String(v ?? '');
              const dm = /^(\d{2})-(\w{3})-(\d{4})$/.exec(s);
              if (dm) {
                targetRow[c0 + ci] = S(new Date(`${dm[2]} ${dm[1]} ${dm[3]} UTC`).toISOString().slice(0, 10));
              } else if (v !== '' && !Number.isNaN(Number(v)) && !s.startsWith('=')) {
                targetRow[c0 + ci] = Number(v);
              } else {
                targetRow[c0 + ci] = v;
              }
            });
          });
        }
      },
    };
    setJobWorkWritebackClient(fakeClient);

    const res = await runJobWorkFinalSupplierPass({ dryRun: false });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.rowsAppended).toBe(1);
    expect(res.verify?.verified).toBe(true);
    expect(sheetState[1]?.[0]).toBe('JW Auto Final Supplier Co');
    expect(sheetState[1]?.[2]).toBe('JWF-2026-01');
    expect(sheetState[1]?.[3]).toBe('10HP Induction Motor');
    expect(sheetState[1]?.[4]).toBe(2);
    expect(sheetState[1]?.[16]).toBe(gpNo);
    // Pre-filled formula columns stayed intact
    expect(sheetState[1]?.[7]).toBe('=G2*E2');
    expect(sheetState[1]?.[10]).toBe("=VLOOKUP($A2,'Vendore Credit Term'!$B$1:$E,4,0)");

    // Second pass creates zero duplicates and zero updates
    const second = await runJobWorkFinalSupplierPass({ dryRun: false });
    expect(second.ok).toBe(true);
    expect(second.rowsAppended).toBe(0);
    expect(second.cellsUpdated).toBe(0);
  });
});
