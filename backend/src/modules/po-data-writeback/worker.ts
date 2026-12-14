/**
 * ERP -> "P.O Data" (Final Supplier Sheet 26-27) write-back (owner addendum, 4-Dec-2026; migration 145).
 *
 * One pass: read the tab (values + formulas), project the ERP's POSTED GRN lines of the configured
 * financial year, plan (plan.ts), write the changed cells and the new rows in batched USER_ENTERED
 * writes, then READ BACK the tab and plan again: the pass is verified only when the second plan has
 * nothing left to do (every written cell reads back as the ERP value and every new row is found by
 * its key). Runs every `intervalMinutes` while `po_data_writeback.enabled` is true.
 *
 * Safety: the spreadsheet guard of the FMS write-back applies (outside NODE_ENV=production only ids in
 * FMS_WRITEBACK_ALLOWED_IDS are ever written); a pass that would change more than `maxCellUpdates`
 * cells or add more than `maxAppendRows` rows writes nothing unless forced; new rows are written only
 * into empty rows of the register, never into the separate block further down the tab.
 */
import { z } from 'zod';
import { query, queryOne } from '../../db/index.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { audit, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { grnEffectiveRateSql } from '../../domain/grn-value.js';
import { createGoogleFmsClient, a1Tab, type FmsSheetsClient } from '../fms-writeback/client.js';
import { jobWorkFinalSupplierEnabled, runJobWorkFinalSupplierPass } from '../job-work-writeback/worker.js';
import { spreadsheetRefusal } from '../fms-writeback/config.js';
import { planPoData, rowKey, updateRanges, colLetter, type Cell, type ErpPoDataRow, type PoDataPlan } from './plan.js';

export const LIVE_PO_DATA_SPREADSHEET_ID = '1i6EpG-XYGHDnAw3Vdg-tF3QQmL9iYvXAtGwspStxV5E';

export const poDataConfigSchema = z.object({
  spreadsheetId: z.string().trim().min(10).max(100),
  tab: z.string().trim().min(1).max(100),
  financialYear: z.string().trim().regex(/^\d{4}-\d{2}$/),
  intervalMinutes: z.number().int().min(5).max(1440),
  maxCellUpdates: z.number().int().min(0).max(200_000),
  maxAppendRows: z.number().int().min(0).max(20_000),
});
export type PoDataConfig = z.infer<typeof poDataConfigSchema>;

export const DEFAULT_PO_DATA_CONFIG: PoDataConfig = {
  spreadsheetId: LIVE_PO_DATA_SPREADSHEET_ID,
  tab: 'P.O Data',
  financialYear: '2026-27',
  intervalMinutes: 15,
  maxCellUpdates: 30_000,
  maxAppendRows: 3_000,
};

export async function readPoDataConfig(): Promise<PoDataConfig> {
  const row = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'po_data_writeback.config'");
  const parsed = poDataConfigSchema.safeParse({ ...DEFAULT_PO_DATA_CONFIG, ...((row?.value as object) ?? {}) });
  return parsed.success ? parsed.data : DEFAULT_PO_DATA_CONFIG;
}

export async function poDataEnabled(): Promise<boolean> {
  const row = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'po_data_writeback.enabled'");
  return row?.value === true || row?.value === 'true';
}

