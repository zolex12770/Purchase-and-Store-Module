/**
 * Google Sheets synchronisation engine (SRS §8, §9; ADR-006, ADR-007).
 *
 * Design constraints taken directly from the specification:
 *
 *  • SQL is the system of record. Sync is ONE-WAY, Sheets → SQL.
 *  • Sync must NEVER silently overwrite protected/approved transactional records.
 *    Master data is upserted; transactional documents that have left DRAFT are
 *    never touched — a divergence is recorded as a CONFLICT for an administrator.
 *  • Sheet columns are mapped declaratively with header ALIASES, so the
 *    `Cost Center` sheet's mis-named header (SRS §9/§44) is absorbed by data, not
 *    by a special case in this file.
 *  • Every run produces status, timings, row counts, validation errors and audit.
 *  • Derived values in the sheet (Live Qty, Pending GRN Qty, Final Rate, Amount)
 *    are NEVER imported — they are computed here (ADR-004, ADR-005).
 */
import { query, queryOne, withTransaction, txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { audit, auditIn, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { runWithActor } from '../../core/actor-context.js';
import { IntegrationError, NotConfiguredError, ConflictError } from '../../core/errors.js';
import { googleKeyFile, googleKeyFileProblem, GOOGLE_KEY_FILE_NOT_FOUND } from '../../config/google.js';
import { analyseStaleTables } from '../../db/statistics.js';
import { parseNumericInput, toRate, dec, toQty } from '../../domain/money.js';
import { nextMln } from '../../domain/stock.js';
import { parseGstPercent, parseLeadTimeDays, parseQcFlag } from '../../domain/item-master-sheet.js';
import { resolvePoTaxType } from '../../domain/gst.js';
import { loadCompanySettings } from '../../domain/company.js';
import {
  invalidateAllMasters, invalidateItemCache, invalidateLookupCache, invalidateSupplierCache,
} from '../../core/cache.js';
import {
  normalizeSupplierName, resolveSheetSupplier, recordSupplierException,
} from './supplier-resolver.js';
import { resolveUserByNameOrId, verifySheetApproval } from '../../domain/indent-line-approval.js';
import { recomputeIndentClosure } from '../../domain/quantities.js';
import { unavailableCellKind } from '../../domain/sheet-values.js';
import {
  alignIndentTypesWithColumnL, columnLBaseline, columnLKind, columnLSpelling, newColumnLRun,
  type ColumnLAlignment, type ColumnLRun,
} from '../../domain/item-master-indent-types.js';
import { syncTermsRow, reconcileTermsMaster } from '../terms/sheet-sync.js';
import { kickReorderIndentCheck } from '../../domain/reorder-indent.js';
import { propagateItemToOpenDocuments } from '../../domain/item-propagation.js';
import { linkSubMainGroupParent } from '../../domain/item-groups.js';
import {
  MAX_RELEASES_PER_RUN, releaseErpNumber, relinkSheetGrnLines, resolveGrnPoLineFy,
  type GrnSheetRow, type ReleaseKind,
} from './sheet-doc-reconcile.js';
import { tryFinancialYearOf } from '../../domain/financial-year.js';
import { chooseIndentFy, fyBusinessKey, fyKey, planFinancialYears, type FyPlan } from './fy-rules.js';

/**
 * Columns of the business sheet's 'Purchase Indent' tab read for the HOD-approval rule and
 * Requested By (owner rules, 2026-11-30), whether or not the stored mapping (seed.ts,
 * google_sheet_mappings) lists them yet. Reading them never writes to the sheet.
 */
export const IMPLICIT_COLUMNS: Record<string, { field: string; headers: string[] }[]> = {
  items: [
    { field: 'reorder_level', headers: ['Reorder Level'] },
    { field: 'is_imported', headers: ['Imported Items', 'Imported Item', 'Imported'] },
  ],
  purchase_indents: [
    { field: 'requested_by', headers: ['Requested By'] },
    { field: 'indent_approval', headers: ['Indent Approval'] },
    { field: 'approved_date', headers: ['Approved Date'] },
    { field: 'status', headers: ['Status'] },
  ],
  // p8 rule R2: the GRN tab's "P.o Date" (col P) tells which FY's PO a receipt names.
  grns: [
    { field: 'po_date', headers: ['P.o Date', 'PO Date', 'P.O. Date'] },
  ],
  purchase_orders: [
    { field: 'indent_type', headers: ['Indent type', 'Indent Type'] },
    { field: 'po_type', headers: ['Po type', 'PO Type'] },
    { field: 'uom', headers: ['UOM', 'Unit'] },
    { field: 'final_rate', headers: ['Final Rate/pc', 'Final Rate', 'Net Rate'] },
    { field: 'cgst', headers: ['CGST'] },
    { field: 'sgst', headers: ['SGST'] },
    { field: 'gst', headers: ['GST', 'GST %'] },
  ],
};

export function withImplicitColumns<T extends { field: string }>(entity: string, columns: T[]): T[] {
  const extra = (IMPLICIT_COLUMNS[entity] ?? []).filter((c) => !columns.some((k) => k.field === c.field));
  return [...columns, ...(extra as unknown as T[])];
}

export interface SyncOptions {
  trigger: 'MANUAL' | 'SCHEDULED' | 'STARTUP';
  actor?: AuditActor;
  /** Restrict the run to specific sheet names. */
  sheets?: string[];
  /** Parse and validate without writing anything. */
  dryRun?: boolean;
  /** Replaces the Google read — tests supply the sheet grid directly. */
  reader?: (sheetName: string) => Promise<string[][]>;
  /** Force GRN mode ('INGEST' | 'RECONCILE') overriding the app_settings default. */
  grnMode?: 'INGEST' | 'RECONCILE';
  /** Allow sync to execute even when google_sync.enabled is switched OFF (for one-off maintenance/cutover imports). */
  allowWhenDisabled?: boolean;
  /**
   * p2-sec: apply an Item Master prune that the safety valve would hold back (a sync administrator's
   * explicit approval, POST /google-sync/run). Ignored on a SCHEDULED run.
   */
  approveItemPrune?: boolean;
}

export interface SheetOutcome {
  /** p7: GRN tab, lines linked to their PO line by the end-of-tab re-link. */
  grnLinesRelinked?: number;
  sheet: string;
  entity: string;
  rowsRead: number;
  inserted: number;
  updated: number;
  skipped: number;
  rejected: number;
  conflicts: number;
  /** Open issues this run no longer reports, closed automatically (see resolveVanishedIssues). */
  issuesResolved?: number;
  message?: string;
  /** p2-sec: Item Master only: the distinct item codes the tab listed (the next run's baseline). */
  itemCodesListed?: number;
  /** p2-sec: Item Master only: what the reconcile did with items the tab no longer lists. */
  itemPrune?: ItemPruneOutcome;
  /** Item Master only: the column-L (Indent Type) alignment; APPLIED runs are the guard's baseline. */
  columnL?: ColumnLAlignment;
}

/** p2-sec: the Item Master reconcile of one run (SheetOutcome.itemPrune). */
export interface ItemPruneOutcome {
  status: 'NONE' | 'APPLIED' | 'APPROVED' | 'BLOCKED';
  activeBefore: number;
  reactivated: number;
  /** Referenced by ERP records (or holding stock): switched off, kept. */
  deactivated: number;
  /** Referenced by nothing: soft-deleted. */
  softDeleted: number;
  /** Created in the ERP (created_by set) and not in the tab: left as they are. */
  erpCreatedKept: number;
  reasons?: string[];
}

/** A read sheet's message in a dry run; the system-health checks tell a dry run's job from a real one by it. */
export const DRY_RUN_MESSAGE = 'Dry run — nothing was written.';

export interface SyncResult {
  jobId: number | null;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  durationMs: number;
  sheets: SheetOutcome[];
  totals: { read: number; inserted: number; updated: number; skipped: number; rejected: number; conflicts: number };
  message: string;
}

export interface ColumnMap {
  field: string;
  headers: string[];
  required?: boolean;
  lookup?: string;
  numeric?: boolean;
}

interface Mapping {
  sheet_name: string;
  target_entity: string;
  is_enabled: boolean;
  sync_order: number;
  key_fields: string[];
  column_map: ColumnMap[];
}

/* ── Configuration state ────────────────────────────────────────────────────── */

export async function isSyncEnabled(): Promise<boolean> {
  const row = await queryOne<{ value: unknown }>(
    "SELECT value FROM app_settings WHERE key = 'google_sync.enabled'",
  );
  return row?.value === true || row?.value === 'true';
}

export async function setSyncEnabled(enabled: boolean, actor: AuditActor): Promise<void> {
  await query(
    `UPDATE app_settings SET value = $1::jsonb, updated_at = now(), updated_by = $2
      WHERE key = 'google_sync.enabled'`,
    [JSON.stringify(enabled), actor.userId ?? null],
  );
  await audit({
    actor, action: 'SYNC_TOGGLE', entity: 'google_sync', entityLabel: 'Live Sync',
    after: { enabled },
    message: enabled
      ? 'Google Sheets Live Sync switched ON.'
      : 'Google Sheets Live Sync switched OFF — the ERP continues on its own database.',
  });
}

export async function getGrnMode(tx?: Queryable): Promise<'INGEST' | 'RECONCILE'> {
  const row = tx
    ? await txQueryOne<{ value: unknown }>(tx, "SELECT value FROM app_settings WHERE key = 'google_sync.grn_mode'")
    : await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'google_sync.grn_mode'");
  if (!row || !row.value) return 'INGEST';
  const val = typeof row.value === 'string' ? row.value.replace(/"/g, '').trim() : String(row.value).replace(/"/g, '').trim();
  return val.toUpperCase() === 'RECONCILE' ? 'RECONCILE' : 'INGEST';
}

export interface SyncConfig {
  configured: boolean;
  mode: 'service-account' | 'api-key' | 'none';
  sheetId: string;
  reason?: string;
}

/**
 * Reports whether credentials exist WITHOUT throwing.
 * Absent credentials must degrade to a clear "not configured" state, never a crash
 * (SRS §8 — the ERP has to keep working with sync off). A named key file that is not
 * on disk is not configured either (the check config/google.ts gives every reader):
 * it used to count as configured, and each sheet then failed with an ENOENT naming
 * the path.
 */
export function syncConfig(): SyncConfig {
  const sheetId = env.GOOGLE_SHEET_ID;
  if (googleKeyFile()) {
    if (googleKeyFileProblem() === GOOGLE_KEY_FILE_NOT_FOUND) {
      return {
        configured: false, mode: 'service-account', sheetId,
        reason: `${GOOGLE_KEY_FILE_NOT_FOUND} The ERP operates normally from its own database; the sheets are read again once the file is back.`,
      };
    }
    return { configured: true, mode: 'service-account', sheetId };
  }
  if (env.GOOGLE_API_KEY && env.GOOGLE_API_KEY.trim()) {
    return { configured: true, mode: 'api-key', sheetId };
  }
  return {
    configured: false, mode: 'none', sheetId,
    reason:
      'No Google credentials configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE (recommended) or ' +
      'GOOGLE_API_KEY in backend/.env. The ERP operates normally from its own database with sync off.',
  };
}

/* ── Sheet reading ──────────────────────────────────────────────────────────── */

/**
 * A tab name must be quoted in A1 notation once it carries spaces or
 * punctuation — `Indent / PO / GRN Type!A1:ZZ` does not parse, which Google
 * reports with the same "Unable to parse range" it uses for a missing tab.
 */
function a1Tab(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

/** One slow or flaky Google call must not hang a sync run, or fail it outright. */
const READ_TIMEOUT_MS = 45_000;
const READ_ATTEMPTS = 4;

function isQuotaReadError(message: string): boolean {
  return /\b429\b|quota exceeded|rateLimitExceeded|userRateLimitExceeded|RESOURCE_EXHAUSTED/i.test(message);
}

function isTransientReadError(message: string): boolean {
  return isQuotaReadError(message)
    || /\b(500|502|503|504)\b|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|timeout|network|internal error/i.test(message);
}

/** Exported for the DATABASE/GOOGLE_SHEET archive export (admin/export.routes.ts) — same read path the sync engine itself uses, so the archive is never a second implementation. */
export async function readSheet(sheetName: string): Promise<string[][]> {
  const cfg = syncConfig();
  if (!cfg.configured) {
    throw NotConfiguredError(cfg.reason ?? 'Google Sheets is not configured.');
  }

  const { google } = await import('googleapis');
  let auth: unknown;

  if (cfg.mode === 'service-account') {
    const { GoogleAuth } = await import('google-auth-library');
    auth = new GoogleAuth({
      keyFile: googleKeyFile()!,
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    });
  }

  const sheets = google.sheets({
    version: 'v4',
    ...(cfg.mode === 'api-key' ? { auth: env.GOOGLE_API_KEY } : { auth: auth as never }),
  });

  let lastMessage = '';
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    try {
      const res = await sheets.spreadsheets.values.get(
        {
          spreadsheetId: cfg.sheetId,
          range: `${a1Tab(sheetName)}!A1:ZZ`,
          valueRenderOption: 'UNFORMATTED_VALUE',
          dateTimeRenderOption: 'FORMATTED_STRING',
        },
        { timeout: READ_TIMEOUT_MS },
      );
      return (res.data.values ?? []).map((row) => (row ?? []).map((c) => (c === null || c === undefined ? '' : String(c).trim())));
    } catch (err) {
      lastMessage = err instanceof Error ? err.message : String(err);
      if (/not found|Unable to parse range/i.test(lastMessage)) {
        throw IntegrationError(`Sheet "${sheetName}" was not found in the configured spreadsheet.`);
      }
      if (/permission|forbidden|403/i.test(lastMessage)) {
        throw IntegrationError(
          `Access to the spreadsheet was denied. Share it with the service account, or make it link-viewable when using an API key.`,
        );
      }
      if (attempt < READ_ATTEMPTS && isTransientReadError(lastMessage)) {
        // Read-requests-per-minute quota needs ~20-30s per step to clear the rolling window.
        const waitMs = isQuotaReadError(lastMessage) ? 20_000 * attempt : 1500 * attempt;
        logger.warn(`Google sync: reading "${sheetName}" failed (attempt ${attempt} of ${READ_ATTEMPTS}, retry in ${Math.round(waitMs / 1000)}s) — ${lastMessage}`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      break;
    }
  }
  throw IntegrationError(`Could not read sheet "${sheetName}": ${lastMessage}`);
}

/**
 * Resolves a field's column index using its header aliases (ADR-006). Exported for the
 * store-GRN link repair (admin/store-grn-links.ts), which reads the GRN tab with the
 * sync's own columns rather than a second set of header names.
 */
export function resolveColumns(headerRow: string[], columns: ColumnMap[]): Map<string, number> {
  const normalised = new Map<string, number>();
  headerRow.forEach((h, i) => {
    const key = h.toLowerCase().trim();
    if (key && !normalised.has(key)) normalised.set(key, i);
  });

  const map = new Map<string, number>();
  for (const col of columns) {
    for (const alias of col.headers) {
      const idx = normalised.get(alias.toLowerCase().trim());
      if (idx !== undefined) { map.set(col.field, idx); break; }
    }
  }
  return map;
}

interface ErrorRecord {
  sheet: string; row: number | null; column: string | null; businessKey: string | null;
  severity: 'ERROR' | 'WARNING' | 'CONFLICT'; code: string; message: string;
  rawValue?: string | null; existing?: unknown; incoming?: unknown;
}

const issueKey = (code: string, row: number | null | undefined, key: string | null | undefined): string =>
  `${code}|${row ?? ''}|${key ?? ''}`;

/**
 * Drops issues that are already open for this sheet.
 *
 * Every run used to re-insert every issue it found, so one unchanged sheet row
 * was logged again every 15 minutes: 202,324 "unresolved" entries on the live
 * database described about 5,200 real ones. An issue is now recorded once and
 * stays open until an administrator resolves it.
 */
async function onlyNewIssues(tx: Queryable, sheet: string, errors: ErrorRecord[]): Promise<ErrorRecord[]> {
  if (errors.length === 0) return errors;
  const open = await txQuery<{ error_code: string; row_number: number | null; business_key: string | null }>(
    tx,
    `SELECT DISTINCT error_code, row_number, business_key
       FROM google_sync_errors
      WHERE sheet_name = $1 AND resolved_at IS NULL`,
    [sheet],
  );
  const seen = new Set(open.map((o) => issueKey(o.error_code, o.row_number, o.business_key)));
  const fresh: ErrorRecord[] = [];
  for (const e of errors) {
    const key = issueKey(e.code, e.row, e.businessKey);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(e);
  }
  return fresh;
}

/**
 * Closes the open issues of a sheet that a complete run of it no longer reports: the
 * sheet row or the ERP record has changed since. Without this an issue stayed open for
 * good — on 2026-10-16, 18,800 of 19,483 open issues described indent, PO and GRN rows
 * that had been imported two days earlier. Only called after the sheet's transaction
 * has evaluated every row; an issue that comes back is simply recorded again. A row that
 * failed this run (`failedRows`) was not evaluated, so its open issues stay open.
 */
async function resolveVanishedIssues(
  tx: Queryable, sheet: string, current: ErrorRecord[], jobId: number, failedRows: ReadonlySet<number> = new Set(),
): Promise<number> {
  const still = new Set(current.map((e) => issueKey(e.code, e.row, e.businessKey)));
  // The code this run reports a row under, so an issue it now reports under another code
  // (a GRN line once MISSING_IN_ERP, now GRN_NUMBER_REUSED) is closed as replaced, not as
  // changed: neither the row nor the ERP record has to have changed for that.
  const nowReportedAs = new Map(current.map((e) => [`${e.row ?? ''}|${e.businessKey ?? ''}`, e.code]));
  const open = await txQuery<{ id: number; error_code: string; row_number: number | null; business_key: string | null }>(
    tx,
    'SELECT id, error_code, row_number, business_key FROM google_sync_errors WHERE sheet_name = $1 AND resolved_at IS NULL',
    [sheet],
  );
  const gone = open
    .filter((o) => !still.has(issueKey(o.error_code, o.row_number, o.business_key)))
    .filter((o) => o.row_number === null || !failedRows.has(Number(o.row_number)));
  const byResolution = new Map<string, number[]>();
  for (const o of gone) {
    const now = nowReportedAs.get(`${o.row_number ?? ''}|${o.business_key ?? ''}`);
    const resolution = now && now !== o.error_code
      ? `Replaced by a ${now} issue from sync run #${jobId}.`
      : `No longer reported by sync run #${jobId}: the sheet row or the ERP record has changed.`;
    const ids = byResolution.get(resolution);
    if (ids) ids.push(Number(o.id));
    else byResolution.set(resolution, [Number(o.id)]);
  }
  for (const [resolution, ids] of byResolution) {
    await tx.query(
      'UPDATE google_sync_errors SET resolved_at = now(), resolution = $2 WHERE id = ANY($1::bigint[])',
      [ids, resolution],
    );
  }
  return gone.length;
}

async function recordErrors(tx: Queryable, jobId: number, errors: ErrorRecord[]): Promise<void> {
  for (const e of errors) {
    await tx.query(
      `INSERT INTO google_sync_errors
         (job_id, sheet_name, row_number, column_name, business_key, severity,
          error_code, error_message, raw_value, existing_value, incoming_value)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)`,
      [
        jobId, e.sheet, e.row, e.column, e.businessKey, e.severity, e.code, e.message,
        e.rawValue ?? null,
        e.existing === undefined ? null : JSON.stringify(e.existing),
        e.incoming === undefined ? null : JSON.stringify(e.incoming),
      ],
    );
  }
}

/* ── Per-entity sync ────────────────────────────────────────────────────────── */

type LookupIndex = Map<string, number>;

export async function loadLookupIndex(tx: Queryable): Promise<LookupIndex> {
  const rows = await txQuery<{ id: number; category: string; code: string; name: string }>(
    tx, 'SELECT id, category, code, name FROM lookups WHERE deleted_at IS NULL',
  );
  const idx: LookupIndex = new Map();
  for (const r of rows) {
    idx.set(`${r.category}:${r.name.toLowerCase().trim()}`, Number(r.id));
    idx.set(`${r.category}:${r.code.toLowerCase().trim()}`, Number(r.id));
  }
  return idx;
}

/**
 * Refills the run's lookup index in place after a row's savepoint was rolled back: a
 * value the failed row created no longer exists, and a later row must not be given its id.
 */
async function reloadLookupIndex(tx: Queryable, idx: LookupIndex): Promise<void> {
  const fresh = await loadLookupIndex(tx);
  idx.clear();
  for (const [key, id] of fresh) idx.set(key, id);
}

/** The code a sheet value is stored under — one definition, so "is it already here?" and "create it" agree. */
function lookupCodeOf(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 40) || 'VALUE';
}

/**
 * Ensures a lookup value exists, creating it if the sheet introduces a new one.
 *
 * This is deliberate: the sheets ARE the migration source for PO Type, Indent Type
 * and Cost Centre (SRS §9), so an unseen value is new master data, not an error.
 * Auto-created rows are tagged so an administrator can review what sync introduced.
 */
export async function ensureLookup(
  tx: Queryable, idx: LookupIndex, category: string, value: string,
  opts: { inactive?: boolean } = {},
): Promise<number | null> {
  const clean = value.trim();
  if (!clean) return null;
  // p4-itype: a sheet error ("#N/A ...", "#REF!") or a "Loading..." placeholder is never a master
  // value. Treated like a blank cell, so every caller keeps the record's existing value.
  if (unavailableCellKind(clean) !== null) return null;

  const hit = idx.get(`${category}:${clean.toLowerCase()}`);
  if (hit !== undefined) return hit;

  const code = lookupCodeOf(clean);
  const created = await txQueryOne<{ id: number }>(
    tx,
    `INSERT INTO lookups (category, code, name, extra, is_active)
     VALUES ($1,$2,$3,'{"seed":"google-sync"}'::jsonb,$4)
     ON CONFLICT (category, upper(code)) WHERE deleted_at IS NULL DO NOTHING
     RETURNING id`,
    [category, code, clean, opts.inactive !== true],
  );
  if (created) {
    idx.set(`${category}:${clean.toLowerCase()}`, Number(created.id));
    idx.set(`${category}:${code.toLowerCase()}`, Number(created.id));
    return Number(created.id);
  }
  // Lost the race, or the code collided with a different name — read it back.
  const existing = await txQueryOne<{ id: number }>(
    tx, 'SELECT id FROM lookups WHERE category = $1 AND upper(code) = upper($2) AND deleted_at IS NULL',
    [category, code],
  );
  if (existing) {
    idx.set(`${category}:${clean.toLowerCase()}`, Number(existing.id));
    return Number(existing.id);
  }
  return null;
}

interface RowContext {
  tx: Queryable;
  jobId: number;
  sheet: string;
  rowNumber: number;
  values: Record<string, string>;
  lookups: LookupIndex;
  errors: ErrorRecord[];
  outcome: SheetOutcome;
  /** Business keys already handled in THIS sheet, so a repeated row is applied once. */
  seenKeys: Set<string>;
  /** Lookup ids the combined type tab listed, per category (see reconcileDocumentTypes). */
  typeIds: Map<string, Set<number>>;
  /** Per document line key (document no + item): see matchSheetLine. */
  tally: Map<string, { newThisRun: boolean; seen: Map<string, number> }>;
  /**
   * Every row of THIS sheet per document number (code + description): see replacedLines.
   * On the GRN tab keyed by the upper-case GRN number: see grnNumberReused.
   */
  docRows: Map<string, Array<{ code: string; desc: string; qty?: number | null; indentType?: string }>>;
  /** replacedLines' answer per document, worked out once per run. */
  replaced: Map<string, Array<{ id: number; item_code: string; qty: string }>>;
  /** GRN and Requisition tabs: the quantity per document number + item code, summed over the sheet's rows. */
  sheetTotals: Map<string, number>;
  /** GRN tab: grnNumberReused's answer per upper-case GRN number, worked out once per run. */
  reusedGrns: Map<string, ReusedGrn | null>;
  /** Undoes this row's changes to the run's tallies when its savepoint is rolled back (runSyncLocked). */
  undo: Array<() => void>;
  /**
   * p3-items: the mapped fields whose column the tab has. A field outside it reads '' like a
   * blank cell; the Item Master row keeps the ERP's value for it instead of blanking it.
   */
  present?: ReadonlySet<string>;
  /** Item Master tab: this run's reading of column L (domain/item-master-indent-types.ts). */
  columnL?: ColumnLRun;
  /** Pre-indexed sheet row signatures per `<docNo>|<ITEM_CODE>` for 1-to-1 sheet-owned updates. */
  docItemSigs: Map<string, string[]>;
  /** Line IDs updated in-place during this run so a multi-row change never updates the same DB row twice. */
  updatedLineIds: Set<number>;
  /** p7, Purchase Order tab: every row per `<PO no>|<ITEM CODE>` (see poGroupPlan). */
  poGroups?: Map<string, PoSheetRow[]>;
  /**
   * p8, Indent / PO / GRN tabs: the FY of this row's document (its date, fy-rules.ts
   * planFinancialYears). Every per-document map above is keyed '<FY>|<number>' (fyKey) and every
   * header lookup is by number AND financial_year. Undefined on the other tabs.
   */
  fy?: string | null;
  /** p8: the header date of this row's (FY, number) document: the earliest row date of its bucket. */
  docDate?: string | null;
  /** p8: per (kind, bucket) answers of fyGuard / tombstoneOf, worked out once per run. */
  fyChecks?: Map<string, FyBlock | null>;
  /** Lazy per-run cache of company GSTIN for PO tax_type resolution. */
  companyGstCache?: { gstNo: string | null };
}

/** p8: why a sheet document of (FY, number) is not created (fyGuard, tombstoneOf). */
interface FyBlock { code: string; severity: 'CONFLICT' | 'WARNING'; message: string; existing?: unknown }

/** p8: the bucket key of a document number on this row's tab ('<FY>|<no>'), or the number on a tab without FY. */
const dk = (ctx: Pick<RowContext, 'fy'>, no: string): string => (ctx.fy === undefined ? no : fyKey(ctx.fy, no));

/** p7: one Purchase Order tab row of a PO + item (the FMS writes one row per indent line). */
interface PoSheetRow {
  row: number;
  qty: number;
  rate: number | null;
  discountPct?: number;
  uom?: string;
  gstPct?: number | null;
  indentType?: string;
  poType?: string;
  indentNo: string;
  indentQty: string | null;
}

/** Parses sheet Rate/pc, falling back to Final Rate/pc (inverted by Discount % if any) when Rate/pc is blank. */
export function resolveSheetRate(
  rateRaw: string | undefined,
  finalRateRaw: string | undefined,
  discountPctRaw: string | undefined,
): { rate: number | null; discountPct: number } {
  const rate = parseNumericInput(rateRaw);
  const disc = Number(parseNumericInput(discountPctRaw) ?? 0);
  const discountPct = Number.isFinite(disc) && disc >= 0 && disc <= 100 ? Number(disc.toFixed(4)) : 0;
  if (rate !== null) return { rate: Number(rate), discountPct };
  const finalRate = parseNumericInput(finalRateRaw);
  if (finalRate === null) return { rate: null, discountPct };
  let derived = Number(finalRate);
  if (discountPct > 0 && discountPct < 100) {
    derived = Number((derived / (1 - discountPct / 100)).toFixed(4));
  }
  return { rate: derived, discountPct };
}

/** Parses PO GST % from GST column first, then CGST + SGST columns when present. */
export function resolveSheetGstPct(
  gstRaw: string | undefined,
  cgstRaw: string | undefined,
  sgstRaw: string | undefined,
): number | null {
  const direct = parseGstPercent(gstRaw ?? '');
  if (!direct.invalid && direct.value !== null) return direct.value;
  const c = parseNumericInput(cgstRaw);
  const s = parseNumericInput(sgstRaw);
  if (c === null && s === null) return null;
  const rawHasPct = (cgstRaw ?? '').includes('%') || (sgstRaw ?? '').includes('%');
  let sum = Number(c ?? 0) + Number(s ?? 0);
  if (!rawHasPct && sum > 0 && sum < 1) sum *= 100;
  if (!Number.isFinite(sum) || sum < 0 || sum > 100) return null;
  return Number(sum.toFixed(2));
}

/** The one rate the rows state (a blank rate states none); undefined when they state different rates. */
function statedRate(rows: readonly PoSheetRow[]): number | null | undefined {
  const rates = new Set(rows.filter((r) => r.rate !== null).map((r) => Number(r.rate).toFixed(4)));
  if (rates.size > 1) return undefined;
  return rates.size === 1 ? Number([...rates][0]) : null;
}

/** Single agreed value across non-blank PO rows in a group, or null when absent or conflicting. */
function statedGroupValue<T extends string | number>(
  rows: readonly PoSheetRow[],
  pick: (r: PoSheetRow) => T | null | undefined,
  norm: (v: T) => string = (v) => String(v),
): T | null {
  const vals = new Map<string, T>();
  for (const r of rows) {
    const v = pick(r);
    if (v === null || v === undefined || v === '') continue;
    vals.set(norm(v), v);
  }
  return vals.size === 1 ? [...vals.values()][0]! : null;
}

const statedUom = (rows: readonly PoSheetRow[]) =>
  statedGroupValue(rows, (r) => (r.uom && looksLikeUnit(r.uom) ? r.uom.trim() : null), (u) => u.toUpperCase());
const statedGst = (rows: readonly PoSheetRow[]) =>
  statedGroupValue(rows, (r) => r.gstPct ?? null, (g) => g.toFixed(2));
const statedDiscount = (rows: readonly PoSheetRow[]) =>
  statedGroupValue(rows, (r) => (r.discountPct && r.discountPct > 0 ? r.discountPct : null), (d) => d.toFixed(4));
const statedPoType = (rows: readonly PoSheetRow[]) =>
  statedGroupValue(rows, (r) => r.poType?.trim() || null, (s) => s.toUpperCase());
const statedIndentType = (rows: readonly PoSheetRow[]) =>
  statedGroupValue(rows, (r) => r.indentType?.trim() || null, (s) => s.toUpperCase());

async function getCompanyGstNo(ctx: RowContext): Promise<string | null> {
  if (ctx.companyGstCache) return ctx.companyGstCache.gstNo;
  const company = await loadCompanySettings(ctx.tx);
  ctx.companyGstCache = { gstNo: company.gstNo || null };
  return ctx.companyGstCache.gstNo;
}

/** Backfills missing tax_type / state codes and upgrades a fallback 'Standard' PO Type on open sheet POs. */
async function syncSheetPoHeaderMeta(
  ctx: RowContext,
  poId: number,
  supplierId: number | null,
  poTypeName: string | null,
): Promise<boolean> {
  let changed = false;
  const header = await txQueryOne<{
    po_type_id: number | null;
    po_type_name: string | null;
    tax_type: string | null;
    supplier_gst: string | null;
  }>(
    ctx.tx,
    `SELECT h.po_type_id, lt.name AS po_type_name, h.tax_type,
            COALESCE(s.gst_no, '') AS supplier_gst
       FROM purchase_order_headers h
       LEFT JOIN lookups lt ON lt.id = h.po_type_id
       LEFT JOIN suppliers s ON s.id = COALESCE($2::bigint, h.supplier_id)
      WHERE h.id = $1 AND h.created_by IS NULL`,
    [poId, supplierId],
  );
  if (!header) return false;
  if (header.tax_type === null) {
    const companyGst = await getCompanyGstNo(ctx);
    const tax = resolvePoTaxType(header.supplier_gst, companyGst);
    if (tax.taxType) {
      await ctx.tx.query(
        `UPDATE purchase_order_headers
            SET tax_type = $2, supplier_state_code = $3, place_of_supply_state_code = $4, updated_at = now()
          WHERE id = $1 AND tax_type IS NULL`,
        [poId, tax.taxType, tax.supplierStateCode, tax.placeOfSupplyStateCode],
      );
      changed = true;
    }
  }
  const cleanType = poTypeName?.trim();
  if (cleanType && cleanType.toLowerCase() !== 'standard'
    && (!header.po_type_id || (header.po_type_name ?? '').toLowerCase() === 'standard')) {
    const nextPoTypeId = await ensureLookup(ctx.tx, ctx.lookups, 'PO_TYPE', cleanType);
    if (nextPoTypeId && Number(nextPoTypeId) !== Number(header.po_type_id ?? 0)) {
      await ctx.tx.query('UPDATE purchase_order_headers SET po_type_id = $2, updated_at = now() WHERE id = $1', [poId, nextPoTypeId]);
      changed = true;
    }
  }
  return changed;
}

/**
 * Picks the first unreserved, not-yet-updated DB line when every row of `(docNo, itemCode)`
 * pairs 1-to-1 with the sheet (`sheetSigs.length === dbLines.length`). Exact matches reserve
 * their matching DB rows so repeated item codes (e.g. 150 + 300 -> 150 + 250) preserve the
 * untouched row cleanly and never merge separate source lines.
 */
function pickLineToUpdate<T extends { id: number }>(
  sheetSigs: readonly string[],
  dbLines: readonly T[],
  sigOf: (line: T) => string,
  updatedLineIds: ReadonlySet<number>,
): T | null {
  if (dbLines.length === 0 || sheetSigs.length !== dbLines.length) return null;
  const remainingExact = new Map<string, number>();
  for (const s of sheetSigs) remainingExact.set(s, (remainingExact.get(s) ?? 0) + 1);
  const unmatched: T[] = [];
  for (const line of dbLines) {
    const sig = sigOf(line);
    const left = remainingExact.get(sig) ?? 0;
    if (left > 0) {
      remainingExact.set(sig, left - 1);
    } else if (!updatedLineIds.has(line.id)) {
      unmatched.push(line);
    }
  }
  return unmatched[0] ?? null;
}

/**
 * The lines a document held before this run that no row of the sheet describes any
 * more — matched as the row lookup matches them: by the resolved item, the code, or
 * the description. When a document gains a row for an item it does not hold while one
 * of its old lines has lost its row, that row almost certainly REPLACES the line (its
 * item code was edited in the sheet: ZI/RM/0156 ASB-3020 -> ASB3020 on 2026-10-16).
 * Adding it would keep both, so the caller records a conflict instead.
 */
async function replacedLines(
  ctx: RowContext,
  kind: 'indent' | 'po',
  docNo: string,
): Promise<Array<{ id: number; item_code: string; qty: string }>> {
  const cacheKey = `${kind}|${dk(ctx, docNo)}`;
  const cached = ctx.replaced.get(cacheKey);
  if (cached) return cached;
  // Lines made earlier in this same transaction carry created_at = now(); only the
  // lines held before the run count.
  const stored = await txQuery<{ id: number; item_id: number | null; item_code: string; item_description: string; qty: string }>(
    ctx.tx,
    kind === 'indent'
      ? `SELECT l.id, l.item_id, l.item_code, l.item_description, l.indent_qty AS qty
           FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id
          WHERE h.indent_no = $1 AND l.created_at < now() AND ($2::text IS NULL OR h.financial_year = $2)`
      : `SELECT l.id, l.item_id, l.item_code, l.item_description, l.po_qty AS qty
           FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id
          WHERE h.po_no = $1 AND l.created_at < now() AND ($2::text IS NULL OR h.financial_year = $2)`,
    [docNo, ctx.fy ?? null],
  );
  let lost: Array<{ id: number; item_code: string; qty: string }> = [];
  if (stored.length > 0) {
    const rows = ctx.docRows.get(dk(ctx, docNo)) ?? [];
    const codes = new Set(rows.map((r) => r.code.toUpperCase()));
    const texts = new Set(rows.flatMap((r) => [r.desc.toLowerCase(), r.code.toLowerCase()]).filter(Boolean));
    const ids = new Set<number>();
    for (const r of rows) {
      const it = await findItem(ctx.tx, r.code, r.desc || r.code);
      if (it) ids.add(Number(it.id));
    }
    lost = stored
      .filter((l) => !(ids.has(Number(l.item_id)) || codes.has(l.item_code.toUpperCase()) || texts.has(l.item_description.toLowerCase())))
      .map((l) => ({ id: Number(l.id), item_code: l.item_code, qty: l.qty }));
  }
  ctx.replaced.set(cacheKey, lost);
  return lost;
}

/**
 * Decides what one sheet row means for the stored lines of the same document and item:
 *
 *  - The ERP already held line(s) for this document and item when the run began: the
 *    row is PRESENT when any stored line carries its values, otherwise CHANGED (a
 *    conflict to review — the ERP value is kept). Nothing is ever added to such a
 *    document, exactly as before: a sheet that lists one item twice must not raise
 *    the quantity of an order the ERP already holds.
 *  - The document/item is new to the ERP in this run: its rows are imported one-for-one
 *    (an indent may list one item twice, e.g. ZI/RM/0005 at 150 and 300 Kg), and a
 *    later run finds every one of them PRESENT.
 */
function matchSheetLine(
  ctx: RowContext,
  key: string,
  signature: string,
  stored: string[],
): 'PRESENT' | 'NEW' | 'CHANGED' {
  const prior = ctx.tally.get(key);
  const state = prior ?? { newThisRun: stored.length === 0, seen: new Map<string, number>() };
  ctx.tally.set(key, state);
  const seenBefore = state.seen.get(signature);
  // A row that fails is rolled back, so it must not count as seen for the rows after it.
  ctx.undo.push(() => {
    if (!prior) ctx.tally.delete(key);
    else if (seenBefore === undefined) state.seen.delete(signature);
    else state.seen.set(signature, seenBefore);
  });
  const seenSame = (seenBefore ?? 0) + 1;
  state.seen.set(signature, seenSame);
  // p11 (owner addendum, 2026-12-04): counted, not just "some line has these values". The sheet
  // listing an item twice at 20 + 20 while the ERP holds 18 + 20 matched BOTH rows to the one 20 line,
  // so the 18-vs-20 difference was never reported again and its issue closed itself (ZI/AI/01125 ST0101).
  if (!state.newThisRun) return stored.filter((s) => s === signature).length >= seenSame ? 'PRESENT' : 'CHANGED';
  const seenAll = [...state.seen.values()].reduce((a, b) => a + b, 0);
  if (stored.filter((s) => s === signature).length >= seenSame) return 'PRESENT';
  return stored.length < seenAll ? 'NEW' : 'CHANGED';
}

/**
 * The combined `Indent / PO / GRN Type` tab: ONE tab, three columns, each the
 * option list of its own form field. It is not three tabs and the columns are
 * not interchangeable — each is read into its own lookup category.
 *
 * p4-itype (owner, 2026-12-01): its "Indent Type" column is NOT read any more. That column
 * repeats the GRN names ("RAW MATERIAL GOODS RECEIPT NOTE" ...), and reading it made those the
 * Indent Type dropdown and switched off every real Indent Type on each run. Indent Types come
 * only from the Item Master tab's "Indent Type" column (domain/item-master-indent-types.ts).
 * Its "PO Type" column is not read either (owner, 2026-12-01 evening): a PO's type is its
 * indents' Indent Type, and the PO_TYPE master is retired (legacy POs keep theirs).
 */
const DOCUMENT_TYPE_COLUMNS = [
  { field: 'grn_type', category: 'GRN_TYPE', label: 'GRN Type' },
] as const;

async function syncDocumentTypeRow(ctx: RowContext): Promise<void> {
  let present = 0;
  let created = 0;

  for (const { field, category, label } of DOCUMENT_TYPE_COLUMNS) {
    const name = (ctx.values[field] ?? '').trim();
    if (!name) continue;
    present += 1;

    const before = ctx.lookups.get(`${category}:${name.toLowerCase()}`)
      ?? ctx.lookups.get(`${category}:${lookupCodeOf(name).toLowerCase()}`);
    const id = await ensureLookup(ctx.tx, ctx.lookups, category, name);
    if (id === null) {
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: label, businessKey: name,
        severity: 'ERROR', code: 'LOOKUP_CREATE_FAILED',
        message: `Could not create the ${label} value "${name}".`,
      });
      continue;
    }
    const ids = ctx.typeIds.get(category) ?? new Set<number>();
    ids.add(id);
    ctx.typeIds.set(category, ids);
    if (before === undefined) created += 1;
  }

  if (present === 0) { ctx.outcome.skipped += 1; return; }
  if (created > 0) ctx.outcome.inserted += 1; else ctx.outcome.skipped += 1;
}

/**
 * Makes each type dropdown offer exactly what its sheet column lists.
 *
 * A value the tab lists is (re)activated. A value the tab does NOT list is
 * switched off — never deleted, so every document that already carries it
 * still shows its type — but only when that value came from a seed or an
 * earlier sync. A type an administrator added through Supporting Masters is
 * left alone. A column that came back empty changes nothing: an unreadable or
 * blank column must never be able to empty a dropdown.
 */
async function reconcileDocumentTypes(ctx: Pick<RowContext, 'tx' | 'typeIds' | 'outcome'>): Promise<void> {
  const notes: string[] = [];
  for (const { category, label } of DOCUMENT_TYPE_COLUMNS) {
    const ids = [...(ctx.typeIds.get(category) ?? [])];
    if (ids.length === 0) continue;

    const on = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE lookups SET is_active = TRUE, updated_at = now()
        WHERE id = ANY($1) AND is_active = FALSE AND deleted_at IS NULL
        RETURNING id`,
      [ids],
    );
    const off = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE lookups SET is_active = FALSE, updated_at = now()
        WHERE category = $1 AND deleted_at IS NULL AND is_active = TRUE
          AND id <> ALL($2::bigint[])
          AND COALESCE(extra->>'seed', '') IN ('demo', 'google-sync')
        RETURNING id`,
      [category, ids],
    );
    ctx.outcome.updated += on.length + off.length;
    notes.push(`${label}: ${ids.length} listed${off.length > 0 ? `, ${off.length} old value(s) switched off` : ''}`);
  }
  if (notes.length > 0) ctx.outcome.message = notes.join('; ') + '.';
}

