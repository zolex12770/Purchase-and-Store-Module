/**
 * ERP -> 'Job Work' tab ("Final Supplier Sheet 26-27", 1i6EpG-XYGHDnAw3Vdg-tF3QQmL9iYvXAtGwspStxV5E)
 * automatic write-back worker.
 *
 * Projects Job Work inwards (Conversion, Outsourced FMS, Returnable Gate Pass):
 *   - All ERP-originated inwards (`source = 'ERP'` or `created_by IS NOT NULL`), plus
 *   - Recent sheet-ingested inwards from `sheetFromDate` onwards (default '2026-12-12').
 *
 * Uses single fast `FORMULA` read (`~0.8s` instead of >60s `UNFORMATTED_VALUE` recalc abort),
 * matches existing sheet rows cleanly without duplicating or overwriting confirmed suppliers,
 * auto-fills blank `Supplier Name`, appends missing rows preserving pre-filled formulas, and
 * reads back to verify every written cell.
 */
import { z } from 'zod';
import { query, queryOne } from '../../db/index.js';
import { audit, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { logger } from '../../core/logger.js';
import { env } from '../../config/env.js';
import { createGoogleFmsClient, a1Tab, type FmsSheetsClient } from '../fms-writeback/client.js';
import { isLiveSyncOn } from '../job-work/sync-engine.js';
import { planJobWorkTab, updateRanges, type Cell, type ErpJobWorkRow, type JobWorkPlan } from './plan.js';

export const LIVE_FINAL_SUPPLIER_SPREADSHEET_ID = '1i6EpG-XYGHDnAw3Vdg-tF3QQmL9iYvXAtGwspStxV5E';

const jwConfigSchema = z.object({
  spreadsheetId: z.string().trim().min(10),
  tab: z.string().trim().min(1),
  sheetFromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  maxCellUpdates: z.number().int().min(0).max(50_000),
  maxAppendRows: z.number().int().min(0).max(5_000),
});
export type JobWorkFinalSupplierConfig = z.infer<typeof jwConfigSchema>;

export const DEFAULT_JW_FINAL_SUPPLIER_CONFIG: JobWorkFinalSupplierConfig = {
  spreadsheetId: LIVE_FINAL_SUPPLIER_SPREADSHEET_ID,
  tab: 'Job Work',
  sheetFromDate: '2026-12-12',
  maxCellUpdates: 5_000,
  maxAppendRows: 500,
};

export async function readJobWorkFinalSupplierConfig(): Promise<JobWorkFinalSupplierConfig> {
  const poCfgRow = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'po_data_writeback.config'");
  const jwCfgRow = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'jobwork_final_supplier.config'");
  const poId = typeof (poCfgRow?.value as Record<string, unknown> | undefined)?.spreadsheetId === 'string'
    ? String((poCfgRow?.value as Record<string, unknown>).spreadsheetId)
    : DEFAULT_JW_FINAL_SUPPLIER_CONFIG.spreadsheetId;
  const parsed = jwConfigSchema.safeParse({
    ...DEFAULT_JW_FINAL_SUPPLIER_CONFIG,
    spreadsheetId: poId,
    ...((jwCfgRow?.value as object) ?? {}),
  });
  return parsed.success ? parsed.data : DEFAULT_JW_FINAL_SUPPLIER_CONFIG;
}

export async function jobWorkFinalSupplierEnabled(): Promise<boolean> {
  const own = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'jobwork_final_supplier.enabled'");
  if (own) return own.value === true || own.value === 'true';
  // Follows po_data_writeback.enabled when no override key exists yet.
  const po = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'po_data_writeback.enabled'");
  return po?.value === true || po?.value === 'true';
}

export async function projectJobWorkFinalSupplierRows(sheetFromDate = '2026-12-12'): Promise<ErpJobWorkRow[]> {
  const [conv, fms, rgp] = await Promise.all([
    query<Record<string, unknown>>(
      `SELECT i.id, i.receipt_no, to_char(i.receipt_date, 'YYYY-MM-DD') AS invoice_date,
              COALESCE(NULLIF(btrim(i.challan_no), ''), NULLIF(btrim(o.challan_no), ''), '') AS gate_pass_ref,
              COALESCE(s.supplier_name, NULLIF(btrim(i.vendor_name), ''), NULLIF(btrim(o.vendor_name), ''), '') AS supplier_name,
              NULLIF(btrim(i.invoice_no), '') AS invoice_no,
              COALESCE(NULLIF(btrim(i.item_name), ''), o.item_name, '') AS material,
              COALESCE(i.received_qty, 0) AS qty,
              COALESCE(NULLIF(btrim(i.uom), ''), o.uom, 'Kg') AS uom,
              COALESCE(NULLIF(btrim(o.process_category), ''), o.category) AS group_name,
              COALESCE(NULLIF(btrim(o.category), ''), 'CONVERSION') AS department_name,
              i.source
         FROM jw_conversion_inward i
         LEFT JOIN jw_conversion_outward o ON o.id = i.outward_id
         LEFT JOIN suppliers s ON s.id = COALESCE(i.supplier_id, o.supplier_id) AND s.deleted_at IS NULL
        WHERE (i.source <> 'SHEET' OR i.created_by IS NOT NULL OR i.receipt_date >= $1::date)
        ORDER BY i.receipt_date, i.id`,
      [sheetFromDate],
    ),
    query<Record<string, unknown>>(
      `SELECT i.id, i.receipt_no, to_char(i.receipt_date, 'YYYY-MM-DD') AS invoice_date,
              COALESCE(NULLIF(btrim(i.delivery_challan_no), ''), NULLIF(btrim(o.delivery_challan_no), ''), o.dc_no, '') AS gate_pass_ref,
              COALESCE(s.supplier_name, NULLIF(btrim(i.vendor_name), ''), NULLIF(btrim(o.vendor_name), ''), '') AS supplier_name,
              NULLIF(btrim(i.invoice_no), '') AS invoice_no,
              COALESCE(NULLIF(btrim(i.item_name), ''), o.item_name, '') AS material,
              CASE WHEN COALESCE(i.received_qty, 0) > 0 THEN i.received_qty ELSE COALESCE(i.net_weight, 0) END AS qty,
              CASE WHEN COALESCE(i.received_qty, 0) <= 0 AND COALESCE(i.net_weight, 0) > 0 THEN 'KG'
                   ELSE COALESCE(NULLIF(btrim(i.uom), ''), 'NOS') END AS uom,
              COALESCE(NULLIF(btrim(o.process_name), ''), o.group_name) AS group_name,
              COALESCE(NULLIF(btrim(o.department), ''), 'JOB WORK') AS department_name,
              i.source
         FROM jw_fms_inward i
         LEFT JOIN jw_fms_outward o ON o.id = i.fms_outward_id
         LEFT JOIN suppliers s ON s.id = COALESCE(i.supplier_id, o.supplier_id) AND s.deleted_at IS NULL
        WHERE (i.source <> 'SHEET' OR i.created_by IS NOT NULL OR i.receipt_date >= $1::date)
        ORDER BY i.receipt_date, i.id`,
      [sheetFromDate],
    ),
    query<Record<string, unknown>>(
      `SELECT i.id, i.receipt_no, to_char(i.receive_date, 'YYYY-MM-DD') AS invoice_date,
              COALESCE(NULLIF(btrim(i.gate_pass_no), ''), NULLIF(btrim(o.gate_pass_no), ''), '') AS gate_pass_ref,
              COALESCE(s.supplier_name, NULLIF(btrim(i.supplier_name), ''), NULLIF(btrim(o.supplier_name), ''), '') AS supplier_name,
              NULLIF(btrim(i.invoice_no), '') AS invoice_no,
              COALESCE(NULLIF(btrim(i.item_description), ''), o.item_description, '') AS material,
              COALESCE(i.receive_qty, 0) AS qty,
              COALESCE(NULLIF(btrim(o.uom), ''), 'NOS') AS uom,
              COALESCE(NULLIF(btrim(o.purpose_remarks), ''), 'JOB WORK') AS group_name,
              COALESCE(NULLIF(btrim(o.department_name), ''), 'JOB WORK') AS department_name,
              i.source
         FROM jw_gate_pass_inward i
         LEFT JOIN jw_gate_pass_outward o ON o.id = i.gate_pass_outward_id
         LEFT JOIN suppliers s ON s.id = COALESCE(i.supplier_id, o.supplier_id) AND s.deleted_at IS NULL
        WHERE (i.source <> 'SHEET' OR i.created_by IS NOT NULL OR i.receive_date >= $1::date)
        ORDER BY i.receive_date, i.id`,
      [sheetFromDate],
    ),
  ]);

  const mapRows = (rows: Record<string, unknown>[], sourceModule: ErpJobWorkRow['sourceModule']): ErpJobWorkRow[] =>
    rows
      .map((r) => ({
        sourceModule,
        recordId: Number(r.id),
        receiptNo: String(r.receipt_no ?? ''),
        gatePassRef: String(r.gate_pass_ref ?? ''),
        supplierName: String(r.supplier_name ?? ''),
        invoiceDate: String(r.invoice_date ?? ''),
        invoiceNo: r.invoice_no ? String(r.invoice_no) : null,
        material: String(r.material ?? ''),
        qty: Number(r.qty ?? 0),
        uom: r.uom ? String(r.uom) : null,
        groupName: r.group_name ? String(r.group_name) : null,
        departmentName: r.department_name ? String(r.department_name) : null,
        source: String(r.source ?? 'SHEET'),
      }))
      .filter((r) => Boolean(r.supplierName.trim()) && Boolean(r.material.trim()));

  return [
    ...mapRows(conv, 'CONVERSION'),
    ...mapRows(fms, 'FMS'),
    ...mapRows(rgp, 'GATE_PASS'),
  ].sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate) || a.recordId - b.recordId);
}