export async function setPoDataEnabled(enabled: boolean, userId: number | null): Promise<void> {
  await query(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ('po_data_writeback.enabled', $1::jsonb, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [JSON.stringify(enabled), userId],
  );
}

/** The ERP's POSTED GRN lines of one financial year, as the register lists them (one per GRN line). */
export async function projectPoData(financialYear: string): Promise<ErpPoDataRow[]> {
  const rows = await query<Record<string, unknown>>(
    `SELECT g.grn_no, to_char(g.grn_date, 'YYYY-MM-DD') AS grn_date, NULLIF(btrim(g.invoice_no), '') AS invoice_no,
            to_char(g.invoice_date, 'YYYY-MM-DD') AS invoice_date, g.supplier_id, s.supplier_name,
            gl.line_no, gl.item_code, gl.item_description, gl.grn_qty, u.code AS uom,
            p.po_no, to_char(p.po_date, 'YYYY-MM-DD') AS po_date, pol.po_qty,
            CASE WHEN gl.po_line_id IS NULL THEN NULLIF(gl.rate, 0) ELSE ${grnEffectiveRateSql('gl', 'pol')} END AS rate,
            pol.gst_pct, src.indent_nos, src.indent_date, src.indent_qty
       FROM grn_lines gl
       JOIN grn_headers g ON g.id = gl.grn_id
       JOIN suppliers s ON s.id = g.supplier_id
       LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       LEFT JOIN purchase_order_headers p ON p.id = pol.po_id
       LEFT JOIN lookups u ON u.id = gl.uom_id
       LEFT JOIN LATERAL (
         SELECT string_agg(DISTINCT sih.indent_no, ', ') AS indent_nos,
                to_char(min(sih.indent_date), 'YYYY-MM-DD') AS indent_date,
                SUM(pil.indent_qty) AS indent_qty
           FROM (SELECT DISTINCT pis.indent_line_id, pis.indent_id FROM po_indent_sources pis WHERE pis.po_line_id = gl.po_line_id) ps
           JOIN purchase_indent_headers sih ON sih.id = ps.indent_id
           LEFT JOIN purchase_indent_lines pil ON pil.id = ps.indent_line_id
       ) src ON TRUE
      WHERE g.financial_year = $1 AND g.status = 'POSTED' AND gl.voided_at IS NULL
      ORDER BY g.grn_date, g.grn_no, gl.line_no`,
    [financialYear],
  );
  const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));
  return rows.map((r) => ({
    grnNo: String(r.grn_no), grnDate: (r.grn_date as string) ?? null,
    invoiceNo: (r.invoice_no as string) ?? null, invoiceDate: (r.invoice_date as string) ?? null,
    supplierId: Number(r.supplier_id), supplierName: String(r.supplier_name ?? ''),
    lineNo: Number(r.line_no), itemCode: String(r.item_code ?? ''), itemDescription: String(r.item_description ?? ''),
    recQty: Number(r.grn_qty), uom: (r.uom as string) ?? null,
    poNo: (r.po_no as string) ?? null, poDate: (r.po_date as string) ?? null, poQty: num(r.po_qty),
    rate: num(r.rate), gstPct: num(r.gst_pct),
    indentNos: (r.indent_nos as string) ?? null, indentDate: (r.indent_date as string) ?? null, indentQty: num(r.indent_qty),
  }));
}

export interface PoDataPassResult {
  ok: boolean;
  dryRun: boolean;
  spreadsheetId: string;
  tab: string;
  erpRows: number;
  registerRows: number;
  matched: number;
  cellsPlanned: number;
  updatesByColumn: Record<string, number>;
  /** Cells where the sheet holds a different value than the ERP: never overwritten, reported here. */
  conflictsByColumn: Record<string, number>;
  conflictSample: Array<{ row: number; header: string; sheet: unknown; erp: unknown }>;
  rowsAppended: number;
  sheetOnly: number;
  sheetDuplicates: number;
  verify: { checked: boolean; remainingUpdates: number; remainingAppends: number; verified: boolean } | null;
  refused?: string;
  error?: string;
  ms: number;
}

let injected: FmsSheetsClient | null = null;
let google: FmsSheetsClient | null = null;
/** Tests set a fake client; null restores the Google client. */
export function setPoDataClient(c: FmsSheetsClient | null): void { injected = c; }
const client = (): FmsSheetsClient => injected ?? (google ??= createGoogleFmsClient({ maxPerMinute: 8 }));