/** Simple lookup-category masters: PO Type, Indent Type, Cost Centre. */
async function syncLookupSheet(ctx: RowContext, category: string): Promise<void> {
  const name = (ctx.values.name ?? '').trim();
  if (!name) { ctx.outcome.skipped += 1; return; }

  // "Already here" means found by name OR by the code that name produces. Two
  // sheet spellings of one value ("Sheet Metal Cost Centre" / "sheet metal  cost
  // centre") share a code, so the second is not found by name and was reported
  // as "1 created" on every run although nothing was ever inserted.
  const before = ctx.lookups.get(`${category}:${name.toLowerCase()}`)
    ?? ctx.lookups.get(`${category}:${lookupCodeOf(name).toLowerCase()}`);
  const id = await ensureLookup(ctx.tx, ctx.lookups, category, name);
  if (id === null) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'name', businessKey: name,
      severity: 'ERROR', code: 'LOOKUP_CREATE_FAILED',
      message: `Could not create the ${category.replace(/_/g, ' ').toLowerCase()} value "${name}".`,
    });
    return;
  }

  // Set B optionally supplies an explicit code and an Is Active flag for these
  // masters (Cost Centre / Indent Type / PO Type). Applied on top of whatever
  // ensureLookup() just resolved/created — never overwrites `name` itself,
  // which stays the sheet's own row identity.
  const explicitCode = (ctx.values.code ?? '').trim();
  const activeRaw = (ctx.values.is_active ?? '').trim();
  if (explicitCode || activeRaw) {
    const isActive = activeRaw ? isTruthyFlag(activeRaw) : null;
    await ctx.tx.query(
      `UPDATE lookups
          SET code = CASE WHEN $2 <> '' THEN $2 ELSE code END,
              is_active = COALESCE($3, is_active),
              updated_at = now()
        WHERE id = $1
          AND (code, is_active) IS DISTINCT FROM
              (CASE WHEN $2::text <> '' THEN $2::text ELSE code END,
               COALESCE($3::boolean, is_active))`,
      [id, explicitCode, isActive],
    );
  }

  if (before === undefined) ctx.outcome.inserted += 1;
  else ctx.outcome.skipped += 1;
}

/**
 * Machine-Machine sheet -> MACHINE lookups, cascading from DEPARTMENT
 * (migration 015 / lookup.routes.ts's PARENT_OF['MACHINE'] = 'DEPARTMENT').
 *
 * Unlike PO Type / Indent Type / Cost Centre, the parent Department is NOT
 * auto-created here — a machine sheet is not the migration source for the
 * Department master, and silently inventing a department from a typo would
 * misfile real equipment. An unresolvable Department is rejected with a
 * clear, row-specific error instead.
 */
async function syncMachineSheet(ctx: RowContext): Promise<void> {
  const machineNo = (ctx.values.machine_no ?? '').trim();
  const departmentName = (ctx.values.department ?? '').trim();
  if (!machineNo) { ctx.outcome.skipped += 1; return; }
  if (!departmentName) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Department', businessKey: machineNo,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `Machine ${machineNo} has no Department in the sheet.`,
    });
    return;
  }

  const departmentId = ctx.lookups.get(`DEPARTMENT:${departmentName.toLowerCase()}`);
  if (departmentId === undefined) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Department', businessKey: machineNo,
      severity: 'ERROR', code: 'DEPARTMENT_NOT_FOUND',
      message: `Machine ${machineNo}: department "${departmentName}" does not exist in the ERP. Create it in Supporting Masters first — a machine sheet does not create departments.`,
      incoming: { machineNo, departmentName },
    });
    return;
  }

  const before = ctx.lookups.get(`MACHINE:${machineNo.toLowerCase()}`);
  const code = machineNo.toUpperCase().replace(/[^A-Z0-9-]+/g, '_').slice(0, 40) || 'MACHINE';

  // A machine that is already here and unchanged costs nothing. The upsert
  // below rewrote every row on every run (`updated_at = now()` made each one a
  // real UPDATE), so an idle system reported 167 machines "updated" every 15
  // minutes and queued the same number of replica changes each time.
  if (before !== undefined) {
    const changed = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE lookups SET name = $2, parent_id = $3, updated_at = now()
        WHERE id = $1 AND (name, parent_id) IS DISTINCT FROM ($2::text, $3::bigint)
        RETURNING id`,
      [before, machineNo, departmentId],
    );
    if (changed.length > 0) ctx.outcome.updated += 1; else ctx.outcome.skipped += 1;
    return;
  }

  const upserted = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO lookups (category, code, name, parent_id, extra)
     VALUES ('MACHINE',$1,$2,$3,'{"seed":"google-sync"}'::jsonb)
     ON CONFLICT (category, upper(code)) WHERE deleted_at IS NULL
       DO UPDATE SET name = EXCLUDED.name, parent_id = EXCLUDED.parent_id, updated_at = now()
     RETURNING id`,
    [code, machineNo, departmentId],
  );
  if (!upserted) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Machine No', businessKey: machineNo,
      severity: 'ERROR', code: 'LOOKUP_CREATE_FAILED',
      message: `Could not create or update machine "${machineNo}".`,
    });
    return;
  }
  ctx.lookups.set(`MACHINE:${machineNo.toLowerCase()}`, Number(upserted.id));
  ctx.lookups.set(`MACHINE:${code.toLowerCase()}`, Number(upserted.id));

  ctx.outcome.inserted += 1;
}

/** Parses a sheet "Is Active"-style flag. Blank stays unspecified (returns null upstream). */
function isTruthyFlag(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === 'yes' || v === 'y' || v === '1' || v === 'active';
}

async function syncSupplierRow(ctx: RowContext): Promise<void> {
  const name = (ctx.values.supplier_name ?? '').trim();
  if (!name) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Supplier Name', businessKey: null,
      severity: 'ERROR', code: 'REQUIRED', message: 'Supplier Name is required.',
    });
    return;
  }

  // Set B supplies Supplier Code as the sheet's own key. When present it takes
  // priority for matching (two suppliers can share a name); if absent or not yet
  // assigned to an existing record, match by normalised name (supplier_name_key)
  // prioritising VERIFIED -> SYNC_UNMATCHED -> MERGED aliases so legitimate
  // records are never duplicated or left unverified.
  const sheetCode = (ctx.values.supplier_code ?? '').trim();
  const nameKey = normalizeSupplierName(name);
  type SupplierSyncMatch = {
    id: number;
    supplier_code: string;
    supplier_name: string;
    origin: string;
    verification_status: 'VERIFIED' | 'UNVERIFIED' | 'MERGED';
    is_active: boolean;
    merged_into_supplier_id: number | null;
  };
  const SUPPLIER_MATCH_COLS =
    'id, supplier_code, supplier_name, origin, verification_status, is_active, merged_into_supplier_id';
  const HOLDER_SUFFIX_RE = String.raw` \[UNV-[0-9]+\]$`;

  let matched = sheetCode
    ? await txQueryOne<SupplierSyncMatch>(
        ctx.tx,
        `SELECT ${SUPPLIER_MATCH_COLS} FROM suppliers WHERE upper(supplier_code) = upper($1) AND deleted_at IS NULL`,
        [sheetCode],
      )
    : null;

  if (!matched && nameKey) {
    matched = await txQueryOne<SupplierSyncMatch>(
      ctx.tx,
      `SELECT ${SUPPLIER_MATCH_COLS}
         FROM suppliers
        WHERE deleted_at IS NULL
          AND (
            supplier_name_key(supplier_name) = $1
            OR (origin = 'SYNC_UNMATCHED' AND verification_status = 'UNVERIFIED'
                AND supplier_name_key(regexp_replace(supplier_name, $3, '')) = $1)
          )
        ORDER BY
          (verification_status = 'VERIFIED' AND is_active = TRUE) DESC,
          (verification_status = 'VERIFIED') DESC,
          (origin = 'SYNC_UNMATCHED' AND verification_status = 'UNVERIFIED') DESC,
          (lower(btrim(supplier_name)) = lower(btrim($2))) DESC,
          id ASC
        LIMIT 1`,
      [nameKey, name, HOLDER_SUFFIX_RE],
    );
  }

  let matchedViaMerged = false;
  if (matched?.verification_status === 'MERGED') {
    let cur: SupplierSyncMatch | null = matched;
    let resolved: SupplierSyncMatch | null = null;
    for (let hop = 0; cur && hop < 5; hop += 1) {
      if (cur.verification_status === 'VERIFIED') {
        resolved = cur;
        break;
      }
      if (cur.verification_status !== 'MERGED' || cur.merged_into_supplier_id == null) break;
      cur = await txQueryOne<SupplierSyncMatch>(
        ctx.tx,
        `SELECT ${SUPPLIER_MATCH_COLS} FROM suppliers WHERE id = $1 AND deleted_at IS NULL`,
        [cur.merged_into_supplier_id],
      );
    }
    if (!resolved) {
      ctx.outcome.skipped += 1;
      return;
    }
    matched = resolved;
    matchedViaMerged = true;
  }

  const existing = matched ? { id: Number(matched.id), supplier_code: matched.supplier_code } : null;

  if (!existing && (await isRenamedAway(ctx, 'Supplier Master', sheetCode) || await isRenamedAway(ctx, 'Supplier Master', name))) {
    ctx.outcome.skipped += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Supplier Name', businessKey: sheetCode || name,
      severity: 'WARNING', code: 'ERP_CHANGE_NOT_YET_IN_SHEET',
      message: `Supplier ${sheetCode || name} was just renamed in the ERP and that change is still being written to this tab; ` +
        'the row was not imported (it would have created a duplicate supplier). The next run reads it again.',
    });
    return;
  }
  if (existing && await hasPendingWriteback(ctx, 'Supplier Master', Number(existing.id))) {
    ctx.outcome.skipped += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Supplier Name', businessKey: sheetCode || name,
      severity: 'WARNING', code: 'ERP_CHANGE_NOT_YET_IN_SHEET',
      message: `Supplier ${sheetCode || name} was changed in the ERP and that change is still being written to this tab; ` +
        'the row was not read this time so the newer ERP value is kept. The next run reads it again.',
    });
    return;
  }

  const activeRaw = (ctx.values.is_active ?? '').trim();
  // A currency is a three-letter code. Anything else in that cell is not one.
  const currencyRaw = (ctx.values.currency_code ?? '').trim().toUpperCase();
  const fields = {
    address: ctx.values.address ?? '',
    state: ctx.values.state ?? '',
    city: ctx.values.city ?? '',
    country: ctx.values.country ?? '',
    mobile_no: ctx.values.mobile_no ?? '',
    email: ctx.values.email ?? '',
    gst_no: (ctx.values.gst_no ?? '').toUpperCase(),
    payment_terms: ctx.values.payment_terms ?? '',
    currency_code: /^[A-Z]{3}$/.test(currencyRaw) ? currencyRaw : '',
    contact_person: ctx.values.contact_person ?? '',
    pin_code: ctx.values.pin_code ?? '',
    is_active: activeRaw ? isTruthyFlag(activeRaw) : null,
  };

  if (existing && matched) {
    // Only an unmatched sync holder (SYNC_UNMATCHED) that now appears in the official
    // Supplier Master tab may be promoted to VERIFIED / MASTER here; placeholders
    // (SYNC_BLANK / IMPORT_PLACEHOLDER) never auto-verify.
    const shouldPromote =
      matched.origin === 'SYNC_UNMATCHED' && matched.verification_status === 'UNVERIFIED';

    // Guard against uq_suppliers_name before updating supplier_name (e.g. via MERGED alias
    // or when another non-deleted row holds the stripped name).
    let targetName = matchedViaMerged ? matched.supplier_name : name;
    if (!matchedViaMerged && targetName.toLowerCase() !== matched.supplier_name.toLowerCase()) {
      const nameTaken = await txQueryOne<{ id: number }>(
        ctx.tx,
        'SELECT id FROM suppliers WHERE lower(supplier_name) = lower($1) AND id <> $2 AND deleted_at IS NULL LIMIT 1',
        [targetName, existing.id],
      );
      if (nameTaken) targetName = matched.supplier_name;
    }

    let targetCode = matched.supplier_code;
    if (shouldPromote && sheetCode && sheetCode.toUpperCase() !== matched.supplier_code.toUpperCase()) {
      const codeTaken = await txQueryOne<{ id: number }>(
        ctx.tx,
        'SELECT id FROM suppliers WHERE upper(supplier_code) = upper($1) AND id <> $2 AND deleted_at IS NULL LIMIT 1',
        [sheetCode, existing.id],
      );
      if (!codeTaken) targetCode = sheetCode;
    }

    const nextOrigin = shouldPromote ? 'MASTER' : matched.origin;
    const nextVerification = shouldPromote ? 'VERIFIED' : matched.verification_status;

    const changed = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE suppliers
          SET supplier_name = $2,
              supplier_code = $3,
              origin = $4,
              verification_status = $5,
              verified_at = CASE WHEN $6 THEN COALESCE(verified_at, now()) ELSE verified_at END,
              address = COALESCE(NULLIF($7, ''), address), state = COALESCE(NULLIF($8, ''), state),
              city = COALESCE(NULLIF($9, ''), city), country = COALESCE(NULLIF($10, ''), country),
              mobile_no = COALESCE(NULLIF($11, ''), mobile_no), email = COALESCE(NULLIF($12, ''), email),
              gst_no = COALESCE(NULLIF($13, ''), gst_no),
              payment_terms = COALESCE(NULLIF($14, ''), payment_terms),
              currency_code = COALESCE(NULLIF($15, ''), currency_code),
              contact_person = COALESCE(NULLIF($16, ''), contact_person),
              pin_code = COALESCE(NULLIF($17, ''), pin_code), is_active = COALESCE($18, is_active),
              updated_at = now()
        WHERE id = $1
          AND (supplier_name, supplier_code, origin, verification_status, address, state, city, country,
               mobile_no, email, gst_no, payment_terms, currency_code, contact_person, pin_code, is_active)
              IS DISTINCT FROM
              ($2::text, $3::text, $4::text, $5::text,
               COALESCE(NULLIF($7::text, ''), address), COALESCE(NULLIF($8::text, ''), state),
               COALESCE(NULLIF($9::text, ''), city), COALESCE(NULLIF($10::text, ''), country),
               COALESCE(NULLIF($11::text, ''), mobile_no), COALESCE(NULLIF($12::text, ''), email),
               COALESCE(NULLIF($13::text, ''), gst_no), COALESCE(NULLIF($14::text, ''), payment_terms),
               COALESCE(NULLIF($15::text, ''), currency_code), COALESCE(NULLIF($16::text, ''), contact_person),
               COALESCE(NULLIF($17::text, ''), pin_code), COALESCE($18::boolean, is_active))
        RETURNING id`,
      [existing.id, targetName, targetCode, nextOrigin, nextVerification, shouldPromote,
       fields.address, fields.state, fields.city, fields.country,
       fields.mobile_no, fields.email, fields.gst_no, fields.payment_terms, fields.currency_code,
       fields.contact_person, fields.pin_code, fields.is_active],
    );

    if (shouldPromote) {
      await ctx.tx.query(
        `UPDATE supplier_mapping_exceptions
            SET status = 'CONFIRMED_NEW',
                resolved_supplier_id = $1,
                resolved_at = COALESCE(resolved_at, now()),
                resolution_note = 'Verified automatically by Supplier Master Google Sheet sync',
                updated_at = now()
          WHERE original_supplier_id = $1 AND status = 'OPEN'`,
        [existing.id],
      );
      await auditIn(ctx.tx, {
        actor: SYSTEM_ACTOR, action: 'SUPPLIER_CONFIRM_NEW', entity: 'supplier', entityId: existing.id,
        entityLabel: `${targetCode} ${targetName}`, source: 'GOOGLE_SYNC',
        before: { supplierCode: matched.supplier_code, origin: matched.origin, verificationStatus: matched.verification_status },
        after: { supplierCode: targetCode, origin: 'MASTER', verificationStatus: 'VERIFIED' },
        message: `Promoted ${targetName} (${targetCode}) from SYNC_UNMATCHED to verified Supplier Master via Google Sheet sync`,
      });
    }

    if (changed.length > 0) ctx.outcome.updated += 1; else ctx.outcome.skipped += 1;
    return;
  }

  let code = sheetCode;
  if (!code) {
    const codeRow = await txQueryOne<{ max_num: string | null }>(
      ctx.tx,
      `SELECT MAX(CAST(substring(supplier_code FROM 'SUP-([0-9]+)$') AS INTEGER)) AS max_num
         FROM suppliers WHERE supplier_code ~ '^SUP-[0-9]+$'`,
    );
    code = `SUP-${String(Number(codeRow?.max_num ?? 0) + 1).padStart(4, '0')}`;
  }

  await ctx.tx.query(
    `INSERT INTO suppliers (supplier_code, supplier_name, address, state, city, country,
                            mobile_no, email, gst_no, payment_terms, currency_code,
                            contact_person, pin_code, is_active, origin, verification_status, verified_at, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'MASTER','VERIFIED',now(),'Imported from Google Sheets')`,
    [code, name, fields.address, fields.state, fields.city, fields.country || 'India',
     fields.mobile_no, fields.email, fields.gst_no, fields.payment_terms, fields.currency_code || 'INR',
     fields.contact_person, fields.pin_code, fields.is_active ?? true],
  );
  ctx.outcome.inserted += 1;
}

/**
 * A unit of measure is a short word ("NOS", "KG", "Sq.Mtr"). The live sheet's
 * Unit column also holds cells Google has re-rendered as dates or bare numbers
 * ("31-12-99", "12"); those are slips in the sheet, not units, and must not be
 * turned into unit master records.
 */
export function looksLikeUnit(value: string): boolean {
  return /^[A-Za-z][A-Za-z .\/-]{0,14}$/.test(value.trim());
}

/**
 * p4-writeback: the business-sheet import's own changes are not written back to the sheet (it already
 * holds them). Migration 073's triggers skip a transaction that set this (SET LOCAL: it ends with it).
 */
async function markBusinessImport(tx: Queryable): Promise<void> {
  await tx.query("SELECT set_config('zolex.business_import', 'on', true)");
  // Pending ERP changes are re-read in every batch: an ERP edit committed between two batches counts.
  pendingWritebackCache.clear();
}

/**
 * p4-writeback: ERP records with a change still on its way to the sheet (an open write-back). The
 * import leaves them alone until it has been written: the sheet still shows the older value, and
 * reading it now would undo the ERP change (owner rule: never overwrite a newer ERP value with a
 * stale sheet value). Read once per tab and run.
 */
interface PendingWriteback { ids: Set<string>; oldKeys: Set<string> }
const pendingWritebackCache = new Map<string, PendingWriteback>();
/**
 * Only while the tab's write-back is really on (its switch and the tab's Live Sync): with write-back
 * OFF the sheet stays the master of these fields and the import takes its values as before. An entry
 * that has used up its automatic attempts (or failed for good) no longer holds the record back.
 */
async function pendingWriteback(ctx: RowContext, tab: string): Promise<PendingWriteback> {
  let p = pendingWritebackCache.get(tab);
  if (!p) {
    const rows = await txQuery<{ record_key: string; old_key: string | null; old_name: string | null }>(
      ctx.tx,
      `SELECT q.record_key,
              upper(btrim(COALESCE(q.old_values->>'item_code', q.old_values->>'supplier_code', ''))) AS old_key,
              upper(btrim(COALESCE(q.old_values->>'supplier_name', ''))) AS old_name
         FROM sheet_writeback_queue q
         JOIN google_sheet_mappings m ON m.sheet_name = q.tab AND m.writeback_enabled AND m.is_enabled
        WHERE q.tab = $1
          AND (q.status IN ('PENDING', 'SYNCING') OR (q.status = 'FAILED' AND q.attempts < 8))`,
      [tab],
    );
    p = {
      ids: new Set(rows.map((r) => r.record_key)),
      oldKeys: new Set(rows.flatMap((r) => [r.old_key, r.old_name]).filter((k): k is string => Boolean(k))),
    };
    pendingWritebackCache.set(tab, p);
  }
  return p;
}
async function hasPendingWriteback(ctx: RowContext, tab: string, recordKey: number): Promise<boolean> {
  return (await pendingWriteback(ctx, tab)).ids.has(String(recordKey));
}
/** A key (item code / supplier code or name) an ERP user just renamed away from, not yet written. */
async function isRenamedAway(ctx: RowContext, tab: string, key: string): Promise<boolean> {
  if (!key.trim()) return false;
  return (await pendingWriteback(ctx, tab)).oldKeys.has(key.trim().toUpperCase());
}

/** typeIds key marking that this tab's run already reported its "still loading" cells. */
const LOADING_REPORTED = '__p4_loading_reported__';

/**
 * The row's values with every sheet error / loading placeholder replaced by '' (see
 * domain/sheet-values.ts). A formula error is reported per row and column (it stays until the
 * sheet is fixed); cells still loading are reported once per run, since they clear by themselves.
 */
function withUnavailableCellsBlanked(ctx: RowContext): RowContext {
  let cleaned: Record<string, string> | null = null;
  const code = (ctx.values.item_code ?? '').trim();
  for (const [field, raw] of Object.entries(ctx.values)) {
    const kind = unavailableCellKind(raw);
    if (kind === null) continue;
    cleaned ??= { ...ctx.values };
    cleaned[field] = '';
    if (kind === 'ERROR') {
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: fieldLabelForSheet(field), businessKey: code || null,
        severity: 'WARNING', code: 'SHEET_CELL_ERROR', rawValue: String(raw).slice(0, 200),
        message: `Item ${code || `in row ${ctx.rowNumber}`}: the ${fieldLabelForSheet(field)} cell shows a sheet error ` +
          `("${String(raw).trim().slice(0, 60)}"), not a value. ` +
          // Column L is authoritative: an error unclassifies a type read from it (owner, 2026-12-01 evening).
          (field === 'indent_type'
            ? 'The item has no Indent Type from Item Master column L until the cell names one (a type set in the ERP by hand is kept) — '
            : `The ERP kept the item's existing ${fieldLabelForSheet(field)} — `) +
          'correct the formula or the value in the sheet.',
      });
    } else if (!ctx.typeIds.has(LOADING_REPORTED)) {
      ctx.typeIds.set(LOADING_REPORTED, new Set([ctx.rowNumber]));
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: fieldLabelForSheet(field), businessKey: code || null,
        severity: 'WARNING', code: 'SHEET_CELL_LOADING', rawValue: String(raw).slice(0, 200),
        message: `The ${fieldLabelForSheet(field)} cells were still loading in Google Sheets ("Loading...") when this run read the tab ` +
          '(an IMPORTRANGE formula still fetching). Every item kept its existing value for those cells; the next run reads them again.',
      });
    }
  }
  return cleaned ? { ...ctx, values: cleaned } : ctx;
}

const SHEET_FIELD_LABELS: Record<string, string> = {
  item_code: 'Item Code', item_name: 'Item Name', item_description: 'Item Description',
  item_specification: 'Item Specification', item_type: 'Item Type', department: 'Department',
  cost_centre: 'Cost Centre', main_group: 'Main Group', sub_main_group: 'Sub Main Group',
  hsn_code: 'HSN Code', indent_type: 'Indent Type', uom: 'Unit', min_stock: 'Min', max_stock: 'Max',
  reorder_level: 'Reorder Level', reorder_qty: 'Reorder Qty', is_active: 'Is Active', standard_rate: 'Rate',
  gst_rate: 'GST %', qc_required: 'QC Required', rack_id: 'Rack ID', lead_time_days: 'Lead Time',
};
const fieldLabelForSheet = (field: string): string => SHEET_FIELD_LABELS[field] ?? field;

/**
 * Item Master column L is where Indent Types come from (owner, 2026-12-01): records what this
 * applied row's cell holds, for the end-of-tab alignment (alignIndentTypesWithColumnL), and the
 * spelling it names its type with (the majority spelling wins). Undone with a failed row.
 */
function noteColumnLCell(rowCtx: RowContext, code: string, indentTypeId: number | null): void {
  const run = rowCtx.columnL;
  if (!run) return;
  const raw = rowCtx.values.indent_type ?? '';
  const key = code.trim().toUpperCase();
  const before = run.cells.get(key);
  run.cells.set(key, columnLKind(raw));
  rowCtx.undo.push(() => { if (before === undefined) run.cells.delete(key); else run.cells.set(key, before); });
  if (indentTypeId === null || columnLKind(raw) !== 'VALID') return;
  const spelling = columnLSpelling(raw);
  const counts = run.spellings.get(indentTypeId) ?? new Map<string, number>();
  run.spellings.set(indentTypeId, counts);
  counts.set(spelling, (counts.get(spelling) ?? 0) + 1);
  rowCtx.undo.push(() => counts.set(spelling, (counts.get(spelling) ?? 1) - 1));
}

export async function syncItemRow(rowCtx: RowContext): Promise<void> {
  // p4-itype: a cell showing a sheet error or a "Loading..." placeholder is read as blank, so the
  // item keeps the value the ERP holds for that field (never replaced by an unavailable one).
  const ctx = withUnavailableCellsBlanked(rowCtx);
  const code = (ctx.values.item_code ?? '').trim();
  // The live Item Master carries BOTH "Item Name" and "Item Description", and
  // 1,196 of its 3,213 rows fill in only the name. Requiring the description
  // column alone rejected every one of them on every run, so those items never
  // reached the ERP. The name is the description when no longer one is given.
  const description = ((ctx.values.item_description ?? '').trim() || (ctx.values.item_name ?? '').trim());

  if (!code || !description) {
    ctx.outcome.rejected += 1;
    // p2-sec: the code is still listed in the tab: the reconcile must not switch it off or remove it.
    if (code) noteUnappliedItemCode(ctx.seenKeys, code);
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber,
      column: !code ? 'Item Code' : 'Item Description', businessKey: code || null,
      severity: 'ERROR', code: 'REQUIRED',
      message: !code ? 'Item Code is required.' : `Item ${code} has no name or description.`,
    });
    return;
  }

  // The same Item Code on two rows used to be applied twice — the second row
  // overwrote the first, and the next run did it again, forever. The first row
  // wins and the repeat is reported once so it can be corrected in the sheet.
  const dedupeKey = code.toUpperCase();
  if (ctx.seenKeys.has(dedupeKey)) {
    ctx.outcome.skipped += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: code,
      severity: 'WARNING', code: 'DUPLICATE_KEY',
      message: `Item Code ${code} appears more than once in the sheet. The first row was used; this row was ignored.`,
    });
    return;
  }
  ctx.seenKeys.add(dedupeKey);

  const L = async (category: string, field: string) =>
    ensureLookup(ctx.tx, ctx.lookups, category, ctx.values[field] ?? '');

  const unitRaw = (ctx.values.uom ?? '').trim();
  const [itemType, department, costCentre, mainGroup, subGroup, indentType, uom] = await Promise.all([
    L('ITEM_TYPE', 'item_type'), L('DEPARTMENT', 'department'), L('COST_CENTRE', 'cost_centre'),
    L('MAIN_GROUP', 'main_group'), L('SUB_MAIN_GROUP', 'sub_main_group'),
    // Column L is authoritative (owner, 2026-12-01 evening): whether its entry is switched on is
    // decided at the end of the tab by alignIndentTypesWithColumnL.
    L('INDENT_TYPE', 'indent_type'),
    looksLikeUnit(unitRaw) ? ensureLookup(ctx.tx, ctx.lookups, 'UOM', unitRaw) : Promise.resolve(null),
  ]);
  if (unitRaw && !looksLikeUnit(unitRaw)) {
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Unit', businessKey: code,
      severity: 'WARNING', code: 'INVALID_UNIT', rawValue: unitRaw,
      message: `Item ${code}: "${unitRaw}" is not a unit of measure. The item's existing unit was kept — correct the Unit cell in the sheet.`,
    });
  }

  const existing = await txQueryOne<{ id: number }>(
    ctx.tx, 'SELECT id FROM items WHERE upper(item_code) = upper($1) AND deleted_at IS NULL', [code],
  );
  if (!existing && await isRenamedAway(ctx, 'Item Master', code)) {
    ctx.outcome.skipped += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: code,
      severity: 'WARNING', code: 'ERP_CHANGE_NOT_YET_IN_SHEET',
      message: `Item code ${code} was just renamed in the ERP and the new code is still being written to this tab; ` +
        'the row was not imported (it would have created a duplicate item). The next run reads it again.',
    });
    return;
  }
  if (existing && await hasPendingWriteback(ctx, 'Item Master', Number(existing.id))) {
    ctx.outcome.skipped += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: code,
      severity: 'WARNING', code: 'ERP_CHANGE_NOT_YET_IN_SHEET',
      message: `Item ${code} was changed in the ERP and that change is still being written to this tab; ` +
        'the row was not read this time so the newer ERP value is kept. The next run reads it again.',
    });
    return;
  }
  // Only rows read in full count: a skipped row (above) never has its type cleared.
  noteColumnLCell(rowCtx, code, indentType);

  // Set B stock-planning fields. Blank cells leave the existing value alone on
  // update (COALESCE) so a partially-filled sheet can't erase what an
  // administrator already set through the UI; on insert a blank is just NULL.
  const minStock = parseNumericInput(ctx.values.min_stock);
  const maxStock = parseNumericInput(ctx.values.max_stock);
  const reorderLevel = parseNumericInput(ctx.values.reorder_level);
  const reorderQty = parseNumericInput(ctx.values.reorder_qty);
  const standardRate = parseNumericInput(ctx.values.standard_rate);
  // p3-items: the live tab's GST column is a percentage cell, read as 0.18 for 18 %. A value
  // that is no GST rate is refused (the item keeps its rate), never imported as it stands.
  const gstCell = (ctx.values.gst_rate ?? '').trim();
  const gst = parseGstPercent(gstCell);
  const gstRate = gst.value === null ? null : String(gst.value);
  if (gst.invalid) {
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'GST %', businessKey: code,
      severity: 'WARNING', code: 'INVALID_GST', rawValue: gstCell,
      message: `Item ${code}: "${gstCell}" is not a GST rate. The item's existing GST rate was kept — correct the GST cell in the sheet.`,
    });
  }
  const activeRaw = (ctx.values.is_active ?? '').trim();
  const isActive = activeRaw ? isTruthyFlag(activeRaw) : null;
  // p3-items: "QC Required" (column M). Yes/No set it; a blank cell keeps the item's setting;
  // any other text is reported and keeps it too (it used to be read as "No", which would
  // switch QC off for an item the ERP has set to QC Required).
  const qcRaw = (ctx.values.qc_required ?? '').trim();
  const qc = parseQcFlag(qcRaw);
  const qcRequired = qc.value;
  if (qc.invalid) {
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'QC Required', businessKey: code,
      severity: 'WARNING', code: 'INVALID_QC_REQUIRED', rawValue: qcRaw,
      message: `Item ${code}: "${qcRaw}" is not Yes or No. The item's QC Required setting was kept — correct the QC Required cell in the sheet.`,
    });
  }
  // p3-items: "Lead Time" (column T, whole days). A blank cell keeps the item's lead time; an
  // invalid one ("2 weeks", "7-10", a fraction) is reported and keeps it too — never guessed.
  const leadRaw = (ctx.values.lead_time_days ?? '').trim();
  const lead = parseLeadTimeDays(leadRaw);
  const leadTimeDays = lead.value;
  if (lead.invalid) {
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Lead Time', businessKey: code,
      severity: 'WARNING', code: 'INVALID_LEAD_TIME', rawValue: leadRaw,
      message: `Item ${code}: "${leadRaw}" is not a lead time in whole days. The item's lead time was kept — enter a whole number of days in the Lead Time cell.`,
    });
  }

  const params = [
    description, itemType, department, costCentre, mainGroup, subGroup,
    indentType, uom, ctx.values.hsn_code ?? '', ctx.values.item_specification ?? '',
    minStock, maxStock, reorderLevel, reorderQty, standardRate, gstRate,
  ];
  // p3-items: the tab's own Item Name and Rack ID. A filled cell is stored as the tab has it;
  // a blank cell (or a tab without the column) never clears the ERP value (owner rule: the
  // sync never overwrites a valid value with a blank one) — NULLIF/COALESCE below.
  const has = (field: string) => !ctx.present || ctx.present.has(field);
  const itemName = has('item_name') ? (ctx.values.item_name ?? '').trim() : '';
  const rackId = has('rack_id') ? (ctx.values.rack_id ?? '').trim() : '';
  const ursRaw = (ctx.values.urs_require ?? '').trim().toUpperCase();
  const ursRequire: boolean | null = !has('urs_require') || ursRaw === ''
    ? null
    : (ursRaw === 'YES' || ursRaw === 'Y' || ursRaw === 'TRUE' || ursRaw === '1'
        ? true
        : (ursRaw === 'NO' || ursRaw === 'N' || ursRaw === 'FALSE' || ursRaw === '0' ? false : null));
  const impRaw = (ctx.values.is_imported ?? '').trim().toUpperCase();
  const isImported: boolean | null = !has('is_imported') || impRaw === ''
    ? null
    : (impRaw === 'YES' || impRaw === 'Y' || impRaw === 'TRUE' || impRaw === '1'
        ? true
        : (impRaw === 'NO' || impRaw === 'N' || impRaw === 'FALSE' || impRaw === '0' ? false : null));
  const importedStatusIn: string | null = isImported === true
    ? 'YES'
    : isImported === false
      ? 'NO'
      : (impRaw === 'VERIFY' || impRaw === 'VERIFICATION_REQUIRED' || impRaw === 'UNKNOWN' ? 'VERIFICATION_REQUIRED' : null);

  const isTradingItem = Boolean(
    /\bTRADING\b/i.test(ctx.values.item_type ?? '') ||
    /\bTRADING\b/i.test(ctx.values.indent_type ?? ''),
  );

  if (existing) {
    const changed = await txQuery<{ id: number; main_group_id: number | null; sub_main_group_id: number | null }>(
      ctx.tx,
      `UPDATE items
          SET item_description = $2,
              item_type_id = COALESCE($3, item_type_id), department_id = COALESCE($4, department_id),
              cost_centre_id = COALESCE($5, cost_centre_id), main_group_id = COALESCE($6, main_group_id),
              sub_main_group_id = COALESCE($7, sub_main_group_id),
              -- p10 (owner, 2026-12-04): an Indent Type a user chose in the Item Master form
              -- (MANUAL) is kept; column L fills every other item. Choosing no type there hands
              -- the item back to column L (source NULL).
              indent_type_id = CASE WHEN indent_type_source = 'MANUAL' THEN indent_type_id ELSE COALESCE($8, indent_type_id) END,
              uom_id = COALESCE($9, uom_id),
              hsn_code = COALESCE(NULLIF($10, ''), hsn_code),
              item_specification = COALESCE(NULLIF($11, ''), item_specification),
              min_stock = COALESCE($12, min_stock), max_stock = COALESCE($13, max_stock),
              reorder_level = COALESCE($14, reorder_level), reorder_qty = COALESCE($15, reorder_qty),
              standard_rate = COALESCE($16, standard_rate), gst_rate = COALESCE($17, gst_rate),
              is_active = COALESCE($18, is_active),
              qc_required = COALESCE($19, qc_required),
              item_name = COALESCE(NULLIF($20::text, ''), item_name), rack_id = COALESCE(NULLIF($21::text, ''), rack_id),
              lead_time_days = COALESCE($22::int, lead_time_days),
              indent_type_source = CASE WHEN indent_type_source = 'MANUAL' THEN indent_type_source
                                        WHEN $8::bigint IS NOT NULL THEN 'SHEET' ELSE indent_type_source END,
              urs_require = CASE WHEN urs_require_source = 'MANUAL' AND $23::boolean IS DISTINCT FROM TRUE THEN urs_require
                                 WHEN $23::boolean IS NULL THEN urs_require ELSE $23::boolean END,
              urs_require_source = CASE WHEN urs_require_source = 'MANUAL' AND $23::boolean IS DISTINCT FROM TRUE THEN urs_require_source
                                        WHEN $23::boolean IS NOT NULL THEN 'SHEET' ELSE urs_require_source END,
              inventory_category = CASE WHEN $24::boolean THEN 'TRADING' ELSE inventory_category END,
              is_imported = CASE WHEN imported_source = 'MANUAL' THEN is_imported
                                 WHEN $25::boolean IS NULL THEN is_imported ELSE $25::boolean END,
              imported_status = CASE WHEN imported_source = 'MANUAL' THEN imported_status
                                     WHEN $26::text IS NULL THEN imported_status ELSE $26::text END,
              imported_source = CASE WHEN imported_source = 'MANUAL' THEN imported_source
                                     WHEN $26::text IS NOT NULL THEN 'SHEET' ELSE imported_source END,
              updated_at = now()
        WHERE id = $1
          AND (item_description, item_type_id, department_id, cost_centre_id, main_group_id,
               sub_main_group_id, indent_type_id, uom_id, hsn_code, item_specification,
               min_stock, max_stock, reorder_level, reorder_qty, standard_rate, gst_rate, is_active, qc_required,
               item_name, rack_id, lead_time_days, indent_type_source, urs_require, urs_require_source, inventory_category,
               is_imported, imported_status, imported_source)
              IS DISTINCT FROM
              ($2::text, COALESCE($3::bigint, item_type_id), COALESCE($4::bigint, department_id),
               COALESCE($5::bigint, cost_centre_id), COALESCE($6::bigint, main_group_id),
               COALESCE($7::bigint, sub_main_group_id),
               CASE WHEN indent_type_source = 'MANUAL' THEN indent_type_id ELSE COALESCE($8::bigint, indent_type_id) END,
               COALESCE($9::bigint, uom_id),
               COALESCE(NULLIF($10::text, ''), hsn_code), COALESCE(NULLIF($11::text, ''), item_specification),
               COALESCE($12::numeric, min_stock), COALESCE($13::numeric, max_stock),
               COALESCE($14::numeric, reorder_level), COALESCE($15::numeric, reorder_qty),
               COALESCE($16::numeric, standard_rate), COALESCE($17::numeric, gst_rate),
               COALESCE($18::boolean, is_active),
               COALESCE($19::boolean, qc_required),
               COALESCE(NULLIF($20::text, ''), item_name), COALESCE(NULLIF($21::text, ''), rack_id),
               COALESCE($22::int, lead_time_days),
               CASE WHEN indent_type_source = 'MANUAL' THEN indent_type_source
                    WHEN $8::bigint IS NOT NULL THEN 'SHEET' ELSE indent_type_source END,
               CASE WHEN urs_require_source = 'MANUAL' AND $23::boolean IS DISTINCT FROM TRUE THEN urs_require
                    WHEN $23::boolean IS NULL THEN urs_require ELSE $23::boolean END,
               CASE WHEN urs_require_source = 'MANUAL' AND $23::boolean IS DISTINCT FROM TRUE THEN urs_require_source
                    WHEN $23::boolean IS NOT NULL THEN 'SHEET' ELSE urs_require_source END,
               CASE WHEN $24::boolean THEN 'TRADING' ELSE inventory_category END,
               CASE WHEN imported_source = 'MANUAL' THEN is_imported
                    WHEN $25::boolean IS NULL THEN is_imported ELSE $25::boolean END,
               CASE WHEN imported_source = 'MANUAL' THEN imported_status
                    WHEN $26::text IS NULL THEN imported_status ELSE $26::text END,
               CASE WHEN imported_source = 'MANUAL' THEN imported_source
                    WHEN $26::text IS NOT NULL THEN 'SHEET' ELSE imported_source END)
        RETURNING id, main_group_id, sub_main_group_id`,
      [existing.id, ...params, isActive, qcRequired, itemName, rackId, leadTimeDays, ursRequire, isTradingItem, isImported, importedStatusIn],
    );
    if (changed.length > 0) {
      ctx.outcome.updated += 1;
      if (await linkSubMainGroupParent(ctx.tx, changed[0]!.main_group_id, changed[0]!.sub_main_group_id)) {
        invalidateLookupCache();
      }
      await propagateItemToOpenDocuments(ctx.tx, existing.id, {
        itemCode: code,
        itemDescription: description,
        itemSpecification: ctx.values.item_specification || null,
        itemName: itemName || null,
        uomId: uom,
        mainGroupId: mainGroup,
      });
      invalidateItemCache();
    } else {
      if (await linkSubMainGroupParent(ctx.tx, mainGroup, subGroup)) {
        invalidateLookupCache();
      }
      ctx.outcome.skipped += 1;
    }
  } else {
    await ctx.tx.query(
      `INSERT INTO items (item_code, item_description, item_type_id, department_id, cost_centre_id,
                          main_group_id, sub_main_group_id, indent_type_id, uom_id, hsn_code,
                          item_specification, min_stock, max_stock, reorder_level, reorder_qty,
                          standard_rate, gst_rate, is_active, source_date, source_time, qc_required,
                          item_name, rack_id, indent_type_source, lead_time_days, urs_require, inventory_category,
                          is_imported, imported_status, imported_source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,
               CASE WHEN $27::boolean THEN 'TRADING' ELSE 'GENERAL' END, $28, $29, $30)`,
      [code, ...params, isActive ?? true,
       ctx.values.source_date && /^\d{4}-\d{2}-\d{2}$/.test(ctx.values.source_date) ? ctx.values.source_date : null,
       ctx.values.source_time ?? '', qcRequired ?? false,
       itemName, rackId, indentType === null ? null : 'SHEET', leadTimeDays, ursRequire ?? false, isTradingItem,
       isImported ?? false, importedStatusIn ?? 'NO', importedStatusIn ? 'SHEET' : null],
    );
    ctx.outcome.inserted += 1;
    if (await linkSubMainGroupParent(ctx.tx, mainGroup, subGroup)) {
      invalidateLookupCache();
    }
    invalidateItemCache();
  }
}

