/**
 * Reference-code exporter (package p3-jw): the explicit, append-only, setting-gated write-back
 * that puts the ERP's Job Work reference codes (and the base-unit figures) next to the sheets.
 *
 *   - OFF by default: jobwork.ref_code_export.enabled = false and no target spreadsheet. It also
 *     obeys the global Live Sync switch (google_sync.enabled), like every Google write.
 *   - It writes ONE tab of ONE spreadsheet (jobwork.ref_code_export.tab of
 *     jobwork.ref_code_export.spreadsheet_id), creating the tab with a header row when missing,
 *     and only ever APPENDS rows (values.append, INSERT_ROWS): no cell of any other tab, and no
 *     earlier row of its own tab, is read back, edited or cleared. The users' working tabs (the
 *     ingest's sources) are never touched, so the ingest keeps working with the sheets unchanged.
 *   - The four Job Work spreadsheets the ERP reads (the users' working sheets and the replica) are
 *     refused as a target unless jobwork.ref_code_export.allow_working_sheets is true.
 *   - Each code is appended once: jw_ref_codes.exported_at / export_target are set in the same
 *     transaction that is committed only after Google accepted the append. It posts no receipt and
 *     no stock: it is a list of codes, so nothing can be posted twice through it.
 *   - Tests inject the Sheets client (__setRefCodeExportClientForTests); no test reaches Google.
 */
import { google } from 'googleapis';
import { query, queryOne, withTransaction } from '../../db/index.js';
import { ConflictError, NotConfiguredError } from '../../core/errors.js';
import { requireGoogleKeyFile } from '../../config/google.js';
import { auditIn, type AuditActor } from '../../core/audit.js';
import { SHEET_TARGETS, isLiveSyncOn } from './sync-engine.js';

export const EXPORT_HEADER = [
  'Reference Code', 'Module', 'Document No', 'Line Code', 'Date', 'Job Worker', 'Item Code', 'Item',
  'Qty Sent', 'Unit', 'Base Unit', 'Qty Sent (Base Unit)', 'Status', 'Code Origin', 'Code Created', 'Exported At',
];

type SheetsLike = {
  spreadsheets: {
    get(p: { spreadsheetId: string; fields?: string }): Promise<{ data: { sheets?: { properties?: { title?: string | null } | null }[] } }>;
    batchUpdate(p: { spreadsheetId: string; requestBody: unknown }): Promise<unknown>;
    values: {
      append(p: { spreadsheetId: string; range: string; valueInputOption: string; insertDataOption: string; requestBody: { values: unknown[][] } }): Promise<{ data?: { updates?: { updatedRange?: string | null; updatedRows?: number | null } } }>;
      update(p: { spreadsheetId: string; range: string; valueInputOption: string; requestBody: { values: unknown[][] } }): Promise<unknown>;
    };
  };
};

let clientForTests: SheetsLike | null = null;
export function __setRefCodeExportClientForTests(c: unknown): void {
  clientForTests = c as SheetsLike | null;
}

function client(): SheetsLike {
  if (clientForTests) return clientForTests;
  const keyFile = requireGoogleKeyFile('The Job Work reference codes were not exported and nothing was changed.');
  const auth = new google.auth.GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  return google.sheets({ version: 'v4', auth }) as unknown as SheetsLike;
}

async function setting(key: string): Promise<unknown> {
  return (await queryOne<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [key]))?.value;
}

export interface ExportConfig { enabled: boolean; spreadsheetId: string; tab: string; allowWorkingSheets: boolean; liveSync: boolean }

export async function exportConfig(): Promise<ExportConfig> {
  const en = await setting('jobwork.ref_code_export.enabled');
  const id = await setting('jobwork.ref_code_export.spreadsheet_id');
  const tab = await setting('jobwork.ref_code_export.tab');
  const allow = await setting('jobwork.ref_code_export.allow_working_sheets');
  return {
    enabled: en === true || en === 'true',
    spreadsheetId: typeof id === 'string' ? id.trim() : '',
    tab: typeof tab === 'string' && tab.trim() ? tab.trim() : 'ERP JW Reference Codes',
    allowWorkingSheets: allow === true || allow === 'true',
    liveSync: await isLiveSyncOn(),
  };
}

const WORKING_SHEETS = new Set([SHEET_TARGETS.conversion.id, SHEET_TARGETS.fms.id, SHEET_TARGETS.gatePass.id, SHEET_TARGETS.replica.id]);

export interface PendingExportRow { id: number; values: (string | number)[] }