async function projectCancelledPoDataKeys(financialYear: string): Promise<Set<string>> {
  const rows = await query<{ grn_no: string; item_code: string | null; item_description: string | null }>(
    `SELECT g.grn_no, gl.item_code, gl.item_description
       FROM grn_headers g
       JOIN grn_lines gl ON gl.grn_id = g.id AND gl.voided_at IS NULL
      WHERE g.financial_year = $1 AND g.status = 'CANCELLED'`,
    [financialYear],
  );
  return new Set(rows.map((r) => rowKey(r.grn_no, r.item_code ?? '', r.item_description ?? '')));
}

async function readTab(c: FmsSheetsClient, cfg: PoDataConfig, lastRowHint?: number): Promise<{ values: Cell[][]; formulas: Cell[][] }> {
  const t = a1Tab(cfg.tab);
  const upTo = lastRowHint && lastRowHint > 0 ? lastRowHint + 10 : null;
  const range = upTo ? `${t}!A1:AZ${upTo}` : `${t}!A1:AZ`;
  // Read FORMULA in a single call (~2s): returns serial dates & literal values without triggering a 60s full-sheet formula recalculation timeout.
  const [formulas] = await c.batchGet(cfg.spreadsheetId, [range], 'FORMULA');
  const rows = formulas as Cell[][];
  return { values: rows, formulas: rows };
}

let running: Promise<PoDataPassResult> | null = null;
let lastRun: { at: string; result: PoDataPassResult } | null = null;

export function runPoDataPass(opts: { dryRun?: boolean; force?: boolean; actor?: AuditActor; config?: Partial<PoDataConfig> } = {}): Promise<PoDataPassResult> {
  if (running) return running;
  running = (async () => {
    try { return await pass(opts); } finally { running = null; }
  })();
  return running;
}