/* ── p2-sec: the Item Master prune safety valve (audit SYNC-01) ─────────────────────────────────
 * Job #4988 (2026-11-24) soft-deleted 1,862 items in one run with nothing recorded. A run now
 * refuses to switch off or remove items when it would affect more than
 * google_sync.item_prune_max_count items (default 50) or more than google_sync.item_prune_max_pct
 * percent (default 5) of the active items, or when the tab listed fewer than 95 % of the item codes
 * the last applied run listed (a filtered, truncated or #REF! tab). It records an ITEM_PRUNE_BLOCKED
 * issue instead; a sync administrator applies it explicitly (a manual run with approveItemPrune,
 * as the inventory sync's "apply large changes"). Every item switched off or removed is audited.
 * Items created in the ERP (created_by set) are never removed by the sheet, and an item is
 * "referenced" when any table's foreign key names it or it holds stock, not only five tables.
 */

/** p2-sec: the safety valve's defaults, used while the settings are absent or invalid. */
export const ITEM_PRUNE_DEFAULTS = { maxPct: 5, maxCount: 50, minCodesRatio: 0.95 } as const;

/** p2-sec: per Item Master run (keyed by its seenKeys set), codes on rows that were not applied. */
const unappliedItemCodes = new WeakMap<Set<string>, Set<string>>();
function noteUnappliedItemCode(seenKeys: Set<string>, code: string): void {
  const set = unappliedItemCodes.get(seenKeys) ?? new Set<string>();
  set.add(code.trim().toUpperCase());
  unappliedItemCodes.set(seenKeys, set);
}

async function itemPruneLimits(tx: Queryable): Promise<{ maxPct: number; maxCount: number }> {
  const rows = await txQuery<{ key: string; value: unknown }>(
    tx,
    `SELECT key, value FROM app_settings WHERE key IN ('google_sync.item_prune_max_pct', 'google_sync.item_prune_max_count')`,
  );
  const get = (key: string, fallback: number) => {
    const raw = rows.find((r) => r.key === key)?.value;
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    maxPct: get('google_sync.item_prune_max_pct', ITEM_PRUNE_DEFAULTS.maxPct),
    maxCount: get('google_sync.item_prune_max_count', ITEM_PRUNE_DEFAULTS.maxCount),
  };
}

/** Every column whose foreign key names items(id), from the catalogue, plus the five always checked. */
async function itemReferenceUnion(tx: Queryable): Promise<string> {
  const refs = await txQuery<{ table_name: string; column_name: string }>(
    tx,
    `SELECT DISTINCT kcu.table_name, kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'
        AND ccu.table_name = 'items' AND ccu.column_name = 'id' AND kcu.table_name <> 'items'
      ORDER BY 1, 2`,
  );
  const pairs = new Set([
    'purchase_indent_lines.item_id', 'purchase_order_lines.item_id', 'grn_lines.item_id',
    'requisition_lines.item_id', 'stock_ledger.item_id',
    ...refs.map((r) => `${r.table_name}.${r.column_name}`),
  ]);
  return [...pairs].map((p) => {
    const [table, column] = p.split('.') as [string, string];
    return `SELECT "${column}" AS item_id FROM "${table}" WHERE "${column}" IS NOT NULL`;
  }).join(' UNION ');
}

/** The item codes the last applied (not blocked) Item Master run of this tab listed, or null. */
async function previousItemCodesListed(tx: Queryable, sheet: string, jobId: number): Promise<number | null> {
  const row = await txQueryOne<{ n: string | null }>(
    tx,
    `SELECT o->>'itemCodesListed' AS n
       FROM google_sync_jobs j
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.detail) = 'array' THEN j.detail ELSE '[]'::jsonb END) o
      WHERE j.id <> $2 AND o->>'sheet' = $1 AND o ? 'itemCodesListed'
        AND COALESCE(o->'itemPrune'->>'status', '') <> 'BLOCKED'
      ORDER BY j.started_at DESC, j.id DESC
      LIMIT 1`,
    [sheet, jobId],
  );
  const n = row?.n == null ? NaN : Number(row.n);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The valid column-L cells of the last APPLIED Item Master run of this tab, or null (see columnLBaseline). */
async function previousColumnLValid(tx: Queryable, sheet: string, jobId: number): Promise<number | null> {
  const row = await txQueryOne<{ n: string | null }>(
    tx,
    `SELECT o->'columnL'->>'valid' AS n
       FROM google_sync_jobs j
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.detail) = 'array' THEN j.detail ELSE '[]'::jsonb END) o
      WHERE j.id <> $2 AND o->>'sheet' = $1 AND o->'columnL'->>'status' = 'APPLIED'
      ORDER BY j.started_at DESC, j.id DESC
      LIMIT 1`,
    [sheet, jobId],
  );
  const n = row?.n == null ? NaN : Number(row.n);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** What the column-L alignment did, for the run's message; null when it changed nothing worth saying. */
function columnLNote(a: ColumnLAlignment): string | null {
  const done = [
    a.activated ? `${a.activated} switched on` : '',
    a.deactivated ? `${a.deactivated} not in column L switched off` : '',
    a.cleared ? `${a.cleared} item(s) unclassified (blank or #N/A cell)` : '',
    a.renamed ? `${a.renamed} renamed to the majority spelling` : '',
  ].filter(Boolean);
  if (a.status === 'HELD') {
    return `Indent Types from Item Master column L held back: ${a.reasons.join('; ')}. No item was unclassified and no ` +
      `Indent Type switched off${done.length ? ` (${done.join(', ')})` : ''}; the next complete run applies column L.`;
  }
  return done.length ? `Indent Types from Item Master column L: ${a.inUse} in use, ${done.join(', ')}.` : null;
}

/**
 * Reconciles the database items against the authoritative source sheet.
 * Preserves transaction-referenced items while marking unreferenced excess items deleted.
 * p2-sec: behind the safety valve described above.
 */
async function reconcileItemsMaster(ctx: {
  tx: Queryable; seenKeys: Set<string>; outcome: SheetOutcome;
  jobId?: number; sheet?: string; errors?: ErrorRecord[]; actor?: AuditActor; approve?: boolean;
}): Promise<void> {
  if (ctx.seenKeys.size === 0) return;
  const activeCodes = Array.from(ctx.seenKeys).map((k) => k.toUpperCase());
  // A row whose code was not applied (no name or description) still lists that code.
  const listed = Array.from(new Set([...activeCodes, ...(unappliedItemCodes.get(ctx.seenKeys) ?? [])]));
  const sheet = ctx.sheet ?? ctx.outcome.sheet;
  const jobId = ctx.jobId ?? 0;
  const actor = ctx.actor ?? SYSTEM_ACTOR;

  // 1. Ensure all items present in the authoritative source sheet are active.
  //    A code can have several soft-deleted rows (the old inventory sync re-created
  //    sheet codes on every run), but only ONE live row may exist per code — so an
  //    inactive live row is re-activated, and a soft-deleted row is restored only
  //    when the code has no live row, and then only the most recent one.
  const reactivated = await txQuery<{ id: number }>(
    ctx.tx,
    `UPDATE items
        SET is_active = TRUE
      WHERE upper(item_code) = ANY($1::text[])
        AND deleted_at IS NULL AND is_active = FALSE
      RETURNING id`,
    [activeCodes],
  );
  const restored = await txQuery<{ id: number }>(
    ctx.tx,
    `UPDATE items
        SET deleted_at = NULL, is_active = TRUE
      WHERE id IN (
        SELECT DISTINCT ON (upper(d.item_code)) d.id
          FROM items d
         WHERE upper(d.item_code) = ANY($1::text[])
           AND d.deleted_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM items a
                            WHERE upper(a.item_code) = upper(d.item_code) AND a.deleted_at IS NULL)
         ORDER BY upper(d.item_code), d.deleted_at DESC, d.id DESC)
      RETURNING id`,
    [activeCodes],
  );

  // 2-3. What the run would do with the items the tab no longer lists, worked out before anything changes.
  const candidates = await txQuery<{ id: number; item_code: string; is_active: boolean; referenced: boolean; erp_made: boolean }>(
    ctx.tx,
    `WITH refs AS (${await itemReferenceUnion(ctx.tx)})
     SELECT i.id, i.item_code, i.is_active,
            (i.id IN (SELECT item_id FROM refs) OR COALESCE(i.live_stock_qty, 0) <> 0) AS referenced,
            (i.created_by IS NOT NULL) AS erp_made
       FROM items i
      WHERE i.deleted_at IS NULL AND upper(i.item_code) <> ALL($1::text[])
        -- p4-writeback: an item whose ERP change is still being written to the tab is not pruned
        AND NOT EXISTS (SELECT 1 FROM sheet_writeback_queue q
                          JOIN google_sheet_mappings m ON m.sheet_name = q.tab AND m.writeback_enabled AND m.is_enabled
                         WHERE q.tab = 'Item Master' AND q.record_key = i.id::text
                           AND (q.status IN ('PENDING', 'SYNCING') OR (q.status = 'FAILED' AND q.attempts < 8)))
      ORDER BY i.item_code, i.id`,
    [listed],
  );
  // Referenced items not in the sheet: preserved for their records, switched off.
  const deactivate = candidates.filter((c) => !c.erp_made && c.referenced && c.is_active);
  // Items not in the sheet that nothing references: soft-deleted.
  const softDelete = candidates.filter((c) => !c.erp_made && !c.referenced);
  const erpCreatedKept = candidates.filter((c) => c.erp_made).length;
  const [active] = await txQuery<{ n: number }>(
    ctx.tx, 'SELECT COUNT(*)::int AS n FROM items WHERE deleted_at IS NULL AND is_active = TRUE',
  );
  const activeBefore = Number(active?.n ?? 0);
  const affected = deactivate.length + softDelete.length;
  ctx.outcome.itemCodesListed = listed.length;
  const result: ItemPruneOutcome = {
    status: 'NONE', activeBefore, reactivated: reactivated.length + restored.length,
    deactivated: 0, softDeleted: 0, erpCreatedKept,
  };
  ctx.outcome.itemPrune = result;
  if (affected === 0) return;

  const limits = await itemPruneLimits(ctx.tx);
  const previous = await previousItemCodesListed(ctx.tx, sheet, jobId);
  const reasons: string[] = [];
  if (affected > limits.maxCount) {
    reasons.push(`it would switch off or remove ${affected} items, more than the limit of ${limits.maxCount} (google_sync.item_prune_max_count)`);
  }
  if (affected > (activeBefore * limits.maxPct) / 100) {
    const pct = activeBefore > 0 ? Math.round((affected / activeBefore) * 1000) / 10 : 100;
    reasons.push(`that is ${pct}% of the ${activeBefore} active items, more than the limit of ${limits.maxPct}% (google_sync.item_prune_max_pct)`);
  }
  if (previous !== null && listed.length < previous * ITEM_PRUNE_DEFAULTS.minCodesRatio) {
    reasons.push(`the tab lists ${listed.length} item codes, fewer than 95% of the ${previous} the last applied run listed`);
  }
  const codes = (list: typeof candidates) => list.map((c) => c.item_code);

  if (reasons.length > 0 && !ctx.approve) {
    Object.assign(result, { status: 'BLOCKED', reasons });
    const message =
      `Item Master: ${deactivate.length} item(s) referenced by ERP records would have been switched off and ` +
      `${softDelete.length} removed, because the tab no longer lists them; nothing was changed: ${reasons.join('; ')}. ` +
      'Check the Item Master tab. If the change is intended, a sync administrator applies it with a manual run that approves the item prune.';
    ctx.errors?.push({
      sheet, row: null, column: null, businessKey: 'ITEM_MASTER_PRUNE', severity: 'ERROR', code: 'ITEM_PRUNE_BLOCKED',
      message,
      incoming: {
        wouldDeactivate: codes(deactivate), wouldRemove: codes(softDelete),
        activeBefore, codesListed: listed.length, previousCodesListed: previous, limits,
      },
    });
    ctx.outcome.message = [ctx.outcome.message, 'Item Master prune held back by the safety valve (see the sync issues).'].filter(Boolean).join(' ');
    logger.warn(`Sync job #${jobId}: Item Master prune held back — ${reasons.join('; ')}.`);
    return;
  }

  if (deactivate.length > 0) {
    await ctx.tx.query(
      `UPDATE items SET is_active = FALSE, deleted_at = NULL, updated_at = now() WHERE id = ANY($1::bigint[])`,
      [deactivate.map((c) => c.id)],
    );
  }
  if (softDelete.length > 0) {
    await ctx.tx.query(
      `UPDATE items SET deleted_at = now(), is_active = FALSE, updated_at = now() WHERE id = ANY($1::bigint[])`,
      [softDelete.map((c) => c.id)],
    );
  }
  const approved = reasons.length > 0;
  const why = approved ? ` (a large change, approved by ${actor.name ?? actor.employeeId ?? 'a sync administrator'})` : '';
  for (const c of deactivate) {
    await auditIn(ctx.tx, {
      actor, action: 'UPDATE', entity: 'item', entityId: c.id, entityLabel: c.item_code, source: 'GOOGLE_SYNC',
      before: { is_active: true }, after: { is_active: false, jobId },
      message: `Item ${c.item_code} switched off by sync run #${jobId}: the Item Master tab no longer lists it, and ERP records or stock refer to it, so it was kept${why}.`,
    });
  }
  for (const c of softDelete) {
    await auditIn(ctx.tx, {
      actor, action: 'DELETE', entity: 'item', entityId: c.id, entityLabel: c.item_code, source: 'GOOGLE_SYNC',
      before: { is_active: c.is_active, deleted_at: null }, after: { deleted: true, jobId },
      message: `Item ${c.item_code} removed (soft-deleted) by sync run #${jobId}: the Item Master tab no longer lists it and nothing refers to it${why}.`,
    });
  }
  Object.assign(result, {
    status: approved ? 'APPROVED' : 'APPLIED', deactivated: deactivate.length, softDeleted: softDelete.length,
    ...(approved ? { reasons } : {}),
  });
  if (approved) {
    // The held-back issue is closed by this approval, naming who approved it.
    const closed = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE google_sync_errors SET resolved_at = now(), resolved_by = $2, resolution = $3
        WHERE sheet_name = $1 AND error_code = 'ITEM_PRUNE_BLOCKED' AND resolved_at IS NULL
        RETURNING id`,
      [sheet, actor.userId ?? null,
       `Approved by ${actor.name ?? actor.employeeId ?? 'a sync administrator'} and applied by sync run #${jobId}: ` +
       `${deactivate.length} switched off, ${softDelete.length} removed.`],
    );
    await auditIn(ctx.tx, {
      actor, action: 'APPROVE', entity: 'google_sync', entityId: jobId, entityLabel: 'Item Master prune', source: 'GOOGLE_SYNC',
      after: { deactivated: codes(deactivate), removed: codes(softDelete), reasons, issuesClosed: closed.map((r) => Number(r.id)) },
      message: `Item Master prune approved and applied by sync run #${jobId}: ${deactivate.length} item(s) switched off, ` +
        `${softDelete.length} removed, although ${reasons.join('; ')}.`,
    });
  }
  logger.info(`Reconciled items master (sync job #${jobId}): ${deactivate.length} switched off, ${softDelete.length} removed${approved ? ' (approved)' : ''}.`);
}

async function syncUserRow(ctx: RowContext): Promise<void> {
  const employeeId = (ctx.values.employee_id ?? '').trim();
  const name = (ctx.values.employee_name ?? '').trim();

  if (!employeeId || !name) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber,
      column: !employeeId ? 'Employee ID' : 'Employee Name', businessKey: employeeId || null,
      severity: 'ERROR', code: 'REQUIRED', message: 'Employee ID and Employee Name are both required.',
    });
    return;
  }

  const existing = await txQueryOne<{ id: number }>(
    ctx.tx, 'SELECT id FROM users WHERE employee_id = $1 AND deleted_at IS NULL', [employeeId],
  );

  // Set B adds Email / Department / Mobile to the synced profile fields.
  // Role and Is Active are still deliberately NOT synced — account activation
  // and role grants stay ERP-owned security decisions, never set by a
  // spreadsheet (unchanged from Set A; see the INSERT below).
  const department = await ensureLookup(ctx.tx, ctx.lookups, 'DEPARTMENT', ctx.values.department ?? '');

  if (existing) {
    // Unchanged rows are not rewritten -- see the note on the item sync above.
    // Designation follows the same rule as the rest: the live User Master has
    // no Designation column at all, so writing the (always blank) sheet value
    // would erase every designation set in the ERP.
    const changed = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE users
          SET employee_name = $2, designation = COALESCE(NULLIF($3, ''), designation),
              email = COALESCE(NULLIF($4, ''), email),
              mobile_no = COALESCE(NULLIF($5, ''), mobile_no), department_id = COALESCE($6, department_id),
              updated_at = now()
        WHERE id = $1
          AND (employee_name, designation, email, mobile_no, department_id)
              IS DISTINCT FROM
              ($2::text, COALESCE(NULLIF($3::text, ''), designation), COALESCE(NULLIF($4::text, ''), email),
               COALESCE(NULLIF($5::text, ''), mobile_no), COALESCE($6::bigint, department_id))
        RETURNING id`,
      [existing.id, name, ctx.values.designation ?? '', ctx.values.email ?? '', ctx.values.mobile_no ?? '', department],
    );
    if (changed.length > 0) ctx.outcome.updated += 1; else ctx.outcome.skipped += 1;
  } else {
    // New users arrive INACTIVE with an unusable password hash. An administrator
    // must activate them and set a password — a spreadsheet must never be able to
    // create a usable login.
    const created = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO users (employee_id, employee_name, designation, email, mobile_no, department_id,
                          password_hash, is_active, must_change_password)
       VALUES ($1,$2,$3,$4,$5,$6,'!',FALSE,TRUE)
       RETURNING id`,
      [employeeId, name, ctx.values.designation ?? '', ctx.values.email ?? '', ctx.values.mobile_no ?? '', department],
    );
    if (created) {
      await ctx.tx.query(
        "INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE code = 'VIEWER' ON CONFLICT DO NOTHING",
        [created.id],
      );
    }
    ctx.outcome.inserted += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: null, businessKey: employeeId,
      severity: 'WARNING', code: 'USER_INACTIVE',
      message: `User ${employeeId} (${name}) was created as INACTIVE with Viewer role. An administrator must activate the account and set a password before it can sign in.`,
    });
  }

  // Populate HOD Name onto DEPARTMENT lookup extra field if provided in sheet
  const deptName = (ctx.values.dept_name ?? ctx.values.department ?? '').trim();
  const hodName = (ctx.values.hod_name ?? '').trim();
  if (deptName && hodName) {
    await ctx.tx.query(
      `UPDATE lookups
          SET extra = jsonb_set(COALESCE(extra, '{}'::jsonb), '{hodName}', to_jsonb($1::text))
        WHERE category = 'DEPARTMENT'
          AND (upper(code) = upper($2) OR upper(name) = upper($2))
          AND deleted_at IS NULL`,
      [hodName, deptName],
    );
  }
}

const MONTH_NAMES: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/** A sheet date as 'YYYY-MM-DD', or null when blank or unparseable (never today: see parseSheetDate). */
export function parseDateRobust(raw: unknown): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;

  const dMonMatch = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[-/ ](\d{2,4})$/);
  if (dMonMatch) {
    const day = dMonMatch[1]!.padStart(2, '0');
    const monStr = dMonMatch[2]!.toLowerCase();
    const month = MONTH_NAMES[monStr];
    let year = dMonMatch[3]!;
    if (year.length === 2) year = '20' + year;
    if (month) return `${year}-${month}-${day}`;
  }

  if (/^\d{5}$/.test(s)) {
    const serial = parseInt(s, 10);
    const utcDays = serial - 25569;
    const date = new Date(utcDays * 86400 * 1000);
    return date.toISOString().slice(0, 10);
  }

  const dmyMatch = s.match(/^(\d{1,2})[\/\.-](\d{1,2})[\/\.-](\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1]!.padStart(2, '0');
    const month = dmyMatch[2]!.padStart(2, '0');
    let year = dmyMatch[3]!;
    if (year.length === 2) year = '20' + year;
    return `${year}-${month}-${day}`;
  }

  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return null;
}

export function parseSheetDate(val: string | null | undefined): string {
  return parseSheetDateOrNull(val) ?? new Date().toISOString().slice(0, 10);
}

/**
 * p8: a sheet date cell read exactly as parseSheetDate reads it (every format it knows, so a
 * row's FY is the FY of the date its document is stored under), but null instead of today when
 * the cell is blank or not a date: the FY of a row is never guessed from the day of the run.
 */
export function parseSheetDateOrNull(val: unknown): string | null {
  if (val == null) return null;
  const s = String(val).trim();
  if (!s) return null;
  const robust = parseDateRobust(s);
  if (robust) return robust;

  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // Indian numeric format DD/MM/YYYY or DD-MM-YYYY
  const mParts = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (mParts) {
    const day = mParts[1]!.padStart(2, '0');
    const month = mParts[2]!.padStart(2, '0');
    let year = mParts[3]!;
    if (year.length === 2) year = '20' + year;
    return `${year}-${month}-${day}`;
  }

  // Textual months e.g. "3-Apr-2026", "1 October 2026", "24-Mar-2026"
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  return null;
}

/**
 * The live item a sheet row refers to — by code, else by description — without
 * creating one. A transaction sheet may use a different code for the same item
 * (the purchase code "CCETP625075" for item "FCETP62.5 X 0.75"), so a row is
 * often matched by its description and stored under the item master's code.
 */
export async function findItem(
  tx: Queryable,
  code: string,
  description: string,
): Promise<{ id: number; item_code: string; item_description: string } | null> {
  let it = await txQueryOne<{ id: number; item_code: string; item_description: string }>(
    tx,
    'SELECT id, item_code, item_description FROM items WHERE upper(item_code) = upper($1) AND deleted_at IS NULL LIMIT 1',
    [code],
  );
  if (!it && description) {
    it = await txQueryOne<{ id: number; item_code: string; item_description: string }>(
      tx,
      'SELECT id, item_code, item_description FROM items WHERE lower(item_description) = lower($1) AND deleted_at IS NULL LIMIT 1',
      [description],
    );
  }
  return it;
}

export async function resolveOrCreateItem(
  tx: Queryable,
  code: string,
  description: string,
  uomId: number | null,
): Promise<{ id: number; itemCode: string; itemDescription: string }> {
  const it = await findItem(tx, code, description);
  if (!it) {
    const cleanCode = code || ('ITM_' + Math.random().toString(36).slice(2, 8).toUpperCase());
    const cleanDesc = description || cleanCode;
    const ins = await txQueryOne<{ id: number }>(
      tx,
      `INSERT INTO items (item_code, item_description, uom_id, is_active, live_stock_qty)
       VALUES ($1, $2, $3, TRUE, 0)
       RETURNING id`,
      [cleanCode, cleanDesc, uomId],
    );
    return { id: Number(ins!.id), itemCode: cleanCode, itemDescription: cleanDesc };
  }
  return { id: Number(it.id), itemCode: it.item_code, itemDescription: it.item_description };
}

async function resolveBlankSupplierHolder(
  tx: Queryable,
  jobId?: number | null,
): Promise<number> {
  const existing = await txQueryOne<{ id: number }>(
    tx,
    `SELECT id FROM suppliers
      WHERE deleted_at IS NULL AND origin = 'SYNC_BLANK' AND verification_status = 'UNVERIFIED'
      ORDER BY id LIMIT 1`,
  );
  if (existing) return Number(existing.id);

  const codeRow = await txQueryOne<{ n: number }>(
    tx,
    `SELECT COALESCE(MAX(substring(supplier_code FROM 11)::int), 0)::int + 1 AS n
       FROM suppliers WHERE supplier_code ~ '^UNV-BLANK-[0-9]+$'`,
  );
  const code = `UNV-BLANK-${String(Number(codeRow?.n ?? 1)).padStart(4, '0')}`;
  const taken = await txQueryOne<{ id: number }>(
    tx,
    `SELECT id FROM suppliers WHERE lower(supplier_name) = 'general supplier' AND deleted_at IS NULL LIMIT 1`,
  );
  const name = taken ? `General Supplier [${code}]` : 'General Supplier';
  const ins = await txQueryOne<{ id: number }>(
    tx,
    `INSERT INTO suppliers (supplier_code, supplier_name, is_active, origin, verification_status, source_job_id, notes)
     VALUES ($1, $2, TRUE, 'SYNC_BLANK', 'UNVERIFIED', $3, 'Created by Google sync for blank supplier cells')
     RETURNING id`,
    [code, name, jobId ?? null],
  );
  return Number(ins!.id);
}

/**
 * The owner's cutover rule (2026-10-22): new indents and POs are made in the ERP, which
 * continues each register series; the sync keeps importing the sheet's own rows but refuses
 * a sheet row whose number the ERP has already issued - reported as a conflict, never
 * imported, merged into the ERP document or linked to it. Numbers are compared without
 * their zero padding (the ERP issued Z/PM/0381 while the register writes Z/PM/00381).
 * ERP-made documents are the ones with created_by set; the sync never sets it.
 */
export function normalizeDocNo(no: string): string {
  const s = no.trim().toUpperCase();
  const m = /^(.*\/)0*(\d+)$/.exec(s);
  return m ? `${m[1]}${Number(m[2])}` : s;
}

/**
 * Per sheet run (keyed by its seenKeys set): the numbers the ERP itself issued, keyed
 * '<kind>|<FY>|<normalised no>' (p8: a number is the ERP's only in the FY it was issued in;
 * requisitions have no FY: '').
 */
const erpNumbersByRun = new WeakMap<object, Map<string, { no: string; createdAt: string; fy: string }>>();

/**
 * The ERP-issued document of `kind` with this number in FY `fy` (p8: the ERP's FY 2026-27
 * ZI/RM/0242 never refuses the sheet's FY 2025-26 rows of ZI/RM/0242). `fy` null: any FY.
 */
async function erpIssuedNumber(ctx: RowContext, kind: 'INDENT' | 'PO' | 'REQUISITION', docNo: string, fy: string | null) {
  let issued = erpNumbersByRun.get(ctx.seenKeys);
  if (!issued) {
    issued = new Map();
    for (const [k, table, column, fyCol] of [
      ['INDENT', 'purchase_indent_headers', 'indent_no', 'financial_year'],
      ['PO', 'purchase_order_headers', 'po_no', 'financial_year'],
      ['REQUISITION', 'requisition_headers', 'requisition_no', "''"],
    ] as const) {
      const rows = await txQuery<{ no: string; created_at: string; fy: string }>(
        ctx.tx, `SELECT ${column} AS no, created_at, ${fyCol} AS fy FROM ${table} WHERE created_by IS NOT NULL`,
      );
      for (const r of rows) issued.set(`${k}|${r.fy}|${normalizeDocNo(r.no)}`, { no: r.no, createdAt: String(r.created_at), fy: r.fy });
    }
    erpNumbersByRun.set(ctx.seenKeys, issued);
  }
  if (kind === 'REQUISITION') return issued.get(`${kind}||${normalizeDocNo(docNo)}`) ?? null;
  if (fy) return issued.get(`${kind}|${fy}|${normalizeDocNo(docNo)}`) ?? null;
  const norm = normalizeDocNo(docNo);
  for (const [k, v] of issued) if (k.startsWith(`${kind}|`) && k.endsWith(`|${norm}`)) return v;
  return null;
}

/**
 * p8 rule R1 (fy-rules.ts chooseIndentFy): the FY of the indent a PO row of FY `poFy` (dated
 * `poDate`) names for its item; null when no indent line with that number holds the item, or
 * the FYs cannot be told apart (the caller then treats the number as of the PO's own FY).
 */
async function namedIndentFy(
  tx: Queryable, indentNo: string, itemId: number | null, itemCode: string, poFy: string | null, poDate: string | null,
): Promise<string | null> {
  const cands = await txQuery<{ fy: string; indent_date: string; status: string }>(
    tx,
    `SELECT DISTINCT h.financial_year AS fy, to_char(h.indent_date, 'YYYY-MM-DD') AS indent_date, h.status
       FROM purchase_indent_headers h JOIN purchase_indent_lines l ON l.indent_id = h.id
      WHERE h.indent_no = $1 AND (l.item_id = $2 OR upper(l.item_code) = upper($3))`,
    [indentNo, itemId, itemCode],
  );
  const c = chooseIndentFy(cands.map((x) => ({ fy: x.fy, indentDate: x.indent_date, status: x.status })), poFy, poDate);
  return 'fy' in c ? c.fy : null;
}

const DOC_SPEC = {
  indent: { table: 'purchase_indent_headers', no: 'h.indent_no = $1', lines: 'purchase_indent_lines', fk: 'indent_id', qty: 'indent_qty', label: 'Indent', tomb: 'INDENT' },
  po: { table: 'purchase_order_headers', no: 'h.po_no = $1', lines: 'purchase_order_lines', fk: 'po_id', qty: 'po_qty', label: 'PO', tomb: 'PO' },
  grn: { table: 'grn_headers', no: 'upper(h.grn_no) = upper($1)', lines: 'grn_lines', fk: 'grn_id', qty: 'grn_qty', label: 'GRN', tomb: 'GRN' },
} as const;
type DocKind = keyof typeof DOC_SPEC;

/**
 * p8: may the sheet document (docNo, ctx.fy) be CREATED? It has no ERP header of its FY. When a
 * sheet-owned header of the same number in ANOTHER FY holds lines that its own FY's sheet rows
 * do not explain and that match this document's rows (same item, or same quantity where the
 * item differs), creating it would duplicate those lines:
 *  - the sheet still has rows of that other FY: the two years' documents were merged before p8
 *    -> CONFLICT FY_SPLIT_REQUIRED (the FY split tool separates them; afterwards this is a no-op);
 *  - it has none: the sheet's date was edited across 1 April -> CONFLICT DOCUMENT_DATE_CROSSES_FY
 *    (a number belongs to its year's register; the ERP document is left unchanged).
 * Answered once per document and run; null = create.
 */