export interface JobWorkFinalSupplierPassResult {
  ok: boolean;
  dryRun: boolean;
  spreadsheetId: string;
  tab: string;
  erpRows: number;
  registerRows: number;
  matched: number;
  cellsUpdated: number;
  rowsAppended: number;
  sheetOnly: number;
  verify: { checked: boolean; remainingUpdates: number; remainingAppends: number; verified: boolean } | null;
  refused?: string;
  error?: string;
  ms: number;
}

let googleClient: FmsSheetsClient | null = null;
let injectedClient: FmsSheetsClient | null = null;
export function setJobWorkWritebackClient(c: FmsSheetsClient | null): void { injectedClient = c; }
const client = (): FmsSheetsClient => injectedClient ?? (googleClient ??= createGoogleFmsClient({ maxPerMinute: 8 }));

let running: Promise<JobWorkFinalSupplierPassResult> | null = null;
let lastRun: { at: string; result: JobWorkFinalSupplierPassResult } | null = null;
let debounceTimer: NodeJS.Timeout | null = null;

export function jobWorkFinalSupplierStatus() {
  return { running: running !== null, lastRun };
}

async function readJobWorkTab(c: FmsSheetsClient, cfg: JobWorkFinalSupplierConfig, lastRowHint?: number): Promise<Cell[][]> {
  const t = a1Tab(cfg.tab);
  const range = lastRowHint && lastRowHint > 0 ? `${t}!A1:AC${lastRowHint + 10}` : `${t}!A1:AC`;
  const [formulas] = await c.batchGet(cfg.spreadsheetId, [range], 'FORMULA');
  return formulas as Cell[][];
}