async function pass(opts: { dryRun?: boolean; force?: boolean; actor?: AuditActor; config?: Partial<PoDataConfig> }): Promise<PoDataPassResult> {
  const t0 = Date.now();
  const cfg = { ...(await readPoDataConfig()), ...(opts.config ?? {}) };
  const base: PoDataPassResult = {
    ok: false, dryRun: Boolean(opts.dryRun), spreadsheetId: cfg.spreadsheetId, tab: cfg.tab, erpRows: 0, registerRows: 0,
    matched: 0, cellsPlanned: 0, updatesByColumn: {}, conflictsByColumn: {}, conflictSample: [], rowsAppended: 0, sheetOnly: 0, sheetDuplicates: 0, verify: null, ms: 0,
  };
  const done = (r: PoDataPassResult) => { r.ms = Date.now() - t0; lastRun = { at: new Date().toISOString(), result: r }; return r; };
  const refusal = spreadsheetRefusal(cfg.spreadsheetId);
  if (refusal) return done({ ...base, refused: refusal });
  try {
    const c = client();
    await c.reserve?.(3);
    const [erp, cancelledKeys] = await Promise.all([
      projectPoData(cfg.financialYear),
      projectCancelledPoDataKeys(cfg.financialYear),
    ]);
    const { values, formulas } = await readTab(c, cfg);
    const plan: PoDataPlan = planPoData(values, formulas, erp, { cancelledKeys });
    const r: PoDataPassResult = {
      ...base, erpRows: erp.length, registerRows: Math.max(0, plan.lastRow - 1), matched: plan.matched,
      cellsPlanned: plan.updates.length, updatesByColumn: plan.updatesByColumn, sheetOnly: plan.sheetOnly,
      conflictsByColumn: plan.conflictsByColumn, conflictSample: plan.conflicts.slice(0, 50),
      sheetDuplicates: plan.sheetDuplicates,
    };
    if (plan.headerProblems.length) return done({ ...r, refused: plan.headerProblems.join(' ') });
    const lastAppendRow = plan.appendAt + plan.appends.length - 1;
    if (plan.appends.length && plan.nextBlockRow !== null && lastAppendRow >= plan.nextBlockRow - 5) {
      return done({ ...r, refused: `Not enough empty rows below the register (rows ${plan.appendAt}-${lastAppendRow} would reach the block at row ${plan.nextBlockRow}).` });
    }
    const rowCount = values.length;
    if (plan.appends.length && lastAppendRow > Math.max(rowCount, 1) && plan.nextBlockRow === null && c.appendRows) {
      // The grid itself is too short: add rows at the bottom (only when nothing lies below the register).
      if (!opts.dryRun) await c.appendRows(cfg.spreadsheetId, cfg.tab, lastAppendRow - rowCount + 10);
    }
    if (!opts.force && (plan.updates.length > cfg.maxCellUpdates || plan.appends.length > cfg.maxAppendRows)) {
      return done({ ...r, refused: `The pass would change ${plan.updates.length} cells and add ${plan.appends.length} rows (limits ${cfg.maxCellUpdates} / ${cfg.maxAppendRows}); nothing written. An admin may run it forced.` });
    }
    if (opts.dryRun) return done({ ...r, ok: true, rowsAppended: plan.appends.length });

    const data = updateRanges(cfg.tab, plan.updates);
    if (plan.appends.length) {
      const lastColLetter = colLetter(plan.appends[0]!.length);
      data.push({
        range: `${a1Tab(cfg.tab)}!B${plan.appendAt}:${lastColLetter}${lastAppendRow}`,
        values: plan.appends.map((row) => row.map((v) => String(v ?? ''))),
      });
    }
    for (let i = 0; i < data.length; i += 400) await c.batchUpdate(cfg.spreadsheetId, data.slice(i, i + 400));

    // Read back and plan again: verified when nothing is left to change and every new row is found.
    const back = await readTab(c, cfg, lastAppendRow);
    const again = planPoData(back.values, back.formulas, erp, { cancelledKeys });
    const verify = { checked: true, remainingUpdates: again.updates.length, remainingAppends: again.appends.length, verified: again.updates.length === 0 && again.appends.length === 0 };
    const result: PoDataPassResult = { ...r, ok: verify.verified, rowsAppended: plan.appends.length, verify };
    if (plan.updates.length || plan.appends.length) {
      await audit({
        actor: opts.actor ?? SYSTEM_ACTOR, action: 'SYNC', entity: 'po_data_sheet', entityLabel: `${cfg.tab} (${cfg.spreadsheetId})`,
        source: opts.actor ? 'API' : 'SYSTEM', result: verify.verified ? 'SUCCESS' : 'PARTIAL',
        after: { cells: plan.updates.length, byColumn: plan.updatesByColumn, conflictsByColumn: plan.conflictsByColumn, rowsAppended: plan.appends.length, appendAt: plan.appendAt, verify },
        message: `P.O Data: ${plan.updates.length} cell(s) updated, ${plan.appends.length} row(s) added; read-back ${verify.verified ? 'verified' : `left ${verify.remainingUpdates} cell(s) / ${verify.remainingAppends} row(s)`}`,
      });
    }
    return done(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('P.O Data write-back pass failed', { error: message });
    return done({ ...base, error: message });
  }
}

export function poDataStatus() {
  return { running: timer !== null, busy: running !== null, lastRun };
}

let timer: NodeJS.Timeout | null = null;
let lastTickAt = 0;

export async function poDataTick(): Promise<void> {
  try {
    if (!(await poDataEnabled())) return;
    const cfg = await readPoDataConfig();
    if (Date.now() - lastTickAt < cfg.intervalMinutes * 60_000) return;
    lastTickAt = Date.now();
    await runPoDataPass();
    if (await jobWorkFinalSupplierEnabled()) {
      await runJobWorkFinalSupplierPass();
    }
  } catch (err) {
    logger.error('P.O Data write-back tick failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

export function startPoDataScheduler(): void {
  if (timer || env.NODE_ENV === 'test') return;
  // First pass 3 minutes after start (away from the start-up sync), then every intervalMinutes.
  lastTickAt = Date.now() - 1_000_000_000;
  setTimeout(() => { void poDataTick(); }, 3 * 60_000).unref?.();
  timer = setInterval(() => { void poDataTick(); }, 60_000);
  timer.unref?.();
}

export function stopPoDataScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