async function fyGuard(ctx: RowContext, kind: DocKind, docNo: string): Promise<FyBlock | null> {
  if (!ctx.fy) return null;
  const cacheKey = `guard|${kind}|${dk(ctx, docNo)}`;
  if (ctx.fyChecks?.has(cacheKey)) return ctx.fyChecks.get(cacheKey)!;
  const s = DOC_SPEC[kind];
  const others = await txQuery<{ id: number; no: string; financial_year: string }>(
    ctx.tx,
    `SELECT h.id, h.${kind === 'indent' ? 'indent_no' : kind === 'po' ? 'po_no' : 'grn_no'} AS no, h.financial_year
       FROM ${s.table} h WHERE ${s.no} AND h.financial_year <> $2 AND h.created_by IS NULL ORDER BY h.id`,
    [docNo, ctx.fy],
  );
  let block: FyBlock | null = null;
  const mine = ctx.docRows.get(dk(ctx, docNo)) ?? [];
  const sameItem = async (r: { code: string; desc: string }, l: { item_id: number | null; item_code: string; item_description: string }) => {
    if (r.code && r.code.toUpperCase() === (l.item_code ?? '').toUpperCase()) return true;
    const d = (l.item_description ?? '').toLowerCase();
    if (d && (d === r.code.toLowerCase() || (r.desc !== '' && d === r.desc.toLowerCase()))) return true;
    const it = r.code ? await findItem(ctx.tx, r.code, r.desc || r.code) : null;
    return it !== null && l.item_id !== null && Number(l.item_id) === Number(it.id);
  };
  for (const h of others) {
    const lines = await txQuery<{ id: number; item_id: number | null; item_code: string; item_description: string; qty: string }>(
      ctx.tx, `SELECT id, item_id, item_code, item_description, ${s.qty}::text AS qty FROM ${s.lines} WHERE ${s.fk} = $1 ORDER BY id`, [h.id],
    );
    const theirRows = ctx.docRows.get(fyKey(h.financial_year, kind === 'grn' ? docNo.toUpperCase() : docNo)) ?? [];
    // The lines the other FY's own sheet rows stand for (same item; the same quantity first).
    const free = [...lines];
    for (const r of theirRows) {
      let at = -1;
      for (let i = 0; i < free.length; i += 1) {
        if (!(await sameItem(r, free[i]!))) continue;
        if (at < 0) at = i;
        if (r.qty != null && Math.abs(Number(free[i]!.qty) - Number(r.qty)) <= 0.0001) { at = i; break; }
      }
      if (at >= 0) free.splice(at, 1);
    }
    const hit: number[] = [];
    for (const l of free) {
      for (const r of mine) {
        if (await sameItem(r, l) || (r.qty != null && Math.abs(Number(l.qty) - Number(r.qty)) <= 0.0001)) { hit.push(Number(l.id)); break; }
      }
    }
    if (hit.length === 0) continue;
    const fyA = h.financial_year;
    const fyB = ctx.fy;
    block = theirRows.length > 0
      ? {
        code: 'FY_SPLIT_REQUIRED', severity: 'CONFLICT',
        message: `${s.label} ${docNo}: the sheet's FY ${fyB} rows have no ERP document of FY ${fyB}, but the ERP's ${s.label} ${h.no} `
          + `of FY ${fyA} (#${h.id}) holds line(s) ${hit.join(', ')} that match them: the two financial years' documents were merged `
          + `into one before numbers became per financial year. Nothing was created, so no line is duplicated; run the FY split tool `
          + `for ${h.no}, after which these rows import as the FY ${fyB} document.`,
        existing: { headerId: Number(h.id), financialYear: fyA, lineIds: hit },
      }
      : {
        code: 'DOCUMENT_DATE_CROSSES_FY', severity: 'CONFLICT',
        message: `${s.label} ${docNo}: the sheet now dates it in FY ${fyB}, but the ERP holds it in FY ${fyA} (#${h.id}, line(s) `
          + `${hit.join(', ')}) and the sheet has no FY ${fyA} rows of it any more. A document cannot move across 1 April (its number `
          + `belongs to its year's register), so nothing was created and the ERP document is unchanged. Correct the date in the `
          + `sheet, or cancel the ERP document and raise a new one in FY ${fyB}.`,
        existing: { headerId: Number(h.id), financialYear: fyA, lineIds: hit },
      };
    break;
  }
  ctx.fyChecks?.set(cacheKey, block);
  return block;
}

/**
 * p8 (design 3.5): a permanently deleted document (migration 108 tombstone) of this type and
 * number whose FY is this row's FY (a tombstone without FY, written before 120, matches any FY)
 * and whose items overlap the sheet document's is not imported again, unless the delete allowed
 * re-import (test data). Answered once per document and run.
 */
async function tombstoneOf(ctx: RowContext, kind: DocKind, docNo: string): Promise<FyBlock | null> {
  const cacheKey = `tomb|${kind}|${dk(ctx, docNo)}`;
  if (ctx.fyChecks?.has(cacheKey)) return ctx.fyChecks.get(cacheKey)!;
  const codes = [...new Set((ctx.docRows.get(dk(ctx, kind === 'grn' ? docNo.toUpperCase() : docNo)) ?? [])
    .map((r) => r.code.trim().toUpperCase()).filter(Boolean))];
  const t = codes.length === 0 ? null : await txQueryOne<{ id: number; doc_no: string; financial_year: string | null; deleted_at: string }>(
    ctx.tx,
    `SELECT id, doc_no, financial_year, deleted_at::text AS deleted_at FROM deleted_document_tombstones
      WHERE doc_type = $1 AND doc_no_norm = upper(btrim($2)) AND NOT allow_reimport
        AND (financial_year IS NULL OR financial_year = $3) AND item_codes && $4::text[]
      ORDER BY id DESC LIMIT 1`,
    [DOC_SPEC[kind].tomb, docNo, ctx.fy ?? null, codes],
  );
  const block: FyBlock | null = t ? {
    code: 'DELETED_IN_ERP', severity: 'WARNING',
    message: `${DOC_SPEC[kind].label} ${docNo}${t.financial_year ? ` of FY ${t.financial_year}` : ''} was permanently deleted in the ERP `
      + `(${t.deleted_at.slice(0, 10)}); its sheet rows are not imported again.`,
    existing: { tombstoneId: Number(t.id), financialYear: t.financial_year },
  } : null;
  ctx.fyChecks?.set(cacheKey, block);
  return block;
}

/** Records a FyBlock for this row (nothing is written for it). */
function reportFyBlock(ctx: RowContext, b: FyBlock, column: string, about: string): void {
  if (b.severity === 'CONFLICT') ctx.outcome.conflicts += 1;
  else ctx.outcome.skipped += 1;
  ctx.errors.push({
    sheet: ctx.sheet, row: ctx.rowNumber, column, businessKey: about, severity: b.severity, code: b.code,
    message: b.message, existing: b.existing, incoming: { financialYear: ctx.fy ?? null, row: ctx.rowNumber },
  });
}

/**
 * p12: rows the sheet write-back appended for the ERP's own documents (Purchase Indent / Purchase Order tabs;
 * sheet-writeback planners): row -> the document number it was written for, from each record's last SYNCED
 * entry. Read once per tab and run.
 */
const writerRowsByRun = new WeakMap<object, Map<number, string>>();
async function writerOwnedRow(ctx: RowContext, docNo: string): Promise<boolean> {
  if (ctx.sheet !== 'Purchase Indent' && ctx.sheet !== 'Purchase Order') return false;
  let m = writerRowsByRun.get(ctx.lookups);
  if (!m) {
    const rows = await txQuery<{ row: number; label: string | null }>(ctx.tx,
      `SELECT unnest(q.sheet_rows)::int AS row, q.record_label AS label FROM (
         SELECT DISTINCT ON (record_key) sheet_rows, record_label FROM sheet_writeback_queue
          WHERE tab = $1 AND status = 'SYNCED' AND sheet_rows IS NOT NULL
          ORDER BY record_key, id DESC) q`, [ctx.sheet]);
    m = new Map(rows.map((r) => [Number(r.row), normalizeDocNo(String(r.label ?? ''))]));
    writerRowsByRun.set(ctx.lookups, m);
  }
  const label = m.get(ctx.rowNumber);
  return label !== undefined && label !== '' && label === normalizeDocNo(docNo);
}

/**
 * p12: the sheet row is the ERP's own document, not a sheet record: nothing to import, not a conflict,
 * skipped silently. Either the write-back appended it (writerOwnedRow: whatever the document's status
 * since, also a line removed or a document deleted, so it is never re-imported), or it repeats a line of a
 * LIVE ERP-made document exactly (same number, FY, item code AND quantity; for a PO also one indent's share).
 * Anything else under an ERP number goes on to the p7 number release / refusal as before.
 */
async function ownDocumentMirrored(ctx: RowContext, kind: 'INDENT' | 'PO' | 'GRN', docNo: string, itemCode: string, qty: number | string | null): Promise<boolean> {
  if (!docNo.trim()) return false;
  if (kind !== 'GRN' && await writerOwnedRow(ctx, docNo)) {
    ctx.outcome.skipped += 1;
    return true;
  }
  if (!itemCode.trim() || qty === null || !Number.isFinite(Number(qty))) return false;
  const [h, l, fk, no, terminal, q] = kind === 'INDENT' ? ['purchase_indent_headers', 'purchase_indent_lines', 'indent_id', 'indent_no', "'CANCELLED', 'REJECTED'", 'COALESCE(x.approved_qty, x.indent_qty)']
    : kind === 'PO' ? ['purchase_order_headers', 'purchase_order_lines', 'po_id', 'po_no', "'CANCELLED'", 'x.po_qty']
      : ['grn_headers', 'grn_lines', 'grn_id', 'grn_no', "'CANCELLED'", 'x.grn_qty'];
  const share = kind === 'PO'
    ? ' OR EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.po_line_id = x.id AND abs(s.consumed_qty - $4::numeric) < 0.0005)' : '';
  const row = await txQueryOne<{ ok: number }>(ctx.tx,
    `SELECT 1 AS ok FROM ${h} d JOIN ${l} x ON x.${fk} = d.id LEFT JOIN items i ON i.id = x.item_id
      WHERE d.created_by IS NOT NULL AND d.status NOT IN (${terminal}) AND upper(btrim(d.${no})) = upper(btrim($1))
        AND ($2::text IS NULL OR d.financial_year = $2)
        AND upper(btrim(i.item_code)) = upper(btrim($3))
        AND (abs(${q} - $4::numeric) < 0.0005${share})
      LIMIT 1`, [docNo, ctx.fy ?? null, itemCode, Number(qty)]);
  if (!row) return false;
  ctx.outcome.skipped += 1;
  return true;
}

function refuseErpNumber(ctx: RowContext, kind: 'Indent' | 'PO' | 'GRN' | 'Requisition', sheetNo: string, erpNo: string, column: string, about: string): void {
  ctx.outcome.conflicts += 1;
  ctx.errors.push({
    sheet: ctx.sheet, row: ctx.rowNumber, column, businessKey: about, severity: 'CONFLICT',
    code: kind === 'Indent' ? 'INDENT_NUMBER_ISSUED_BY_ERP' : kind === 'PO' ? 'PO_NUMBER_ISSUED_BY_ERP' : kind === 'Requisition' ? 'REQUISITION_NUMBER_ISSUED_BY_ERP' : 'GRN_NUMBER_ISSUED_BY_ERP',
    message: `${kind} number ${sheetNo} was already issued by the ERP (${erpNo}). Since the cutover the ERP issues these numbers, `
      + 'so this sheet row was not imported, merged or linked. Enter the document in the ERP, or give the sheet row its own number.',
    existing: { erpNumber: erpNo },
    incoming: { sheetNumber: sheetNo },
  });
}

/**
 * Migration 147: when the ERP GRN `grnNo` (the row's FY) holds a line of `itemCode` that an amendment
 * removed (voided_at), report the sheet row as that, not as a number refusal or a quantity
 * mismatch: the refusal's advice ("give the sheet row its own number") would enter the removed
 * receipt again. Nothing is changed. True when reported.
 */
async function reportRemovedGrnLine(ctx: RowContext, grnNo: string, itemCode: string, sheetQty: number | string | null): Promise<boolean> {
  if (!grnNo.trim() || !itemCode.trim()) return false;
  const removed = await txQueryOne<{ grn_no: string; line_no: number; voided_at: string; void_reason: string | null }>(ctx.tx,
    `SELECT g.grn_no, gl.line_no, to_char(gl.voided_at, 'YYYY-MM-DD HH24:MI') AS voided_at, gl.void_reason
       FROM grn_headers g
       JOIN grn_lines gl ON gl.grn_id = g.id
       LEFT JOIN items i ON i.id = gl.item_id
      WHERE upper(btrim(g.grn_no)) = upper(btrim($1)) AND ($2::text IS NULL OR g.financial_year = $2)
        AND gl.voided_at IS NOT NULL
        AND (upper(btrim(i.item_code)) = upper(btrim($3)) OR upper(btrim(gl.item_code)) = upper(btrim($3)))
      ORDER BY gl.voided_at DESC
      LIMIT 1`, [grnNo, ctx.fy ?? null, itemCode]);
  if (!removed) return false;
  ctx.outcome.conflicts += 1;
  ctx.errors.push({
    sheet: ctx.sheet, row: ctx.rowNumber, column: 'GRN No', businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT',
    code: 'GRN_LINE_REMOVED_IN_ERP',
    message: `GRN ${removed.grn_no} line ${removed.line_no} (${itemCode}) was removed from the GRN in the ERP on ${removed.voided_at}`
      + `${removed.void_reason ? ` (reason: ${removed.void_reason})` : ''}. The sheet row still records it; it was not imported. `
      + 'Do not enter it again under another number: the ERP clears the cells it wrote for the line, otherwise remove or correct the row.',
    existing: { grnNo: removed.grn_no, lineNo: removed.line_no, removedAt: removed.voided_at, reason: removed.void_reason },
    incoming: { grnNo, itemCode, grnQty: sheetQty },
  });
  return true;
}

/** p7: numbers released by the current sync run (one runSync at a time: isSyncRunning). */
const releaseRun = { count: 0, limitReported: false };
/** Per sheet run (keyed by its seenKeys set): ERP numbers whose release was refused (live / same document). */
const releaseRefusedByRun = new WeakMap<object, Set<string>>();

/**
 * p7 number release (sheet-doc-reconcile.ts releaseErpNumber): true when the ERP document that
 * held `erpNo` was a terminal (cancelled / rejected) different or automated-test document and
 * has just been renumbered '<no>-VOID-<id>', so the sheet row may be imported under the number.
 * False keeps the refusal. At most MAX_RELEASES_PER_RUN per run; one conflict past that.
 */
async function tryReleaseErpNumber(ctx: RowContext, kind: ReleaseKind, sheetNo: string, erpNo: string, fy: string | null): Promise<boolean> {
  let refused = releaseRefusedByRun.get(ctx.seenKeys);
  if (!refused) { refused = new Set(); releaseRefusedByRun.set(ctx.seenKeys, refused); }
  // p8: a number is released within its FY only (the held document of THAT FY is renamed).
  const key = `${kind}|${fy ?? ''}|${normalizeDocNo(erpNo)}`;
  if (refused.has(key)) return false;
  if (releaseRun.count >= MAX_RELEASES_PER_RUN) {
    if (!releaseRun.limitReported) {
      releaseRun.limitReported = true;
      ctx.undo.push(() => { releaseRun.limitReported = false; });
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: null, column: null, businessKey: 'ERP_NUMBER_RELEASE_LIMIT', severity: 'CONFLICT',
        code: 'ERP_NUMBER_RELEASE_LIMIT',
        message: `This sync run released ${MAX_RELEASES_PER_RUN} ERP-issued numbers to sheet documents, its limit; `
          + `${kind} ${sheetNo} and any further ones are refused as before and retried by the next run.`,
      });
    }
    return false;
  }
  const docKey = dk(ctx, kind === 'GRN' ? sheetNo.toUpperCase() : sheetNo);
  const res = await releaseErpNumber(ctx.tx, {
    kind, erpNo, sheetRows: ctx.docRows.get(docKey) ?? [], sheet: ctx.sheet, rowNumber: ctx.rowNumber, financialYear: fy,
  }, findItem);
  if (!res.released) {
    refused.add(key);
    ctx.undo.push(() => refused!.delete(key));
    return false;
  }
  releaseRun.count += 1;
  ctx.undo.push(() => { releaseRun.count -= 1; });
  const issued = erpNumbersByRun.get(ctx.seenKeys);
  const held = issued?.get(key);
  if (issued && held) {
    issued.delete(key);
    ctx.undo.push(() => issued.set(key, held));
  }
  ctx.outcome.updated += 1;
  return true;
}

/**
 * p10 (owner, 2026-12-04: "Indent Type is not being fetched"). A sheet-owned indent takes the Indent Type its
 * sheet rows state on EVERY run, not only when it is first imported: the Purchase FMS fills the type by hand
 * after the row is made (Step 2), so the first import often saw a blank. Once per document per run:
 *  - all non-blank type cells of the document name ONE type -> the header takes it (audited, GOOGLE_SYNC);
 *  - they name several -> nothing changes, a WARNING (INDENT_TYPE_MIXED) says which;
 *  - all blank -> the header keeps its type.
 * An ERP-made indent (created_by set) is never touched; a new header takes the row's type at its insert.
 */
/**
 * p11 (owner addendum, 2026-12-04): a sheet row matches a stored line by its EXACT item code. When the
 * sheet code is itself an Item Master code, a stored line found only through the description (another
 * code, same description: duplicate Item Master rows) is NOT the same item: the row is held as an
 * ITEM_CODE_FOLDED conflict naming both codes, and nothing is added or changed (the FMS check found
 * ZI/SS/0173 HTHBM8/SSHBM8 and ZI/SS/0301 folded this way). A sheet code that is not an Item Master
 * code still matches by description (the code column then often carries the description).
 * Answers the lines the row may match, or null when the row was reported and must stop.
 */
function exactCodeLines<T extends { item_code: string; item_id: number | null; line_no: number; pre_existing: boolean }>(
  ctx: RowContext, kind: 'Indent' | 'PO', docNo: string, itemCode: string, qty: unknown,
  known: { id: number; item_code: string } | null, lines: T[],
): T[] | null {
  const codeIsMaster = known !== null && known.item_code.trim().toUpperCase() === itemCode.trim().toUpperCase();
  if (!codeIsMaster) return lines;
  const exact = lines.filter((l) => l.item_code.trim().toUpperCase() === itemCode.trim().toUpperCase()
    || (l.item_id != null && Number(l.item_id) === Number(known.id)));
  // A same-description line this run added is a sibling item of the same document, not this one.
  const folded = lines.filter((l) => l.pre_existing && !exact.includes(l));
  if (exact.length > 0 || folded.length === 0) return exact;
  lines = folded;
  ctx.outcome.conflicts += 1;
  ctx.errors.push({
    sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: `${docNo} / ${itemCode}`,
    severity: 'CONFLICT', code: 'ITEM_CODE_FOLDED',
    message: `${kind} ${docNo}: the sheet lists item ${itemCode} (${qty}), but the ERP holds it as `
      + `${[...new Set(lines.map((l) => l.item_code))].join(', ')} (line ${lines.map((l) => l.line_no).join(', ')}), an item with the same `
      + 'description and another code. The line was probably stored under the wrong code; nothing was changed. '
      + 'Correct the line in the ERP (or the duplicate Item Master rows).',
    existing: { lines: lines.map((l) => ({ lineNo: l.line_no, itemCode: l.item_code })) },
    incoming: { itemCode, qty },
  });
  return null;
}

const typeKey = (t: string): string => t.trim().replace(/\s+/g, ' ').toUpperCase();
/** p12: the Indent Type categories (zolex_is_indent_category, migration 146; canonical names by typeKey), read once per run. */
const categoriesByRun = new WeakMap<object, Map<string, string>>();
async function indentCategories(ctx: RowContext): Promise<Map<string, string>> {
  let m = categoriesByRun.get(ctx.lookups);
  if (!m) {
    const rows = await txQuery<{ name: string }>(ctx.tx,
      `SELECT name FROM lookups WHERE category = 'INDENT_TYPE' AND deleted_at IS NULL AND zolex_is_indent_category(id)`);
    m = new Map(rows.map((r) => [typeKey(r.name), r.name]));
    categoriesByRun.set(ctx.lookups, m);
  }
  return m;
}

/**
 * The distinct Indent Types the sheet rows of one document state (blank and sheet errors left out).
 * p12: only an active category counts; the FMS's own words (Consumable, Non Consumable, New Requirement)
 * are not an Indent Type and never replace the category (zolex_fill_indent_categories, migration 146).
 */
async function sheetIndentTypes(ctx: RowContext, indentNo: string): Promise<Map<string, string>> {
  const categories = await indentCategories(ctx);
  const types = new Map<string, string>();
  for (const r of ctx.docRows.get(dk(ctx, indentNo)) ?? []) {
    const name = categories.get(typeKey(r.indentType ?? ''));
    if (name) types.set(typeKey(name), name);
  }
  return types;
}

async function syncSheetIndentType(ctx: RowContext, indentNo: string): Promise<void> {
  const doc = dk(ctx, indentNo);
  const onceKey = `indent-type|${doc}`;
  if (ctx.seenKeys.has(onceKey)) return;
  const types = await sheetIndentTypes(ctx, indentNo);
  if (types.size === 0) return;
  const header = await txQueryOne<{ id: number; type_name: string | null }>(
    ctx.tx,
    `SELECT h.id, l.name AS type_name
       FROM purchase_indent_headers h LEFT JOIN lookups l ON l.id = h.indent_type_id
      WHERE h.indent_no = $1 AND ($2::text IS NULL OR h.financial_year = $2) AND h.created_by IS NULL`,
    [indentNo, ctx.fy ?? null],
  );
  // No header yet: this row inserts it with its own cell; the document's next row checks again.
  if (!header) return;
  ctx.seenKeys.add(onceKey);
  ctx.undo.push(() => ctx.seenKeys.delete(onceKey));
  if (types.size > 1) {
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent Type', businessKey: indentNo,
      severity: 'WARNING', code: 'INDENT_TYPE_MIXED',
      message: `Indent ${indentNo}: its sheet rows name ${types.size} Indent Types (${[...types.values()].join(', ')}), `
        + `so the ERP keeps ${header.type_name ?? 'no type'}. One indent has one type: correct the sheet.`,
      existing: { indentType: header.type_name }, incoming: { indentTypes: [...types.values()] },
    });
    return;
  }
  const name = [...types.values()][0]!;
  if ((header.type_name ?? '').trim().toUpperCase() === name.toUpperCase()) return;
  const typeId = await ensureLookup(ctx.tx, ctx.lookups, 'INDENT_TYPE', name, { inactive: true });
  if (typeId === null) return;
  await ctx.tx.query('UPDATE purchase_indent_headers SET indent_type_id = $2, updated_at = now() WHERE id = $1', [header.id, typeId]);
  await auditIn(ctx.tx, {
    actor: SYSTEM_ACTOR, action: 'UPDATE', entity: 'purchase_indent', entityId: header.id, entityLabel: indentNo,
    source: 'GOOGLE_SYNC', before: { indentType: header.type_name }, after: { indentType: name },
    message: `Indent Type of ${indentNo} taken from the Google Sheet: ${header.type_name ?? 'none'} -> ${name}`,
  });
}

async function syncPurchaseIndentRow(ctx: RowContext): Promise<void> {
  const indentNo = (ctx.values.indent_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const qty = parseNumericInput(ctx.values.indent_qty);
  if (!indentNo && !itemCode) {
    ctx.outcome.skipped += 1;
    return;
  }
  // p12: a row the write-back appended for an ERP indent is never imported, also once the indent was
  // deleted in the ERP (its number then no longer reads as ERP-issued and the row would re-create it).
  if (indentNo && await writerOwnedRow(ctx, indentNo)) {
    ctx.outcome.skipped += 1;
    return;
  }
  if (indentNo && !itemCode) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: indentNo,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `Indent ${indentNo} row ${ctx.rowNumber} is missing Item Code.`,
      incoming: { indentNo },
    });
    return;
  }
  if (!indentNo && itemCode) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent No', businessKey: itemCode,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `Indent row ${ctx.rowNumber} for item "${itemCode}" is missing Indent Number.`,
      incoming: { itemCode },
    });
    return;
  }
  if (qty === null || Number(qty) <= 0) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent Qty', businessKey: `${indentNo} / ${itemCode}`,
      severity: 'WARNING', code: 'REQUIRED_FIELD_MISSING',
      message: `Indent ${indentNo} item "${itemCode}" on row ${ctx.rowNumber} has missing or non-positive quantity (${ctx.values.indent_qty ?? 'blank'}). Quarantined for review.`,
      incoming: { indentNo, itemCode, indentQty: ctx.values.indent_qty },
    });
    return;
  }
  const erpIndent = await erpIssuedNumber(ctx, 'INDENT', indentNo, ctx.fy ?? null);
  if (erpIndent && await ownDocumentMirrored(ctx, 'INDENT', indentNo, itemCode, qty)) return;
  if (erpIndent && !(await tryReleaseErpNumber(ctx, 'INDENT', indentNo, erpIndent.no, ctx.fy ?? null))) {
    refuseErpNumber(ctx, 'Indent', indentNo, erpIndent.no, 'Indent No', `${indentNo} / ${itemCode}`);
    return;
  }
  await syncSheetIndentType(ctx, indentNo);

  // 1. Already in the ERP? The line may be stored under the item master's code
  //    rather than the sheet's (see findItem), so it is matched by the resolved
  //    item as well as by the sheet's own code and description. Matching only the
  //    sheet code — and comparing the stored DESCRIPTION with that code — missed
  //    such lines, and every 15-minute scheduled sync appended them again
  //    (62 lines x 38 runs in production, 2026-10-14..16).
  const sheetDesc = (ctx.values.item_description ?? '').trim();
  // Some sheets carry the DESCRIPTION in the code column (Purchase Order: "Brown Corrugated
  // Box 330X330X215 5ply PB20" with a blank description) — so, like resolveOrCreateItem,
  // fall back to the code cell as the description.
  const known = await findItem(ctx.tx, itemCode, sheetDesc || itemCode);
  const existingLines = await txQuery<{
    id: number; indent_id: number; line_no: number; indent_qty: string; approved_qty: string | null;
    is_closed: boolean; status: string; created_by: number | null; requester_name: string | null;
    ordered_qty: string; item_code: string; item_id: number | null; pre_existing: boolean;
  }>(
    ctx.tx,
    `SELECT l.id, l.indent_id, l.line_no, l.indent_qty, l.approved_qty, l.item_code, l.item_id, (l.created_at < now()) AS pre_existing,
            l.is_closed, h.status, h.created_by, h.requester_name,
            COALESCE((SELECT SUM(pis.consumed_qty)
                        FROM po_indent_sources pis
                        JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
                        JOIN purchase_order_headers poh ON poh.id = pol.po_id
                       WHERE pis.indent_line_id = l.id AND poh.status <> 'CANCELLED'), 0)::text AS ordered_qty
       FROM purchase_indent_lines l
       JOIN purchase_indent_headers h ON h.id = l.indent_id
      WHERE h.indent_no = $1 AND ($5::text IS NULL OR h.financial_year = $5)
        AND (l.item_id = $2 OR upper(l.item_code) = upper($3) OR lower(l.item_description) = lower($3)
             OR ($4 <> '' AND lower(l.item_description) = lower($4)))
      ORDER BY l.line_no ASC, l.id ASC`,
    [indentNo, known?.id ?? null, itemCode, sheetDesc, ctx.fy ?? null],
  ).then((lines) => exactCodeLines(ctx, 'Indent', indentNo, itemCode, qty, known, lines));
  if (existingLines === null) return;

  // Backfill blank requester_name on sheet-imported headers non-destructively when the sheet provides it.
  const sheetRequesterName = (ctx.values.requested_by ?? '').trim();
  if (sheetRequesterName && existingLines.length > 0 && existingLines[0]!.created_by == null && !existingLines[0]!.requester_name) {
    const reqUser = await resolveUserByNameOrId(ctx.tx, sheetRequesterName);
    await ctx.tx.query(
      `UPDATE purchase_indent_headers
          SET requester_name = $2,
              requester_user_id = COALESCE(requester_user_id, $3),
              updated_at = now()
        WHERE id = $1 AND requester_name IS NULL`,
      [existingLines[0]!.indent_id, sheetRequesterName, reqUser?.id ?? null],
    );
  }

  // One indent can list the same item more than once (ZI/RM/0005: 150 and 300 Kg),
  // so rows and stored lines are matched one-for-one by quantity.
  const lineKey = `${dk(ctx, indentNo)}|${itemCode.toUpperCase()}`;
  const sheetSig = Number(qty).toFixed(4);
  const match = matchSheetLine(
    ctx,
    lineKey,
    sheetSig,
    existingLines.map((l) => Number(l.indent_qty).toFixed(4)),
  );
  if (match !== 'NEW') {
    if (match === 'CHANGED') {
      const target = existingLines.every((l) => l.created_by == null && l.status !== 'CANCELLED')
        ? pickLineToUpdate(ctx.docItemSigs.get(lineKey) ?? [], existingLines, (l) => Number(l.indent_qty).toFixed(4), ctx.updatedLineIds)
        : null;
      const sheetSigs = ctx.docItemSigs.get(lineKey) ?? [];
      if (target && !target.is_closed && Number(qty) >= Number(target.ordered_qty)) {
        const beforeQty = target.indent_qty;
        await ctx.tx.query(
          `UPDATE purchase_indent_lines
              SET indent_qty = $2,
                  approved_qty = CASE
                    WHEN approved_qty IS NULL THEN NULL
                    WHEN approved_qty = indent_qty THEN $2
                    ELSE LEAST(approved_qty, $2)
                  END,
                  updated_at = now()
            WHERE id = $1`,
          [target.id, qty],
        );
        await recomputeIndentClosure(ctx.tx, Number(target.indent_id));
        const lid = Number(target.id);
        ctx.updatedLineIds.add(lid);
        ctx.undo.push(() => ctx.updatedLineIds.delete(lid));
        await auditIn(ctx.tx, {
          actor: SYSTEM_ACTOR, action: 'UPDATE', entity: 'purchase_indent',
          entityId: Number(target.indent_id), entityLabel: indentNo,
          before: { indentLineId: lid, itemCode, indentQty: beforeQty },
          after: { indentLineId: lid, itemCode, indentQty: qty },
          source: 'GOOGLE_SYNC',
          message: `Synced updated indent quantity for ${indentNo} line ${target.line_no} (${itemCode}) from ${Number(beforeQty)} to ${Number(qty)}.`,
        });
        ctx.outcome.updated += 1;
        return;
      }
      // If the sheet has additional distinct lines beyond what the DB holds on a sheet-owned indent, insert the missing line.
      const extraRow = existingLines.every((l) => l.created_by == null && l.status !== 'CANCELLED')
        && sheetSigs.length > existingLines.length && !target;
      // p11: an extra row of an item is added only when none of the document's old lines has lost
      // its sheet row; otherwise the row most likely REPLACES that line (ZI/PM/0262: CPBML25RE
      // changed to CPBML95RE in the sheet kept the old line AND added a new one).
      const lostForExtra = extraRow ? await replacedLines(ctx, 'indent', indentNo) : [];
      if (extraRow && lostForExtra.length > 0) {
        ctx.outcome.conflicts += 1;
        ctx.errors.push({
          sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code',
          businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'ITEM_CHANGED',
          message: `Indent ${indentNo}: the sheet lists one more ${itemCode} row (${qty}) while its line(s) `
            + `${lostForExtra.map((l) => `${l.item_code} (${Number(l.qty)})`).join(', ')} are no longer in the sheet. The item was `
            + 'probably changed in the sheet, so nothing was added. Correct the indent in the ERP, or the sheet row.',
          existing: { lines: lostForExtra },
          incoming: { itemCode, indentQty: qty },
        });
        return;
      }
      if (extraRow) {
        // Fall through to insert this additional repeated line.
      } else {
        const held = existingLines.map((l) => l.indent_qty).join(', ');
        ctx.outcome.conflicts += 1;
        ctx.errors.push({
          sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent Qty',
          businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
          message: `Indent ${indentNo} line ${itemCode}: the sheet says ${qty} but the ERP holds ${held} (document is ${existingLines[0]!.status}). The ERP value has been kept.`,
          existing: { indentQty: held, status: existingLines[0]!.status },
          incoming: { indentQty: qty },
        });
        return;
      }
    } else {
      ctx.outcome.skipped += 1;
      return;
    }
  }

  // 1b. An item this indent does not hold yet. If one of its old lines has lost its
  //     sheet row, this row most likely replaces it: hold it for review, add nothing.
  if (existingLines.length === 0) {
    const lost = await replacedLines(ctx, 'indent', indentNo);
    if (lost.length > 0) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code',
        businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'ITEM_CHANGED',
        message: `Indent ${indentNo}: the sheet lists ${itemCode} (${qty}), which this indent does not hold, while its line(s) `
          + `${lost.map((l) => `${l.item_code} (${Number(l.qty)})`).join(', ')} are no longer in the sheet. The item was probably `
          + 'changed in the sheet, so nothing was added. Correct the indent in the ERP, or the sheet row.',
        existing: { lines: lost },
        incoming: { itemCode, indentQty: qty },
      });
      return;
    }
  }

  // 2. Resolve lookups
  const rawDate = ctx.values.date || ctx.values.source_date || '';
  const indentDate = parseSheetDate(rawDate);
  const rawTime = (ctx.values.time || ctx.values.source_time || '').trim();

  // p10: a blank cell takes the type the document's other rows state (one type only).
  // p11: when no row states one the indent has NO type (it used to be an invented "Consumable", migration 144);
  // syncSheetIndentType fills it once the sheet states it.
  const statedTypes = await sheetIndentTypes(ctx, indentNo);
  const indentTypeName = (ctx.values.indent_type ?? '').trim()
    || (statedTypes.size === 1 ? [...statedTypes.values()][0]! : '');
  // The Purchase FMS's own (historical) types are not Item Master column L types: an unseen one is
  // created switched off, kept for the indents that carry it (owner, 2026-12-01 evening).
  const indentTypeId = await ensureLookup(ctx.tx, ctx.lookups, 'INDENT_TYPE', indentTypeName, { inactive: true });

  const deptName = (ctx.values.department ?? '').trim();
  const departmentId = deptName ? (ctx.lookups.get(`DEPARTMENT:${deptName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'DEPARTMENT', deptName)) : null;

  const ccName = (ctx.values.cost_centre ?? '').trim();
  const costCentreId = ccName ? (ctx.lookups.get(`COST_CENTRE:${ccName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'COST_CENTRE', ccName)) : null;

  const uomRaw = (ctx.values.uom ?? '').trim() || 'NOS';
  const uomId = looksLikeUnit(uomRaw) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', uomRaw) : null;

  // 3. Resolve Header
  let header = await txQueryOne<{ id: number; status: string; created_by: number | null }>(
    ctx.tx,
    'SELECT id, status, created_by FROM purchase_indent_headers WHERE indent_no = $1 AND ($2::text IS NULL OR financial_year = $2)',
    [indentNo, ctx.fy ?? null],
  );
  // Never add a sheet line to a document the ERP made (cutover rule above).
  if (header?.created_by != null) {
    if (!(await ownDocumentMirrored(ctx, 'INDENT', indentNo, itemCode, parseNumericInput(ctx.values.indent_qty)))) refuseErpNumber(ctx, 'Indent', indentNo, indentNo, 'Indent No', `${indentNo} / ${itemCode}`);
    return;
  }
  if (!header) {
    // p8: never re-import a deleted document, nor duplicate lines another FY's header holds.
    const block = await tombstoneOf(ctx, 'indent', indentNo) ?? await fyGuard(ctx, 'indent', indentNo);
    if (block) { reportFyBlock(ctx, block, 'Indent No', `${indentNo} / ${itemCode}`); return; }
  }

  // Requested By: the sheet's name is kept as written; it is linked to a user only when it
  // names exactly one (domain/indent-line-approval.ts resolveUserByNameOrId), never guessed.
  const requesterName = (ctx.values.requested_by ?? '').trim();
  const requester = requesterName ? await resolveUserByNameOrId(ctx.tx, requesterName) : null;

  if (!header) {
    // Owner rule (2026-11-30): a sheet indent is never HOD-approved by being imported. The
    // header waits for its HOD (PENDING_APPROVAL); each line carries its own verdict below.
    const insH = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO purchase_indent_headers
         (indent_no, indent_date, indent_time, indent_type_id, department_id, cost_centre_id, remarks, status,
          requester_user_id, requester_name, financial_year)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING_APPROVAL', $8, $9, $10)
       RETURNING id`,
      // p8: dated the earliest row of its (FY, number) bucket, so chk_indent_fy always holds.
      [indentNo, ctx.docDate ?? indentDate, rawTime, indentTypeId, departmentId, costCentreId, (ctx.values.remarks ?? '').trim(),
        requester?.id ?? null, requesterName || null, ctx.fy ?? null],
    );
    header = { id: Number(insH!.id), status: 'PENDING_APPROVAL', created_by: null };
  }

  // Only a valid, verifiable approval by an authorised HOD approves the line (verifySheetApproval);
  // an empty, unknown or unverifiable sheet approval leaves it Pending HOD Approval.
  const sheetApproval = await verifySheetApproval(ctx.tx, {
    approval: ctx.values.indent_approval ?? '',
    approvedDate: ctx.values.approved_date ?? '',
    indentDate: String(indentDate ?? ''),
    departmentId,
    requesterUserId: requester?.id ?? null,
  });

  // 4. Resolve Item
  const itemDesc = (ctx.values.item_description ?? '').trim() || itemCode;
  const item = await resolveOrCreateItem(ctx.tx, itemCode, itemDesc, uomId);

  // 5. Insert Line
  const nextLineNo = (await txQueryOne<{ n: number }>(
    ctx.tx,
    'SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM purchase_indent_lines WHERE indent_id = $1',
    [header.id],
  ))?.n ?? 1;

  const itemSpec = (ctx.values.item_specification ?? '').trim();
  const insLine = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO purchase_indent_lines
       (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id,
        item_specification, department_id, cost_centre_id, remarks,
        approval_status, approved_qty, approval_decided_by, approval_decided_at, approval_reason, approval_authority, approval_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     RETURNING id`,
    [
      header.id, nextLineNo, item.id, item.itemCode, item.itemDescription,
      qty, uomId, itemSpec, departmentId, costCentreId, (ctx.values.remarks ?? '').trim(),
      sheetApproval.verified ? 'APPROVED' : 'PENDING_HOD',
      sheetApproval.verified ? qty : null,
      sheetApproval.verified ? sheetApproval.userId : null,
      sheetApproval.verified ? sheetApproval.decidedAt : null,
      sheetApproval.verified ? `Sheet approval by ${sheetApproval.name}` : sheetApproval.reason,
      sheetApproval.verified ? sheetApproval.authority : null,
      sheetApproval.verified ? 'SHEET_VERIFIED' : 'SHEET_IMPORT_UNVERIFIED',
    ],
  );
  await ctx.tx.query(
    `INSERT INTO indent_line_approvals (indent_line_id, indent_id, action, from_state, to_state, qty, reason, actor_user_id, authority, source)
     VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, 'GOOGLE_SYNC')`,
    [
      insLine!.id, header.id, sheetApproval.verified ? 'APPROVE' : 'MARK_PENDING',
      sheetApproval.verified ? 'APPROVED' : 'PENDING_HOD', qty,
      sheetApproval.verified ? `Verified sheet approval by ${sheetApproval.name}` : sheetApproval.reason,
      sheetApproval.verified ? sheetApproval.userId : null, sheetApproval.verified ? sheetApproval.authority : null,
    ],
  );

  ctx.outcome.inserted += 1;
}