export function runJobWorkFinalSupplierPass(
  opts: { dryRun?: boolean; force?: boolean; actor?: AuditActor; config?: Partial<JobWorkFinalSupplierConfig> } = {},
): Promise<JobWorkFinalSupplierPassResult> {
  if (running) return running;
  running = pass(opts).finally(() => { running = null; });
  return running;
}

async function pass(
  opts: { dryRun?: boolean; force?: boolean; actor?: AuditActor; config?: Partial<JobWorkFinalSupplierConfig> },
): Promise<JobWorkFinalSupplierPassResult> {
  const t0 = Date.now();
  const cfg = { ...(await readJobWorkFinalSupplierConfig()), ...(opts.config ?? {}) };
  const base: JobWorkFinalSupplierPassResult = {
    ok: false,
    dryRun: Boolean(opts.dryRun),
    spreadsheetId: cfg.spreadsheetId,
    tab: cfg.tab,
    erpRows: 0,
    registerRows: 0,
    matched: 0,
    cellsUpdated: 0,
    rowsAppended: 0,
    sheetOnly: 0,
    verify: null,
    ms: 0,
  };
  const done = (r: JobWorkFinalSupplierPassResult) => {
    r.ms = Date.now() - t0;
    lastRun = { at: new Date().toISOString(), result: r };
    return r;
  };

  try {
    if (!opts.dryRun && env.NODE_ENV !== 'test' && !(await isLiveSyncOn())) {
      return done({ ...base, refused: 'Google Sheets Live Sync is OFF; Job Work Final Supplier write-back paused.' });
    }
    const c = client();
    await c.reserve?.(2);
    const erp = await projectJobWorkFinalSupplierRows(cfg.sheetFromDate);
    const rows = await readJobWorkTab(c, cfg);
    const plan: JobWorkPlan = planJobWorkTab(rows, rows, erp, cfg.tab);

    const r: JobWorkFinalSupplierPassResult = {
      ...base,
      erpRows: erp.length,
      registerRows: Math.max(0, plan.lastRow - 1),
      matched: plan.matched,
      cellsUpdated: plan.updates.length,
      rowsAppended: plan.appendedCount,
      sheetOnly: plan.sheetOnly,
    };
    if (plan.headerProblems.length) return done({ ...r, refused: plan.headerProblems.join(' ') });

    const lastWriteRow = plan.appendAt + plan.appendedCount - 1;
    if (plan.appendedCount > 0 && lastWriteRow > rows.length && c.appendRows) {
      if (!opts.dryRun) await c.appendRows(cfg.spreadsheetId, cfg.tab, lastWriteRow - rows.length + 10);
    }
    if (!opts.force && (plan.updates.length > cfg.maxCellUpdates || plan.appendedCount > cfg.maxAppendRows)) {
      return done({
        ...r,
        refused: `Planned ${plan.updates.length} cell updates and ${plan.appendedCount} appends exceed configured limits; nothing written.`,
      });
    }
    if (opts.dryRun) return done({ ...r, ok: true });

    const allCellUpdates = [...plan.updates, ...plan.appendUpdates];
    if (allCellUpdates.length === 0) {
      return done({ ...r, ok: true, verify: { checked: false, remainingUpdates: 0, remainingAppends: 0, verified: true } });
    }

    const ranges = updateRanges(cfg.tab, allCellUpdates);
    for (let i = 0; i < ranges.length; i += 400) {
      await c.batchUpdate(cfg.spreadsheetId, ranges.slice(i, i + 400));
    }

    const backRows = await readJobWorkTab(c, cfg, Math.max(plan.lastRow, lastWriteRow));
    const again = planJobWorkTab(backRows, backRows, erp, cfg.tab);
    const verify = {
      checked: true,
      remainingUpdates: again.updates.length,
      remainingAppends: again.appendedCount,
      verified: again.updates.length === 0 && again.appendedCount === 0,
    };

    await audit({
      actor: opts.actor ?? SYSTEM_ACTOR,
      action: 'SYNC',
      entity: 'job_work_final_supplier',
      entityLabel: `${cfg.tab} (${cfg.spreadsheetId})`,
      source: opts.actor ? 'API' : 'SYSTEM',
      result: verify.verified ? 'SUCCESS' : 'PARTIAL',
      after: {
        cellsUpdated: plan.updates.length,
        rowsAppended: plan.appendedCount,
        appendAt: plan.appendAt,
        appendedKeys: plan.appendedKeys.slice(0, 25),
        verify,
      },
      message: `Job Work Final Supplier: ${plan.updates.length} cell(s) updated, ${plan.appendedCount} row(s) added; read-back ${verify.verified ? 'verified' : `left ${verify.remainingUpdates} cell(s) / ${verify.remainingAppends} row(s)`}`,
    });

    return done({ ...r, ok: verify.verified, verify });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Job Work Final Supplier write-back pass failed', { error: msg });
    return done({ ...base, error: msg });
  }
}

/** Triggers a debounced write-back after an ERP Job Work inward mutation (no-op in test env). */
export function scheduleJobWorkFinalSupplierPass(): void {
  if (env.NODE_ENV === 'test') return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void (async () => {
      if (!(await jobWorkFinalSupplierEnabled())) return;
      await runJobWorkFinalSupplierPass();
    })();
  }, 4_000);
  debounceTimer.unref?.();
}