export async function pendingExportRows(limit = 2000): Promise<PendingExportRow[]> {
  const rows = await query<Record<string, any>>(
    `SELECT r.id, r.code, r.module, r.origin, r.status, r.created_at,
            COALESCE(c.challan_no, f.dc_no, g.gate_pass_no) AS doc_no,
            COALESCE(c.challan_no, f.unique_code, g.unique_code) AS line_code,
            COALESCE(c.outward_date, f.entry_date, g.item_entry_date)::text AS d,
            COALESCE(c.vendor_name, f.vendor_name, g.supplier_name) AS who,
            COALESCE(c.item_code, f.item_code, g.item_code) AS item_code,
            COALESCE(c.item_name, f.item_name, g.item_description) AS item,
            CASE r.module WHEN 'conversion' THEN c.outward_qty WHEN 'fms' THEN CASE WHEN f.qty_nos > 0 THEN f.qty_nos ELSE f.weight_kg END ELSE g.issue_qty END AS qty,
            CASE r.module WHEN 'conversion' THEN c.uom WHEN 'fms' THEN CASE WHEN f.qty_nos > 0 THEN 'NOS' ELSE 'KG' END ELSE g.uom END AS uom,
            CASE r.module WHEN 'conversion' THEN c.base_uom WHEN 'fms' THEN CASE WHEN f.basis_uom = 'Kg' THEN 'KG' ELSE 'NOS' END ELSE g.base_uom END AS base_uom,
            CASE r.module WHEN 'conversion' THEN c.base_sent_qty WHEN 'fms' THEN CASE WHEN f.basis_uom = 'Kg' THEN f.weight_kg ELSE f.qty_nos END ELSE g.issue_qty END AS base_qty,
            COALESCE(c.computed_status, f.computed_status, g.computed_status) AS st
       FROM jw_ref_codes r
       LEFT JOIN v_jw_conversion_balance c ON r.module = 'conversion' AND c.id = r.record_id
       LEFT JOIN v_jw_fms_balance f ON r.module = 'fms' AND f.id = r.record_id
       LEFT JOIN v_jw_gate_pass_balance g ON r.module = 'rgp' AND g.id = r.record_id
      WHERE r.exported_at IS NULL
      ORDER BY r.id
      LIMIT $1`,
    [limit],
  );
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ''));
  return rows.map((r) => ({
    id: Number(r.id),
    values: [
      r.code, r.module, r.doc_no ?? '', r.line_code ?? '', r.d ?? '', r.who ?? '', r.item_code ?? '', r.item ?? '',
      r.qty === null || r.qty === undefined ? '' : Number(r.qty), r.uom ?? '', r.base_uom ?? '',
      r.base_qty === null || r.base_qty === undefined ? '' : Number(r.base_qty), r.status === 'CANCELLED' ? 'Cancelled' : (r.st ?? ''),
      r.origin, iso(r.created_at),
    ],
  }));
}

export interface ExportResult { dryRun: boolean; target: string; tab: string; rows: number; createdTab: boolean; updatedRange?: string | null; preview: (string | number)[][] }

export async function exportRefCodes(actor: AuditActor, opts: { dryRun: boolean; limit?: number }): Promise<ExportResult> {
  const cfg = await exportConfig();
  const pending = await pendingExportRows(opts.limit ?? 2000);
  const preview = pending.slice(0, 20).map((p) => p.values);
  if (opts.dryRun) {
    return { dryRun: true, target: cfg.spreadsheetId, tab: cfg.tab, rows: pending.length, createdTab: false, preview };
  }
  if (!cfg.enabled) throw ConflictError('The Job Work reference-code exporter is OFF (jobwork.ref_code_export.enabled). Nothing was written.');
  if (!cfg.liveSync) throw ConflictError('Google Sheets Live Sync is switched OFF, so nothing is written. Switch Live Sync ON first.');
  if (!cfg.spreadsheetId || !/^[A-Za-z0-9_-]{20,80}$/.test(cfg.spreadsheetId)) {
    throw NotConfiguredError('No valid target spreadsheet is set (jobwork.ref_code_export.spreadsheet_id). Nothing was written.');
  }
  if (WORKING_SHEETS.has(cfg.spreadsheetId) && !cfg.allowWorkingSheets) {
    throw ConflictError('The target is one of the Job Work working spreadsheets the ERP reads. Writing a tab there needs the owner\'s explicit approval (jobwork.ref_code_export.allow_working_sheets = true). Nothing was written.');
  }
  if (pending.length === 0) return { dryRun: false, target: cfg.spreadsheetId, tab: cfg.tab, rows: 0, createdTab: false, preview };
  const sheets = client();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: cfg.spreadsheetId, fields: 'sheets.properties.title' });
  const titles = new Set((meta.data.sheets ?? []).map((s) => s.properties?.title ?? ''));
  let createdTab = false;
  const range = `'${cfg.tab.replace(/'/g, "''")}'!A1`;
  if (!titles.has(cfg.tab)) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: cfg.spreadsheetId, requestBody: { requests: [{ addSheet: { properties: { title: cfg.tab } } }] } });
    await sheets.spreadsheets.values.update({ spreadsheetId: cfg.spreadsheetId, range, valueInputOption: 'RAW', requestBody: { values: [EXPORT_HEADER] } });
    createdTab = true;
  }
  const at = new Date().toISOString();
  const res = await sheets.spreadsheets.values.append({
    spreadsheetId: cfg.spreadsheetId, range, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: pending.map((p) => [...p.values, at]) },
  });
  const target = `${cfg.spreadsheetId}/${cfg.tab}`;
  await withTransaction(async (tx) => {
    await tx.query('UPDATE jw_ref_codes SET exported_at = $2, export_target = $3 WHERE id = ANY($1::bigint[]) AND exported_at IS NULL',
      [pending.map((p) => p.id), at, target.slice(0, 200)]);
    await auditIn(tx, {
      actor, action: 'EXPORT', entity: 'jw_ref_codes', entityLabel: 'Job Work reference-code export', source: 'GOOGLE_SYNC', result: 'SUCCESS',
      after: { rows: pending.length, target, createdTab, updatedRange: res.data?.updates?.updatedRange ?? null },
      message: `Appended ${pending.length} Job Work reference code(s) to "${cfg.tab}" of spreadsheet ${cfg.spreadsheetId}${createdTab ? ' (tab created)' : ''}.`,
    });
  });
  return { dryRun: false, target: cfg.spreadsheetId, tab: cfg.tab, rows: pending.length, createdTab, updatedRange: res.data?.updates?.updatedRange ?? null, preview };
}