const QTY_EPS = 0.0001;

/** The indent line a PO row draws from (owner rule 2, 2026-11-30; see syncPurchaseOrderRow step 6). */
export async function pickIndentLine(
  tx: Queryable,
  indentNo: string,
  itemId: number | null,
  itemCode: string,
  sheetIndentQty: string | null,
  qty: number,
  reserved?: ReadonlyMap<number, number>,
  po?: PoRef,
) {
  const found = await txQuery<{
    id: number; indent_id: number; line_no: number; indent_qty: string; ordered_qty: string; approval_state: string; approved_qty: string;
    fy: string; indent_date: string; header_status: string;
  }>(
    tx,
    `SELECT v.indent_line_id AS id, v.indent_id, v.line_no, v.indent_qty, v.ordered_qty, v.approval_state, v.approved_qty,
            h.financial_year AS fy, to_char(h.indent_date, 'YYYY-MM-DD') AS indent_date, h.status AS header_status
       FROM v_indent_line_balance v
       JOIN purchase_indent_headers h ON h.id = v.indent_id
      WHERE v.indent_no = $1 AND (v.item_id = $2 OR upper(v.item_code) = upper($3))
      ORDER BY v.line_no, v.indent_line_id`,
    [indentNo, itemId, itemCode],
  );
  // p8 rule R1: the indent number names ONE FY's indent (fy-rules.ts chooseIndentFy).
  const choice = chooseIndentFy(found.map((c) => ({ fy: c.fy, indentDate: c.indent_date, status: c.header_status })), po?.fy ?? null, po?.date ?? null);
  if ('ambiguous' in choice) return { indLine: null, candidates: [] as typeof found, ambiguousFy: choice.ambiguous };
  const candidates = 'fy' in choice ? found.filter((c) => c.fy === choice.fy) : [];
  const remOf = (c: { id: number; indent_qty: string; ordered_qty: string }) =>
    Math.max(0, Number(c.indent_qty) - Number(c.ordered_qty) - (reserved?.get(Number(c.id)) ?? 0));

  let pool = candidates;
  if (pool.length > 1 && sheetIndentQty !== null) {
    const byQty = pool.filter((c) => Number(c.indent_qty) === Number(sheetIndentQty));
    // Narrow by sheet's Indent qty only if at least one matching line still has open capacity,
    // or all lines are already full — prevents freezing on an already-filled line when a PO covers
    // another open line (or when the sheet FMS summed multiple lines into one cell).
    if (byQty.length > 0 && (byQty.some((c) => remOf(c) > QTY_EPS) || !pool.some((c) => remOf(c) > QTY_EPS))) {
      pool = byQty;
    }
  }
  const openPool = pool.filter((c) => remOf(c) > QTY_EPS);
  const work = openPool.length > 0 ? openPool : pool;
  const alike = work.length > 0 && work.every((c) => Number(c.indent_qty) === Number(work[0]!.indent_qty));
  const exactRem = openPool.find((c) => Math.abs(remOf(c) - Number(qty)) <= QTY_EPS);
  const totalOpen = openPool.reduce((sum, c) => sum + remOf(c), 0);
  const indLine = work.length === 1 ? work[0]!
    : exactRem ?? (alike ? (work.find((c) => remOf(c) + QTY_EPS >= Number(qty)) ?? work[0]!)
      : (openPool.length > 1 && Number(qty) + QTY_EPS >= totalOpen ? openPool[0]! : null));
  return { indLine, candidates, ambiguousFy: undefined as string[] | undefined };
}

/** p8: the FY and date of the PO a row belongs to (rule R1 reads them). */
interface PoRef { fy: string | null; date: string | null }
const poRefOf = (ctx: RowContext): PoRef => ({
  fy: ctx.fy ?? null, date: ctx.docDate ?? parseSheetDateOrNull(ctx.values.date || ctx.values.source_date || ''),
});

type IndentLinePick = NonNullable<Awaited<ReturnType<typeof pickIndentLine>>['indLine']>;

/**
 * Links PO line(s) of one PO + item to the indent lines its sheet rows name: one po_indent_sources
 * row per (PO line, indent line), distributing across multiple open indent lines of the same
 * item before over-allocating one line, never past a PO line's quantity. Returns links added.
 */
async function linkPoSources(
  ctx: RowContext, poNo: string, itemCode: string, itemId: number | null,
  lines: ReadonlyArray<{ id: number; po_qty: string | number }>, rows: readonly PoSheetRow[],
  opts: { reportMissing: boolean; recompute: boolean; pre?: ReadonlyMap<PoSheetRow, IndentLinePick> },
): Promise<number> {
  const ids = lines.map((l) => Number(l.id));
  const existing = await txQuery<{ po_line_id: number; indent_line_id: number; consumed_qty: string }>(
    ctx.tx,
    'SELECT po_line_id, indent_line_id, consumed_qty::text AS consumed_qty FROM po_indent_sources WHERE po_line_id = ANY($1::bigint[])',
    [ids],
  );
  const used = new Map<number, number>();
  const linked = new Set<number>();
  const indentReserved = new Map<number, number>();
  for (const e of existing) {
    const pid = Number(e.po_line_id);
    const ilid = Number(e.indent_line_id);
    const q = Number(e.consumed_qty);
    used.set(pid, (used.get(pid) ?? 0) + q);
    linked.add(ilid);
  }
  const roomOf = (l: { id: number; po_qty: string | number }) => Number(l.po_qty) - (used.get(Number(l.id)) ?? 0);
  const addedNow = new Map<number, number>();
  const touched = new Set<number>();
  let added = 0;

  const insertOrBumpLink = async (line: { id: number; po_qty: string | number }, pick: IndentLinePick, allocQty: number) => {
    const lid = Number(pick.id);
    const pid = Number(line.id);
    const again = addedNow.get(lid);
    if (again !== undefined) {
      const targetLine = lines.find((l) => Number(l.id) === again)!;
      if (roomOf(targetLine) + QTY_EPS < allocQty) return false;
      await ctx.tx.query(
        'UPDATE po_indent_sources SET consumed_qty = consumed_qty + $3 WHERE po_line_id = $1 AND indent_line_id = $2',
        [again, lid, allocQty],
      );
      used.set(again, (used.get(again) ?? 0) + allocQty);
      indentReserved.set(lid, (indentReserved.get(lid) ?? 0) + allocQty);
      return true;
    }
    if (linked.has(lid)) return false;
    await ctx.tx.query(
      `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (po_line_id, indent_line_id) DO NOTHING`,
      [pid, lid, pick.indent_id, allocQty],
    );
    used.set(pid, (used.get(pid) ?? 0) + allocQty);
    indentReserved.set(lid, (indentReserved.get(lid) ?? 0) + allocQty);
    addedNow.set(lid, pid);
    linked.add(lid);
    touched.add(Number(pick.indent_id));
    added += 1;
    return true;
  };

  for (const r of rows) {
    if (!r.indentNo) continue;
    const pre = opts.pre?.get(r);
    const { indLine, candidates, ambiguousFy } = pre
      ? { indLine: pre, candidates: [pre], ambiguousFy: undefined }
      : await pickIndentLine(ctx.tx, r.indentNo, itemId, itemCode, r.indentQty, r.qty, indentReserved, poRefOf(ctx));
    if (!indLine && ambiguousFy) {
      ctx.errors.push({
        sheet: ctx.sheet, row: r.row, column: 'Indent No', businessKey: `${poNo} / ${itemCode}`,
        severity: 'CONFLICT', code: 'PO_INDENT_AMBIGUOUS_FY',
        message: `PO ${poNo} names indent ${r.indentNo}, which the ERP holds for ${itemCode} in FY ${ambiguousFy.join(' and FY ')}; `
          + 'the PO date does not tell which year it draws on, so nothing was linked. Link it in the ERP.',
        incoming: { poNo, itemCode, poQty: r.qty, indentNo: r.indentNo, financialYears: ambiguousFy },
      });
      continue;
    }
    if (!indLine) {
      if (opts.reportMissing) {
        ctx.errors.push({
          sheet: ctx.sheet, row: r.row, column: 'Indent No', businessKey: `${poNo} / ${itemCode}`,
          severity: 'WARNING', code: candidates.length === 0 ? 'PO_INDENT_LINE_NOT_FOUND' : 'PO_INDENT_LINE_AMBIGUOUS',
          message: candidates.length === 0
            ? `PO ${poNo} names indent ${r.indentNo}, which has no line for ${itemCode}. The PO line was imported without an indent link.`
            : `PO ${poNo} names indent ${r.indentNo}, which has ${candidates.length} different lines for ${itemCode}; the sheet's Indent qty does not pick one. The PO line was imported without an indent link.`,
          incoming: { poNo, itemCode, poQty: r.qty, indentNo: r.indentNo, sheetIndentQty: r.indentQty },
        });
      }
      continue;
    }
    const remOf = (c: { id: number; indent_qty: string; ordered_qty: string }) =>
      Math.max(0, Number(c.indent_qty) - Number(c.ordered_qty) - (indentReserved.get(Number(c.id)) ?? 0));
    const openOtherLines = candidates.filter((c) => !linked.has(Number(c.id)) && remOf(c) > QTY_EPS);

    // Distribute across open indent lines when r.qty covers multiple lines of the same indent+item
    if (!pre && openOtherLines.length > 0 && r.qty > remOf(indLine) + QTY_EPS) {
      let left = Number(r.qty);
      for (const target of openOtherLines) {
        if (left <= QTY_EPS) break;
        const cap = Math.min(left, remOf(target));
        const poLine = lines.find((l) => roomOf(l) + QTY_EPS >= cap) ?? lines.find((l) => roomOf(l) > QTY_EPS);
        if (!poLine) break;
        const alloc = Math.min(cap, roomOf(poLine));
        if (alloc <= QTY_EPS) continue;
        await insertOrBumpLink(poLine, target, Number(alloc.toFixed(4)));
        left -= alloc;
      }
      if (left > QTY_EPS && openOtherLines[0]) {
        const poLine = lines.find((l) => roomOf(l) + QTY_EPS >= left) ?? lines.find((l) => roomOf(l) > QTY_EPS);
        if (poLine) {
          const alloc = Math.min(left, roomOf(poLine));
          if (alloc > QTY_EPS) await insertOrBumpLink(poLine, openOtherLines[0], Number(alloc.toFixed(4)));
        }
      }
      continue;
    }

    const lid = Number(indLine.id);
    const poLine = lines.find((l) => roomOf(l) + QTY_EPS >= r.qty);
    if (!poLine) continue;
    const ok = await insertOrBumpLink(poLine, indLine, r.qty);
    if (!ok) continue;
    const afterOrdered = Number(indLine.ordered_qty) + Number(r.qty);
    if (indLine.approval_state !== 'APPROVED' || afterOrdered > Number(indLine.approved_qty)) {
      ctx.errors.push({
        sheet: ctx.sheet, row: r.row, column: 'Indent No', businessKey: `${poNo} / ${itemCode}`,
        severity: 'WARNING', code: 'PO_AGAINST_UNAPPROVED_INDENT',
        message: `PO ${poNo} (${itemCode}, ${r.qty}) was imported against indent ${r.indentNo} line ${indLine.line_no}, which is `
          + (indLine.approval_state !== 'APPROVED'
            ? `not HOD-approved (${indLine.approval_state.replace(/_/g, ' ').toLowerCase()}).`
            : `approved for ${Number(indLine.approved_qty)} only (ordered ${afterOrdered}).`)
          + ' It is listed as an exception for purchase users; nothing was dropped.',
        incoming: { poNo, itemCode, poQty: r.qty, indentNo: r.indentNo, indentLineId: lid },
      });
    }
  }
  if (opts.recompute) for (const id of touched) await recomputeIndentClosure(ctx.tx, id);
  return added;
}

/**
 * p7: several Purchase Order rows of one SHEET-OWNED PO + item that name indents and state at
 * most one rate are ONE PO line covering several indent lines (the ERP's own representation:
 * PO form -> one line, one po_indent_sources row per indent line). Returns:
 *  - null: not such a group (one row, different rates, a row without an indent, an indent number
 *    the ERP holds, an ERP or cancelled PO), or a group the row-by-row import below handles as
 *    before p7: one line per row (as the importer made them until p7) whose quantities or rate
 *    the sheet changed, and a merged line the rows cannot be mapped onto that the sheet lowered
 *    or re-rated (each row then records VALUE_MISMATCH);
 *  - { insertQty, rate }: the PO + item is new to the ERP: insert ONE line of the rows' total;
 *  - 'DONE': handled here. A PO + item the ERP already holds keeps its line(s) and ids.
 *    When every row maps to its own source of these lines or to an indent line they do not draw
 *    from yet (applyMappedGroup), the lines and sources take the rows' quantities and rate (a
 *    quantity correction, a redistribution, a rate change, a new indent line), guarded as the
 *    single-row update is (open line, never below its received quantity); a guard that fails
 *    records VALUE_MISMATCH and changes nothing. Otherwise a total the sheet raised is added to
 *    the first open line only for rows that bring a new indent line, and a total still short
 *    afterwards is recorded as VALUE_MISMATCH (never silently skipped).
 */
async function resolvePoLineSheetAttrs(
  ctx: RowContext,
  uomRaw: string | null | undefined,
  gstPct: number | null | undefined,
  discountPct: number | null | undefined,
): Promise<{ uomId: number | null; gstPct: number | null; discountPct: number | null }> {
  const cleanUom = (uomRaw ?? '').trim();
  const uomId = cleanUom && looksLikeUnit(cleanUom) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', cleanUom) : null;
  return {
    uomId: uomId ?? null,
    gstPct: gstPct ?? null,
    discountPct: discountPct ?? null,
  };
}

async function applyPoLineMetaUpdate(
  ctx: RowContext,
  line: { id: number; uom_id: number | null; gst_pct: number; discount_pct: number; is_closed: boolean },
  attrs: { uomId: number | null; uomRaw?: string | null; gstPct: number | null; discountPct: number | null },
): Promise<boolean> {
  if (line.is_closed) return false;
  const skipNullNos = line.uom_id === null && (attrs.uomRaw ?? '').trim().toUpperCase() === 'NOS';
  const nextUom = attrs.uomId !== null && !skipNullNos && Number(attrs.uomId) !== Number(line.uom_id ?? 0)
    ? attrs.uomId : null;
  const nextGst = attrs.gstPct !== null && Math.abs(line.gst_pct - attrs.gstPct) > 0.005 ? attrs.gstPct : null;
  const nextDisc = attrs.discountPct !== null && Math.abs(line.discount_pct - attrs.discountPct) > 0.0005 ? attrs.discountPct : null;
  if (nextUom === null && nextGst === null && nextDisc === null) return false;
  await ctx.tx.query(
    `UPDATE purchase_order_lines
        SET uom_id = COALESCE($2, uom_id),
            gst_pct = COALESCE($3, gst_pct),
            gst_source = CASE WHEN $3 IS NOT NULL THEN 'MANUAL' ELSE gst_source END,
            discount_pct = COALESCE($4, discount_pct),
            updated_at = now()
      WHERE id = $1`,
    [line.id, nextUom, nextGst, nextDisc],
  );
  if (nextUom !== null) line.uom_id = nextUom;
  if (nextGst !== null) line.gst_pct = nextGst;
  if (nextDisc !== null) line.discount_pct = nextDisc;
  return true;
}

async function poGroupPlan(
  ctx: RowContext, poNo: string, itemCode: string, itemId: number | null,
  rows: readonly PoSheetRow[], groupRate: number | null | undefined,
  existingLines: ReadonlyArray<{
    id: number; po_id: number; line_no: number; po_qty: string; rate: string; discount_pct: string;
    uom_id: number | null; gst_pct: string; is_closed: boolean; status: string; created_by: number | null; received_qty: string;
  }>,
): Promise<'DONE' | { insertQty: number; rate: number } | null> {
  if (rows.length < 2 || groupRate === undefined) return null;
  if (rows.some((r) => !r.indentNo)) return null;
  if (existingLines.some((l) => l.created_by != null || l.status === 'CANCELLED')) return null;
  const po = poRefOf(ctx);
  for (const n of new Set(rows.map((r) => r.indentNo))) {
    const indFy = await namedIndentFy(ctx.tx, n, itemId, itemCode, po.fy, po.date) ?? po.fy;
    if (await erpIssuedNumber(ctx, 'INDENT', n, indFy)) return null;
  }
  const gKey = `pogrp|${dk(ctx, poNo)}|${itemCode.toUpperCase()}`;
  if (ctx.seenKeys.has(gKey)) { ctx.outcome.skipped += 1; return 'DONE'; }
  const claimGroup = () => {
    ctx.seenKeys.add(gKey);
    ctx.undo.push(() => ctx.seenKeys.delete(gKey));
  };
  const total = Number(rows.reduce((a, r) => a + r.qty, 0).toFixed(4));
  if (existingLines.length === 0) {
    claimGroup();
    return { insertQty: total, rate: groupRate ?? 0 };
  }
  const held = existingLines.reduce((a, l) => a + Number(l.po_qty), 0);
  const rateDiffers = groupRate !== null
    && existingLines.some((l) => Number(l.rate) !== 0 && Math.abs(Number(l.rate) - groupRate) > QTY_EPS);
  const groupAttrs = await resolvePoLineSheetAttrs(ctx, statedUom(rows), statedGst(rows), statedDiscount(rows));
  const lines: GroupLine[] = existingLines.map((l) => ({
    id: Number(l.id), po_qty: Number(l.po_qty), rate: Number(l.rate), discount_pct: Number(l.discount_pct ?? 0),
    uom_id: l.uom_id != null ? Number(l.uom_id) : null, gst_pct: Number(l.gst_pct ?? 0),
    is_closed: l.is_closed, line_no: l.line_no, received: Number(l.received_qty),
  }));

  if (existingLines.length >= rows.length) {
    // One line per row (as the importer made them until p7). A changed quantity or rate is the
    // row-by-row CHANGED update's job (pickLineToUpdate), exactly as before p7.
    const sortedRows = rows.map((r) => r.qty.toFixed(4)).sort();
    const sortedLines = lines.map((l) => l.po_qty.toFixed(4)).sort();
    const discDiffers = groupAttrs.discountPct !== null
      && lines.some((l) => Math.abs(l.discount_pct - groupAttrs.discountPct!) > 0.0005);
    if (rateDiffers || discDiffers || sortedRows.length !== sortedLines.length || sortedRows.some((q, i) => q !== sortedLines[i])) return null;
  } else {
    const map = await mapGroupRows(ctx, itemId, itemCode, rows, lines);
    if (map) {
      claimGroup();
      return applyMappedGroup(ctx, poNo, itemCode, itemId, Number(existingLines[0]!.po_id), rows, groupRate, lines, map, groupAttrs);
    }
    const singleOpen = existingLines.length === 1 && !lines[0]!.is_closed;
    if (!singleOpen && (held > total + QTY_EPS || rateDiffers)) return null;
  }
  claimGroup();

  let changed = false;
  if (held > total + QTY_EPS && lines.length === 1 && !lines[0]!.is_closed) {
    const target = lines[0]!;
    if (total < target.received - QTY_EPS) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Po qty', businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'VALUE_MISMATCH',
        message: `PO ${poNo} line ${itemCode}: the sheet's rows total ${total} but ${target.received} has already been received. The ERP value has been kept.`,
        existing: { poQty: held, received: target.received }, incoming: { poQty: total, rows: rows.map((r) => r.row) },
      });
      return 'DONE';
    }
    const existingSources = await txQuery<{ indent_id: number; consumed_qty: string }>(
      ctx.tx, 'SELECT indent_id, consumed_qty::text FROM po_indent_sources WHERE po_line_id = $1', [target.id],
    );
    const existingSourceSum = existingSources.reduce((a, s) => a + Number(s.consumed_qty), 0);
    if (existingSourceSum > total + QTY_EPS) {
      await ctx.tx.query('DELETE FROM po_indent_sources WHERE po_line_id = $1', [target.id]);
      for (const sid of new Set(existingSources.map((s) => Number(s.indent_id)))) {
        await recomputeIndentClosure(ctx.tx, sid);
      }
    }
    const before = target.po_qty;
    target.po_qty = total;
    await ctx.tx.query('UPDATE purchase_order_lines SET po_qty = $2, updated_at = now() WHERE id = $1', [target.id, target.po_qty]);
    await auditIn(ctx.tx, {
      actor: SYSTEM_ACTOR, action: 'UPDATE', entity: 'purchase_order', entityId: Number(existingLines[0]!.po_id), entityLabel: poNo,
      before: { poLineId: target.id, itemCode, poQty: before },
      after: { poLineId: target.id, itemCode, poQty: target.po_qty, sheetRows: rows.map((r) => ({ row: r.row, indentNo: r.indentNo, qty: r.qty })) },
      source: 'GOOGLE_SYNC',
      message: `Synced PO ${poNo} line ${target.line_no} (${itemCode}) from ${before} to ${target.po_qty}: the sheet's ${rows.length} rows total ${total}.`,
    });
    changed = true;
  } else if (held < total - QTY_EPS) {
    const target = lines.find((l) => !l.is_closed);
    if (!target) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Po qty', businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'VALUE_MISMATCH',
        message: `PO ${poNo} line ${itemCode}: the sheet's rows total ${total} but the ERP holds ${held} on closed line(s). The ERP value has been kept.`,
        existing: { poQty: held }, incoming: { poQty: total, rows: rows.map((r) => r.row) },
      });
      return 'DONE';
    }
    // Only rows that bring an indent line these PO lines do not draw from yet raise the quantity:
    // a row for an indent line already linked (or none the ERP holds) is the same order listed
    // twice as far as the ERP knows (ZI/SS/0308 MDEDI0013: two sheet rows, one ERP indent line).
    const linkedNow = new Set((await txQuery<{ indent_line_id: number }>(
      ctx.tx, 'SELECT indent_line_id FROM po_indent_sources WHERE po_line_id = ANY($1::bigint[])', [lines.map((l) => l.id)],
    )).map((r) => Number(r.indent_line_id)));
    const planned = new Map<number, number>();
    let adds = 0;
    for (const r of rows) {
      const { indLine } = await pickIndentLine(ctx.tx, r.indentNo, itemId, itemCode, r.indentQty, r.qty, planned, poRefOf(ctx));
      if (!indLine || linkedNow.has(Number(indLine.id))) continue;
      const lid = Number(indLine.id);
      linkedNow.add(lid);
      planned.set(lid, (planned.get(lid) ?? 0) + r.qty);
      adds += r.qty;
    }
    const delta = Number(Math.min(total - held, adds).toFixed(4));
    if (delta > QTY_EPS) {
      const before = target.po_qty;
      target.po_qty = Number((target.po_qty + delta).toFixed(4));
      await ctx.tx.query('UPDATE purchase_order_lines SET po_qty = $2, updated_at = now() WHERE id = $1', [target.id, target.po_qty]);
      await auditIn(ctx.tx, {
        actor: SYSTEM_ACTOR, action: 'UPDATE', entity: 'purchase_order', entityId: Number(existingLines[0]!.po_id), entityLabel: poNo,
        before: { poLineId: target.id, itemCode, poQty: before },
        after: { poLineId: target.id, itemCode, poQty: target.po_qty, sheetRows: rows.map((r) => ({ row: r.row, indentNo: r.indentNo, qty: r.qty })) },
        source: 'GOOGLE_SYNC',
        message: `Synced PO ${poNo} line ${target.line_no} (${itemCode}) from ${before} to ${target.po_qty}: the sheet lists it for ${rows.length} indent lines.`,
      });
      changed = true;
    }
  }
  if (rateDiffers && groupRate !== null && lines.length === 1 && !lines[0]!.is_closed) {
    const beforeRate = lines[0]!.rate;
    lines[0]!.rate = groupRate;
    await ctx.tx.query('UPDATE purchase_order_lines SET rate = $2, updated_at = now() WHERE id = $1', [lines[0]!.id, groupRate]);
    await auditIn(ctx.tx, {
      actor: SYSTEM_ACTOR, action: 'UPDATE', entity: 'purchase_order', entityId: Number(existingLines[0]!.po_id), entityLabel: poNo,
      before: { poLineId: lines[0]!.id, itemCode, rate: beforeRate },
      after: { poLineId: lines[0]!.id, itemCode, rate: groupRate },
      source: 'GOOGLE_SYNC',
      message: `Synced PO ${poNo} line ${lines[0]!.line_no} (${itemCode}) rate from ${beforeRate} to ${groupRate}.`,
    });
    changed = true;
  }
  if (groupRate !== null && groupRate > 0) {
    const zero = lines.filter((l) => l.rate === 0 && !l.is_closed).map((l) => l.id);
    if (zero.length > 0) {
      await ctx.tx.query('UPDATE purchase_order_lines SET rate = $2, updated_at = now() WHERE id = ANY($1::bigint[]) AND rate = 0', [zero, groupRate]);
      changed = true;
    }
  }
  for (const l of lines) {
    if (await applyPoLineMetaUpdate(ctx, l, groupAttrs)) changed = true;
  }
  if (await syncSheetPoHeaderMeta(ctx, Number(existingLines[0]!.po_id), null, statedPoType(rows) ?? statedIndentType(rows))) {
    changed = true;
  }
  const added = await linkPoSources(ctx, poNo, itemCode, itemId, lines, rows, { reportMissing: false, recompute: true });
  if (changed || added > 0) {
    await recomputePoStatuses(ctx.tx, [Number(existingLines[0]!.po_id)]);
    ctx.outcome.updated += 1;
  }
  const heldAfter = lines.reduce((a, l) => a + l.po_qty, 0);
  if (heldAfter < total - QTY_EPS) {
    // Never a silent skip: the rows say more than the ERP can take without guessing.
    ctx.outcome.conflicts += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Po qty', businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'VALUE_MISMATCH',
      message: `PO ${poNo} line ${itemCode}: the sheet's ${rows.length} rows total ${total} but the ERP holds ${Number(heldAfter.toFixed(4))}. `
        + 'Some rows name an indent line this PO already draws from (the same indent line listed twice) or one the ERP does not hold, '
        + 'so the ERP value has been kept. Correct the sheet rows or the PO in the ERP.',
      existing: { poQty: Number(heldAfter.toFixed(4)) },
      incoming: { poQty: total, rows: rows.map((r) => ({ row: r.row, indentNo: r.indentNo, qty: r.qty })) },
    });
  } else if (!changed && added === 0) {
    ctx.outcome.skipped += 1;
  }
  return 'DONE';
}

interface GroupLine {
  id: number; po_qty: number; rate: number; discount_pct: number; uom_id: number | null; gst_pct: number;
  is_closed: boolean; line_no: number; received: number;
}
interface GroupSource { id: number; po_line_id: number; indent_line_id: number; indent_id: number; consumed_qty: string; indent_no: string; indent_qty: string }
interface GroupMap {
  claims: Array<{ row: PoSheetRow; source: GroupSource }>;
  fresh: PoSheetRow[];
  pre: Map<PoSheetRow, IndentLinePick>;
}

/**
 * Maps every row of a held PO + item group onto the lines' state: a row claims an unclaimed
 * source of these lines for the indent it names (the sheet's Indent qty picks among several),
 * or brings an indent line these lines do not draw from yet. Null when the mapping is not
 * one-to-one (a row without such an indent line, two rows for one indent line, a source no row
 * claims) or a line's quantity is not exactly its sources' total: the rows cannot then say what
 * each line should hold.
 */
async function mapGroupRows(
  ctx: RowContext, itemId: number | null, itemCode: string, rows: readonly PoSheetRow[], lines: readonly GroupLine[],
): Promise<GroupMap | null> {
  const sources = await txQuery<GroupSource>(
    ctx.tx,
    `SELECT pis.id, pis.po_line_id, pis.indent_line_id, pis.indent_id, pis.consumed_qty::text AS consumed_qty,
            ih.indent_no, il.indent_qty::text AS indent_qty
       FROM po_indent_sources pis
       JOIN purchase_indent_lines il ON il.id = pis.indent_line_id
       JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
      WHERE pis.po_line_id = ANY($1::bigint[])
      ORDER BY pis.id`,
    [lines.map((l) => l.id)],
  );
  for (const l of lines) {
    const sum = sources.filter((s) => Number(s.po_line_id) === l.id).reduce((a, s) => a + Number(s.consumed_qty), 0);
    if (Math.abs(sum - l.po_qty) > QTY_EPS) return null;
  }
  const claimed = new Set<number>();
  const linked = new Set(sources.map((s) => Number(s.indent_line_id)));
  const chosen = new Set<number>();
  const map: GroupMap = { claims: [], fresh: [], pre: new Map() };
  for (const r of rows) {
    const mine = sources.filter((s) => !claimed.has(Number(s.id)) && s.indent_no.toUpperCase() === r.indentNo.toUpperCase());
    const pick = mine.length > 1 && r.indentQty !== null
      ? (mine.find((s) => Number(s.indent_qty) === Number(r.indentQty)) ?? mine[0])
      : mine[0];
    if (pick) {
      claimed.add(Number(pick.id));
      map.claims.push({ row: r, source: pick });
      continue;
    }
    const { indLine } = await pickIndentLine(ctx.tx, r.indentNo, itemId, itemCode, r.indentQty, r.qty, undefined, poRefOf(ctx));
    if (!indLine || linked.has(Number(indLine.id)) || chosen.has(Number(indLine.id))) return null;
    chosen.add(Number(indLine.id));
    map.fresh.push(r);
    map.pre.set(r, indLine);
  }
  if (claimed.size !== sources.length) return null;
  return map;
}

/** Brings a held, mapped PO + item group to the rows' quantities and rate (see poGroupPlan). */
async function applyMappedGroup(
  ctx: RowContext, poNo: string, itemCode: string, itemId: number | null, poId: number,
  rows: readonly PoSheetRow[], groupRate: number | null, lines: GroupLine[], map: GroupMap,
  groupAttrs: { uomId: number | null; gstPct: number | null; discountPct: number | null },
): Promise<'DONE'> {
  const target = new Map<number, number>(lines.map((l) => [l.id, 0]));
  for (const c of map.claims) target.set(Number(c.source.po_line_id), (target.get(Number(c.source.po_line_id)) ?? 0) + c.row.qty);
  const open = lines.find((l) => !l.is_closed);
  const freshQty = map.fresh.reduce((a, r) => a + r.qty, 0);
  if (freshQty > 0 && open) target.set(open.id, (target.get(open.id) ?? 0) + freshQty);
  const tq = (l: GroupLine) => Number((target.get(l.id) ?? 0).toFixed(4));
  const sourceChanges = map.claims.filter((c) => Math.abs(Number(c.source.consumed_qty) - c.row.qty) > QTY_EPS);
  const qtyChanged = lines.filter((l) => Math.abs(tq(l) - l.po_qty) > QTY_EPS);
  const rateChanged = groupRate !== null && groupRate > 0
    ? lines.filter((l) => l.rate !== 0 && Math.abs(l.rate - groupRate) > QTY_EPS) : [];
  const sourceLineIds = new Set(sourceChanges.map((c) => Number(c.source.po_line_id)));
  const blocked = (freshQty > 0 && !open)
    || [...qtyChanged, ...rateChanged].some((l) => l.is_closed || tq(l) < l.received - QTY_EPS)
    || lines.some((l) => sourceLineIds.has(l.id) && l.is_closed);
  if (blocked) {
    ctx.outcome.conflicts += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: qtyChanged.length > 0 || sourceChanges.length > 0 ? 'Po qty' : 'Rate/pc',
      businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'VALUE_MISMATCH',
      message: `PO ${poNo} line ${itemCode} differs from the sheet's ${rows.length} rows, but the line is closed or has received more `
        + 'than the sheet now orders. The ERP value has been kept.',
      existing: { lines: lines.map((l) => ({ lineNo: l.line_no, poQty: l.po_qty, rate: l.rate, received: l.received, closed: l.is_closed })) },
      incoming: { poQty: rows.reduce((a, r) => a + r.qty, 0), rate: groupRate, rows: rows.map((r) => ({ row: r.row, indentNo: r.indentNo, qty: r.qty })) },
    });
    return 'DONE';
  }

  const touchedIndents = new Set<number>();
  for (const c of sourceChanges) {
    await ctx.tx.query('UPDATE po_indent_sources SET consumed_qty = $2 WHERE id = $1', [c.source.id, c.row.qty]);
    touchedIndents.add(Number(c.source.indent_id));
  }
  const rateIds = new Set(rateChanged.map((l) => l.id));
  let changed = sourceChanges.length > 0;
  for (const l of lines) {
    const newQty = tq(l);
    const newRate = rateIds.has(l.id) ? groupRate! : l.rate;
    if (Math.abs(newQty - l.po_qty) <= QTY_EPS && newRate === l.rate) continue;
    await ctx.tx.query('UPDATE purchase_order_lines SET po_qty = $2, rate = $3, updated_at = now() WHERE id = $1', [l.id, newQty, newRate]);
    await auditIn(ctx.tx, {
      actor: SYSTEM_ACTOR, action: 'UPDATE', entity: 'purchase_order', entityId: poId, entityLabel: poNo,
      before: { poLineId: l.id, itemCode, poQty: l.po_qty, rate: l.rate },
      after: { poLineId: l.id, itemCode, poQty: newQty, rate: newRate, sheetRows: rows.map((r) => ({ row: r.row, indentNo: r.indentNo, qty: r.qty })) },
      source: 'GOOGLE_SYNC',
      message: `Synced PO ${poNo} line ${l.line_no} (${itemCode}) from ${l.po_qty} @ ${l.rate} to ${newQty} @ ${newRate}: `
        + `the sheet lists it for ${rows.length} indent lines.`,
    });
    l.po_qty = newQty;
    l.rate = newRate;
    changed = true;
  }
  if (groupRate !== null && groupRate > 0) {
    const zero = lines.filter((l) => l.rate === 0 && !l.is_closed).map((l) => l.id);
    if (zero.length > 0) {
      await ctx.tx.query('UPDATE purchase_order_lines SET rate = $2, updated_at = now() WHERE id = ANY($1::bigint[]) AND rate = 0', [zero, groupRate]);
      changed = true;
    }
  }
  for (const l of lines) {
    if (await applyPoLineMetaUpdate(ctx, l, groupAttrs)) changed = true;
  }
  if (await syncSheetPoHeaderMeta(ctx, poId, null, statedPoType(rows) ?? statedIndentType(rows))) {
    changed = true;
  }
  const added = map.fresh.length > 0
    ? await linkPoSources(ctx, poNo, itemCode, itemId, lines, map.fresh, { reportMissing: false, recompute: true, pre: map.pre })
    : 0;
  for (const id of touchedIndents) await recomputeIndentClosure(ctx.tx, id);
  if (changed || added > 0) {
    await recomputePoStatuses(ctx.tx, [poId]);
    ctx.outcome.updated += 1;
  } else {
    ctx.outcome.skipped += 1;
  }
  return 'DONE';
}

/**
 * p11 (owner addendum, 2026-12-04; FMS check: 45 sheet PO lines at rate 0 in the ERP, "ERP value kept").
 * A sheet-owned PO line (header created_by IS NULL) whose ERP rate is 0 takes the rate the sheet states
 * for it, with the sheet's discount and, when the ERP line has none, its GST; audited (GOOGLE_SYNC, old ->
 * new). Only a line of the same quantity (or the single line a multi-row group adds up to) is filled; a
 * non-zero ERP rate is never overwritten. The updated values are written back into `lines`, so the row then
 * matches its line and the old VALUE_MISMATCH issue closes as no longer reported.
 */
async function fillZeroPoRate(
  ctx: RowContext, poNo: string, itemCode: string, qty: unknown, sheetRate: number | string | null,
  sheetGst: number | null | undefined, discountPct: number, groupRows: readonly PoSheetRow[],
  lines: Array<{ id: number; po_id: number; line_no: number; po_qty: string; rate: string; discount_pct: string; gst_pct: string; created_by: number | null; status: string }>,
): Promise<void> {
  if (sheetRate === null || !(Number(sheetRate) > 0) || lines.length === 0) return;
  if (!lines.every((l) => l.created_by == null && l.status !== 'CANCELLED')) return;
  const groupTotal = groupRows.reduce((a, r) => a + r.qty, 0);
  const target = lines.find((l) => Number(l.rate) === 0 && !ctx.updatedLineIds.has(Number(l.id))
    && (Math.abs(Number(l.po_qty) - Number(qty)) < QTY_EPS
      || (lines.length === 1 && groupRows.length > 1 && Math.abs(Number(l.po_qty) - groupTotal) < QTY_EPS)));
  if (!target) return;
  const nextGst = Number(target.gst_pct ?? 0) === 0 && sheetGst != null && sheetGst > 0 ? sheetGst : null;
  const nextDisc = discountPct > 0 && Number(target.discount_pct ?? 0) === 0 ? discountPct : null;
  await ctx.tx.query(
    `UPDATE purchase_order_lines
        SET rate = $2,
            discount_pct = COALESCE($3, discount_pct),
            gst_pct = COALESCE($4, gst_pct),
            gst_source = CASE WHEN $4 IS NOT NULL THEN 'MANUAL' ELSE gst_source END,
            updated_at = now()
      WHERE id = $1 AND rate = 0`,
    [target.id, sheetRate, nextDisc, nextGst],
  );
  await auditIn(ctx.tx, {
    actor: SYSTEM_ACTOR, action: 'UPDATE', entity: 'purchase_order', entityId: Number(target.po_id), entityLabel: poNo,
    source: 'GOOGLE_SYNC',
    before: { poLineId: Number(target.id), itemCode, rate: target.rate, gstPct: target.gst_pct, discountPct: target.discount_pct },
    after: { poLineId: Number(target.id), itemCode, rate: Number(sheetRate), gstPct: nextGst ?? target.gst_pct, discountPct: nextDisc ?? target.discount_pct },
    message: `Rate of ${poNo} line ${target.line_no} (${itemCode}) was 0 in the ERP; taken from the Google Sheet: ${Number(sheetRate)}`
      + (nextGst !== null ? `, GST ${nextGst}%` : '') + '.',
  });
  target.rate = String(sheetRate);
  if (nextGst !== null) target.gst_pct = String(nextGst);
  if (nextDisc !== null) target.discount_pct = String(nextDisc);
  ctx.outcome.updated += 1;
}

async function syncPurchaseOrderRow(ctx: RowContext): Promise<void> {
  const poNo = (ctx.values.po_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const qty = parseNumericInput(ctx.values.po_qty);
  const { rate: statedRowRate, discountPct: rowDiscPct } = resolveSheetRate(
    ctx.values.rate, ctx.values.final_rate, ctx.values.discount_pct,
  );
  let rate: string | number = statedRowRate ?? 0;
  let discountPct: number = rowDiscPct;
  if (!poNo && !itemCode) {
    ctx.outcome.skipped += 1;
    return;
  }
  // p12: a row the write-back appended for an ERP PO is never imported, also once the PO was deleted.
  if (poNo && await writerOwnedRow(ctx, poNo)) {
    ctx.outcome.skipped += 1;
    return;
  }
  if (poNo && !itemCode) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: poNo,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `PO ${poNo} row ${ctx.rowNumber} is missing Item Code.`,
      incoming: { poNo },
    });
    return;
  }
  if (!poNo && itemCode) {
    // The PO tab lists every indent line: one still waiting for its PO has an indent number
    // and no PO number yet. That is the normal state of the sheet, not a missing field.
    if ((ctx.values.indent_no ?? '').trim()) {
      ctx.outcome.skipped += 1;
      return;
    }
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'PO No', businessKey: itemCode,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `PO row ${ctx.rowNumber} for item "${itemCode}" is missing PO Number.`,
      incoming: { itemCode },
    });
    return;
  }
  if (qty === null || Number(qty) <= 0) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'PO Qty', businessKey: `${poNo} / ${itemCode}`,
      severity: 'WARNING', code: 'REQUIRED_FIELD_MISSING',
      message: `PO ${poNo} item "${itemCode}" on row ${ctx.rowNumber} has missing or non-positive quantity (${ctx.values.po_qty ?? 'blank'}). Quarantined for review.`,
      incoming: { poNo, itemCode, poQty: ctx.values.po_qty },
    });
    return;
  }
  // A sheet PO naming an indent number the ERP issued cannot say which indent it means
  // (the sheet's own, refused below, or the ERP's): held for review, never linked. Checked
  // BEFORE a number release, so a PO number is released only for a row that will import.
  const namedIndent = (ctx.values.indent_no ?? '').trim();
  // p8: the indent number means the indent of the FY rule R1 picks (else the PO's own FY).
  const poRef = poRefOf(ctx);
  const known0 = namedIndent ? await findItem(ctx.tx, itemCode, (ctx.values.item_description ?? '').trim() || itemCode) : null;
  const namedFy = namedIndent ? (await namedIndentFy(ctx.tx, namedIndent, known0?.id ?? null, itemCode, poRef.fy, poRef.date) ?? poRef.fy) : null;
  const erpNamedIndent = namedIndent ? await erpIssuedNumber(ctx, 'INDENT', namedIndent, namedFy) : null;
  const erpPo = await erpIssuedNumber(ctx, 'PO', poNo, ctx.fy ?? null);
  if (erpPo && await ownDocumentMirrored(ctx, 'PO', poNo, itemCode, qty)) return;
  if (erpPo && (erpNamedIndent || !(await tryReleaseErpNumber(ctx, 'PO', poNo, erpPo.no, ctx.fy ?? null)))) {
    refuseErpNumber(ctx, 'PO', poNo, erpPo.no, 'Po no', `${poNo} / ${itemCode}`);
    return;
  }
  if (erpNamedIndent) { refuseErpNumber(ctx, 'Indent', namedIndent, erpNamedIndent.no, 'Indent No', `${poNo} / ${itemCode}`); return; }

  // 1. Already in the ERP? Same matching as indent lines (see syncPurchaseIndentRow).
  const sheetDesc = (ctx.values.item_description ?? '').trim();
  // Some sheets carry the DESCRIPTION in the code column (Purchase Order: "Brown Corrugated
  // Box 330X330X215 5ply PB20" with a blank description) — so, like resolveOrCreateItem,
  // fall back to the code cell as the description.
  const known = await findItem(ctx.tx, itemCode, sheetDesc || itemCode);
  const existingLines = await txQuery<{
    id: number; po_id: number; line_no: number; po_qty: string; rate: string; discount_pct: string;
    uom_id: number | null; gst_pct: string;
    tax_type: string | null; po_type_id: number | null; po_type_name: string | null; linked_qty: string;
    is_closed: boolean; status: string; created_by: number | null; received_qty: string;
    item_code: string; item_id: number | null; pre_existing: boolean;
  }>(
    ctx.tx,
    `SELECT l.id, l.po_id, l.line_no, l.po_qty, l.rate, l.discount_pct, l.item_code, l.item_id, (l.created_at < now()) AS pre_existing,
            l.uom_id, l.gst_pct,
            h.tax_type, h.po_type_id, lt.name AS po_type_name,
            COALESCE((SELECT SUM(pis.consumed_qty) FROM po_indent_sources pis WHERE pis.po_line_id = l.id), 0)::text AS linked_qty,
            l.is_closed, h.status, h.created_by,
            COALESCE((SELECT SUM(gl.grn_qty)
                        FROM grn_lines gl
                        JOIN grn_headers gh ON gh.id = gl.grn_id
                       WHERE gl.po_line_id = l.id AND gh.status <> 'CANCELLED'), 0)::text AS received_qty
       FROM purchase_order_lines l
       JOIN purchase_order_headers h ON h.id = l.po_id
       LEFT JOIN lookups lt ON lt.id = h.po_type_id
      WHERE h.po_no = $1 AND ($5::text IS NULL OR h.financial_year = $5)
        AND (l.item_id = $2 OR upper(l.item_code) = upper($3) OR lower(l.item_description) = lower($3)
             OR ($4 <> '' AND lower(l.item_description) = lower($4)))
      ORDER BY l.line_no ASC, l.id ASC`,
    [poNo, known?.id ?? null, itemCode, sheetDesc, ctx.fy ?? null],
  ).then((lines) => exactCodeLines(ctx, 'PO', poNo, itemCode, qty, known, lines));
  if (existingLines === null) return;

  const signature = (q: unknown, r: unknown, d: unknown = 0) =>
    `${Number(q).toFixed(4)}@${Number(r).toFixed(4)}@${Number(d ?? 0).toFixed(4)}`;
  const lineKey = `${dk(ctx, poNo)}|${itemCode.toUpperCase()}`;
  // p7: the FMS writes one row per indent LINE, so a PO + item drawn from several indents is on
  // several rows, often with the rate only on the first. A blank rate states no rate: it is the
  // rate the PO + item's other rows state, else that of the stored line it describes, and it
  // never sets a stored rate to 0 (it used to be read as 0 and reported as VALUE_MISMATCH).
  const groupRows = ctx.poGroups?.get(lineKey) ?? [];
  const groupRate = statedRate(groupRows);
  const groupDisc = statedDiscount(groupRows);
  if (discountPct === 0 && groupDisc) discountPct = groupDisc;
  const sameQtyLine = existingLines.find((l) => Number(l.po_qty) === Number(qty));
  if (statedRowRate === null) rate = groupRate ?? sameQtyLine?.rate ?? 0;
  const rateKnown = statedRowRate !== null || groupRate != null || sameQtyLine !== undefined;
  const sheetUomRaw = (ctx.values.uom ?? '').trim() || statedUom(groupRows) || '';
  const explicitUomId = sheetUomRaw && looksLikeUnit(sheetUomRaw)
    ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', sheetUomRaw)
    : null;
  const sheetGst = resolveSheetGstPct(ctx.values.gst, ctx.values.cgst, ctx.values.sgst) ?? statedGst(groupRows);
  await fillZeroPoRate(ctx, poNo, itemCode, qty, statedRowRate ?? groupRate ?? null, sheetGst, discountPct, groupRows, existingLines);
  // p7: such rows are ONE PO line covering several indent lines (as the ERP's own PO form makes
  // it: one line, one po_indent_sources row per indent line).
  const plan = await poGroupPlan(ctx, poNo, itemCode, known?.id ?? null, groupRows, groupRate, existingLines);
  if (plan === 'DONE') return;
  const sheetSig = signature(qty, rate, discountPct);
  const match = matchSheetLine(
    ctx,
    lineKey,
    sheetSig,
    existingLines.map((l) => signature(l.po_qty, l.rate, l.discount_pct)),
  );
  if (match !== 'NEW') {
    const existingLine = existingLines.find((l) =>
      Number(l.po_qty) === Number(qty) && Number(l.rate) === Number(rate) && Number(l.discount_pct ?? 0) === Number(discountPct))
      ?? existingLines[0]!;
    const qtyDiffers = Number(existingLine.po_qty) !== Number(qty);
    if (match === 'CHANGED') {
      const target = existingLines.every((l) => l.created_by == null && l.status !== 'CANCELLED')
        ? pickLineToUpdate(ctx.docItemSigs.get(lineKey) ?? [], existingLines, (l) => signature(l.po_qty, l.rate, l.discount_pct), ctx.updatedLineIds)
        : null;
      if (target && !target.is_closed && Number(qty) >= Number(target.received_qty)) {
        const beforeQty = target.po_qty;
        const beforeRate = target.rate;
        const nextDisc = parseNumericInput(ctx.values.discount_pct) ?? (discountPct || Number(target.discount_pct ?? 0));
        if (!rateKnown) rate = target.rate;
        await ctx.tx.query(
          `UPDATE purchase_order_lines
              SET po_qty = $2,
                  rate = $3,
                  discount_pct = $4,
                  uom_id = COALESCE($5, uom_id),
                  gst_pct = COALESCE($6, gst_pct),
                  gst_source = CASE WHEN $6 IS NOT NULL THEN 'MANUAL' ELSE gst_source END,
                  updated_at = now()
            WHERE id = $1`,
          [target.id, qty, rate, nextDisc, explicitUomId ?? null, sheetGst ?? null],
        );
        const linkedSources = await txQuery<{ id: number; indent_id: number; indent_no: string; indent_fy: string; indent_qty: string }>(
          ctx.tx,
          `SELECT pis.id, pis.indent_id, ih.indent_no, ih.financial_year AS indent_fy, il.indent_qty
             FROM po_indent_sources pis
             JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
             JOIN purchase_indent_lines il ON il.id = pis.indent_line_id
            WHERE pis.po_line_id = $1`,
          [target.id],
        );
        // p8: the linked indent must be the one the row names in the FY rule R1 resolves (excess PO qty included).
        if (linkedSources.length === 1
          && (!namedIndent || (linkedSources[0]!.indent_no === namedIndent && (!namedFy || linkedSources[0]!.indent_fy === namedFy)))) {
          await ctx.tx.query('UPDATE po_indent_sources SET consumed_qty = $2 WHERE id = $1', [linkedSources[0]!.id, qty]);
          await recomputeIndentClosure(ctx.tx, Number(linkedSources[0]!.indent_id));
        } else if (linkedSources.length === 0 && namedIndent) {
          await linkPoSources(ctx, poNo, itemCode, known?.id ?? null, [{ id: Number(target.id), po_qty: Number(qty) }], [{
            row: ctx.rowNumber, qty: Number(qty), rate: null, indentNo: namedIndent, indentQty: parseNumericInput(ctx.values.indent_qty),
          }], { reportMissing: false, recompute: true });
        }
        await syncSheetPoHeaderMeta(
          ctx, Number(target.po_id), null,
          (ctx.values.po_type ?? '').trim() || (ctx.values.indent_type ?? '').trim() || null,
        );
        await recomputePoStatuses(ctx.tx, [Number(target.po_id)]);
        const lid = Number(target.id);
        ctx.updatedLineIds.add(lid);
        ctx.undo.push(() => ctx.updatedLineIds.delete(lid));
        await auditIn(ctx.tx, {
          actor: SYSTEM_ACTOR, action: 'UPDATE', entity: 'purchase_order',
          entityId: Number(target.po_id), entityLabel: poNo,
          before: { poLineId: lid, itemCode, poQty: beforeQty, rate: beforeRate },
          after: { poLineId: lid, itemCode, poQty: qty, rate },
          source: 'GOOGLE_SYNC',
          message: `Synced updated PO quantity/rate for ${poNo} line ${target.line_no} (${itemCode}) from ${Number(beforeQty)} @ ${beforeRate} to ${Number(qty)} @ ${rate}.`,
        });
        ctx.outcome.updated += 1;
        return;
      }

      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: qtyDiffers ? 'Po qty' : 'Rate/pc',
        businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'VALUE_MISMATCH',
        message: `PO ${poNo} line ${itemCode} differs from the sheet (document is ${existingLine.status}). The ERP value has been kept.`,
        existing: { poQty: existingLine.po_qty, rate: existingLine.rate, status: existingLine.status },
        incoming: { poQty: qty, rate },
      });
    } else {
      let healed = false;
      if (existingLines.every((l) => l.created_by == null && l.status !== 'CANCELLED')) {
        if (!existingLine.is_closed) {
          const lineChanged = await applyPoLineMetaUpdate(
            ctx,
            {
              id: Number(existingLine.id),
              uom_id: existingLine.uom_id != null ? Number(existingLine.uom_id) : null,
              gst_pct: Number(existingLine.gst_pct ?? 0),
              discount_pct: Number(existingLine.discount_pct ?? 0),
              is_closed: existingLine.is_closed,
            },
            { uomId: explicitUomId ?? null, uomRaw: sheetUomRaw, gstPct: sheetGst ?? null, discountPct: null },
          );
          if (lineChanged) healed = true;
        }
        const rowPoType = (ctx.values.po_type ?? '').trim() || (ctx.values.indent_type ?? '').trim() || '';
        const needsHeaderMeta = existingLine.tax_type === null
          || (rowPoType !== '' && rowPoType.toLowerCase() !== 'standard'
            && (!existingLine.po_type_id || (existingLine.po_type_name ?? '').toLowerCase() === 'standard'));
        if (needsHeaderMeta && await syncSheetPoHeaderMeta(ctx, Number(existingLine.po_id), null, rowPoType || null)) {
          healed = true;
        }
        if (namedIndent) {
          const curUsed = existingLines.reduce((a, l) => a + Number(l.linked_qty), 0);
          const totalPoQty = existingLines.reduce((a, l) => a + Number(l.po_qty), 0);
          if (curUsed < totalPoQty - QTY_EPS) {
            const addedLinks = await linkPoSources(
              ctx, poNo, itemCode, known?.id ?? null, existingLines,
              [{ row: ctx.rowNumber, qty: Number(qty), rate: null, indentNo: namedIndent, indentQty: parseNumericInput(ctx.values.indent_qty) }],
              { reportMissing: false, recompute: true },
            );
            if (addedLinks > 0) healed = true;
          }
        }
      }
      if (healed) {
        await recomputePoStatuses(ctx.tx, [Number(existingLine.po_id)]);
        ctx.outcome.updated += 1;
      } else {
        ctx.outcome.skipped += 1;
      }
    }
    return;
  }

  // 1b. As for indents: an item this PO does not hold, while one of its old lines has
  //     lost its sheet row, is held for review rather than added beside it.
  if (existingLines.length === 0) {
    const lost = await replacedLines(ctx, 'po', poNo);
    if (lost.length > 0) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code',
        businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'ITEM_CHANGED',
        message: `PO ${poNo}: the sheet lists ${itemCode} (${qty} @ ${rate}), which this PO does not hold, while its line(s) `
          + `${lost.map((l) => `${l.item_code} (${Number(l.qty)})`).join(', ')} are no longer in the sheet. The item was probably `
          + 'changed in the sheet, so nothing was added. Correct the PO in the ERP, or the sheet row.',
        existing: { lines: lost },
        incoming: { itemCode, poQty: qty, rate },
      });
      return;
    }
  }

  // 2. Resolve lookups & dates
  const rawDate = ctx.values.date || ctx.values.source_date || '';
  const poDate = parseSheetDate(rawDate);
  const rawTime = (ctx.values.time || ctx.values.source_time || '').trim();

  const poTypeName = (ctx.values.po_type ?? '').trim() || statedPoType(groupRows) || (ctx.values.indent_type ?? '').trim() || statedIndentType(groupRows) || 'Standard';
  const poTypeId = await ensureLookup(ctx.tx, ctx.lookups, 'PO_TYPE', poTypeName);

  const rawSupplierCell = (ctx.values.supplier_name ?? '').trim() ? (ctx.values.supplier_name ?? '') : (ctx.values.supplier ?? '');
  const supRes = await resolveSheetSupplier(ctx.tx, rawSupplierCell, {
    allowHolder: true,
    jobId: ctx.jobId,
    actorNote: `${ctx.sheet} tab row ${ctx.rowNumber}, PO ${poNo}`,
  });
  const supplierId = supRes.supplierId ?? await resolveBlankSupplierHolder(ctx.tx, ctx.jobId);

  const uomRaw = sheetUomRaw || 'NOS';
  const uomId = looksLikeUnit(uomRaw) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', uomRaw) : null;

  const rawDeliv = ctx.values.delivery_date || ctx.values.expected_date || '';
  const deliveryDate = rawDeliv ? parseSheetDate(rawDeliv) : null;

  const indentNo = (ctx.values.indent_no ?? '').trim();

  // 3. Resolve Header
  let header = await txQueryOne<{ id: number; status: string; created_by: number | null }>(
    ctx.tx,
    'SELECT id, status, created_by FROM purchase_order_headers WHERE po_no = $1 AND ($2::text IS NULL OR financial_year = $2)',
    [poNo, ctx.fy ?? null],
  );
  if (header?.created_by != null) {
    if (!(await ownDocumentMirrored(ctx, 'PO', poNo, itemCode, parseNumericInput(ctx.values.po_qty)))) refuseErpNumber(ctx, 'PO', poNo, poNo, 'Po no', `${poNo} / ${itemCode}`);
    return;
  }
  if (!header) {
    // p8: never re-import a deleted document, nor duplicate lines another FY's header holds.
    const block = await tombstoneOf(ctx, 'po', poNo) ?? await fyGuard(ctx, 'po', poNo);
    if (block) { reportFyBlock(ctx, block, 'Po no', `${poNo} / ${itemCode}`); return; }
  }

  if (!header) {
    const sourceMode = indentNo ? 'INDENT' : 'DIRECT';
    const supTax = await txQueryOne<{ gst_no: string }>(ctx.tx, "SELECT COALESCE(gst_no, '') AS gst_no FROM suppliers WHERE id = $1", [supplierId]);
    const tax = resolvePoTaxType(supTax?.gst_no, await getCompanyGstNo(ctx));
    const insH = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO purchase_order_headers
         (po_no, po_date, po_time, po_type_id, supplier_id, source_mode, status, remarks, delivery_date, financial_year,
          tax_type, supplier_state_code, place_of_supply_state_code, supplier_source_value)
       VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7, $8, $9, $10, $11, $12, $13)
       RETURNING id`,
      // p8: dated the earliest row of its (FY, number) bucket, so chk_po_fy always holds.
      [
        poNo, ctx.docDate ?? poDate, rawTime, poTypeId, supplierId, sourceMode,
        (ctx.values.remarks ?? '').trim(), deliveryDate, ctx.fy ?? null,
        tax.taxType, tax.supplierStateCode, tax.placeOfSupplyStateCode, supRes.sourceValue,
      ],
    );
    header = { id: Number(insH!.id), status: 'OPEN', created_by: null };
    if (supRes.problem) {
      const proposed = supRes.candidates.length === 1 ? supRes.candidates[0]!.supplierId : null;
      await recordSupplierException(ctx.tx, {
        documentType: 'PO',
        poId: header.id,
        documentNo: poNo,
        originalSupplierId: supplierId,
        sourceValue: supRes.sourceValue,
        sourceRef: { sheet: ctx.sheet, row: ctx.rowNumber, jobId: ctx.jobId },
        reason: supRes.problem === 'BLANK' ? 'BLANK_SOURCE' : 'NO_MASTER_MATCH',
        assessment: proposed != null ? 'PROPOSED_SINGLE_SOURCE' : 'SUPPLIER_MAPPING_UNVERIFIED',
        evidence: supRes.candidates.map((c) => ({ candidateId: c.supplierId, code: c.code, name: c.name, why: c.why })),
        proposedSupplierId: proposed,
        detectedBy: 'SYNC',
      });
    }
  }

  // 4. Resolve Item
  const itemDesc = (ctx.values.item_description ?? '').trim() || itemCode;
  const item = await resolveOrCreateItem(ctx.tx, itemCode, itemDesc, uomId);
  const itemMeta = await txQueryOne<{ uom_id: number | null; gst_rate: string | null }>(
    ctx.tx, 'SELECT uom_id, gst_rate FROM items WHERE id = $1', [item.id],
  );
  const effectiveUomId = explicitUomId ?? itemMeta?.uom_id ?? uomId;
  let lineGstPct = 0;
  let lineGstSource: 'MANUAL' | 'ITEM_MASTER' | null = null;
  if (sheetGst !== null) {
    lineGstPct = sheetGst;
    lineGstSource = 'MANUAL';
  } else if (itemMeta?.gst_rate != null && Number(itemMeta.gst_rate) > 0) {
    lineGstPct = Number(itemMeta.gst_rate);
    lineGstSource = 'ITEM_MASTER';
  }

  // 5. Insert Line
  const nextLineNo = (await txQueryOne<{ n: number }>(
    ctx.tx,
    'SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM purchase_order_lines WHERE po_id = $1',
    [header.id],
  ))?.n ?? 1;

  const itemSpec = (ctx.values.item_specification ?? '').trim();
  const insL = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO purchase_order_lines
       (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate, discount_pct,
        gst_pct, gst_source, item_specification, delivery_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      header.id, nextLineNo, item.id, item.itemCode, item.itemDescription,
      plan ? plan.insertQty : qty, effectiveUomId, plan ? plan.rate : rate, discountPct,
      lineGstPct, lineGstSource, itemSpec, deliveryDate,
    ],
  );

  const poLineId = Number(insL!.id);

  // 6. Trace to the exact indent LINE (owner rule 2, 2026-11-30): never by indent number or item
  //    code alone. Among the indent's lines for this item, the sheet's "Indent qty" picks the line;
  //    lines that remain alike are interchangeable and the first with room for the quantity is
  //    used. No line, or no way to choose, links nothing and is reported. A link to a line that
  //    is not HOD-approved (or beyond its approved quantity) is imported - the PO exists - and
  //    flagged for purchase users (v_po_unapproved_indent_sources, sync issue log).
  //    p7: a PO line made for several rows (poGroupPlan) is traced for each of them.
  const linkRows: PoSheetRow[] = plan ? groupRows : [{
    row: ctx.rowNumber, qty: Number(qty), rate: null, indentNo, indentQty: parseNumericInput(ctx.values.indent_qty),
  }];
  await linkPoSources(ctx, poNo, itemCode, item.id, [{ id: poLineId, po_qty: plan ? plan.insertQty : Number(qty) }], linkRows, {
    reportMissing: true, recompute: Boolean(plan),
  });

  // 7. Link to any existing matching GRN lines
  await ctx.tx.query(
    `UPDATE grn_lines gl
        SET po_line_id = $1
       FROM grn_headers gh
      WHERE gh.id = gl.grn_id
        AND gl.po_line_id IS NULL
        -- migration 147: a line removed from its GRN is never linked again
        AND gl.voided_at IS NULL
        AND (gl.item_id = $2 OR upper(gl.item_code) = upper($3))
        AND (gh.remarks LIKE '%' || $4 || '%' OR gh.challan_no LIKE '%' || $4 || '%')
        -- p8 (rule R2): a GRN dated more than 30 days before this PO names another FY's PO.
        AND gh.grn_date >= (SELECT po_date FROM purchase_order_headers WHERE id = $5) - 30`,
    [poLineId, item.id, itemCode, poNo, header.id],
  );

  ctx.outcome.inserted += 1;
}

async function syncGrnRow(ctx: RowContext): Promise<void> {
  const grnNo = (ctx.values.grn_no ?? '').trim();
  const poNo = (ctx.values.po_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const sheetDesc = (ctx.values.item_description ?? '').trim();
  const qty = parseNumericInput(ctx.values.grn_qty);
  const rate = parseNumericInput(ctx.values.rate) ?? 0;

  if (!grnNo && !itemCode) {
    ctx.outcome.skipped += 1;
    return;
  }
  if (!grnNo || !itemCode || qty === null || Number(qty) <= 0) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet,
      row: ctx.rowNumber,
      column: !grnNo ? 'GRN No' : !itemCode ? 'Item Code' : 'Recieved Qty',
      businessKey: `${grnNo || 'No GRN'} / ${itemCode || 'No Item'}`,
      severity: 'WARNING',
      code: 'REQUIRED_FIELD_MISSING',
      message: `GRN row ${ctx.rowNumber}: missing required field (${!grnNo ? 'GRN No' : !itemCode ? 'Item Code' : 'Quantity'}).`,
    });
    return;
  }

  // 1. Resolve or create header
  let header = await txQueryOne<{ id: number; status: string; grn_no: string; grn_date: string; supplier_id: number; created_by: number | null }>(
    ctx.tx,
    `SELECT id, status, grn_no, grn_date::text AS grn_date, supplier_id, created_by FROM grn_headers
      WHERE upper(grn_no) = upper($1) AND ($2::text IS NULL OR financial_year = $2)`,
    [grnNo, ctx.fy ?? null],
  );

  if (header?.created_by != null) {
    if (await ownDocumentMirrored(ctx, 'GRN', grnNo, itemCode, qty)) return;
    if (await reportRemovedGrnLine(ctx, grnNo, itemCode, qty)) return;
    if (!(await tryReleaseErpNumber(ctx, 'GRN', grnNo, header.grn_no, ctx.fy ?? null))) {
      refuseErpNumber(ctx, 'GRN', grnNo, grnNo, 'GRN No', `${grnNo} / ${itemCode}`);
      return;
    }
    header = null;
  }

  const rawDate = ctx.values.date || ctx.values.source_date || '';
  // p8: the header is dated the earliest row of its (FY, number) bucket (chk_grn_fy holds).
  const grnDate = ctx.docDate ?? (parseSheetDate(rawDate) || '2026-10-13');
  const rawTime = (ctx.values.time || ctx.values.source_time || '').trim();

  if (!header) {
    // p8: never re-import a deleted document, nor duplicate lines another FY's header holds.
    const block = await tombstoneOf(ctx, 'grn', grnNo) ?? await fyGuard(ctx, 'grn', grnNo);
    if (block) { reportFyBlock(ctx, block, 'GRN No', `${grnNo} / ${itemCode}`); return; }
  }

  if (!header) {
    const rawSuppCell = (ctx.values.supplier_name ?? '').trim() ? (ctx.values.supplier_name ?? '') : (ctx.values.supplier ?? '');
    let fallbackPoSupplierId: number | null = null;
    if (!rawSuppCell.trim() && poNo && poNo !== '-' && poNo !== 'N/A') {
      const poRow = await txQueryOne<{ supplier_id: number }>(
        ctx.tx,
        `SELECT supplier_id FROM purchase_order_headers
          WHERE upper(po_no) = upper($1) AND status <> 'CANCELLED'
          ORDER BY (financial_year = $2) DESC, po_date DESC LIMIT 1`,
        [poNo, ctx.fy ?? null],
      );
      fallbackPoSupplierId = poRow ? Number(poRow.supplier_id) : null;
    }
    const supRes = await resolveSheetSupplier(ctx.tx, rawSuppCell, {
      fallbackSupplierId: fallbackPoSupplierId,
      allowHolder: true,
      jobId: ctx.jobId,
      actorNote: `${ctx.sheet} tab row ${ctx.rowNumber}, GRN ${grnNo}`,
    });
    const supplierId = supRes.supplierId ?? await resolveBlankSupplierHolder(ctx.tx, ctx.jobId);
    const grnTypeName = (ctx.values.grn_type ?? '').trim() || 'Standard';
    const grnTypeId = await ensureLookup(ctx.tx, ctx.lookups, 'GRN_TYPE', grnTypeName);
    const invoiceNo = (ctx.values.bill_no ?? '').trim() || (ctx.values.invoice_no ?? '').trim();
    const rawBillDate = ctx.values.bill_date || ctx.values.invoice_date || '';
    const invoiceDate = rawBillDate ? parseSheetDate(rawBillDate) : null;
    const vehicleNo = (ctx.values.vehicle_no ?? '').trim();
    const remarks = (ctx.values.remarks ?? '').trim() || 'Imported from Google Sheets source';

    const insH = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO grn_headers
         (grn_no, grn_date, grn_time, supplier_id, grn_type_id, invoice_no, invoice_date, vehicle_no, remarks, status, posted_at, qc_status,
          financial_year, supplier_source_value, source_job_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'POSTED', $10, 'NOT_APPLICABLE', $11, $12, $13)
       RETURNING id`,
      [grnNo, grnDate, rawTime, supplierId, grnTypeId, invoiceNo, invoiceDate, vehicleNo, remarks, `${grnDate}T00:00:00.000Z`, ctx.fy ?? null, supRes.sourceValue, ctx.jobId],
    );
    header = {
      id: Number(insH!.id),
      status: 'POSTED',
      grn_no: grnNo,
      grn_date: grnDate,
      supplier_id: supplierId,
      created_by: null,
    };
    if (supRes.problem) {
      const proposed = supRes.candidates.length === 1 ? supRes.candidates[0]!.supplierId : null;
      await recordSupplierException(ctx.tx, {
        documentType: 'GRN',
        grnId: header.id,
        documentNo: grnNo,
        originalSupplierId: supplierId,
        sourceValue: supRes.sourceValue,
        sourceRef: { sheet: ctx.sheet, row: ctx.rowNumber, jobId: ctx.jobId },
        reason: supRes.problem === 'BLANK' ? 'BLANK_SOURCE' : 'NO_MASTER_MATCH',
        assessment: proposed != null ? 'PROPOSED_SINGLE_SOURCE' : 'SUPPLIER_MAPPING_UNVERIFIED',
        evidence: supRes.candidates.map((c) => ({ candidateId: c.supplierId, code: c.code, name: c.name, why: c.why })),
        proposedSupplierId: proposed,
        detectedBy: 'SYNC',
      });
    }
  }

  // 2. Resolve Item
  const known = await findItem(ctx.tx, itemCode, sheetDesc || itemCode);
  const uomRaw = (ctx.values.uom ?? '').trim() || 'NOS';
  const uomId = looksLikeUnit(uomRaw) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', uomRaw) : null;
  const itObj = known ?? await resolveOrCreateItem(ctx.tx, itemCode, sheetDesc || itemCode, uomId);
  const itemId = itObj.id;
  const itCode = 'itemCode' in itObj ? itObj.itemCode : itObj.item_code;
  const itDesc = 'itemDescription' in itObj ? itObj.itemDescription : itObj.item_description;

  // Check existing lines on this sheet-owned GRN; support repeated item rows cleanly (e.g. different POs or batches).
  const existingLines = await txQuery<{ id: number; grn_qty: string; po_no: string | null }>(
    ctx.tx,
    `SELECT gl.id, gl.grn_qty, poh.po_no
       FROM grn_lines gl
       LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
      WHERE gl.grn_id = $1
        AND (gl.item_id = $2 OR upper(gl.item_code) = upper($3) OR lower(gl.item_description) = lower($3)
             OR ($4 <> '' AND lower(gl.item_description) = lower($4)))
      ORDER BY gl.line_no ASC, gl.id ASC`,
    [header.id, itemId, itemCode, sheetDesc],
  );

  const grnLineKey = `${dk(ctx, grnNo.toUpperCase())}|${itemCode.toUpperCase()}`;
  const cleanPo = poNo && poNo !== '-' && poNo !== 'N/A' ? poNo.toUpperCase() : '';
  const grnSig = (q: unknown, p: string) => `${Number(q).toFixed(4)}@${p}`;
  const grnMatch = matchSheetLine(
    ctx,
    grnLineKey,
    grnSig(qty, cleanPo),
    existingLines.map((l) => grnSig(l.grn_qty, (l.po_no ?? '').toUpperCase())),
  );
  if (grnMatch !== 'NEW') {
    if (grnMatch === 'CHANGED') {
      const sheetSigs = ctx.docItemSigs.get(grnLineKey) ?? [];
      // Also allow match on quantity alone if the PO link was missing at initial import time.
      const matchedWithoutPo = existingLines.some((l) => Math.abs(Number(l.grn_qty) - Number(qty)) <= 0.0001 && !l.po_no);
      if (matchedWithoutPo) {
        ctx.outcome.skipped += 1;
        return;
      }
      // If the sheet lists more lines for this GRN + item than DB imported, insert the missing repeated line.
      if (sheetSigs.length > existingLines.length) {
        // Fall through to insert this additional GRN line.
      } else {
        const erpQty = existingLines.map((l) => Number(l.grn_qty)).join(', ');
        ctx.outcome.conflicts += 1;
        ctx.errors.push({
          sheet: ctx.sheet, row: ctx.rowNumber, column: 'Recieved Qty',
          businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
          message: `GRN ${grnNo} line ${itemCode}: the sheet records ${Number(qty)} received but the ERP holds ${erpQty}. The ERP value has been kept.`,
          existing: { receivedQty: erpQty },
          incoming: { grnQty: Number(qty) },
        });
        return;
      }
    } else {
      ctx.outcome.skipped += 1;
      return;
    }
  }

  // 3. Resolve PO Line if poNo provided
  let poLineId: number | null = null;
  let resolvedRate = rate;
  if (poNo && poNo !== '-' && poNo !== 'N/A') {
    // p7: one rule for insert and re-link (resolveGrnPoLine): exact item, then the line whose
    // open quantity covers the receipt, then the lowest line number; never a cancelled PO.
    // p8 rule R2: the PO of the FY the row's 'P.o Date' names (resolveGrnPoLineFy). A receipt
    // whose PO is of another FY, or of FYs it cannot tell apart, is imported unlinked and held.
    // A receipt above the PO line's open quantity is linked (owner 3-Dec: GRN qty > PO qty is allowed).
    const poDateRaw = (ctx.values.po_date ?? '').trim() || null;
    const res = await resolveGrnPoLineFy(ctx.tx, {
      poNo, itemId: Number(itemId), itemCode, qty: Number(qty),
      poDateRaw, poDateFy: tryFinancialYearOf(parseSheetDateOrNull(poDateRaw)), grnDate: String(header.grn_date).slice(0, 10),
    });
    if (res && 'hold' in res) {
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Po No', businessKey: `${grnNo} / ${itemCode}`,
        severity: 'CONFLICT', code: res.hold, message: `GRN ${grnNo} (${itemCode}) ${res.message}`,
        incoming: { grnNo, poNo, poDate: poDateRaw, itemCode, grnQty: Number(qty) },
      });
    }
    const poLine = res && 'line' in res ? res.line : null;
    if (poLine) {
      poLineId = poLine.id;
      const poRate = Number(poLine.final_rate);
      if (poRate > 0) resolvedRate = poRate;
      await ctx.tx.query('UPDATE grn_headers SET po_id = COALESCE(po_id, $2) WHERE id = $1', [header.id, poLine.po_id]);
    }
  }

  // 4. Line Number
  const nextLineNo = (await txQueryOne<{ n: number }>(
    ctx.tx,
    'SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM grn_lines WHERE grn_id = $1',
    [header.id],
  ))?.n ?? 1;

  // 5. QC requirement check
  const itemRow = await txQueryOne<{ qc_required: boolean }>(
    ctx.tx,
    'SELECT qc_required FROM items WHERE id = $1',
    [itemId],
  );
  const isQcRequired = Boolean(itemRow?.qc_required);

  // 6. Insert Line
  const insL = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO grn_lines
       (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, invoice_qty, uom_id, rate,
        accepted_qty, rejected_qty, qc_required, remarks)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      header.id, nextLineNo, poLineId, itemId, itCode, itDesc,
      toQty(qty), uomId, resolvedRate,
      isQcRequired ? null : toQty(qty),
      isQcRequired ? null : 0,
      isQcRequired,
      (ctx.values.remarks ?? '').trim(),
    ],
  );
  const lineId = Number(insL!.id);

  // 7. Postings: QC Inspection vs Stock Inward
  if (isQcRequired) {
    const suppRow = await txQueryOne<{ supplier_name: string }>(
      ctx.tx,
      'SELECT supplier_name FROM suppliers WHERE id = $1',
      [header.supplier_id],
    );
    await ctx.tx.query(
      `INSERT INTO qc_inspections
         (grn_id, grn_line_id, grn_no, item_id, item_code, item_name, supplier_id, supplier_name,
          received_qty, accepted_qty, rejected_qty, uom_id, uom_code, status, remarks)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0, $10, COALESCE((SELECT code FROM lookups WHERE id = $10), ''), 'PENDING_QC', 'Awaiting quality inspection')`,
      [
        header.id, lineId, grnNo, itemId, itCode, itDesc,
        header.supplier_id, suppRow?.supplier_name ?? '', toQty(qty), uomId,
      ],
    );
    await ctx.tx.query("UPDATE grn_headers SET qc_status = 'PENDING_QC', updated_at = now() WHERE id = $1", [header.id]);
  } else {
    const mlnNo = await nextMln(ctx.tx);
    await ctx.tx.query(
      `INSERT INTO grn_line_mlns
         (mln_no, grn_line_id, grn_id, item_id, sr_no, qty, uom_id, issued_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [mlnNo, lineId, header.id, itemId, nextLineNo, toQty(qty), uomId, `${grnDate}T00:00:00.000Z`],
    );

    const itemLocked = await txQueryOne<{ live_stock_qty: string }>(
      ctx.tx,
      'SELECT live_stock_qty FROM items WHERE id = $1 FOR UPDATE',
      [itemId],
    );
    const newBal = toQty(dec(itemLocked?.live_stock_qty ?? 0).plus(dec(qty)));
    await ctx.tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [itemId, newBal]);

    await ctx.tx.query(
      `INSERT INTO stock_ledger
         (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, mln_no, po_line_id,
          supplier_id, inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_at)
       VALUES ($1, 'GRN_INWARD', 'GRN', $2, $3, $4, $5, $6, $7, $8, 0, $9, $10, $11, $12)`,
      [
        itemId, header.id, grnNo, lineId, mlnNo, poLineId,
        header.supplier_id, toQty(qty), newBal, uomId, grnDate, `${grnDate}T00:00:00.000Z`,
      ],
    );
  }

  ctx.outcome.inserted += 1;
}

/**
 * Brings purchase_order_headers.status in line with v_po_header_balance's derived
 * status (DRAFT / CANCELLED / SHORT_CLOSED are never changed by the view). Only the
 * headers whose status actually differs are written — it used to rewrite every PO's
 * updated_at on every 15-minute run. Optionally limited to some POs.
 */
export async function recomputePoStatuses(tx: Queryable, poIds?: number[]): Promise<number> {
  const rows = await txQuery<{ id: number }>(
    tx,
    `UPDATE purchase_order_headers poh
        SET status = hb.derived_status,
            updated_at = now()
       FROM v_po_header_balance hb
      WHERE hb.po_id = poh.id
        AND poh.status NOT IN ('CANCELLED', 'SHORT_CLOSED')
        AND poh.status IS DISTINCT FROM hb.derived_status
        AND ($1::bigint[] IS NULL OR poh.id = ANY($1::bigint[]))
      RETURNING poh.id`,
    [poIds ?? null],
  );
  return rows.length;
}

async function reconcilePurchaseOrdersPostSync(ctx: { tx: Queryable; outcome: SheetOutcome }): Promise<void> {
  await recomputePoStatuses(ctx.tx);
}

/**
 * Owner rule (2026-12-01): a PO's type is its indents' Indent Type, stored once in
 * purchase_order_headers.indent_type_id. A sheet PO whose linked indents all carry ONE type gets
 * it; a PO linked to no indent, to an untyped indent or to indents of several types is never
 * guessed: it stays unclassified and is listed (PO_TYPE_UNCLASSIFIED, once while it stays so).
 * The tab's own "PO Type" stays in po_type_id as legacy history.
 */
async function classifySheetPurchaseOrders(ctx: {
  tx: Queryable; outcome: SheetOutcome; errors: ErrorRecord[]; sheet: string;
}): Promise<void> {
  const rows = await txQuery<{
    id: number; po_no: string; fy: string; current_type_id: number | null;
    n_sources: number; n_types: number; untyped: boolean; type_id: number | null; types: string | null; all_category: boolean;
  }>(
    ctx.tx,
    `SELECT p.id, p.po_no, p.financial_year AS fy, p.indent_type_id AS current_type_id,
            count(pis.indent_id)::int AS n_sources,
            count(DISTINCT ih.indent_type_id)::int AS n_types,
            COALESCE(bool_or(pis.indent_id IS NOT NULL AND ih.indent_type_id IS NULL), FALSE) AS untyped,
            min(ih.indent_type_id) AS type_id,
            COALESCE(bool_and(zolex_is_indent_category(ih.indent_type_id)) FILTER (WHERE pis.indent_id IS NOT NULL), FALSE) AS all_category,
            string_agg(DISTINCT l.name, ', ' ORDER BY l.name) AS types
       FROM purchase_order_headers p
       LEFT JOIN purchase_order_lines pol ON pol.po_id = p.id
       LEFT JOIN po_indent_sources pis ON pis.po_line_id = pol.id
       LEFT JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
       LEFT JOIN lookups l ON l.id = ih.indent_type_id
      WHERE p.created_by IS NULL
      GROUP BY p.id, p.po_no, p.financial_year, p.indent_type_id
      ORDER BY p.po_no, p.financial_year`,
  );
  // p12 review: the PO's type is no longer written here. zolex_fill_indent_categories (migration 146), run after
  // every sync, gives a PO without a category its number series' category first, else its indents' one category
  // (SS POs only an SS-family one), logged and audited; a PO that already has a category is never re-typed.
  for (const r of rows.filter((x) => x.current_type_id == null && !(x.n_types === 1 && !x.untyped && x.all_category))) {
    const why = r.n_sources === 0 ? 'is linked to no indent'
      : r.n_types > 1 ? `draws from indents of ${r.n_types} Indent Types (${r.types})`
        : r.n_types === 1 && !r.untyped ? 'draws from indents whose type is not an Indent Type category'
          : 'draws from an indent that has no Indent Type';
    ctx.errors.push({
      // p8: one issue per (FY, number) PO; FY 2026-27 keys unchanged (fyBusinessKey).
      sheet: ctx.sheet, row: null, column: 'Indent Type', businessKey: fyBusinessKey(r.po_no, r.fy), severity: 'WARNING', code: 'PO_TYPE_UNCLASSIFIED',
      message: `PO ${r.po_no} ${why}, so it has no Indent Type in the ERP (its type is its indents' Indent Type). ` +
        'Its PO Type from the sheet is kept as history.',
    });
  }
}

/** The ERP GRN a store-sheet GRN number also names, when it is a different receipt. */
interface ReusedGrn {
  grnNo: string;
  status: string;
  items: string[];
}

/**
 * The ERP's GRN of a sheet GRN number, when it is a DIFFERENT receipt: none of the sheet's
 * rows under that number matches any line of it (by the resolved item, the code or the
 * description, as reconcileTransactionalSheet matches a row). The store sheet and the ERP's
 * GRN screen both continue the register series, so one number can name two receipts: on
 * 2026-11-22 ZG/CM/230, ZG/PM/467 and ZG/SS/1259 did, and their sheet rows were reported as
 * missing from the ERP. A GRN that shares an item with the sheet's rows is the same receipt,
 * and its other rows stay MISSING_IN_ERP. Null when the number is not reused.
 */
async function grnNumberReused(ctx: RowContext, grnNo: string): Promise<ReusedGrn | null> {
  const key = dk(ctx, grnNo.toUpperCase());
  const cached = ctx.reusedGrns.get(key);
  if (cached !== undefined) return cached;
  const held = await txQuery<{ grn_no: string; status: string; item_id: number | null; item_code: string | null; item_description: string | null }>(
    ctx.tx,
    `SELECT g.grn_no, g.status, gl.item_id, gl.item_code, gl.item_description
       FROM grn_headers g
       LEFT JOIN grn_lines gl ON gl.grn_id = g.id
      WHERE upper(g.grn_no) = upper($1) AND ($2::text IS NULL OR g.financial_year = $2)
      ORDER BY g.id, gl.line_no`,
    [grnNo, ctx.fy ?? null],
  );
  let reused: ReusedGrn | null = null;
  if (held.length > 0) {
    const lines = held.filter((l) => l.item_code !== null);
    let shared = false;
    for (const r of ctx.docRows.get(key) ?? []) {
      if (!r.code) continue;
      const it = await findItem(ctx.tx, r.code, r.desc || r.code);
      const code = r.code.toUpperCase();
      const text = r.code.toLowerCase();
      const desc = r.desc.toLowerCase();
      shared = lines.some((l) => (it !== null && l.item_id !== null && Number(l.item_id) === Number(it.id))
        || (l.item_code ?? '').toUpperCase() === code
        || (l.item_description ?? '').toLowerCase() === text
        || (desc !== '' && (l.item_description ?? '').toLowerCase() === desc));
      if (shared) break;
    }
    if (!shared) {
      reused = {
        grnNo: held[0]!.grn_no,
        status: [...new Set(held.map((l) => l.status))].join(', '),
        items: [...new Set(lines.map((l) => l.item_code!))],
      };
    }
  }
  ctx.reusedGrns.set(key, reused);
  return reused;
}

/**
 * Transactional sheets (Purchase Indent / Purchase Order / GRN).
 *
 * Requisition and GRN are reconciled against ERP numbers.
 */
async function reconcileTransactionalSheet(
  ctx: RowContext, entity: 'purchase_indents' | 'purchase_orders' | 'grns' | 'requisitions',
): Promise<void> {
  if (entity === 'requisitions') {
    // Requisition is architecturally independent of the Indent/PO/GRN chain
    // (SRS: a material REQUEST, not a purchase document) but gets the exact
    // same treatment: the sheet is compared against the ERP's own numbers,
    // never used to create or mutate a requisition. HOD Approval Status /
    // Issue Slip No / Issue Date / Issued Qty are ERP-derived (v_requisition_
    // line_balance, migration 015) and are read here for the conflict
    // message only — never written back into that derivation.
    const requisitionNo = (ctx.values.requisition_no ?? '').trim();
    const itemCode = (ctx.values.item_code ?? '').trim();
    if (!requisitionNo || !itemCode) { ctx.outcome.skipped += 1; return; }
    // One verdict per requisition + item: the rows of an item listed twice are summed
    // (sheetTotals) and compared with the ERP's lines together. Comparing each row with
    // the first matching line flagged RN-0034 SA005 (48 and 12 on both sides) as 12 vs 48.
    const key = `${requisitionNo.toUpperCase()}|${itemCode.toUpperCase()}`;
    if (ctx.seenKeys.has(`req|${key}`)) { ctx.outcome.skipped += 1; return; }
    ctx.seenKeys.add(`req|${key}`);
    const total = ctx.sheetTotals.get(key);
    const qty = total === undefined ? null : Number(total.toFixed(4));

    const line = await txQueryOne<{ lines: number; requested_qty: string; issued_qty: string; hod_status: string; status: string }>(
      ctx.tx,
      `SELECT COUNT(*)::int AS lines, SUM(v.requested_qty) AS requested_qty, SUM(v.issued_qty) AS issued_qty,
              MIN(hb.hod_status) AS hod_status, MIN(h.status) AS status
         FROM requisition_lines l
         JOIN requisition_headers h ON h.id = l.requisition_id
         JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
         JOIN v_requisition_header_balance hb ON hb.requisition_id = h.id
        WHERE h.requisition_no = $1 AND upper(l.item_code) = upper($2)`,
      [requisitionNo, itemCode],
    );

    if (!line || Number(line.lines) === 0) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Requisition No',
        businessKey: `${requisitionNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
        message: `Requisition ${requisitionNo} line for ${itemCode} exists in the sheet but not in the ERP. Requisitions are not created by sync — raise it through the Requisition screen if it is genuine.`,
        incoming: { requisitionNo, itemCode, requisitionQty: qty },
      });
      return;
    }
    if (qty !== null && Math.abs(Number(line.requested_qty) - qty) > 0.0001) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Requisition Qty',
        businessKey: `${requisitionNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `Requisition ${requisitionNo} line ${itemCode}: the sheet asks for ${qty} in total but the ERP holds ${Number(line.requested_qty)} over ${line.lines} line(s) ` +
          `(HOD status ${line.hod_status}, document is ${line.status}). The ERP value has been kept — requested quantity is never overwritten by a spreadsheet.`,
        existing: { requestedQty: line.requested_qty, issuedQty: line.issued_qty, hodStatus: line.hod_status, status: line.status },
        incoming: { requisitionQty: qty },
      });
      return;
    }
    ctx.outcome.skipped += 1;
    return;
  }

  if (entity === 'purchase_indents') {
    const indentNo = (ctx.values.indent_no ?? '').trim();
    const itemCode = (ctx.values.item_code ?? '').trim();
    const qty = parseNumericInput(ctx.values.indent_qty);
    if (!indentNo && !itemCode) { ctx.outcome.skipped += 1; return; }
    if (!indentNo || !itemCode || qty === null || Number(qty) <= 0) {
      ctx.outcome.rejected += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: !indentNo ? 'Indent No' : !itemCode ? 'Item Code' : 'Indent Qty',
        businessKey: `${indentNo || 'No Indent'} / ${itemCode || 'No Item'}`, severity: 'WARNING', code: 'REQUIRED_FIELD_MISSING',
        message: `Indent row ${ctx.rowNumber}: missing required field (${!indentNo ? 'Indent No' : !itemCode ? 'Item Code' : 'Quantity'}).`,
      });
      return;
    }

    const line = await txQueryOne<{ indent_qty: string; status: string }>(
      ctx.tx,
      `SELECT l.indent_qty, h.status
         FROM purchase_indent_lines l
         JOIN purchase_indent_headers h ON h.id = l.indent_id
        WHERE h.indent_no = $1 AND upper(l.item_code) = upper($2) AND ($3::text IS NULL OR h.financial_year = $3)`,
      [indentNo, itemCode, ctx.fy ?? null],
    );

    if (!line) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent No',
        businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
        message: `Indent ${indentNo} line for ${itemCode} exists in the sheet but not in the ERP. Transactional documents are not created by sync — raise it through the Purchase Indent screen if it is genuine.`,
        incoming: { indentNo, itemCode, indentQty: qty },
      });
      return;
    }
    if (qty !== null && Number(line.indent_qty) !== Number(qty)) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent Qty',
        businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `Indent ${indentNo} line ${itemCode}: the sheet says ${qty} but the ERP holds ${line.indent_qty} (document is ${line.status}). The ERP value has been kept.`,
        existing: { indentQty: line.indent_qty, status: line.status },
        incoming: { indentQty: qty },
      });
      return;
    }
    ctx.outcome.skipped += 1;
    return;
  }

  if (entity === 'purchase_orders') {
    const poNo = (ctx.values.po_no ?? '').trim();
    const itemCode = (ctx.values.item_code ?? '').trim();
    const qty = parseNumericInput(ctx.values.po_qty);
    const rate = parseNumericInput(ctx.values.rate);
    if (!poNo && !itemCode) { ctx.outcome.skipped += 1; return; }
    if (!poNo || !itemCode || qty === null || Number(qty) <= 0) {
      ctx.outcome.rejected += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: !poNo ? 'PO No' : !itemCode ? 'Item Code' : 'PO Qty',
        businessKey: `${poNo || 'No PO'} / ${itemCode || 'No Item'}`, severity: 'WARNING', code: 'REQUIRED_FIELD_MISSING',
        message: `PO row ${ctx.rowNumber}: missing required field (${!poNo ? 'PO No' : !itemCode ? 'Item Code' : 'Quantity'}).`,
      });
      return;
    }

    const line = await txQueryOne<{ po_qty: string; rate: string; status: string }>(
      ctx.tx,
      `SELECT l.po_qty, l.rate, h.status
         FROM purchase_order_lines l
         JOIN purchase_order_headers h ON h.id = l.po_id
        WHERE h.po_no = $1 AND upper(l.item_code) = upper($2) AND ($3::text IS NULL OR h.financial_year = $3)`,
      [poNo, itemCode, ctx.fy ?? null],
    );

    if (!line) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Po no',
        businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
        message: `PO ${poNo} line for ${itemCode} exists in the sheet but not in the ERP. Purchase orders are not created by sync — raise it through the Purchase Order screen if it is genuine.`,
        incoming: { poNo, itemCode, poQty: qty, rate },
      });
      return;
    }
    const qtyDiffers = qty !== null && Number(line.po_qty) !== Number(qty);
    const rateDiffers = rate !== null && Number(line.rate) !== Number(rate);
    if (qtyDiffers || rateDiffers) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: qtyDiffers ? 'Po qty' : 'Rate/pc',
        businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'VALUE_MISMATCH',
        message: `PO ${poNo} line ${itemCode} differs from the sheet (document is ${line.status}). The ERP value has been kept — purchase orders are commercial commitments and are never overwritten by a spreadsheet.`,
        existing: { poQty: line.po_qty, rate: line.rate, status: line.status },
        incoming: { poQty: qty, rate },
      });
      return;
    }
    ctx.outcome.skipped += 1;
    return;
  }

  // GRN
  const grnNo = (ctx.values.grn_no ?? '').trim();
  const poNo = (ctx.values.po_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const qty = parseNumericInput(ctx.values.grn_qty);
  // p8: the FY of the PO the row names (its 'P.o Date', rule R2), carried on the issue so the
  // receipt evidence (purchase-order/receipt-evidence.ts) counts it on that FY's PO only.
  const poFy = tryFinancialYearOf(parseSheetDateOrNull(ctx.values.po_date ?? ''));
  const poFyPart = poFy ? { poFy } : {};

  // The store's GRNs were imported from this very tab under their own numbers
  // (ZG/SS/0001 ...), and almost none carries a PO link: their POs are not in the
  // ERP, and many rows say '-' for the PO. Matching only through PO lines reported
  // 6,486 of the tab's 6,953 rows as 'missing in the ERP' on every run (2026-10-16),
  // receipts the ERP does hold. So a row with a GRN number is compared with the ERP
  // GRN of that number, the item matched as on the indent and PO tabs; only a row
  // without a GRN number falls back to PO + item below.
  if (grnNo && itemCode) {
    const key = `${dk(ctx, grnNo.toUpperCase())}|${itemCode.toUpperCase()}`;
    if (ctx.seenKeys.has(`grn|${key}`)) { ctx.outcome.skipped += 1; return; }
    ctx.seenKeys.add(`grn|${key}`);
    const sheetDesc = (ctx.values.item_description ?? '').trim();
    const known = await findItem(ctx.tx, itemCode, sheetDesc || itemCode);
    const held = await txQueryOne<{ lines: number; posted_qty: string; statuses: string | null }>(
      ctx.tx,
      `SELECT COUNT(*)::int AS lines,
              COALESCE(SUM(gl.grn_qty) FILTER (WHERE g.status = 'POSTED'), 0) AS posted_qty,
              string_agg(DISTINCT g.status, ', ') AS statuses
         FROM grn_lines gl
         JOIN grn_headers g ON g.id = gl.grn_id
        WHERE upper(g.grn_no) = upper($1) AND ($5::text IS NULL OR g.financial_year = $5)
          AND (gl.item_id = $2 OR upper(gl.item_code) = upper($3) OR lower(gl.item_description) = lower($3)
               OR ($4 <> '' AND lower(gl.item_description) = lower($4)))`,
      [grnNo, known?.id ?? null, itemCode, sheetDesc, ctx.fy ?? null],
    );
    const sheetQty = ctx.sheetTotals.get(key) ?? Number(qty ?? 0);
    if (!held || Number(held.lines) === 0) {
      ctx.outcome.conflicts += 1;
      // The ERP may hold this number for another receipt altogether (grnNumberReused).
      const reused = await grnNumberReused(ctx, grnNo);
      if (reused) {
        const erpItems = reused.items.length === 0 ? 'no lines'
          : reused.items.slice(0, 5).join(', ') + (reused.items.length > 5 ? ` and ${reused.items.length - 5} more` : '');
        ctx.errors.push({
          sheet: ctx.sheet, row: ctx.rowNumber, column: 'GRN No',
          businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT', code: 'GRN_NUMBER_REUSED',
          message: `GRN ${grnNo} in the store sheet is a different receipt from the ERP's ${reused.grnNo} (different items: `
            + `this row lists ${itemCode}, the ERP's GRN holds ${erpItems}). One of them needs its own number.`,
          existing: { grnNo: reused.grnNo, status: reused.status, items: reused.items },
          // The same shape as a MISSING_IN_ERP line's: the receipt is still one the ERP does not hold.
          incoming: { grnNo, poNo, ...poFyPart, itemCode, grnQty: sheetQty },
        });
        return;
      }
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'GRN No',
        businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
        message: `GRN ${grnNo} line ${itemCode} (${sheetQty}) is in the sheet but not in the ERP. Goods receipts are not created by sync — post it through the GRN screen if it is genuine.`,
        incoming: { grnNo, poNo, ...poFyPart, itemCode, grnQty: sheetQty },
      });
      return;
    }
    if (Math.abs(Number(held.posted_qty) - sheetQty) > 0.0001) {
      // A line the ERP removed from this GRN (migration 147) is reported as that, not as a mismatch.
      if (Number(held.posted_qty) === 0 && await reportRemovedGrnLine(ctx, grnNo, itemCode, sheetQty)) return;
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Recieved Qty',
        businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `GRN ${grnNo} line ${itemCode}: the sheet records ${sheetQty} received but the ERP holds ${Number(held.posted_qty)} (GRN status ${held.statuses ?? 'unknown'}). The ERP value has been kept.`,
        existing: { receivedQty: held.posted_qty, status: held.statuses },
        incoming: { grnQty: sheetQty },
      });
      return;
    }
    ctx.outcome.skipped += 1;
    return;
  }

  if (!poNo || !itemCode) { ctx.outcome.skipped += 1; return; }

  // Joined through each LINE's own po_line_id, not the GRN header's po_id —
  // a GRN spanning several purchase orders (GRN reconstruction) leaves the
  // header po_id NULL/ambiguous, so matching per-line is what stays correct
  // for a specific PO + item combination.
  const received = await txQueryOne<{ received_qty: string }>(
    ctx.tx,
    `SELECT COALESCE(SUM(gl.grn_qty), 0) AS received_qty
       FROM grn_lines gl
       JOIN grn_headers g ON g.id = gl.grn_id AND g.status = 'POSTED'
       JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       JOIN purchase_order_headers h ON h.id = pol.po_id
      WHERE h.po_no = $1 AND upper(gl.item_code) = upper($2)
        -- p8: the PO of the FY the row's 'P.o Date' names, when it names one.
        AND ($3::text IS NULL OR h.financial_year = $3)`,
    [poNo, itemCode, poFy],
  );

  const erpQty = Number(received?.received_qty ?? 0);
  if (qty !== null && erpQty === 0 && Number(qty) > 0) {
    ctx.outcome.conflicts += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Grn qty',
      businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
      message: `The sheet records a receipt of ${qty} for PO ${poNo} / ${itemCode} but the ERP has none. Goods receipts are not created by sync — post it through the GRN screen if it is genuine.`,
      incoming: { poNo, ...poFyPart, itemCode, grnQty: qty },
    });
    return;
  }
  ctx.outcome.skipped += 1;
}

async function syncRequisitionRow(ctx: RowContext): Promise<void> {
  const reqNo = (ctx.values.requisition_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const rawReqQty = parseNumericInput(ctx.values.requisition_qty);
  const rawIssuedQty = parseNumericInput(ctx.values.issued_qty);
  const qty = (rawReqQty !== null && Number(rawReqQty) > 0) ? rawReqQty : (rawIssuedQty !== null && Number(rawIssuedQty) > 0) ? rawIssuedQty : null;

  if (!reqNo && !itemCode) {
    ctx.outcome.skipped += 1;
    return;
  }
  if (!reqNo || !itemCode || qty === null || Number(qty) <= 0) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet,
      row: ctx.rowNumber,
      column: !reqNo ? 'Requisition No' : !itemCode ? 'Item Code' : 'Requisition Qty',
      businessKey: `${reqNo || 'No Requisition'} / ${itemCode || 'No Item'}`,
      severity: 'WARNING',
      code: 'REQUIRED_FIELD_MISSING',
      message: `Requisition row ${ctx.rowNumber}: missing required field (${!reqNo ? 'Requisition No' : !itemCode ? 'Item Code' : 'Quantity'}).`,
    });
    return;
  }

  const erpReq = await erpIssuedNumber(ctx, 'REQUISITION', reqNo, null);
  if (erpReq) {
    refuseErpNumber(ctx, 'Requisition', reqNo, erpReq.no, 'Requisition No', `${reqNo} / ${itemCode}`);
    return;
  }

  // 1. Resolve Item & UOM
  const sheetDesc = (ctx.values.item_name ?? ctx.values.item_description ?? '').trim();
  const uomRaw = (ctx.values.uom ?? '').trim() || 'NOS';
  const uomId = looksLikeUnit(uomRaw) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', uomRaw) : null;
  const item = await resolveOrCreateItem(ctx.tx, itemCode, sheetDesc || itemCode, uomId);

  // 2. Already in ERP? De-duplication check
  const existingLines = await txQuery<{ id: number; requested_qty: string; status: string }>(
    ctx.tx,
    `SELECT l.id, l.requested_qty, h.status
       FROM requisition_lines l
       JOIN requisition_headers h ON h.id = l.requisition_id
      WHERE h.requisition_no = $1
        AND (l.item_id = $2 OR upper(l.item_code) = upper($3) OR lower(l.item_description) = lower($3)
             OR ($4 <> '' AND lower(l.item_description) = lower($4)))`,
    [reqNo, item.id, itemCode, sheetDesc],
  );

  const match = matchSheetLine(
    ctx,
    `${reqNo}|${itemCode.toUpperCase()}`,
    Number(qty).toFixed(4),
    existingLines.map((l) => Number(l.requested_qty).toFixed(4)),
  );
  if (match !== 'NEW') {
    if (match === 'CHANGED') {
      const held = existingLines.map((l) => l.requested_qty).join(', ');
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Requisition Qty',
        businessKey: `${reqNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `Requisition ${reqNo} line ${itemCode}: the sheet says ${qty} but the ERP holds ${held} (document is ${existingLines[0]!.status}). The ERP value has been kept.`,
        existing: { requestedQty: held, status: existingLines[0]!.status },
        incoming: { requisitionQty: qty },
      });
    } else {
      ctx.outcome.skipped += 1;
    }
    return;
  }

  // 3. Resolve or Create Header
  let header = await txQueryOne<{ id: number; status: string; created_by: number | null }>(
    ctx.tx,
    'SELECT id, status, created_by FROM requisition_headers WHERE requisition_no = $1',
    [reqNo],
  );

  if (header?.created_by != null) {
    refuseErpNumber(ctx, 'Requisition', reqNo, reqNo, 'Requisition No', `${reqNo} / ${itemCode}`);
    return;
  }

  let headerId: number;
  const rawDate = ctx.values.requisition_date || '';
  const reqDate = parseDateRobust(rawDate) || parseSheetDate(rawDate);

  if (!header) {
    const deptName = (ctx.values.department ?? '').trim();
    const departmentId = deptName ? (ctx.lookups.get(`DEPARTMENT:${deptName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'DEPARTMENT', deptName)) : null;

    const ccName = (ctx.values.cost_centre ?? '').trim();
    const costCentreId = ccName ? (ctx.lookups.get(`COST_CENTRE:${ccName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'COST_CENTRE', ccName)) : null;

    const machineName = (ctx.values.machine_no ?? '').trim();
    const machineId = machineName ? (ctx.lookups.get(`MACHINE:${machineName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'MACHINE', machineName)) : null;

    // Requester User
    const rawUser = (ctx.values.user_name ?? '').trim();
    let requesterUser = rawUser
      ? await txQueryOne<{ id: number; employee_id: string; employee_name: string }>(
          ctx.tx,
          'SELECT id, employee_id, employee_name FROM users WHERE lower(employee_name) = lower($1) AND deleted_at IS NULL LIMIT 1',
          [rawUser],
        )
      : null;
    if (!requesterUser && rawUser) {
      requesterUser = await txQueryOne<{ id: number; employee_id: string; employee_name: string }>(
        ctx.tx,
        'SELECT id, employee_id, employee_name FROM users WHERE lower(employee_name) LIKE lower($1) AND deleted_at IS NULL ORDER BY id ASC LIMIT 1',
        [`%${rawUser}%`],
      );
    }
    if (!requesterUser) {
      requesterUser = await txQueryOne<{ id: number; employee_id: string; employee_name: string }>(
        ctx.tx,
        'SELECT id, employee_id, employee_name FROM users WHERE deleted_at IS NULL ORDER BY id ASC LIMIT 1',
      );
    }
    const requesterUserId = requesterUser?.id ?? 1;
    const empCode = requesterUser?.employee_id ?? '';
    const empName = rawUser || requesterUser?.employee_name || 'Internal Requester';

    const hodStatusRaw = (ctx.values.hod_approval_status ?? '').trim();
    const isApproved = /approv/i.test(hodStatusRaw);
    const isRejected = /reject|not/i.test(hodStatusRaw);
    const status = isApproved ? 'APPROVED' : isRejected ? 'REJECTED' : 'PENDING_APPROVAL';
    const decidedAt = isApproved ? `${reqDate}T12:00:00.000Z` : null;

    const hodName = (ctx.values.hod_name ?? '').trim();
    const remarks = (ctx.values.remarks ?? '').trim();

    const insH = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO requisition_headers
         (requisition_no, requisition_date, requester_user_id, employee_code, employee_name,
          department_id, department_name, cost_centre_id, machine_id, hod_name, remarks,
          status, submitted_at, hod_decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        reqNo, reqDate, requesterUserId, empCode, empName,
        departmentId, deptName, costCentreId, machineId, hodName, remarks,
        status, `${reqDate}T09:00:00.000Z`, decidedAt,
      ],
    );
    headerId = Number(insH!.id);
  } else {
    headerId = Number(header.id);
  }

  // 4. Insert Line
  const maxLine = await txQueryOne<{ next: string }>(
    ctx.tx,
    'SELECT COALESCE(MAX(line_no), 0) + 1 AS next FROM requisition_lines WHERE requisition_id = $1',
    [headerId],
  );
  const lineNo = Number(maxLine?.next ?? 1);
  const approvedQty = Number(qty);
  const mainGroup = (ctx.values.main_group ?? '').trim();
  const remarks = (ctx.values.remarks ?? '').trim();

  const insL = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO requisition_lines
       (requisition_id, line_no, item_id, item_code, item_description, main_group_name, uom_id,
        requested_qty, approved_qty, remarks)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      headerId, lineNo, item.id, item.itemCode, item.itemDescription, mainGroup, uomId,
      qty, approvedQty, remarks,
    ],
  );
  const lineId = Number(insL!.id);
  ctx.outcome.inserted += 1;

  // 5. Historical Issue Slip (if present)
  const issueSlipNo = (ctx.values.issue_slip_no ?? '').trim();
  const lineIssuedQty = parseNumericInput(ctx.values.issued_qty);
  if (issueSlipNo && issueSlipNo !== '#N/A' && lineIssuedQty !== null && Number(lineIssuedQty) > 0) {
    let issue = await txQueryOne<{ id: number }>(
      ctx.tx,
      'SELECT id FROM requisition_issues WHERE issue_slip_no = $1',
      [issueSlipNo],
    );
    let issueId: number;
    const issueDate = parseDateRobust(ctx.values.issue_date) || parseSheetDate(ctx.values.issue_date || ctx.values.requisition_date);
    if (!issue) {
      const insIssue = await txQueryOne<{ id: number }>(
        ctx.tx,
        `INSERT INTO requisition_issues (requisition_id, issue_slip_no, issue_date, status, remarks)
         VALUES ($1, $2, $3, 'POSTED', $4)
         RETURNING id`,
        [headerId, issueSlipNo, issueDate, `Historical Issue Slip: ${issueSlipNo}`],
      );
      issueId = Number(insIssue!.id);
    } else {
      issueId = Number(issue.id);
    }

    await txQueryOne(
      ctx.tx,
      `INSERT INTO requisition_issue_lines
         (requisition_issue_id, requisition_line_id, item_id, requested_qty_snapshot, previously_issued_qty, issue_qty, approved_qty_snapshot, uom_id, remarks)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8)
       RETURNING id`,
      [issueId, lineId, item.id, qty, lineIssuedQty, approvedQty, uomId, remarks],
    );
  }
}

async function reconcileRequisitionsPostSync(opts: { tx: Queryable; outcome?: SheetOutcome }): Promise<void> {
  await opts.tx.query(`
    UPDATE requisition_headers h
       SET status = CASE
             WHEN b.total_issued_qty >= b.total_requested_qty AND b.total_requested_qty > 0 THEN 'FULLY_ISSUED'
             WHEN b.total_issued_qty > 0 THEN 'PARTIALLY_ISSUED'
             ELSE h.status
           END,
           updated_at = now()
      FROM v_requisition_header_balance b
     WHERE b.requisition_id = h.id
       AND b.total_issued_qty > 0
       AND h.status IN ('APPROVED', 'PENDING_APPROVAL')
  `);
}

/* ── Orchestration ──────────────────────────────────────────────────────────── */

/**
 * Bounds of one import batch (runSyncLocked). A batch ends at the first document boundary
 * after either bound, so it holds PGlite (one transaction at a time) for about
 * SYNC_BATCH_MAX_MS; the engine then waits SYNC_BATCH_PAUSE_MS so the requests queued
 * behind it, usually several queries each, run before the next batch starts.
 */
const SYNC_BATCH_MAX_MS = 250;
const SYNC_BATCH_MAX_ROWS = 200;
const SYNC_BATCH_PAUSE_MS = 20;

function pauseBetweenBatches(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, SYNC_BATCH_PAUSE_MS));
}

/**
 * canEndBefore[p]: whether an import batch may end just before row p (index 0..n; both
 * ends are always true). docKeys[i] is the document row i belongs to and that must not be
 * split; '' for a row that continues whatever the row above it belongs to; null for a row
 * that may go in any batch (a master tab, or a document the ERP already holds). A batch
 * never ends inside such a document: not between two of its rows, however far apart.
 */
export function batchBoundaries(docKeys: Array<string | null>): boolean[] {
  const n = docKeys.length;
  const effective: string[] = [];
  const lastRow = new Map<string, number>();
  let prev = '';
  for (let i = 0; i < n; i += 1) {
    const key = docKeys[i];
    const doc = key === null ? '' : key === '' ? prev : key;
    prev = doc;
    effective.push(doc);
    if (doc) lastRow.set(doc, i);
  }
  const can = new Array<boolean>(n + 1).fill(true);
  let reach = -1;
  for (let i = 0; i < n; i += 1) {
    const doc = effective[i]!;
    if (doc) reach = Math.max(reach, lastRow.get(doc)!);
    can[i + 1] = reach < i + 1;
  }
  return can;
}

/**
 * The document numbers a transactional tab's documents already have in the ERP, matched
 * exactly (a GRN number in upper case, as the GRN tab matches it). A number that differs
 * only in case is then taken for a new document, which is only ever kept in one batch.
 */
async function existingDocumentNumbers(entity: string): Promise<{ keys: Set<string>; fysOfNo: Map<string, Set<string>> }> {
  // p8: Indent / PO / GRN documents are keyed '<FY>|<number>' (fyKey); requisitions by number.
  const sql = entity === 'purchase_indents' ? 'SELECT indent_no AS doc, financial_year AS fy FROM purchase_indent_headers'
    : entity === 'purchase_orders' ? 'SELECT po_no AS doc, financial_year AS fy FROM purchase_order_headers'
    : entity === 'grns' ? 'SELECT upper(grn_no) AS doc, financial_year AS fy FROM grn_headers'
    : entity === 'requisitions' ? 'SELECT requisition_no AS doc, NULL::text AS fy FROM requisition_headers' : null;
  const keys = new Set<string>();
  const fysOfNo = new Map<string, Set<string>>();
  if (!sql) return { keys, fysOfNo };
  for (const r of await query<{ doc: string | null; fy: string | null }>(sql)) {
    if (!r.doc) continue;
    if (r.fy === null) { keys.add(r.doc); continue; }
    keys.add(fyKey(r.fy, r.doc));
    const s = fysOfNo.get(r.doc) ?? new Set<string>();
    s.add(r.fy);
    fysOfNo.set(r.doc, s);
  }
  return { keys, fysOfNo };
}

/** Drops what was added to a Set or Map after it held `size` entries (insertion order). */
function truncateInsertionOrder<K>(c: { size: number; keys(): IterableIterator<K>; delete(k: K): boolean }, size: number): void {
  if (c.size <= size) return;
  for (const k of [...c.keys()].slice(size)) c.delete(k);
}

let running = false;

export function isSyncRunning(): boolean {
  return running;
}

export async function runSync(options: SyncOptions): Promise<SyncResult> {
  // Neither refusal is a failed call to Google (502): a run in progress is the state of
  // this server (409), and so are missing credentials (503 SYNC_NOT_CONFIGURED, S6-D1).
  if (running) {
    throw ConflictError('A synchronisation is already in progress. Please wait for it to finish.');
  }

  // The flag is released in `finally`. It used to be cleared only on the last
  // line of a successful run, so one unexpected failure anywhere below left it
  // set for good and every later sync was refused as "already in progress"
  // until the server was restarted.
  // p2-sec: it is taken BEFORE the Live Sync setting is read. Taken after that await (commit
  // f0d5d1c), two runs started together both passed the check above and ran at the same time.
  running = true;
  try {
    const enabled = await isSyncEnabled();
    if (!enabled && !options.allowWhenDisabled && !options.reader) {
      throw ConflictError('Google Sheets Live Sync is currently switched OFF. Enable Live Sync before initiating synchronization.');
    }

    const cfg = syncConfig();
    if (!cfg.configured && !options.reader) {
      throw NotConfiguredError(cfg.reason ?? 'Google Sheets is not configured.');
    }

    // Document History (migration 069): what this run writes came from the business sheet.
    return await runWithActor(
      { userId: options.actor?.userId ?? null, name: options.actor?.userId ? (options.actor.name ?? null) : 'Google Sheet import', source: 'GOOGLE_SHEET' },
      () => runSyncLocked(options, cfg),
    );
  } finally {
    running = false;
  }
}

/** Records the document numbers a sheet tab lists (migration 143); never fails the sync run. */
async function recordSheetDocumentNumbers(
  kind: 'INDENT' | 'PO' | 'GRN', nums: Array<{ fy: string; no: string }>, jobId: number,
): Promise<void> {
  if (nums.length === 0) return;
  try {
    await query(
      `INSERT INTO sheet_document_numbers (doc_type, financial_year, doc_no, last_job_id)
       SELECT $1, t.fy, t.no, $4 FROM unnest($2::text[], $3::text[]) AS t(fy, no)
       ON CONFLICT (doc_type, financial_year, doc_no)
       DO UPDATE SET last_seen_at = now(), last_job_id = EXCLUDED.last_job_id`,
      [kind, nums.map((n) => n.fy), nums.map((n) => n.no), jobId],
    );
  } catch (err) {
    logger.warn('Could not record the sheet document numbers', { kind, error: err instanceof Error ? err.message : String(err) });
  }
}

async function runSyncLocked(options: SyncOptions, cfg: SyncConfig): Promise<SyncResult> {
  const started = Date.now();
  const actor = options.actor ?? SYSTEM_ACTOR;
  const effectiveGrnMode = options.grnMode ?? (await getGrnMode());
  releaseRun.count = 0;
  releaseRun.limitReported = false;

  const jobRow = await queryOne<{ id: number }>(
    `INSERT INTO google_sync_jobs (status, trigger_source, sheet_id, actor_user_id)
     VALUES ('RUNNING', $1, $2, $3) RETURNING id`,
    [options.trigger, cfg.sheetId, actor.userId ?? null],
  );
  const jobId = Number(jobRow?.id ?? 0);

  const mappings = (await query<Mapping>(
    'SELECT * FROM google_sheet_mappings WHERE is_enabled = TRUE ORDER BY sync_order, sheet_name',
  )).filter((m) => !options.sheets || options.sheets.includes(m.sheet_name));

  const outcomes: SheetOutcome[] = [];
  const allErrors: ErrorRecord[] = [];
  let failed = 0;

  for (const mapping of mappings) {
    const outcome: SheetOutcome = {
      sheet: mapping.sheet_name, entity: mapping.target_entity,
      rowsRead: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, conflicts: 0,
    };

    /** A batch of this tab was committed: its counts are real even if a later step failed. */
    let rowsApplied = false;
    try {
      const grid = await (options.reader ?? readSheet)(mapping.sheet_name);
      if (grid.length < 2) {
        outcome.message = 'Sheet is empty or has only a header row.';
        outcomes.push(outcome);
        continue;
      }

      const headerRow = grid[0]!;
      const columns = withImplicitColumns(mapping.target_entity, Array.isArray(mapping.column_map) ? mapping.column_map : []);
      const colIndex = resolveColumns(headerRow, columns);

      const missing = columns.filter((c) => c.required && !colIndex.has(c.field));
      // A tab whose headers match NOTHING we expect would otherwise be read as
      // "every row blank" and reported as a clean run that synced zero rows.
      const noneFound = columns.length > 0 && colIndex.size === 0;
      if (missing.length > 0 || noneFound) {
        outcome.message = noneFound
          ? 'None of the expected column headings were found.'
          : `Missing required column(s): ${missing.map((m) => m.headers[0]).join(', ')}.`;
        outcome.rejected = grid.length - 1;
        const record: ErrorRecord = {
          sheet: mapping.sheet_name, row: 1, column: null, businessKey: null,
          severity: 'ERROR', code: 'MISSING_COLUMN',
          message: `${outcome.message} Found: ${headerRow.filter(Boolean).join(', ')}.`,
        };
        allErrors.push(record);
        // This used to be counted but never written down, so the issue log
        // showed nothing for a tab that had just had every row refused.
        await withTransaction(async (tx) =>
          recordErrors(tx, jobId, await onlyNewIssues(tx, mapping.sheet_name, [record])),
        ).catch(() => undefined);
        logger.error(`Sync skipped sheet "${mapping.sheet_name}"`, { error: record.message });
        outcomes.push(outcome);
        failed += 1;
        continue;
      }

      const dataRows = grid.slice(1);
      outcome.rowsRead = dataRows.length;

      if (options.dryRun) {
        outcome.skipped = dataRows.length;
        outcome.message = DRY_RUN_MESSAGE;
        outcomes.push(outcome);
        continue;
      }

      // P0 freeze (29-Nov): a tab is no longer ONE transaction. PGlite runs one transaction
      // at a time, so every user request waited behind a whole tab (8,000+ PO/GRN rows):
      // health checks timed out and the app stalled 60-90 s on every 15-minute run. The rows
      // are now applied in SHORT transactions ("batches", runSheetBatches below), each ending
      // at a document boundary, with a pause between them so queued requests run. Inside a
      // batch each row keeps its own savepoint. Everything the rows share for the whole tab
      // (docRows, sheetTotals, seenKeys, typeIds, tally, replaced, reusedGrns, the lookup
      // index, lastReqContext) lives outside the batches, so each row sees exactly what it
      // saw in the single transaction, and the end-of-tab steps run once, after the last batch.
      {
        const lookups = await withTransaction((tx) => loadLookupIndex(tx));
        const sheetErrors: ErrorRecord[] = [];
        /** Sheet row numbers whose processing failed and was rolled back. */
        const failedRows = new Set<number>();
        const seenKeys = new Set<string>();
        const typeIds = new Map<string, Set<number>>();
        const tally: RowContext['tally'] = new Map();
        // Every document's rows up front, so a row for a new item can be checked against
        // the rows its document's old lines still have (replacedLines).
        const docRows: RowContext['docRows'] = new Map();
        const docItemSigs: RowContext['docItemSigs'] = new Map();
        const poGroups: NonNullable<RowContext['poGroups']> = new Map();
        const updatedLineIds: RowContext['updatedLineIds'] = new Set();
        const replaced: RowContext['replaced'] = new Map();
        const sheetTotals: RowContext['sheetTotals'] = new Map();
        const reusedGrns: RowContext['reusedGrns'] = new Map();
        const fyChecks: NonNullable<RowContext['fyChecks']> = new Map();
        const present: ReadonlySet<string> = new Set(colIndex.keys());
        const columnL = mapping.target_entity === 'items' ? newColumnLRun() : undefined;
        // The column-L guard's baseline, read before this run changes any item.
        const columnLBase = columnL
          ? await withTransaction(async (tx) => columnLBaseline(tx, await previousColumnLValid(tx, mapping.sheet_name, jobId)))
          : null;
        const cell = (row: string[], field: string) => {
          const idx = colIndex.get(field);
          return idx === undefined ? '' : (row[idx] ?? '').trim();
        };
        const docField = mapping.target_entity === 'purchase_indents' ? 'indent_no'
          : mapping.target_entity === 'purchase_orders' ? 'po_no'
          : mapping.target_entity === 'grns' ? 'grn_no'
          : mapping.target_entity === 'requisitions' ? 'requisition_no' : null;
        // A GRN number is matched whatever its case (reconcileTransactionalSheet).
        const docNoOf = (row: string[]) => (docField === 'grn_no' ? cell(row, 'grn_no').toUpperCase() : docField ? cell(row, docField) : '');
        // p8: Indent / PO / GRN numbers restart every 1 April. Each row's document is
        // (FY of its date, number) (fy-rules.ts planFinancialYears), and every per-document map
        // below is keyed '<FY>|<number>' (fyKey).
        const fyTab = docField === 'indent_no' || docField === 'po_no' || docField === 'grn_no';
        const existing = docField ? await existingDocumentNumbers(mapping.target_entity) : { keys: new Set<string>(), fysOfNo: new Map<string, Set<string>>() };
        let fyPlan: FyPlan | null = null;
        if (fyTab) {
          // A tab without any date column always dated its documents today (parseSheetDate).
          const noDateColumn = !colIndex.has('date') && !colIndex.has('source_date');
          const today = parseSheetDate('');
          fyPlan = planFinancialYears(
            dataRows.map((row) => ({ no: docNoOf(row), date: parseSheetDateOrNull(cell(row, 'date') || cell(row, 'source_date')) })),
            existing.fysOfNo, noDateColumn ? tryFinancialYearOf(today) : null,
          );
        }
        const bucketOf = (rowIdx: number, doc: string) => (fyPlan ? fyKey(fyPlan.fy[rowIdx], doc) : doc);
        if (docField) {
          for (const [rowIdx, row] of dataRows.entries()) {
            const no = docNoOf(row);
            if (!no) continue;
            const doc = bucketOf(rowIdx, no);
            const code = cell(row, 'item_code');
            const list = docRows.get(doc) ?? [];
            const rowQty = parseNumericInput(cell(row, docField === 'indent_no' ? 'indent_qty' : docField === 'po_no' ? 'po_qty' : 'grn_qty'));
            list.push({
              code, desc: cell(row, 'item_description'), qty: rowQty === null ? null : Number(rowQty),
              ...(mapping.target_entity === 'purchase_indents' ? { indentType: cell(row, 'indent_type') } : {}),
            });
            docRows.set(doc, list);
            if (mapping.target_entity === 'purchase_indents' && code) {
              const q = parseNumericInput(cell(row, 'indent_qty'));
              if (q !== null && Number(q) > 0) {
                const k = `${doc}|${code.toUpperCase()}`;
                const s = docItemSigs.get(k) ?? [];
                s.push(Number(q).toFixed(4));
                docItemSigs.set(k, s);
              }
            } else if (mapping.target_entity === 'purchase_orders' && code) {
              const q = parseNumericInput(cell(row, 'po_qty'));
              const { rate: resolvedRate, discountPct } = resolveSheetRate(
                cell(row, 'rate'), cell(row, 'final_rate'), cell(row, 'discount_pct'),
              );
              const gstPct = resolveSheetGstPct(cell(row, 'gst'), cell(row, 'cgst'), cell(row, 'sgst'));
              if (q !== null && Number(q) > 0) {
                const k = `${doc}|${code.toUpperCase()}`;
                const g = poGroups.get(k) ?? [];
                g.push({
                  row: rowIdx + 2, qty: Number(q), rate: resolvedRate, discountPct,
                  uom: cell(row, 'uom'), gstPct,
                  indentType: cell(row, 'indent_type'), poType: cell(row, 'po_type'),
                  indentNo: cell(row, 'indent_no'), indentQty: parseNumericInput(cell(row, 'indent_qty')),
                });
                poGroups.set(k, g);
              }
            } else if (mapping.target_entity === 'grns' && code) {
              const q = parseNumericInput(cell(row, 'grn_qty'));
              const p = cell(row, 'po_no');
              const cleanP = p && p !== '-' && p !== 'N/A' ? p.toUpperCase() : '';
              if (q !== null && Number(q) > 0) {
                const k = `${doc.toUpperCase()}|${code.toUpperCase()}`;
                const s = docItemSigs.get(k) ?? [];
                s.push(`${Number(q).toFixed(4)}@${cleanP}`);
                docItemSigs.set(k, s);
              }
            }
          }
        }
        // p11 (migration 143): the numbers this tab uses, per FY, so the ERP never issues one of them.
        if (fyTab && fyPlan && docField) {
          const kind = docField === 'indent_no' ? 'INDENT' : docField === 'po_no' ? 'PO' : 'GRN';
          const nums = new Map<string, { fy: string; no: string }>();
          for (const [rowIdx, row] of dataRows.entries()) {
            const no = docNoOf(row).trim().toUpperCase();
            const fy = fyPlan.fy[rowIdx];
            if (no && fy) nums.set(`${fy}|${no}`, { fy, no });
          }
          await recordSheetDocumentNumbers(kind, [...nums.values()], jobId);
        }
        // p7: a blank rate on a PO row states no rate - the FMS leaves it blank on the extra rows of
        // a PO + item drawn from several indents - so it signs as the rate its other rows state.
        for (const [k, g] of poGroups) {
          const stated = statedRate(g);
          const disc = statedDiscount(g) ?? 0;
          docItemSigs.set(k, g.map((r) => `${r.qty.toFixed(4)}@${Number(r.rate ?? stated ?? 0).toFixed(4)}@${Number(r.discountPct || disc).toFixed(4)}`));
        }
        // p7: the GRN tab's rows for the end-of-tab re-link of unlinked GRN lines (relinkSheetGrnLines).
        const grnRelinkRows: GrnSheetRow[] = [];
        if (mapping.target_entity === 'grns') {
          for (const [rowIdx, row] of dataRows.entries()) {
            const grnNo = cell(row, 'grn_no');
            const code = cell(row, 'item_code');
            const q = parseNumericInput(cell(row, 'grn_qty'));
            const p = cell(row, 'po_no');
            if (!grnNo || !code || q === null || Number(q) <= 0 || !p || p === '-' || p === 'N/A') continue;
            const poDateRaw = cell(row, 'po_date') || null;
            grnRelinkRows.push({
              grnNo, code, desc: cell(row, 'item_description'), qty: Number(q), po: p,
              // p8: the GRN's FY and the row's 'P.o Date' (rule R2).
              row: rowIdx + 2, grnFy: fyPlan?.fy[rowIdx] ?? null, poDateRaw, poDateFy: tryFinancialYearOf(parseSheetDateOrNull(poDateRaw)),
            });
          }
        }
        // A GRN or a requisition may list one item on several rows (RN-0034: SA005 48 and
        // 12); the ERP total is compared with their sum, never one row with one line.
        const totalOf = mapping.target_entity === 'grns' ? { doc: 'grn_no', qty: 'grn_qty' }
          : mapping.target_entity === 'requisitions' ? { doc: 'requisition_no', qty: 'requisition_qty' } : null;
        if (totalOf) {
          for (const [rowIdx, row] of dataRows.entries()) {
            const doc = cell(row, totalOf.doc);
            const code = cell(row, 'item_code');
            const qty = parseNumericInput(cell(row, totalOf.qty));
            if (!doc || !code || qty === null) continue;
            const key = `${bucketOf(rowIdx, doc.toUpperCase())}|${code.toUpperCase()}`;
            sheetTotals.set(key, (sheetTotals.get(key) ?? 0) + Number(qty));
          }
        }

        let lastReqContext: {
          reqNo: string;
          reqDate: string;
          userName: string;
          deptName: string;
          costCentre: string;
          machineNo: string;
          hodName: string;
          hodStatus: string;
        } | null = null;

        /** One sheet row (index i of dataRows), inside the batch transaction `tx`. */
        const processRow = async (tx: Queryable, i: number, batchUndo: Array<() => void>): Promise<void> => {
          const row = dataRows[i]!;
          const values: Record<string, string> = {};
          for (const col of columns) {
            const idx = colIndex.get(col.field);
            values[col.field] = idx === undefined ? '' : (row[idx] ?? '').trim();
          }
          // A completely blank row is padding, not data.
          if (Object.values(values).every((v) => v === '')) { outcome.skipped += 1; return; }

          if (mapping.target_entity === 'requisitions') {
            // A trailing row with only sr_no counter but no doc number, item code or quantities
            if (!values.requisition_no && !values.item_code && !values.requisition_qty && !values.issued_qty) {
              outcome.skipped += 1;
              return;
            }

            // If requisition_no contains a date (e.g. user typed date in req_no col)
            const isDateInReqNo = values.requisition_no && Boolean(parseDateRobust(values.requisition_no));
            if (isDateInReqNo) {
              if (!values.requisition_date) values.requisition_date = values.requisition_no;
              values.requisition_no = '';
            }

            // Forward fill multi-line requisition items where requisition_no was not repeated
            if (!values.requisition_no && values.item_code && lastReqContext) {
              values.requisition_no = lastReqContext.reqNo;
              if (!values.requisition_date) values.requisition_date = lastReqContext.reqDate;
              if (!values.user_name) values.user_name = lastReqContext.userName;
              if (!values.department) values.department = lastReqContext.deptName;
              if (!values.cost_centre) values.cost_centre = lastReqContext.costCentre;
              if (!values.machine_no) values.machine_no = lastReqContext.machineNo;
              if (!values.hod_name) values.hod_name = lastReqContext.hodName;
              if (!values.hod_approval_status) values.hod_approval_status = lastReqContext.hodStatus;
            } else if (values.requisition_no) {
              lastReqContext = {
                reqNo: values.requisition_no,
                reqDate: values.requisition_date,
                userName: values.user_name,
                deptName: values.department,
                costCentre: values.cost_centre,
                machineNo: values.machine_no,
                hodName: values.hod_name,
                hodStatus: values.hod_approval_status,
              };
            }
          }

          const ctx: RowContext = {
            tx, jobId, sheet: mapping.sheet_name, rowNumber: i + 2,
            values, lookups, errors: sheetErrors, outcome, seenKeys, typeIds, tally, docRows, replaced, sheetTotals,
            reusedGrns, undo: [], present, columnL, docItemSigs, updatedLineIds, poGroups,
          };
          if (fyPlan) {
            const no = docNoOf(row);
            ctx.fy = fyPlan.fy[i] ?? null;
            ctx.docDate = no && ctx.fy ? fyPlan.bucketDate.get(fyKey(ctx.fy, no)) ?? null : null;
            ctx.fyChecks = fyChecks;
            // A row missing a required field is refused for that by its handler, as before p8.
            const rowQty = parseNumericInput(values[docField === 'indent_no' ? 'indent_qty' : docField === 'po_no' ? 'po_qty' : 'grn_qty']);
            const complete = Boolean(values.item_code) && rowQty !== null && Number(rowQty) > 0;
            if (no && complete && fyPlan.issue[i] === 'FY_UNKNOWN') {
              // p8: the number restarts every 1 April, so a row whose year nothing tells is not imported.
              outcome.rejected += 1;
              sheetErrors.push({
                sheet: mapping.sheet_name, row: i + 2, column: 'Date', businessKey: `${no} / ${values.item_code ?? ''}`,
                severity: 'ERROR', code: 'FY_UNKNOWN',
                message: `Row ${i + 2} (${no}) has no readable date (${values.date || values.source_date || 'blank'}), its other rows `
                  + 'do not agree on a financial year and the ERP does not hold exactly one document of that number, so the row '
                  + 'cannot be placed in a financial year (numbers restart every 1 April). Enter the date in the sheet.',
                rawValue: values.date || values.source_date || null,
              });
              return;
            }
            if (no && fyPlan.issue[i] === 'STRADDLE') {
              sheetErrors.push({
                sheet: mapping.sheet_name, row: i + 2, column: 'Date', businessKey: fyBusinessKey(`${no} / ${values.item_code ?? ''}`, ctx.fy),
                severity: 'WARNING', code: 'DOC_ROWS_STRADDLE_FY',
                message: `${no}: this row is dated ${values.date} (after 1 April) but within 15 days of the document's other rows of `
                  + `FY ${ctx.fy}, so it is taken as part of that FY ${ctx.fy} document.`,
              });
            }
          }

          // Each row runs under a savepoint. A database error in one row used to abort the
          // whole sheet transaction: every later row then failed as "rejected", the tab
          // rolled back, and the counts reported for it described work that was undone.
          // Now only the failing row is undone — its writes, its counts, its issues and what
          // it added to the run's lookup index and tallies — and it is recorded as ROW_FAILED.
          // Its key stays in seenKeys and its type ids in typeIds: the row is still in the
          // sheet, so the reconcile steps below must not switch off or remove what it names.
          const countsBefore = {
            inserted: outcome.inserted, updated: outcome.updated, skipped: outcome.skipped,
            rejected: outcome.rejected, conflicts: outcome.conflicts,
          };
          const issuesBefore = sheetErrors.length;
          const lookupsBefore = lookups.size;
          await tx.query('SAVEPOINT sync_row');
          const issuesOfRow = sheetErrors.length;
          try {
            const target = mapping.target_entity;
            if (target === 'document_types') {
              await syncDocumentTypeRow(ctx);
            } else if (target === 'lookups:MACHINE') {
              await syncMachineSheet(ctx);
            } else if (target.startsWith('lookups:')) {
              await syncLookupSheet(ctx, target.split(':')[1]!);
            } else if (target === 'suppliers') {
              await syncSupplierRow(ctx);
            } else if (target === 'items') {
              await syncItemRow(ctx);
            } else if (target === 'users') {
              await syncUserRow(ctx);
            } else if (target === 'terms_conditions') { // the 'Terms' tab (modules/terms/sheet-sync.ts)
              await syncTermsRow(ctx);
            } else if (target === 'purchase_indents') {
              await syncPurchaseIndentRow(ctx);
            } else if (target === 'purchase_orders') {
              await syncPurchaseOrderRow(ctx);
            } else if (target === 'grns') {
              if (effectiveGrnMode === 'RECONCILE') {
                await reconcileTransactionalSheet(ctx, target);
              } else {
                await syncGrnRow(ctx);
              }
            } else if (target === 'requisitions') {
              // Requisition Fresh Start: ERP is the authoritative source of truth.
              // Deleted/historical Google Sheets rows are never imported into ERP.
              outcome.skipped += 1;
            } else {
              outcome.skipped += 1;
            }
            await tx.query('RELEASE SAVEPOINT sync_row');
            // p8: issue keys of rows of another FY than LEGACY_KEY_FY name the FY (fy-rules.ts fyBusinessKey).
            if (ctx.fy) {
              for (const e of sheetErrors.slice(issuesOfRow)) {
                if (e.businessKey && e.code !== 'DOC_ROWS_STRADDLE_FY') e.businessKey = fyBusinessKey(e.businessKey, ctx.fy);
              }
            }
            // Kept until the batch commits: a batch that fails as a whole undoes them all.
            batchUndo.push(...ctx.undo);
          } catch (rowErr) {
            // A refused rollback leaves the transaction unusable: it fails the sheet (below).
            await tx.query('ROLLBACK TO SAVEPOINT sync_row');
            await tx.query('RELEASE SAVEPOINT sync_row');
            Object.assign(outcome, countsBefore);
            sheetErrors.length = issuesBefore;
            for (const undo of ctx.undo.reverse()) undo();
            // A row that created a lookup value also added it to the index (ensureLookup,
            // syncMachineSheet), so an index of unchanged size holds nothing rolled back.
            if (lookups.size !== lookupsBefore) await reloadLookupIndex(tx, lookups);
            failedRows.add(i + 2);
            outcome.rejected += 1;
            sheetErrors.push({
              sheet: mapping.sheet_name, row: i + 2, column: null, businessKey: null,
              severity: 'ERROR', code: 'ROW_FAILED',
              message: rowErr instanceof Error ? rowErr.message : String(rowErr),
            });
          }
        };

        // Where a batch may end. A document NEW to the ERP is created whole, in one batch, so
        // no reader sees it half imported, however far apart its rows are in the sheet. The
        // rows of a document the ERP already holds may fall in different batches: each one
        // checks or updates its own line of a complete document (the sheet lists one indent
        // at rows 1024 and 5690, and keeping such documents whole made one batch of 6,750 of
        // the 6,899 PO rows). replacedLines asks once per document and run (cached), and the
        // lines this run made for it match its own rows, so its answer does not change.
        const existingDocs = existing.keys;
        const canEndBefore = batchBoundaries(dataRows.map((row, rowIdx) => {
          if (!docField) return null;
          const doc = docNoOf(row);
          if (docField === 'requisition_no') {
            // A requisition row with no number (or a date typed in it) continues the
            // requisition above it (lastReqContext), so it stays in that one's batch.
            if (!doc || parseDateRobust(doc)) return '';
          } else if (!doc) {
            return null;
          }
          // p8: a document is (FY, number): two FYs' documents of one number are two documents.
          const key = bucketOf(rowIdx, doc);
          return existingDocs.has(key) ? null : key;
        }));

        // What the rows of a batch change outside the database, to put back when it rolls back.
        const sharedState = () => ({
          outcome: { ...outcome },
          issues: sheetErrors.length,
          failedRows: new Set(failedRows),
          // These only ever grow, in insertion order: a batch's additions lie past their size.
          seenKeys: seenKeys.size, replaced: replaced.size, reusedGrns: reusedGrns.size,
          typeIds: new Map([...typeIds].map(([k, v]) => [k, new Set(v)])),
          lastReqContext,
        });
        const restoreSharedState = (s: ReturnType<typeof sharedState>) => {
          const o = outcome as unknown as Record<string, unknown>;
          for (const k of Object.keys(o)) if (!(k in s.outcome)) delete o[k];
          Object.assign(outcome, s.outcome);
          sheetErrors.length = s.issues;
          failedRows.clear();
          for (const r of s.failedRows) failedRows.add(r);
          truncateInsertionOrder(seenKeys, s.seenKeys);
          truncateInsertionOrder(replaced, s.replaced);
          truncateInsertionOrder(reusedGrns, s.reusedGrns);
          typeIds.clear();
          for (const [k, v] of s.typeIds) typeIds.set(k, v);
          lastReqContext = s.lastReqContext;
        };

        // The batches, in sheet order. A batch that fails as a whole (its transaction became
        // unusable or would not commit) is rolled back alone, the shared state is put back and
        // it is tried once more; failing again, its rows are reported as not applied and the
        // tab's prune / switch-off steps are skipped (they need every row). Each row is an
        // upsert of its document, so a retry or the next run creates nothing twice.
        let batchFailure: string | null = null;
        let reloadLookups = false;
        let next = 0;
        while (next < dataRows.length) {
          // Also before the first batch: a PGlite query resolves without returning to the
          // event loop, so the tab's setup (the reader, the lookup index, the scans above)
          // and its first batch would otherwise block it as one piece.
          await pauseBetweenBatches();
          const start = next;
          const before = sharedState();
          let reached = start;
          for (let attempt = 1; ; attempt += 1) {
            const batchUndo: Array<() => void> = [];
            try {
              next = await withTransaction(async (tx) => {
                await markBusinessImport(tx);
                if (reloadLookups) await reloadLookupIndex(tx, lookups);
                const began = Date.now();
                let i = start;
                while (i < dataRows.length) {
                  reached = i;
                  await processRow(tx, i, batchUndo);
                  i += 1;
                  if (canEndBefore[i] && (i - start >= SYNC_BATCH_MAX_ROWS || Date.now() - began >= SYNC_BATCH_MAX_MS)) break;
                }
                return i;
              });
              reloadLookups = false;
              rowsApplied = true;
              break;
            } catch (batchErr) {
              for (const undo of batchUndo.reverse()) undo();
              restoreSharedState(before);
              reloadLookups = true;
              const message = batchErr instanceof Error ? batchErr.message : String(batchErr);
              if (attempt < 2) {
                logger.warn(`Sync batch from row ${start + 2} of "${mapping.sheet_name}" failed; trying it once more`, { error: message });
                continue;
              }
              let end = reached + 1;
              while (end < dataRows.length && !canEndBefore[end]) end += 1;
              for (let r = start; r < end; r += 1) failedRows.add(r + 2);
              outcome.rejected += end - start;
              batchFailure = `Rows ${start + 2}-${end + 1} were not applied: their batch failed twice and was rolled back (${message}).`;
              sheetErrors.push({
                sheet: mapping.sheet_name, row: start + 2, column: null, businessKey: null,
                severity: 'ERROR', code: 'SHEET_FAILED', message: batchFailure,
              });
              logger.error(`Sync batch failed for sheet "${mapping.sheet_name}"`, { error: batchFailure });
              next = end;
              break;
            }
          }
        }

        // The end-of-tab steps, once, after the last batch, in one short transaction tried at
        // most twice (each recomputes from the database or records this run's findings).
        await pauseBetweenBatches();
        const atTabEnd = sharedState();
        for (let attempt = 1; ; attempt += 1) {
          try {
            await withTransaction(async (tx) => {
              await markBusinessImport(tx);
              if (mapping.target_entity === 'document_types' && !batchFailure) {
                await reconcileDocumentTypes({ tx, typeIds, outcome });
              }
              if (mapping.target_entity === 'terms_conditions' && !batchFailure) {
                await reconcileTermsMaster({ tx, seenKeys, outcome, errors: sheetErrors, sheet: mapping.sheet_name, jobId, actor });
              }
              if (mapping.target_entity === 'items' && !batchFailure) {
                await reconcileItemsMaster({
                  tx, seenKeys, outcome, // p2-sec: the safety valve below needs the run and who approved
                  jobId, sheet: mapping.sheet_name, errors: sheetErrors, actor,
                  approve: options.trigger !== 'SCHEDULED' && options.approveItemPrune === true,
                });
              }
              if (mapping.target_entity === 'items' && columnL && present.has('indent_type')) {
                // Owner, 2026-12-01 evening: Item Master column L is authoritative for Indent Types
                // (domain/item-master-indent-types.ts). Guarded: a partial, loading or collapsed
                // read clears nothing and switches nothing off.
                const it = await alignIndentTypesWithColumnL(tx, {
                  run: columnL, hasColumn: true, partial: Boolean(batchFailure),
                  loadingSeen: typeIds.has(LOADING_REPORTED), baseline: columnLBase,
                  jobId, actor,
                });
                outcome.columnL = it;
                outcome.updated += it.cleared + it.activated + it.deactivated + it.renamed;
                const note = columnLNote(it);
                if (note) outcome.message = [outcome.message, note].filter(Boolean).join(' ');
                if (it.status === 'HELD') {
                  sheetErrors.push({
                    sheet: mapping.sheet_name, row: null, column: 'Indent Type', businessKey: 'ITEM_MASTER_COLUMN_L',
                    severity: 'WARNING', code: 'INDENT_TYPE_ALIGNMENT_HELD', message: note!,
                    incoming: { valid: it.valid, blank: it.blank, error: it.error, loading: it.loading, reasons: it.reasons },
                  });
                }
              }
              if (mapping.target_entity === 'grns' && effectiveGrnMode === 'INGEST') {
                // p7: GRN lines imported before their PO existed are linked now (never a linked
                // line, an ERP GRN or a stock-ledger row), then the statuses follow.
                const rl = await relinkSheetGrnLines(tx, grnRelinkRows, findItem);
                outcome.updated += rl.linked;
                // p8 rule R2: a receipt naming another FY's PO stays unlinked and open as an issue.
                for (const h of rl.holds) {
                  const fy = grnRelinkRows.find((x) => x.row === h.row)?.grnFy ?? null;
                  sheetErrors.push({
                    sheet: mapping.sheet_name, row: h.row, column: 'Po No', businessKey: fyBusinessKey(`${h.grnNo} / ${h.code}`, fy),
                    severity: 'CONFLICT', code: h.hold, message: `GRN ${h.grnNo} (${h.code}) ${h.message}`,
                    incoming: { grnNo: h.grnNo, poNo: h.po, itemCode: h.code },
                  });
                }
                if (rl.linked > 0) outcome.grnLinesRelinked = rl.linked;
              }
              if (mapping.target_entity === 'purchase_orders' || mapping.target_entity === 'grns') {
                await reconcilePurchaseOrdersPostSync({ tx, outcome });
              }
              if (mapping.target_entity === 'purchase_orders' && !batchFailure) {
                await classifySheetPurchaseOrders({ tx, outcome, errors: sheetErrors, sheet: mapping.sheet_name });
              }
              if (mapping.target_entity === 'requisitions') {
                await reconcileRequisitionsPostSync({ tx, outcome });
              }

              await recordErrors(tx, jobId, await onlyNewIssues(tx, mapping.sheet_name, sheetErrors));
              outcome.issuesResolved = await resolveVanishedIssues(tx, mapping.sheet_name, sheetErrors, jobId, failedRows);
            });
            break;
          } catch (endErr) {
            restoreSharedState(atTabEnd);
            if (attempt >= 2) throw endErr;
          }
        }
        if (batchFailure) {
          failed += 1;
          outcome.message = outcome.message ? `${outcome.message} ${batchFailure}` : batchFailure;
        }
        allErrors.push(...sheetErrors);
        if (!options.dryRun && (outcome.inserted > 0 || outcome.updated > 0)) {
          if (mapping.target_entity === 'items') {
            invalidateItemCache();
            invalidateLookupCache();
          } else if (mapping.target_entity === 'suppliers' || mapping.target_entity === 'purchase_orders' || mapping.target_entity === 'grns') {
            invalidateSupplierCache();
          } else if (mapping.target_entity === 'lookups') {
            invalidateLookupCache();
          }
        }
      }
    } catch (sheetErr) {
      failed += 1;
      const message = sheetErr instanceof Error ? sheetErr.message : String(sheetErr);
      outcome.message = message;
      if (rowsApplied) {
        // Batches before the failure were committed: their counts stand. What failed was a
        // step after them, which was rolled back.
        Object.assign(outcome, { issuesResolved: undefined, itemCodesListed: undefined, itemPrune: undefined, columnL: undefined });
      } else {
        // Nothing of this tab was saved. Its counts used to stand in the job's totals anyway;
        // now, as for a tab refused for a missing column, every row read is reported as not applied.
        Object.assign(outcome, {
          inserted: 0, updated: 0, skipped: 0, conflicts: 0, rejected: outcome.rowsRead, issuesResolved: undefined,
          // p2-sec: a rolled-back Item Master run is no baseline for the prune safety valve
          // (nor for the column-L guard).
          itemCodesListed: undefined, itemPrune: undefined, columnL: undefined,
        });
      }
      const record: ErrorRecord = {
        sheet: mapping.sheet_name, row: null, column: null, businessKey: null,
        severity: 'ERROR', code: 'SHEET_FAILED', message,
      };
      allErrors.push(record);
      await withTransaction(async (tx) =>
        recordErrors(tx, jobId, await onlyNewIssues(tx, mapping.sheet_name, [record])),
      ).catch(() => undefined);
      logger.error(`Sync failed for sheet "${mapping.sheet_name}"`, { error: message });
    }

    outcomes.push(outcome);
  }

  const totals = outcomes.reduce(
    (acc, o) => ({
      read: acc.read + o.rowsRead,
      inserted: acc.inserted + o.inserted,
      updated: acc.updated + o.updated,
      skipped: acc.skipped + o.skipped,
      rejected: acc.rejected + o.rejected,
      conflicts: acc.conflicts + o.conflicts,
    }),
    { read: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, conflicts: 0 },
  );

  const durationMs = Date.now() - started;
  const status: SyncResult['status'] =
    failed === mappings.length && mappings.length > 0 ? 'FAILED'
      : failed > 0 || totals.rejected > 0 || totals.conflicts > 0 ? 'PARTIAL'
        : 'SUCCESS';

  const message =
    status === 'SUCCESS'
      ? `Synchronised ${mappings.length} sheet(s): ${totals.inserted} created, ${totals.updated} updated.`
      : status === 'PARTIAL'
        ? `Completed with issues: ${totals.inserted} created, ${totals.updated} updated, ${totals.rejected} rejected, ${totals.conflicts} conflict(s) recorded for review.`
        : 'Synchronisation failed. See the sync error log for details.';

  await query(
    `UPDATE google_sync_jobs
        SET status = $2, finished_at = now(), duration_ms = $3, sheets_processed = $4,
            rows_read = $5, rows_inserted = $6, rows_updated = $7, rows_skipped = $8,
            rows_rejected = $9, conflicts = $10, message = $11, detail = $12::jsonb
      WHERE id = $1`,
    [jobId, status, durationMs, outcomes.length, totals.read, totals.inserted,
     totals.updated, totals.skipped, totals.rejected, totals.conflicts, message,
     JSON.stringify(outcomes)],
  );

  // The audit trail records a sync when a PERSON ran it, when it changed master
  // data, or when it failed. An unattended run that changed nothing is already
  // fully described by its google_sync_jobs row (kept above, shown on the Sync
  // screen); writing an audit line for each of those added 96 rows a day and had
  // become the largest single category in the audit log. Nothing about WHAT is
  // synchronised changes here.
  const unattendedNoChange =
    options.trigger === 'SCHEDULED' && status !== 'FAILED' && totals.inserted === 0 && totals.updated === 0;
  if (!unattendedNoChange) {
    await audit({
      actor, action: 'SYNC', entity: 'google_sync', entityId: jobId,
      entityLabel: `Sync job #${jobId}`, source: 'GOOGLE_SYNC',
      result: status === 'SUCCESS' ? 'SUCCESS' : status === 'PARTIAL' ? 'PARTIAL' : 'FAILURE',
      after: totals, message,
    });
  }

  logger.info(`Google sync ${status} in ${durationMs}ms — ${message}`);

  // p12: a document the sheet left without an Indent Type category takes it from its number series or items.
  if (!options.dryRun) {
    try {
      const filled = await queryOne<{ n: number }>(`SELECT zolex_fill_indent_categories('GOOGLE_SYNC') AS n`);
      if (Number(filled?.n ?? 0) > 0) logger.info(`Indent Type category set on ${filled?.n} document(s) from their number series / items`);
    } catch (e) {
      logger.warn('Indent Type category fill failed', { error: e instanceof Error ? e.message : String(e) });
    }
  }

  // PGlite never analyses a table on its own, so rows a run brings in stay unknown to the
  // planner until something does: the PO register this sync imported on 2026-10-16 was
  // never analysed, and a date-filtered KPI then ran for about 200 s with every other
  // request waiting (C01). Only the tables the run changed beyond autovacuum's rule.
  if (!options.dryRun && (totals.inserted > 0 || totals.updated > 0)) {
    await analyseStaleTables(`after sync job #${jobId}`);
    invalidateAllMasters();
    kickReorderIndentCheck('SHEET_SYNC');
  }

  return { jobId, status, durationMs, sheets: outcomes, totals, message };
}
